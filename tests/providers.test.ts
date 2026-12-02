import {describe, expect, test} from "bun:test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {GitApiClient} from "../backend/git-api-client";
import {LocalDirClient} from "../backend/local-dir-client";
import {buildManifestTargetKey, isManifestMatchingTarget} from "../backend/provider-factory";
import {WebDavClient} from "../backend/webdav-client";
import type {AllProviderConfigs} from "../shared/sync-types";
import {parseWebDavMultistatus, resolveWebDavHref} from "../shared/webdav-xml";

describe("WebDAV XML & client adapter", () => {
    test("parses multistatus XML with namespaces and Chinese percent-encoded hrefs", () => {
        const xml = `<?xml version="1.0" encoding="utf-8"?>
        <D:multistatus xmlns:D="DAV:">
            <D:response>
                <D:href>/dav/neuro-book/%E4%B9%A6A/</D:href>
                <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
            </D:response>
            <D:response>
                <D:href>/dav/neuro-book/%E4%B9%A6A/%E7%AC%AC%E4%B8%80%E7%AB%A0.md</D:href>
                <D:propstat><D:prop>
                    <D:resourcetype/>
                    <D:getcontentlength>42</D:getcontentlength>
                    <D:getlastmodified>Tue, 01 Dec 2026 10:00:00 GMT</D:getlastmodified>
                    <D:getetag>"abc123"</D:getetag>
                </D:prop></D:propstat>
            </D:response>
        </D:multistatus>`;

        expect(resolveWebDavHref("/dav/neuro-book/%E4%B9%A6A/", "/dav")).toBe("neuro-book/书A");
        const entries = parseWebDavMultistatus(xml, "/dav");
        expect(entries).toHaveLength(2);
        expect(entries[0]!.isCollection).toBe(true);
        expect(entries[0]!.path).toBe("neuro-book/书A");
        expect(entries[1]!.isCollection).toBe(false);
        expect(entries[1]!.path).toBe("neuro-book/书A/第一章.md");
        expect(entries[1]!.size).toBe(42);
        expect(entries[1]!.etag).toBe("abc123");
    });

    test("handles Depth:1 traversal, auto MKCOL, and Digest 401 fallback", async () => {
        const mkcolPaths: string[] = [];
        const stored = new Map<string, Uint8Array>();
        let digestChallenges = 0;

        const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? "GET";
            const auth = new Headers(init?.headers).get("authorization") ?? "";

            // 第一次请求返回 401 Digest 质询，验证客户端自动切换 Digest
            if (auth.startsWith("Basic ")) {
                digestChallenges += 1;
                return new Response("Unauthorized", {
                    status: 401,
                    headers: {"WWW-Authenticate": 'Digest realm="NAS", nonce="n123", qop="auth", algorithm=MD5'},
                });
            }
            expect(auth.startsWith("Digest ")).toBe(true);

            const decodedPath = decodeURIComponent(url.pathname);
            if (method === "MKCOL") {
                mkcolPaths.push(decodedPath);
                return new Response(null, {status: 201});
            }
            if (method === "PUT") {
                const body = new Uint8Array(await new Response(init?.body).arrayBuffer());
                stored.set(decodedPath, body);
                return new Response(null, {status: 201, headers: {ETag: '"etag-put-1"'}});
            }
            if (method === "GET") {
                const data = stored.get(decodedPath);
                if (!data) return new Response("Not Found", {status: 404});
                return new Response(new Uint8Array(data), {status: 200, headers: {ETag: '"etag-put-1"'}});
            }
            if (method === "PROPFIND") {
                const xml = `<?xml version="1.0" encoding="utf-8"?>
                <d:multistatus xmlns:d="DAV:">
                    <d:response><d:href>${url.pathname}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
                    <d:response><d:href>/dav/neuro-book/%E4%B9%A6A/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
                </d:multistatus>`;
                return new Response(xml, {status: 207});
            }
            if (method === "DELETE") {
                stored.delete(decodedPath);
                return new Response(null, {status: 204});
            }
            return new Response(null, {status: 405});
        }) as unknown as typeof fetch;

        const client = new WebDavClient(
            {
                url: "https://nas.local/dav",
                username: "neko",
                password: "secret",
                authType: "auto",
                basePrefix: "neuro-book",
            },
            mockFetch,
        );

        const conn = await client.testConnection("neuro-book");
        expect(digestChallenges).toBe(1);
        expect(conn.remoteProjects).toEqual(["书A"]);

        const bytes = new TextEncoder().encode("正文内容");
        const putRes = await client.putObject("neuro-book/书A/卷一/01.md", bytes);
        expect(putRes.etag).toBe("etag-put-1");
        expect(mkcolPaths).toEqual(["/dav/neuro-book/", "/dav/neuro-book/书A/", "/dav/neuro-book/书A/卷一/"]);

        const got = await client.getObject("neuro-book/书A/卷一/01.md");
        expect(new TextDecoder().decode(got.bytes)).toBe("正文内容");

        await client.deleteObject("neuro-book/书A/卷一/01.md");
        expect(stored.size).toBe(0);
    });
});

