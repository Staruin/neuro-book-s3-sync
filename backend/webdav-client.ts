/**
 * WebDAV 同步适配器（实现统一 RemoteStore 接口）：
 * - 零第三方依赖，基于 Bun 原生 `fetch` 与 `node:crypto`；
 * - 完整适配坚果云（强制 `Depth: 1` 逐层列举）、群晖/飞牛 NAS、Nextcloud、ownCloud、AList/OpenList、InfiniCLOUD；
 * - 支持 Basic 认证与 RFC 7616 Digest 认证（MD5 / SHA-256）自动切换；
 * - 上传前自动递归执行 `MKCOL` 创建不存在的父目录，支持缓存与幂等处理。
 */

import {createHash, randomBytes} from "node:crypto";

import {encodeS3KeyPath, normalizeEtag, normalizePrefixSegment} from "../shared/s3-xml";
import type {WebDavConnectionConfig} from "../shared/sync-types";
import {parseWebDavMultistatus} from "../shared/webdav-xml";
import type {ConnectionTestResult, PutObjectResult, RemoteObjectBody, RemoteObjectItem, RemoteStore} from "./remote-store";
import {guessContentType} from "./s3-client";

export class WebDavHttpError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.name = "WebDavHttpError";
        this.status = status;
    }
}

export function validateWebDavConfig(config: WebDavConnectionConfig): string | null {
    const rawUrl = config.url.trim();
    if (rawUrl === "") return "请填写 WebDAV 服务器地址";
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return "WebDAV 地址必须以 https:// 或 http:// 开头";
        }
    } catch {
        return `WebDAV 地址不是合法的 URL：${rawUrl}`;
    }
    if (config.username.trim() === "") return "请填写 WebDAV 用户名";
    if (config.password === "") return "请填写 WebDAV 密码或应用密码";
    return null;
}

export function isWebDavConfigured(config: WebDavConnectionConfig): boolean {
    return validateWebDavConfig(config) === null;
}

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getlastmodified/>
    <d:getetag/>
  </d:prop>
</d:propfind>`;

function digestHash(algorithm: string, input: string): string {
    const normalized = algorithm.toUpperCase().replace(/-SESS$/u, "");
    const hashName = normalized === "SHA-256" || normalized === "SHA256" ? "sha256" : "md5";
    return createHash(hashName).update(input, "utf8").digest("hex");
}

function parseDigestChallenge(header: string): Record<string, string> | null {
    if (!/^Digest\s+/iu.test(header)) return null;
    const body = header.replace(/^Digest\s+/iu, "");
    const params: Record<string, string> = {};
    const tokenPattern = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/gu;
    let match: RegExpExecArray | null;
    while ((match = tokenPattern.exec(body)) !== null) {
        params[match[1]!.toLowerCase()] = match[2] ?? match[3] ?? "";
    }
    return params.realm !== undefined && params.nonce !== undefined ? params : null;
}

function buildDigestAuthHeader(
    params: Readonly<Record<string, string>>,
    username: string,
    password: string,
    method: string,
    uriPath: string,
    ncCounter: number,
): string {
    const realm = params.realm ?? "";
    const nonce = params.nonce ?? "";
    const algorithm = params.algorithm ?? "MD5";
    const qopOptions = (params.qop ?? "").split(",").map((v) => v.trim());
    const qop = qopOptions.includes("auth") ? "auth" : "";
    const opaque = params.opaque;

    const ha1 = digestHash(algorithm, `${username}:${realm}:${password}`);
    const ha2 = digestHash(algorithm, `${method}:${uriPath}`);
    const nc = ncCounter.toString(16).padStart(8, "0");
    const cnonce = randomBytes(8).toString("hex");

    const response = qop
        ? digestHash(algorithm, `${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
        : digestHash(algorithm, `${ha1}:${nonce}:${ha2}`);

    const parts = [
        `username="${username}"`,
        `realm="${realm}"`,
        `nonce="${nonce}"`,
        `uri="${uriPath}"`,
        `response="${response}"`,
    ];
    if (params.algorithm) parts.push(`algorithm=${algorithm}`);
    if (qop) {
        parts.push(`qop=${qop}`);
        parts.push(`nc=${nc}`);
        parts.push(`cnonce="${cnonce}"`);
    }
    if (opaque !== undefined) parts.push(`opaque="${opaque}"`);
    return `Digest ${parts.join(", ")}`;
}

export class WebDavClient implements RemoteStore {
    private readonly config: WebDavConnectionConfig;
    private readonly baseUrl: URL;
    private readonly basePathname: string;
    private readonly fetchImpl: typeof fetch;
    private readonly createdDirs = new Set<string>();
    private digestChallenge: Record<string, string> | null = null;
    private digestNc = 0;

