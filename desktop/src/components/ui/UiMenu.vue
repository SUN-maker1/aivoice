<script setup lang="ts">
import UiPopover from './UiPopover.vue'
import type { PopAlign, PopPlacement } from '../../lib/popover'

/** 统一菜单：定位、点外面 / Esc 关闭、进退场、微音效全部复用 UiPopover，这里只管菜单长什么样。
 *  两种定位：
 *   - anchor：跟着按钮走（菜单栏、下拉按钮），配合 placement / align
 *   - point：跟着光标走（右键菜单），放不下自动翻面 / 夹进视口
 *  菜单项用 UiMenuItem，分隔线用 UiMenuSep。
 *  backdrop=false 时不拦外面的点击：菜单栏要在开着菜单时直接点另一个顶级项换菜单。 */
withDefaults(
  defineProps<{
    open: boolean
    anchor?: HTMLElement | null
    point?: { x: number; y: number } | null
    placement?: PopPlacement
    align?: PopAlign
    minWidth?: number
    backdrop?: boolean
    label?: string
  }>(),
  { placement: 'bottom', align: 'start', minWidth: 168, backdrop: true },
)
const emit = defineEmits<{ (e: 'close'): void }>()
</script>

<template>
  <UiPopover
    :open="open"
    :anchor="anchor"
    :point="point"
    :placement="placement"
    :align="align"
    :gap="point ? 2 : 6"
    :backdrop="backdrop"
    :label="label"
    z="var(--z-menu)"
    :style="{ '--ui-pop-pad': '5px', '--ui-pop-radius': '10px', minWidth: `${minWidth}px` }"
    @close="emit('close')"
  >
    <slot />
  </UiPopover>
</template>
