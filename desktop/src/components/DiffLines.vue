<script setup lang="ts">
/* 修改行 diff 视图（对齐 Kimi Code 桌面端的思路）：
   - 固定 22px 行高虚拟滚动，>120 行才虚拟化；视口上下各 800px 过扫描 + 360px 滞回补充边距，
     只挂载窗口内行，其余用占位 div 撑高；
   - 选区跨行时把选中的行钉住（pinned），滚动也不卸载；
   - 语法高亮放进 Web Worker 分块回写（小 diff ≤120 行同步算，避免闪一下纯文本）；
   - 折叠在关闭的 <details> 里时不启动高亮、不挂载行，展开才激活。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { t } from '../lib/i18n'
import { highlightLines, langOf } from '../lib/codehl'

type DiffLine = { t: string; s: string; a?: number; b?: number }

const props = defineProps<{
  lines: DiffLine[]
  fullLines?: DiffLine[]
  truncated?: boolean
  fullTruncated?: boolean
  target: string
}>()

const ROW_H = 22
const OVERSCAN_PX = 800
const REFILL_MARGIN_PX = 360
const VIRTUAL_MIN_ROWS = 120

const expanded = ref(false)
const box = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewH = ref(320)
const open = ref(false)
const pinnedRows = ref<Set<number>>(new Set())

const activeLines = computed<DiffLine[]>(() => (expanded.value && props.fullLines?.length ? props.fullLines : props.lines) || [])
const total = computed(() => activeLines.value.length)
const virtualEnabled = computed(() => total.value > VIRTUAL_MIN_ROWS)
const lang = computed(() => langOf(props.target || ''))
/** 最长行字符数：虚拟化时用一个 0 高占位撑出横向滚动宽度，滚动换窗不抖动 */
const maxLineChars = computed(() => {
  let m = 0
  for (const ln of activeLines.value) if ((ln.s || '').length > m) m = (ln.s || '').length
  return m
})

/* ---------- 高亮结果：非响应式 Map + 版本号驱动，避免 Vue 深度代理几千行 token ---------- */
const tokenMap = new Map<number, string>()
const tokenVersion = shallowRef(0)
let worker: Worker | null = null
let jobId = 0
let bumpRaf: number | null = null

