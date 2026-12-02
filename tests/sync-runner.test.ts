import {describe, expect, test} from "bun:test";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {createLocalWorkspaceIO} from "../backend/local-fs";
import {sha256Hex} from "../backend/s3-client";
import type {PutObjectResult, RemoteObjectBody, RemoteObjectItem, S3Store} from "../backend/s3-client";
import {ProjectSyncRunner} from "../backend/sync-runner";
import type {ManifestStore} from "../backend/sync-runner";
import type {AllProviderConfigs, ProjectSyncConfig, S3ConnectionConfig, SyncLogEntry, SyncManifest} from "../shared/sync-types";

class MemoryS3Store implements S3Store {
    readonly objects = new Map<string, {bytes: Uint8Array; etag: string; lastModifiedMs: number}>();
    private clock = 1_700_000_000_000;

    async testConnection(): Promise<{readonly latencyMs: number; readonly remoteProjects: ReadonlyArray<string>}> {
        return {latencyMs: 5, remoteProjects: []};
    }

    async listObjects(prefix: string): Promise<ReadonlyArray<RemoteObjectItem>> {
        const list: RemoteObjectItem[] = [];
        for (const [key, item] of this.objects.entries()) {
            if (prefix === "" || key.startsWith(prefix)) {
                list.push({key, size: item.bytes.byteLength, lastModifiedMs: item.lastModifiedMs, etag: item.etag});
            }
        }
        return list;
    }

    async getObject(key: string): Promise<RemoteObjectBody> {
        const item = this.objects.get(key);
        if (!item) throw new Error(`NoSuchKey: ${key}`);
        return {bytes: new Uint8Array(item.bytes), etag: item.etag, lastModifiedMs: item.lastModifiedMs};
    }

    async putObject(key: string, bytes: Uint8Array): Promise<PutObjectResult> {
        this.clock += 1000;
        const etag = await sha256Hex(bytes);
        this.objects.set(key, {bytes: new Uint8Array(bytes), etag, lastModifiedMs: this.clock});
        return {etag, lastModifiedMs: this.clock, size: bytes.byteLength};
    }

    async deleteObject(key: string): Promise<void> {
        this.objects.delete(key);
    }
}

class MemoryManifestStore implements ManifestStore {
    manifest: SyncManifest | null = null;
    logs: SyncLogEntry[] = [];

    async load() {
        return {manifest: this.manifest, logs: this.logs};
    }

    async save(manifest: SyncManifest | null, logs: ReadonlyArray<SyncLogEntry>) {
        this.manifest = manifest;
        this.logs = [...logs];
    }
}

const TEST_S3: S3ConnectionConfig = {
    endpoint: "https://test.r2.cloudflarestorage.com",
    bucket: "test-bucket",
    region: "auto",
    accessKeyId: "AK",
    secretAccessKey: "SK",
    forcePathStyle: true,
    basePrefix: "neuro-book",
};

const TEST_PROVIDERS: AllProviderConfigs = {
    provider: "s3",
    s3: TEST_S3,
    webdav: {url: "", username: "", password: "", authType: "auto", basePrefix: "neuro-book"},
    github: {apiBaseUrl: "https://api.github.com", owner: "", repo: "", branch: "main", token: "", basePrefix: "neuro-book"},
    local: {rootDir: "", basePrefix: "neuro-book"},
};

const TEST_PROJECT_CFG: ProjectSyncConfig = {
    enabled: true,
    remoteProjectDir: "测试长篇",
    syncOnOpen: true,
    syncOnClose: true,
    autoSyncIntervalMinutes: 5,
    syncOnSaveDelaySeconds: 0,
    conflictStrategy: "keep-both",
    deleteProtectionPercent: 50,
    syncProjectMeta: true,
    ignorePatterns: "*.bak\n",
    concurrency: 4,
};

