<script setup lang="ts">
import { computed, ref } from 'vue'

/** 下拉选择：原生 <select> 的薄壳（弹出的选项列表仍是系统原生，保证可访问性和键盘操作）。
 *  - 选项放默认槽：<UiSelect v-model="x"><option value="a">A</option></UiSelect>
 *  - 收起态换成自绘箭头，和输入框同一套圆角 / 聚焦柔光，不再是系统默认的立体下拉
 *  根节点就是 select 本身，父组件的 scoped 样式照旧生效。
 *  外观走公开变量：--ui-select-px / -fs / -radius / -bg / -bd。 */
const props = defineProps<{ modelValue?: any }>()
const emit = defineEmits<{ (e: 'update:modelValue', v: any): void }>()

const el = ref<HTMLSelectElement | null>(null)
defineExpose({ el, focus: () => el.value?.focus() })

// 交给 Vue 原生的 vModelSelect 处理：选项是异步渲染出来的也能选中
const model = computed({
  get: () => props.modelValue,
  set: (v) => emit('update:modelValue', v),
})
</script>

<template>
  <select ref="el" v-model="model" class="ui-select"><slot /></select>
</template>

<style scoped>
.ui-select {
  --_px: 12px;
  --_fs: 15px;
  --_radius: 12px;
  --_bg: var(--surface);
  --_bd: var(--line);
  width: 100%;
  min-width: 0;
  padding: var(--ui-select-px, var(--_px));
  padding-right: calc(var(--ui-select-px, var(--_px)) + 22px);
  border: 1px solid var(--ui-select-bd, var(--_bd));
  border-radius: var(--ui-select-radius, var(--_radius));
  background-color: var(--ui-select-bg, var(--_bg));
  /* 自绘箭头：系统默认的立体箭头和这套圆角输入框不搭 */
  background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23909090' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'><path d='M6 9l6 6 6-6'/></svg>");
  background-repeat: no-repeat;
  background-position: right var(--ui-select-px, var(--_px)) center;
  color: var(--txt);
  font-size: var(--ui-select-fs, var(--_fs));
  outline: none;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
  transition:
    border-color var(--dur-2) var(--ease-out),
    box-shadow var(--dur-2) var(--ease-out),
    background-color var(--dur-2) var(--ease-out);
}
.ui-select:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.14);
}
</style>
