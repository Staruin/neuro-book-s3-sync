import {describe, expect, test} from "bun:test";

import {buildSignedS3Request, validateS3Config} from "../backend/s3-client";
import {
    buildProjectRemotePrefix,
    encodeRfc3986,
    encodeS3KeyPath,
    parseListObjectsV2Xml,
    parseS3ErrorXml,
    stripRemotePrefix,
} from "../shared/s3-xml";

describe("s3 xml and uri helpers", () => {
    test("encodes RFC 3986 special characters and Chinese paths properly", () => {
        expect(encodeRfc3986("a!b'c(d)e*f")).toBe("a%21b%27c%28d%29e%2Af");
        expect(encodeS3KeyPath("neuro-book/维露娜/第一章 (修订).md")).toBe(
            "neuro-book/%E7%BB%B4%E9%9C%B2%E5%A8%9C/%E7%AC%AC%E4%B8%80%E7%AB%A0%20%28%E4%BF%AE%E8%AE%A2%29.md",
        );
    });

    test("builds and strips project prefixes cleanly", () => {
        const prefix = buildProjectRemotePrefix("/neuro-book/", "/维露娜的异界奇谈/");
        expect(prefix).toBe("neuro-book/维露娜的异界奇谈/");
        expect(stripRemotePrefix("neuro-book/维露娜的异界奇谈/正文/01.md", prefix)).toBe("正文/01.md");
        expect(stripRemotePrefix("neuro-book/维露娜的异界奇谈/", prefix)).toBeNull();
        expect(stripRemotePrefix("other/01.md", prefix)).toBeNull();
    });

    test("parses ListObjectsV2 XML including pagination, entities, and common prefixes", () => {
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
        <ListBucketResult>
            <IsTruncated>true</IsTruncated>
            <NextContinuationToken>tok+123&amp;456</NextContinuationToken>
            <Contents>
                <Key>neuro-book/BookA/Ch &amp; 1.md</Key>
                <LastModified>2026-12-01T10:00:00.000Z</LastModified>
                <ETag>&quot;d41d8cd98f00b204e9800998ecf8427e&quot;</ETag>
                <Size>128</Size>
            </Contents>
            <CommonPrefixes>
                <Prefix>neuro-book/BookA/</Prefix>
            </CommonPrefixes>
        </ListBucketResult>`;

        const page = parseListObjectsV2Xml(xml);
        expect(page.isTruncated).toBe(true);
        expect(page.nextContinuationToken).toBe("tok+123&456");
        expect(page.objects).toHaveLength(1);
        expect(page.objects[0]!.key).toBe("neuro-book/BookA/Ch & 1.md");
        expect(page.objects[0]!.etag).toBe("d41d8cd98f00b204e9800998ecf8427e");
        expect(page.objects[0]!.size).toBe(128);
        expect(page.commonPrefixes).toEqual(["neuro-book/BookA/"]);
    });

    test("parses S3 error XML", () => {
        const err = parseS3ErrorXml("<Error><Code>AccessDenied</Code><Message>Invalid token</Message></Error>");
        expect(err).toEqual({code: "AccessDenied", message: "Invalid token"});
    });

    test("builds deterministic AWS SigV4 request for Cloudflare R2 path-style", async () => {
        const config = {
            endpoint: "https://acct123.r2.cloudflarestorage.com",
            bucket: "my-novels",
            region: "auto",
            accessKeyId: "AKIA_TEST",
            secretAccessKey: "SECRET_TEST",
            forcePathStyle: true,
            basePrefix: "neuro-book",
        };
        expect(validateS3Config(config)).toBeNull();

        const signed = await buildSignedS3Request(config, {
            method: "GET",
            query: {"list-type": "2", prefix: "neuro-book/书A/"},
            now: new Date("2026-12-01T08:00:00.000Z"),
        });

        expect(signed.url).toBe(
            "https://acct123.r2.cloudflarestorage.com/my-novels?list-type=2&prefix=neuro-book%2F%E4%B9%A6A%2F",
        );
        expect(signed.headers["x-amz-date"]).toBe("20261201T080000Z");
        expect(signed.headers.Authorization).toContain("Credential=AKIA_TEST/20261201/auto/s3/aws4_request");
        expect(signed.headers.Authorization).toContain("SignedHeaders=host;x-amz-content-sha256;x-amz-date");
    });
});
