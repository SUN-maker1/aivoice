<script setup lang="ts">
/* 修改行 diff 视图（对齐 Kimi Code 桌面端的思路）：
   - 固定 21px 行高虚拟滚动，>120 行才虚拟化；视口上下各 800px 过扫描 + 360px 滞回补充边距；
   - 选区跨行时把选中的行钉住（pinned），滚动也不卸载；
   - 语法高亮放进 Web Worker 分块回写（小 diff ≤120 行同步算）；
   - 折叠在关闭的 <details> 里时不启动高亮、不挂载行，展开才激活。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { highlightLines, langOf } from '../lib/codehl'

type DiffLine = { t: string; s: string; a?: number; b?: number }

const props = defineProps<{
  lines: DiffLine[]
  fullLines?: DiffLine[]
  truncated?: boolean
  fullTruncated?: boolean
  target: string
}>()

const ROW_H = 21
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
const maxLineChars = computed(() => {
  let m = 0
  for (const ln of activeLines.value) if ((ln.s || '').length > m) m = (ln.s || '').length
  return m
})

const tokenMap = new Map<number, string>()
const tokenVersion = shallowRef(0)
let worker: Worker | null = null
let jobId = 0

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
        tokenVersion.value++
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
  if (el.clientHeight) viewH.value = el.clientHeight
  scrollTop.value = el.scrollTop
}
function onScroll(e: Event) {
  const el = e.currentTarget as HTMLElement
  scrollTop.value = el.scrollTop
  if (el.clientHeight) viewH.value = el.clientHeight
  ensureWindow()
}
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
      measure()
      ensureWindow()
    })
    ro.observe(box.value)
  }
})
onBeforeUnmount(() => {
  detailsEl?.removeEventListener('toggle', onDetailsToggle)
  if (typeof document !== 'undefined') document.removeEventListener('selectionchange', onSelectionChange)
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
          {{ expanded ? '收起' : `展开全部（共 ${fullLines?.length || 0} 行）` }}
        </button>
        <span v-else-if="fullTruncated">… 改动超过 5000 行已截断，点文件条目看完整文件</span>
      </div>
    </template>
  </div>
</template>

<style scoped>
.ac-lines {
  max-height: 320px;
  overflow: auto;
  padding: 4px 0 8px;
  font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, "Cascadia Mono", Consolas, monospace;
  font-size: 13px;
  font-weight: 400;
  line-height: 21px;
  letter-spacing: 0;
  font-feature-settings: "liga" 0, "calt" 0;
  font-variant-ligatures: none;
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
  min-height: 21px;
  line-height: 21px;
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
}
</style>
