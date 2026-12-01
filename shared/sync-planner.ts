/**
 * 核心三方比对同步规划器（纯函数，参考 Obsidian Remotely Save 设计）：
 *
 * 输入：
 * - localFiles: 本机当前作品文件快照（SHA-256）
 * - remoteFiles: 远端 S3/R2 当前对象快照（ETag / LastModified / Size）
 * - prevManifest: 上一次同步成功后的基线快照（按设备本地记录）
 *
 * 输出：
 * - 确定性的 SyncPlan（上传、下载、删本地、删远端、冲突保留/覆盖、防误删阻断信息）
 *
 * 设计保证：
 * 1. 纯函数、无 IO、无系统时钟依赖（`now` 显式传入），可 100% 单元测试；
 * 2. 防误删保护（Mass Delete Protection）：单次同步如果某侧待删数量达到阈值比例（且至少删 3 个，
 *    或清空整个非空基线），自动阻断并交由用户确认；
 * 3. `keep-both` 冲突模式下绝不覆盖任何一方内容，将远端内容保存为带时间戳的 `.conflict-YYYYMMDD-HHmmss` 副本，
 *    同时把本地版本保留在原位（下次或本次同步由用户合并后再同步）。
 */

import type {
    ConflictStrategy,
    DeleteProtectionBlock,
    LocalFileEntry,
    ManifestEntry,
    PendingConflict,
    RemoteFileEntry,
    SyncAction,
    SyncManifest,
    SyncMode,
    SyncPlan,
} from "./sync-types";

export interface PlanOptions {
    readonly mode: SyncMode;
    readonly conflictStrategy: ConflictStrategy;
    /** 0 表示关闭防误删保护；1..100 表示删除比例阈值（百分比）。 */
    readonly deleteProtectionPercent: number;
    /** 用户显式确认绕过本次防误删保护。 */
    readonly forceDelete?: boolean;
    /** 当前时间戳（毫秒），用于生成冲突副本名。 */
    readonly now: number;
    /** 当前仍存在于本地磁盘上的冲突副本相对路径集合（用于判定用户是否已删掉副本完成合并）。 */
    readonly existingConflictCopies?: ReadonlySet<string>;
}

/** 格式化冲突副本文件名，例如 `chapters/01.md` -> `chapters/01.conflict-20261201-183045.md`。 */
export function formatConflictCopyPath(relativePath: string, timestampMs: number): string {
    const date = new Date(timestampMs);
    const pad = (n: number): string => String(n).padStart(2, "0");
    const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;

    const lastSlash = relativePath.lastIndexOf("/");
    const dir = lastSlash >= 0 ? relativePath.slice(0, lastSlash + 1) : "";
    const fileName = lastSlash >= 0 ? relativePath.slice(lastSlash + 1) : relativePath;

    const lastDot = fileName.lastIndexOf(".");
    if (lastDot > 0) {
        const stem = fileName.slice(0, lastDot);
        const ext = fileName.slice(lastDot);
        return `${dir}${stem}.conflict-${stamp}${ext}`;
    }
    return `${dir}${fileName}.conflict-${stamp}`;
}

/** 判断本地文件相对上次同步基线是否发生变化（优先按 SHA-256 判断）。 */
function isLocalChanged(local: LocalFileEntry, base: ManifestEntry): boolean {
    return local.sha256 !== base.localSha256;
}

/** 判断远端对象相对上次同步基线是否发生变化（优先按 ETag + Size 判断）。 */
function isRemoteChanged(remote: RemoteFileEntry, base: ManifestEntry): boolean {
    if (remote.etag !== "" && base.remoteEtag !== "") {
        return remote.etag !== base.remoteEtag || remote.size !== base.remoteSize;
    }
    return remote.size !== base.remoteSize || remote.lastModifiedMs !== base.remoteLastModifiedMs;
}

/** 判断远端对象是否仍与上次记录的待处理冲突版本一致。 */
function isRemoteMatchingPending(remote: RemoteFileEntry, pending: PendingConflict): boolean {
    if (remote.etag !== "" && pending.remoteEtag !== "") {
        return remote.etag === pending.remoteEtag && remote.size === pending.remoteSize;
    }
    return remote.size === pending.remoteSize && remote.lastModifiedMs === pending.remoteLastModifiedMs;
}

/**
 * 校验防误删保护条件：
 * - 删除阈值为 0 或用户显式 `forceDelete` 时不阻断；
 * - 某侧将删除的文件达到或超过 3 个，且占基线（或该侧现有）文件比例 >= 阈值；
 * - 或者某侧现有文件 >= 1 且即将被全部删光（防把空目录同步覆盖掉整本书）。
 */
