<script setup lang="ts">
import { ref } from 'vue'

/** 文本输入：原生 <input> 的薄壳。
 *  - v-model 照常用，.number / .trim / .lazy 修饰符在这里自己处理（组件上的 v-model 修饰符不会自动生效）
 *  - 输入法组字期间不往外抛值，组字结束再同步，拼音不会被当成内容写回去
 *  - 聚焦时边框变强调色 + 一圈柔光（原来是只变边框色）
 *
 *  根节点就是 input 本身：父组件的 scoped 样式（.price-inputs input 这类）、flex 布局、
 *  placeholder / list / inputmode / maxlength 等属性全部照旧生效。
 *  外观走公开变量：--ui-input-px / -fs / -radius / -bg / -bd。 */
const props = withDefaults(
  defineProps<{
    modelValue?: any
    modelModifiers?: { number?: boolean; trim?: boolean; lazy?: boolean }
    type?: string
  }>(),
  { type: 'text' },
)
const emit = defineEmits<{ (e: 'update:modelValue', v: any): void }>()

const el = ref<HTMLInputElement | null>(null)
/** 父组件要真实 DOM / 要聚焦时用 */
defineExpose({ el, focus: () => el.value?.focus(), select: () => el.value?.select() })

let composing = false

function emitValue(e: Event) {
  let v: any = (e.target as HTMLInputElement).value
  if (props.modelModifiers?.trim) v = v.trim()
  if (props.modelModifiers?.number) {
    const n = parseFloat(v)
    v = Number.isNaN(n) ? v : n
  }
  emit('update:modelValue', v)
}
function onInput(e: Event) {
  if (composing || props.modelModifiers?.lazy) return
  emitValue(e)
}
function onChange(e: Event) {
  if (props.modelModifiers?.lazy) emitValue(e)
}
function onCompEnd(e: CompositionEvent) {
  composing = false
  if (!props.modelModifiers?.lazy) emitValue(e)
}
function onBlur(e: FocusEvent) {
  // 组字途中切走/失焦时 compositionend 不一定回到本元素，必须复位否则后续 input 全被吞
  if (composing) {
    composing = false
    emitValue(e)
  }
}
</script>

<template>
  <input
    ref="el"
    class="ui-input"
    :type="type"
    :value="modelValue"
    @input="onInput"
    @change="onChange"
    @blur="onBlur"
    @compositionstart="composing = true"
    @compositionend="onCompEnd"
  />
</template>

<style scoped>
.ui-input {
  --_px: 12px;
  --_fs: 15px;
  --_radius: 12px;
  --_bg: var(--surface);
  --_bd: var(--line);
  width: 100%;
  min-width: 0;
  padding: var(--ui-input-px, var(--_px));
  border: 1px solid var(--ui-input-bd, var(--_bd));
  border-radius: var(--ui-input-radius, var(--_radius));
  background: var(--ui-input-bg, var(--_bg));
  font-size: var(--ui-input-fs, var(--_fs));
  transition:
    border-color var(--dur-2) var(--ease-out),
    box-shadow var(--dur-2) var(--ease-out),
    background-color var(--dur-2) var(--ease-out);
}
.ui-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.14);
}
</style>
