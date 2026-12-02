/**
 * 同步引擎共享数据类型：纯数据结构，前后端与单元测试共用。
 */

export type SyncProviderKind = "s3" | "webdav" | "github" | "local";

export type SyncMode = "bidirectional" | "push" | "pull";

export type ConflictStrategy = "keep-both" | "newer" | "local-wins" | "remote-wins";

export type SyncTrigger = "startup" | "interval" | "save" | "close" | "manual" | "window-leave";

export type SyncStatusKind = "idle" | "syncing" | "success" | "conflict" | "warning" | "error" | "unconfigured";

export interface S3ConnectionConfig {
    readonly endpoint: string;
    readonly bucket: string;
    readonly region: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly forcePathStyle: boolean;
    readonly basePrefix: string;
}

export type WebDavAuthType = "auto" | "basic";

export interface WebDavConnectionConfig {
    readonly url: string;
    readonly username: string;
    readonly password: string;
    readonly authType: WebDavAuthType;
    readonly basePrefix: string;
}

export interface GitApiConnectionConfig {
    readonly apiBaseUrl: string;
    readonly owner: string;
    readonly repo: string;
    readonly branch: string;
    readonly token: string;
    readonly basePrefix: string;
}

export interface LocalDirConnectionConfig {
    readonly rootDir: string;
    readonly basePrefix: string;
}

export interface AllProviderConfigs {
    readonly provider: SyncProviderKind;
    readonly s3: S3ConnectionConfig;
    readonly webdav: WebDavConnectionConfig;
    readonly github: GitApiConnectionConfig;
    readonly local: LocalDirConnectionConfig;
}

export interface ProjectSyncConfig {
    readonly enabled: boolean;
    readonly remoteProjectDir: string;
    readonly syncOnOpen: boolean;
    readonly syncOnClose: boolean;
    readonly autoSyncIntervalMinutes: number;
    readonly syncOnSaveDelaySeconds: number;
    readonly conflictStrategy: ConflictStrategy;
    readonly deleteProtectionPercent: number;
    readonly syncProjectMeta: boolean;
    readonly ignorePatterns: string;
    readonly concurrency: number;
}

/** 本地文件快照条目（路径统一使用 POSIX `/` 分隔，相对项目根）。 */
export interface LocalFileEntry {
    readonly path: string;
    readonly size: number;
    readonly mtimeMs: number;
    readonly sha256: string;
}

/** 远端 S3 对象快照条目（`path` 为去掉项目前缀后的相对路径）。 */
export interface RemoteFileEntry {
    readonly path: string;
    readonly key: string;
    readonly size: number;
    readonly lastModifiedMs: number;
    readonly etag: string;
}

/** 上一次成功同步时的单文件基线记录。 */
export interface ManifestEntry {
    readonly localSha256: string;
    readonly localSize: number;
    readonly localMtimeMs: number;
    readonly remoteEtag: string;
    readonly remoteSize: number;
    readonly remoteLastModifiedMs: number;
    readonly syncedAt: number;
}

/** 待人工解决的冲突记录（仅存在本机 Manifest，记录已落盘的冲突副本与对应的远端版本）。 */
export interface PendingConflict {
    readonly path: string;
    readonly copyPath: string;
    readonly remoteEtag: string;
    readonly remoteSize: number;
    readonly remoteLastModifiedMs: number;
    readonly detectedAt: number;
}

/** 本机针对当前作品保存的同步基线快照。 */
export interface SyncManifest {
    readonly remotePrefix: string;
    readonly updatedAt: number;
    readonly files: Readonly<Record<string, ManifestEntry>>;
    /** 尚未解决的冲突映射：原始相对路径 -> PendingConflict。 */
    readonly pendingConflicts?: Readonly<Record<string, PendingConflict>>;
}

export type ConflictResolutionChoice = "use-local" | "use-remote";

export type SyncActionKind =
    | "upload"
    | "download"
    | "delete-remote"
    | "delete-local"
    | "conflict-keep-both"
    | "conflict-upload-local"
    | "conflict-download-remote";

export interface SyncAction {
    readonly kind: SyncActionKind;
    readonly path: string;
    /** 冲突保留副本时，远端文件落盘的新相对路径。 */
    readonly conflictCopyPath?: string;
    readonly reason: string;
    readonly localSize?: number;
    readonly remoteSize?: number;
}

export interface DeleteProtectionBlock {
    readonly side: "local" | "remote";
    readonly deleteCount: number;
    readonly baselineCount: number;
    readonly deletePercent: number;
    readonly thresholdPercent: number;
}

export interface SyncPlan {
    readonly actions: SyncAction[];
    readonly unchangedCount: number;
    readonly uploads: number;
    readonly downloads: number;
    readonly remoteDeletes: number;
    readonly localDeletes: number;
    readonly conflicts: number;
    /** 若触发防误删保护，给出阻断原因；用户显式传 `forceDelete: true` 可跳过。 */
    readonly deleteProtectionBlocked: DeleteProtectionBlock | null;
}

export interface SyncLogEntry {
    readonly id: string;
    readonly timestamp: number;
    readonly trigger: SyncTrigger;
    readonly mode: SyncMode;
    readonly status: "success" | "conflict" | "warning" | "error";
    readonly durationMs: number;
    readonly uploaded: number;
    readonly downloaded: number;
    readonly deletedLocal: number;
    readonly deletedRemote: number;
    readonly conflicts: string[];
    readonly message: string;
}

export interface ConflictItem {
    readonly path: string;
    readonly copyPath: string;
}

export interface ProjectSyncState {
    readonly provider: SyncProviderKind;
    readonly status: SyncStatusKind;
    readonly configured: boolean;
    readonly enabled: boolean;
    readonly syncing: boolean;
    readonly projectName: string;
    readonly remotePrefix: string;
    readonly lastSyncAt: number | null;
    readonly lastSummary: string;
    readonly lastError: string | null;
    readonly activeConflicts: ConflictItem[];
    readonly deleteProtectionPending: DeleteProtectionBlock | null;
    readonly logs: SyncLogEntry[];
}
