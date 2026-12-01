/**
 * 工作区文件忽略规则引擎（纯函数）：
 * - 始终保护并排除运行期锁文件、SQLite 本地库、Git 仓库及常见系统临时文件；
 * - `.nbook/` 下按设置仅放行 `project.json` 与 `settings.json`，绝不同步 `locks/` 与 `storage.sqlite*`；
 * - 支持用户按行编写类似 `.gitignore` 的简单通配规则（`*`、`**`、`?`、目录后缀 `/`、注释 `#`）。
 */

export interface IgnoreOptions {
    readonly syncProjectMeta: boolean;
    readonly extraPatterns: string;
}

/** 规范化相对路径：统一为 `/` 分隔、去除前导 `./` 与 `/`、去除尾随 `/`。 */
export function normalizeRelativePath(rawPath: string): string {
    return rawPath
        .replace(/\\/gu, "/")
        .replace(/^\.\/+/u, "")
        .replace(/^\/+/u, "")
        .replace(/\/+$/u, "");
}

/** 绝对不能同步的系统与运行期敏感路径。 */
const ALWAYS_IGNORED_SEGMENTS = new Set([
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    ".DS_Store",
    "Thumbs.db",
    "desktop.ini",
]);

const ALWAYS_IGNORED_SUFFIXES = [
    ".tmp",
    ".temp",
    ".swp",
    ".swo",
    ".part",
    ".crdownload",
    "~",
];

/** 本插件生成的冲突副本文件名模式（例如 `01.conflict-20261201-183045.md`），绝不上传到云端。 */
const CONFLICT_COPY_PATTERN = /\.conflict-\d{8}-\d{6}(?:\.[^/]+)?$/u;

export function isConflictCopyPath(rawPath: string): boolean {
    const rel = normalizeRelativePath(rawPath);
    return CONFLICT_COPY_PATTERN.test(rel);
}

/** `.nbook/` 下允许随作品同步的白名单元数据文件。 */
const SYNCABLE_NBOOK_FILES = new Set([
    ".nbook/project.json",
    ".nbook/settings.json",
]);

/** 将单条 glob 规则转为正则表达式（支持 `*`、`**`、`?`、目录前缀与尾随 `/`）。 */
function compileGlobRule(rawLine: string): RegExp | null {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return null;
    const normalized = trimmed.replace(/\\/gu, "/").replace(/^\.\/+/u, "");
    const dirOnly = normalized.endsWith("/");
    const anchored = normalized.startsWith("/");
    const pattern = normalized.replace(/^\/+/u, "").replace(/\/+$/u, "");
    if (pattern === "") return null;

    let regex = "";
    for (let i = 0; i < pattern.length; i += 1) {
        const ch = pattern[i]!;
        if (ch === "*") {
            if (pattern[i + 1] === "*") {
                if (pattern[i + 2] === "/") {
                    regex += "(?:.*/)?";
                    i += 2;
                } else {
                    regex += ".*";
                    i += 1;
                }
            } else {
                regex += "[^/]*";
            }
        } else if (ch === "?") {
            regex += "[^/]";
        } else {
            regex += ch.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
        }
    }

    const hasSlash = pattern.includes("/");
    const prefix = anchored || hasSlash ? "^" : "(?:^|/)";
    const suffix = dirOnly ? "(?:/.*)?$" : "(?:/.*)?$";
    return new RegExp(`${prefix}${regex}${suffix}`, "u");
}

export function parseIgnorePatterns(raw: string): ReadonlyArray<RegExp> {
    const rules: RegExp[] = [];
    for (const line of raw.split(/\r?\n/u)) {
        const compiled = compileGlobRule(line);
        if (compiled !== null) rules.push(compiled);
    }
    return rules;
}

/**
 * 判断某个相对路径是否应当被同步忽略。
 * 可同时用于目录剪枝（`isDirectory: true`）与文件过滤。
 */
export function shouldIgnorePath(
    rawPath: string,
    options: IgnoreOptions,
    compiledExtra?: ReadonlyArray<RegExp>,
    isDirectory = false,
): boolean {
    const rel = normalizeRelativePath(rawPath);
    if (rel === "") return false;
    // 防路径穿越
    if (rel === ".." || rel.startsWith("../") || rel.includes("/../")) return true;

    const segments = rel.split("/");
    for (const segment of segments) {
        if (ALWAYS_IGNORED_SEGMENTS.has(segment)) return true;
        if (segment.startsWith(".sync-conflict-")) return true;
    }

    const base = segments[segments.length - 1] ?? "";
    if (!isDirectory) {
        for (const suffix of ALWAYS_IGNORED_SUFFIXES) {
            if (base.endsWith(suffix)) return true;
        }
        // 办公软件临时锁文件（如 ~$chapter.md）
        if (base.startsWith("~$")) return true;
        // 本插件生成的本地冲突副本，不上传到云端污染其他设备
        if (CONFLICT_COPY_PATTERN.test(base)) return true;
    }

    // `.nbook` 目录精细控制：绝不同步 locks/ 与 storage.sqlite*，仅按配置放行白名单元数据
    if (segments[0] === ".nbook") {
        if (!options.syncProjectMeta) return true;
        if (rel === ".nbook") return false; // 允许进入 `.nbook` 目录以检查白名单文件
        return !SYNCABLE_NBOOK_FILES.has(rel);
    }

    // 用户自定义规则
    const rules = compiledExtra ?? parseIgnorePatterns(options.extraPatterns);
    for (const rule of rules) {
        if (rule.test(rel)) return true;
    }

    return false;
}

/** 判断相对路径是否属于 `.nbook/` 元数据路径（需要特殊原子写，而非普通 WorkspaceFiles 路径）。 */
export function isNbookMetaPath(rawPath: string): boolean {
    const rel = normalizeRelativePath(rawPath);
    return SYNCABLE_NBOOK_FILES.has(rel);
}
