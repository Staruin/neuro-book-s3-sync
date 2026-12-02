/**
 * GitHub / Gitea / Forgejo REST API 同步适配器（实现统一 RemoteStore 接口）：
 * - 无需安装本地 git 命令行，纯 HTTPS REST API 即可双向同步并天然保留每次提交的 Git 版本历史；
 * - 列表扫描走 Git Trees API（单次请求获取全仓库文件与 blob SHA 作为 ETag）；
 * - 写入与删除内部串行排队（`writeQueue`），避免并发提交到同一分支触发 `409 Conflict`；
 * - 自动兼容 GitHub（`PUT` 新建/更新、大文件 Blob API 回退）与自建 Gitea（`POST` 新建、`PUT` 更新）。
 */

import {encodeRfc3986, encodeS3KeyPath, normalizePrefixSegment} from "../shared/s3-xml";
import type {GitApiConnectionConfig} from "../shared/sync-types";
import type {ConnectionTestResult, PutObjectResult, RemoteObjectBody, RemoteObjectItem, RemoteStore} from "./remote-store";

export class GitApiHttpError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.name = "GitApiHttpError";
        this.status = status;
    }
}

export function validateGitApiConfig(config: GitApiConnectionConfig): string | null {
    const base = config.apiBaseUrl.trim();
    if (base === "") return "请填写 Git API 根地址（GitHub 默认为 https://api.github.com）";
    try {
        const parsed = new URL(base);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return "Git API 地址必须以 https:// 或 http:// 开头";
        }
    } catch {
        return `Git API 地址不是合法的 URL：${base}`;
    }
    if (config.owner.trim() === "") return "请填写仓库所有者（Owner）";
    if (config.repo.trim() === "") return "请填写仓库名称（Repository）";
    if (config.branch.trim() === "") return "请填写目标分支（Branch）";
    if (config.token.trim() === "") return "请填写 Personal Access Token";
    return null;
}

export function isGitApiConfigured(config: GitApiConnectionConfig): boolean {
    return validateGitApiConfig(config) === null;
}

function isGitHubHost(apiBaseUrl: string): boolean {
    try {
        const host = new URL(apiBaseUrl).hostname.toLowerCase();
        return host === "api.github.com" || host.endsWith(".github.com");
    } catch {
        return false;
    }
}

interface GitTreeItem {
    readonly path?: string;
    readonly type?: string;
    readonly sha?: string;
    readonly size?: number;
}

interface GitContentsResponse {
    readonly sha?: string;
    readonly content?: string;
    readonly encoding?: string;
    readonly size?: number;
}

interface GitPutResponse {
    readonly content?: {
        readonly sha?: string;
        readonly size?: number;
    };
}

export class GitApiClient implements RemoteStore {
    private readonly config: GitApiConnectionConfig;
    private readonly apiBase: string;
    private readonly isGitHub: boolean;
    private readonly fetchImpl: typeof fetch;
    /** 缓存 key -> blob sha，供 PUT/DELETE 快速携带 sha。 */
    private readonly shaCache = new Map<string, string>();
    /** 串行化分支写入提交，防止并发 commit 触发 409 HEAD 冲突。 */
    private writeQueue: Promise<void> = Promise.resolve();

    constructor(config: GitApiConnectionConfig, fetchImpl: typeof fetch = fetch) {
        this.config = config;
        this.apiBase = config.apiBaseUrl.trim().replace(/\/+$/u, "");
        this.isGitHub = isGitHubHost(this.apiBase);
        this.fetchImpl = fetchImpl;
    }

    private repoPath(): string {
        return `${this.apiBase}/repos/${encodeRfc3986(this.config.owner.trim())}/${encodeRfc3986(this.config.repo.trim())}`;
    }

    private headers(extra?: Record<string, string>): Record<string, string> {
        const token = this.config.token.trim();
        const base: Record<string, string> = {
            Authorization: this.isGitHub ? `Bearer ${token}` : `token ${token}`,
            Accept: this.isGitHub ? "application/vnd.github+json" : "application/json",
            "User-Agent": "NeuroBook-CloudSync/0.2.0",
        };
        if (this.isGitHub) {
            base["X-GitHub-Api-Version"] = "2022-11-28";
        }
        return {...base, ...(extra ?? {})};
    }

