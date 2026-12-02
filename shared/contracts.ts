/**
 * `neko.s3-sync` 插件公共合同（v0.2.0 多后端统一架构）：
 * - 保留插件 id `neko.s3-sync` 及全部 S3 既有设置键，确保旧版升级零配置丢失；
 * - 新增 `provider` 设置（支持用户层全局默认 + 作品层单书覆盖），以及 WebDAV、GitHub/Gitea、本地挂载目录连接配置；
 * - 两条远程服务合同：`s3AdminContract`（server 测试任意后端连接）与 `projectSyncContract`（project 作品级同步）。
 */

import {Type} from "typebox";

import {definePlugin, remoteService} from "@notnotype/nb-plugin-sdk";
import {command} from "@notnotype/nb-plugin-sdk/commands";
import {setting} from "@notnotype/nb-plugin-sdk/settings";
import {pluginText} from "@notnotype/nb-plugin-sdk/text";

export const plugin = definePlugin({
    id: "neko.s3-sync",
    version: "0.2.0",
    locations: ["server", "project", "browser"],
});

export const text = pluginText<typeof import("../locales/zh-CN.json")>(plugin.id);

export const SETTINGS_PAGE = "main";
export const SETTINGS_SECTION = `${plugin.id}.${SETTINGS_PAGE}` as const;

export const SyncProviderSchema = Type.Union([
    Type.Literal("s3"),
    Type.Literal("webdav"),
    Type.Literal("github"),
    Type.Literal("local"),
]);

export const WebDavAuthTypeSchema = Type.Union([
    Type.Literal("auto"),
    Type.Literal("basic"),
]);

// === 0. 后端选择（支持用户默认 + 单作品覆盖）===

export const providerSetting = setting(plugin, {
    name: "provider",
    schema: SyncProviderSchema,
    default: "s3",
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.provider.description"),
    section: SETTINGS_SECTION,
});

// === 1. S3 / R2 连接配置（仅允许用户层，防止凭据写入作品目录）===