    constructor(config: WebDavConnectionConfig, fetchImpl: typeof fetch = fetch) {
        this.config = config;
        const normalizedUrl = config.url.trim().replace(/\/+$/u, "");
        this.baseUrl = new URL(`${normalizedUrl}/`);
        this.basePathname = this.baseUrl.pathname.replace(/\/+$/u, "");
        this.fetchImpl = fetchImpl;
    }

    private buildUrl(relativeKey: string, trailingSlash = false): URL {
        const clean = normalizePrefixSegment(relativeKey);
        const encoded = clean === "" ? "" : encodeS3KeyPath(clean);
        const base = `${this.baseUrl.origin}${this.basePathname}`;
        const path = encoded === "" ? `${base}/` : `${base}/${encoded}${trailingSlash ? "/" : ""}`;
        return new URL(path);
    }

    private basicAuthHeader(): string {
        const token = Buffer.from(`${this.config.username.trim()}:${this.config.password}`, "utf8").toString("base64");
        return `Basic ${token}`;
    }

    private authHeaderFor(method: string, url: URL): string {
        if (this.config.authType === "auto" && this.digestChallenge !== null) {
            this.digestNc += 1;
            return buildDigestAuthHeader(
                this.digestChallenge,
                this.config.username.trim(),
                this.config.password,
                method,
                url.pathname + url.search,
                this.digestNc,
            );
        }
        return this.basicAuthHeader();
    }

    private async request(
        method: string,
        url: URL,
        options: {
            readonly headers?: Record<string, string>;
            readonly body?: Uint8Array | string;
            readonly signal?: AbortSignal;
            readonly allowStatuses?: ReadonlyArray<number>;
        } = {},
    ): Promise<Response> {
        const sendOnce = async (authHeader: string): Promise<Response> => {
            const headers: Record<string, string> = {
                Authorization: authHeader,
                ...(options.headers ?? {}),
            };
            let body: BodyInit | undefined;
            if (typeof options.body === "string") {
                body = options.body;
            } else if (options.body !== undefined) {
                const copy = new Uint8Array(options.body.byteLength);
                copy.set(options.body);
                body = copy;
            }
            return this.fetchImpl(url.toString(), {
                method,
                headers,
                body,
                signal: options.signal,
            });
        };

        let response = await sendOnce(this.authHeaderFor(method, url));

        if (response.status === 401 && this.config.authType === "auto") {
            const wwwAuth = response.headers.get("www-authenticate") ?? "";
            const parsed = parseDigestChallenge(wwwAuth);
            if (parsed !== null) {
                this.digestChallenge = parsed;
                this.digestNc += 1;
                const digestHeader = buildDigestAuthHeader(
                    parsed,
                    this.config.username.trim(),
                    this.config.password,
                    method,
                    url.pathname + url.search,
                    this.digestNc,
                );
                response = await sendOnce(digestHeader);
            }
        }

        if (!response.ok && !(options.allowStatuses?.includes(response.status) ?? false)) {
            const text = await response.text().catch(() => "");
            throw new WebDavHttpError(
                response.status,
                `WebDAV ${method} 失败（HTTP ${String(response.status)}）：${text.slice(0, 180) || response.statusText}`,
            );
        }
        return response;
    }

    private async propfindLevel(dirKey: string, signal?: AbortSignal): Promise<ReadonlyArray<{
        readonly path: string;
        readonly isCollection: boolean;
        readonly size: number;
        readonly lastModifiedMs: number;
        readonly etag: string;
    }> | null> {
        const url = this.buildUrl(dirKey, true);
        const res = await this.request("PROPFIND", url, {
            headers: {
                Depth: "1",
                "Content-Type": "application/xml; charset=utf-8",
            },
            body: PROPFIND_BODY,
            signal,
            allowStatuses: [207, 404],
        });
        if (res.status === 404) return null;
        const xml = await res.text();
        return parseWebDavMultistatus(xml, this.basePathname);
    }

    private async ensureDir(dirPath: string, signal?: AbortSignal): Promise<void> {
        const clean = normalizePrefixSegment(dirPath);
        if (clean === "" || this.createdDirs.has(clean)) return;

        const segments = clean.split("/");
        let current = "";
        for (const seg of segments) {
            current = current === "" ? seg : `${current}/${seg}`;
            if (this.createdDirs.has(current)) continue;
            const url = this.buildUrl(current, true);
            const res = await this.request("MKCOL", url, {
                signal,
                // 405 Method Not Allowed / 301 / 409 通常意味着目录已存在
                allowStatuses: [200, 201, 204, 301, 405],
            });
            if (res.status >= 200 && res.status < 300 || res.status === 405 || res.status === 301) {
                this.createdDirs.add(current);
            }
        }
    }

