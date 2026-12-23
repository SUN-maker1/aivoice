<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { loadConfig, loadProviders } from '../lib/api'
import { state } from '../lib/state'
import { cuVoice } from '../lib/cuVoice'
import { postSkydive, onSkydiveMessage } from '../lib/skydiveBus'
import SkydiveWidget from './SkydiveWidget.vue'

const convId = String(new URLSearchParams(location.search).get('conv_id') || state.activeId || '')
const measureEl = ref<HTMLElement | null>(null)
const shell = (window as any).aivoiceShell

let ro: ResizeObserver | null = null
let ignoring = false
let lastMx = -1
let lastMy = -1
let lastSentW = -1
let lastSentH = -1
let shrinkTimer: ReturnType<typeof setTimeout> | null = null
let unsubBus: (() => void) | null = null
let unsubAbort: (() => void) | null = null

function setIgnore(ignore: boolean) {
  if (ignoring === ignore) return
  ignoring = ignore
  shell?.skydiveIgnoreMouse?.(ignore)
}

function syncBounds() {
  const el = measureEl.value
  if (!el) return
  const r = el.getBoundingClientRect()
  const w = Math.max(120, Math.ceil(r.width))
  const h = Math.max(60, Math.ceil(r.height))
  if (w === lastSentW && h === lastSentH) {
    // 尺寸未变，不发 resize
  } else if (lastSentW < 0 || w > lastSentW || h > lastSentH) {
    // 内容变高/变宽立即扩窗，避免底部或两侧在展开时被窗口边缘裁掉
    if (shrinkTimer) { clearTimeout(shrinkTimer); shrinkTimer = null }
    lastSentW = Math.max(w, lastSentW)
    lastSentH = Math.max(h, lastSentH)
    shell?.skydiveResize?.(lastSentW, lastSentH)
  } else {
    // 缩小延迟到收起过渡结束后，防止 CSS 离场动画还在播就被窗口边缘截断
    if (shrinkTimer) clearTimeout(shrinkTimer)
    shrinkTimer = setTimeout(() => {
      shrinkTimer = null
      const r2 = measureEl.value?.getBoundingClientRect()
      if (!r2) return
      const w2 = Math.max(120, Math.ceil(r2.width))
      const h2 = Math.max(60, Math.ceil(r2.height))
      if (w2 !== lastSentW || h2 !== lastSentH) {
        lastSentW = w2
        lastSentH = h2
        shell?.skydiveResize?.(w2, h2)
      }
    }, 300)
  }
  requestAnimationFrame(() => {
    const target = lastMx >= 0 ? (document.elementFromPoint(lastMx, lastMy) as HTMLElement | null) : null
    if (target) setIgnore(!target.closest('[data-skw-interactive]'))
    else setIgnore(true)
  })
}

function onDocMouseMove(e: MouseEvent) {
  lastMx = e.clientX
  lastMy = e.clientY
  const target = e.target as HTMLElement | null
  const overUi = !!(target && typeof target.closest === 'function' && target.closest('[data-skw-interactive]'))
  setIgnore(!overUi)
}

function onDocMouseOut(e: MouseEvent) {
  if (e.relatedTarget) return
  setIgnore(true)
}

function onDragBegin() { shell?.skydiveDragBegin?.() }
function onDragTo(d: { dx: number; dy: number }) { shell?.skydiveDragTo?.(d.dx, d.dy) }
function onDragEnd() { shell?.skydiveDragEnd?.() }

function onClose() {
  postSkydive({ type: 'closed' })
  if (shell?.skydiveClose) void shell.skydiveClose()
  else window.close()
}

let phaseTimer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  void loadConfig().catch(() => {})
  void loadProviders().catch(() => {})
  if (measureEl.value && typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => syncBounds())
    ro.observe(measureEl.value)
  }
  document.addEventListener('mousemove', onDocMouseMove, { passive: true })
  document.addEventListener('mouseout', onDocMouseOut, { passive: true })
  window.addEventListener('mouseleave', onDocMouseOut as any)
  syncBounds()
  requestAnimationFrame(() => syncBounds())
  unsubBus = onSkydiveMessage((m) => {
    if (m.type === 'hello') {
      postSkydive({ type: 'state', phase: cuVoice.phase, label: cuVoice.phaseText || '' })
    } else if (m.type === 'shutdown') {
      onClose()
    }
  })
  unsubAbort = shell?.onCuAbort?.(() => {
    postSkydive({ type: 'closed' })
  }) || null
  phaseTimer = setInterval(() => {
    postSkydive({ type: 'state', phase: cuVoice.phase, label: cuVoice.phaseText || '' })
  }, 3000)
})

onUnmounted(() => {
  if (shrinkTimer) clearTimeout(shrinkTimer)
  ro?.disconnect()
  document.removeEventListener('mousemove', onDocMouseMove)
  document.removeEventListener('mouseout', onDocMouseOut)
  window.removeEventListener('mouseleave', onDocMouseOut as any)
  unsubBus?.()
  unsubAbort?.()
  if (phaseTimer) clearInterval(phaseTimer)
})
</script>

<template>
  <div class="skw-native-root">
    <div ref="measureEl" class="skw-measure">
      <SkydiveWidget
        native
        :conv-id="convId"
        @close="onClose"
        @drag-begin="onDragBegin"
        @drag-to="onDragTo"
        @drag-end="onDragEnd"
      />
    </div>
  </div>
</template>

<style>
html.skydive-window, html.skydive-window body, html.skydive-window #app {
  background: transparent !important;
  background-color: transparent !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow: hidden !important;
  width: 100vw !important;
  height: 100vh !important;
}
</style>

<style scoped>
.skw-native-root {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  overflow: hidden;
  background: transparent;
}
.skw-measure {
  display: inline-block;
  flex-shrink: 0;
  width: max-content;
  padding: 14px 44px 28px;
  box-sizing: border-box;
  background: transparent;
}
</style>
