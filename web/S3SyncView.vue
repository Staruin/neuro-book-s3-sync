<script setup lang="ts">
/**
 * 侧栏同步控制台视图（按窄侧栏 >= 220px 设计，只用 SDK 组件与主题变量）。
 */

import SyncNotice from "./SyncNotice.vue";
import {computed} from "vue";

import {Badge, Button, Separator} from "@notnotype/nb-plugin-sdk/components";
import {usePluginText} from "@notnotype/nb-plugin-sdk/text/browser";
import type {ViewContext} from "@notnotype/nb-plugin-sdk/workbench";

import {plugin} from "../shared/contracts";
import type {SyncAction, SyncProviderKind, SyncStatusKind, SyncTrigger} from "../shared/sync-types";
import type {SyncBrowserStore} from "./sync-store";

const props = defineProps<{
    context: ViewContext;
    store: SyncBrowserStore;
}>();

const text = usePluginText<typeof import("../locales/zh-CN.json")>(plugin.id);

const current = computed(() => props.store.state.value);

const statusTone = computed<"neutral" | "accent" | "success" | "warning" | "danger">(() => {
    const kind: SyncStatusKind = current.value?.status ?? "idle";
    switch (kind) {
        case "syncing":
            return "accent";
        case "success":
            return "success";
        case "conflict":
        case "warning":
            return "warning";
        case "error":
            return "danger";
        default:
            return "neutral";
    }
});

const providerShortLabel = computed(() => {
    const kind: SyncProviderKind = current.value?.provider ?? "s3";
    switch (kind) {
        case "webdav":
            return text("providers.shortWebdav");
        case "github":
            return text("providers.shortGithub");
        case "local":
            return text("providers.shortLocal");
        default:
            return text("providers.shortS3");
    }
});

const statusLabel = computed(() => {
    const kind: SyncStatusKind = current.value?.status ?? "idle";
    switch (kind) {
        case "syncing":
            return text("panel.statusSyncing");
        case "success":
            return text("panel.statusSuccess");
        case "conflict":
            return text("panel.statusConflict");
        case "warning":
            return text("panel.statusWarning");
        case "error":
            return text("panel.statusError");
        case "unconfigured":
            return text("panel.statusUnconfigured");
        default:
            return text("panel.statusIdle");
    }
});

