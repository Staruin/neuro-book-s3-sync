/**
 * 作品同步执行器（SyncRunner）：
 * - 串联本地扫描（LocalWorkspaceIO）、远端 S3 列表（S3Store）、三方规划器（computeSyncPlan）与 Manifest 持久化；
 * - 首次无基线同步且双端内容字节完全相同时，自动去重合并基线，不产生多余的 `.conflict` 文件；
 * - 追踪待解决冲突（`pendingConflicts`）：
 *   1. 冲突副本仍存在且远端未变时跳过重复生成；
 *   2. 用户删掉 `.conflict-*` 副本后再次同步时自动上传本地合并版并解除冲突；
 *   3. 支持通过 `resolveConflict(path, "use-local" | "use-remote")` 单文件一键解决并清理副本。
 * - 有界并发池执行上传/下载/删除，支持取消（AbortSignal）与单项目防重入。
 */

import {parseIgnorePatterns, shouldIgnorePath} from "../shared/ignore";
import type {IgnoreOptions} from "../shared/ignore";
import {stripRemotePrefix} from "../shared/s3-xml";
import {computeSyncPlan} from "../shared/sync-planner";
import type {
    AllProviderConfigs,
    ConflictItem,
    ConflictResolutionChoice,
    ManifestEntry,
    PendingConflict,
    ProjectSyncConfig,
    ProjectSyncState,
    RemoteFileEntry,
    SyncAction,
    SyncLogEntry,
    SyncManifest,
    SyncMode,
    SyncPlan,
    SyncTrigger,
} from "../shared/sync-types";
import type {LocalWorkspaceIO} from "./local-fs";
import {
    buildManifestTargetKey,
    isManifestMatchingTarget,
    isProviderConfigured,
    resolveRemotePrefix,
} from "./provider-factory";
import type {RemoteStore} from "./remote-store";
import {sha256Hex} from "./s3-client";

export interface ManifestStore {
    load(): Promise<{readonly manifest: SyncManifest | null; readonly logs: ReadonlyArray<SyncLogEntry>}>;
    save(manifest: SyncManifest | null, logs: ReadonlyArray<SyncLogEntry>): Promise<void>;
}

export interface SyncRunnerDeps {
    readonly localIO: LocalWorkspaceIO;
    readonly manifestStore: ManifestStore;
    readonly getConfig: () => {readonly providers: AllProviderConfigs; readonly project: ProjectSyncConfig};
    readonly createStore: (providers: AllProviderConfigs) => RemoteStore;
    readonly now?: () => number;
    readonly onStateChange?: (state: ProjectSyncState) => void;
    readonly onDiagnostic?: (level: "info" | "warn" | "error", event: string, message: string, data?: Record<string, unknown>) => void;
}

const MAX_LOGS = 30;

/** 受控并发执行器，支持 AbortSignal。 */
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

