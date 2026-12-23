<script setup lang="ts">
import { computed, ref } from 'vue'

/** 滑条：自绘（原生 range 各平台外观不一）。拖动时滑块放大、填充实时跟随；键盘方向键微调。
 *  拖动中发 update:modelValue，松手发 change。 */
const props = withDefaults(
  defineProps<{
    modelValue: number
    min?: number
    max?: number
    step?: number
    disabled?: boolean
    label?: string
  }>(),
  { min: 0, max: 100, step: 1 },
)
const emit = defineEmits<{ (e: 'update:modelValue', v: number): void; (e: 'change', v: number): void }>()

const trackEl = ref<HTMLElement | null>(null)
const dragging = ref(false)

const ratio = computed(() => {
  const span = props.max - props.min
  return span > 0 ? Math.min(1, Math.max(0, (props.modelValue - props.min) / span)) : 0
})

function clamp(v: number) {
  const snapped = Math.round(v / props.step) * props.step
  return Math.min(props.max, Math.max(props.min, Number(snapped.toFixed(6))))
}
function valueAt(clientX: number) {
  const el = trackEl.value
  if (!el) return props.modelValue
  const r = el.getBoundingClientRect()
  const t = r.width > 0 ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) : 0
  return clamp(props.min + t * (props.max - props.min))
}
function onDown(e: PointerEvent) {
  if (props.disabled) return
  e.preventDefault()
  trackEl.value?.setPointerCapture(e.pointerId)
  dragging.value = true
  emit('update:modelValue', valueAt(e.clientX))
}
function onMove(e: PointerEvent) {
  if (dragging.value) emit('update:modelValue', valueAt(e.clientX))
}
function onUp(e: PointerEvent) {
  if (!dragging.value) return
  dragging.value = false
  emit('change', valueAt(e.clientX))
}
function onKey(e: KeyboardEvent) {
  if (props.disabled) return
  const d =
    e.key === 'ArrowRight' || e.key === 'ArrowUp' ? props.step : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -props.step : 0
  if (!d) return
  e.preventDefault()
  const v = clamp(props.modelValue + d)
  emit('update:modelValue', v)
  emit('change', v)
}
</script>

<template>
  <div
    class="ui-slider"
    :class="{ dragging }"
    role="slider"
    tabindex="0"
    :aria-label="label"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :aria-valuenow="modelValue"
    :aria-disabled="disabled || undefined"
    @keydown="onKey"
  >
    <div
      ref="trackEl"
      class="ui-slider-track"
      @pointerdown="onDown"
      @pointermove="onMove"
      @pointerup="onUp"
      @pointercancel="onUp"
    >
      <div class="ui-slider-fill" :style="{ width: `${ratio * 100}%` }" />
      <div class="ui-slider-thumb" :style="{ left: `${ratio * 100}%` }" />
    </div>
  </div>
</template>

<style scoped>
.ui-slider {
  flex: 1;
  min-width: 0;
  height: 24px;
  display: flex;
  align-items: center;
  outline: none;
  touch-action: none;
  cursor: pointer;
}
.ui-slider-track {
  position: relative;
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: rgba(var(--w-rgb), 0.14);
}
.ui-slider-fill {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: inherit;
  background: var(--accent);
}
.ui-slider-thumb {
  position: absolute;
  top: 50%;
  width: 18px;
  height: 18px;
  margin: -9px 0 0 -9px;
  border-radius: 50%;
  background: #fff;
  box-shadow:
    0 1px 4px rgba(0, 0, 0, 0.35),
    0 0 0 1px rgba(0, 0, 0, 0.06);
  transition: scale var(--dur-1) var(--ease-press);
}
.ui-slider.dragging .ui-slider-thumb {
  scale: 1.2;
}
.ui-slider:focus-visible .ui-slider-thumb {
  box-shadow:
    0 1px 4px rgba(0, 0, 0, 0.35),
    0 0 0 3px rgba(var(--accent-rgb), 0.35);
}
</style>
