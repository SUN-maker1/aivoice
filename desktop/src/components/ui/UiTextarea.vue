<script setup lang="ts">
import { ref } from 'vue'

/** 多行输入：和 UiInput 同一套规则（v-model + 修饰符 + 输入法不打断 + 聚焦柔光），
 *  默认高度 / 可拖拽调高 / 行高沿用原来全局 .field textarea 的规格。
 *  根节点就是 textarea 本身，父组件的 scoped 样式（.mcp-test textarea、.field textarea.short）照旧生效。
 *  外观走公开变量：--ui-textarea-px / -fs / -radius / -bg / -bd / -min-h。 */
const props = defineProps<{
  modelValue?: any
  modelModifiers?: { number?: boolean; trim?: boolean; lazy?: boolean }
}>()
const emit = defineEmits<{ (e: 'update:modelValue', v: any): void }>()

const el = ref<HTMLTextAreaElement | null>(null)
defineExpose({ el, focus: () => el.value?.focus() })

let composing = false

function emitValue(e: Event) {
  let v: any = (e.target as HTMLTextAreaElement).value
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
</script>

<template>
  <textarea
    ref="el"
    class="ui-textarea"
    :value="modelValue"
    @input="onInput"
    @change="onChange"
    @compositionstart="composing = true"
    @compositionend="onCompEnd"
  />
</template>

<style scoped>
.ui-textarea {
  --_px: 12px;
  --_fs: 15px;
  --_radius: 12px;
  --_bg: var(--surface);
  --_bd: var(--line);
  width: 100%;
  min-width: 0;
  min-height: var(--ui-textarea-min-h, 92px);
  padding: var(--ui-textarea-px, var(--_px));
  border: 1px solid var(--ui-textarea-bd, var(--_bd));
  border-radius: var(--ui-textarea-radius, var(--_radius));
  background: var(--ui-textarea-bg, var(--_bg));
  font-size: var(--ui-textarea-fs, var(--_fs));
  line-height: 1.5;
  resize: vertical;
  transition:
    border-color var(--dur-2) var(--ease-out),
    box-shadow var(--dur-2) var(--ease-out),
    background-color var(--dur-2) var(--ease-out);
}
.ui-textarea:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.14);
}
</style>
