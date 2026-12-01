import {describe, expect, test} from "bun:test";

import {isNbookMetaPath, normalizeRelativePath, shouldIgnorePath} from "../shared/ignore";

describe("ignore rules", () => {
    test("always ignores locks, sqlite, git, temp files, and conflict markers", () => {
        const opts = {syncProjectMeta: true, extraPatterns: ""};

        expect(shouldIgnorePath(".nbook/locks/files", opts)).toBe(true);
        expect(shouldIgnorePath(".nbook/locks/project.json.lock", opts)).toBe(true);
        expect(shouldIgnorePath(".nbook/storage.sqlite", opts)).toBe(true);
        expect(shouldIgnorePath(".nbook/storage.sqlite-wal", opts)).toBe(true);
        expect(shouldIgnorePath(".nbook/storage.sqlite-shm", opts)).toBe(true);
        expect(shouldIgnorePath(".git/HEAD", opts)).toBe(true);
        expect(shouldIgnorePath("chapters/01.md.tmp", opts)).toBe(true);
        expect(shouldIgnorePath("chapters/01.conflict-20261201-183045.md", opts)).toBe(true);
        expect(shouldIgnorePath("~$draft.md", opts)).toBe(true);
        expect(shouldIgnorePath(".DS_Store", opts)).toBe(true);
        expect(shouldIgnorePath("folder/Thumbs.db", opts)).toBe(true);
    });

    test("respects syncProjectMeta whitelist for .nbook/", () => {
        const enabled = {syncProjectMeta: true, extraPatterns: ""};
        expect(shouldIgnorePath(".nbook", enabled, undefined, true)).toBe(false);
        expect(shouldIgnorePath(".nbook/project.json", enabled)).toBe(false);
        expect(shouldIgnorePath(".nbook/settings.json", enabled)).toBe(false);
        expect(shouldIgnorePath(".nbook/cache.json", enabled)).toBe(true);
        expect(isNbookMetaPath(".nbook/project.json")).toBe(true);
        expect(isNbookMetaPath("chapters/01.md")).toBe(false);

        const disabled = {syncProjectMeta: false, extraPatterns: ""};
        expect(shouldIgnorePath(".nbook", disabled, undefined, true)).toBe(true);
        expect(shouldIgnorePath(".nbook/project.json", disabled)).toBe(true);
    });

    test("supports user glob patterns and comments", () => {
        const opts = {
            syncProjectMeta: true,
            extraPatterns: "# comment line\n*.bak\ndrafts/\nassets/raw/**\n",
        };
        expect(shouldIgnorePath("chapters/ch1.bak", opts)).toBe(true);
        expect(shouldIgnorePath("drafts/idea.md", opts)).toBe(true);
        expect(shouldIgnorePath("assets/raw/a/b/img.psd", opts)).toBe(true);
        expect(shouldIgnorePath("chapters/ch1.md", opts)).toBe(false);
        expect(shouldIgnorePath("assets/cover.webp", opts)).toBe(false);
    });

    test("normalizes Windows slashes and blocks path traversal", () => {
        expect(normalizeRelativePath(".\\卷一\\第一章.md")).toBe("卷一/第一章.md");
        expect(shouldIgnorePath("../secret.md", {syncProjectMeta: true, extraPatterns: ""})).toBe(true);
    });
});
