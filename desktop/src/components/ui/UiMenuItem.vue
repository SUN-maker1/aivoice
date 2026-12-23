<script setup lang="ts">
/** 菜单项：图标 + 文字 + 右侧快捷键提示。
 *  图标走 #icon 槽（固定 16px 列，没图标的项文字照样对齐）；danger = 危险操作。 */
withDefaults(defineProps<{ danger?: boolean; disabled?: boolean; hint?: string }>(), {})
</script>

<template>
  <button type="button" class="ui-mi" :class="{ danger }" :disabled="disabled">
    <span v-if="$slots.icon" class="ui-mi-ico"><slot name="icon" /></span>
    <span class="ui-mi-lab"><slot /></span>
    <span v-if="hint" class="ui-mi-hint">{{ hint }}</span>
  </button>
</template>

<style scoped>
.ui-mi {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border-radius: 7px;
  color: var(--txt);
  font-size: 12.5px;
  text-align: left;
  transition:
    background-color var(--dur-1) var(--ease-out),
    color var(--dur-1) var(--ease-out);
}
.ui-mi:hover:not(:disabled) {
  background: rgba(var(--w-rgb), 0.08);
}
.ui-mi:active:not(:disabled) {
  background: rgba(var(--w-rgb), 0.13);
}
.ui-mi-ico {
  flex: none;
  width: 16px;
  display: inline-flex;
  justify-content: center;
  color: var(--txt-dim);
}
.ui-mi-lab {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ui-mi-hint {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.ui-mi.danger {
  color: var(--danger);
}
.ui-mi.danger:hover:not(:disabled) {
  background: rgba(var(--danger-rgb), 0.14);
}
.ui-mi:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