    private async requestJson<T>(
        method: "GET" | "POST" | "PUT" | "DELETE",
        url: string,
        options: {
            readonly body?: unknown;
            readonly signal?: AbortSignal;
            readonly allowStatuses?: ReadonlyArray<number>;
        } = {},
    ): Promise<{readonly status: number; readonly data: T | null}> {
        const res = await this.fetchImpl(url, {
            method,
            headers: options.body !== undefined ? this.headers({"Content-Type": "application/json"}) : this.headers(),
            body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
            signal: options.signal,
        });

        if (!res.ok && !(options.allowStatuses?.includes(res.status) ?? false)) {
            const text = await res.text().catch(() => "");
            let detail = text.slice(0, 200) || res.statusText;
            try {
                const parsed = JSON.parse(text) as {readonly message?: string};
                if (typeof parsed.message === "string" && parsed.message !== "") detail = parsed.message;
            } catch {
                // 保留原始文本
            }
            throw new GitApiHttpError(res.status, `Git API ${method} 失败（HTTP ${String(res.status)}）：${detail}`);
        }

        if (res.status === 204 || !res.ok) {
            return {status: res.status, data: null};
        }
        const text = await res.text();
        if (text.trim() === "") return {status: res.status, data: null};
        return {status: res.status, data: JSON.parse(text) as T};
    }

