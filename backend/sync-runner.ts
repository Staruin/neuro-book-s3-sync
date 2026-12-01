/**
 * 作品同步执行器（SyncRunner）：
 * - 串联本地扫描（LocalWorkspaceIO）、远端 S3 列表（S3Store）、三方规划器（computeSyncPlan）与 Manifest 持久化；
 * - 首次无基线同步且双端内容字节完全相同时，自动去重合并基线，不产生多余的 `.conflict` 文件；
 * - 有界并发池执行上传/下载/删除，支持取消（AbortSignal）与单项目防重入；
 * - 执行中按条目更新 Manifest，即使中途取消也能保留已完成项的基线。
 */

import {parseIgnorePatterns, shouldIgnorePath} from "../shared/ignore";
import type {IgnoreOptions} from "../shared/ignore";
import {buildProjectRemotePrefix, stripRemotePrefix} from "../shared/s3-xml";
import {computeSyncPlan} from "../shared/sync-planner";
import type {
    LocalFileEntry,
    ManifestEntry,
    ProjectSyncConfig,
    ProjectSyncState,
    RemoteFileEntry,
    S3ConnectionConfig,
    SyncAction,
    SyncLogEntry,
    SyncManifest,
    SyncMode,
    SyncPlan,
    SyncTrigger,
} from "../shared/sync-types";
import type {LocalWorkspaceIO} from "./local-fs";
import {isS3Configured, sha256Hex} from "./s3-client";
import type {S3Store} from "./s3-client";

export interface ManifestStore {
    load(): Promise<{readonly manifest: SyncManifest | null; readonly logs: ReadonlyArray<SyncLogEntry>}>;
    save(manifest: SyncManifest | null, logs: ReadonlyArray<SyncLogEntry>): Promise<void>;
}

export interface SyncRunnerDeps {
    readonly localIO: LocalWorkspaceIO;
    readonly manifestStore: ManifestStore;
    readonly getConfig: () => {readonly s3: S3ConnectionConfig; readonly project: ProjectSyncConfig};
    readonly createStore: (config: S3ConnectionConfig) => S3Store;
    readonly now?: () => number;
    readonly onStateChange?: (state: ProjectSyncState) => void;
    readonly onDiagnostic?: (level: "info" | "warn" | "error", event: string, message: string, data?: Record<string, unknown>) => void;
}

const MAX_LOGS = 30;

/** 受控并发执行器，任一任务抛错记录后不遗留未处理拒绝，支持 AbortSignal。 */
async function runWithConcurrency<T>(
    items: ReadonlyArray<T>,
    concurrency: number,
    worker: (item: T) => Promise<void>,
    signal?: AbortSignal,
): Promise<void> {
    const limit = Math.max(1, Math.min(concurrency, items.length || 1));
    let cursor = 0;

    async function next(): Promise<void> {
        while (cursor < items.length) {
            signal?.throwIfAborted();
            const current = items[cursor]!;
            cursor += 1;
            await worker(current);
        }
    }

    const workers: Array<Promise<void>> = [];
    for (let i = 0; i < limit; i += 1) {
        workers.push(next());
    }
    await Promise.all(workers);
}

function errorMessageOf(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}

export class ProjectSyncRunner {
    private readonly deps: SyncRunnerDeps;
    private readonly now: () => number;

    private manifest: SyncManifest | null = null;
    private logs: SyncLogEntry[] = [];
    private activeConflicts: string[] = [];
    private currentAbort: AbortController | null = null;
    private projectName = "";
    private state: ProjectSyncState;
    private initialized = false;

    constructor(deps: SyncRunnerDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
        this.state = {
            status: "idle",
            configured: false,
            enabled: true,
            syncing: false,
            projectName: "",
            remotePrefix: "",
            lastSyncAt: null,
            lastSummary: "",
            lastError: null,
            activeConflicts: [],
            deleteProtectionPending: null,
            logs: [],
        };
    }