/** 合并同一帧内多个 Worker 分块回写为一次组件更新，避免每回一块全窗口重渲染 */
function scheduleTokenBump() {
  if (bumpRaf !== null) return
  bumpRaf = requestAnimationFrame(() => {
    bumpRaf = null
    tokenVersion.value++
  })
}
function cancelTokenBump() {
  if (bumpRaf !== null) {
    cancelAnimationFrame(bumpRaf)
    bumpRaf = null
  }
}
/** 分块行区间是否与当前已挂载行有交集：纯屏外分块只写进缓存即可，等滚进窗口渲染时自然读取，不必立刻触发重绘 */
function chunkTouchesVisible(base: number, len: number): boolean {
  const s = winStart.value
  const e = winEnd.value
  if (base <= e && base + len - 1 >= s) return true
  for (const i of pinnedRows.value) if (i >= base && i < base + len) return true
  return false
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
function rowHtml(i: number): string {
  void tokenVersion.value
  const hit = tokenMap.get(i)
  if (hit !== undefined) return hit
  return esc(activeLines.value[i]?.s || ' ')
}
function fillSync(id: number, texts: string[], langName: string) {
  const html = highlightLines(texts.join('\n'), langName)
  if (id !== jobId) return
  for (let i = 0; i < html.length; i++) tokenMap.set(i, html[i] || '')
  tokenVersion.value++
}
function stopWorker() {
  if (worker) {
    worker.terminate()
    worker = null
  }
  jobId++
}
function startHighlight() {
  stopWorker()
  const id = jobId
  tokenMap.clear()
  tokenVersion.value++
  const arr = activeLines.value
  if (!arr.length) return
  const texts = arr.map((d) => d.s || ' ')
  const langName = lang.value
  // 小 diff 直接同步算完（几十行正则高亮 <1ms），避免先闪一帧纯文本；大 diff 交给 Worker
  if (!virtualEnabled.value || typeof Worker === 'undefined') {
    fillSync(id, texts, langName)
    return
  }
  try {
    const w = new Worker(new URL('../workers/diffHighlight.worker.ts', import.meta.url), { type: 'module' })
    worker = w
    w.onmessage = (e: MessageEvent<{ id: number; start?: number; html?: string[]; done?: boolean }>) => {
      const msg = e.data
      if (!msg || msg.id !== id || id !== jobId) return
      if (Array.isArray(msg.html)) {
        const base = Number(msg.start) || 0
        for (let k = 0; k < msg.html.length; k++) tokenMap.set(base + k, msg.html[k] || '')
        if (chunkTouchesVisible(base, msg.html.length)) scheduleTokenBump()
      }
      if (msg.done) {
        w.terminate()
        if (worker === w) worker = null
      }
    }
    w.onerror = () => {
      if (id !== jobId) return
      w.terminate()
      if (worker === w) worker = null
      fillSync(id, texts, langName)
    }
    w.postMessage({ id, lines: texts, lang: langName })
  } catch {
    fillSync(id, texts, langName)
  }
}

/* ---------- 滞回虚拟窗口：视口离窗口边缘不足 360px 才重算，上下各多挂 800px ---------- */
const winStart = ref(0)
const winEnd = ref(0)
function ensureWindow(force = false) {
  const count = total.value
  if (!virtualEnabled.value) {
    winStart.value = 0
    winEnd.value = count
    return
  }
  const top = Math.max(0, scrollTop.value)
  const bottom = top + viewH.value
  if (!force && winEnd.value > winStart.value) {
    const topOk = winStart.value === 0 || top - winStart.value * ROW_H >= REFILL_MARGIN_PX
    const bottomOk = winEnd.value >= count || winEnd.value * ROW_H - bottom >= REFILL_MARGIN_PX
    if (topOk && bottomOk) return
  }
  const start = Math.max(0, Math.floor((top - OVERSCAN_PX) / ROW_H))
  const end = Math.min(count, Math.ceil((bottom + OVERSCAN_PX) / ROW_H))
  if (start !== winStart.value || end !== winEnd.value) {
    winStart.value = start
    winEnd.value = end
  }
}

const layout = computed(() => {
  const count = total.value
  if (!open.value || !count) return { entries: [] as { index: number; space: number }[], spaceAfter: 0 }
  if (!virtualEnabled.value) {
    return { entries: Array.from({ length: count }, (_, i) => ({ index: i, space: 0 })), spaceAfter: 0 }
  }
  const chosen = new Set<number>()
  const s = Math.max(0, winStart.value)
  const e = Math.min(count, winEnd.value)
  for (let i = s; i < e; i++) chosen.add(i)
  for (const i of pinnedRows.value) if (i >= 0 && i < count) chosen.add(i)
  const sorted = [...chosen].sort((a, b) => a - b)
  const entries: { index: number; space: number }[] = []
  let prev = -1
  for (const i of sorted) {
    const space = prev < 0 ? i * ROW_H : i > prev + 1 ? (i - prev - 1) * ROW_H : 0
    entries.push({ index: i, space })
    prev = i
  }
  const spaceAfter = prev < 0 ? count * ROW_H : (count - 1 - prev) * ROW_H
  return { entries, spaceAfter }
})
const rowsView = computed(() => layout.value.entries.map((e) => ({ index: e.index, space: e.space, line: activeLines.value[e.index]! })))

function measure() {
  const el = box.value
  if (!el) return
  if (el.clientHeight && el.clientHeight !== viewH.value) viewH.value = el.clientHeight
  scrollTop.value = el.scrollTop
}
function onScroll(e: Event) {
  const el = e.currentTarget as HTMLElement
  scrollTop.value = el.scrollTop
  if (el.clientHeight) viewH.value = el.clientHeight
  ensureWindow()
}

/* ---------- 选区钉住：选中文本跨越的行即使滚出窗口也保留挂载 ---------- */
function rangeIntersectsRow(range: Range, node: HTMLElement): boolean {
  if (typeof range.intersectsNode === 'function') {
    try { return range.intersectsNode(node) } catch { /* 继续走兜底 */ }
  }
  return node.contains(range.startContainer) || node.contains(range.endContainer) || range.commonAncestorContainer === node
}
function onSelectionChange() {
  if (!open.value) return
  const el = box.value
  const sel = typeof window !== 'undefined' && window.getSelection
    ? window.getSelection()
    : (typeof document !== 'undefined' && document.getSelection ? document.getSelection() : null)
  const next = new Set<number>()
  if (el && sel && sel.rangeCount > 0 && !sel.isCollapsed) {
    const range = sel.getRangeAt(0)
    if (el.contains(range.commonAncestorContainer)) {
      el.querySelectorAll<HTMLElement>('.dl[data-row-index]').forEach((node) => {
        if (rangeIntersectsRow(range, node)) next.add(Number(node.dataset.rowIndex))
      })
    }
  }
  if (next.size !== pinnedRows.value.size || [...next].some((i) => !pinnedRows.value.has(i))) {
    pinnedRows.value = next
  }
}

function toggle() {
  expanded.value = !expanded.value
}
function resetView() {
  scrollTop.value = 0
  if (box.value) box.value.scrollTop = 0
  winStart.value = 0
  winEnd.value = 0
  pinnedRows.value = new Set()
  if (open.value) {
    ensureWindow(true)
    startHighlight()
    nextTick(measure)
  } else {
    stopWorker()
    tokenMap.clear()
    tokenVersion.value++
  }
}
watch([activeLines, lang], resetView)

/* ---------- 折叠在关闭的 details 里时完全不工作，展开才激活（对齐 Kimi 的 onActivated/onDeactivated） ---------- */
let detailsEl: HTMLDetailsElement | null = null
function onDetailsToggle() {
  const next = !!detailsEl?.open
  if (next === open.value) return
  open.value = next
  if (next) {
    pinnedRows.value = new Set()
    ensureWindow(true)
    startHighlight()
    nextTick(() => {
      measure()
      ensureWindow(true)
    })
  } else {
    stopWorker()
  }
}

let ro: ResizeObserver | null = null
let roRaf: number | null = null
onMounted(() => {
  detailsEl = (box.value?.closest('details') as HTMLDetailsElement | null) || null
  if (detailsEl) {
    open.value = detailsEl.open
    detailsEl.addEventListener('toggle', onDetailsToggle)
  } else {
    open.value = true
  }
  if (typeof document !== 'undefined') document.addEventListener('selectionchange', onSelectionChange)
  if (open.value) {
    measure()
    ensureWindow(true)
    startHighlight()
  }
  if (typeof ResizeObserver !== 'undefined' && box.value) {
    ro = new ResizeObserver(() => {
      if (roRaf !== null) return
      // 拖拽分栏期间高度连续变化时每帧最多测一次窗口，且不在 RO 回调里同步触发 Vue 更新风暴
      roRaf = requestAnimationFrame(() => {
        roRaf = null
        measure()
        ensureWindow()
      })
    })
    ro.observe(box.value)
  }
})
onBeforeUnmount(() => {
  detailsEl?.removeEventListener('toggle', onDetailsToggle)
  if (typeof document !== 'undefined') document.removeEventListener('selectionchange', onSelectionChange)
  if (roRaf !== null) cancelAnimationFrame(roRaf)
  roRaf = null
  cancelTokenBump()
  ro?.disconnect()
  ro = null
  stopWorker()
})
</script>

<template>
  <div ref="box" class="ac-lines code-surface" @scroll.passive="onScroll" @mouseup="onSelectionChange">
    <template v-if="open">
      <div v-if="virtualEnabled && maxLineChars > 0" class="dl-hwidth" :style="{ width: `calc(${maxLineChars}ch + 56px)` }" aria-hidden="true"></div>
      <template v-for="row in rowsView" :key="row.index">
        <div v-if="row.space > 0" class="dl-spacer" :style="{ height: row.space + 'px' }"></div>
        <div
          class="dl"
          :data-row-index="row.index"
          :class="{ add: row.line.t === '+', del: row.line.t === '-', ctx: row.line.t === ' ' }"
        >
          <span class="dl-sign">{{ row.line.t === '-' ? '-' : row.line.t === '+' ? '+' : '' }}</span>
          <span class="dl-code" v-html="rowHtml(row.index)"></span>
        </div>
      </template>
      <div v-if="layout.spaceAfter > 0" class="dl-spacer" :style="{ height: layout.spaceAfter + 'px' }"></div>
      <div v-if="truncated || fullTruncated || expanded" class="dl more">
        <button v-if="truncated" type="button" class="dl-expand" @click.stop.prevent="toggle">
          {{ expanded ? t('act.diffCollapse') : t('act.diffExpand', { n: String(fullLines?.length || 0) }) }}
        </button>
        <span v-else-if="fullTruncated">… {{ t('act.truncated', { n: '5000' }) }}</span>
      </div>
    </template>
  </div>
</template>

<style scoped>
.ac-lines {
  max-height: 320px;
  overflow: auto;
  padding: 4px 0 8px;
  /* 对齐 Kimi Code 官方 --font-mono-system：ui-monospace 优先（Windows 上落 Cascadia Mono），不强制 JetBrains Mono */
  font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, "Cascadia Mono", Consolas, monospace;
  font-size: 13px;
  font-weight: 400;
  line-height: 22px;
  letter-spacing: 0;
  font-feature-settings: "liga" 0, "calt" 0;
  font-variant-ligatures: none;
  tab-size: 4;
  background: var(--code-bg-card, var(--code-bg));
  scrollbar-width: thin;
  scrollbar-color: rgba(128, 128, 128, 0.32) transparent;
  overflow-anchor: none;
}
.ac-lines .dl-spacer {
  width: 1px;
  pointer-events: none;
  overflow-anchor: none;
}
.ac-lines .dl-hwidth {
  height: 0;
  pointer-events: none;
  overflow-anchor: none;
}
.ac-lines .dl {
  display: flex;
  align-items: stretch;
  width: max-content;
  min-width: 100%;
  min-height: 22px;
  line-height: 22px;
  white-space: pre;
}
.ac-lines .dl-sign {
  flex: none;
  width: 16px;
  margin-left: 8px;
  text-align: center;
  user-select: none;
  font-weight: 400;
}
.ac-lines .dl-code {
  flex: 1;
  min-width: 0;
  padding: 0 14px 0 0;
  color: var(--code-text);
}
.ac-lines .dl.add {
  background: var(--code-add-bg);
}
.ac-lines .dl.del {
  background: var(--code-del-bg);
}
.ac-lines .dl.add .dl-sign { color: var(--diff-add); }
.ac-lines .dl.del .dl-sign { color: var(--diff-del); }
.ac-lines .dl.more {
  padding: 5px 14px;
  color: var(--txt-faint);
  white-space: normal;
}
.ac-lines .dl-expand {
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--accent);
  font-size: 11.5px;
  cursor: pointer;
  transition: background-color 0.16s var(--ease-out), border-color 0.16s var(--ease-out), transform 0.12s var(--ease-out);
}
.ac-lines .dl-expand:hover {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, var(--surface));
}
.ac-lines .dl-expand:active {
  transform: scale(0.97);
}
</style>
