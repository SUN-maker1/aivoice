<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { codeView, state } from '../lib/state'
import { closeCodeViewer, openCodeViewer, wsTreeChildren, type WsTreeEntry } from '../lib/api'
import { highlightLines, langOf } from '../lib/codehl'

/* VS Code「Dark Modern」风格只读代码阅读器（配色对齐官方 dark_modern.json）：
   - 虚拟滚动：固定 20px 行高，只渲染可见 ±20 行，几千行也不卡
   - 顶栏/状态栏适配刘海安全区（--safe-t / --safe-b），按钮 40×40 好点
   - 无文件时显示欢迎页，不再是半屏黑底 */

interface TNode {
  p: string // 相对路径
  name: string
  dir: boolean
  depth: number
  size?: number
  cut?: boolean
}

const LINE_H = 20

/* ---------------- 左侧资源管理器（文件树） ---------------- */
const flat = ref<TNode[]>([])
const treeErr = ref('')
const treeLoading = ref(false)
const expanded = ref(new Set<string>())

/* 懒加载：与右面板文件树一致，展开目录时才拉子项，避免大工程 600 条截断导致空文件夹。 */
const loaded = ref(new Set<string>())

async function loadTree() {
  if (!codeView.wsId) return
  treeLoading.value = true
  treeErr.value = ''
  flat.value = []
  expanded.value = new Set()
  loaded.value = new Set()
  try {
    const entries: WsTreeEntry[] = await wsTreeChildren(codeView.wsId, '')
    flat.value = entries.map((e) => ({
      p: e.p, name: e.n || e.p.split('/').pop() || e.p, dir: e.d, depth: 0, size: e.s,
    }))
    loaded.value = new Set([''])
    expanded.value = new Set(flat.value.filter((n) => n.dir).map((n) => n.p))
  } catch (e: any) {
    treeErr.value = e?.message || String(e)
  } finally {
    treeLoading.value = false
  }
}

async function ensureChildren(n: TNode) {
  if (!n.dir || loaded.value.has(n.p) || !codeView.wsId) return
  loaded.value.add(n.p)
  try {
    const entries = await wsTreeChildren(codeView.wsId, n.p)
    const idx = flat.value.findIndex((x) => x.p === n.p)
    if (idx >= 0) {
      flat.value.splice(idx + 1, 0, ...entries.map((e: WsTreeEntry) => ({
        p: e.p, name: e.n || e.p.split('/').pop() || e.p, dir: e.d, depth: n.depth + 1, size: e.s,
      })))
    }
  } catch (e: any) {
    treeErr.value = e?.message || String(e)
  }
}

watch(
  () => [codeView.open, codeView.wsId] as const,
  ([open], prev) => {
    if (open && (!prev || prev[1] !== codeView.wsId || !(flat.value.length || treeErr.value))) loadTree()
  },
  { immediate: true },
)

/** 折叠后仍保持先序遍历可见性：被折叠目录的子项跳过，直到出现深度不大于它的兄弟 */
const visible = computed<TNode[]>(() => {
  const out: TNode[] = []
  let hideAbove = -1
  for (const n of flat.value) {
    if (n.cut) {
      out.push(n)
      continue
    }
    if (n.depth <= hideAbove) hideAbove = -1
    if (hideAbove >= 0 && n.depth > hideAbove) continue
    out.push(n)
    if (n.dir && !expanded.value.has(n.p)) hideAbove = n.depth
  }
  return out
})

function toggleDir(n: TNode) {
  const s = new Set(expanded.value)
  if (s.has(n.p)) s.delete(n.p)
  else { s.add(n.p); void ensureChildren(n) }
  expanded.value = s
}

function openFile(n: TNode) {
  if (n.dir) {
    toggleDir(n)
    return
  }
  if (n.p) void openCodeViewer(codeView.wsId, n.p)
}

function toggleTree() {
  codeView.tree = !codeView.tree
}

/* ---------------- 编辑区（虚拟滚动） ---------------- */
const scroller = ref<HTMLDivElement | null>(null)
const scrollTop = ref(0)
const viewH = ref(600)
let scrollRaf = 0

