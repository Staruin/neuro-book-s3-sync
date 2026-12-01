/**
 * `neko.s3-sync` 后端定义（包含 `server` 与 `project` 两个入口）：
 *
 * 1. `server` 入口：提供 `s3AdminContract`，供设置页在未打开任何作品时即可测试 Cloudflare R2 / S3 连接并列出远端目录。
 * 2. `project` 入口：随每个打开的作品子进程激活（`onStartup`），负责：
 *    - 从 `nbook.storage`（`.nbook/storage.sqlite`）读写本机上次同步基线与历史日志；
 *    - 打开时自动同步（`syncOnOpen`）；
 *    - 定时自动同步（`autoSyncIntervalMinutes`，经 `hostClockKey` 调度并随设置热更新）；
 *    - 可选本地改动防抖同步（`syncOnSaveDelaySeconds`）；
 *    - 窗口离开或进程有序关闭时快速增量同步（`syncOnClose`，限时 12 秒，安全落在 20 秒停止上限内）；
 *    - 提供 `projectSyncContract` 供侧栏视图、状态栏与命令面板实时控制和订阅。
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
    ignorePatternsSetting,
    plugin,
    projectSyncContract,
    regionSetting,
    remoteProjectDirSetting,
    s3AdminContract,
    secretAccessKeySetting,
    SyncLogEntrySchema,
    syncOnCloseSetting,
    syncOnOpenSetting,
    syncOnSaveDelaySecondsSetting,
    syncProjectMetaSetting,
} from "../shared/contracts";
import {shouldIgnorePath} from "../shared/ignore";
import type {
    ProjectSyncConfig,
    ProjectSyncState,
    S3ConnectionConfig,
    SyncLogEntry,
    SyncManifest,
} from "../shared/sync-types";
import {createLocalWorkspaceIO} from "./local-fs";
import {isS3Configured, S3Client, validateS3Config} from "./s3-client";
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

function readS3Config(settings: SettingsService): S3ConnectionConfig {
    return {
        endpoint: settings.get(endpointSetting),
        bucket: settings.get(bucketSetting),
        region: settings.get(regionSetting) || "auto",
        accessKeyId: settings.get(accessKeyIdSetting),
        secretAccessKey: settings.get(secretAccessKeySetting),
        forcePathStyle: settings.get(forcePathStyleSetting),
        basePrefix: settings.get(basePrefixSetting),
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
    // === 1. Server 入口：测试连接 ===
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
                                const saved = readS3Config(settings);
                                const merged: S3ConnectionConfig = {
                                    endpoint: input.endpoint ?? saved.endpoint,
                                    bucket: input.bucket ?? saved.bucket,
                                    region: (input.region ?? saved.region) || "auto",
                                    accessKeyId: input.accessKeyId ?? saved.accessKeyId,
                                    secretAccessKey: input.secretAccessKey ?? saved.secretAccessKey,
                                    forcePathStyle: input.forcePathStyle ?? saved.forcePathStyle,
                                    basePrefix: input.basePrefix ?? saved.basePrefix,
                                };
                                const invalid = validateS3Config(merged);
                                if (invalid !== null) {
                                    return fail("invalid-config", {message: invalid});
                                }
                                try {
                                    const client = new S3Client(merged);
                                    const result = await client.testConnection(merged.basePrefix, signal);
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
                                        data: {endpoint: merged.endpoint, bucket: merged.bucket},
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

            // 解析当前作品在磁盘上的真实根路径
            const rootRes = await workspaceFiles.readPath("project://");
            if (!rootRes.ok) {
                throw new Error(`无法解析当前作品目录路径：${rootRes.code}`);
            }
            const projectRootPath = rootRes.value.path;

            const opened = await storage.open(syncStateRecord);
            if (!opened.ok) {
                throw new Error(`无法打开 S3 同步本地状态库：${opened.code}（${opened.detail}）`);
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
                    s3: readS3Config(settings),
                    project: readProjectSyncConfig(settings),
                }),
                createStore: (config) => new S3Client(config),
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
                const s3 = readS3Config(settings);
                const project = readProjectSyncConfig(settings);
                return project.enabled && isS3Configured(s3) && !context.signal.aborted;
            };

            const triggerBackgroundSync = (trigger: "startup" | "interval" | "save" | "window-leave"): boolean => {
                if (!canAutoSync() || runner.isSyncing()) return false;
                if (trigger === "window-leave") {
                    const last = runner.getState().lastSyncAt;
                    if (last !== null && clock.now() - last < RECENT_SYNC_DEDUP_MS) return false;
                }
                void runner.sync({mode: "bidirectional", trigger}).catch(() => {
                    // 错误已记录在 state 与诊断日志中，不抛出未处理拒绝
                });
                return true;
            };

            const armIntervalTimer = (): void => {
                intervalCancel?.();
                intervalCancel = null;
                if (context.signal.aborted) return;
                const project = readProjectSyncConfig(settings);
                const s3 = readS3Config(settings);
                if (!project.enabled || !isS3Configured(s3) || project.autoSyncIntervalMinutes <= 0) return;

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
                        // 忽略关闭 watcher 时的平台错误
                    }
                    watcher = null;
                }
            };

            const armSaveWatcher = (): void => {
                closeWatcher();
                if (context.signal.aborted) return;
                const project = readProjectSyncConfig(settings);
                const s3 = readS3Config(settings);
                if (!project.enabled || !isS3Configured(s3) || project.syncOnSaveDelaySeconds <= 0) return;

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
                    // 部分平台或网络文件系统不支持 recursive watch，静默降级为定时与开关同步
                    closeWatcher();
                }
            };

            // 监听设置变更，动态重载定时器、文件监视与界面展示状态
            settings.onDidChange(() => {
                runner.refreshStaticState();
                armIntervalTimer();
                armSaveWatcher();
            });

            armIntervalTimer();
            armSaveWatcher();

            // 打开作品时自动同步一次（略微延迟 800ms，不阻塞工作台首屏渲染）
            if (canAutoSync() && readProjectSyncConfig(settings).syncOnOpen) {
                startupCancel = clock.schedule(() => {
                    startupCancel = null;
                    triggerBackgroundSync("startup");
                }, 800);
            }

            // 进程有序关闭时的清理与最后一次增量同步（限时 12 秒，确保不触碰 20 秒停止上限）
            context.onStop(async () => {
                startupCancel?.();
                startupCancel = null;
                intervalCancel?.();
                intervalCancel = null;
                closeWatcher();

                const project = readProjectSyncConfig(settings);
                const s3 = readS3Config(settings);
                if (!project.enabled || !project.syncOnClose || !isS3Configured(s3)) return;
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
                    // 关闭期间的网络失败写入诊断即可，不阻断退出流程
                }
            });

            return {
                remote: [
                    provideRemote(projectSyncContract, () => ({
                        methods: {
                            getState: async (_input, {ok}) => ok(runner.refreshStaticState()),
                            previewPlan: async ({mode}, {signal, ok, fail}) => {
                                if (!isS3Configured(readS3Config(settings))) {
                                    return fail("not-configured", {message: "尚未完成 S3 / R2 连接配置"});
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
                                if (!isS3Configured(readS3Config(settings))) {
                                    return fail("not-configured", {message: "尚未完成 S3 / R2 连接配置"});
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
                                if (!isS3Configured(readS3Config(settings))) {
                                    return fail("not-configured", {message: "尚未完成 S3 / R2 连接配置"});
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
