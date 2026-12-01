import {describe, expect, test} from "bun:test";

import {computeSyncPlan, formatConflictCopyPath} from "../shared/sync-planner";
import type {LocalFileEntry, ManifestEntry, RemoteFileEntry, SyncManifest} from "../shared/sync-types";

function local(path: string, sha256: string, mtimeMs = 1000, size = 100): LocalFileEntry {
    return {path, sha256, mtimeMs, size};
}

function remote(path: string, etag: string, lastModifiedMs = 1000, size = 100): RemoteFileEntry {
    return {path, key: `book/${path}`, etag, lastModifiedMs, size};
}

function baseEntry(localSha256: string, remoteEtag: string, size = 100): ManifestEntry {
    return {
        localSha256,
        localSize: size,
        localMtimeMs: 1000,
        remoteEtag,
        remoteSize: size,
        remoteLastModifiedMs: 1000,
        syncedAt: 1000,
    };
}

const NOW = Date.UTC(2026, 11, 1, 10, 30, 0);

describe("3-way sync planner", () => {
    test("uploads new local files and downloads new remote files on first sync", () => {
        const plan = computeSyncPlan(
            new Map([["ch1.md", local("ch1.md", "sha1")]]),
            new Map([["ch2.md", remote("ch2.md", "etag2")]]),
            null,
            {mode: "bidirectional", conflictStrategy: "keep-both", deleteProtectionPercent: 50, now: NOW},
        );

        expect(plan.actions.map((a) => `${a.kind}:${a.path}`)).toEqual(["upload:ch1.md", "download:ch2.md"]);
        expect(plan.deleteProtectionBlocked).toBeNull();
    });

    test("handles 3-way unchanged, local edit, remote edit, and one-sided deletes accurately", () => {
        const manifest: SyncManifest = {
            remotePrefix: "book/",
            updatedAt: 1000,
            files: {
                "same.md": baseEntry("s1", "e1"),
                "local-edit.md": baseEntry("s2", "e2"),
                "remote-edit.md": baseEntry("s3", "e3"),
                "local-del.md": baseEntry("s4", "e4"),
                "remote-del.md": baseEntry("s5", "e5"),
            },
        };

        const locals = new Map<string, LocalFileEntry>([
            ["same.md", local("same.md", "s1")],
            ["local-edit.md", local("local-edit.md", "s2-new")],
            ["remote-edit.md", local("remote-edit.md", "s3")],
            ["remote-del.md", local("remote-del.md", "s5")],
        ]);

        const remotes = new Map<string, RemoteFileEntry>([
            ["same.md", remote("same.md", "e1")],
            ["local-edit.md", remote("local-edit.md", "e2")],
            ["remote-edit.md", remote("remote-edit.md", "e3-new")],
            ["local-del.md", remote("local-del.md", "e4")],
        ]);

        const plan = computeSyncPlan(locals, remotes, manifest, {
            mode: "bidirectional",
            conflictStrategy: "keep-both",
            deleteProtectionPercent: 50,
            now: NOW,
        });

        expect(plan.unchangedCount).toBe(1);
        expect(plan.actions.map((a) => `${a.kind}:${a.path}`)).toEqual([
            "delete-remote:local-del.md",
            "upload:local-edit.md",
            "delete-local:remote-del.md",
            "download:remote-edit.md",
        ]);
        expect(plan.deleteProtectionBlocked).toBeNull();
    });

    test("preserves modified side when the other side deleted the file", () => {
        const manifest: SyncManifest = {
            remotePrefix: "book/",
            updatedAt: 1000,
            files: {
                "a.md": baseEntry("s1", "e1"),
                "b.md": baseEntry("s2", "e2"),
            },
        };

        // a.md: remote deleted, local modified -> re-upload local
        // b.md: local deleted, remote modified -> re-download remote
        const plan = computeSyncPlan(
            new Map([["a.md", local("a.md", "s1-modified")]]),
            new Map([["b.md", remote("b.md", "e2-modified")]]),
            manifest,
            {mode: "bidirectional", conflictStrategy: "keep-both", deleteProtectionPercent: 50, now: NOW},
        );

        expect(plan.actions.map((a) => `${a.kind}:${a.path}`)).toEqual(["upload:a.md", "download:b.md"]);
    });

    test("supports all 4 conflict strategies when both sides modified the same file", () => {
        const manifest: SyncManifest = {
            remotePrefix: "book/",
            updatedAt: 1000,
            files: {"ch1.md": baseEntry("s0", "e0")},
        };
        const locals = new Map([["ch1.md", local("ch1.md", "s-local", 2000)]]);
        const remotes = new Map([["ch1.md", remote("ch1.md", "e-remote", 3000)]]);

        const keepBoth = computeSyncPlan(locals, remotes, manifest, {
            mode: "bidirectional",
            conflictStrategy: "keep-both",
            deleteProtectionPercent: 50,
            now: NOW,
        });
        expect(keepBoth.actions[0]!.kind).toBe("conflict-keep-both");
        expect(keepBoth.actions[0]!.conflictCopyPath).toBe(formatConflictCopyPath("ch1.md", NOW));

        const newer = computeSyncPlan(locals, remotes, manifest, {
            mode: "bidirectional",
            conflictStrategy: "newer",
            deleteProtectionPercent: 50,
            now: NOW,
        });
        expect(newer.actions[0]!.kind).toBe("conflict-download-remote");

        const localWins = computeSyncPlan(locals, remotes, manifest, {
            mode: "bidirectional",
            conflictStrategy: "local-wins",
            deleteProtectionPercent: 50,
            now: NOW,
        });
        expect(localWins.actions[0]!.kind).toBe("conflict-upload-local");

        const remoteWins = computeSyncPlan(locals, remotes, manifest, {
            mode: "bidirectional",
            conflictStrategy: "remote-wins",
            deleteProtectionPercent: 50,
            now: NOW,
        });
        expect(remoteWins.actions[0]!.kind).toBe("conflict-download-remote");
    });

    test("blocks mass deletions unless forceDelete is true", () => {
        const manifest: SyncManifest = {
            remotePrefix: "book/",
            updatedAt: 1000,
            files: {
                "1.md": baseEntry("s1", "e1"),
                "2.md": baseEntry("s2", "e2"),
                "3.md": baseEntry("s3", "e3"),
                "4.md": baseEntry("s4", "e4"),
            },
        };
        // Local accidentally wiped -> would delete 4/4 remote files
        const remotes = new Map([
            ["1.md", remote("1.md", "e1")],
            ["2.md", remote("2.md", "e2")],
            ["3.md", remote("3.md", "e3")],
            ["4.md", remote("4.md", "e4")],
        ]);

        const blocked = computeSyncPlan(new Map(), remotes, manifest, {
            mode: "bidirectional",
            conflictStrategy: "keep-both",
            deleteProtectionPercent: 50,
            now: NOW,
        });
        expect(blocked.deleteProtectionBlocked).not.toBeNull();
        expect(blocked.deleteProtectionBlocked!.side).toBe("remote");
        expect(blocked.deleteProtectionBlocked!.deleteCount).toBe(4);

        const forced = computeSyncPlan(new Map(), remotes, manifest, {
            mode: "bidirectional",
            conflictStrategy: "keep-both",
            deleteProtectionPercent: 50,
            forceDelete: true,
            now: NOW,
        });
        expect(forced.deleteProtectionBlocked).toBeNull();
        expect(forced.remoteDeletes).toBe(4);
    });

    test("skips duplicate conflicts while copy exists and uploads once user deletes conflict copy", () => {
        const copyPath = "ch1.conflict-20261201-103000.md";
        const manifest: SyncManifest = {
            remotePrefix: "book/",
            updatedAt: 1000,
            files: {"ch1.md": baseEntry("s0", "e0")},
            pendingConflicts: {
                "ch1.md": {
                    path: "ch1.md",
                    copyPath,
                    remoteEtag: "e-remote",
                    remoteSize: 100,
                    remoteLastModifiedMs: 3000,
                    detectedAt: 3500,
                },
            },
        };
        const locals = new Map([["ch1.md", local("ch1.md", "s-merged", 4000)]]);
        const remotes = new Map([["ch1.md", remote("ch1.md", "e-remote", 3000)]]);

        // 1. 冲突副本仍存在 -> 跳过，不重复创建新副本
        const whileWaiting = computeSyncPlan(locals, remotes, manifest, {
            mode: "bidirectional",
            conflictStrategy: "keep-both",
            deleteProtectionPercent: 50,
            now: NOW,
            existingConflictCopies: new Set([copyPath]),
        });
        expect(whileWaiting.actions).toHaveLength(0);
        expect(whileWaiting.unchangedCount).toBe(1);

        // 2. 用户已手动合并并删除了冲突副本 -> 自动上传本地合并版本
        const afterDeletedCopy = computeSyncPlan(locals, remotes, manifest, {
            mode: "bidirectional",
            conflictStrategy: "keep-both",
            deleteProtectionPercent: 50,
            now: NOW,
            existingConflictCopies: new Set(),
        });
        expect(afterDeletedCopy.actions.map((a) => `${a.kind}:${a.path}`)).toEqual(["upload:ch1.md"]);

        // 3. 若远端又被其他设备改了新版本 -> 仍安全触发新冲突，不盲目覆盖
        const remoteNewer = new Map([["ch1.md", remote("ch1.md", "e-remote-v2", 5000)]]);
        const withNewRemote = computeSyncPlan(locals, remoteNewer, manifest, {
            mode: "bidirectional",
            conflictStrategy: "keep-both",
            deleteProtectionPercent: 50,
            now: NOW,
            existingConflictCopies: new Set(),
        });
        expect(withNewRemote.actions[0]!.kind).toBe("conflict-keep-both");
    });
});