function onScroll() {
  if (scrollRaf) return
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0
    scrollTop.value = scroller.value?.scrollTop || 0
  })
}
function measure() {
  viewH.value = scroller.value?.clientHeight || 600
}
onMounted(() => {
  measure()
  window.addEventListener('resize', measure)
})
onUnmounted(() => {
  window.removeEventListener('resize', measure)
  if (scrollRaf) cancelAnimationFrame(scrollRaf)
})

const lang = computed(() => langOf(codeView.name || codeView.path))
const langLabel = computed(() => (lang.value === 'txt' ? t('纯文本') : lang.value.toUpperCase()))
const MAX_LINES = 4000
const allLines = computed(() => (codeView.text ? highlightLines(codeView.text, lang.value) : []))
const lines = computed(() => (allLines.value.length > MAX_LINES ? allLines.value.slice(0, MAX_LINES) : allLines.value))
const lineTotal = computed(() => (codeView.text ? codeView.text.split('\n').length : 0))
const lineCut = computed(() => lineTotal.value > MAX_LINES)

/* 只渲染可视窗口 ± 缓冲行 */
const start = computed(() => Math.max(0, Math.floor(scrollTop.value / LINE_H) - 10))
const end = computed(() => Math.min(lines.value.length, start.value + Math.ceil(viewH.value / LINE_H) + 20))
const slice = computed(() => lines.value.slice(start.value, end.value))
const padTop = computed(() => start.value * LINE_H)

/* ---------------- 文件内查找（Ctrl+F，VSCode 式精确匹配） ---------------- */
interface FindHit { line: number; start: number; len: number }
const findOpen = ref(false)
const findQ = ref('')
const findCase = ref(false)
const findCur = ref(0)
const findInput = ref<HTMLInputElement | null>(null)
const srcLines = computed(() => (codeView.text || '').split('\n'))

const findHits = computed<FindHit[]>(() => {
  const raw = findQ.value
  if (!raw) return []
  const q = findCase.value ? raw : raw.toLowerCase()
  const out: FindHit[] = []
  srcLines.value.forEach((line0, li) => {
    const line = findCase.value ? line0 : line0.toLowerCase()
    let from = 0
    while (from <= line.length - q.length) {
      const at = line.indexOf(q, from)
      if (at < 0) break
      out.push({ line: li, start: at, len: raw.length })
      from = at + Math.max(1, raw.length)
      if (out.length >= 5000) return
    }
  })
  return out
})

/** 命中行的渲染：按命中段切分原文，各段单独高亮，命中段包 <mark>。 */
function renderLineWithFind(idx: number): string {
  const rawHtml = lines.value[idx] || ' '
  if (!findQ.value || !findHits.value.length) return rawHtml
  const src = srcLines.value[idx] ?? ''
  const hits = findHits.value.filter((h) => h.line === idx)
  if (!hits.length) return rawHtml
  const parts: string[] = []
  let pos = 0
  for (const h of hits) {
    if (h.start > pos) parts.push(highlightLines(src.slice(pos, h.start), lang.value)[0] || '')
    const sel = src.slice(h.start, h.start + h.len)
    const globalIdx = findHits.value.indexOf(h)
    parts.push('<mark class="cv-hit' + (globalIdx === findCur.value ? ' on' : '') + '">' + (highlightLines(sel, lang.value)[0] || sel) + '</mark>')
    pos = h.start + h.len
  }
  if (pos < src.length) parts.push(highlightLines(src.slice(pos), lang.value)[0] || '')
  return parts.join('')
}

function openFind() {
  findOpen.value = true
  nextTick(() => { findInput.value?.focus(); findInput.value?.select() })
}
function closeFind() {
  findOpen.value = false
  findQ.value = ''
  findCur.value = 0
}
function jumpHit(n: number) {
  const list = findHits.value
  if (!list.length) return
  findCur.value = ((n % list.length) + list.length) % list.length
  const hit = list[findCur.value]
  const top = Math.max(0, (hit.line - Math.floor(viewH.value / LINE_H / 2)) * LINE_H)
  if (scroller.value) scroller.value.scrollTop = top
  scrollTop.value = top
}