export const endpointSetting = setting(plugin, {
    name: "endpoint",
    schema: Type.String({maxLength: 512}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.endpoint.description"),
    section: SETTINGS_SECTION,
});

export const bucketSetting = setting(plugin, {
    name: "bucket",
    schema: Type.String({maxLength: 128}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.bucket.description"),
    section: SETTINGS_SECTION,
});

export const regionSetting = setting(plugin, {
    name: "region",
    schema: Type.String({maxLength: 64}),
    default: "auto",
    layers: ["user"],
    applies: "now",
    description: text("settings.region.description"),
    section: SETTINGS_SECTION,
});

export const accessKeyIdSetting = setting(plugin, {
    name: "accessKeyId",
    schema: Type.String({maxLength: 256}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.accessKeyId.description"),
    section: SETTINGS_SECTION,
});

export const secretAccessKeySetting = setting(plugin, {
    name: "secretAccessKey",
    schema: Type.String({maxLength: 512}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.secretAccessKey.description"),
    section: SETTINGS_SECTION,
});

export const forcePathStyleSetting = setting(plugin, {
    name: "forcePathStyle",
    schema: Type.Boolean(),
    default: true,
    layers: ["user"],
    applies: "now",
    description: text("settings.forcePathStyle.description"),
    section: SETTINGS_SECTION,
});

export const basePrefixSetting = setting(plugin, {
    name: "basePrefix",
    schema: Type.String({maxLength: 256}),
    default: "neuro-book",
    layers: ["user"],
    applies: "now",
    description: text("settings.basePrefix.description"),
    section: SETTINGS_SECTION,
});

// === 2. WebDAV 连接配置（仅用户层）===

export const webdavUrlSetting = setting(plugin, {
    name: "webdavUrl",
    schema: Type.String({maxLength: 512}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.webdavUrl.description"),
    section: SETTINGS_SECTION,
});

export const webdavUsernameSetting = setting(plugin, {
    name: "webdavUsername",
    schema: Type.String({maxLength: 256}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.webdavUsername.description"),
    section: SETTINGS_SECTION,
});

export const webdavPasswordSetting = setting(plugin, {
    name: "webdavPassword",
    schema: Type.String({maxLength: 512}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.webdavPassword.description"),
    section: SETTINGS_SECTION,
});

export const webdavAuthTypeSetting = setting(plugin, {
    name: "webdavAuthType",
    schema: WebDavAuthTypeSchema,
    default: "auto",
    layers: ["user"],
    applies: "now",
    description: text("settings.webdavAuthType.description"),
    section: SETTINGS_SECTION,
});

export const webdavBasePrefixSetting = setting(plugin, {
    name: "webdavBasePrefix",
    schema: Type.String({maxLength: 256}),
    default: "neuro-book",
    layers: ["user"],
    applies: "now",
    description: text("settings.webdavBasePrefix.description"),
    section: SETTINGS_SECTION,
});

// === 3. GitHub / Gitea 连接配置（仅用户层）===

export const gitApiBaseUrlSetting = setting(plugin, {
    name: "gitApiBaseUrl",
    schema: Type.String({maxLength: 512}),
    default: "https://api.github.com",
    layers: ["user"],
    applies: "now",
    description: text("settings.gitApiBaseUrl.description"),
    section: SETTINGS_SECTION,
});

export const gitOwnerSetting = setting(plugin, {
    name: "gitOwner",
    schema: Type.String({maxLength: 128}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.gitOwner.description"),
    section: SETTINGS_SECTION,
});

export const gitRepoSetting = setting(plugin, {
    name: "gitRepo",
    schema: Type.String({maxLength: 128}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.gitRepo.description"),
    section: SETTINGS_SECTION,
});

export const gitBranchSetting = setting(plugin, {
    name: "gitBranch",
    schema: Type.String({maxLength: 128}),
    default: "main",
    layers: ["user"],
    applies: "now",
    description: text("settings.gitBranch.description"),
    section: SETTINGS_SECTION,
});

export const gitTokenSetting = setting(plugin, {
    name: "gitToken",
    schema: Type.String({maxLength: 512}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.gitToken.description"),
    section: SETTINGS_SECTION,
});

export const gitBasePrefixSetting = setting(plugin, {
    name: "gitBasePrefix",
    schema: Type.String({maxLength: 256}),
    default: "neuro-book",
    layers: ["user"],
    applies: "now",
    description: text("settings.gitBasePrefix.description"),
    section: SETTINGS_SECTION,
});

// === 4. 本地 / 挂载目录配置（仅用户层）===

export const localSyncRootSetting = setting(plugin, {
    name: "localSyncRoot",
    schema: Type.String({maxLength: 1024}),
    default: "",
    layers: ["user"],
    applies: "now",
    description: text("settings.localSyncRoot.description"),
    section: SETTINGS_SECTION,
});

export const localBasePrefixSetting = setting(plugin, {
    name: "localBasePrefix",
    schema: Type.String({maxLength: 256}),
    default: "neuro-book",
    layers: ["user"],
    applies: "now",
    description: text("settings.localBasePrefix.description"),
    section: SETTINGS_SECTION,
});

// === 5. 同步触发与策略配置（用户层设默认，作品层可按书覆盖）===

export const enabledSetting = setting(plugin, {
    name: "enabled",
    schema: Type.Boolean(),
    default: true,
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.enabled.description"),
    section: SETTINGS_SECTION,
});

export const remoteProjectDirSetting = setting(plugin, {
    name: "remoteProjectDir",
    schema: Type.String({maxLength: 256}),
    default: "",
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.remoteProjectDir.description"),
    section: SETTINGS_SECTION,
});

export const syncOnOpenSetting = setting(plugin, {
    name: "syncOnOpen",
    schema: Type.Boolean(),
    default: true,
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.syncOnOpen.description"),
    section: SETTINGS_SECTION,
});

export const syncOnCloseSetting = setting(plugin, {
    name: "syncOnClose",
    schema: Type.Boolean(),
    default: true,
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.syncOnClose.description"),
    section: SETTINGS_SECTION,
});

export const autoSyncIntervalMinutesSetting = setting(plugin, {
    name: "autoSyncIntervalMinutes",
    schema: Type.Integer({minimum: 0, maximum: 1440}),
    default: 5,
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.autoSyncIntervalMinutes.description"),
    section: SETTINGS_SECTION,
});

export const syncOnSaveDelaySecondsSetting = setting(plugin, {
    name: "syncOnSaveDelaySeconds",
    schema: Type.Integer({minimum: 0, maximum: 300}),
    default: 0,
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.syncOnSaveDelaySeconds.description"),
    section: SETTINGS_SECTION,
});

export const ConflictStrategySchema = Type.Union([
    Type.Literal("keep-both"),
    Type.Literal("newer"),
    Type.Literal("local-wins"),
    Type.Literal("remote-wins"),
]);

export const conflictStrategySetting = setting(plugin, {
    name: "conflictStrategy",
    schema: ConflictStrategySchema,
    default: "keep-both",
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.conflictStrategy.description"),
    section: SETTINGS_SECTION,
});

export const deleteProtectionPercentSetting = setting(plugin, {
    name: "deleteProtectionPercent",
    schema: Type.Integer({minimum: 0, maximum: 100}),
    default: 50,
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.deleteProtectionPercent.description"),
    section: SETTINGS_SECTION,
});

export const syncProjectMetaSetting = setting(plugin, {
    name: "syncProjectMeta",
    schema: Type.Boolean(),
    default: true,
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.syncProjectMeta.description"),
    section: SETTINGS_SECTION,
});

export const ignorePatternsSetting = setting(plugin, {
    name: "ignorePatterns",
    schema: Type.String({maxLength: 4000}),
    default: "",
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.ignorePatterns.description"),
    section: SETTINGS_SECTION,
});

export const concurrencySetting = setting(plugin, {
    name: "concurrency",
    schema: Type.Integer({minimum: 1, maximum: 16}),
    default: 4,
    layers: ["user", "project"],
    applies: "now",
    description: text("settings.concurrency.description"),
    section: SETTINGS_SECTION,
});

export const ALL_SETTINGS = [
    providerSetting,
    endpointSetting,
    bucketSetting,
    regionSetting,
    accessKeyIdSetting,
    secretAccessKeySetting,
    forcePathStyleSetting,
    basePrefixSetting,
    webdavUrlSetting,
    webdavUsernameSetting,
    webdavPasswordSetting,
    webdavAuthTypeSetting,
    webdavBasePrefixSetting,
    gitApiBaseUrlSetting,
    gitOwnerSetting,
    gitRepoSetting,
    gitBranchSetting,
    gitTokenSetting,
    gitBasePrefixSetting,
    localSyncRootSetting,
    localBasePrefixSetting,
    enabledSetting,
    remoteProjectDirSetting,
    syncOnOpenSetting,
    syncOnCloseSetting,
    autoSyncIntervalMinutesSetting,
    syncOnSaveDelaySecondsSetting,
    conflictStrategySetting,
    deleteProtectionPercentSetting,
    syncProjectMetaSetting,
    ignorePatternsSetting,
    concurrencySetting,
] as const;

// === 6. 远程服务合同 Schema（纯 JSON Schema）===

const EmptySchema = Type.Object({}, {additionalProperties: false});

export const SyncModeSchema = Type.Union([
    Type.Literal("bidirectional"),
    Type.Literal("push"),
    Type.Literal("pull"),
]);

export const SyncTriggerSchema = Type.Union([
    Type.Literal("startup"),
    Type.Literal("interval"),
    Type.Literal("save"),
    Type.Literal("close"),
    Type.Literal("manual"),
    Type.Literal("window-leave"),
]);

export const SyncStatusKindSchema = Type.Union([
    Type.Literal("idle"),
    Type.Literal("syncing"),
    Type.Literal("success"),
    Type.Literal("conflict"),
    Type.Literal("warning"),
    Type.Literal("error"),
    Type.Literal("unconfigured"),
]);

export const DeleteProtectionBlockSchema = Type.Object({
    side: Type.Union([Type.Literal("local"), Type.Literal("remote")]),
    deleteCount: Type.Integer({minimum: 0}),
    baselineCount: Type.Integer({minimum: 0}),
    deletePercent: Type.Integer({minimum: 0}),
    thresholdPercent: Type.Integer({minimum: 0}),
}, {additionalProperties: false});

export const SyncLogEntrySchema = Type.Object({
    id: Type.String(),
    timestamp: Type.Number(),
    trigger: SyncTriggerSchema,
    mode: SyncModeSchema,
    status: Type.Union([
        Type.Literal("success"),
        Type.Literal("conflict"),
        Type.Literal("warning"),
        Type.Literal("error"),
    ]),
    durationMs: Type.Integer({minimum: 0}),
    uploaded: Type.Integer({minimum: 0}),
    downloaded: Type.Integer({minimum: 0}),
    deletedLocal: Type.Integer({minimum: 0}),
    deletedRemote: Type.Integer({minimum: 0}),
    conflicts: Type.Array(Type.String()),
    message: Type.String(),
}, {additionalProperties: false});

export const ConflictItemSchema = Type.Object({
    path: Type.String(),
    copyPath: Type.String(),
}, {additionalProperties: false});

export const ConflictResolutionChoiceSchema = Type.Union([
    Type.Literal("use-local"),
    Type.Literal("use-remote"),
]);

export const ProjectSyncStateSchema = Type.Object({
    provider: SyncProviderSchema,
    status: SyncStatusKindSchema,
    configured: Type.Boolean(),
    enabled: Type.Boolean(),
    syncing: Type.Boolean(),
    projectName: Type.String(),
    remotePrefix: Type.String(),
    lastSyncAt: Type.Union([Type.Number(), Type.Null()]),
    lastSummary: Type.String(),
    lastError: Type.Union([Type.String(), Type.Null()]),
    activeConflicts: Type.Array(ConflictItemSchema),
    deleteProtectionPending: Type.Union([DeleteProtectionBlockSchema, Type.Null()]),
    logs: Type.Array(SyncLogEntrySchema),
}, {additionalProperties: false});

export const SyncActionSchema = Type.Object({
    kind: Type.Union([
        Type.Literal("upload"),
        Type.Literal("download"),
        Type.Literal("delete-remote"),
        Type.Literal("delete-local"),
        Type.Literal("conflict-keep-both"),
        Type.Literal("conflict-upload-local"),
        Type.Literal("conflict-download-remote"),
    ]),
    path: Type.String(),
    conflictCopyPath: Type.Optional(Type.String()),
    reason: Type.String(),
    localSize: Type.Optional(Type.Integer({minimum: 0})),
    remoteSize: Type.Optional(Type.Integer({minimum: 0})),
}, {additionalProperties: false});

export const SyncPlanSchema = Type.Object({
    actions: Type.Array(SyncActionSchema),
    unchangedCount: Type.Integer({minimum: 0}),
    uploads: Type.Integer({minimum: 0}),
    downloads: Type.Integer({minimum: 0}),
    remoteDeletes: Type.Integer({minimum: 0}),
    localDeletes: Type.Integer({minimum: 0}),
    conflicts: Type.Integer({minimum: 0}),
    deleteProtectionBlocked: Type.Union([DeleteProtectionBlockSchema, Type.Null()]),
}, {additionalProperties: false});

export const ConnectionTestInputSchema = Type.Object({
    provider: Type.Optional(SyncProviderSchema),
    // S3
    endpoint: Type.Optional(Type.String()),
    bucket: Type.Optional(Type.String()),
    region: Type.Optional(Type.String()),
    accessKeyId: Type.Optional(Type.String()),
    secretAccessKey: Type.Optional(Type.String()),
    forcePathStyle: Type.Optional(Type.Boolean()),
    basePrefix: Type.Optional(Type.String()),
    // WebDAV
    webdavUrl: Type.Optional(Type.String()),
    webdavUsername: Type.Optional(Type.String()),
    webdavPassword: Type.Optional(Type.String()),
    webdavAuthType: Type.Optional(WebDavAuthTypeSchema),
    webdavBasePrefix: Type.Optional(Type.String()),
    // GitHub / Gitea
    gitApiBaseUrl: Type.Optional(Type.String()),
    gitOwner: Type.Optional(Type.String()),
    gitRepo: Type.Optional(Type.String()),
    gitBranch: Type.Optional(Type.String()),
    gitToken: Type.Optional(Type.String()),
    gitBasePrefix: Type.Optional(Type.String()),
    // Local / Mounted dir
    localSyncRoot: Type.Optional(Type.String()),
    localBasePrefix: Type.Optional(Type.String()),
}, {additionalProperties: false});

export const ConnectionTestOutputSchema = Type.Object({
    latencyMs: Type.Integer({minimum: 0}),
    remoteProjects: Type.Array(Type.String()),
}, {additionalProperties: false});

/** 服务端级合同：用于设置页测试任意同步后端的连接与查看远端已有作品目录。 */
export const s3AdminContract = remoteService(plugin, {
    name: "admin",
    version: 2,
    provider: "server",
    callers: ["browser"],
    methods: {
        testConnection: {
            input: ConnectionTestInputSchema,
            output: ConnectionTestOutputSchema,
            effect: "read",
            errors: {
                "invalid-config": Type.Object({message: Type.String()}, {additionalProperties: false}),
                "connection-failed": Type.Object({message: Type.String()}, {additionalProperties: false}),
            },
        },
    },
    events: {},
});

/** 项目级合同：控制当前打开作品的同步、预览、冲突解决、取消与状态订阅。 */
export const projectSyncContract = remoteService(plugin, {
    name: "project-sync",
    version: 3,
    provider: "project",
    callers: ["browser"],
    methods: {
        getState: {
            input: EmptySchema,
            output: ProjectSyncStateSchema,
            effect: "read",
        },
        previewPlan: {
            input: Type.Object({mode: Type.Optional(SyncModeSchema)}, {additionalProperties: false}),
            output: SyncPlanSchema,
            effect: "read",
            errors: {
                "not-configured": Type.Object({message: Type.String()}, {additionalProperties: false}),
                "sync-failed": Type.Object({message: Type.String()}, {additionalProperties: false}),
            },
        },
        syncNow: {
            input: Type.Object({
                mode: Type.Optional(SyncModeSchema),
                forceDelete: Type.Optional(Type.Boolean()),
                trigger: Type.Optional(SyncTriggerSchema),
            }, {additionalProperties: false}),
            output: ProjectSyncStateSchema,
            effect: "write",
            errors: {
                "not-configured": Type.Object({message: Type.String()}, {additionalProperties: false}),
                "already-syncing": Type.Object({message: Type.String()}, {additionalProperties: false}),
                "sync-failed": Type.Object({message: Type.String()}, {additionalProperties: false}),
            },
        },
        resolveConflict: {
            input: Type.Object({
                path: Type.String(),
                choice: ConflictResolutionChoiceSchema,
            }, {additionalProperties: false}),
            output: ProjectSyncStateSchema,
            effect: "write",
            errors: {
                "not-configured": Type.Object({message: Type.String()}, {additionalProperties: false}),
                "already-syncing": Type.Object({message: Type.String()}, {additionalProperties: false}),
                "sync-failed": Type.Object({message: Type.String()}, {additionalProperties: false}),
            },
        },
        cancelSync: {
            input: EmptySchema,
            output: Type.Object({cancelled: Type.Boolean()}, {additionalProperties: false}),
            effect: "write",
        },
        resetBaseline: {
            input: EmptySchema,
            output: ProjectSyncStateSchema,
            effect: "write",
        },
        notifyWindowClosing: {
            input: EmptySchema,
            output: Type.Object({triggered: Type.Boolean()}, {additionalProperties: false}),
            effect: "write",
        },
    },
    events: {
        stateChanged: {
            filter: EmptySchema,
            payload: ProjectSyncStateSchema,
        },
    },
});

// === 7. 工作台命令 ===

export const syncNowCommand = command(plugin, {
    name: "sync-now",
    description: "Run bidirectional cloud sync for the current NeuroBook project",
    effect: "write",
});

export const pushNowCommand = command(plugin, {
    name: "push-now",
    description: "Force push local files of the current project to remote storage",
    effect: "write",
});

export const pullNowCommand = command(plugin, {
    name: "pull-now",
    description: "Force pull remote files from remote storage to the current project",
    effect: "write",
});

export const openPanelCommand = command(plugin, {
    name: "open-panel",
    description: "Open the Cloud Sync sidebar view",
    effect: "read",
});
