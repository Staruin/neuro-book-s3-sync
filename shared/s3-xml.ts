/**
 * S3 REST / XML 辅助纯函数：
 * - ListObjectsV2 XML 响应解析（无第三方 XML DOM 依赖，支持实体解码与分页标记）
 * - S3 Error XML 解析
 * - S3 URI 路径编码（严格遵守 AWS Signature V4 RFC 3986 编码规则，支持中文文件名）
 * - 前缀拼接与远端目录名规范化
 */

export interface S3ListedObject {
    readonly key: string;
    readonly size: number;
    readonly lastModifiedMs: number;
    readonly etag: string;
}

export interface S3ListPage {
    readonly objects: ReadonlyArray<S3ListedObject>;
    readonly commonPrefixes: ReadonlyArray<string>;
    readonly isTruncated: boolean;
    readonly nextContinuationToken: string | null;
}

export interface S3ErrorDetails {
    readonly code: string;
    readonly message: string;
}

/** 解码 S3 XML 响应中的常见字符实体（含数字字符引用）。 */
export function decodeXmlEntities(text: string): string {
    return text
        .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
        .replace(/&#([0-9]+);/gu, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
        .replace(/&quot;/gu, '"')
        .replace(/&apos;/gu, "'")
        .replace(/&lt;/gu, "<")
        .replace(/&gt;/gu, ">")
        .replace(/&amp;/gu, "&");
}

function readTag(xml: string, tag: string): string | null {
    const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "u");
    const match = pattern.exec(xml);
    return match ? decodeXmlEntities(match[1]!) : null;
}

/** 去除 S3 ETag 外层的双引号。 */
export function normalizeEtag(etag: string | null | undefined): string {
    if (!etag) return "";
    return etag.trim().replace(/^W\//u, "").replace(/^"/u, "").replace(/"$/u, "");
}

/** 解析 S3 ListObjectsV2 XML 响应体。 */
export function parseListObjectsV2Xml(xml: string): S3ListPage {
    const objects: S3ListedObject[] = [];
    const contentsPattern = /<Contents>([\s\S]*?)<\/Contents>/gu;
    let match: RegExpExecArray | null;
    while ((match = contentsPattern.exec(xml)) !== null) {
        const block = match[1]!;
        const key = readTag(block, "Key");
        if (key === null) continue;
        const sizeStr = readTag(block, "Size") ?? "0";
        const lastModStr = readTag(block, "LastModified");
        const etag = normalizeEtag(readTag(block, "ETag"));
        const parsedTime = lastModStr ? Date.parse(lastModStr) : 0;
        objects.push({
            key,
            size: Number.isFinite(Number(sizeStr)) ? Number(sizeStr) : 0,
            lastModifiedMs: Number.isFinite(parsedTime) ? parsedTime : 0,
            etag,
        });
    }

    const commonPrefixes: string[] = [];
    const prefixPattern = /<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/gu;
    while ((match = prefixPattern.exec(xml)) !== null) {
        const prefix = readTag(match[1]!, "Prefix");
        if (prefix !== null) commonPrefixes.push(prefix);
    }

    const truncatedStr = readTag(xml, "IsTruncated");
    const isTruncated = truncatedStr?.toLowerCase() === "true";
    const nextToken = readTag(xml, "NextContinuationToken");

    return {
        objects,
        commonPrefixes,
        isTruncated,
        nextContinuationToken: isTruncated && nextToken ? nextToken : null,
    };
}

/** 解析 S3 Error XML 响应体。 */
export function parseS3ErrorXml(xml: string): S3ErrorDetails | null {
    const code = readTag(xml, "Code");
    const message = readTag(xml, "Message");
    if (code === null && message === null) return null;
    return {
        code: code ?? "S3Error",
        message: message ?? code ?? "Unknown S3 error",
    };
}

/**
 * AWS Signature V4 要求的严格 RFC 3986 URI 编码：
 * encodeURIComponent 不会编码 `! ' ( ) *`，SigV4 要求必须百分号编码。
 */
export function encodeRfc3986(value: string): string {
    return encodeURIComponent(value).replace(/[!'()*]/gu, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** 对 S3 对象路径按 `/` 分段编码，保留路径分隔符 `/`。 */
export function encodeS3KeyPath(key: string): string {
    return key
        .split("/")
        .map((segment) => encodeRfc3986(segment))
        .join("/");
}

/** 规范化前缀片段，去除首尾多余的 `/` 与反斜杠。 */
export function normalizePrefixSegment(segment: string): string {
    return segment
        .trim()
        .replace(/\\/gu, "/")
        .replace(/^\/+/u, "")
        .replace(/\/+$/u, "");
}

/**
 * 组合基础前缀与作品目录名，得到以 `/` 结尾的 S3 项目前缀（如 `neuro-book/维露娜的异界奇谈/`）。
 * 如果两者都为空，返回空串（表示桶根目录）。
 */
export function buildProjectRemotePrefix(basePrefix: string, projectDirName: string): string {
    const parts = [normalizePrefixSegment(basePrefix), normalizePrefixSegment(projectDirName)].filter((part) => part !== "");
    return parts.length === 0 ? "" : `${parts.join("/")}/`;
}

/** 将远端完整 S3 Key 剥离项目前缀，还原相对路径；不匹配前缀或为目录占位符时返回 null。 */
export function stripRemotePrefix(fullKey: string, projectPrefix: string): string | null {
    if (projectPrefix !== "" && !fullKey.startsWith(projectPrefix)) return null;
    const relative = projectPrefix === "" ? fullKey : fullKey.slice(projectPrefix.length);
    if (relative === "" || relative.endsWith("/")) return null;
    return relative;
}