watch(findQ, () => { findCur.value = 0; if (findHits.value.length) jumpHit(0) })
const onGlobalFind = () => { if (codeView.open) openFind() }
window.addEventListener('aivoice-code-find', onGlobalFind)
onUnmounted(() => window.removeEventListener('aivoice-code-find', onGlobalFind))

/* 换文件回到顶部 */
watch(
  () => codeView.path,
  () => {
    if (scroller.value) scroller.value.scrollTop = 0
    scrollTop.value = 0
    closeFind()
  },
)

const fmtSize = computed(() => {
  const s = codeView.text.length
  return s > 10240 ? (s / 1024).toFixed(1) + ' KB' : t('{n} 字', { n: String(s) })
})

/* 面包屑：工作区 › 目录 › 文件 */
const wsLabel = computed(() => state.workspaces.find((w) => w.id === codeView.wsId)?.name || '')
const crumbDim = computed(() => {
  if (!codeView.path) return ''
  const parts = codeView.path.split('/').filter(Boolean).slice(0, -1)
  const head = wsLabel.value ? wsLabel.value + ' › ' : ''
  return (head + parts.join(' › ') + (parts.length ? ' › ' : '')).slice(-60)
})
const crumbCur = computed(() => codeView.name || t('未选择文件'))

/* 文件类型色点（Seti 图标风） */
const EXT_COLOR: Record<string, string> = {
  ts: '#519aba', tsx: '#519aba', js: '#cbcb41', jsx: '#cbcb41', mjs: '#cbcb41', cjs: '#cbcb41',
  json: '#cbcb41', vue: '#41b883', html: '#e37933', htm: '#e37933', xml: '#e37933', svg: '#a074c4',
  css: '#519aba', scss: '#c6538c', less: '#519aba', py: '#3572a5', md: '#519aba', sh: '#89e051',
  bat: '#89e051', c: '#8c8c8c', h: '#8c8c8c', cpp: '#f34b7d', java: '#b07219', go: '#00add8',
  rs: '#dea584', swift: '#f05138', yml: '#cb171e', yaml: '#cb171e', sql: '#e38c00', txt: '#6e7681',
  pdf: '#d13333', zip: '#afb42b',
}
function dotColor(name: string) {
  return EXT_COLOR[(name.split('.').pop() || '').toLowerCase()] || '#6e7681'
}
const curDot = computed(() => dotColor(codeView.name || codeView.path || ''))
</script>