describe("ProjectSyncRunner end-to-end two-device sync", () => {
    test("syncs across device A and device B, deduplicates identical first sync, and creates conflict copy on concurrent edits", async () => {
        const dirA = await mkdtemp(join(tmpdir(), "nbook-s3-a-"));
        const dirB = await mkdtemp(join(tmpdir(), "nbook-s3-b-"));
        const s3 = new MemoryS3Store();

        try {
            await mkdir(join(dirA, ".nbook", "locks"), {recursive: true});
            await mkdir(join(dirA, "正文"), {recursive: true});
            await writeFile(join(dirA, ".nbook", "project.json"), JSON.stringify({id: "1", title: "测试长篇"}));
            await writeFile(join(dirA, ".nbook", "locks", "files"), "lock-must-ignore");
            await writeFile(join(dirA, ".nbook", "storage.sqlite"), "sqlite-must-ignore");
            await writeFile(join(dirA, "正文", "01.md"), "第一章：初遇\n", "utf8");
            await writeFile(join(dirA, "正文", "temp.bak"), "ignored backup", "utf8");

            let tick = Date.UTC(2026, 11, 1, 12, 0, 0);
            const runnerA = new ProjectSyncRunner({
                localIO: createLocalWorkspaceIO(dirA),
                manifestStore: new MemoryManifestStore(),
                getConfig: () => ({providers: TEST_PROVIDERS, project: TEST_PROJECT_CFG}),
                createStore: () => s3,
                now: () => (tick += 1000),
            });

            // 1. 设备 A 首次推送：应上传 01.md 和 .nbook/project.json，忽略 locks/sqlite/.bak
            const stateA1 = await runnerA.sync({trigger: "manual"});
            expect(stateA1.status).toBe("success");
            expect(s3.objects.has("neuro-book/测试长篇/正文/01.md")).toBe(true);
            expect(s3.objects.has("neuro-book/测试长篇/.nbook/project.json")).toBe(true);
            expect(s3.objects.has("neuro-book/测试长篇/.nbook/locks/files")).toBe(false);
            expect(s3.objects.has("neuro-book/测试长篇/.nbook/storage.sqlite")).toBe(false);
            expect(s3.objects.has("neuro-book/测试长篇/正文/temp.bak")).toBe(false);

            // 2. 设备 B（空目录）同步：应完整拉取 01.md 与 project.json
            const runnerB = new ProjectSyncRunner({
                localIO: createLocalWorkspaceIO(dirB),
                manifestStore: new MemoryManifestStore(),
                getConfig: () => ({providers: TEST_PROVIDERS, project: TEST_PROJECT_CFG}),
                createStore: () => s3,
                now: () => (tick += 1000),
            });
            const stateB1 = await runnerB.sync({trigger: "startup"});
            expect(stateB1.status).toBe("success");
            expect(await readFile(join(dirB, "正文", "01.md"), "utf8")).toBe("第一章：初遇\n");

            // 3. 设备 B 修改 01.md 并同步，同时设备 A 也离线修改 01.md -> 制造真实冲突
            await writeFile(join(dirB, "正文", "01.md"), "第一章：设备B修改版\n", "utf8");
            await runnerB.sync({trigger: "close"});

            await writeFile(join(dirA, "正文", "01.md"), "第一章：设备A修改版\n", "utf8");
            const stateA2 = await runnerA.sync({trigger: "manual"});
            expect(stateA2.status).toBe("conflict");
            expect(stateA2.activeConflicts).toHaveLength(1);
            const conflictItem = stateA2.activeConflicts[0]!;
            expect(conflictItem.path).toBe("正文/01.md");
            expect(conflictItem.copyPath).toMatch(/^正文\/01\.conflict-\d{8}-\d{6}\.md$/u);
            // 本地版本完好保留，远端版本保存为冲突副本，且冲突副本绝不上传到云端
            expect(await readFile(join(dirA, "正文", "01.md"), "utf8")).toBe("第一章：设备A修改版\n");
            expect(await readFile(join(dirA, ...conflictItem.copyPath.split("/")), "utf8")).toBe("第一章：设备B修改版\n");
            expect(s3.objects.has(`neuro-book/测试长篇/${conflictItem.copyPath}`)).toBe(false);

            // 3b. 冲突副本尚在时再次同步：不应生成第二个冲突副本，也不上传冲突副本
            const stateA3 = await runnerA.sync({trigger: "interval"});
            expect(stateA3.status).toBe("conflict");
            expect(stateA3.activeConflicts).toEqual([conflictItem]);
            expect(s3.objects.has(`neuro-book/测试长篇/${conflictItem.copyPath}`)).toBe(false);

            // 3c. 用户手动合并进本地 01.md 并删除 .conflict 副本 -> 再次同步自动上传合并版并解除冲突
            await writeFile(join(dirA, "正文", "01.md"), "第一章：A与B合并最终版\n", "utf8");
            await rm(join(dirA, ...conflictItem.copyPath.split("/")), {force: true});
            const stateA4 = await runnerA.sync({trigger: "manual"});
            expect(stateA4.status).toBe("success");
            expect(stateA4.activeConflicts).toHaveLength(0);
            const cloudAfterMerge = new TextDecoder().decode((await s3.getObject("neuro-book/测试长篇/正文/01.md")).bytes);
            expect(cloudAfterMerge).toBe("第一章：A与B合并最终版\n");

            // 3d. 再制造一次冲突并用侧栏一键 resolveConflict("use-remote") 解决，应覆盖本地并自动清理副本
            await runnerB.sync({trigger: "startup"});
            await writeFile(join(dirB, "正文", "01.md"), "第一章：设备B新一版\n", "utf8");
            await runnerB.sync({trigger: "close"});
            await writeFile(join(dirA, "正文", "01.md"), "第一章：设备A草稿\n", "utf8");
            const stateA5 = await runnerA.sync({trigger: "manual"});
            expect(stateA5.status).toBe("conflict");
            const secondCopy = stateA5.activeConflicts[0]!.copyPath;
            const stateA6 = await runnerA.resolveConflict("正文/01.md", "use-remote");
            expect(stateA6.status).toBe("success");
            expect(stateA6.activeConflicts).toHaveLength(0);
            expect(await readFile(join(dirA, "正文", "01.md"), "utf8")).toBe("第一章：设备B新一版\n");
            expect(await createLocalWorkspaceIO(dirA).fileExists(secondCopy)).toBe(false);

            // 4. 设备 B 重置基线后，两端内容完全一致时不应生成多余冲突副本
            await runnerB.resetBaseline();
            const stateB2 = await runnerB.sync({trigger: "manual"});
            expect(stateB2.status).toBe("success");
            expect(stateB2.activeConflicts).toHaveLength(0);
        } finally {
            await rm(dirA, {recursive: true, force: true});
            await rm(dirB, {recursive: true, force: true});
        }
    });
});
