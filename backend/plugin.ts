/**
 * `neko.s3-sync` 后端定义（包含 `server` 与 `project` 两个入口，支持 S3/R2、WebDAV、GitHub/Gitea、本地挂载目录）：
 *
 * 1. `server` 入口：提供 `s3AdminContract`，供设置页测试任意同步后端的连接并列出远端已有作品目录。
 * 2. `project` 入口：随每个打开的作品子进程激活（`onStartup`），读取当前作品的有效后端（支持单作品覆盖）并执行全生命周期同步。
 */

import {watch as fsWatch} from "node:fs";
import type {FSWatcher} from "node:fs";

import {Type} from "typebox";
import type {Static} from "typebox";

import {diagnosticsKey, hostClockKey, provideRemote} from "@notnotype/nb-plugin-sdk";
import type {RemoteSink, RuntimeClock} from "@notnotype/nb-plugin-sdk";
import {workspaceFilesKey} from "@notnotype/nb-plugin-sdk/files";
import {settingsKey} from "@notnotype/nb-plugin-sdk/settings";
import type {SettingsService} from "@notnotype/nb-plugin-sdk/settings";
import {defineRecord, storageKey} from "@notnotype/nb-plugin-sdk/storage";
import type {RecordHandle} from "@notnotype/nb-plugin-sdk/storage";

import {
    accessKeyIdSetting,
    autoSyncIntervalMinutesSetting,
    basePrefixSetting,
    bucketSetting,
    concurrencySetting,
    conflictStrategySetting,
    deleteProtectionPercentSetting,
    enabledSetting,
    endpointSetting,
    forcePathStyleSetting,
    gitApiBaseUrlSetting,
    gitBasePrefixSetting,
    gitBranchSetting,
    gitOwnerSetting,
    gitRepoSetting,
    gitTokenSetting,
    ignorePatternsSetting,
    localBasePrefixSetting,
    localSyncRootSetting,
    plugin,
    projectSyncContract,
    providerSetting,
    regionSetting,
    remoteProjectDirSetting,
    s3AdminContract,
    secretAccessKeySetting,
    SyncLogEntrySchema,
    syncOnCloseSetting,
    syncOnOpenSetting,
    syncOnSaveDelaySecondsSetting,
    syncProjectMetaSetting,
    webdavAuthTypeSetting,
    webdavBasePrefixSetting,
    webdavPasswordSetting,
    webdavUrlSetting,
    webdavUsernameSetting,
} from "../shared/contracts";
import {shouldIgnorePath} from "../shared/ignore";
import type {
    AllProviderConfigs,
    ProjectSyncConfig,
    ProjectSyncState,
    SyncLogEntry,
    SyncManifest,
} from "../shared/sync-types";
import {createLocalWorkspaceIO} from "./local-fs";
import {basePrefixOf, createRemoteStore, isProviderConfigured, validateProviderConfig} from "./provider-factory";
import {ProjectSyncRunner} from "./sync-runner";
import type {ManifestStore} from "./sync-runner";

const ManifestEntrySchema = Type.Object({
    localSha256: Type.String(),
    localSize: Type.Integer({minimum: 0}),
    localMtimeMs: Type.Number(),
    remoteEtag: Type.String(),
    remoteSize: Type.Integer({minimum: 0}),
    remoteLastModifiedMs: Type.Number(),
    syncedAt: Type.Number(),
}, {additionalProperties: false});

const PendingConflictSchema = Type.Object({
    path: Type.String(),
    copyPath: Type.String(),
    remoteEtag: Type.String(),
    remoteSize: Type.Integer({minimum: 0}),
    remoteLastModifiedMs: Type.Number(),
    detectedAt: Type.Number(),
}, {additionalProperties: false});

const SyncManifestSchema = Type.Object({
    remotePrefix: Type.String(),
    updatedAt: Type.Number(),
    files: Type.Record(Type.String(), ManifestEntrySchema),
    pendingConflicts: Type.Optional(Type.Record(Type.String(), PendingConflictSchema)),
}, {additionalProperties: false});

const SyncStorageRecordSchema = Type.Object({
    manifest: Type.Union([SyncManifestSchema, Type.Null()]),
    logs: Type.Array(SyncLogEntrySchema),
}, {additionalProperties: false});