    async testConnection(basePrefix: string, signal?: AbortSignal): Promise<ConnectionTestResult> {
        const start = Date.now();
        const cleanBase = normalizePrefixSegment(basePrefix);

        let entries = await this.propfindLevel(cleanBase, signal);
        if (entries === null && cleanBase !== "") {
            // 基础目录尚未创建时，验证 WebDAV 根目录可达性
            const rootEntries = await this.propfindLevel("", signal);
            if (rootEntries === null) {
                throw new WebDavHttpError(404, "WebDAV 根目录不存在（404），请检查服务器地址");
            }
            return {latencyMs: Math.max(0, Date.now() - start), remoteProjects: []};
        }

        const remoteProjects = (entries ?? [])
            .filter((e) => e.isCollection && e.path !== cleanBase)
            .map((e) => (cleanBase !== "" && e.path.startsWith(`${cleanBase}/`) ? e.path.slice(cleanBase.length + 1) : e.path))
            .filter((name) => name !== "" && !name.includes("/"))
            .sort();

        return {
            latencyMs: Math.max(0, Date.now() - start),
            remoteProjects,
        };
    }

    async listObjects(prefix: string, signal?: AbortSignal): Promise<ReadonlyArray<RemoteObjectItem>> {
        const startDir = normalizePrefixSegment(prefix);
        const results: RemoteObjectItem[] = [];
        const queue: string[] = [startDir];
        const visited = new Set<string>();

        while (queue.length > 0) {
            signal?.throwIfAborted();
            const currentDir = queue.shift()!;
            if (visited.has(currentDir)) continue;
            visited.add(currentDir);

            const entries = await this.propfindLevel(currentDir, signal);
            if (entries === null) continue;

            for (const entry of entries) {
                // 跳过 PROPFIND 返回的目录自身节点
                if (entry.path === currentDir) continue;
                if (entry.isCollection) {
                    if (!visited.has(entry.path)) {
                        queue.push(entry.path);
                    }
                    continue;
                }
                if (entry.path === "") continue;
                results.push({
                    key: entry.path,
                    size: entry.size,
                    lastModifiedMs: entry.lastModifiedMs,
                    etag: entry.etag,
                });
            }
        }

        return results;
    }

    async getObject(key: string, signal?: AbortSignal): Promise<RemoteObjectBody> {
        const url = this.buildUrl(key, false);
        const res = await this.request("GET", url, {signal});
        const bytes = new Uint8Array(await res.arrayBuffer());
        const lastMod = res.headers.get("last-modified");
        const parsedTime = lastMod ? Date.parse(lastMod) : Date.now();
        const lastModifiedMs = Number.isFinite(parsedTime) ? parsedTime : Date.now();
        const rawEtag = normalizeEtag(res.headers.get("etag"));
        return {
            bytes,
            etag: rawEtag !== "" ? rawEtag : `${String(bytes.byteLength)}:${String(lastModifiedMs)}`,
            lastModifiedMs,
        };
    }

    async putObject(
        key: string,
        bytes: Uint8Array,
        contentType?: string,
        signal?: AbortSignal,
    ): Promise<PutObjectResult> {
        const clean = normalizePrefixSegment(key);
        const slashIdx = clean.lastIndexOf("/");
        if (slashIdx > 0) {
            await this.ensureDir(clean.slice(0, slashIdx), signal);
        }

        const url = this.buildUrl(clean, false);
        const res = await this.request("PUT", url, {
            headers: {"Content-Type": contentType ?? guessContentType(clean)},
            body: bytes,
            signal,
        });
        const dateHeader = res.headers.get("last-modified") ?? res.headers.get("date");
        const parsedTime = dateHeader ? Date.parse(dateHeader) : Date.now();
        const lastModifiedMs = Number.isFinite(parsedTime) ? parsedTime : Date.now();
        let etag = normalizeEtag(res.headers.get("etag"));

        // 某些 WebDAV 服务端 PUT 不返回 ETag，补一次轻量 HEAD 获取真实 ETag 防止下次误判远端变更
        if (etag === "") {
            try {
                const head = await this.request("HEAD", url, {signal, allowStatuses: [200, 204, 405]});
                if (head.ok) {
                    etag = normalizeEtag(head.headers.get("etag"));
                }
            } catch {
                // 回退到 size:mtime
            }
        }

        return {
            etag: etag !== "" ? etag : `${String(bytes.byteLength)}:${String(lastModifiedMs)}`,
            lastModifiedMs,
            size: bytes.byteLength,
        };
    }

    async deleteObject(key: string, signal?: AbortSignal): Promise<void> {
        const url = this.buildUrl(key, false);
        await this.request("DELETE", url, {
            signal,
            allowStatuses: [200, 204, 404],
        });
    }
}
