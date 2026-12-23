<script setup lang="ts">
import { uiSound } from '../../lib/sound'

/** 可点选胶囊：能力标签、风格选择这类「选中 / 未选中」的小圆角按钮。
 *  active = 选中态（实心）；soft = 选中态用淡色底（能力标签那种轻量开关）；
 *  block = 在一行里等分铺满；pill = 全圆角。 */
withDefaults(
  defineProps<{
    active?: boolean
    soft?: boolean
    disabled?: boolean
    block?: boolean
    pill?: boolean
    size?: 'sm' | 'md'
    tooltip?: string
  }>(),
  { size: 'md' },
)
const emit = defineEmits<{ (e: 'click', ev: MouseEvent): void }>()

function onClick(ev: MouseEvent) {
  uiSound('tap')
  emit('click', ev)
}
</script>

<template>
  <button
    type="button"
    class="ui-chip"
    :class="[`z-${size}`, { on: active, soft, block, pill }]"
    :disabled="disabled"
    :title="tooltip"
    :aria-pressed="active"
    @click="onClick"
  >
    <slot />
  </button>
</template>

<style scoped>
.ui-chip {
  --_h: 28px;
  --_px: 11px;
  --_fs: 12.5px;
  --_radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: var(--_h);
  padding: 0 var(--_px);
  border-radius: var(--_radius);
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--txt-dim);
  font-size: var(--_fs);
  white-space: nowrap;
  transition:
    background-color var(--dur-2) var(--ease-out),
    border-color var(--dur-2) var(--ease-out),
    color var(--dur-1) var(--ease-out),
    transform var(--dur-2) var(--ease-spring);
}
.ui-chip.z-sm {
  --_h: 24px;
  --_px: 9px;
  --_fs: 12px;
  --_radius: 8px;
}
.ui-chip.pill {
  --_radius: 999px;
}
.ui-chip.block {
  flex: 1;
  min-width: 0;
}
.ui-chip:hover:not(:disabled) {
  color: var(--txt);
  border-color: var(--line-strong);
}
.ui-chip.on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}
.ui-chip.soft.on {
  background: rgba(var(--accent-rgb), 0.14);
  border-color: rgba(var(--accent-rgb), 0.45);
  color: var(--accent-text);
}
.ui-chip:active:not(:disabled) {
  transform: scale(0.96);
  transition-duration: var(--dur-1);
  transition-timing-function: var(--ease-press);
}
.ui-chip:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
