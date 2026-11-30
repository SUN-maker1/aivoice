<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { state, activeConv } from '../lib/state'
import { wsTree, wsFile, openCodeViewer, openWsSheet, type WsTreeEntry } from '../lib/api'
import { highlightLines, langOf } from '../lib/codehl'
import Icon from './Icon.vue'

/**
 * 右面板「文件」页：两个状态（WorkBuddy 式，不再树+预览挤成两半）
 *   浏览：整个文件树（点文件进入阅读）
 *   阅读：整页只读预览，顶栏「← 返回」回列表，⤢ 进全屏代码阅读器
 */
interface Node {
  p: string
  name: string
  dir: boolean
  depth: number
  size?: number
  cut?: boolean
}

const ws = computed(() => {
  const c = activeConv()
  const byConv = c?.ws ? state.workspaces.find((w) => w.id === c.ws) : null
  return byConv || state.workspaces[0] || null
})

/* ---------------- 文件树 ---------------- */
const flat = ref<Node[]>([])
const expanded = ref(new Set<string>())
const loading = ref(false)
const treeErr = ref('')
let loadSeq = 0

async function loadTree() {
  const w = ws.value
  const seq = ++loadSeq
  if (!w) {
    flat.value = []
    return
  }
  loading.value = true
  treeErr.value = ''
  try {
    const entries: WsTreeEntry[] = await wsTree(w.id)
    if (seq !== loadSeq) return
    const out: Node[] = []
    for (const e of entries) {
      if (e.cut) {
        out.push({ p: '', name: '…（条目太多，已截断）', dir: false, depth: 0, cut: true })
        continue
      }
      const depth = e.p.split('/').length - 1
      out.push({ p: e.p, name: e.n || e.p.split('/').pop() || e.p, dir: e.d, depth, size: e.s })
      if (e.d && depth === 0) expanded.value.add(e.p)
    }
    flat.value = out
  } catch (e: any) {
    if (seq === loadSeq) treeErr.value = e?.message || String(e)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

const visible = computed<Node[]>(() => {
  const out: Node[] = []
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

function toggleDir(n: Node) {
  const s = new Set(expanded.value)
  if (s.has(n.p)) s.delete(n.p)
  else s.add(n.p)
  expanded.value = s
}

/* ---------------- 文件预览（阅读状态） ---------------- */
const sel = ref('') // 空 = 浏览模式；非空 = 正在读这个文件
const fileText = ref('')
const fileLoading = ref(false)
const fileErr = ref('')
const truncated = ref(false)
const MAX_LINES = 1200
const lang = computed(() => langOf(sel.value))
const lines = computed(() => (fileText.value ? highlightLines(fileText.value, lang.value).slice(0, MAX_LINES) : []))
const lineTotal = computed(() => (fileText.value ? fileText.value.split('\n').length : 0))
const selName = computed(() => sel.value.split('/').pop() || sel.value)

async function openFile(n: Node) {
  if (n.dir) {
    toggleDir(n)
    return
  }
  const w = ws.value
  if (!w || !n.p) return
  sel.value = n.p
  fileLoading.value = true
  fileErr.value = ''
  try {
    const f = await wsFile(w.id, n.p)
    fileText.value = f.text || ''
    truncated.value = !!f.truncated
  } catch (e: any) {
    fileErr.value = e?.message || String(e)
    fileText.value = ''
  } finally {
    fileLoading.value = false
  }
}

async function reloadFile() {
  const w = ws.value
  if (!w || !sel.value) return
  fileLoading.value = true
  fileErr.value = ''
  try {
    const f = await wsFile(w.id, sel.value)
    fileText.value = f.text || ''
    truncated.value = !!f.truncated
  } catch (e: any) {
    fileErr.value = e?.message || String(e)
  } finally {
    fileLoading.value = false
  }
}

function backToList() {
  sel.value = ''
  fileText.value = ''
}

function openInViewer() {
  const w = ws.value
  if (w && sel.value) void openCodeViewer(w.id, sel.value, true)
}

/* 软换行：窄面板下默认开（长行自动折行，不用到底部横向拖）；记忆在 localStorage，可一键关回编辑器式横向滚动 */
const LS_WRAP = 'aivoice.pfwrap'
const wrap = ref(localStorage.getItem(LS_WRAP) !== '0')
function toggleWrap() {
  wrap.value = !wrap.value
  try {
    localStorage.setItem(LS_WRAP, wrap.value ? '1' : '0')
  } catch {
    /* 忽略 */
  }
}

/* 切换工作区 → 重置回浏览态；AI 读写文件后 → 刷新树（不打断正在看的文件） */
watch(
  () => ws.value?.id,
  () => {
    sel.value = ''
    fileText.value = ''
    void loadTree()
  },
)
const conv = computed(() => activeConv())
watch(
  () => [conv.value?.id, conv.value?.ws, conv.value?.messages.length] as const,
  () => {
    if (ws.value) void loadTree()
  },
)
onMounted(() => void loadTree())

/* 文件类型色点 */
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
</script>

<template>
  <div class="pf">
    <template v-if="ws">
      <!-- 浏览态：整棵树 -->
      <div v-if="!sel" class="pf-tree">
        <div class="pf-tree-head">
          <span class="pf-ws" :title="ws.path"><Icon name="folder" :size="13" />{{ ws.name }}</span>
          <button class="pf-mini" title="刷新" @click="loadTree"><Icon name="refresh" :size="13" /></button>
        </div>
        <div class="pf-list">
          <div v-if="loading" class="pf-note">读取文件树…</div>
          <div v-else-if="treeErr" class="pf-note err">{{ treeErr }}</div>
          <div v-else-if="!visible.length" class="pf-note">空文件夹</div>
          <button
            v-for="n in visible"
            :key="n.p || '__cut'"
            class="pf-node"
            :class="{ dir: n.dir, cut: n.cut }"
            :style="{ paddingLeft: 8 + n.depth * 12 + 'px' }"
            :disabled="n.cut"
            @click="openFile(n)"
          >
            <Icon v-if="n.dir" name="chevron-right" :size="11" class="chev" :class="{ open: expanded.has(n.p) }" />
            <span v-else class="dot" :style="{ background: dotColor(n.name) }"></span>
            <span class="n">{{ n.name }}</span>
          </button>
        </div>
      </div>

      <!-- 阅读态：整页预览 -->
      <div v-else class="pf-view">
        <div class="pf-view-head">
          <button class="pf-mini" title="返回文件列表" @click="backToList"><Icon name="back" :size="14" /></button>
          <span class="dot" :style="{ background: dotColor(selName) }"></span>
          <span class="pf-name" :title="sel">{{ sel }}</span>
          <span v-if="!fileLoading && !fileErr" class="pf-meta">{{ lang === 'txt' ? '纯文本' : lang.toUpperCase() }} · {{ lineTotal }} 行</span>
          <button class="pf-mini" :class="{ on: wrap }" :title="wrap ? '关闭软换行（改横向滚动）' : '开启软换行（长行自动折行）'" @click="toggleWrap"><Icon name="wrap" :size="13" /></button>
          <button class="pf-mini" title="刷新" @click="reloadFile"><Icon name="refresh" :size="13" /></button>
          <button class="pf-mini" title="在代码阅读器中打开" @click="openInViewer"><Icon name="external" :size="13" /></button>
        </div>
        <div class="pf-code">
          <div v-if="fileLoading" class="pf-note">读取文件…</div>
          <div v-else-if="fileErr" class="pf-note err">{{ fileErr }}</div>
          <template v-else>
            <div v-if="lineTotal > MAX_LINES" class="pf-notice">只显示前 {{ MAX_LINES }} 行 · 点右上 ⤸ 在阅读器中看全部</div>
            <div v-else-if="truncated" class="pf-notice">文件过大，只加载了前 300 KB</div>
            <div class="pf-lines" :class="{ wrap: wrap }">
              <div v-for="(h, i) in lines" :key="i" class="pf-line"><span class="ln">{{ i + 1 }}</span><span class="lc" v-html="h || ' '"></span></div>
            </div>
          </template>
        </div>
      </div>
    </template>

    <div v-else class="pf-none">
      <Icon name="folder-plus" :size="28" />
      <b>还没有工作区</b>
      <p>添加一个文件夹作为工作区，这里会显示它的文件树，AI 也能读写里面的文件。</p>
      <button class="pf-btn" @click="openWsSheet(true)">添加工作区</button>
    </div>
  </div>
</template>

<style scoped>
.pf {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* 树（浏览态占满） */
.pf-tree {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.pf-tree-head {
  flex: none;
  height: 34px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 6px 0 12px;
}
.pf-ws {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pf-ws svg {
  color: var(--txt-faint);
}
.pf-mini {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
  flex: none;
}
.pf-mini:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.pf-mini.on {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
.pf-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 6px 8px;
  scrollbar-width: thin;
}
.pf-node {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding-right: 8px;
  border-radius: 6px;
  text-align: left;
  font-size: 12.5px;
  color: var(--txt-dim);
  font-family: var(--font-mono);
}
.pf-node:hover:not(:disabled) {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
.pf-node.cut {
  color: var(--txt-faint);
  font-style: italic;
}
.pf-node .chev {
  color: var(--txt-faint);
  transition: transform 0.15s;
}
.pf-node .chev.open {
  transform: rotate(90deg);
}
.pf-node .dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 2px;
  margin: 0 2px;
}
.pf-node .n {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 预览（阅读态占满） */
.pf-view {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--panel);
}
.pf-view-head {
  flex: none;
  height: 34px;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 6px 0 8px;
  border-bottom: 1px solid var(--line);
  color: var(--txt-dim);
}
.pf-view-head .dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 2px;
}
.pf-name {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
}
.pf-meta {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-faint);
  font-family: var(--font-ui);
}
.pf-code {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: auto;
  position: relative;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 18px;
}
.pf-notice {
  position: sticky;
  top: 0;
  z-index: 2;
  padding: 5px 12px;
  font-size: 10.5px;
  font-family: var(--font-ui);
  color: #e2c08d;
  background: var(--panel);
  border-bottom: 1px solid var(--line);
}
.pf-lines {
  padding: 6px 0 12px;
  min-width: max-content;
}
/* 软换行模式：窄面板默认，长行自动折行，永不出横向滚动条 */
.pf-lines.wrap {
  min-width: 0;
}
.pf-lines.wrap .pf-line {
  height: auto;
  min-height: 18px;
  white-space: normal;
}
.pf-lines.wrap .lc {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.pf-line {
  display: flex;
  height: 18px;
  white-space: pre;
}
.pf-line:hover {
  background: rgba(var(--w-rgb), 0.05);
}
.ln {
  flex: none;
  width: 40px;
  padding-right: 12px;
  text-align: right;
  color: var(--txt-faint);
  opacity: 0.7;
  user-select: none;
  font-variant-numeric: tabular-nums;
  position: sticky;
  left: 0;
  background: var(--panel);
}
.lc {
  flex: 1;
  min-width: 0;
  padding-right: 16px;
  color: var(--txt);
}

.pf-note {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 18px 14px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--txt-faint);
  font-family: var(--font-ui);
  text-align: center;
}
.pf-note.err {
  color: var(--danger);
}

/* 无工作区 */
.pf-none {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  color: var(--txt-faint);
}
.pf-none b {
  font-size: 14px;
  color: var(--txt);
}
.pf-none p {
  font-size: 12.5px;
  line-height: 1.6;
  max-width: 260px;
}
.pf-btn {
  margin-top: 8px;
  height: 32px;
  padding: 0 16px;
  border-radius: var(--radius);
  background: var(--accent);
  color: #fff;
  font-size: 13px;
  font-weight: 600;
}
.pf-btn:hover {
  filter: brightness(1.08);
}
</style>
