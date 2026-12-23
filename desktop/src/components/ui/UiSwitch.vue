<script setup lang="ts">
import { uiSound } from '../../lib/sound'

/** 开关：iOS 式手感——按下时滑块朝对侧拉长，松开走弹簧回位；开 / 关各一声轻反馈。
 *  尺寸走公开变量 --ui-switch-w / --ui-switch-h，或用 size。 */
const props = withDefaults(
  defineProps<{ modelValue: boolean; disabled?: boolean; size?: 'sm' | 'md' }>(),
  { size: 'md' },
)
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>()

function toggle() {
  if (props.disabled) return
  uiSound(props.modelValue ? 'off' : 'on')
  emit('update:modelValue', !props.modelValue)
}
</script>

<template>
  <button
    type="button"
    role="switch"
    class="ui-switch"
    :class="[`z-${size}`, { on: modelValue }]"
    :aria-checked="modelValue"
    :disabled="disabled"
    @click="toggle"
  >
    <span class="ui-switch-thumb" />
  </button>
</template>

<style scoped>
.ui-switch {
  --_w: 48px;
  --_h: 29px;
  --_thumb: 23px;
  --_pad: 3px;
  position: relative;
  flex: none;
  width: var(--ui-switch-w, var(--_w));
  height: var(--ui-switch-h, var(--_h));
  border-radius: 999px;
  background: rgba(var(--w-rgb), 0.16);
  transition: background-color var(--dur-2) var(--ease-out);
}
.ui-switch.z-sm {
  --_w: 36px;
  --_h: 22px;
  --_thumb: 16px;
}
.ui-switch.on {
  background: var(--accent);
}
.ui-switch-thumb {
  position: absolute;
  top: var(--_pad);
  left: var(--_pad);
  width: var(--_thumb);
  height: var(--_thumb);
  border-radius: 999px;
  background: #fff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
  transform-origin: left center;
  transition:
    translate var(--dur-2) var(--ease-spring),
    scale var(--dur-1) var(--ease-press);
}
.ui-switch.on .ui-switch-thumb {
  translate: calc(var(--_w) - var(--_thumb) - var(--_pad) * 2) 0;
  transform-origin: right center;
}
/* 按下：滑块朝对侧拉长，松手弹簧回位 */
.ui-switch:active:not(:disabled) .ui-switch-thumb {
  scale: 1.2 1;
}
.ui-switch:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
