<script setup lang="ts">
import { t } from '../../lib/i18n'
import { ref } from 'vue'
import { useSheetDrag } from '../../lib/sheetDrag'
import UiIconButton from './UiIconButton.vue'

/** 居中弹层骨架：常驻挂载 + open 类切换 + inert + 标题栏下拉关闭 + 关闭按钮。
 *  DOM 结构和类名沿用全局 .sheet / .sheet-head / .sheet-body，各 Sheet 自己的样式不用动。
 *  - title：标题栏中间的字；不传也不给 head 槽就不画标题栏（设置、插件中心那种自带整页布局的配 bare）
 *  - #head-left / #head-right：标题栏两侧；默认左 = 关闭按钮，右 = 40px 占位（保证标题居中）
 *  - headRight=false：右侧不占位，标题靠左（工作区新建表单那种）
 *  - bare：内容自己管布局，不包 .sheet-body
 *  - bodyClass：内容区额外类名（如 model-sheet-body）
 *  关闭统一 emit('close')：默认关闭按钮、标题栏下拉都走它。 */
withDefaults(
  defineProps<{
    open: boolean
    title?: string
    /** 无标题栏（bare）时给读屏的对话框名称；有 title 可不用传 */
    ariaLabel?: string
    headRight?: boolean
    draggable?: boolean
    bare?: boolean
    bodyClass?: string
  }>(),
  { headRight: true, draggable: true, bare: false },
)
const emit = defineEmits<{ (e: 'close'): void }>()

const rootEl = ref<HTMLElement | null>(null)
const { down: onHeadDown } = useSheetDrag(() => rootEl.value, () => emit('close'))
</script>

<template>
  <div
    ref="rootEl"
    class="sheet ui-sheet"
    :class="{ open }"
    :inert="!open"
    role="dialog"
    aria-modal="true"
    :aria-label="ariaLabel || title || undefined"
  >
    <div
      v-if="title || $slots['head-left'] || $slots['head-right']"
      class="sheet-head"
      @pointerdown="draggable && onHeadDown"
    >
      <slot name="head-left">
        <UiIconButton :label="t('关闭')" @click="emit('close')">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </UiIconButton>
      </slot>
      <h2 :class="{ 'is-left': !headRight }">{{ title }}</h2>
      <slot v-if="headRight" name="head-right"><span class="sheet-head-pad" /></slot>
    </div>
    <div v-if="!bare" class="sheet-body" :class="bodyClass"><slot /></div>
    <slot v-else />
  </div>
</template>

<style scoped>
.sheet-head h2.is-left {
  margin-right: auto;
  text-align: left;
}
.sheet-head-pad {
  width: 40px;
  flex: none;
}
</style>