    async init(): Promise<ProjectSyncState> {
        if (this.initialized) return this.state;
        this.projectName = await this.deps.localIO.readProjectDisplayName();
        const loaded = await this.deps.manifestStore.load();
        this.manifest = loaded.manifest;
        this.logs = [...loaded.logs].slice(0, MAX_LOGS);
        this.initialized = true;
        this.refreshStaticState();
        return this.state;
    }

    getState(): ProjectSyncState {
        return this.state;
    }

    isSyncing(): boolean {
        return this.currentAbort !== null;
    }

    /** 配置变更后刷新展示状态（如已配置状态、云端路径、开关状态）。 */
    refreshStaticState(): ProjectSyncState {
        const {s3, project} = this.deps.getConfig();
        const configured = isS3Configured(s3);
        const dirName = project.remoteProjectDir.trim() || this.projectName || "project";
        const remotePrefix = buildProjectRemotePrefix(s3.basePrefix, dirName);
        const lastLog = this.logs[0] ?? null;

        let status = this.state.status;
        if (!this.isSyncing()) {
            if (!configured) {
                status = "unconfigured";
            } else if (this.state.deleteProtectionPending !== null) {
                status = "warning";
            } else if (this.activeConflicts.length > 0) {
                status = "conflict";
            } else if (this.state.lastError !== null) {
                status = "error";
            } else if (lastLog !== null && lastLog.status === "success") {
                status = "success";
            } else {
                status = "idle";
            }
        }

        this.emitState({
            ...this.state,
            status,
            configured,
            enabled: project.enabled,
            projectName: this.projectName,
            remotePrefix,
            lastSyncAt: this.manifest?.updatedAt ?? lastLog?.timestamp ?? null,
            logs: [...this.logs],
            activeConflicts: [...this.activeConflicts],
        });
        return this.state;
    }

    cancelSync(): boolean {
        if (this.currentAbort === null) return false;
        this.currentAbort.abort(new Error("用户已取消本次同步"));
        return true;
    }

    async resetBaseline(): Promise<ProjectSyncState> {
        this.manifest = null;
        this.activeConflicts = [];
        await this.deps.manifestStore.save(null, this.logs);
        this.emitState({
            ...this.state,
            status: this.state.configured ? "idle" : "unconfigured",
            lastError: null,
            lastSummary: "本机基线已重置",
            activeConflicts: [],
            deleteProtectionPending: null,
        });
        return this.state;
    }

    private getIgnoreOptions(project: ProjectSyncConfig): IgnoreOptions {
        return {
            syncProjectMeta: project.syncProjectMeta,
            extraPatterns: project.ignorePatterns,
        };
    }

    private resolveRemotePrefix(s3: S3ConnectionConfig, project: ProjectSyncConfig): string {
        const dirName = project.remoteProjectDir.trim() || this.projectName || "project";
        return buildProjectRemotePrefix(s3.basePrefix, dirName);
    }

    private async scanRemoteMap(
        store: S3Store,
        remotePrefix: string,
        ignore: IgnoreOptions,
        signal?: AbortSignal,
    ): Promise<Map<string, RemoteFileEntry>> {
        const rawObjects = await store.listObjects(remotePrefix, signal);
        const compiledExtra = parseIgnorePatterns(ignore.extraPatterns);
        const remoteFiles = new Map<string, RemoteFileEntry>();
        for (const obj of rawObjects) {
            const rel = stripRemotePrefix(obj.key, remotePrefix);
            if (rel === null) continue;
            if (shouldIgnorePath(rel, ignore, compiledExtra, false)) continue;
            remoteFiles.set(rel, {
                path: rel,
                key: obj.key,
                size: obj.size,
                lastModifiedMs: obj.lastModifiedMs,
                etag: obj.etag,
            });
        }
        return remoteFiles;
    }

