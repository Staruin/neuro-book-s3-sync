/**
 * 本机作品目录扫描与混合安全读写层：
 * - 扫描：直接遍历项目根目录并按忽略规则剪枝，计算每个文件的 SHA-256 与修改时间；
 * - 写入/删除普通作品文件：优先经 NeuroBook 内置 `WorkspaceFiles` 服务（`project://`），自动走文件锁并刷新编辑器；
 * - 写入/删除 `.nbook/` 白名单元数据或大文件回退：采用同目录临时文件 + 原子 rename，避免写入半截文件。
 */

import {randomUUID} from "node:crypto";
import {mkdir, readdir, readFile, rename, rm, stat, writeFile} from "node:fs/promises";
import {basename, dirname, join, resolve, sep} from "node:path";

import type {WorkspaceFiles} from "@notnotype/nb-plugin-sdk/files";

import {isNbookMetaPath, normalizeRelativePath, parseIgnorePatterns, shouldIgnorePath} from "../shared/ignore";
import type {IgnoreOptions} from "../shared/ignore";
import type {LocalFileEntry} from "../shared/sync-types";
import {sha256Hex} from "./s3-client";

export interface LocalWorkspaceIO {
    readonly rootPath: string;
    readProjectDisplayName(): Promise<string>;
    scanFiles(ignore: IgnoreOptions, signal?: AbortSignal): Promise<Map<string, LocalFileEntry>>;
    fileExists(relativePath: string): Promise<boolean>;
    readFileBytes(relativePath: string): Promise<Uint8Array>;
    writeFileBytes(relativePath: string, bytes: Uint8Array, signal?: AbortSignal): Promise<LocalFileEntry>;
    deleteFile(relativePath: string, signal?: AbortSignal): Promise<void>;
}

/** 安全拼接项目内绝对路径，禁止越出项目根目录。 */
function resolveSafeProjectPath(rootPath: string, relativePath: string): string {
    const clean = normalizeRelativePath(relativePath);
    if (clean === "" || clean === ".." || clean.startsWith("../") || clean.includes("/../")) {
        throw new Error(`非法的项目相对路径：${relativePath}`);
    }
    const resolvedRoot = resolve(rootPath);
    const full = resolve(resolvedRoot, ...clean.split("/"));
    if (full !== resolvedRoot && !full.startsWith(resolvedRoot + sep)) {
        throw new Error(`路径越出作品根目录：${relativePath}`);
    }
    return full;
}

/** 原子写入磁盘文件：先写同目录临时文件再改名覆盖。 */
async function atomicWriteDiskFile(fullPath: string, bytes: Uint8Array): Promise<void> {
    await mkdir(dirname(fullPath), {recursive: true});
    const tmpPath = `${fullPath}.${randomUUID()}.tmp`;
    try {
        await writeFile(tmpPath, bytes);
        await rename(tmpPath, fullPath);
    } catch (error) {
        await rm(tmpPath, {force: true}).catch(() => {});
        throw error;
    }
}

/** 清理删除文件后遗留的空父目录（不删项目根目录与 `.nbook` 目录）。 */
async function pruneEmptyParents(rootPath: string, deletedFullPath: string): Promise<void> {
    const resolvedRoot = resolve(rootPath);
    let current = dirname(deletedFullPath);
    while (current !== resolvedRoot && current.startsWith(resolvedRoot + sep)) {
        if (basename(current) === ".nbook") break;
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

export function createLocalWorkspaceIO(rootPath: string, workspaceFiles?: WorkspaceFiles): LocalWorkspaceIO {
    const resolvedRoot = resolve(rootPath);

    async function readProjectDisplayName(): Promise<string> {
        const fallback = basename(resolvedRoot) || "project";
        try {
            const raw = await readFile(join(resolvedRoot, ".nbook", "project.json"), "utf8");
            const parsed = JSON.parse(raw) as {readonly title?: unknown} | null;
            if (typeof parsed?.title === "string" && parsed.title.trim() !== "") {
                return parsed.title.trim();
            }
        } catch {
            // 读取失败回退到文件夹名
        }
        return fallback;
    }

    async function scanFiles(ignore: IgnoreOptions, signal?: AbortSignal): Promise<Map<string, LocalFileEntry>> {
        const result = new Map<string, LocalFileEntry>();
        const compiledExtra = parseIgnorePatterns(ignore.extraPatterns);

        async function walk(currentDir: string, relativePrefix: string): Promise<void> {
            signal?.throwIfAborted();
            const entries = await readdir(currentDir, {withFileTypes: true});
            for (const entry of entries) {
                signal?.throwIfAborted();
                const rel = relativePrefix === "" ? entry.name : `${relativePrefix}/${entry.name}`;
                if (entry.isSymbolicLink()) continue;

                if (entry.isDirectory()) {
                    if (shouldIgnorePath(rel, ignore, compiledExtra, true)) continue;
                    await walk(join(currentDir, entry.name), rel);
                    continue;
                }

                if (!entry.isFile()) continue;
                if (shouldIgnorePath(rel, ignore, compiledExtra, false)) continue;

                const full = join(currentDir, entry.name);
                const info = await stat(full);
                const bytes = await readFile(full);
                const sha256 = await sha256Hex(bytes);
                result.set(rel, {
                    path: rel,
                    size: info.size,
                    mtimeMs: Math.round(info.mtimeMs),
                    sha256,
                });
            }
        }

        await walk(resolvedRoot, "");
        return result;
    }

    async function fileExists(relativePath: string): Promise<boolean> {
        try {
            const full = resolveSafeProjectPath(resolvedRoot, relativePath);
            const info = await stat(full);
            return info.isFile();
        } catch {
            return false;
        }
    }

    async function readFileBytes(relativePath: string): Promise<Uint8Array> {
        const full = resolveSafeProjectPath(resolvedRoot, relativePath);
        return new Uint8Array(await readFile(full));
    }

    async function writeFileBytes(relativePath: string, bytes: Uint8Array, signal?: AbortSignal): Promise<LocalFileEntry> {
        const clean = normalizeRelativePath(relativePath);
        const full = resolveSafeProjectPath(resolvedRoot, clean);

        let wroteViaService = false;
        if (workspaceFiles && !isNbookMetaPath(clean) && !clean.startsWith(".")) {
            const address = `project://${clean}`;
            const result = await workspaceFiles.write(address, bytes, {
                expect: "any",
                createParents: true,
                signal,
            });
            if (result.ok) {
                wroteViaService = true;
            }
        }

        if (!wroteViaService) {
            await atomicWriteDiskFile(full, bytes);
        }

        const info = await stat(full);
        const sha256 = await sha256Hex(bytes);
        return {
            path: clean,
            size: info.size,
            mtimeMs: Math.round(info.mtimeMs),
            sha256,
        };
    }

    async function deleteFile(relativePath: string, signal?: AbortSignal): Promise<void> {
        const clean = normalizeRelativePath(relativePath);
        const full = resolveSafeProjectPath(resolvedRoot, clean);

        let deletedViaService = false;
        if (workspaceFiles && !isNbookMetaPath(clean) && !clean.startsWith(".")) {
            const address = `project://${clean}`;
            const result = await workspaceFiles.delete([{address}], {signal});
            if (result.ok) {
                deletedViaService = true;
            }
        }

        if (!deletedViaService) {
            await rm(full, {force: true});
        }
        await pruneEmptyParents(resolvedRoot, full);
    }

    return {
        rootPath: resolvedRoot,
        readProjectDisplayName,
        scanFiles,
        fileExists,
        readFileBytes,
        writeFileBytes,
        deleteFile,
    };
}