<template>
  <div v-if="codeView.open" class="cv-root">
    <!-- 标题栏（含刘海安全区，按钮 40×40） -->
    <div class="cv-top">
      <button class="cv-btn" :aria-label="t('文件树')" @click="toggleTree">
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10" /></svg>
      </button>
      <div class="cv-crumb">
        <span v-if="crumbDim" class="cv-crumb-dim">{{ crumbDim }}</span>
        <span class="cv-crumb-cur">{{ crumbCur }}</span>
      </div>
      <button class="cv-btn" :aria-label="t('关闭')" @click="closeCodeViewer">
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>

    <!-- 编辑器 Tab 条（Dark Modern：活动 Tab 顶部 #0078D4 蓝条） -->
    <div v-if="codeView.path" class="cv-tabs">
      <div class="cv-tab">
        <span class="cv-tab-dot" :style="{ background: curDot }"></span>
        <span class="cv-tab-name">{{ codeView.name || codeView.path }}</span>
        <span class="cv-tab-lang">{{ langLabel }}</span>
      </div>
    </div>

    <!-- 文件内查找栏（Ctrl+F） -->
    <div v-if="findOpen" class="cv-find" @keydown.esc.prevent.stop="closeFind">
      <svg class="cv-fi" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
      <input ref="findInput" v-model="findQ" type="text" :placeholder="t('在本文件中查找…')" autocomplete="off" spellcheck="false"
        @keydown.enter.prevent="jumpHit(findCur + (findHits.length ? 1 : 0))"
        @keydown.shift.enter.prevent="jumpHit(findCur - 1)" />
      <span class="cv-fc" :class="{ none: findQ && !findHits.length }">
        {{ findHits.length ? `${findCur + 1}/${findHits.length}` : findQ ? '0/0' : '' }}
      </span>
      <button class="cv-fb" :class="{ on: findCase }" :title="t('区分大小写')" @click="findCase = !findCase">Aa</button>
      <button class="cv-fb" :title="t('上一个（Shift+Enter）')" :disabled="!findHits.length" @click="jumpHit(findCur - 1)">↑</button>
      <button class="cv-fb" :title="t('下一个（Enter）')" :disabled="!findHits.length" @click="jumpHit(findCur + 1)">↓</button>
      <button class="cv-fb" :title="t('关闭（Esc）')" @click="closeFind">✕</button>
    </div>

    <div class="cv-main">
      <!-- 资源管理器侧栏（#181818） -->
      <div class="cv-tree" :class="{ open: codeView.tree }">
        <div class="cv-tree-head">{{ t('资源管理器') }}</div>
        <div class="cv-tree-ws">{{ wsLabel || t('工作区文件') }}</div>
        <div class="cv-tree-list">
          <div v-if="treeLoading" class="cv-tree-note">{{ t('读取文件树…') }}</div>
          <div v-else-if="treeErr" class="cv-tree-note err">{{ treeErr }}</div>
          <button
            v-for="n in visible"
            :key="n.p || '__cut'"
            class="cv-node"
            :class="{ dir: n.dir, act: !n.dir && n.p === codeView.path }"
            :style="{ paddingLeft: 10 + n.depth * 14 + 'px' }"
            @click="openFile(n)"
          >
            <svg v-if="n.dir" class="cv-chev" :class="{ open: expanded.has(n.p) }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
            <span v-else class="cv-dot" :style="{ background: dotColor(n.name) }"></span>
            <span class="cv-nname">{{ n.name }}</span>
            <span v-if="!n.dir && n.size != null && n.size < 102400" class="cv-nsize">{{ n.size < 1024 ? n.size + 'B' : (n.size / 1024).toFixed(0) + 'K' }}</span>
          </button>
        </div>
        <div class="cv-tree-foot">{{ t('共 {n} 项 · 只读', { n: String(flat.length) }) }}</div>
      </div>
      <div v-if="codeView.tree" class="cv-tree-mask" @click="codeView.tree = false"></div>

      <!-- 编辑区 -->
      <div ref="scroller" class="cv-scroll" @scroll.passive="onScroll">
        <div v-if="codeView.loading" class="cv-note">{{ t('读取文件…') }}</div>
        <div v-else-if="codeView.error" class="cv-note err">{{ codeView.error }}</div>
        <div v-else-if="!codeView.path" class="cv-welcome">
          <svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><path d="M9 13h6M9 17h4" /></svg>
          <b>{{ t('打开一个文件开始阅读') }}</b>
          <button class="cv-welcome-btn" @click="codeView.tree = true">{{ t('打开资源管理器') }}</button>
          <p>{{ t('只读预览 · 改代码直接在对话里让 AI 改') }}<br />{{ t('（写盘前会弹确认卡）') }}</p>
        </div>
        <template v-else>
          <div v-if="lineCut" class="cv-notice">{{ t('文件较长，仅显示前 {n} 行', { n: String(MAX_LINES) }) }}</div>
          <div v-else-if="codeView.truncated" class="cv-notice">{{ t('文件过大，只加载了前 300 KB') }}</div>
          <div class="cv-virtual" :style="{ height: lines.length * LINE_H + 'px' }">
            <div v-for="(_, i) in slice" :key="start + i" class="cv-line" :style="{ top: padTop + i * LINE_H + 'px' }">
              <span class="cv-ln">{{ start + i + 1 }}</span>
              <span class="cv-lc" v-html="renderLineWithFind(start + i)"></span>
            </div>
          </div>
        </template>
      </div>
    </div>

    <!-- 状态栏 -->
    <div class="cv-status">
      <span class="cv-status-ro">{{ t('只读') }}</span>
      <span v-if="codeView.path" class="cv-status-info">{{ langLabel }} · {{ t('{n} 行', { n: String(lineTotal) }) }} · {{ fmtSize }}</span>
    </div>
  </div>
</template>

