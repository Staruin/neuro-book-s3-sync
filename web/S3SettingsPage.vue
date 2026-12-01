<script setup lang="ts">
/**
 * S3 / Cloudflare R2 设置页（column 页面）：
 * - 每项配置均包在 `SettingsRow` 中，原生继承“用户 / 本作品”分层、恢复默认、来源提示与不可写状态；
 * - S3 连接凭据仅允许用户层，AK/SK 使用密码框脱敏并提供显示/隐藏切换；
 * - 内置“测试 S3 / R2 连接”按钮，无需离开设置窗口即可验证 Endpoint、Bucket 与权限。
 */

import {computed, ref, watch} from "vue";

import {Banner, Button, IconButton, Input, Select, Separator, Switch, Textarea} from "@notnotype/nb-plugin-sdk/components";
import type {SettingDefinition, SettingsFailure, SettingsService} from "@notnotype/nb-plugin-sdk/settings";
import {SettingsRow} from "@notnotype/nb-plugin-sdk/settings/browser";
import type {SettingsPageContext} from "@notnotype/nb-plugin-sdk/settings/browser";
import {usePluginText} from "@notnotype/nb-plugin-sdk/text/browser";

import {
    accessKeyIdSetting,
    autoSyncIntervalMinutesSetting,
    basePrefixSetting,
    bucketSetting,
    concurrencySetting,
    conflictStrategySetting,
    deleteProtectionPercentSetting,
    enabledSetting,
    endpointSetting,
    forcePathStyleSetting,
    ignorePatternsSetting,
    plugin,
    regionSetting,
    remoteProjectDirSetting,
    secretAccessKeySetting,
    syncOnCloseSetting,
    syncOnOpenSetting,
    syncOnSaveDelaySecondsSetting,
    syncProjectMetaSetting,
} from "../shared/contracts";

type TestOutcome =
    | {readonly ok: true; readonly value: {readonly latencyMs: number; readonly remoteProjects: ReadonlyArray<string>}}
    | {readonly ok: false; readonly code: string; readonly detail?: unknown};

export interface S3AdminRemoteClient {
    testConnection(input: {
        readonly endpoint?: string;
        readonly bucket?: string;
        readonly region?: string;
        readonly accessKeyId?: string;
        readonly secretAccessKey?: string;
        readonly forcePathStyle?: boolean;
        readonly basePrefix?: string;
    }): Promise<TestOutcome>;
}

const props = defineProps<{
    context: SettingsPageContext;
    settings: SettingsService;
    admin: S3AdminRemoteClient;
}>();

const text = usePluginText<typeof import("../locales/zh-CN.json")>(plugin.id);

const showSecret = ref(false);
const testing = ref(false);
const testResult = ref<
    | {readonly ok: true; readonly latencyMs: number; readonly remoteProjects: ReadonlyArray<string>}
    | {readonly ok: false; readonly reason: string}
    | null
>(null);
const saveProblem = ref<{readonly code: SettingsFailure; readonly detail: string} | null>(null);

const isProjectLayer = computed(() => props.context.layer.value === "project");

// 本地草稿，避免每敲一个字符就落盘，在失焦（blur/focusout）时写入配置服务
const draftEndpoint = ref(props.settings.get(endpointSetting));
const draftBucket = ref(props.settings.get(bucketSetting));
const draftRegion = ref(props.settings.get(regionSetting));
const draftAccessKeyId = ref(props.settings.get(accessKeyIdSetting));
const draftSecretAccessKey = ref(props.settings.get(secretAccessKeySetting));
const draftBasePrefix = ref(props.settings.get(basePrefixSetting));

const draftRemoteDir = ref("");
const draftInterval = ref("5");
const draftSaveDelay = ref("0");
const draftDeletePct = ref("50");
const draftConcurrency = ref("4");
const draftIgnore = ref("");

function layerValue<T>(def: SettingDefinition<T>): T {
    const inspected = props.settings.inspect(def);
    const layer = props.context.layer.value;
    if (layer === "project" && inspected.project.status === "ok" && inspected.project.value !== undefined) {
        return inspected.project.value as T;
    }
    if (inspected.user.status === "ok" && inspected.user.value !== undefined) {
        return inspected.user.value as T;
    }
    return props.settings.get(def) as T;
}

