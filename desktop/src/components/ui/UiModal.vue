<script setup lang="ts">
import { t } from '../../lib/i18n'
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { uiSound } from '../../lib/sound'

/** 居中对话框：遮罩 + 弹簧进退场 + 点遮罩 / Esc 关闭 + 焦点收拢（打开时把焦点关进卡片，关闭时还给原来的元素）。
 *  结构固定为「标题（可选）+ 内容 + 底部按钮（可选）」，按钮走 #footer 槽，样式统一右对齐。
 *  外观变量：--ui-modal-pad / --ui-modal-radius / --ui-modal-bg。 */
const props = withDefaults(
  defineProps<{
    open: boolean
    title?: string
    /** 卡片宽度（px），窄窗口自动收窄 */
    width?: number
    /** 遮罩浓度 0~1 */
    dim?: number
    /** 右上角关闭按钮 */
    closable?: boolean
    /** 点遮罩 / 按 Esc 是否关闭 */
    dismissible?: boolean
    /** z-index（CSS 值），默认 --z-modal */
    z?: string
    label?: string
  }>(),
  { width: 400, dim: 0.45, dismissible: true },
)
const emit = defineEmits<{ (e: 'close'): void }>()

const cardEl = ref<HTMLElement | null>(null)
let prevFocus: HTMLElement | null = null

function focusables(): HTMLElement[] {
  const el = cardEl.value
  if (!el) return []
  return Array.from(
    el.querySelectorAll<HTMLElement>(
      'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
    ),
  )
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (!props.dismissible) return
    e.preventDefault()
    emit('close')
    return
  }
  if (e.key !== 'Tab') return
  const el = cardEl.value
  if (!el) return
  const list = focusables()
  if (!list.length) {
    e.preventDefault()
    el.focus()
    return
  }
  // Tab 在卡片里循环：焦点已经在外面 / 走到头，就绕回另一端
  const cur = document.activeElement as HTMLElement | null
  const outside = !cur || !el.contains(cur)
  const first = list[0]
  const last = list[list.length - 1]
  if (e.shiftKey && (cur === first || outside)) {
    e.preventDefault()
    last.focus()
  } else if (!e.shiftKey && (cur === last || outside)) {
    e.preventDefault()
    first.focus()
  }
}
function sync(v: boolean) {
  uiSound(v ? 'pop' : 'close')
  if (v) {
    prevFocus = document.activeElement as HTMLElement | null
    window.addEventListener('keydown', onKey, true)
    void nextTick(() => cardEl.value?.focus())
  } else {
    window.removeEventListener('keydown', onKey, true)
    prevFocus?.focus?.()
    prevFocus = null
  }
}
watch(() => props.open, sync)
onMounted(() => {
  if (props.open) sync(true)
})
onUnmounted(() => window.removeEventListener('keydown', onKey, true))
</script>

<template>
  <Teleport to="body">
    <Transition name="ui-fade">
      <div v-if="open" class="ui-modal-bd" :style="{ zIndex: z || 'var(--z-modal)', '--ui-modal-dim': dim }"></div>
    </Transition>
    <Transition name="ui-modal">
      <div
        v-if="open"
        class="ui-modal-wrap"
        :style="{ zIndex: `calc(${z || 'var(--z-modal)'} + 1)` }"
        @pointerdown.self="dismissible && emit('close')"
      >
        <div
          ref="cardEl"
          class="ui-modal"
          :style="{ width: `min(${width}px, 100%)` }"
          role="dialog"
          aria-modal="true"
          :aria-label="label || title"
          tabindex="-1"
        >
          <button v-if="closable" type="button" class="ui-modal-x" :aria-label="t('关闭')" @click="emit('close')">×</button>
          <h3 v-if="title" class="ui-modal-title">{{ title }}</h3>
          <slot />
          <div v-if="$slots.footer" class="ui-modal-foot"><slot name="footer" /></div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.ui-modal-bd {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, var(--ui-modal-dim, 0.45));
}
.ui-modal-wrap {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.ui-modal {
  position: relative;
  max-height: 100%;
  overflow: hidden auto;
  padding: var(--ui-modal-pad, 22px 22px 18px);
  border-radius: var(--ui-modal-radius, 18px);
  background: var(--ui-modal-bg, var(--surface));
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
  outline: none;
}
.ui-modal-title {
  margin: 0 0 8px;
  font-size: 17px;
  font-weight: 700;
  letter-spacing: -0.2px;
  color: var(--txt);
}
.ui-modal-x {
  position: absolute;
  top: 10px;
  right: 10px;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
  font-size: 16px;
  line-height: 1;
  transition:
    background-color var(--dur-1) var(--ease-out),
    color var(--dur-1) var(--ease-out);
}
.ui-modal-x:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.ui-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 18px;
}
</style>
