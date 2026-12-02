/**
 * 同步后端工厂：统一按 `provider` 校验配置、计算基线隔离键并构造对应的 `RemoteStore` 实例。
 */

import {resolve} from "node:path";

import {buildProjectRemotePrefix} from "../shared/s3-xml";
import type {AllProviderConfigs} from "../shared/sync-types";
import {GitApiClient, validateGitApiConfig} from "./git-api-client";
import {LocalDirClient, validateLocalDirConfig} from "./local-dir-client";
import type {RemoteStore} from "./remote-store";
import {S3Client, validateS3Config} from "./s3-client";
import {WebDavClient, validateWebDavConfig} from "./webdav-client";

export function validateProviderConfig(configs: AllProviderConfigs): string | null {
    switch (configs.provider) {
        case "s3":
            return validateS3Config(configs.s3);
        case "webdav":
            return validateWebDavConfig(configs.webdav);
        case "github":
            return validateGitApiConfig(configs.github);
        case "local":
            return validateLocalDirConfig(configs.local);
    }
}

export function isProviderConfigured(configs: AllProviderConfigs): boolean {
    return validateProviderConfig(configs) === null;
}

export function basePrefixOf(configs: AllProviderConfigs): string {
    switch (configs.provider) {
        case "s3":
            return configs.s3.basePrefix;
        case "webdav":
            return configs.webdav.basePrefix;
        case "github":
            return configs.github.basePrefix;
        case "local":
            return configs.local.basePrefix;
    }
}

export function resolveRemotePrefix(configs: AllProviderConfigs, projectDirName: string): string {
    return buildProjectRemotePrefix(basePrefixOf(configs), projectDirName);
}

/**
 * 计算基线归属键：把 provider 与远端实例标识编入基线键，
 * 避免从 S3 切换到 WebDAV / GitHub / 本地目录时沿用不同算法的 ETag 导致误判。
 */
export function buildManifestTargetKey(configs: AllProviderConfigs, remotePrefix: string): string {
    switch (configs.provider) {
        case "s3":
            return `s3:${configs.s3.endpoint.trim()}/${configs.s3.bucket.trim()}:${remotePrefix}`;
        case "webdav":
            return `webdav:${configs.webdav.url.trim().replace(/\/+$/u, "")}:${remotePrefix}`;
        case "github":
            return `github:${configs.github.apiBaseUrl.trim().replace(/\/+$/u, "")}/${configs.github.owner.trim()}/${configs.github.repo.trim()}@${configs.github.branch.trim()}:${remotePrefix}`;
        case "local":
            return `local:${configs.local.rootDir.trim() ? resolve(configs.local.rootDir.trim()) : ""}:${remotePrefix}`;
    }
}

/**
 * 判断已保存的 Manifest 是否匹配当前后端与远端前缀：
 * 兼容 0.1.x 版本仅存 `remotePrefix` 的旧 S3 基线，升级无缝衔接。
 */
export function isManifestMatchingTarget(
    storedRemotePrefix: string,
    configs: AllProviderConfigs,
    remotePrefix: string,
): boolean {
    const canonical = buildManifestTargetKey(configs, remotePrefix);
    if (storedRemotePrefix === canonical) return true;
    // 兼容 v0.1.x 旧格式 S3 基线
    if (configs.provider === "s3" && storedRemotePrefix === remotePrefix) return true;
    return false;
}

export function createRemoteStore(
    configs: AllProviderConfigs,
    options: {readonly localProjectRoot?: string | null; readonly fetchImpl?: typeof fetch} = {},
): RemoteStore {
    switch (configs.provider) {
        case "s3":
            return new S3Client(configs.s3, options.fetchImpl);
        case "webdav":
            return new WebDavClient(configs.webdav, options.fetchImpl);
        case "github":
            return new GitApiClient(configs.github, options.fetchImpl);
        case "local":
            return new LocalDirClient(configs.local, options.localProjectRoot);
    }
}