function formatTime(ts: number | null): string {
    if (ts === null) return text("panel.neverSynced");
    const d = new Date(ts);
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function triggerLabel(trigger: SyncTrigger): string {
    switch (trigger) {
        case "startup":
            return text("panel.triggerStartup");
        case "interval":
            return text("panel.triggerInterval");
        case "save":
            return text("panel.triggerSave");
        case "close":
            return text("panel.triggerClose");
        case "window-leave":
            return text("panel.triggerWindowLeave");
        case "manual":
            return text("panel.triggerManual");
    }
}

function actionBadge(kind: SyncAction["kind"]): {readonly label: string; readonly tone: "accent" | "success" | "warning" | "danger"} {
    switch (kind) {
        case "upload":
        case "conflict-upload-local":
            return {label: "↑", tone: "accent"};
        case "download":
        case "conflict-download-remote":
            return {label: "↓", tone: "success"};
        case "conflict-keep-both":
            return {label: "!", tone: "warning"};
        case "delete-local":
        case "delete-remote":
            return {label: "×", tone: "danger"};
    }
}
</script>

<template>
    <div class="s3-panel" data-s3-sync-panel>
        <p v-if="!store.ready.value && store.problem.value === null" class="s3-panel__muted">
            {{ text("panel.loading") }}
        </p>

        <template v-else-if="current !== null">
            <!-- 顶部状态卡片 -->
            <div class="s3-panel__card">
                <div class="s3-panel__header">
                    <span class="s3-panel__title">{{ current.projectName || "NeuroBook" }}</span>
                    <div class="s3-panel__badges">
                        <Badge tone="neutral" variant="outline" size="sm">{{ providerShortLabel }}</Badge>
                        <Badge :tone="statusTone" variant="soft" size="sm">{{ statusLabel }}</Badge>
                    </div>
                </div>
                <dl class="s3-panel__meta">
                    <div class="s3-panel__meta-row">
                        <dt>{{ text("panel.remotePathLabel") }}</dt>
                        <dd class="s3-panel__mono">{{ current.remotePrefix || "/" }}</dd>
                    </div>
                    <div class="s3-panel__meta-row">
                        <dt>{{ text("panel.lastSyncLabel") }}</dt>
                        <dd>{{ formatTime(current.lastSyncAt) }}</dd>
                    </div>
                </dl>
                <p v-if="current.lastSummary" class="s3-panel__summary">{{ current.lastSummary }}</p>
            </div>

            <!-- 未配置提示 -->
            <SyncNotice
                v-if="!current.configured"
                tone="info"
                icon-class="i-lucide-cloud"
                :title="text('panel.unconfiguredTitle', {provider: providerShortLabel})"
                :message="text('panel.unconfiguredDesc')"
            />

            <!-- 自动同步已关闭提示 -->
            <SyncNotice
                v-else-if="!current.enabled"
                tone="info"
                icon-class="i-lucide-pause-circle"
                :message="text('panel.disabledNotice')"
            />

            <!-- 防误删拦截提示 -->
            <div v-if="current.deleteProtectionPending !== null" class="s3-panel__alert-box">
                <SyncNotice
                    tone="warning"
                    icon-class="i-lucide-alert-triangle"
                    :title="text('panel.deleteBlockTitle')"
                    :message="text('panel.deleteBlockDesc', {
                        side: current.deleteProtectionPending.side === 'local' ? text('panel.sideLocal') : text('panel.sideRemote'),
                        deleteCount: current.deleteProtectionPending.deleteCount,
                        baselineCount: current.deleteProtectionPending.baselineCount,
                        deletePercent: current.deleteProtectionPending.deletePercent,
                        thresholdPercent: current.deleteProtectionPending.thresholdPercent,
                    })"
                />
                <Button
                    variant="danger"
                    size="sm"
                    icon-class="i-lucide-alert-triangle"
                    :disabled="current.syncing"
                    @click="store.syncNow('bidirectional', true)"
                >
                    {{ text("panel.forceContinue") }}
                </Button>
            </div>

            <!-- 冲突副本提示与单文件解决 -->
            <div v-if="current.activeConflicts.length > 0" class="s3-panel__section">
                <SyncNotice
                    tone="warning"
                    icon-class="i-lucide-alert-triangle"
                    :title="text('panel.conflictsTitle', {count: current.activeConflicts.length})"
                    :message="text('panel.conflictsHint')"
                />
                <ul class="s3-panel__list">
                    <li v-for="item in current.activeConflicts" :key="item.path" class="s3-panel__conflict-card">
                        <div class="s3-panel__conflict-path s3-panel__mono">{{ item.path }}</div>
                        <div class="s3-panel__conflict-copy s3-panel__mono">
                            {{ text("panel.conflictCopyLabel", {copyPath: item.copyPath}) }}
                        </div>
                        <div class="s3-panel__conflict-actions">
                            <Button
                                variant="secondary"
                                size="sm"
                                icon-class="i-lucide-upload"
                                :disabled="current.syncing"
                                @click="store.resolveConflict(item.path, 'use-local')"
                            >
                                {{ text("panel.resolveUseLocal") }}
                            </Button>
                            <Button
                                variant="subtle"
                                size="sm"
                                icon-class="i-lucide-download"
                                :disabled="current.syncing"
                                @click="store.resolveConflict(item.path, 'use-remote')"
                            >
                                {{ text("panel.resolveUseRemote") }}
                            </Button>
                        </div>
                    </li>
                </ul>
            </div>

            <!-- 操作按钮组 -->
            <div v-if="current.configured" class="s3-panel__actions">
                <Button
                    v-if="!current.syncing"
                    variant="primary"
                    size="sm"
                    block
                    icon-class="i-lucide-refresh-cw"
                    @click="store.syncNow('bidirectional', false)"
                >
                    {{ text("panel.syncNow") }}
                </Button>
                <Button
                    v-else
                    variant="secondary"
                    size="sm"
                    block
                    icon-class="i-lucide-x-circle"
                    @click="store.cancelSync()"
                >
                    {{ text("panel.cancel") }}
                </Button>

                <div class="s3-panel__sub-actions">
                    <Button
                        variant="secondary"
                        size="sm"
                        icon-class="i-lucide-search"
                        :loading="store.previewLoading.value"
                        :disabled="current.syncing"
                        @click="store.previewChanges('bidirectional')"
                    >
                        {{ text("panel.preview") }}
                    </Button>
                    <Button
                        variant="subtle"
                        size="sm"
                        icon-class="i-lucide-upload"
                        :disabled="current.syncing"
                        @click="store.syncNow('push', false)"
                    >
                        {{ text("panel.push") }}
                    </Button>
                    <Button
                        variant="subtle"
                        size="sm"
                        icon-class="i-lucide-download"
                        :disabled="current.syncing"
                        @click="store.syncNow('pull', false)"
                    >
                        {{ text("panel.pull") }}
                    </Button>
                </div>
            </div>

            <!-- 错误与提示消息 -->
            <SyncNotice
                v-if="store.problem.value !== null"
                tone="danger"
                icon-class="i-lucide-x-circle"
                :message="store.problem.value"
            />
            <SyncNotice
                v-else-if="store.notice.value === 'resetDone'"
                tone="success"
                icon-class="i-lucide-check-circle-2"
                :message="text('panel.resetDone')"
            />

            <!-- 变更预览区域 -->
            <div v-if="store.preview.value !== null" class="s3-panel__section">
                <Separator />
                <h4 class="s3-panel__heading">{{ text("panel.previewTitle") }}</h4>
                <p v-if="store.preview.value.actions.length === 0" class="s3-panel__muted">
                    {{ text("panel.previewEmpty") }}
                </p>
                <template v-else>
                    <p class="s3-panel__muted">
                        {{ text("panel.previewSummary", {
                            uploads: store.preview.value.uploads,
                            downloads: store.preview.value.downloads,
                            localDeletes: store.preview.value.localDeletes,
                            remoteDeletes: store.preview.value.remoteDeletes,
                            conflicts: store.preview.value.conflicts,
                        }) }}
                    </p>
                    <ul class="s3-panel__list">
                        <li
                            v-for="item in store.preview.value.actions.slice(0, 30)"
                            :key="`${item.kind}:${item.path}`"
                            class="s3-panel__diff-item"
                        >
                            <Badge :tone="actionBadge(item.kind).tone" variant="soft" size="sm">
                                {{ actionBadge(item.kind).label }}
                            </Badge>
                            <span class="s3-panel__mono s3-panel__ellipsis" :title="item.reason">{{ item.path }}</span>
                        </li>
                    </ul>
                </template>
            </div>

            <Separator />

            <!-- 最近同步日志 -->
            <div class="s3-panel__section">
                <h4 class="s3-panel__heading">{{ text("panel.logsTitle") }}</h4>
                <p v-if="current.logs.length === 0" class="s3-panel__muted">{{ text("panel.logsEmpty") }}</p>
                <ul v-else class="s3-panel__logs">
                    <li v-for="entry in current.logs.slice(0, 12)" :key="entry.id" class="s3-panel__log-item">
                        <div class="s3-panel__log-top">
                            <span class="s3-panel__log-time">{{ formatTime(entry.timestamp) }}</span>
                            <Badge
                                :tone="entry.status === 'success' ? 'success' : entry.status === 'error' ? 'danger' : 'warning'"
                                variant="soft"
                                size="sm"
                            >
                                {{ triggerLabel(entry.trigger) }}
                            </Badge>
                        </div>
                        <p class="s3-panel__log-msg">{{ entry.message }}</p>
                    </li>
                </ul>
            </div>

            <div class="s3-panel__footer">
                <Button
                    variant="ghost"
                    size="sm"
                    icon-class="i-lucide-rotate-ccw"
                    :disabled="current.syncing"
                    @click="store.resetBaseline()"
                >
                    {{ text("panel.resetBaseline") }}
                </Button>
            </div>
        </template>

        <template v-else-if="store.problem.value !== null">
            <SyncNotice tone="danger" icon-class="i-lucide-x-circle" :message="store.problem.value" />
            <Button variant="secondary" size="sm" icon-class="i-lucide-refresh-cw" @click="store.connect()">
                {{ text("panel.reconnect") }}
            </Button>
        </template>
    </div>
