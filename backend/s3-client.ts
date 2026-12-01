/**
 * 轻量零依赖 S3 / Cloudflare R2 客户端（AWS Signature V4）：
 * - 基于 Bun 原生 `crypto.subtle` 与 `fetch`，无第三方 SDK 膨胀；
 * - 专为 Cloudflare R2（`region: "auto"`、自定义 Endpoint、Path-Style）与 MinIO/AWS S3 适配；
 * - 严格按 RFC 3986 编码中文路径与查询参数，绕开 AWS SDK v3 在 R2 上的 CRC32 校验兼容问题。
 */

import {
    encodeRfc3986,
    encodeS3KeyPath,
    normalizeEtag,
    normalizePrefixSegment,
    parseListObjectsV2Xml,
    parseS3ErrorXml,
} from "../shared/s3-xml";
import type {S3ConnectionConfig} from "../shared/sync-types";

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

export interface S3Store {
    testConnection(basePrefix: string, signal?: AbortSignal): Promise<{readonly latencyMs: number; readonly remoteProjects: ReadonlyArray<string>}>;
    listObjects(prefix: string, signal?: AbortSignal): Promise<ReadonlyArray<RemoteObjectItem>>;
    getObject(key: string, signal?: AbortSignal): Promise<RemoteObjectBody>;
    putObject(key: string, bytes: Uint8Array, contentType?: string, signal?: AbortSignal): Promise<PutObjectResult>;
    deleteObject(key: string, signal?: AbortSignal): Promise<void>;
}

export class S3HttpError extends Error {
    readonly status: number;
    readonly code: string;

    constructor(status: number, code: string, message: string) {
        super(message);
        this.name = "S3HttpError";
        this.status = status;
        this.code = code;
    }
}

const encoder = new TextEncoder();

function toHex(buffer: ArrayBuffer): string {
    return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
    const raw = typeof data === "string" ? encoder.encode(data) : data;
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    const digest = await crypto.subtle.digest("SHA-256", copy);
    return toHex(digest);
}