    async previewPlan(mode: SyncMode = "bidirectional", signal?: AbortSignal): Promise<SyncPlan> {
        if (!this.initialized) await this.init();
        const {s3, project} = this.deps.getConfig();
        if (!isS3Configured(s3)) {
            throw new Error("尚未完成 S3 / R2 连接配置");
        }
        const remotePrefix = this.resolveRemotePrefix(s3, project);
        const ignore = this.getIgnoreOptions(project);
        const store = this.deps.createStore(s3);
        const [localFiles, remoteFiles] = await Promise.all([
            this.deps.localIO.scanFiles(ignore, signal),
            this.scanRemoteMap(store, remotePrefix, ignore, signal),
        ]);
        const effectiveManifest = this.manifest?.remotePrefix === remotePrefix ? this.manifest : null;
        return computeSyncPlan(localFiles, remoteFiles, effectiveManifest, {
            mode,
            conflictStrategy: project.conflictStrategy,
            deleteProtectionPercent: project.deleteProtectionPercent,
            forceDelete: false,
            now: this.now(),
        });
    }

    async sync(options: {
        readonly mode?: SyncMode;
        readonly trigger: SyncTrigger;
        readonly forceDelete?: boolean;
        readonly timeoutMs?: number;
    }): Promise<ProjectSyncState> {
        if (!this.initialized) await this.init();
        if (this.currentAbort !== null) {
            throw new Error("当前作品正在同步中，请稍候");
        }

        const {s3, project} = this.deps.getConfig();
        const mode: SyncMode = options.mode ?? "bidirectional";
        const remotePrefix = this.resolveRemotePrefix(s3, project);

        if (!isS3Configured(s3)) {
            this.refreshStaticState();
            throw new Error("尚未完成 S3 / R2 连接配置");
        }

        const startedAt = this.now();
        const abort = new AbortController();
        this.currentAbort = abort;

        let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
        if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
            timeoutHandle = setTimeout(() => {
                abort.abort(new Error(`同步超时（${String(options.timeoutMs)} ms）`));
            }, options.timeoutMs);
        }

        this.emitState({
            ...this.state,
            status: "syncing",
            configured: true,
            enabled: project.enabled,
            syncing: true,
            remotePrefix,
            lastError: null,
            deleteProtectionPending: null,
        });

        const ignore = this.getIgnoreOptions(project);
        const store = this.deps.createStore(s3);

