<script setup lang="ts">
import { ref, watch } from 'vue'
import type { PopAlign, PopPlacement } from '../../lib/popover'
import { useFloat } from '../../lib/useFloat'
import { uiSound } from '../../lib/sound'

/** 统一弹层：Teleport 到 body + fixed 定位 + 弹簧进退场 + 点外面 / Esc 关闭 + 开合微音效。
 *  定位与监听全在 lib/useFloat.ts（规则在 lib/popover.ts），五处弹层（模型 / 上下文 / 权限 / 模式 / 文件变更）共用。
 *  外观走 CSS 变量：--ui-pop-pad / --ui-pop-radius / --ui-pop-bg。
 *  注意：弹层被 Teleport 出去，父组件的 scoped 样式选不中它的根节点，外观变量请用 style 传。 */
defineOptions({ inheritAttrs: false })

const props = withDefaults(
  defineProps<{
    open: boolean
    anchor?: HTMLElement | null
    /** 光标定位（右键菜单）：视口坐标，当成零尺寸的锚点 */
    point?: { x: number; y: number } | null
    placement?: PopPlacement
    align?: PopAlign
    /** 固定宽度（px）；'anchor' = 与锚点等宽；不填 = 内容自然宽 */
    width?: number | 'anchor'
    /** 固定高度（px）：内层列表滚动，结果多少变化不撑缩弹层、不让顶部输入框移位 */
    height?: number
    gap?: number
    maxHeight?: number
    /** 顶部额外让出的高度（标题栏） */
    topReserve?: number
    /** 点空白处 / 按 Esc 是否关闭 */
    dismissible?: boolean
    /** 透明点击层：挡住弹层外的点击。false = 不铺点击层，改成全局监听，
     *  点弹层 / 锚点之外就关，但这次点击照常落到下面的元素上（菜单栏换项要用） */
    backdrop?: boolean
    /** false = 弹层整体不滚，交给内部列表自己滚 */
    scroll?: boolean
    /** z-index（CSS 值），默认走 --z-toolpop */
    z?: string
    label?: string
  }>(),
  { placement: 'top', align: 'center', gap: 8, dismissible: true, backdrop: true, scroll: true },
)
const emit = defineEmits<{ (e: 'close'): void }>()

const popEl = ref<HTMLElement | null>(null)
const { style } = useFloat(popEl, {
  open: () => props.open,
  anchor: () => props.anchor,
  point: () => props.point,
  placement: () => props.placement,
  align: () => props.align,
  width: () => props.width,
  height: () => props.height,
  gap: () => props.gap,
  maxHeight: () => props.maxHeight,
  topReserve: () => props.topReserve,
  dismissible: () => props.dismissible,
  backdrop: () => props.backdrop,
  z: () => props.z,
  onClose: () => emit('close'),
})

watch(
  () => props.open,
  (v) => uiSound(v ? 'pop' : 'close'),
)
</script>

<template>
  <Teleport to="body">
    <Transition name="ui-fade">
      <div
        v-if="open && backdrop"
        class="ui-pop-backdrop"
        :style="z ? { zIndex: `calc(${z} - 1)` } : undefined"
        @click="dismissible && emit('close')"
      ></div>
    </Transition>
    <Transition name="ui-pop">
      <div
        v-if="open"
        ref="popEl"
        class="ui-pop"
        :class="{ 'no-scroll': !scroll }"
        :style="style"
        v-bind="$attrs"
        role="dialog"
        :aria-label="label"
      >
        <slot />
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.ui-pop-backdrop {
  position: fixed;
  inset: 0;
  z-index: calc(var(--z-toolpop) - 1);
}
.ui-pop {
  position: fixed;
  z-index: var(--z-toolpop);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: var(--ui-pop-pad, 0);
  border-radius: var(--ui-pop-radius, 14px);
  background: var(--ui-pop-bg, var(--surface));
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
  overflow: hidden auto;
  overscroll-behavior: contain;
}
.ui-pop.no-scroll {
  overflow: hidden;
}
/* 进退场类（ui-pop / ui-fade）定义在 styles/motion.css，全局共用 */
</style>