<style scoped>
/* Dark Modern（官方 dark_modern.json）：工作台 #181818 · 编辑区 #1F1F1F · 边框 #2B2B2B · 强调 #0078D4 */
.cv-root {
  position: fixed;
  inset: 0;
  z-index: var(--z-code);
  background: #1f1f1f;
  color: #cccccc;
  display: flex;
  flex-direction: column;
  font-family: var(--font-mono);
}
/* 标题栏：padding-top 带上刘海安全区（与应用顶栏同一变量），按钮 40×40 好点 */
.cv-top {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: var(--safe-t) 6px 0;
  height: calc(44px + var(--safe-t));
  background: #181818;
  border-bottom: 1px solid #2b2b2b;
}
.cv-btn {
  width: 40px;
  height: 40px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #cccccc;
  flex: none;
}
.cv-btn:active {
  background: #2b2b2b;
}
.cv-crumb {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 2px;
  font-size: 11.5px;
  padding: 0 2px;
  overflow: hidden;
  white-space: nowrap;
}
.cv-crumb-dim {
  color: #9d9d9d;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.cv-crumb-cur {
  flex: none;
  max-width: 60%;
  color: #ffffff;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* Tab 条：活动 Tab 背景 #1F1F1F + 顶部 #0078D4 蓝条（tab.activeBorderTop） */
.cv-tabs {
  flex: none;
  display: flex;
  align-items: stretch;
  height: 34px;
  padding: 0 8px;
  background: #181818;
  border-bottom: 1px solid #2b2b2b;
}
.cv-tab {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 12px;
  background: #1f1f1f;
  border: 1px solid #2b2b2b;
  border-top: 2px solid #0078d4;
  border-bottom: none;
  border-radius: 6px 6px 0 0;
  font-size: 12px;
  color: #ffffff;
}
.cv-tab-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 3px;
}
.cv-tab-name {
  font-weight: 600;
  max-width: 44vw;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cv-tab-lang {
  flex: none;
  font-size: 9.5px;
  color: #9d9d9d;
}
.cv-main {
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
}
/* 资源管理器：从左侧滑入（#181818） */
.cv-tree {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: min(82%, 340px);
  z-index: 3;
  background: #181818;
  border-right: 1px solid #2b2b2b;
  transform: translateX(-103%);
  transition: transform 0.22s var(--ease-out);
  display: flex;
  flex-direction: column;
}
.cv-tree.open {
  transform: none;
  box-shadow: 12px 0 32px rgba(0, 0, 0, 0.5);
}
.cv-tree-mask {
  position: absolute;
  inset: 0;
  z-index: 2;
  background: rgba(0, 0, 0, 0.4);
}
.cv-tree-head {
  flex: none;
  padding: 12px 14px 2px;
  font-size: 10.5px;
  letter-spacing: 0.08em;
  color: #9d9d9d;
  text-transform: uppercase;
}
.cv-tree-ws {
  flex: none;
  padding: 0 14px 8px;
  font-size: 12.5px;
  font-weight: 600;
  color: #cccccc;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cv-tree-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-bottom: 10px;
}
.cv-tree-note {
  padding: 16px;
  font-size: 12px;
  color: #9d9d9d;
  line-height: 1.6;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cv-tree-note.err {
  color: #f85149;
}
.cv-node {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  height: 28px;
  padding-right: 10px;
  text-align: left;
  font-size: 12.5px;
  color: #cccccc;
  font-family: inherit;
}
.cv-node:active {
  background: #2b2b2b;
}
.cv-node.act {
  background: #2b2b2b;
  color: #ffffff;
}
.cv-chev {
  flex: none;
  color: #9d9d9d;
  transition: transform 0.15s;
}
.cv-chev.open {
  transform: rotate(0deg);
}
.cv-chev:not(.open) {
  transform: rotate(-90deg);
}
.cv-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 3px;
  margin: 0 2px;
}
.cv-nname {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cv-nsize {
  flex: none;
  font-size: 9.5px;
  color: #6e7681;
}
.cv-tree-foot {
  flex: none;
  padding: 8px 14px calc(8px + var(--safe-b));
  font-size: 10.5px;
  color: #6e7681;
  border-top: 1px solid #2b2b2b;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
/* 编辑区：虚拟滚动层 */
.cv-scroll {
  flex: 1;
  min-width: 0;
  overflow: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  position: relative;
}
.cv-note {
  padding: 20px 16px;
  font-size: 12.5px;
  color: #9d9d9d;
  line-height: 1.7;
  white-space: normal;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cv-note.err {
  color: #f85149;
}
.cv-welcome {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  text-align: center;
  padding: 24px;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cv-welcome svg {
  color: #6e7681;
}
.cv-welcome b {
  font-size: 14px;
  color: #cccccc;
}
.cv-welcome-btn {
  height: 38px;
  padding: 0 18px;
  border-radius: 8px;
  background: #0078d4;
  color: #ffffff;
  font-size: 13.5px;
  font-weight: 600;
}
.cv-welcome-btn:active {
  background: #0078d4cc;
}
.cv-welcome p {
  font-size: 11.5px;
  color: #9d9d9d;
  line-height: 1.7;
}
.cv-notice {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 3;
  padding: 6px 14px;
  font-size: 11px;
  color: #e2c08d;
  background: rgba(24, 24, 24, 0.94);
  border-bottom: 1px solid #2b2b2b;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cv-virtual {
  position: relative;
  min-width: 100%;
}
.cv-line {
  position: absolute;
  left: 0;
  display: flex;
  height: 20px;
  width: max-content;
  min-width: 100%;
}
/* 行号列：横向滚动时 sticky 固定（VS Code 行为），背景盖住滚过的内容 */
.cv-ln {
  position: sticky;
  left: 0;
  flex: none;
  width: 48px;
  padding-right: 14px;
  text-align: right;
  color: #6e7681;
  background: #1f1f1f;
  z-index: 1;
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.cv-lc {
  white-space: pre;
  padding-right: 18px;
}
/* 状态栏：#181818 + 底部安全区 */
.cv-status {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: calc(26px + var(--safe-b));
  padding: 0 14px var(--safe-b);
  background: #181818;
  border-top: 1px solid #2b2b2b;
  color: #cccccc;
  font-size: 10.5px;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cv-status-ro {
  background: #2b2b2b;
  border-radius: 4px;
  padding: 1px 7px;
  color: #9d9d9d;
}
.cv-status-info {
  color: #9d9d9d;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 文件内查找栏 */
.cv-find {
  flex: none;
  position: absolute;
  top: calc(52px + var(--safe-t));
  right: 18px;
  z-index: var(--z-code);
  display: flex;
  align-items: center;
  gap: 3px;
  height: 34px;
  padding: 0 5px 0 10px;
  border: 1px solid #3c3c3c;
  border-radius: 8px;
  background: #252526;
  box-shadow: 0 4px 18px rgba(0, 0, 0, .45);
}
.cv-fi { color: #858585; flex: none; }
.cv-find input {
  width: 190px;
  min-width: 0;
  border: 0;
  outline: none;
  background: none;
  color: #cccccc;
  font-size: 12.5px;
  font-family: -apple-system, 'Segoe UI', sans-serif;
}
.cv-find input::placeholder { color: #6e6e6e; }
.cv-fc {
  flex: none;
  min-width: 38px;
  text-align: center;
  font-size: 11px;
  color: #9d9d9d;
  font-variant-numeric: tabular-nums;
}
.cv-fc.none { color: #f14c4c; }
.cv-fb {
  flex: none;
  min-width: 24px;
  height: 24px;
  border-radius: 5px;
  color: #9d9d9d;
  font-size: 12px;
  font-family: -apple-system, 'Segoe UI', sans-serif;
}
.cv-fb:hover:not(:disabled) { background: #2a2d2e; color: #cccccc; }
.cv-fb.on { background: #094771; color: #ffffff; }
.cv-fb:disabled { opacity: .35; }
:deep(.cv-hit) {
  background: rgba(234, 92, 0, .35);
  color: inherit;
  border-radius: 2px;
}
:deep(.cv-hit.on) {
  background: #e5c07b;
  color: #1f1f1f;
  outline: 1px solid #d19a66;
}
</style>