type SyncStorageRecord = Static<typeof SyncStorageRecordSchema>;

/** 存放在项目本地 `.nbook/storage.sqlite` 中，不随作品文件上传，保证每台设备独立持有自己的同步基线。 */
const syncStateRecord = defineRecord({
    key: "sync-state",
    scope: "project",
    locality: "shared",
    version: 1,
    schema: SyncStorageRecordSchema,
    maxBytes: 1024 * 1024,
});

function readProviderConfigs(settings: SettingsService): AllProviderConfigs {
    return {
        provider: settings.get(providerSetting),
        s3: {
            endpoint: settings.get(endpointSetting),
            bucket: settings.get(bucketSetting),
            region: settings.get(regionSetting) || "auto",
            accessKeyId: settings.get(accessKeyIdSetting),
            secretAccessKey: settings.get(secretAccessKeySetting),
            forcePathStyle: settings.get(forcePathStyleSetting),
            basePrefix: settings.get(basePrefixSetting),
        },
        webdav: {
            url: settings.get(webdavUrlSetting),
            username: settings.get(webdavUsernameSetting),
            password: settings.get(webdavPasswordSetting),
            authType: settings.get(webdavAuthTypeSetting),
            basePrefix: settings.get(webdavBasePrefixSetting),
        },
        github: {
            apiBaseUrl: settings.get(gitApiBaseUrlSetting) || "https://api.github.com",
            owner: settings.get(gitOwnerSetting),
            repo: settings.get(gitRepoSetting),
            branch: settings.get(gitBranchSetting) || "main",
            token: settings.get(gitTokenSetting),
            basePrefix: settings.get(gitBasePrefixSetting),
        },
        local: {
            rootDir: settings.get(localSyncRootSetting),
            basePrefix: settings.get(localBasePrefixSetting),
        },
    };
}

function readProjectSyncConfig(settings: SettingsService): ProjectSyncConfig {
    return {
        enabled: settings.get(enabledSetting),
        remoteProjectDir: settings.get(remoteProjectDirSetting),
        syncOnOpen: settings.get(syncOnOpenSetting),
        syncOnClose: settings.get(syncOnCloseSetting),
        autoSyncIntervalMinutes: settings.get(autoSyncIntervalMinutesSetting),
        syncOnSaveDelaySeconds: settings.get(syncOnSaveDelaySecondsSetting),
        conflictStrategy: settings.get(conflictStrategySetting),
        deleteProtectionPercent: settings.get(deleteProtectionPercentSetting),
        syncProjectMeta: settings.get(syncProjectMetaSetting),
        ignorePatterns: settings.get(ignorePatternsSetting),
        concurrency: settings.get(concurrencySetting),
    };
}

function createStorageManifestStore(handle: RecordHandle<SyncStorageRecord>): ManifestStore {
    return {
        async load() {
            const snapshot = await handle.read();
            if (snapshot.status === "ok") {
                return {manifest: snapshot.value.manifest, logs: snapshot.value.logs};
            }
            return {manifest: null, logs: []};
        },
        async save(manifest: SyncManifest | null, logs: ReadonlyArray<SyncLogEntry>) {
            const payload: SyncStorageRecord = {
                manifest: manifest
                    ? {
                        remotePrefix: manifest.remotePrefix,
                        updatedAt: manifest.updatedAt,
                        files: {...manifest.files},
                        ...(manifest.pendingConflicts ? {pendingConflicts: {...manifest.pendingConflicts}} : {}),
                    }
                    : null,
                logs: [...logs],
            };
            for (let attempt = 0; attempt < 3; attempt += 1) {
                const current = await handle.read();
                if (current.status === "error") return;
                const damaged = current.status === "corrupt" || current.status === "unsupported-version";
                const saved = damaged
                    ? await handle.reset(payload, {expect: current.revision})
                    : await handle.save(payload, {expect: current.revision});
                if (saved.ok || saved.code !== "conflict") return;
            }
        },
    };
}

const CLOSE_SYNC_TIMEOUT_MS = 12_000;
const RECENT_SYNC_DEDUP_MS = 5_000;