async function hmacSha256(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
    const keyCopy = new Uint8Array(keyBytes.byteLength);
    keyCopy.set(keyBytes);
    const cryptoKey = await crypto.subtle.importKey(
        "raw",
        keyCopy,
        {name: "HMAC", hash: "SHA-256"},
        false,
        ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
    return new Uint8Array(sig);
}

function formatAmzDate(date: Date): {readonly amzDate: string; readonly dateStamp: string} {
    const pad = (n: number): string => String(n).padStart(2, "0");
    const dateStamp = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;
    const timeStamp = `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
    return {amzDate: `${dateStamp}T${timeStamp}Z`, dateStamp};
}

/** 根据文件扩展名推断常见 Content-Type（便于在 R2 后台直接预览 Markdown 与图片）。 */
export function guessContentType(path: string): string {
    const lower = path.toLowerCase();
    if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown; charset=utf-8";
    if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
    if (lower.endsWith(".json")) return "application/json; charset=utf-8";
    if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "application/yaml; charset=utf-8";
    if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
    if (lower.endsWith(".css")) return "text/css; charset=utf-8";
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".gif")) return "image/gif";
    if (lower.endsWith(".svg")) return "image/svg+xml";
    if (lower.endsWith(".pdf")) return "application/pdf";
    return "application/octet-stream";
}

export function validateS3Config(config: S3ConnectionConfig): string | null {
    const endpoint = config.endpoint.trim();
    if (endpoint === "") return "请填写 S3 Endpoint 地址";
    try {
        const parsed = new URL(endpoint);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return "Endpoint 必须以 https:// 或 http:// 开头";
        }
    } catch {
        return `Endpoint 不是合法的 URL：${endpoint}`;
    }
    if (config.bucket.trim() === "") return "请填写存储桶名称（Bucket）";
    if (config.accessKeyId.trim() === "") return "请填写 Access Key ID";
    if (config.secretAccessKey.trim() === "") return "请填写 Secret Access Key";
    return null;
}

export function isS3Configured(config: S3ConnectionConfig): boolean {
    return validateS3Config(config) === null;
}

interface SignedRequestInput {
    readonly method: "GET" | "PUT" | "DELETE" | "HEAD";
    readonly key?: string;
    readonly query?: Readonly<Record<string, string>>;
    readonly body?: Uint8Array;
    readonly contentType?: string;
    readonly now?: Date;
}

export interface SignedRequest {
    readonly url: string;
    readonly headers: Record<string, string>;
}

/**
 * 构造 AWS Signature V4 请求（纯异步签名，供客户端执行与单元测试验证）。
 */
export async function buildSignedS3Request(
    config: S3ConnectionConfig,
    input: SignedRequestInput,
): Promise<SignedRequest> {
    const baseUrl = new URL(config.endpoint.trim());
    const bucket = config.bucket.trim();
    const region = config.region.trim() || "auto";
    const keyPath = input.key !== undefined && input.key !== "" ? encodeS3KeyPath(input.key) : "";
    const basePath = baseUrl.pathname.replace(/\/+$/u, "");

    let host: string;
    let canonicalUri: string;

    if (config.forcePathStyle) {
        host = baseUrl.host;
        const encodedBucket = encodeRfc3986(bucket);
        canonicalUri = keyPath === "" ? `${basePath}/${encodedBucket}` : `${basePath}/${encodedBucket}/${keyPath}`;
    } else {
        host = `${bucket}.${baseUrl.host}`;
        canonicalUri = keyPath === "" ? `${basePath}/` : `${basePath}/${keyPath}`;
    }

    if (!canonicalUri.startsWith("/")) {
        canonicalUri = `/${canonicalUri}`;
    }

    const queryPairs: Array<[string, string]> = Object.entries(input.query ?? {})
        .map(([k, v]): [string, string] => [encodeRfc3986(k), encodeRfc3986(v)])
        .sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0));

    const canonicalQueryString = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

    const payloadHash = input.body !== undefined ? await sha256Hex(input.body) : await sha256Hex("");
    const {amzDate, dateStamp} = formatAmzDate(input.now ?? new Date());

    const headerMap: Record<string, string> = {
        host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
    };
    if (input.contentType) {
        headerMap["content-type"] = input.contentType;
    }

    const signedHeaderKeys = Object.keys(headerMap).sort();
    const canonicalHeaders = signedHeaderKeys.map((k) => `${k}:${headerMap[k]!.trim()}\n`).join("");
    const signedHeaders = signedHeaderKeys.join(";");

    const canonicalRequest = [
        input.method,
        canonicalUri,
        canonicalQueryString,
        canonicalHeaders,
        signedHeaders,
        payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDate,
        credentialScope,
        await sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = await hmacSha256(encoder.encode(`AWS4${config.secretAccessKey.trim()}`), dateStamp);
    const kRegion = await hmacSha256(kDate, region);
    const kService = await hmacSha256(kRegion, "s3");
    const kSigning = await hmacSha256(kService, "aws4_request");
    const signatureBytes = await hmacSha256(kSigning, stringToSign);
    const signature = toHex(signatureBytes.buffer as ArrayBuffer);

    const authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId.trim()}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const requestHeaders: Record<string, string> = {
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        Authorization: authorization,
    };
    if (input.contentType) {
        requestHeaders["content-type"] = input.contentType;
    }

    const fullUrl = `${baseUrl.protocol}//${host}${canonicalUri}${canonicalQueryString ? `?${canonicalQueryString}` : ""}`;
    return {url: fullUrl, headers: requestHeaders};
}

export class S3Client implements S3Store {
    private readonly config: S3ConnectionConfig;
    private readonly fetchImpl: typeof fetch;

    constructor(config: S3ConnectionConfig, fetchImpl: typeof fetch = fetch) {
        this.config = config;
        this.fetchImpl = fetchImpl;
    }

    private async request(input: SignedRequestInput, signal?: AbortSignal): Promise<Response> {
        const signed = await buildSignedS3Request(this.config, input);
        let body: BodyInit | undefined;
        if (input.body !== undefined) {
            const copy = new Uint8Array(input.body.byteLength);
            copy.set(input.body);
            body = copy;
        }
        const response = await this.fetchImpl(signed.url, {
            method: input.method,
            headers: signed.headers,
            body,
            signal,
        });
        if (!response.ok) {
            const text = await response.text().catch(() => "");
            const parsed = parseS3ErrorXml(text);
            const code = parsed?.code ?? `HTTP_${String(response.status)}`;
            const message = parsed?.message ?? (text.slice(0, 200) || `HTTP ${String(response.status)} ${response.statusText}`);
            throw new S3HttpError(response.status, code, message);
        }
        return response;
    }

    async testConnection(basePrefix: string, signal?: AbortSignal): Promise<{readonly latencyMs: number; readonly remoteProjects: ReadonlyArray<string>}> {
        const start = Date.now();
        const cleanBase = normalizePrefixSegment(basePrefix);
        const prefix = cleanBase === "" ? "" : `${cleanBase}/`;
        const query: Record<string, string> = {
            "list-type": "2",
            delimiter: "/",
            "max-keys": "100",
        };
        if (prefix !== "") {
            query.prefix = prefix;
        }
        const response = await this.request({method: "GET", query}, signal);
        const xml = await response.text();
        const page = parseListObjectsV2Xml(xml);
        const remoteProjects = page.commonPrefixes
            .map((p) => (prefix !== "" && p.startsWith(prefix) ? p.slice(prefix.length) : p))
            .map((p) => p.replace(/\/+$/u, ""))
            .filter((p) => p !== "")
            .sort();
        return {latencyMs: Math.max(0, Date.now() - start), remoteProjects};
    }

    async listObjects(prefix: string, signal?: AbortSignal): Promise<ReadonlyArray<RemoteObjectItem>> {
        const all: RemoteObjectItem[] = [];
        let continuationToken: string | null = null;

        for (let pageIndex = 0; pageIndex < 500; pageIndex += 1) {
            const query: Record<string, string> = {
                "list-type": "2",
                "max-keys": "1000",
            };
            if (prefix !== "") query.prefix = prefix;
            if (continuationToken !== null) query["continuation-token"] = continuationToken;

            const response = await this.request({method: "GET", query}, signal);
            const xml = await response.text();
            const page = parseListObjectsV2Xml(xml);
            for (const obj of page.objects) {
                all.push(obj);
            }
            if (!page.isTruncated || page.nextContinuationToken === null) break;
            continuationToken = page.nextContinuationToken;
        }

        return all;
    }

    async getObject(key: string, signal?: AbortSignal): Promise<RemoteObjectBody> {
        const response = await this.request({method: "GET", key}, signal);
        const buffer = await response.arrayBuffer();
        const etag = normalizeEtag(response.headers.get("etag"));
        const lastModHeader = response.headers.get("last-modified");
        const parsedTime = lastModHeader ? Date.parse(lastModHeader) : Date.now();
        return {
            bytes: new Uint8Array(buffer),
            etag,
            lastModifiedMs: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
        };
    }

    async putObject(
        key: string,
        bytes: Uint8Array,
        contentType?: string,
        signal?: AbortSignal,
    ): Promise<PutObjectResult> {
        const resolvedType = contentType ?? guessContentType(key);
        const response = await this.request(
            {method: "PUT", key, body: bytes, contentType: resolvedType},
            signal,
        );
        const etag = normalizeEtag(response.headers.get("etag"));
        const dateHeader = response.headers.get("date");
        const parsedTime = dateHeader ? Date.parse(dateHeader) : Date.now();
        return {
            etag,
            lastModifiedMs: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
            size: bytes.byteLength,
        };
    }

    async deleteObject(key: string, signal?: AbortSignal): Promise<void> {
        try {
            await this.request({method: "DELETE", key}, signal);
        } catch (error) {
            // 对象已不存在时视为删除成功
            if (error instanceof S3HttpError && error.status === 404) return;
            throw error;
        }
    }
}
