<script setup lang="ts">
/**
 * 多后端云端同步设置页（column 页面）：
 * - 支持切换 S3 / Cloudflare R2、WebDAV、GitHub / Gitea、本地 / 挂载目录，并允许在“本作品”标签下按书覆盖；
 * - 每项配置均包在 `SettingsRow` 中，原生继承“用户 / 本作品”分层、恢复默认与来源提示；
 * - 所有密钥与密码字段均仅允许用户层保存，界面默认脱敏并提供显隐切换与“测试当前后端连接”按钮。
 */

import SyncNotice from "./SyncNotice.vue";
import {computed, ref, watch} from "vue";

import {Button, IconButton, Input, Select, Separator, Switch, Textarea} from "@notnotype/nb-plugin-sdk/components";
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
    gitApiBaseUrlSetting,
    gitBasePrefixSetting,
    gitBranchSetting,
    gitOwnerSetting,
    gitRepoSetting,
    gitTokenSetting,
    ignorePatternsSetting,
    localBasePrefixSetting,
    localSyncRootSetting,
    plugin,
    providerSetting,
    regionSetting,
    remoteProjectDirSetting,
    secretAccessKeySetting,
    syncOnCloseSetting,
    syncOnOpenSetting,
    syncOnSaveDelaySecondsSetting,
    syncProjectMetaSetting,
    webdavAuthTypeSetting,
    webdavBasePrefixSetting,
    webdavPasswordSetting,
    webdavUrlSetting,
    webdavUsernameSetting,
} from "../shared/contracts";
import type {SyncProviderKind, WebDavAuthType} from "../shared/sync-types";

type TestOutcome =
    | {readonly ok: true; readonly value: {readonly latencyMs: number; readonly remoteProjects: ReadonlyArray<string>}}
    | {readonly ok: false; readonly code: string; readonly detail?: unknown};