function checkDeleteProtection(
    actions: ReadonlyArray<SyncAction>,
    localCount: number,
    remoteCount: number,
    thresholdPercent: number,
    forceDelete: boolean,
): DeleteProtectionBlock | null {
    if (forceDelete || thresholdPercent <= 0) return null;

    const deleteLocalCount = actions.filter((a) => a.kind === "delete-local").length;
    const deleteRemoteCount = actions.filter((a) => a.kind === "delete-remote").length;

    if (deleteRemoteCount > 0 && remoteCount > 0) {
        const percent = Math.round((deleteRemoteCount / remoteCount) * 100);
        const wipingAll = deleteRemoteCount >= remoteCount && remoteCount >= 2;
        if (wipingAll || (deleteRemoteCount >= 3 && percent >= thresholdPercent)) {
            return {
                side: "remote",
                deleteCount: deleteRemoteCount,
                baselineCount: remoteCount,
                deletePercent: percent,
                thresholdPercent,
            };
        }
    }

    if (deleteLocalCount > 0 && localCount > 0) {
        const percent = Math.round((deleteLocalCount / localCount) * 100);
        const wipingAll = deleteLocalCount >= localCount && localCount >= 2;
        if (wipingAll || (deleteLocalCount >= 3 && percent >= thresholdPercent)) {
            return {
                side: "local",
                deleteCount: deleteLocalCount,
                baselineCount: localCount,
                deletePercent: percent,
                thresholdPercent,
            };
        }
    }

    return null;
}

function resolveConflictAction(
    path: string,
    local: LocalFileEntry,
    remote: RemoteFileEntry,
    strategy: ConflictStrategy,
    now: number,
    reason: string,
): SyncAction {
    if (strategy === "local-wins") {
        return {kind: "conflict-upload-local", path, reason, localSize: local.size, remoteSize: remote.size};
    }
    if (strategy === "remote-wins") {
        return {kind: "conflict-download-remote", path, reason, localSize: local.size, remoteSize: remote.size};
    }
    if (strategy === "newer") {
        if (local.mtimeMs >= remote.lastModifiedMs) {
            return {kind: "conflict-upload-local", path, reason: `${reason}（本地较新）`, localSize: local.size, remoteSize: remote.size};
        }
        return {kind: "conflict-download-remote", path, reason: `${reason}（远端较新）`, localSize: local.size, remoteSize: remote.size};
    }
    return {
        kind: "conflict-keep-both",
        path,
        conflictCopyPath: formatConflictCopyPath(path, now),
        reason,
        localSize: local.size,
        remoteSize: remote.size,
    };
}

/**
 * 计算同步计划（纯函数）。
 */