describe("GitHub / Gitea REST API adapter", () => {
    test("lists tree, uploads with sha, downloads blob, and deletes cleanly", async () => {
        const repoFiles = new Map<string, {bytes: Uint8Array; sha: string}>();
        let seq = 0;

        const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? "GET";
            const pathname = decodeURIComponent(url.pathname);

            if (method === "GET" && pathname === "/repos/Staruin/novels") {
                return Response.json({full_name: "Staruin/novels"});
            }
            if (method === "GET" && pathname === "/repos/Staruin/novels/git/trees/main") {
                const tree = [...repoFiles.entries()].map(([path, entry]) => ({
                    path,
                    type: "blob",
                    sha: entry.sha,
                    size: entry.bytes.byteLength,
                }));
                return Response.json({tree});
            }
            if (pathname.startsWith("/repos/Staruin/novels/contents/")) {
                const key = pathname.slice("/repos/Staruin/novels/contents/".length);
                if (method === "GET") {
                    const found = repoFiles.get(key);
                    if (!found) return Response.json({message: "Not Found"}, {status: 404});
                    return Response.json({
                        sha: found.sha,
                        size: found.bytes.byteLength,
                        content: Buffer.from(found.bytes).toString("base64"),
                    });
                }
                if (method === "PUT") {
                    const body = JSON.parse(String(init?.body ?? "{}")) as {content: string; sha?: string};
                    const bytes = new Uint8Array(Buffer.from(body.content, "base64"));
                    seq += 1;
                    const sha = `blob-sha-${String(seq)}`;
                    repoFiles.set(key, {bytes, sha});
                    return Response.json({content: {sha, size: bytes.byteLength}}, {status: 201});
                }
                if (method === "DELETE") {
                    repoFiles.delete(key);
                    return Response.json({commit: {sha: "del"}});
                }
            }
            return Response.json({message: `Unexpected ${method} ${pathname}`}, {status: 500});
        }) as unknown as typeof fetch;

        const client = new GitApiClient(
            {
                apiBaseUrl: "https://api.github.com",
                owner: "Staruin",
                repo: "novels",
                branch: "main",
                token: "ghp_test",
                basePrefix: "neuro-book",
            },
            mockFetch,
        );

        const put = await client.putObject("neuro-book/书A/01.md", new TextEncoder().encode("你好 Git"));
        expect(put.etag).toBe("blob-sha-1");

        const conn = await client.testConnection("neuro-book");
        expect(conn.remoteProjects).toEqual(["书A"]);

        const listed = await client.listObjects("neuro-book/书A/");
        expect(listed).toHaveLength(1);
        expect(listed[0]!.etag).toBe("blob-sha-1");

        const got = await client.getObject("neuro-book/书A/01.md");
        expect(new TextDecoder().decode(got.bytes)).toBe("你好 Git");

        await client.deleteObject("neuro-book/书A/01.md");
        expect(await client.listObjects("neuro-book/书A/")).toHaveLength(0);
    });
});

describe("Local / Mounted directory adapter & Manifest isolation", () => {
    test("syncs files on disk and blocks self-overlapping project roots", async () => {
        const root = await mkdtemp(join(tmpdir(), "nbook-local-sync-"));
        try {
            const client = new LocalDirClient({rootDir: root, basePrefix: "neuro-book"});
            await client.putObject("neuro-book/书B/卷一/ch1.md", new TextEncoder().encode("本地目录同步"));

            const conn = await client.testConnection("neuro-book");
            expect(conn.remoteProjects).toEqual(["书B"]);

            const listed = await client.listObjects("neuro-book/书B/");
            expect(listed).toHaveLength(1);
            expect(listed[0]!.key).toBe("neuro-book/书B/卷一/ch1.md");

            const got = await client.getObject("neuro-book/书B/卷一/ch1.md");
            expect(new TextDecoder().decode(got.bytes)).toBe("本地目录同步");

            await client.deleteObject("neuro-book/书B/卷一/ch1.md");
            expect(await client.listObjects("neuro-book/书B/")).toHaveLength(0);

            // 自循环保护：同步目标与当前作品目录重叠时应直接拒绝
            const selfOverlap = new LocalDirClient({rootDir: root, basePrefix: "neuro-book"}, join(root, "neuro-book", "书B"));
            await expect(selfOverlap.listObjects("neuro-book/书B/")).rejects.toThrow("重叠");
        } finally {
            await rm(root, {recursive: true, force: true});
        }
    });

    test("isolates manifest keys across providers while preserving v0.1.x S3 compatibility", () => {
        const base: AllProviderConfigs = {
            provider: "s3",
            s3: {endpoint: "https://r2.test", bucket: "b1", region: "auto", accessKeyId: "a", secretAccessKey: "s", forcePathStyle: true, basePrefix: "nb"},
            webdav: {url: "https://dav.test/dav", username: "u", password: "p", authType: "auto", basePrefix: "nb"},
            github: {apiBaseUrl: "https://api.github.com", owner: "o", repo: "r", branch: "main", token: "t", basePrefix: "nb"},
            local: {rootDir: "/tmp/backup", basePrefix: "nb"},
        };
        const s3Key = buildManifestTargetKey(base, "nb/书A/");
        const davKey = buildManifestTargetKey({...base, provider: "webdav"}, "nb/书A/");
        expect(s3Key).not.toBe(davKey);
        // 兼容 v0.1.x S3 旧格式基线
        expect(isManifestMatchingTarget("nb/书A/", base, "nb/书A/")).toBe(true);
        // 切换到 WebDAV 后不会误匹配旧 S3 基线
        expect(isManifestMatchingTarget("nb/书A/", {...base, provider: "webdav"}, "nb/书A/")).toBe(false);
        expect(isManifestMatchingTarget(s3Key, {...base, provider: "webdav"}, "nb/书A/")).toBe(false);
    });
});