export interface S3AdminRemoteClient {
    testConnection(input: {
        readonly provider?: SyncProviderKind;
        readonly endpoint?: string;
        readonly bucket?: string;
        readonly region?: string;
        readonly accessKeyId?: string;
        readonly secretAccessKey?: string;
        readonly forcePathStyle?: boolean;
        readonly basePrefix?: string;
        readonly webdavUrl?: string;
        readonly webdavUsername?: string;
        readonly webdavPassword?: string;
        readonly webdavAuthType?: WebDavAuthType;
        readonly webdavBasePrefix?: string;
        readonly gitApiBaseUrl?: string;
        readonly gitOwner?: string;
        readonly gitRepo?: string;
        readonly gitBranch?: string;
        readonly gitToken?: string;
        readonly gitBasePrefix?: string;
        readonly localSyncRoot?: string;
        readonly localBasePrefix?: string;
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

const activeProvider = computed<SyncProviderKind>(() => layerValue(providerSetting));

// S3 草稿
const draftEndpoint = ref("");
const draftBucket = ref("");
const draftRegion = ref("auto");
const draftAccessKeyId = ref("");
const draftSecretAccessKey = ref("");
const draftBasePrefix = ref("neuro-book");

// WebDAV 草稿
const draftWebdavUrl = ref("");
const draftWebdavUsername = ref("");
const draftWebdavPassword = ref("");
const draftWebdavBasePrefix = ref("neuro-book");

// GitHub / Gitea 草稿
const draftGitApiBaseUrl = ref("https://api.github.com");
const draftGitOwner = ref("");
const draftGitRepo = ref("");
const draftGitBranch = ref("main");
const draftGitToken = ref("");
const draftGitBasePrefix = ref("neuro-book");

// Local / Mounted dir 草稿
const draftLocalSyncRoot = ref("");
const draftLocalBasePrefix = ref("neuro-book");

// 通用作品级草稿
const draftRemoteDir = ref("");
const draftInterval = ref("5");
const draftSaveDelay = ref("0");
const draftDeletePct = ref("50");
const draftConcurrency = ref("4");
const draftIgnore = ref("");

function syncDraftsFromSettings(): void {
    draftEndpoint.value = props.settings.get(endpointSetting);
    draftBucket.value = props.settings.get(bucketSetting);
    draftRegion.value = props.settings.get(regionSetting);
    draftAccessKeyId.value = props.settings.get(accessKeyIdSetting);
    draftSecretAccessKey.value = props.settings.get(secretAccessKeySetting);
    draftBasePrefix.value = props.settings.get(basePrefixSetting);

    draftWebdavUrl.value = props.settings.get(webdavUrlSetting);
    draftWebdavUsername.value = props.settings.get(webdavUsernameSetting);
    draftWebdavPassword.value = props.settings.get(webdavPasswordSetting);
    draftWebdavBasePrefix.value = props.settings.get(webdavBasePrefixSetting);

    draftGitApiBaseUrl.value = props.settings.get(gitApiBaseUrlSetting);
    draftGitOwner.value = props.settings.get(gitOwnerSetting);
    draftGitRepo.value = props.settings.get(gitRepoSetting);
    draftGitBranch.value = props.settings.get(gitBranchSetting);
    draftGitToken.value = props.settings.get(gitTokenSetting);
    draftGitBasePrefix.value = props.settings.get(gitBasePrefixSetting);

    draftLocalSyncRoot.value = props.settings.get(localSyncRootSetting);
    draftLocalBasePrefix.value = props.settings.get(localBasePrefixSetting);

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
        activeProvider.value,
        props.settings.inspect(endpointSetting).user,
        props.settings.inspect(bucketSetting).user,
        props.settings.inspect(regionSetting).user,
        props.settings.inspect(accessKeyIdSetting).user,
        props.settings.inspect(secretAccessKeySetting).user,
        props.settings.inspect(basePrefixSetting).user,
        props.settings.inspect(webdavUrlSetting).user,
        props.settings.inspect(webdavUsernameSetting).user,
        props.settings.inspect(webdavPasswordSetting).user,
        props.settings.inspect(webdavBasePrefixSetting).user,
        props.settings.inspect(gitApiBaseUrlSetting).user,
        props.settings.inspect(gitOwnerSetting).user,
        props.settings.inspect(gitRepoSetting).user,
        props.settings.inspect(gitBranchSetting).user,
        props.settings.inspect(gitTokenSetting).user,
        props.settings.inspect(gitBasePrefixSetting).user,
        props.settings.inspect(localSyncRootSetting).user,
        props.settings.inspect(localBasePrefixSetting).user,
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

watch(activeProvider, () => {
    testResult.value = null;
});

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

const providerOptions = computed(() => [
    {value: "s3", label: text("providers.s3")},
    {value: "webdav", label: text("providers.webdav")},
    {value: "github", label: text("providers.github")},
    {value: "local", label: text("providers.local")},
]);

const webdavAuthOptions = computed(() => [
    {value: "auto", label: text("page.authAuto")},
    {value: "basic", label: text("page.authBasic")},
]);

const conflictOptions = computed(() => [
    {value: "keep-both", label: text("page.strategyKeepBoth")},
    {value: "newer", label: text("page.strategyNewer")},
    {value: "local-wins", label: text("page.strategyLocalWins")},
    {value: "remote-wins", label: text("page.strategyRemoteWins")},
]);

const providerHint = computed(() => {
    switch (activeProvider.value) {
        case "webdav":
            return text("page.hintWebdav");
        case "github":
            return text("page.hintGithub");
        case "local":
            return text("page.hintLocal");
        default:
            return text("page.hintS3");
    }
});

const connectionHeading = computed(() => {
    switch (activeProvider.value) {
        case "webdav":
            return text("page.sectionConnectionWebdav");
        case "github":
            return text("page.sectionConnectionGithub");
        case "local":
            return text("page.sectionConnectionLocal");
        default:
            return text("page.sectionConnectionS3");
    }
});

async function handleTestConnection(): Promise<void> {
    testing.value = true;
    testResult.value = null;
    try {
        const res = await props.admin.testConnection({
            provider: activeProvider.value,
            endpoint: draftEndpoint.value.trim(),
            bucket: draftBucket.value.trim(),
            region: draftRegion.value.trim() || "auto",
            accessKeyId: draftAccessKeyId.value.trim(),
            secretAccessKey: draftSecretAccessKey.value.trim(),
            forcePathStyle: props.settings.get(forcePathStyleSetting),
            basePrefix: draftBasePrefix.value.trim(),
            webdavUrl: draftWebdavUrl.value.trim(),
            webdavUsername: draftWebdavUsername.value.trim(),
            webdavPassword: draftWebdavPassword.value,
            webdavAuthType: props.settings.get(webdavAuthTypeSetting),
            webdavBasePrefix: draftWebdavBasePrefix.value.trim(),
            gitApiBaseUrl: draftGitApiBaseUrl.value.trim() || "https://api.github.com",
            gitOwner: draftGitOwner.value.trim(),
            gitRepo: draftGitRepo.value.trim(),
            gitBranch: draftGitBranch.value.trim() || "main",
            gitToken: draftGitToken.value.trim(),
            gitBasePrefix: draftGitBasePrefix.value.trim(),
            localSyncRoot: draftLocalSyncRoot.value.trim(),
            localBasePrefix: draftLocalBasePrefix.value.trim(),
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
        <SyncNotice
            v-if="saveProblem !== null"
            tone="danger"
            icon-class="i-lucide-x-circle"
            :message="text('page.saveFailed', {code: saveProblem.code, detail: saveProblem.detail})"
        />

        <!-- 0. 同步后端选择（支持用户全局默认 + 单作品覆盖） -->
        <section class="s3-settings__group">
            <h3 class="s3-settings__heading">{{ text("page.sectionProvider") }}</h3>

            <SettingsRow
                v-slot="row"
                :settings="settings"
                :setting="providerSetting"
                :layer="context.layer.value"
                :project-title="context.projectTitle.value"
                @write-failed="reportFailure"
            >
                <div class="s3-settings__field">
                    <Select
                        :model-value="String(row.value)"
                        :options="providerOptions"
                        size="sm"
                        :disabled="row.disabled"
                        @update:model-value="(val: string) => writeSetting(providerSetting, val as SyncProviderKind)"
                    />
                </div>
            </SettingsRow>

            <SyncNotice tone="info" icon-class="i-lucide-cloud" :message="providerHint" />
        </section>

        <Separator />

        <!-- 1. 当前后端的连接配置（仅用户层保存） -->
        <section class="s3-settings__group">
            <h3 class="s3-settings__heading">{{ connectionHeading }}</h3>
            <p v-if="isProjectLayer" class="s3-settings__hint">{{ text("page.userLayerOnlyNotice") }}</p>

            <!-- S3 / Cloudflare R2 -->
            <template v-if="activeProvider === 's3'">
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
                        <Input v-model="draftRegion" size="sm" placeholder="auto" :disabled="row.disabled || isProjectLayer" />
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
                        <Input v-model="draftAccessKeyId" size="sm" :disabled="row.disabled || isProjectLayer" />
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
                        <Input v-model="draftBasePrefix" size="sm" placeholder="neuro-book" :disabled="row.disabled || isProjectLayer" />
                    </div>
                </SettingsRow>
            </template>

            <!-- WebDAV -->
            <template v-else-if="activeProvider === 'webdav'">
                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="webdavUrlSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field" @focusout="writeSetting(webdavUrlSetting, draftWebdavUrl.trim(), true)">
                        <Input
                            v-model="draftWebdavUrl"
                            size="sm"
                            :placeholder="text('page.placeholderWebdavUrl')"
                            :disabled="row.disabled || isProjectLayer"
                        />
                    </div>
                </SettingsRow>

                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="webdavUsernameSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field" @focusout="writeSetting(webdavUsernameSetting, draftWebdavUsername.trim(), true)">
                        <Input v-model="draftWebdavUsername" size="sm" :disabled="row.disabled || isProjectLayer" />
                    </div>
                </SettingsRow>

                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="webdavPasswordSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__secret-row" @focusout="writeSetting(webdavPasswordSetting, draftWebdavPassword, true)">
                        <Input
                            v-model="draftWebdavPassword"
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
                    :setting="webdavAuthTypeSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field">
                        <Select
                            :model-value="String(row.value)"
                            :options="webdavAuthOptions"
                            size="sm"
                            :disabled="row.disabled || isProjectLayer"
                            @update:model-value="(val: string) => writeSetting(webdavAuthTypeSetting, val as WebDavAuthType, true)"
                        />
                    </div>
                </SettingsRow>

                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="webdavBasePrefixSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field-sm" @focusout="writeSetting(webdavBasePrefixSetting, draftWebdavBasePrefix.trim(), true)">
                        <Input v-model="draftWebdavBasePrefix" size="sm" placeholder="neuro-book" :disabled="row.disabled || isProjectLayer" />
                    </div>
                </SettingsRow>
            </template>

            <!-- GitHub / Gitea -->
            <template v-else-if="activeProvider === 'github'">
                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="gitApiBaseUrlSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field" @focusout="writeSetting(gitApiBaseUrlSetting, draftGitApiBaseUrl.trim() || 'https://api.github.com', true)">
                        <Input
                            v-model="draftGitApiBaseUrl"
                            size="sm"
                            :placeholder="text('page.placeholderGitApi')"
                            :disabled="row.disabled || isProjectLayer"
                        />
                    </div>
                </SettingsRow>

                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="gitOwnerSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field-sm" @focusout="writeSetting(gitOwnerSetting, draftGitOwner.trim(), true)">
                        <Input v-model="draftGitOwner" size="sm" :disabled="row.disabled || isProjectLayer" />
                    </div>
                </SettingsRow>

                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="gitRepoSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field-sm" @focusout="writeSetting(gitRepoSetting, draftGitRepo.trim(), true)">
                        <Input v-model="draftGitRepo" size="sm" :disabled="row.disabled || isProjectLayer" />
                    </div>
                </SettingsRow>

                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="gitBranchSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field-sm" @focusout="writeSetting(gitBranchSetting, draftGitBranch.trim() || 'main', true)">
                        <Input v-model="draftGitBranch" size="sm" placeholder="main" :disabled="row.disabled || isProjectLayer" />
                    </div>
                </SettingsRow>

                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="gitTokenSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__secret-row" @focusout="writeSetting(gitTokenSetting, draftGitToken.trim(), true)">
                        <Input
                            v-model="draftGitToken"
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
                    :setting="gitBasePrefixSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field-sm" @focusout="writeSetting(gitBasePrefixSetting, draftGitBasePrefix.trim(), true)">
                        <Input v-model="draftGitBasePrefix" size="sm" placeholder="neuro-book" :disabled="row.disabled || isProjectLayer" />
                    </div>
                </SettingsRow>
            </template>

            <!-- Local / Mounted Folder -->
            <template v-else>
                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="localSyncRootSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field" @focusout="writeSetting(localSyncRootSetting, draftLocalSyncRoot.trim(), true)">
                        <Input
                            v-model="draftLocalSyncRoot"
                            size="sm"
                            :placeholder="text('page.placeholderLocalRoot')"
                            :disabled="row.disabled || isProjectLayer"
                        />
                    </div>
                </SettingsRow>

                <SettingsRow
                    v-slot="row"
                    :settings="settings"
                    :setting="localBasePrefixSetting"
                    layer="user"
                    :project-title="context.projectTitle.value"
                    @write-failed="reportFailure"
                >
                    <div class="s3-settings__field-sm" @focusout="writeSetting(localBasePrefixSetting, draftLocalBasePrefix.trim(), true)">
                        <Input v-model="draftLocalBasePrefix" size="sm" placeholder="neuro-book" :disabled="row.disabled || isProjectLayer" />
                    </div>
                </SettingsRow>
            </template>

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

            <SyncNotice
                v-if="testResult !== null && testResult.ok"
                tone="success"
                icon-class="i-lucide-check-circle-2"
                :message="text('page.testSuccess', {latencyMs: testResult.latencyMs, projectCount: testResult.remoteProjects.length})"
            />
            <SyncNotice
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
