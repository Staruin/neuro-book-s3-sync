/**
 * 浏览器端同步状态 Store：
 * - 连接当前窗口绑定项目的 `projectSyncContract` 远程服务；
 * - 订阅 `stateChanged` 实时更新侧栏视图与状态栏条目；
 * - 优雅处理未打开作品（书架页 `target-gone`）与断线重连场景。
 */

import {ref} from "vue";
import type {Ref} from "vue";

import type {RemoteSubscription} from "@notnotype/nb-plugin-sdk";

import type {ConflictResolutionChoice, ProjectSyncState, SyncMode, SyncPlan} from "../shared/sync-types";

type CallOutcome<T> =
    | {readonly ok: true; readonly value: T}
    | {readonly ok: false; readonly code: string; readonly detail?: unknown};

export interface ProjectSyncRemoteClient {
    getState(input: Record<string, never>): Promise<CallOutcome<ProjectSyncState>>;
    previewPlan(input: {readonly mode?: SyncMode}): Promise<CallOutcome<SyncPlan>>;
    syncNow(input: {
        readonly mode?: SyncMode;
        readonly forceDelete?: boolean;
        readonly trigger?: "manual";
    }): Promise<CallOutcome<ProjectSyncState>>;
    resolveConflict(input: {
        readonly path: string;
        readonly choice: ConflictResolutionChoice;
    }): Promise<CallOutcome<ProjectSyncState>>;
    cancelSync(input: Record<string, never>): Promise<CallOutcome<{readonly cancelled: boolean}>>;
    resetBaseline(input: Record<string, never>): Promise<CallOutcome<ProjectSyncState>>;
    notifyWindowClosing(input: Record<string, never>): Promise<CallOutcome<{readonly triggered: boolean}>>;
    events: {
        stateChanged: {
            subscribe(
                filter: Record<string, never>,
                listener: (state: ProjectSyncState) => void,
                options?: {readonly onEnd?: (reason: string) => void},
            ): Promise<CallOutcome<RemoteSubscription>>;
        };
    };
}

export interface SyncBrowserStore {
    readonly ready: Ref<boolean>;
    readonly connected: Ref<boolean>;
    readonly state: Ref<ProjectSyncState | null>;
    readonly preview: Ref<SyncPlan | null>;
    readonly previewLoading: Ref<boolean>;
    readonly problem: Ref<string | null>;
    readonly notice: Ref<string | null>;
    connect(): Promise<void>;
    syncNow(mode?: SyncMode, forceDelete?: boolean): Promise<boolean>;
    resolveConflict(path: string, choice: ConflictResolutionChoice): Promise<boolean>;
    previewChanges(mode?: SyncMode): Promise<void>;
    cancelSync(): Promise<void>;
    resetBaseline(): Promise<void>;
    notifyClosing(): void;
    dispose(): void;
}

function formatRemoteError(outcome: {readonly code: string; readonly detail?: unknown}): string {
    if (outcome.detail && typeof outcome.detail === "object" && "message" in outcome.detail) {
        const msg = (outcome.detail as {readonly message?: unknown}).message;
        if (typeof msg === "string" && msg !== "") return msg;
    }
    if (typeof outcome.detail === "string" && outcome.detail !== "") return outcome.detail;
    return outcome.code;
}

export function createSyncBrowserStore(remote: ProjectSyncRemoteClient): SyncBrowserStore {
    const ready = ref(false);
    const connected = ref(false);
    const state = ref<ProjectSyncState | null>(null);
    const preview = ref<SyncPlan | null>(null);
    const previewLoading = ref(false);
    const problem = ref<string | null>(null);
    const notice = ref<string | null>(null);

    let subscription: RemoteSubscription | null = null;
    let disposed = false;

    async function connect(): Promise<void> {
        if (disposed) return;
        subscription?.release();
        subscription = null;
        problem.value = null;

        const sub = await remote.events.stateChanged.subscribe(
            {},
            (next) => {
                state.value = next;
                ready.value = true;
                connected.value = true;
                problem.value = null;
            },
            {
                onEnd: () => {
                    connected.value = false;
                },
            },
        );

        if (disposed) {
            if (sub.ok) sub.value.release();
            return;
        }

        if (sub.ok) {
            subscription = sub.value;
            connected.value = true;
            const current = await remote.getState({});
            if (!disposed && current.ok) {
                state.value = current.value;
                ready.value = true;
            }
            return;
        }

        // 在书架页（没有打开作品）时，project 目标不存在属于正常情况，不报错
        if (sub.code === "target-gone") {
            ready.value = false;
            connected.value = false;
            return;
        }

        ready.value = false;
        connected.value = false;
        problem.value = formatRemoteError(sub);
    }

    async function syncNow(mode: SyncMode = "bidirectional", forceDelete = false): Promise<boolean> {
        problem.value = null;
        notice.value = null;
        const result = await remote.syncNow({mode, forceDelete, trigger: "manual"});
        if (result.ok) {
            state.value = result.value;
            preview.value = null;
            return true;
        }
        problem.value = formatRemoteError(result);
        return false;
    }

    async function resolveConflict(path: string, choice: ConflictResolutionChoice): Promise<boolean> {
        problem.value = null;
        notice.value = null;
        const result = await remote.resolveConflict({path, choice});
        if (result.ok) {
            state.value = result.value;
            preview.value = null;
            return true;
        }
        problem.value = formatRemoteError(result);
        return false;
    }

    async function previewChanges(mode: SyncMode = "bidirectional"): Promise<void> {
        previewLoading.value = true;
        problem.value = null;
        notice.value = null;
        try {
            const result = await remote.previewPlan({mode});
            if (result.ok) {
                preview.value = result.value;
            } else {
                problem.value = formatRemoteError(result);
            }
        } finally {
            previewLoading.value = false;
        }
    }

    async function cancelSync(): Promise<void> {
        await remote.cancelSync({});
    }

    async function resetBaseline(): Promise<void> {
        problem.value = null;
        const result = await remote.resetBaseline({});
        if (result.ok) {
            state.value = result.value;
            preview.value = null;
            notice.value = "resetDone";
        } else {
            problem.value = formatRemoteError(result);
        }
    }

    function notifyClosing(): void {
        if (!connected.value || state.value === null) return;
        void remote.notifyWindowClosing({}).catch(() => {});
    }

    function dispose(): void {
        disposed = true;
        subscription?.release();
        subscription = null;
        connected.value = false;
    }

    return {
        ready,
        connected,
        state,
        preview,
        previewLoading,
        problem,
        notice,
        connect,
        syncNow,
        resolveConflict,
        previewChanges,
        cancelSync,
        resetBaseline,
        notifyClosing,
        dispose,
    };
}
