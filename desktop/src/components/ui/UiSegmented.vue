<script setup lang="ts" generic="T extends string | number">
import { computed } from 'vue'
import { uiSound } from '../../lib/sound'

/** 分段控件：选中块不是换背景，而是一块「胶囊」滑到新位置（弹簧），像 iOS 的 segmented control。
 *  选项等宽；泛型 T 让 v-model 绑定到字面量联合类型（'bars' | 'cal'）也能通过类型检查。 */
const props = withDefaults(
  defineProps<{
    modelValue: T
    options: { value: T; label: string; disabled?: boolean }[]
    size?: 'sm' | 'md'
  }>(),
  { size: 'md' },
)
const emit = defineEmits<{ (e: 'update:modelValue', v: T): void }>()

const index = computed(() => Math.max(0, props.options.findIndex((o) => o.value === props.modelValue)))
const n = computed(() => Math.max(1, props.options.length))
const thumbStyle = computed(() => ({
  width: `calc((100% - var(--_pad) * 2 - var(--_gap) * ${n.value - 1}) / ${n.value})`,
  translate: `calc(${index.value} * (100% + var(--_gap))) 0`,
}))

function pick(o: { value: T; disabled?: boolean }) {
  if (o.disabled || o.value === props.modelValue) return
  uiSound('tap')
  emit('update:modelValue', o.value)
}
</script>

<template>
  <div class="ui-seg" :class="`z-${size}`" role="radiogroup">
    <span class="ui-seg-thumb" :style="thumbStyle" aria-hidden="true" />
    <button
      v-for="o in options"
      :key="o.value"
      type="button"
      role="radio"
      class="ui-seg-item"
      :class="{ on: o.value === modelValue }"
      :aria-checked="o.value === modelValue"
      :disabled="o.disabled"
      @click="pick(o)"
    >
      {{ o.label }}
    </button>
  </div>
</template>

<style scoped>
.ui-seg {
  --_pad: 4px;
  --_gap: 4px;
  --_h: 34px;
  --_fs: 13.5px;
  --_radius: 12px;
  position: relative;
  display: flex;
  gap: var(--_gap);
  padding: var(--_pad);
  border-radius: var(--_radius);
  background: var(--surface);
  border: 1px solid var(--line);
}
.ui-seg.z-sm {
  --_pad: 3px;
  --_gap: 2px;
  --_h: 28px;
  --_fs: 12.5px;
  --_radius: 10px;
}
.ui-seg-thumb {
  position: absolute;
  top: var(--_pad);
  left: var(--_pad);
  bottom: var(--_pad);
  border-radius: calc(var(--_radius) - var(--_pad));
  background: var(--accent);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.25);
  pointer-events: none;
  transition:
    translate var(--dur-3) var(--ease-spring),
    width var(--dur-2) var(--ease-out);
}
.ui-seg-item {
  position: relative;
  flex: 1;
  min-width: 0;
  height: var(--_h);
  border-radius: calc(var(--_radius) - var(--_pad));
  font-size: var(--_fs);
  color: var(--txt-dim);
  white-space: nowrap;
  transition:
    color var(--dur-2) var(--ease-out),
    transform var(--dur-2) var(--ease-spring);
}
.ui-seg-item.on {
  color: #fff;
  font-weight: 600;
}
.ui-seg-item:active:not(:disabled) {
  transform: scale(0.97);
  transition-duration: var(--dur-1);
  transition-timing-function: var(--ease-press);
}
.ui-seg-item:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
