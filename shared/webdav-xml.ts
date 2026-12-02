/**
 * WebDAV Multistatus XML 解析纯函数：
 * - 兼容任意 XML 命名空间前缀（`d:`、`D:`、`lp1:`、无前缀等）；
 * - 正确解码中文与空格的百分号编码 `<href>`，计算相对 WebDAV 根路径的对象 Key；
 * - 识别 `<collection/>` 目录条目与文件条目，支持坚果云、群晖 NAS、Nextcloud、AList 等服务端。
 */

import {decodeXmlEntities, normalizeEtag} from "./s3-xml";

export interface WebDavEntry {
    /** 相对 WebDAV 服务根路径的 POSIX 路径（不含首尾 `/`）。 */
    readonly path: string;
    readonly isCollection: boolean;
    readonly size: number;
    readonly lastModifiedMs: number;
    readonly etag: string;
}

function readNsTag(xml: string, localName: string): string | null {
    const pattern = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${localName}>`, "iu");
    const match = pattern.exec(xml);
    return match ? decodeXmlEntities(match[1]!) : null;
}

function hasCollectionTag(xml: string): boolean {
    const resourceType = readNsTag(xml, "resourcetype");
    if (resourceType === null) return false;
    return /<(?:[a-zA-Z0-9_-]+:)?collection(?:\s[^>]*)?\/?>/iu.test(resourceType);
}

/** 将 WebDAV `<href>` 解析为相对根路径 `basePathname` 的 POSIX 相对路径；不在根下时返回 null。 */
export function resolveWebDavHref(href: string, basePathname: string): string | null {
    let rawPath = href.trim();
    if (rawPath === "") return null;

    if (/^https?:\/\//iu.test(rawPath)) {
        try {
            rawPath = new URL(rawPath).pathname;
        } catch {
            return null;
        }
    }

    let decoded: string;
    try {
        decoded = decodeURIComponent(rawPath);
    } catch {
        decoded = rawPath;
    }

    let normalizedBase: string;
    try {
        normalizedBase = decodeURIComponent(basePathname);
    } catch {
        normalizedBase = basePathname;
    }

    const cleanHref = decoded.replace(/\\/gu, "/").replace(/\/+$/u, "");
    const cleanBase = normalizedBase.replace(/\\/gu, "/").replace(/\/+$/u, "");

    if (cleanBase === "" || cleanBase === "/") {
        return cleanHref.replace(/^\/+/u, "");
    }
    if (cleanHref === cleanBase) {
        return "";
    }
    if (!cleanHref.startsWith(`${cleanBase}/`)) {
        return null;
    }
    return cleanHref.slice(cleanBase.length + 1).replace(/^\/+/u, "");
}

/** 解析 WebDAV `PROPFIND` 返回的 `<multistatus>` XML。 */
export function parseWebDavMultistatus(xml: string, basePathname: string): ReadonlyArray<WebDavEntry> {
    const entries: WebDavEntry[] = [];
    const responsePattern = /<(?:[a-zA-Z0-9_-]+:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/giu;

    let match: RegExpExecArray | null;
    while ((match = responsePattern.exec(xml)) !== null) {
        const block = match[1]!;
        const href = readNsTag(block, "href");
        if (href === null) continue;

        const relPath = resolveWebDavHref(href, basePathname);
        if (relPath === null) continue;

        const isCollection = hasCollectionTag(block) || href.trim().endsWith("/");
        const sizeStr = readNsTag(block, "getcontentlength") ?? "0";
        const lastModStr = readNsTag(block, "getlastmodified");
        const parsedTime = lastModStr ? Date.parse(lastModStr) : 0;
        const size = Number.isFinite(Number(sizeStr)) ? Math.max(0, Number(sizeStr)) : 0;
        const lastModifiedMs = Number.isFinite(parsedTime) ? parsedTime : 0;
        const rawEtag = normalizeEtag(readNsTag(block, "getetag"));
        const etag = rawEtag !== "" ? rawEtag : `${String(size)}:${String(lastModifiedMs)}`;

        entries.push({
            path: relPath,
            isCollection,
            size,
            lastModifiedMs,
            etag,
        });
    }

    return entries;
}