function syncDraftsFromSettings(): void {
    draftEndpoint.value = props.settings.get(endpointSetting);
    draftBucket.value = props.settings.get(bucketSetting);
    draftRegion.value = props.settings.get(regionSetting);
    draftAccessKeyId.value = props.settings.get(accessKeyIdSetting);
    draftSecretAccessKey.value = props.settings.get(secretAccessKeySetting);
    draftBasePrefix.value = props.settings.get(basePrefixSetting);

    draftRemoteDir.value = layerValue(remoteProjectDirSetting);
    draftInterval.value = String(layerValue(autoSyncIntervalMinutesSetting));
    draftSaveDelay.value = String(layerValue(syncOnSaveDelaySecondsSetting));
    draftDeletePct.value = String(layerValue(deleteProtectionPercentSetting));
    draftConcurrency.value = String(layerValue(concurrencySetting));
    draftIgnore.value = layerValue(ignorePatternsSetting);
}

syncDraftsFromSettings();

watch(
    () => [
        props.context.layer.value,
        props.settings.inspect(endpointSetting).user,
        props.settings.inspect(bucketSetting).user,
        props.settings.inspect(regionSetting).user,
        props.settings.inspect(accessKeyIdSetting).user,
        props.settings.inspect(secretAccessKeySetting).user,
        props.settings.inspect(basePrefixSetting).user,
        props.settings.inspect(remoteProjectDirSetting)[props.context.layer.value],
        props.settings.inspect(autoSyncIntervalMinutesSetting)[props.context.layer.value],
        props.settings.inspect(syncOnSaveDelaySecondsSetting)[props.context.layer.value],
        props.settings.inspect(deleteProtectionPercentSetting)[props.context.layer.value],
        props.settings.inspect(concurrencySetting)[props.context.layer.value],
        props.settings.inspect(ignorePatternsSetting)[props.context.layer.value],
    ],
    () => {
        syncDraftsFromSettings();
        saveProblem.value = null;
    },
);

function reportFailure(failure: {readonly code: SettingsFailure; readonly detail: string}): void {
    saveProblem.value = {code: failure.code, detail: failure.detail};
}

async function writeSetting<T>(def: SettingDefinition<T>, value: T, forceUserLayer = false): Promise<void> {
    saveProblem.value = null;
    const layer = forceUserLayer ? "user" : props.context.layer.value;
    const res = await props.settings.update(def, value, {layer});
    if (!res.ok) {
        reportFailure(res);
        syncDraftsFromSettings();
    }
}

async function commitIntSetting(
    def: SettingDefinition<number>,
    raw: string,
    min: number,
    max: number,
): Promise<void> {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isFinite(parsed)) {
        syncDraftsFromSettings();
        return;
    }
    const clamped = Math.max(min, Math.min(max, parsed));
    await writeSetting(def, clamped);
}

const conflictOptions = computed(() => [
    {value: "keep-both", label: text("page.strategyKeepBoth")},
    {value: "newer", label: text("page.strategyNewer")},
    {value: "local-wins", label: text("page.strategyLocalWins")},
    {value: "remote-wins", label: text("page.strategyRemoteWins")},
]);

async function handleTestConnection(): Promise<void> {
    testing.value = true;
    testResult.value = null;
    try {
        const res = await props.admin.testConnection({
            endpoint: draftEndpoint.value.trim(),
            bucket: draftBucket.value.trim(),
            region: draftRegion.value.trim() || "auto",
            accessKeyId: draftAccessKeyId.value.trim(),
            secretAccessKey: draftSecretAccessKey.value.trim(),
            forcePathStyle: props.settings.get(forcePathStyleSetting),
            basePrefix: draftBasePrefix.value.trim(),
        });
        if (res.ok) {
            testResult.value = {
                ok: true,
                latencyMs: res.value.latencyMs,
                remoteProjects: res.value.remoteProjects,
            };
        } else {
            const detail =
                typeof res.detail === "object" && res.detail !== null && "message" in res.detail
                    ? String((res.detail as {readonly message: unknown}).message)
                    : String(res.detail || res.code);
            testResult.value = {ok: false, reason: detail};
        }
    } finally {
        testing.value = false;
    }
}
</script>