function conflictItemsOf(pending: Readonly<Record<string, PendingConflict>> | undefined): ConflictItem[] {
    if (!pending) return [];
    return Object.values(pending)
        .map((item): ConflictItem => ({path: item.path, copyPath: item.copyPath}))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export class ProjectSyncRunner {
    private readonly deps: SyncRunnerDeps;
    private readonly now: () => number;

    private manifest: SyncManifest | null = null;
    private logs: SyncLogEntry[] = [];
    private activeConflicts: ConflictItem[] = [];
    private currentAbort: AbortController | null = null;
    private projectName = "";
    private state: ProjectSyncState;
    private initialized = false;

    constructor(deps: SyncRunnerDeps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
        this.state = {
            provider: "s3",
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
        this.activeConflicts = conflictItemsOf(this.manifest?.pendingConflicts);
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

    /** 配置变更后刷新展示状态（如已配置状态、当前后端、远端路径、开关状态）。 */
    refreshStaticState(): ProjectSyncState {
        const {providers, project} = this.deps.getConfig();
        const configured = isProviderConfigured(providers);
        const dirName = project.remoteProjectDir.trim() || this.projectName || "project";
        const remotePrefix = resolveRemotePrefix(providers, dirName);
        const lastLog = this.logs[0] ?? null;

        // 若当前切换到了其他后端或远端目录，展示与当前目标匹配的冲突集合
        const matchingManifest =
            this.manifest !== null && isManifestMatchingTarget(this.manifest.remotePrefix, providers, remotePrefix)
                ? this.manifest
                : null;
        this.activeConflicts = conflictItemsOf(matchingManifest?.pendingConflicts);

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
            provider: providers.provider,
            status,
            configured,
            enabled: project.enabled,
            projectName: this.projectName,
            remotePrefix,
            lastSyncAt: matchingManifest?.updatedAt ?? lastLog?.timestamp ?? null,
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

    private resolvePrefix(providers: AllProviderConfigs, project: ProjectSyncConfig): string {
        const dirName = project.remoteProjectDir.trim() || this.projectName || "project";
        return resolveRemotePrefix(providers, dirName);
    }

    private matchingManifest(providers: AllProviderConfigs, remotePrefix: string): SyncManifest | null {
        if (this.manifest === null) return null;
        return isManifestMatchingTarget(this.manifest.remotePrefix, providers, remotePrefix) ? this.manifest : null;
    }

    private async collectExistingConflictCopies(manifest: SyncManifest | null): Promise<Set<string>> {
        const existing = new Set<string>();
        const pending = manifest?.pendingConflicts;
        if (!pending) return existing;
        await Promise.all(
            Object.values(pending).map(async (item) => {
                if (await this.deps.localIO.fileExists(item.copyPath)) {
                    existing.add(item.copyPath);
                }
            }),
        );
        return existing;
    }

    private async scanRemoteMap(
        store: RemoteStore,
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
        const {providers, project} = this.deps.getConfig();
        if (!isProviderConfigured(providers)) {
            throw new Error("尚未完成当前同步后端的连接配置");
        }
        const remotePrefix = this.resolvePrefix(providers, project);
        const ignore = this.getIgnoreOptions(project);
        const store = this.deps.createStore(providers);
        const effectiveManifest = this.matchingManifest(providers, remotePrefix);
        const [localFiles, remoteFiles, existingConflictCopies] = await Promise.all([
            this.deps.localIO.scanFiles(ignore, signal),
            this.scanRemoteMap(store, remotePrefix, ignore, signal),
            this.collectExistingConflictCopies(effectiveManifest),
        ]);
        return computeSyncPlan(localFiles, remoteFiles, effectiveManifest, {
            mode,
            conflictStrategy: project.conflictStrategy,
            deleteProtectionPercent: project.deleteProtectionPercent,
            forceDelete: false,
            now: this.now(),
            existingConflictCopies,
        });
    }

    /**
     * 单文件一键解决冲突：
     * - `use-local`：将本机当前版本上传覆盖远端，更新基线，并清理本地 `.conflict-*` 副本；
     * - `use-remote`：从远端拉取版本覆盖本机文件，更新基线，并清理本地 `.conflict-*` 副本。
     */
    async resolveConflict(path: string, choice: ConflictResolutionChoice): Promise<ProjectSyncState> {
        if (!this.initialized) await this.init();
        if (this.currentAbort !== null) {
            throw new Error("当前作品正在同步中，请稍候");
        }
        const {providers, project} = this.deps.getConfig();
        if (!isProviderConfigured(providers)) {
            this.refreshStaticState();
            throw new Error("尚未完成当前同步后端的连接配置");
        }

        const remotePrefix = this.resolvePrefix(providers, project);
        const targetKey = buildManifestTargetKey(providers, remotePrefix);
        const startedAt = this.now();
        const abort = new AbortController();
        this.currentAbort = abort;

        this.emitState({
            ...this.state,
            provider: providers.provider,
            status: "syncing",
            syncing: true,
            lastError: null,
        });

        try {
            const store = this.deps.createStore(providers);
            const fullKey = `${remotePrefix}${path}`;
            const prevManifest = this.matchingManifest(providers, remotePrefix);
            const nextFiles: Record<string, ManifestEntry> = {...(prevManifest?.files ?? {})};
            const nextPending: Record<string, PendingConflict> = {...(prevManifest?.pendingConflicts ?? {})};
            const pendingRecord = nextPending[path];

            let uploaded = 0;
            let downloaded = 0;

            if (choice === "use-local") {
                const bytes = await this.deps.localIO.readFileBytes(path);
                const sha256 = await sha256Hex(bytes);
                const put = await store.putObject(fullKey, bytes, undefined, abort.signal);
                nextFiles[path] = {
                    localSha256: sha256,
                    localSize: bytes.byteLength,
                    localMtimeMs: this.now(),
                    remoteEtag: put.etag,
                    remoteSize: put.size,
                    remoteLastModifiedMs: put.lastModifiedMs,
                    syncedAt: this.now(),
                };
                uploaded = 1;
            } else {
                const obj = await store.getObject(fullKey, abort.signal);
                const written = await this.deps.localIO.writeFileBytes(path, obj.bytes, abort.signal);
                nextFiles[path] = {
                    localSha256: written.sha256,
                    localSize: written.size,
                    localMtimeMs: written.mtimeMs,
                    remoteEtag: obj.etag,
                    remoteSize: obj.bytes.byteLength,
                    remoteLastModifiedMs: obj.lastModifiedMs,
                    syncedAt: this.now(),
                };
                downloaded = 1;
            }

            // 自动删除冲突副本
            if (pendingRecord && (await this.deps.localIO.fileExists(pendingRecord.copyPath))) {
                await this.deps.localIO.deleteFile(pendingRecord.copyPath, abort.signal).catch(() => {});
            }
            delete nextPending[path];

            const finishedAt = this.now();
            this.manifest = {
                remotePrefix: targetKey,
                updatedAt: finishedAt,
                files: nextFiles,
                pendingConflicts: nextPending,
            };
            this.activeConflicts = conflictItemsOf(nextPending);

            const summary = choice === "use-local"
                ? `已解决冲突（保留本地并覆盖远端）：${path}`
                : `已解决冲突（采用远端并覆盖本地）：${path}`;

            this.pushLog({
                id: `${String(finishedAt)}-${Math.random().toString(36).slice(2, 8)}`,
                timestamp: finishedAt,
                trigger: "manual",
                mode: choice === "use-local" ? "push" : "pull",
                status: this.activeConflicts.length > 0 ? "conflict" : "success",
                durationMs: Math.max(0, finishedAt - startedAt),
                uploaded,
                downloaded,
                deletedLocal: 0,
                deletedRemote: 0,
                conflicts: [],
                message: summary,
            });
            await this.deps.manifestStore.save(this.manifest, this.logs);

            this.emitState({
                ...this.state,
                provider: providers.provider,
                status: this.activeConflicts.length > 0 ? "conflict" : "success",
                syncing: false,
                lastSyncAt: finishedAt,
                lastSummary: summary,
                lastError: null,
                activeConflicts: [...this.activeConflicts],
                logs: [...this.logs],
            });
            return this.state;
        } catch (error) {
            const message = errorMessageOf(error);
            this.emitState({
                ...this.state,
                status: "error",
                syncing: false,
                lastSummary: message,
                lastError: message,
            });
            throw error;
        } finally {
            this.currentAbort = null;
        }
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

        const {providers, project} = this.deps.getConfig();
        const mode: SyncMode = options.mode ?? "bidirectional";
        const remotePrefix = this.resolvePrefix(providers, project);
        const targetKey = buildManifestTargetKey(providers, remotePrefix);

        if (!isProviderConfigured(providers)) {
            this.refreshStaticState();
            throw new Error("尚未完成当前同步后端的连接配置");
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
            provider: providers.provider,
            status: "syncing",
            configured: true,
            enabled: project.enabled,
            syncing: true,
            remotePrefix,
            lastError: null,
            deleteProtectionPending: null,
        });

        const ignore = this.getIgnoreOptions(project);
        const store = this.deps.createStore(providers);

        try {
            // 若切换了后端或远端路径前缀，清空旧目标基线以免误判删除
            const prevManifest = this.matchingManifest(providers, remotePrefix);
            const [localFiles, remoteFiles, existingConflictCopies] = await Promise.all([
                this.deps.localIO.scanFiles(ignore, abort.signal),
                this.scanRemoteMap(store, remotePrefix, ignore, abort.signal),
                this.collectExistingConflictCopies(prevManifest),
            ]);

            const plan = computeSyncPlan(localFiles, remoteFiles, prevManifest, {
                mode,
                conflictStrategy: project.conflictStrategy,
                deleteProtectionPercent: project.deleteProtectionPercent,
                forceDelete: options.forceDelete === true,
                now: this.now(),
                existingConflictCopies,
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

            // 以现有基线与尚未解决的冲突为基础构建新的 Manifest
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

            // 保留依然有效的待处理冲突（仅当原文件仍在且冲突副本尚未被移除）
            const nextPending: Record<string, PendingConflict> = {};
            if (prevManifest?.pendingConflicts) {
                for (const [path, pending] of Object.entries(prevManifest.pendingConflicts)) {
                    if (localFiles.has(path) && remoteFiles.has(path) && existingConflictCopies.has(pending.copyPath)) {
                        nextPending[path] = pending;
                        const prev = prevManifest.files[path];
                        if (prev) nextFiles[path] = prev;
                    }
                }
            }

            let uploaded = 0;
            let downloaded = 0;
            let deletedLocal = 0;
            let deletedRemote = 0;
            const newConflictPaths: string[] = [];

            const cleanupPreviousConflictCopy = async (path: string): Promise<void> => {
                const oldPending = prevManifest?.pendingConflicts?.[path];
                delete nextPending[path];
                if (oldPending && existingConflictCopies.has(oldPending.copyPath)) {
                    await this.deps.localIO.deleteFile(oldPending.copyPath, abort.signal).catch(() => {});
                }
            };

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
                        await cleanupPreviousConflictCopy(action.path);
                        uploaded += 1;
                        if (action.kind === "conflict-upload-local") newConflictPaths.push(action.path);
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
                        await cleanupPreviousConflictCopy(action.path);
                        downloaded += 1;
                        if (action.kind === "conflict-download-remote") newConflictPaths.push(action.path);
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
                            await cleanupPreviousConflictCopy(action.path);
                            return;
                        }

                        // 将远端版本保存为 .conflict-xxx 副本，并在 Manifest 中登记待处理冲突
                        const copyPath = action.conflictCopyPath ?? `${action.path}.conflict`;
                        await this.deps.localIO.writeFileBytes(copyPath, obj.bytes, abort.signal);
                        const prev = prevManifest?.files[action.path];
                        if (prev) {
                            nextFiles[action.path] = prev;
                        }
                        nextPending[action.path] = {
                            path: action.path,
                            copyPath,
                            remoteEtag: obj.etag || remote.etag,
                            remoteSize: obj.bytes.byteLength,
                            remoteLastModifiedMs: obj.lastModifiedMs,
                            detectedAt: this.now(),
                        };
                        downloaded += 1;
                        newConflictPaths.push(copyPath);
                        break;
                    }

                    case "delete-remote": {
                        await store.deleteObject(fullKey, abort.signal);
                        delete nextFiles[action.path];
                        await cleanupPreviousConflictCopy(action.path);
                        deletedRemote += 1;
                        break;
                    }

                    case "delete-local": {
                        await this.deps.localIO.deleteFile(action.path, abort.signal);
                        delete nextFiles[action.path];
                        await cleanupPreviousConflictCopy(action.path);
                        deletedLocal += 1;
                        break;
                    }
                }
            };

            try {
                await runWithConcurrency(plan.actions, project.concurrency, executeAction, abort.signal);
            } finally {
                // 即使中途失败/取消，也将已完成项的基线与冲突记录持久化
                const updatedAt = this.now();
                this.manifest = {remotePrefix: targetKey, updatedAt, files: nextFiles, pendingConflicts: nextPending};
                this.activeConflicts = conflictItemsOf(nextPending);
                await this.deps.manifestStore.save(this.manifest, this.logs).catch(() => {});
            }

            const finishedAt = this.now();
            const durationMs = Math.max(0, finishedAt - startedAt);
            const pendingCount = this.activeConflicts.length;
            const hasChanges = uploaded + downloaded + deletedLocal + deletedRemote > 0;

            let summary: string;
            if (hasChanges) {
                summary = `上传 ${uploaded}，下载 ${downloaded}，删本地 ${deletedLocal}，删云端 ${deletedRemote}${pendingCount > 0 ? `，待处理冲突 ${pendingCount}` : ""}`;
            } else if (pendingCount > 0) {
                summary = `尚有 ${pendingCount} 个冲突待处理（合并后删除副本再同步，或在面板直接选择）`;
            } else {
                summary = "已是最新，无文件变动";
            }

            const logStatus: SyncLogEntry["status"] = pendingCount > 0 || newConflictPaths.length > 0 ? "conflict" : "success";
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
                conflicts: newConflictPaths,
                message: summary,
            });
            await this.deps.manifestStore.save(this.manifest, this.logs);

            this.deps.onDiagnostic?.("info", "neko.s3-sync.completed", summary, {
                trigger: options.trigger,
                mode,
                durationMs,
                uploaded,
                downloaded,
                deletedLocal,
                deletedRemote,
                pendingConflicts: pendingCount,
            });

            this.emitState({
                ...this.state,
                status: pendingCount > 0 ? "conflict" : "success",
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
