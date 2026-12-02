/**
 * 本地 / 挂载目录同步适配器（实现统一 RemoteStore 接口）：
 * - 适用于 NAS SMB 共享盘（`Z:\Books` / `\\NAS\Books`）、移动硬盘、OneDrive / iCloud / 群晖 Drive 本地目录；
 * - 写入采用同目录临时文件 + 原子 rename；删除后自动清理空父目录；
 * - 内置自循环保护：禁止把同步目标指向当前作品目录自身或其父/子目录。
 */

import {constants} from "node:fs";
import {randomUUID} from "node:crypto";
import {access, mkdir, readdir, readFile, rename, rm, stat, writeFile} from "node:fs/promises";
import {dirname, join, resolve, sep} from "node:path";

import {normalizePrefixSegment} from "../shared/s3-xml";
import type {LocalDirConnectionConfig} from "../shared/sync-types";
import type {ConnectionTestResult, PutObjectResult, RemoteObjectBody, RemoteObjectItem, RemoteStore} from "./remote-store";
import {sha256Hex} from "./s3-client";

export function validateLocalDirConfig(config: LocalDirConnectionConfig): string | null {
    if (config.rootDir.trim() === "") return "请填写本地或挂载的同步根目录路径";
    return null;
}

export function isLocalDirConfigured(config: LocalDirConnectionConfig): boolean {
    return validateLocalDirConfig(config) === null;
}

function isPathOverlap(a: string, b: string): boolean {
    const ra = resolve(a).toLowerCase();
    const rb = resolve(b).toLowerCase();
    const sepLower = sep.toLowerCase();
    return ra === rb || ra.startsWith(rb + sepLower) || rb.startsWith(ra + sepLower);
}

export class LocalDirClient implements RemoteStore {
    private readonly rootDir: string;
    private readonly localProjectRoot: string | null;

    constructor(config: LocalDirConnectionConfig, localProjectRoot?: string | null) {
        this.rootDir = resolve(config.rootDir.trim());
        this.localProjectRoot = localProjectRoot ? resolve(localProjectRoot) : null;
    }

    private resolveTarget(key: string): string {
        const clean = normalizePrefixSegment(key);
        if (clean === "" || clean === ".." || clean.startsWith("../") || clean.includes("/../")) {
            throw new Error(`非法的同步目标路径：${key}`);
        }
        const full = resolve(this.rootDir, ...clean.split("/"));
        if (full !== this.rootDir && !full.startsWith(this.rootDir + sep)) {
            throw new Error(`路径越出同步根目录：${key}`);
        }
        return full;
    }

    private assertNoSelfOverlap(prefix: string): void {
        if (this.localProjectRoot === null) return;
        const cleanPrefix = normalizePrefixSegment(prefix);
        const targetDir = cleanPrefix === "" ? this.rootDir : this.resolveTarget(cleanPrefix);
        if (isPathOverlap(targetDir, this.localProjectRoot)) {
            throw new Error(`同步目标目录（${targetDir}）与当前作品目录重叠，已阻止自循环同步`);
        }
    }

    async testConnection(basePrefix: string): Promise<ConnectionTestResult> {
        const start = Date.now();
        await mkdir(this.rootDir, {recursive: true});
        await access(this.rootDir, constants.R_OK | constants.W_OK);

        const cleanBase = normalizePrefixSegment(basePrefix);
        const scanDir = cleanBase === "" ? this.rootDir : this.resolveTarget(cleanBase);
        const remoteProjects: string[] = [];
        try {
            const entries = await readdir(scanDir, {withFileTypes: true});
            for (const entry of entries) {
                if (entry.isDirectory() && !entry.name.startsWith(".")) {
                    remoteProjects.push(entry.name);
                }
            }
        } catch {
            // basePrefix 目录尚未创建时返回空列表
        }
        remoteProjects.sort();
        return {
            latencyMs: Math.max(0, Date.now() - start),
            remoteProjects,
        };
    }

    async listObjects(prefix: string, signal?: AbortSignal): Promise<ReadonlyArray<RemoteObjectItem>> {
        this.assertNoSelfOverlap(prefix);
        const cleanPrefix = normalizePrefixSegment(prefix);
        const startDir = cleanPrefix === "" ? this.rootDir : this.resolveTarget(cleanPrefix);

        const results: RemoteObjectItem[] = [];

        const walk = async (dir: string, relKeyPrefix: string): Promise<void> => {
            signal?.throwIfAborted();
            let entries;
            try {
                entries = await readdir(dir, {withFileTypes: true});
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
                throw error;
            }
            for (const entry of entries) {
                signal?.throwIfAborted();
                if (entry.isSymbolicLink()) continue;
                const full = join(dir, entry.name);
                const key = relKeyPrefix === "" ? entry.name : `${relKeyPrefix}/${entry.name}`;
                if (entry.isDirectory()) {
                    await walk(full, key);
                } else if (entry.isFile()) {
                    const info = await stat(full);
                    const bytes = await readFile(full);
                    const etag = await sha256Hex(bytes);
                    results.push({
                        key,
                        size: info.size,
                        lastModifiedMs: Math.round(info.mtimeMs),
                        etag,
                    });
                }
            }
        };

        await walk(startDir, cleanPrefix);
        return results;
    }

    async getObject(key: string): Promise<RemoteObjectBody> {
        const full = this.resolveTarget(key);
        const [bytes, info] = await Promise.all([readFile(full), stat(full)]);
        const arr = new Uint8Array(bytes);
        const etag = await sha256Hex(arr);
        return {
            bytes: arr,
            etag,
            lastModifiedMs: Math.round(info.mtimeMs),
        };
    }

    async putObject(key: string, bytes: Uint8Array): Promise<PutObjectResult> {
        const clean = normalizePrefixSegment(key);
        this.assertNoSelfOverlap(clean.includes("/") ? clean.slice(0, clean.lastIndexOf("/")) : "");
        const full = this.resolveTarget(clean);
        await mkdir(dirname(full), {recursive: true});

        const tmp = `${full}.${randomUUID()}.tmp`;
        try {
            await writeFile(tmp, bytes);
            await rename(tmp, full);
        } catch (error) {
            await rm(tmp, {force: true}).catch(() => {});
            throw error;
        }

        const [info, etag] = await Promise.all([stat(full), sha256Hex(bytes)]);
        return {
            etag,
            lastModifiedMs: Math.round(info.mtimeMs),
            size: info.size,
        };
    }

    async deleteObject(key: string): Promise<void> {
        const full = this.resolveTarget(key);
        await rm(full, {force: true});
        // 清理空父目录（不越出同步根目录）
        let current = dirname(full);
        while (current !== this.rootDir && current.startsWith(this.rootDir + sep)) {
            try {
                const entries = await readdir(current);
                if (entries.length > 0) break;
                await rm(current, {recursive: false});
                current = dirname(current);
            } catch {
                break;
            }
        }
    }
}
