/**
 * `neko.s3-sync` 浏览器定义（双入口分离）：
 *
 * 1. `browser-workbench`（`onStartup`）：注册侧栏同步面板、状态栏同步状态条目与四条工作台命令，
 *    订阅当前绑定作品的 `projectSyncContract`，并在窗口关闭/离开前通知后端触发增量同步。
 * 2. `browser-settings`（按需 `onSettingsPage`）：仅在用户打开“设置 → S3 / R2 同步”时激活，
 *    将 `settingsKey` 与 `s3AdminContract` 传给设置页组件，支持在书架页直接测试连接。
 */

import {commandServiceKey} from "@notnotype/nb-plugin-sdk/commands";
import type {CommandResult} from "@notnotype/nb-plugin-sdk/commands";
import {settingsKey} from "@notnotype/nb-plugin-sdk/settings";
import {settingsPage} from "@notnotype/nb-plugin-sdk/settings/browser";
import {OPEN_VIEW_COMMAND, statusItem, view} from "@notnotype/nb-plugin-sdk/workbench";

import {
    openPanelCommand,
    plugin,
    projectSyncContract,
    pullNowCommand,
    pushNowCommand,
    s3AdminContract,
    SETTINGS_PAGE,
    syncNowCommand,
    text,
} from "../shared/contracts";
import type {SyncProviderKind} from "../shared/sync-types";
import {createSyncBrowserStore} from "./sync-store";

function providerShortText(kind: SyncProviderKind | undefined): string {
    switch (kind) {
        case "webdav":
            return "WebDAV";
        case "github":
            return "Git";
        case "local":
            return "Local";
        default:
            return "S3/R2";
    }
}

const panel = view(plugin, {
    name: "panel",
    icon: "i-lucide-cloud",
    minimumSize: {width: 220},
    load: () => import("./S3SyncView.vue"),
});

const status = statusItem(plugin, {
    name: "status",
    order: 95,
    command: panel,
});

const mainSettingsPage = settingsPage(plugin, {
    name: SETTINGS_PAGE,
    description: text("settingsPages.main.description"),
    icon: "i-lucide-cloud",
    layout: "column",
    load: () => import("./S3SettingsPage.vue"),
});

export const browserPlugin = plugin.definition([
    plugin.entry({
        id: "browser-workbench",
        location: "browser",
        activationEvents: ["onStartup"],
        dependencies: [{key: commandServiceKey}],
        contributions: {
            panel,
            status,
            syncNow: syncNowCommand,
            pushNow: pushNowCommand,
            pullNow: pullNowCommand,
            openPanel: openPanelCommand,
        },
        activate: (context) => {
            const commands = context.services.require(commandServiceKey);
            const remote = context.remote.use(projectSyncContract);
            const store = createSyncBrowserStore(remote);

            const handlePageHide = (): void => {
                store.notifyClosing();
            };

            if (typeof window !== "undefined") {
                window.addEventListener("pagehide", handlePageHide);
            }

            context.onStop(() => {
                if (typeof window !== "undefined") {
                    window.removeEventListener("pagehide", handlePageHide);
                }
                store.notifyClosing();
                store.dispose();
            });

            void store.connect();

            const runSync = (mode: "bidirectional" | "push" | "pull") => async (): Promise<CommandResult<null>> => {
                const ok = await store.syncNow(mode, false);
                if (ok) return {ok: true, value: null};
                return {ok: false, code: "execution-error", reason: store.problem.value ?? "同步失败"};
            };

            return {
                contributions: {
                    panel: panel.implement(() => ({store})),
                    status: status.implement({
                        text: () => {
                            const current = store.state.value;
                            const provider = providerShortText(current?.provider);
                            if (current === null) return text("statusBar.idle", {provider});
                            switch (current.status) {
                                case "unconfigured":
                                    return text("statusBar.unconfigured", {provider});
                                case "syncing":
                                    return text("statusBar.syncing", {provider});
                                case "conflict":
                                    return text("statusBar.conflict", {provider, count: current.activeConflicts.length});
                                case "warning":
                                    return text("statusBar.warning", {provider});
                                case "error":
                                    return text("statusBar.error", {provider});
                                case "success":
                                    return text("statusBar.synced", {provider});
                                default:
                                    return text("statusBar.idle", {provider});
                            }
                        },
                        tooltip: () => {
                            const current = store.state.value;
                            const detail = current?.lastSummary || current?.remotePrefix || providerShortText(current?.provider);
                            return text("statusBar.tooltipClick", {detail});
                        },
                        state: () => {
                            const kind = store.state.value?.status ?? "idle";
                            if (kind === "error") return "error";
                            if (kind === "conflict" || kind === "warning") return "warning";
                            return "normal";
                        },
                    }),
                    syncNow: syncNowCommand.implement(runSync("bidirectional")),
                    pushNow: pushNowCommand.implement(runSync("push")),
                    pullNow: pullNowCommand.implement(runSync("pull")),
                    openPanel: openPanelCommand.implement(async () => {
                        const res = await commands.execute(OPEN_VIEW_COMMAND, {viewId: panel.id});
                        return res.ok ? {ok: true, value: null} : {ok: false, code: "execution-error", reason: res.reason};
                    }),
                },
            };
        },
    }),

    plugin.entry({
        id: "browser-settings",
        location: "browser",
        dependencies: [{key: settingsKey}],
        contributions: {page: mainSettingsPage},
        activate: (context) => {
            const settings = context.services.require(settingsKey);
            const admin = context.remote.use(s3AdminContract);
            return {
                contributions: {
                    page: mainSettingsPage.implement(() => ({settings, admin})),
                },
            };
        },
    }),
]);
