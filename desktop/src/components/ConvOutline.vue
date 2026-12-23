<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, ref } from 'vue'
import { activeConv } from '../lib/state'

/** 对话大纲（Kimi Code 式）：消息区左缘一列无刻度，hover 展开提问列表，
 *  当前（最新）一条高亮；点一条直接跳到那次问答（复用 Ctrl+F 的 find-flash）。 */
const open = ref(false)
/** 光标正悬停的刻度序号：哪条被指到，哪条就变长变色（不再只有最新一条有状态） */
const hoverIdx = ref(-1)

/** 波浪峰谷（macOS Dock 式）：光标处是唯一的高亮「峰」（蓝色、横向伸长到约 3.5 倍），
 *  其余「谷」保持灰色、维持默认长度——峰谷长度差约 3 倍，层次一眼可见。
 *  只有选中项带蓝色，其他项一律灰，不按距离衰减染色。 */
function tickStyle(k: number): Record<string, string> {
  if (hoverIdx.value < 0) return {}
  const d = Math.abs(k - hoverIdx.value)
  if (d === 0) return { transform: 'scaleX(3.5)', backgroundColor: 'var(--accent)' }
  return {}
}

const items = computed(() => {
  const c = activeConv()
  if (!c) return [] as { i: number; text: string }[]
  const out: { i: number; text: string }[] = []
  c.messages.forEach((m, i) => {
    if (m.role !== 'user') return
    const txt = (m.content || '').replace(/\s+/g, ' ').trim()
    out.push({ i, text: txt ? txt.slice(0, 60) : m.images?.length ? t('（图片）') : t('（空）') })
  })
  return out
})
/** 至少两次提问才显示：一两条的对话用不着大纲 */
const show = computed(() => items.value.length >= 2)

let hideTimer: number | undefined
function enter() {
  if (hideTimer) window.clearTimeout(hideTimer)
  open.value = true
}
function leave() {
  if (hideTimer) window.clearTimeout(hideTimer)
  hideTimer = window.setTimeout(() => (open.value = false), 250)
}
/** 只有真正悬停到某条刻度才展开列表并高亮对应项；容器空白区不触发 */
function hoverTick(k: number) {
  hoverIdx.value = k
  enter()
}

function jump(i: number) {
  // 长会话窗口化后，目标消息可能还没渲染：先通知 App 扩展渲染窗口，下一帧再定位
  window.dispatchEvent(new CustomEvent('aivoice-reveal-msg', { detail: { index: i } }))
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const el = document.querySelector(`.msg[data-midx="${i}"]`) as HTMLElement | null
    if (!el) return
    el.scrollIntoView({ block: 'start', behavior: 'smooth' })
    el.classList.remove('find-flash')
    void el.offsetWidth // 重启动画
    el.classList.add('find-flash')
  }))
  open.value = false
}
</script>

<template>
  <div v-if="show" class="ol" @mouseleave="leave">
    <div class="ol-strip" @mouseleave="hoverIdx = -1">
      <span
        v-for="(it, k) in items"
        :key="it.i"
        class="ol-tick"
        :style="tickStyle(k)"
        :title="it.text"
        @mouseenter="hoverTick(k)"
        @click="jump(it.i)"
      ></span>
    </div>
    <div v-if="open" class="ol-pop">
      <div class="ol-list">
        <button
          v-for="(it, k) in items"
          :key="it.i"
          class="ol-item"
          :class="{ hov: k === hoverIdx }"
          :title="it.text"
          @mouseenter="hoverIdx = k"
          @mouseleave="hoverIdx = -1"
          @click="jump(it.i)"
        >
          {{ it.text }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ol {
  position: absolute;
  left: 0;
  top: 50%;
  transform: translateY(-50%);
  z-index: var(--z-strip);
  display: flex;
  align-items: center;
}
.ol-strip {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 10px 6px;
  cursor: default;
}
/* 刻度「谷」：默认短而灰（8px / 25% 对比），选中项由 tickStyle 内联放大成「峰」。
   只动画 transform + opacity：220ms cubic-bezier(.2,.8,.2,1)，不改 width/height，避免重排卡顿 */
.ol-tick {
  width: 8px;
  height: 6px;
  padding: 2px 0;
  box-sizing: border-box;
  background-clip: content-box;
  border-radius: 1px;
  background-color: rgba(var(--w-rgb), 0.25);
  transform-origin: left center;
  will-change: transform;
  cursor: pointer;
  transition: transform 0.22s var(--ease-press), background-color 0.22s var(--ease-press);
}
.ol-pop {
  position: absolute;
  left: 24px;
  top: 50%;
  transform: translateY(-50%);
  width: 300px;
  max-height: 52vh;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
  overflow: hidden;
}
.ol-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
  scrollbar-width: thin;
  scrollbar-color: rgba(var(--w-rgb), 0.18) transparent;
}
.ol-list::-webkit-scrollbar {
  width: 4px;
}
.ol-list::-webkit-scrollbar-thumb {
  background: rgba(var(--w-rgb), 0.16);
  border-radius: 2px;
}
.ol-item {
  display: block;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  text-align: left;
  cursor: pointer;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--txt-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ol-item:hover,
.ol-item.hov {
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--accent-text);
}
</style>