export const backendPlugin = plugin.definition([
    // === 1. Server 入口：测试任意同步后端连接 ===
    plugin.entry({
        id: "server",
        location: "server",
        dependencies: [{key: settingsKey}, {key: diagnosticsKey}],
        remoteProvides: [s3AdminContract],
        activate: (context) => {
            const settings = context.services.require(settingsKey);
            const diagnostics = context.services.require(diagnosticsKey);

            return {
                remote: [
                    provideRemote(s3AdminContract, () => ({
                        methods: {
                            testConnection: async (input, {signal, ok, fail}) => {
                                const saved = readProviderConfigs(settings);
                                const merged: AllProviderConfigs = {
                                    provider: input.provider ?? saved.provider,
                                    s3: {
                                        endpoint: input.endpoint ?? saved.s3.endpoint,
                                        bucket: input.bucket ?? saved.s3.bucket,
                                        region: (input.region ?? saved.s3.region) || "auto",
                                        accessKeyId: input.accessKeyId ?? saved.s3.accessKeyId,
                                        secretAccessKey: input.secretAccessKey ?? saved.s3.secretAccessKey,
                                        forcePathStyle: input.forcePathStyle ?? saved.s3.forcePathStyle,
                                        basePrefix: input.basePrefix ?? saved.s3.basePrefix,
                                    },
                                    webdav: {
                                        url: input.webdavUrl ?? saved.webdav.url,
                                        username: input.webdavUsername ?? saved.webdav.username,
                                        password: input.webdavPassword ?? saved.webdav.password,
                                        authType: input.webdavAuthType ?? saved.webdav.authType,
                                        basePrefix: input.webdavBasePrefix ?? saved.webdav.basePrefix,
                                    },
                                    github: {
                                        apiBaseUrl: (input.gitApiBaseUrl ?? saved.github.apiBaseUrl) || "https://api.github.com",
                                        owner: input.gitOwner ?? saved.github.owner,
                                        repo: input.gitRepo ?? saved.github.repo,
                                        branch: (input.gitBranch ?? saved.github.branch) || "main",
                                        token: input.gitToken ?? saved.github.token,
                                        basePrefix: input.gitBasePrefix ?? saved.github.basePrefix,
                                    },
                                    local: {
                                        rootDir: input.localSyncRoot ?? saved.local.rootDir,
                                        basePrefix: input.localBasePrefix ?? saved.local.basePrefix,
                                    },
                                };

                                const invalid = validateProviderConfig(merged);
                                if (invalid !== null) {
                                    return fail("invalid-config", {message: invalid});
                                }
                                try {
                                    const store = createRemoteStore(merged);
                                    const result = await store.testConnection(basePrefixOf(merged), signal);
                                    return ok({
                                        latencyMs: result.latencyMs,
                                        remoteProjects: [...result.remoteProjects],
                                    });
                                } catch (error) {
                                    const message = error instanceof Error ? error.message : String(error);
                                    diagnostics.record({
                                        level: "warn",
                                        event: "neko.s3-sync.test-failed",
                                        message,
                                        data: {provider: merged.provider},
                                        source: {plugin: plugin.id, entry: "server"},
                                    });
                                    return fail("connection-failed", {message});
                                }
                            },
                        },
                        events: {},
                    })),
                ],
            };
        },
    }),

    // === 2. Project 入口：作品级全生命周期同步 ===
    plugin.entry({
        id: "project",
        location: "project",
        activationEvents: ["onStartup"],
        dependencies: [
            {key: settingsKey},
            {key: storageKey},
            {key: workspaceFilesKey},
            {key: hostClockKey},
            {key: diagnosticsKey},
        ],
        remoteProvides: [projectSyncContract],
        activate: async (context) => {
            const settings = context.services.require(settingsKey);
            const storage = context.services.require(storageKey);
            const workspaceFiles = context.services.require(workspaceFilesKey);
            const clock: RuntimeClock = context.services.require(hostClockKey);
            const diagnostics = context.services.require(diagnosticsKey);

            const rootRes = await workspaceFiles.readPath("project://");
            if (!rootRes.ok) {
                throw new Error(`无法解析当前作品目录路径：${rootRes.code}`);
            }
            const projectRootPath = rootRes.value.path;

            const opened = await storage.open(syncStateRecord);
            if (!opened.ok) {
                throw new Error(`无法打开同步本地状态库：${opened.code}（${opened.detail}）`);
            }

            const sinks = new Set<{readonly sink: RemoteSink<ProjectSyncState>; pushed: boolean}>();

            const emitState = (next: ProjectSyncState): void => {
                for (const watcher of sinks) {
                    watcher.pushed = true;
                    watcher.sink.next(next);
                }
            };

            const runner = new ProjectSyncRunner({
                localIO: createLocalWorkspaceIO(projectRootPath, workspaceFiles),
                manifestStore: createStorageManifestStore(opened.handle),
                getConfig: () => ({
                    providers: readProviderConfigs(settings),
                    project: readProjectSyncConfig(settings),
                }),
                createStore: (providers) => createRemoteStore(providers, {localProjectRoot: projectRootPath}),
                now: () => clock.now(),
                onStateChange: emitState,
                onDiagnostic: (level, event, message, data) => {
                    diagnostics.record({
                        level,
                        event,
                        message,
                        data,
                        source: {plugin: plugin.id, entry: "project"},
                    });
                },
            });

            await runner.init();

            let intervalCancel: (() => void) | null = null;
            let startupCancel: (() => void) | null = null;
            let saveDebounceCancel: (() => void) | null = null;
            let watcher: FSWatcher | null = null;

            const canAutoSync = (): boolean => {
                const providers = readProviderConfigs(settings);
                const project = readProjectSyncConfig(settings);
                return project.enabled && isProviderConfigured(providers) && !context.signal.aborted;
            };

            const triggerBackgroundSync = (trigger: "startup" | "interval" | "save" | "window-leave"): boolean => {
                if (!canAutoSync() || runner.isSyncing()) return false;
                if (trigger === "window-leave") {
                    const last = runner.getState().lastSyncAt;
                    if (last !== null && clock.now() - last < RECENT_SYNC_DEDUP_MS) return false;
                }
                void runner.sync({mode: "bidirectional", trigger}).catch(() => {});
                return true;
            };

            const armIntervalTimer = (): void => {
                intervalCancel?.();
                intervalCancel = null;
                if (context.signal.aborted) return;
                const project = readProjectSyncConfig(settings);
                const providers = readProviderConfigs(settings);
                if (!project.enabled || !isProviderConfigured(providers) || project.autoSyncIntervalMinutes <= 0) return;

                const delayMs = project.autoSyncIntervalMinutes * 60_000;
                const scheduleNext = (): void => {
                    if (context.signal.aborted) return;
                    intervalCancel = clock.schedule(() => {
                        triggerBackgroundSync("interval");
                        scheduleNext();
                    }, delayMs);
                };
                scheduleNext();
            };

            const closeWatcher = (): void => {
                saveDebounceCancel?.();
                saveDebounceCancel = null;
                if (watcher !== null) {
                    try {
                        watcher.close();
                    } catch {
                        // ignore
                    }
                    watcher = null;
                }
            };

            const armSaveWatcher = (): void => {
                closeWatcher();
                if (context.signal.aborted) return;
                const project = readProjectSyncConfig(settings);
                const providers = readProviderConfigs(settings);
                if (!project.enabled || !isProviderConfigured(providers) || project.syncOnSaveDelaySeconds <= 0) return;

                try {
                    watcher = fsWatch(projectRootPath, {recursive: true}, (_eventType, filename) => {
                        if (!filename || runner.isSyncing() || context.signal.aborted) return;
                        const rel = String(filename);
                        const cfg = readProjectSyncConfig(settings);
                        if (shouldIgnorePath(rel, {syncProjectMeta: cfg.syncProjectMeta, extraPatterns: cfg.ignorePatterns})) {
                            return;
                        }
                        saveDebounceCancel?.();
                        saveDebounceCancel = clock.schedule(() => {
                            saveDebounceCancel = null;
                            triggerBackgroundSync("save");
                        }, cfg.syncOnSaveDelaySeconds * 1000);
                    });
                    watcher.on("error", () => {
                        closeWatcher();
                    });
                } catch {
                    closeWatcher();
                }
            };

            settings.onDidChange(() => {
                runner.refreshStaticState();
                armIntervalTimer();
                armSaveWatcher();
            });

            armIntervalTimer();
            armSaveWatcher();

            if (canAutoSync() && readProjectSyncConfig(settings).syncOnOpen) {
                startupCancel = clock.schedule(() => {
                    startupCancel = null;
                    triggerBackgroundSync("startup");
                }, 800);
            }

            context.onStop(async () => {
                startupCancel?.();
                startupCancel = null;
                intervalCancel?.();
                intervalCancel = null;
                closeWatcher();

                const project = readProjectSyncConfig(settings);
                const providers = readProviderConfigs(settings);
                if (!project.enabled || !project.syncOnClose || !isProviderConfigured(providers)) return;
                if (runner.isSyncing()) return;
                const last = runner.getState().lastSyncAt;
                if (last !== null && clock.now() - last < RECENT_SYNC_DEDUP_MS) return;

                try {
                    await runner.sync({
                        mode: "bidirectional",
                        trigger: "close",
                        timeoutMs: CLOSE_SYNC_TIMEOUT_MS,
                    });
                } catch {
                    // ignore
                }
            });

            return {
                remote: [
                    provideRemote(projectSyncContract, () => ({
                        methods: {
                            getState: async (_input, {ok}) => ok(runner.refreshStaticState()),
                            previewPlan: async ({mode}, {signal, ok, fail}) => {
                                if (!isProviderConfigured(readProviderConfigs(settings))) {
                                    return fail("not-configured", {message: "尚未完成当前同步后端的连接配置"});
                                }
                                try {
                                    const plan = await runner.previewPlan(mode ?? "bidirectional", signal);
                                    return ok({
                                        ...plan,
                                        actions: plan.actions.map((a) => ({...a})),
                                    });
                                } catch (error) {
                                    return fail("sync-failed", {message: error instanceof Error ? error.message : String(error)});
                                }
                            },
                            syncNow: async ({mode, forceDelete, trigger}, {ok, fail}) => {
                                if (!isProviderConfigured(readProviderConfigs(settings))) {
                                    return fail("not-configured", {message: "尚未完成当前同步后端的连接配置"});
                                }
                                if (runner.isSyncing()) {
                                    return fail("already-syncing", {message: "当前作品正在同步中"});
                                }
                                try {
                                    const next = await runner.sync({
                                        mode: mode ?? "bidirectional",
                                        forceDelete: forceDelete === true,
                                        trigger: trigger ?? "manual",
                                    });
                                    return ok(next);
                                } catch (error) {
                                    return fail("sync-failed", {message: error instanceof Error ? error.message : String(error)});
                                }
                            },
                            resolveConflict: async ({path, choice}, {ok, fail}) => {
                                if (!isProviderConfigured(readProviderConfigs(settings))) {
                                    return fail("not-configured", {message: "尚未完成当前同步后端的连接配置"});
                                }
                                if (runner.isSyncing()) {
                                    return fail("already-syncing", {message: "当前作品正在同步中"});
                                }
                                try {
                                    const next = await runner.resolveConflict(path, choice);
                                    return ok(next);
                                } catch (error) {
                                    return fail("sync-failed", {message: error instanceof Error ? error.message : String(error)});
                                }
                            },
                            cancelSync: async (_input, {ok}) => ok({cancelled: runner.cancelSync()}),
                            resetBaseline: async (_input, {ok}) => ok(await runner.resetBaseline()),
                            notifyWindowClosing: async (_input, {ok}) => {
                                const project = readProjectSyncConfig(settings);
                                if (!project.syncOnClose) return ok({triggered: false});
                                return ok({triggered: triggerBackgroundSync("window-leave")});
                            },
                        },
                        events: {
                            stateChanged: {
                                subscribe: async (_filter, sink, {signal}) => {
                                    if (signal.aborted) return;
                                    const entry = {sink, pushed: false};
                                    sinks.add(entry);
                                    signal.addEventListener("abort", () => sinks.delete(entry), {once: true});
                                    const snapshot = runner.refreshStaticState();
                                    if (!entry.pushed) {
                                        sink.next(snapshot);
                                    }
                                },
                            },
                        },
                    })),
                ],
            };
        },
    }),
]);