<template>
    <div class="s3-settings" data-s3-settings-page>
        <Banner tone="info" icon-class="i-lucide-cloud" :message="text('page.r2Hint')" />

        <Banner
            v-if="saveProblem !== null"
            tone="danger"
            icon-class="i-lucide-x-circle"
            :message="text('page.saveFailed', {code: saveProblem.code, detail: saveProblem.detail})"
        />

        <!-- 1. 连接配置（仅用户层） -->
        <section class="s3-settings__group">
            <h3 class="s3-settings__heading">{{ text("page.sectionConnection") }}</h3>
            <p v-if="isProjectLayer" class="s3-settings__hint">{{ text("page.userLayerOnlyNotice") }}</p>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="endpointSetting"
                layer="user"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field" @focusout="writeSetting(endpointSetting, draftEndpoint.trim(), true)">
                    <Input
                        v-model="draftEndpoint"
                        size="sm"
                        :placeholder="text('page.placeholderEndpoint')"
                        :disabled="row.disabled || isProjectLayer"
                    />
                </div>
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="bucketSetting"
                layer="user"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field" @focusout="writeSetting(bucketSetting, draftBucket.trim(), true)">
                    <Input
                        v-model="draftBucket"
                        size="sm"
                        :placeholder="text('page.placeholderBucket')"
                        :disabled="row.disabled || isProjectLayer"
                    />
                </div>
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="regionSetting"
                layer="user"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field-sm" @focusout="writeSetting(regionSetting, draftRegion.trim() || 'auto', true)">
                    <Input
                        v-model="draftRegion"
                        size="sm"
                        placeholder="auto"
                        :disabled="row.disabled || isProjectLayer"
                    />
                </div>
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="accessKeyIdSetting"
                layer="user"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field" @focusout="writeSetting(accessKeyIdSetting, draftAccessKeyId.trim(), true)">
                    <Input
                        v-model="draftAccessKeyId"
                        size="sm"
                        :disabled="row.disabled || isProjectLayer"
                    />
                </div>
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="secretAccessKeySetting"
                layer="user"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__secret-row" @focusout="writeSetting(secretAccessKeySetting, draftSecretAccessKey.trim(), true)">
                    <Input
                        v-model="draftSecretAccessKey"
                        :type="showSecret ? 'text' : 'password'"
                        size="sm"
                        :disabled="row.disabled || isProjectLayer"
                    />
                    <IconButton
                        size="sm"
                        :icon-class="showSecret ? 'i-lucide-eye-off' : 'i-lucide-eye'"
                        :aria-label="text('page.toggleSecret')"
                        :title="text('page.toggleSecret')"
                        @click="showSecret = !showSecret"
                    />
                </div>
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="forcePathStyleSetting"
                layer="user"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <Switch
                    :model-value="Boolean(row.value)"
                    size="sm"
                    :disabled="row.disabled || isProjectLayer"
                    @update:model-value="(val: boolean) => writeSetting(forcePathStyleSetting, val, true)"
                />
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="basePrefixSetting"
                layer="user"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field-sm" @focusout="writeSetting(basePrefixSetting, draftBasePrefix.trim(), true)">
                    <Input
                        v-model="draftBasePrefix"
                        size="sm"
                        placeholder="neuro-book"
                        :disabled="row.disabled || isProjectLayer"
                    />
                </div>
            </SettingsRow>

            <div class="s3-settings__test-bar">
                <Button
                    variant="secondary"
                    size="sm"
                    icon-class="i-lucide-plug"
                    :loading="testing"
                    @click="handleTestConnection"
                >
                    {{ testing ? text("page.testing") : text("page.testConnection") }}
                </Button>
            </div>

            <Banner
                v-if="testResult !== null && testResult.ok"
                tone="success"
                icon-class="i-lucide-check-circle-2"
                :message="text('page.testSuccess', {latencyMs: testResult.latencyMs, projectCount: testResult.remoteProjects.length})"
            />
            <Banner
                v-else-if="testResult !== null && !testResult.ok"
                tone="danger"
                icon-class="i-lucide-x-circle"
                :message="text('page.testFailed', {reason: testResult.reason})"
            />
        </section>

        <Separator />

        <!-- 2. 触发时机 -->
        <section class="s3-settings__group">
            <h3 class="s3-settings__heading">{{ text("page.sectionTriggers") }}</h3>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="enabledSetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <Switch
                    :model-value="Boolean(row.value)"
                    size="sm"
                    :disabled="row.disabled"
                    @update:model-value="(val: boolean) => writeSetting(enabledSetting, val)"
                />
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="syncOnOpenSetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <Switch
                    :model-value="Boolean(row.value)"
                    size="sm"
                    :disabled="row.disabled"
                    @update:model-value="(val: boolean) => writeSetting(syncOnOpenSetting, val)"
                />
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="syncOnCloseSetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <Switch
                    :model-value="Boolean(row.value)"
                    size="sm"
                    :disabled="row.disabled"
                    @update:model-value="(val: boolean) => writeSetting(syncOnCloseSetting, val)"
                />
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="autoSyncIntervalMinutesSetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field-num" @focusout="commitIntSetting(autoSyncIntervalMinutesSetting, draftInterval, 0, 1440)">
                    <Input v-model="draftInterval" type="number" size="sm" :disabled="row.disabled" />
                </div>
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="syncOnSaveDelaySecondsSetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field-num" @focusout="commitIntSetting(syncOnSaveDelaySecondsSetting, draftSaveDelay, 0, 300)">
                    <Input v-model="draftSaveDelay" type="number" size="sm" :disabled="row.disabled" />
                </div>
            </SettingsRow>
        </section>

        <Separator />

        <!-- 3. 作品路径与范围 -->
        <section class="s3-settings__group">
            <h3 class="s3-settings__heading">{{ text("page.sectionScope") }}</h3>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="remoteProjectDirSetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field" @focusout="writeSetting(remoteProjectDirSetting, draftRemoteDir.trim())">
                    <Input
                        v-model="draftRemoteDir"
                        size="sm"
                        :placeholder="text('page.placeholderRemoteDir')"
                        :disabled="row.disabled"
                    />
                </div>
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="syncProjectMetaSetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <Switch
                    :model-value="Boolean(row.value)"
                    size="sm"
                    :disabled="row.disabled"
                    @update:model-value="(val: boolean) => writeSetting(syncProjectMetaSetting, val)"
                />
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="ignorePatternsSetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                wide
                @write-failed="reportFailure"
            >
                <div @focusout="writeSetting(ignorePatternsSetting, draftIgnore)">
                    <Textarea
                        v-model="draftIgnore"
                        :rows="4"
                        :placeholder="text('page.placeholderIgnore')"
                        :disabled="row.disabled"
                    />
                </div>
            </SettingsRow>
        </section>

        <Separator />

        <!-- 4. 冲突策略与安全保护 -->
        <section class="s3-settings__group">
            <h3 class="s3-settings__heading">{{ text("page.sectionSafety") }}</h3>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="conflictStrategySetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field">
                    <Select
                        :model-value="String(row.value)"
                        :options="conflictOptions"
                        size="sm"
                        :disabled="row.disabled"
                        @update:model-value="(val: string) => writeSetting(conflictStrategySetting, val as 'keep-both' | 'newer' | 'local-wins' | 'remote-wins')"
                    />
                </div>
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="deleteProtectionPercentSetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field-num" @focusout="commitIntSetting(deleteProtectionPercentSetting, draftDeletePct, 0, 100)">
                    <Input v-model="draftDeletePct" type="number" size="sm" :disabled="row.disabled" />
                </div>
            </SettingsRow>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="concurrencySetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field-num" @focusout="commitIntSetting(concurrencySetting, draftConcurrency, 1, 16)">
                    <Input v-model="draftConcurrency" type="number" size="sm" :disabled="row.disabled" />
                </div>
            </SettingsRow>
        </section>
    </div>
</template>

<style scoped>
.s3-settings {
    display: flex;
    flex-direction: column;
    gap: var(--space-5);
}

.s3-settings__group {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
}

.s3-settings__heading {
    margin: 0;
    font-size: var(--text-sm);
    font-weight: var(--weight-strong);
    color: var(--text-main);
}

.s3-settings__hint {
    margin: 0;
    font-size: var(--text-xs);
    line-height: var(--leading-ui);
    color: var(--text-muted);
}

.s3-settings__field {
    width: 100%;
    min-width: 240px;
}

.s3-settings__field-sm {
    width: 180px;
}

.s3-settings__field-num {
    width: 110px;
}

.s3-settings__secret-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    min-width: 240px;
}

.s3-settings__test-bar {
    display: flex;
    align-items: center;
    gap: var(--space-3);
}
</style>