</template>

<style scoped>
.s3-panel {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
}

.s3-panel__card {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-4);
    border: var(--border-w) solid var(--border-color);
    border-radius: var(--radius-panel);
    background: var(--bg-subtle);
}

.s3-panel__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
}

.s3-panel__badges {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    flex-shrink: 0;
}

.s3-panel__title {
    font-size: var(--text-sm);
    font-weight: var(--weight-strong);
    color: var(--text-main);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.s3-panel__meta {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
}

.s3-panel__meta-row {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
}

.s3-panel__meta-row dt {
    font-size: var(--text-2xs);
    color: var(--text-muted);
}

.s3-panel__meta-row dd {
    margin: 0;
    font-size: var(--text-xs);
    color: var(--text-secondary);
    overflow-wrap: anywhere;
}

.s3-panel__summary {
    margin: 0;
    font-size: var(--text-xs);
    line-height: var(--leading-ui);
    color: var(--text-secondary);
    overflow-wrap: anywhere;
}

.s3-panel__actions {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
}

.s3-panel__sub-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
}

.s3-panel__alert-box,
.s3-panel__section {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
}

.s3-panel__heading {
    margin: 0;
    font-size: var(--text-xs);
    font-weight: var(--weight-strong);
    color: var(--text-secondary);
}