    private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
        const next = this.writeQueue.then(task, task);
        this.writeQueue = next.then(
            () => {},
            () => {},
        );
        return next;
    }

    async testConnection(basePrefix: string, signal?: AbortSignal): Promise<ConnectionTestResult> {
        const start = Date.now();
        // 1. 验证仓库与 Token 权限
        await this.requestJson("GET", this.repoPath(), {signal});

        // 2. 尝试列出基础前缀下的作品目录
        const cleanBase = normalizePrefixSegment(basePrefix);
        const objects = await this.listObjects(cleanBase === "" ? "" : `${cleanBase}/`, signal);
        const folders = new Set<string>();
        const prefixWithSlash = cleanBase === "" ? "" : `${cleanBase}/`;
        for (const obj of objects) {
            const rel = prefixWithSlash === "" ? obj.key : obj.key.slice(prefixWithSlash.length);
            const firstSlash = rel.indexOf("/");
            if (firstSlash > 0) {
                folders.add(rel.slice(0, firstSlash));
            }
        }
        return {
            latencyMs: Math.max(0, Date.now() - start),
            remoteProjects: [...folders].sort(),
        };
    }

    async listObjects(prefix: string, signal?: AbortSignal): Promise<ReadonlyArray<RemoteObjectItem>> {
        const branch = encodeRfc3986(this.config.branch.trim());
        const url = `${this.repoPath()}/git/trees/${branch}?recursive=1`;
        const res = await this.requestJson<{readonly tree?: ReadonlyArray<GitTreeItem>}>("GET", url, {
            signal,
            // 空仓库（GitHub 返回 409/404）或分支尚不存在时返回空列表
            allowStatuses: [404, 409],
        });
        if (res.status === 404 || res.status === 409 || !res.data?.tree) {
            return [];
        }

        const results: RemoteObjectItem[] = [];
        for (const item of res.data.tree) {
            if (item.type !== "blob" || typeof item.path !== "string") continue;
            if (prefix !== "" && !item.path.startsWith(prefix)) continue;
            const sha = item.sha ?? "";
            if (sha !== "") {
                this.shaCache.set(item.path, sha);
            }
            results.push({
                key: item.path,
                size: typeof item.size === "number" ? item.size : 0,
                // Git Tree 不提供单文件提交时间戳，基线比对依赖确定性的 blob SHA（etag）
                lastModifiedMs: 0,
                etag: sha,
            });
        }
        return results;
    }

    async getObject(key: string, signal?: AbortSignal): Promise<RemoteObjectBody> {
        const clean = normalizePrefixSegment(key);
        const branch = encodeRfc3986(this.config.branch.trim());
        const url = `${this.repoPath()}/contents/${encodeS3KeyPath(clean)}?ref=${branch}`;
        const {data} = await this.requestJson<GitContentsResponse>("GET", url, {signal});
        if (!data) {
            throw new GitApiHttpError(404, `远端文件不存在：${clean}`);
        }
        const sha = data.sha ?? this.shaCache.get(clean) ?? "";
        if (sha !== "") this.shaCache.set(clean, sha);

        // GitHub 对超过 1MB 的文件 contents 接口不直接内联 content，改走 Git Blob API
        let base64Content = data.content ?? "";
        if (base64Content === "" && sha !== "" && (data.size ?? 0) > 0) {
            const blobUrl = `${this.repoPath()}/git/blobs/${encodeRfc3986(sha)}`;
            const blobRes = await this.requestJson<{readonly content?: string; readonly encoding?: string}>("GET", blobUrl, {signal});
            base64Content = blobRes.data?.content ?? "";
        }

        const bytes = new Uint8Array(Buffer.from(base64Content.replace(/\s+/gu, ""), "base64"));
        return {
            bytes,
            etag: sha,
            lastModifiedMs: Date.now(),
        };
    }

    private async lookupRemoteSha(cleanKey: string, signal?: AbortSignal): Promise<string | null> {
        const cached = this.shaCache.get(cleanKey);
        if (cached) return cached;
        const branch = encodeRfc3986(this.config.branch.trim());
        const url = `${this.repoPath()}/contents/${encodeS3KeyPath(cleanKey)}?ref=${branch}`;
        const res = await this.requestJson<GitContentsResponse>("GET", url, {signal, allowStatuses: [404]});
        if (res.status === 404 || !res.data?.sha) return null;
        this.shaCache.set(cleanKey, res.data.sha);
        return res.data.sha;
    }

    async putObject(
        key: string,
        bytes: Uint8Array,
        _contentType?: string,
        signal?: AbortSignal,
    ): Promise<PutObjectResult> {
        const clean = normalizePrefixSegment(key);
        return this.enqueueWrite(async () => {
            signal?.throwIfAborted();
            const existingSha = await this.lookupRemoteSha(clean, signal);
            const url = `${this.repoPath()}/contents/${encodeS3KeyPath(clean)}`;
            const contentBase64 = Buffer.from(bytes).toString("base64");
            const payload: Record<string, unknown> = {
                message: `sync: update ${clean}`,
                content: contentBase64,
                branch: this.config.branch.trim(),
            };
            if (existingSha !== null) {
                payload.sha = existingSha;
            }

            // GitHub 新建与更新均使用 PUT；Gitea 新建使用 POST、更新使用 PUT
            const method: "PUT" | "POST" = !this.isGitHub && existingSha === null ? "POST" : "PUT";
            const {data} = await this.requestJson<GitPutResponse>(method, url, {body: payload, signal});
            const newSha = data?.content?.sha ?? "";
            if (newSha !== "") {
                this.shaCache.set(clean, newSha);
            }
            return {
                etag: newSha,
                lastModifiedMs: Date.now(),
                size: bytes.byteLength,
            };
        });
    }

    async deleteObject(key: string, signal?: AbortSignal): Promise<void> {
        const clean = normalizePrefixSegment(key);
        return this.enqueueWrite(async () => {
            signal?.throwIfAborted();
            const existingSha = await this.lookupRemoteSha(clean, signal);
            if (existingSha === null) return;

            const url = `${this.repoPath()}/contents/${encodeS3KeyPath(clean)}`;
            await this.requestJson("DELETE", url, {
                body: {
                    message: `sync: delete ${clean}`,
                    sha: existingSha,
                    branch: this.config.branch.trim(),
                },
                signal,
                allowStatuses: [200, 204, 404],
            });
            this.shaCache.delete(clean);
        });
    }
}