        try {
            const [localFiles, remoteFiles] = await Promise.all([
                this.deps.localIO.scanFiles(ignore, abort.signal),
                this.scanRemoteMap(store, remotePrefix, ignore, abort.signal),
            ]);

            // 若切换了远端路径前缀，清空旧前缀基线以免误判删除
            const prevManifest = this.manifest?.remotePrefix === remotePrefix ? this.manifest : null;
            const plan = computeSyncPlan(localFiles, remoteFiles, prevManifest, {
                mode,
                conflictStrategy: project.conflictStrategy,
                deleteProtectionPercent: project.deleteProtectionPercent,
                forceDelete: options.forceDelete === true,
                now: this.now(),
            });

            if (plan.deleteProtectionBlocked !== null) {
                const block = plan.deleteProtectionBlocked;
                const durationMs = Math.max(0, this.now() - startedAt);
                const msg = `已拦截批量删除（${block.side === "local" ? "本地" : "云端"} ${block.deleteCount}/${block.baselineCount}，${block.deletePercent}%）`;
                this.pushLog({
                    id: `${String(startedAt)}-${Math.random().toString(36).slice(2, 8)}`,
                    timestamp: this.now(),
                    trigger: options.trigger,
                    mode,
                    status: "warning",
                    durationMs,
                    uploaded: 0,
                    downloaded: 0,
                    deletedLocal: 0,
                    deletedRemote: 0,
                    conflicts: [],
                    message: msg,
                });
                await this.deps.manifestStore.save(this.manifest, this.logs);
                this.deps.onDiagnostic?.("warn", "neko.s3-sync.delete-protected", msg, {block});
                this.emitState({
                    ...this.state,
                    status: "warning",
                    syncing: false,
                    lastSummary: msg,
                    deleteProtectionPending: block,
                    logs: [...this.logs],
                });
                return this.state;
            }

            // 以现有基线为基础构建新的 Manifest
            const nextFiles: Record<string, ManifestEntry> = {};
            for (const [path, local] of localFiles.entries()) {
                const remote = remoteFiles.get(path);
                const prev = prevManifest?.files[path];
                if (remote && prev && local.sha256 === prev.localSha256 && (remote.etag === prev.remoteEtag || remote.size === prev.remoteSize)) {
                    nextFiles[path] = prev;
                } else if (remote && local.size === 0 && remote.size === 0) {
                    nextFiles[path] = {
                        localSha256: local.sha256,
                        localSize: 0,
                        localMtimeMs: local.mtimeMs,
                        remoteEtag: remote.etag,
                        remoteSize: 0,
                        remoteLastModifiedMs: remote.lastModifiedMs,
                        syncedAt: this.now(),
                    };
                }
            }

            let uploaded = 0;
            let downloaded = 0;
            let deletedLocal = 0;
            let deletedRemote = 0;
            const conflictPaths: string[] = [];

            const executeAction = async (action: SyncAction): Promise<void> => {
                abort.signal.throwIfAborted();
                const fullKey = `${remotePrefix}${action.path}`;

                switch (action.kind) {
                    case "upload":
                    case "conflict-upload-local": {
                        const local = localFiles.get(action.path);
                        if (!local) return;
                        const bytes = await this.deps.localIO.readFileBytes(action.path);
                        const put = await store.putObject(fullKey, bytes, undefined, abort.signal);
                        nextFiles[action.path] = {
                            localSha256: local.sha256,
                            localSize: local.size,
                            localMtimeMs: local.mtimeMs,
                            remoteEtag: put.etag,
                            remoteSize: put.size,
                            remoteLastModifiedMs: put.lastModifiedMs,
                            syncedAt: this.now(),
                        };
                        uploaded += 1;
                        if (action.kind === "conflict-upload-local") conflictPaths.push(action.path);
                        break;
                    }

                    case "download":
                    case "conflict-download-remote": {
                        const obj = await store.getObject(fullKey, abort.signal);
                        const written = await this.deps.localIO.writeFileBytes(action.path, obj.bytes, abort.signal);
                        nextFiles[action.path] = {
                            localSha256: written.sha256,
                            localSize: written.size,
                            localMtimeMs: written.mtimeMs,
                            remoteEtag: obj.etag || remoteFiles.get(action.path)?.etag || "",
                            remoteSize: obj.bytes.byteLength,
                            remoteLastModifiedMs: obj.lastModifiedMs,
                            syncedAt: this.now(),
                        };
                        downloaded += 1;
                        if (action.kind === "conflict-download-remote") conflictPaths.push(action.path);
                        break;
                    }

                    case "conflict-keep-both": {
                        const local = localFiles.get(action.path);
                        const remote = remoteFiles.get(action.path);
                        if (!local || !remote) return;
                        const obj = await store.getObject(fullKey, abort.signal);
                        const remoteSha = await sha256Hex(obj.bytes);

                        // 智能去重：首次同步或双端巧合改成完全一致的内容时，直接对齐基线，不生成多余冲突副本
                        if (remoteSha === local.sha256) {
                            nextFiles[action.path] = {
                                localSha256: local.sha256,
                                localSize: local.size,
                                localMtimeMs: local.mtimeMs,
                                remoteEtag: obj.etag || remote.etag,
                                remoteSize: obj.bytes.byteLength,
                                remoteLastModifiedMs: obj.lastModifiedMs,
                                syncedAt: this.now(),
                            };
                            return;
                        }

                        // 将远端版本保存为 .conflict-xxx 副本，本地原文件不动，由作者人工合并
                        const copyPath = action.conflictCopyPath ?? `${action.path}.conflict`;
                        await this.deps.localIO.writeFileBytes(copyPath, obj.bytes, abort.signal);
                        // 保留上一次基线（若有），避免下次同步误把远端当未改动
                        const prev = prevManifest?.files[action.path];
                        if (prev) {
                            nextFiles[action.path] = prev;
                        }
                        downloaded += 1;
                        conflictPaths.push(copyPath);
                        break;
                    }

                    case "delete-remote": {
                        await store.deleteObject(fullKey, abort.signal);
                        delete nextFiles[action.path];
                        deletedRemote += 1;
                        break;
                    }

                    case "delete-local": {
                        await this.deps.localIO.deleteFile(action.path, abort.signal);
                        delete nextFiles[action.path];
                        deletedLocal += 1;
                        break;
                    }
                }
            };

            try {
                await runWithConcurrency(plan.actions, project.concurrency, executeAction, abort.signal);
            } finally {
                // 即使中途失败/取消，也将已完成项的基线持久化，减少下次重复传输
                const updatedAt = this.now();
                this.manifest = {remotePrefix, updatedAt, files: nextFiles};
                await this.deps.manifestStore.save(this.manifest, this.logs).catch(() => {});
            }

            const finishedAt = this.now();
            const durationMs = Math.max(0, finishedAt - startedAt);
            const hasChanges = uploaded + downloaded + deletedLocal + deletedRemote > 0;
            const summary = hasChanges
                ? `上传 ${uploaded}，下载 ${downloaded}，删本地 ${deletedLocal}，删云端 ${deletedRemote}${conflictPaths.length > 0 ? `，冲突 ${conflictPaths.length}` : ""}`
                : "已是最新，无文件变动";

            const logStatus: SyncLogEntry["status"] = conflictPaths.length > 0 ? "conflict" : "success";
            this.pushLog({
                id: `${String(finishedAt)}-${Math.random().toString(36).slice(2, 8)}`,
                timestamp: finishedAt,
                trigger: options.trigger,
                mode,
                status: logStatus,
                durationMs,
                uploaded,
                downloaded,
                deletedLocal,
                deletedRemote,
                conflicts: conflictPaths,
                message: summary,
            });
            this.activeConflicts = conflictPaths;
            await this.deps.manifestStore.save(this.manifest, this.logs);

            this.deps.onDiagnostic?.("info", "neko.s3-sync.completed", summary, {
                trigger: options.trigger,
                mode,
                durationMs,
                uploaded,
                downloaded,
                deletedLocal,
                deletedRemote,
                conflicts: conflictPaths.length,
            });

            this.emitState({
                ...this.state,
                status: conflictPaths.length > 0 ? "conflict" : "success",
                syncing: false,
                lastSyncAt: finishedAt,
                lastSummary: summary,
                lastError: null,
                activeConflicts: [...this.activeConflicts],
                deleteProtectionPending: null,
                logs: [...this.logs],
            });

            return this.state;
        } catch (error) {
            const finishedAt = this.now();
            const durationMs = Math.max(0, finishedAt - startedAt);
            const message = errorMessageOf(error);
            this.pushLog({
                id: `${String(finishedAt)}-${Math.random().toString(36).slice(2, 8)}`,
                timestamp: finishedAt,
                trigger: options.trigger,
                mode,
                status: "error",
                durationMs,
                uploaded: 0,
                downloaded: 0,
                deletedLocal: 0,
                deletedRemote: 0,
                conflicts: [],
                message,
            });
            await this.deps.manifestStore.save(this.manifest, this.logs).catch(() => {});
            this.deps.onDiagnostic?.("error", "neko.s3-sync.failed", message, {
                trigger: options.trigger,
                mode,
                durationMs,
            });
            this.emitState({
                ...this.state,
                status: "error",
                syncing: false,
                lastSummary: message,
                lastError: message,
                logs: [...this.logs],
            });
            throw error;
        } finally {
            if (timeoutHandle !== null) clearTimeout(timeoutHandle);
            this.currentAbort = null;
        }
    }

    private pushLog(entry: SyncLogEntry): void {
        this.logs = [entry, ...this.logs].slice(0, MAX_LOGS);
    }

    private emitState(next: ProjectSyncState): void {
        this.state = next;
        this.deps.onStateChange?.(next);
    }
}
