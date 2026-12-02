/**
 * 统一远端存储适配器抽象：
 * S3/R2、WebDAV、GitHub/Gitea、本地挂载目录均实现此接口，
 * 上层三方同步规划器、冲突状态机与并发执行器完全与具体协议解耦。
 */

export interface RemoteObjectItem {
    readonly key: string;
    readonly size: number;
    readonly lastModifiedMs: number;
    readonly etag: string;
}

export interface RemoteObjectBody {
    readonly bytes: Uint8Array;
    readonly etag: string;
    readonly lastModifiedMs: number;
}

export interface PutObjectResult {
    readonly etag: string;
    readonly lastModifiedMs: number;
    readonly size: number;
}

export interface ConnectionTestResult {
    readonly latencyMs: number;
    readonly remoteProjects: ReadonlyArray<string>;
}

export interface RemoteStore {
    testConnection(basePrefix: string, signal?: AbortSignal): Promise<ConnectionTestResult>;
    listObjects(prefix: string, signal?: AbortSignal): Promise<ReadonlyArray<RemoteObjectItem>>;
    getObject(key: string, signal?: AbortSignal): Promise<RemoteObjectBody>;
    putObject(key: string, bytes: Uint8Array, contentType?: string, signal?: AbortSignal): Promise<PutObjectResult>;
    deleteObject(key: string, signal?: AbortSignal): Promise<void>;
}