export function computeSyncPlan(
    localFiles: ReadonlyMap<string, LocalFileEntry>,
    remoteFiles: ReadonlyMap<string, RemoteFileEntry>,
    prevManifest: SyncManifest | null,
    options: PlanOptions,
): SyncPlan {
    const baseFiles = prevManifest?.files ?? {};
    const allPaths = new Set<string>();
    for (const p of localFiles.keys()) allPaths.add(p);
    for (const p of remoteFiles.keys()) allPaths.add(p);
    for (const p of Object.keys(baseFiles)) allPaths.add(p);

    const sortedPaths = [...allPaths].sort();
    const actions: SyncAction[] = [];
    let unchangedCount = 0;

    for (const path of sortedPaths) {
        const local = localFiles.get(path);
        const remote = remoteFiles.get(path);
        const base = baseFiles[path];

        if (options.mode === "push") {
            if (local && !remote) {
                actions.push({kind: "upload", path, reason: "推送本地新文件", localSize: local.size});
            } else if (!local && remote) {
                actions.push({kind: "delete-remote", path, reason: "按本地快照删除远端多余文件", remoteSize: remote.size});
            } else if (local && remote) {
                const unchanged = base !== undefined && !isLocalChanged(local, base) && !isRemoteChanged(remote, base);
                if (unchanged) {
                    unchangedCount += 1;
                } else {
                    actions.push({kind: "upload", path, reason: "强制推送本地版本覆盖远端", localSize: local.size, remoteSize: remote.size});
                }
            }
            continue;
        }

        if (options.mode === "pull") {
            if (remote && !local) {
                actions.push({kind: "download", path, reason: "拉取远端新文件", remoteSize: remote.size});
            } else if (local && !remote) {
                actions.push({kind: "delete-local", path, reason: "按远端快照删除本地多余文件", localSize: local.size});
            } else if (local && remote) {
                const unchanged = base !== undefined && !isLocalChanged(local, base) && !isRemoteChanged(remote, base);
                if (unchanged) {
                    unchangedCount += 1;
                } else {
                    actions.push({kind: "download", path, reason: "强制拉取远端版本覆盖本地", localSize: local.size, remoteSize: remote.size});
                }
            }
            continue;
        }

        // === 双向三方比对（bidirectional）===
        if (local && remote) {
            // 若该文件存在尚未解决的本地冲突记录：
            // 1. 远端未再更新 + 冲突副本仍存在 -> 跳过，等待用户合并，不重复刷屏生成副本；
            // 2. 远端未再更新 + 用户已删除冲突副本 -> 视为合并完成，上传本地最终版本并解除冲突；
            // 3. 远端已再次更新 -> 继续走冲突判定，下载更新后的远端版本。
            const pending = prevManifest?.pendingConflicts?.[path];
            if (pending !== undefined && isRemoteMatchingPending(remote, pending)) {
                const copyStillExists = options.existingConflictCopies?.has(pending.copyPath) === true;
                if (copyStillExists) {
                    unchangedCount += 1;
                } else {
                    actions.push({
                        kind: "upload",
                        path,
                        reason: "冲突副本已移除，上传本地合并版本",
                        localSize: local.size,
                        remoteSize: remote.size,
                    });
                }
                continue;
            }

            if (!base) {
                // 首次建立基线，且两端都存在同名文件：
                // 若文件大小不同或无法证明内容一致，为避免误覆盖，按冲突策略处理（大小相同且无历史基线时同样在执行期或此处判断，
                // 为简化并保证绝对安全：无基线且双端并存时触发冲突策略，若是新建设备空目录拉取则不会命中此分支）。
                if (local.size === 0 && remote.size === 0) {
                    unchangedCount += 1;
                } else {
                    actions.push(
                        resolveConflictAction(path, local, remote, options.conflictStrategy, options.now, "首次同步时两端已存在同名文件"),
                    );
                }
                continue;
            }

            const localDirty = isLocalChanged(local, base);
            const remoteDirty = isRemoteChanged(remote, base);

            if (!localDirty && !remoteDirty) {
                unchangedCount += 1;
            } else if (localDirty && !remoteDirty) {
                actions.push({kind: "upload", path, reason: "本地已修改", localSize: local.size, remoteSize: remote.size});
            } else if (!localDirty && remoteDirty) {
                actions.push({kind: "download", path, reason: "远端已更新", localSize: local.size, remoteSize: remote.size});
            } else {
                actions.push(
                    resolveConflictAction(path, local, remote, options.conflictStrategy, options.now, "本地与远端同时修改"),
                );
            }
            continue;
        }

        if (local && !remote) {
            if (!base) {
                // 本地新建
                actions.push({kind: "upload", path, reason: "本地新建文件", localSize: local.size});
            } else if (!isLocalChanged(local, base)) {
                // 远端已删除且本地未改 -> 同步删除本地
                actions.push({kind: "delete-local", path, reason: "远端已删除", localSize: local.size});
            } else {
                // 远端删除但本地做了修改 -> 保守起见保留并重新上传本地修改，避免丢稿
                actions.push({kind: "upload", path, reason: "远端已删但本地有新修改，保留并重新上传", localSize: local.size});
            }
            continue;
        }

        if (!local && remote) {
            if (!base) {
                // 远端新建
                actions.push({kind: "download", path, reason: "远端新建文件", remoteSize: remote.size});
            } else if (!isRemoteChanged(remote, base)) {
                // 本地已删除且远端未改 -> 同步删除远端
                actions.push({kind: "delete-remote", path, reason: "本地已删除", remoteSize: remote.size});
            } else {
                // 本地删除但远端有新修改 -> 保守起见拉回远端修改，避免丢稿
                actions.push({kind: "download", path, reason: "本地已删但远端有新修改，重新拉取", remoteSize: remote.size});
            }
            continue;
        }

        // 两端都已不存在但基线还有记录：自然清理基线，不需要动作
    }

    let uploads = 0;
    let downloads = 0;
    let remoteDeletes = 0;
    let localDeletes = 0;
    let conflicts = 0;

    for (const action of actions) {
        switch (action.kind) {
            case "upload":
                uploads += 1;
                break;
            case "download":
                downloads += 1;
                break;
            case "delete-remote":
                remoteDeletes += 1;
                break;
            case "delete-local":
                localDeletes += 1;
                break;
            case "conflict-keep-both":
                conflicts += 1;
                downloads += 1;
                break;
            case "conflict-upload-local":
                conflicts += 1;
                uploads += 1;
                break;
            case "conflict-download-remote":
                conflicts += 1;
                downloads += 1;
                break;
        }
    }

    const deleteProtectionBlocked = checkDeleteProtection(
        actions,
        localFiles.size,
        remoteFiles.size,
        options.deleteProtectionPercent,
        options.forceDelete === true,
    );

    return {
        actions,
        unchangedCount,
        uploads,
        downloads,
        remoteDeletes,
        localDeletes,
        conflicts,
        deleteProtectionBlocked,
    };
}
