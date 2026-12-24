<script setup lang="ts">
defineProps<{
    tone: "info" | "success" | "warning" | "danger";
    iconClass: string;
    title?: string;
    message: string;
}>();
</script>

<template>
    <div class="sync-notice" :data-tone="tone" :role="tone === 'danger' ? 'alert' : 'status'">
        <span :class="iconClass" aria-hidden="true"></span>
        <div>
            <strong v-if="title">{{ title }}</strong>
            <div>{{ message }}</div>
        </div>
    </div>
</template>

<style scoped>
.sync-notice {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: var(--space-2);
    padding: var(--space-3);
    border-radius: var(--radius-control);
    font-size: var(--text-xs);
    line-height: var(--leading-ui);
    overflow-wrap: anywhere;
    color: var(--status-info);
    background: var(--status-info-bg);
}

.sync-notice[data-tone="success"] {
    color: var(--status-success);
    background: var(--status-success-bg);
}

.sync-notice[data-tone="warning"] {
    color: var(--status-warning);
    background: var(--status-warning-bg);
}

.sync-notice[data-tone="danger"] {
    color: var(--status-danger);
    background: var(--status-danger-bg);
}
</style>