.s3-panel__muted {
    margin: 0;
    font-size: var(--text-xs);
    line-height: var(--leading-ui);
    color: var(--text-muted);
}

.s3-panel__list,
.s3-panel__logs {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
}

.s3-panel__list-item {
    font-size: var(--text-xs);
    color: var(--text-secondary);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-control);
    background: var(--bg-subtle);
    overflow-wrap: anywhere;
}

.s3-panel__conflict-card {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3);
    border: var(--border-w) solid var(--status-warning-border);
    border-radius: var(--radius-control);
    background: var(--bg-panel);
}

.s3-panel__conflict-path {
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    color: var(--text-main);
    overflow-wrap: anywhere;
}

.s3-panel__conflict-copy {
    font-size: var(--text-2xs);
    color: var(--text-muted);
    overflow-wrap: anywhere;
}

.s3-panel__conflict-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
}

.s3-panel__diff-item {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-xs);
    color: var(--text-secondary);
}

.s3-panel__ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.s3-panel__log-item {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-2) var(--space-3);
    border: var(--border-w) solid var(--border-color);
    border-radius: var(--radius-control);
    background: var(--bg-panel);
}

.s3-panel__log-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
}

.s3-panel__log-time {
    font-family: var(--font-mono);
    font-size: var(--text-2xs);
    color: var(--text-muted);
}

.s3-panel__log-msg {
    margin: 0;
    font-size: var(--text-xs);
    line-height: var(--leading-ui);
    color: var(--text-secondary);
    overflow-wrap: anywhere;
}

.s3-panel__mono {
    font-family: var(--font-mono);
}

.s3-panel__footer {
    display: flex;
    justify-content: flex-start;
}
</style>
