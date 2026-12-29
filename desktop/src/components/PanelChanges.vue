<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, ref } from 'vue'
import { activeConv, state, ui, toast } from '../lib/state'
import { openCodeViewer, openWsSheet, revertWsFile } from '../lib/api'
import { setPanelTab } from '../lib/shell'
import Icon from './Icon.vue'
import FileIcon from './FileIcon.vue'
import { diffLineNumbers, highlightDiffLines, isDiffGapRow } from '../lib/codePreview'

/** 右面板「变更」页：本对话里 AI 读 / 写过的工作区文件（Kimi Code 式：M/R 徽章 + 列表/树形切换） */

interface Change {
  path: string
  written: boolean
  touches: number
  last: number
}

const changes = computed<Change[]>(() => {
  const c = activeConv()
  const map = new Map<string, Change>()
  if (!c) return []
  for (const m of c.messages) {
    if (!m.wsFiles?.length) continue
    for (const f of m.wsFiles) {
      const cur = map.get(f.path)
      if (cur) {
        cur.touches++
        if (f.written) cur.written = true
      } else {
        map.set(f.path, { path: f.path, written: !!f.written, touches: 1, last: m.ts || 0 })
      }
    }
  }
  return [...map.values()].sort((a, b) => b.last - a.last)
})

const written = computed(() => changes.value.filter((c) => c.written).length)
/* 改动总计数（Kimi Code 右栏「改动 +462 -1032」同款）：每个文件取最后一次写入的统计求和 */
const totals = computed(() => {
  const c = activeConv()
  let a = 0
  let r = 0
  if (!c) return { a, r }
  const seen = new Map<string, { added?: number; removed?: number }>()
  for (const m of c.messages) for (const f of m.wsFiles || []) if (f.written) seen.set(f.path, f)
  for (const f of seen.values()) {
    a += f.added || 0
    r += f.removed || 0
  }
  return { a, r }
})
const ws = computed(() => {
  const c = activeConv()
  return (c?.ws && state.workspaces.find((w) => w.id === c.ws)) || null
})

/* ---------------- 列表 / 树形（Kimi Code 式） ---------------- */
const viewMode = ref<'list' | 'tree'>('list')
type ChangeNode = { name: string; path: string; children: ChangeNode[]; file?: Change }
const collapsed = ref(new Set<string>())
function toggleDir(p: string) {
  const s = new Set(collapsed.value)
  if (s.has(p)) s.delete(p)
  else s.add(p)
  collapsed.value = s
}
const tree = computed<ChangeNode[]>(() => {
  const root: ChangeNode = { name: '', path: '', children: [] }
  for (const c of changes.value) {
    const parts = c.path.split('/')
    let cur = root
    parts.forEach((p, i) => {
      if (i === parts.length - 1) {
        cur.children.push({ name: p, path: c.path, children: [], file: c })
        return
      }
      const dirPath = parts.slice(0, i + 1).join('/')
      let nxt = cur.children.find((n) => !n.file && n.path === dirPath)
      if (!nxt) {
        nxt = { name: p, path: dirPath, children: [] }
        cur.children.push(nxt)
      }
      cur = nxt
    })
  }
  const sortRec = (n: ChangeNode) => {
    n.children.sort((a, b) => (a.file ? 1 : 0) - (b.file ? 1 : 0) || a.name.localeCompare(b.name))
    n.children.forEach(sortRec)
  }
  sortRec(root)
  return root.children
})
const flatRows = computed(() => {
  const rows: { depth: number; node: ChangeNode }[] = []
  const walk = (nodes: ChangeNode[], depth: number) => {
    for (const n of nodes) {
      rows.push({ depth, node: n })
      if (!n.file && !collapsed.value.has(n.path)) walk(n.children, depth + 1)
    }
  }
  walk(tree.value, 0)
  return rows
})

/* 点文件：修改过的 → 右面板内直接展开改动 diff（Kimi Code 式，不跳代码编辑器）；
   只读过的没有 diff 可看，才进代码阅读器 */
function open(c: Change) {
  if (!ws.value) return
  if (!c.written) {
    void openCodeViewer(ws.value.id, c.path, true)
    return
  }
  const conv = activeConv()
  let entry: { diff?: { t: string; s: string }[]; added?: number; removed?: number; diffTruncated?: boolean } | undefined
  for (let i = (conv?.messages.length || 0) - 1; i >= 0; i--) {
    const f = conv!.messages[i].wsFiles?.find((x) => x.path === c.path && x.written)
    if (f) {
      entry = f
      break
    }
  }
  ;(ui as any).changeView = {
    wsId: ws.value.id,
    path: c.path,
    diff: entry?.diff || [],
    added: entry?.added,
    removed: entry?.removed,
    truncated: entry?.diffTruncated,
  }
}
function goFiles() {
  setPanelTab('files')
}

const hasWs = computed(() => !!ws.value)

/* 「本轮改动」diff 视图：消息区文件卡点击后注入（Kimi Code 式右栏 diff） */
const view = computed(() => (ui as any).changeView as null | { wsId: string; path: string; diff: { t: string; s: string; a?: number; b?: number }[]; added?: number; removed?: number; truncated?: boolean })
const viewDiffHtml = computed(() => highlightDiffLines(view.value?.diff || [], view.value?.path || ''))
const viewLineNos = computed(() => diffLineNumbers(view.value?.diff || []))
function closeView() {
  ;(ui as any).changeView = null
}
function openFullFromView() {
  const v = view.value
  if (!v) return
  void openCodeViewer(v.wsId, v.path, true)
}
/* 撤销这次改动（Kimi Code 的 rewind 同款）：从服务端备份栈还原到改动前 */
const reverting = ref(false)
async function revertView() {
  const v = view.value
  if (!v || reverting.value) return
  reverting.value = true
  try {
    const r = await revertWsFile(v.wsId, v.path)
    toast(t('已还原 {name}（还剩 {n} 份备份可继续撤销）', { name: v.path.split('/').pop() || '', n: String(r.left) }))
    closeView()
  } catch (e: any) {
    toast(e?.message || t('还原失败'))
  } finally {
    reverting.value = false
  }
}
const wsRemoved = computed(() => !!activeConv()?.ws && !ws.value)

/* diff 行内批注（Codex 式）：hover 一行点 +，写下反馈后预填进输入框发给 AI。
 * 行号按「新文件」口径：+ 和上下文行递增，- 行不递增。 */
const annotateIdx = ref(-1)
const annotateText = ref('')
function lineNo(idx: number): number {
  for (let i = idx; i >= 0; i--) {
    const n = viewLineNos.value[i]
    if (n !== '' && n != null) return n
  }
  return 1
}
function rowNewNo(idx: number): number | '' {
  return viewLineNos.value[idx] ?? ''
}
function openAnnotate(idx: number) {
  annotateIdx.value = annotateIdx.value === idx ? -1 : idx
  annotateText.value = ''
}
function sendAnnotate(idx: number) {
  const why = annotateText.value.trim()
  const v = view.value
  if (!why || !v) return
  const no = lineNo(idx)
  const ln = v.diff[idx]
  const snippet = (ln?.s || '').trim().slice(0, 120)
  state.prefill = {
    text: t('请按我对 {path} 第 {no} 行的批注修改：{why}{snippet}。改动范围尽量小，改完跑验证。', { path: v.path, no: String(no), why, snippet: snippet ? t('\n（这一行现在是：{snippet}）', { snippet }) : '' }),
    seq: Date.now(),
  }
  annotateIdx.value = -1
  toast(t('批注已填进输入框，确认措辞后发送'))
}
</script>

<template>
  <div class="pc">
    <!-- 本轮改动 diff 视图（点消息区文件卡进入） -->
    <template v-if="view">
      <div class="pcv-head">
        <button class="pcv-back" @click="closeView">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
        </button>
        <FileIcon :name="view.path" :size="15" class="pcv-fico" />
        <span class="pcv-path" :title="view.path">{{ view.path }}</span>
        <span v-if="view.added != null || view.removed != null" class="pcv-diff">
          <i v-if="view.added" class="d-add">+{{ view.added }}</i><i v-if="view.removed" class="d-rem">-{{ view.removed }}</i>
        </span>
        <button class="pcv-full" :disabled="reverting" :title="t('撤销这次改动（还原到改动前）')" @click="revertView">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10h11a5 5 0 0 1 0 10h-3" /><path d="M8 6l-4 4 4 4" /></svg>
        </button>
        <button class="pcv-full" :title="t('全屏查看当前文件')" @click="openFullFromView">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" /></svg>
        </button>
      </div>
      <div v-if="view.diff && view.diff.length" class="pcv-lines code-surface">
        <template v-for="(ln, i) in view.diff" :key="i">
          <div v-if="isDiffGapRow(ln)" class="pcv-gap" aria-hidden="true"><span>···</span></div>
          <div v-else class="dl-wrap">
            <div class="dl" :class="{ add: ln.t === '+', del: ln.t === '-', ctx: ln.t === ' ' }">
              <span class="dl-gutter"><span class="dl-no">{{ rowNewNo(i) }}</span><span class="dl-sign">{{ ln.t === ' ' ? '' : ln.t }}</span></span>
              <span class="dl-txt" v-html="viewDiffHtml[i] || ' '"></span>
              <button
                v-if="ln.t !== '-'"
                class="dl-anno-btn"
                :class="{ on: annotateIdx === i }"
                :title="t('批注这一行，反馈发给 AI')"
                @click="openAnnotate(i)"
              >+</button>
            </div>
            <div v-if="annotateIdx === i" class="dl-anno">
              <input
                v-model="annotateText"
                type="text"
                :placeholder="t('第 {n} 行要怎么改？', { n: String(lineNo(i)) })"
                @keydown.enter.prevent="sendAnnotate(i)"
                @keydown.esc.prevent="annotateIdx = -1"
              />
              <button :disabled="!annotateText.trim()" @click="sendAnnotate(i)">{{ t('发送批注') }}</button>
            </div>
          </div>
        </template>
        <div v-if="view.truncated" class="dl more">{{ t('… 改动超过 1000 行已截断，点右上角图标看完整文件') }}</div>
      </div>
      <div v-else class="pcv-none">{{ t('这次写入没有留下行级 diff（可能是新文件或未记录），点右上角看完整文件。') }}</div>
    </template>
    <template v-else-if="wsRemoved">
      <div class="pc-none">
        <Icon name="folder" :size="28" />
        <b>{{ t('这个对话绑定的工作区已被移除') }}</b>
        <p>{{ t('在输入框下方点「工作区」重新绑定一个文件夹，AI 读写过的文件会按轮次列在这里。') }}</p>
        <button class="pc-btn" @click="openWsSheet(true)">{{ t('重新绑定') }}</button>
      </div>
    </template>
    <template v-else-if="!hasWs">
      <div class="pc-none">
        <Icon name="folder-plus" :size="28" />
        <b>{{ t('这个对话没有绑定工作区') }}</b>
        <p>{{ t('在输入框下方点「工作区」绑定一个文件夹，AI 读写过的文件会按轮次列在这里。') }}</p>
        <button class="pc-btn" @click="openWsSheet(true)">{{ t('绑定工作区') }}</button>
      </div>
    </template>
    <template v-else-if="!changes.length">
      <div class="pc-none">
        <Icon name="diff" :size="28" />
        <b>{{ t('还没有文件变更') }}</b>
        <p>{{ t('让 AI 读取或修改') }} <b class="ws">{{ ws?.name }}</b> {{ t('里的文件后，这里会列出每个文件的读 / 写记录。') }}</p>
        <button class="pc-btn ghost" @click="goFiles">{{ t('浏览工作区文件') }}</button>
      </div>
    </template>
    <template v-else>
      <div class="pc-sum">
        <Icon name="folder" :size="14" class="pc-wsico" />
        <b class="pc-wsname" :title="ws?.path">{{ ws?.name }}</b>
        <span class="pc-n">{{ written ? t('{n} 个文件 · {m} 个被修改', { n: String(changes.length), m: String(written) }) : t('{n} 个文件', { n: String(changes.length) }) }}</span>
        <span v-if="totals.a || totals.r" class="pc-total" :title="t('累计改动行数')"><i v-if="totals.a" class="d-add">+{{ totals.a }}</i><i v-if="totals.r" class="d-rem">-{{ totals.r }}</i></span>
        <div class="pc-mode">
          <button :class="{ on: viewMode === 'list' }" :title="t('列表')" @click="viewMode = 'list'">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01" /></svg>
          </button>
          <button :class="{ on: viewMode === 'tree' }" :title="t('树形')" @click="viewMode = 'tree'">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4v13a2 2 0 0 0 2 2h13" /><path d="M4 9h4M8 15h6" /></svg>
          </button>
        </div>
      </div>
      <div v-if="viewMode === 'list'" class="pc-list">
        <button v-for="c in changes" :key="c.path" class="pc-row" @click="open(c)">
          <span class="badge" :class="c.written ? 'm' : 'r'" :title="c.written ? t('被修改') : t('被读取')">{{ c.written ? 'M' : 'R' }}</span>
          <span class="path" :title="c.path">{{ c.path }}</span>
          <span class="meta">{{ c.touches > 1 ? `×${c.touches}` : '' }}</span>
        </button>
      </div>
      <div v-else class="pc-list">
        <template v-for="row in flatRows" :key="row.node.path">
          <button
            v-if="!row.node.file"
            class="pc-row dir"
            :style="{ paddingLeft: 8 + row.depth * 14 + 'px' }"
            @click="toggleDir(row.node.path)"
          >
            <Icon name="chevron-right" :size="11" class="dir-chev" :class="{ open: !collapsed.has(row.node.path) }" />
            <Icon name="folder" :size="13" class="dir-ico" />
            <span class="path">{{ row.node.name }}</span>
          </button>
          <button v-else class="pc-row" :style="{ paddingLeft: 8 + row.depth * 14 + 'px' }" @click="open(row.node.file)">
            <span class="badge" :class="row.node.file.written ? 'm' : 'r'" :title="row.node.file.written ? t('被修改') : t('被读取')">{{ row.node.file.written ? 'M' : 'R' }}</span>
            <span class="path" :title="row.node.path">{{ row.node.name }}</span>
            <span class="meta">{{ row.node.file.touches > 1 ? `×${row.node.file.touches}` : '' }}</span>
          </button>
        </template>
      </div>
      <p class="pc-tip">{{ t('写入前都经过确认卡批准；点文件可在阅读器里查看当前内容。') }}</p>
    </template>
  </div>
</template>

<style scoped>
/* 本轮改动 diff 视图 */
.pcv-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--code-border, var(--line));
  background: var(--code-bg-head, var(--panel));
}
.pcv-fico { flex: none; }
.pcv-back {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  color: var(--txt-dim);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.pcv-back:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.pcv-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0;
  color: var(--txt);
}
.pcv-diff {
  flex: none;
  display: inline-flex;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
}
.pcv-diff i {
  padding: 1px 5px;
  border-radius: 4px;
}
.pcv-diff .d-add {
  color: var(--diff-add);
  background: rgba(63, 185, 80, 0.1);
  font-style: normal;
}
.pcv-diff .d-rem {
  color: var(--diff-del);
  background: rgba(248, 81, 73, 0.1);
  font-style: normal;
}
.pcv-full {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  color: var(--txt-dim);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.pcv-full:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.pcv-lines {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 6px 0 10px;
  background: var(--code-bg);
  font-size: 12px;
  line-height: 21px;
  scrollbar-width: thin;
  scrollbar-color: rgba(128, 136, 150, 0.32) transparent;
}
.pcv-lines::-webkit-scrollbar { width: 8px; height: 8px; }
.pcv-lines::-webkit-scrollbar-track { background: transparent; }
.pcv-lines::-webkit-scrollbar-thumb {
  background: rgba(128, 136, 150, 0.28);
  border: 2px solid transparent;
  border-radius: 6px;
  background-clip: content-box;
}
.pcv-lines::-webkit-scrollbar-thumb:hover { background: rgba(128, 136, 150, 0.48); border: 2px solid transparent; background-clip: content-box; }

/* 上下文省略段：独立于代码行，绝不占新文件行号 */
.pcv-gap {
  position: sticky;
  left: 0;
  display: flex;
  align-items: center;
  width: 100%;
  min-width: 260px;
  height: 24px;
  margin: 3px 0;
  background: var(--code-bg);
  color: var(--code-no);
  font-family: var(--font-ui);
  font-size: 11px;
  letter-spacing: 2px;
  user-select: none;
}
.pcv-gap::before,
.pcv-gap::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--code-border);
}
.pcv-gap span { padding: 0 10px; line-height: 1; letter-spacing: 1px; }

.dl-wrap { position: relative; width: max-content; min-width: 100%; }
.dl-anno-btn {
  position: absolute; right: 8px; top: 2px; z-index: 3;
  width: 20px; height: 17px;
  border: 1px solid var(--line); border-radius: 4px; background: var(--surface);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
  color: var(--txt-faint); font-size: 12px; line-height: 1; cursor: pointer; opacity: 0;
}
.dl-wrap:hover .dl-anno-btn, .dl-anno-btn.on { opacity: 1; }
.dl-anno-btn:hover, .dl-anno-btn.on { color: var(--accent); border-color: var(--accent); }
.dl-anno {
  display: flex; gap: 6px; padding: 5px 10px 7px 54px; background: rgba(var(--accent-rgb), 0.06);
}
.dl-anno input {
  flex: 1; min-width: 0; padding: 4px 7px; border: 1px solid var(--line); border-radius: 5px;
  background: var(--surface); color: var(--txt); font-family: var(--font-ui); font-size: 11.5px; outline: none;
}
.dl-anno input:focus { border-color: var(--accent); }
.dl-anno button {
  flex: none; padding: 0 8px; border: 1px solid var(--accent); border-radius: 5px;
  background: rgba(var(--accent-rgb), 0.12); color: var(--accent-text); font-family: var(--font-ui); font-size: 10.5px; cursor: pointer;
}
.dl-anno button:disabled { opacity: 0.45; cursor: default; }

.pcv-lines .dl {
  --row-bg: var(--code-bg);
  display: flex;
  align-items: stretch;
  width: 100%;
  min-height: 21px;
  border-left: 2px solid transparent;
  font-size: 12px;
  line-height: 21px;
  white-space: pre;
  background: var(--row-bg);
}
.pcv-lines .dl-gutter {
  position: sticky;
  left: 0;
  z-index: 2;
  flex: none;
  display: flex;
  width: 52px;
  background: var(--row-bg);
  user-select: none;
}
.pcv-lines .dl-no {
  flex: none;
  width: 35px;
  padding-right: 7px;
  text-align: right;
  font-size: 11px;
  line-height: 21px;
  color: var(--code-no);
  font-variant-numeric: tabular-nums;
}
.pcv-lines .dl-sign {
  flex: none;
  width: 17px;
  text-align: center;
  font-size: 11px;
  line-height: 21px;
  opacity: 0.85;
  user-select: none;
}
.pcv-lines .dl-txt {
  flex: 1 0 auto;
  min-width: 0;
  padding-right: 28px;
  color: inherit;
  white-space: pre;
  user-select: text;
}
.pcv-lines .dl.add {
  --row-bg: var(--code-add-bg);
  border-left-color: rgba(63, 185, 80, 0.68);
  color: var(--code-text);
}
.pcv-lines .dl.add .dl-no { color: #63a379; }
.pcv-lines .dl.add .dl-sign { color: var(--diff-add); opacity: 1; }
.pcv-lines .dl.del {
  --row-bg: var(--code-del-bg);
  border-left-color: rgba(248, 81, 73, 0.65);
  color: var(--code-text);
}
.pcv-lines .dl.del .dl-no { color: #b97878; }
.pcv-lines .dl.del .dl-sign { color: var(--diff-del); opacity: 1; }
.pcv-lines .dl.ctx {
  color: var(--code-dim);
}
.pcv-lines .dl.more {
  color: var(--code-dim);
  font-family: var(--font-ui);
  padding: 8px 14px;
  white-space: normal;
}
.pcv-none {
  padding: 26px 16px;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--txt-faint);
}

.pc {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.pc-sum {
  flex: none;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 10px 12px 8px;
  font-size: 12px;
  color: var(--txt-dim);
}
.pc-wsico {
  flex: none;
  color: var(--txt-faint);
}
.pc-wsname {
  flex: none;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt);
  font-weight: 600;
}
.pc-n {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt-faint);
}
/* 累计改动计数（Kimi Code 右栏「改动 +462 -1032」同款） */
.pc-total {
  flex: none;
  display: inline-flex;
  gap: 5px;
  font-family: var(--font-mono);
  font-size: 11px;
}
.pc-total .d-add {
  color: var(--diff-add);
  font-style: normal;
}
.pc-total .d-rem {
  color: var(--diff-del);
  font-style: normal;
}
/* 列表 / 树形切换（Kimi Code 式分段小按钮） */
.pc-mode {
  flex: none;
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.pc-mode button {
  width: 24px;
  height: 20px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
}
.pc-mode button:hover {
  color: var(--txt);
}
.pc-mode button.on {
  background: var(--surface-3);
  color: var(--txt);
}
.pc-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.pc-row {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 8px;
  border-radius: 8px;
  text-align: left;
  color: var(--txt-dim);
}
.pc-row:hover {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
/* 状态徽章：M = 被修改（琥珀），R = 被读取（中性），Kimi Code 式单字母小方块 */
.badge {
  flex: none;
  width: 17px;
  height: 17px;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 700;
  line-height: 17px;
  text-align: center;
}
.badge.m {
  background: rgba(210, 153, 34, 0.18);
  color: #d29922;
}
.badge.r {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt-faint);
}
.pc-row.dir {
  color: var(--txt);
  font-weight: 500;
}
.dir-chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.15s var(--ease);
}
.dir-chev.open {
  transform: rotate(90deg);
}
.dir-ico {
  flex: none;
  color: var(--txt-faint);
}
.path {
  flex: 1;
  min-width: 0;
  font-family: var(--font-ui);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt);
}
.pc-row.dir .path {
  font-family: inherit;
  color: var(--txt-dim);
}
.meta {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.pc-tip {
  flex: none;
  padding: 10px 14px 14px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--txt-faint);
  border-top: 1px solid var(--line);
}

.pc-none {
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
.pc-none b {
  font-size: 14px;
  color: var(--txt);
}
.pc-none p {
  font-size: 12.5px;
  line-height: 1.6;
  max-width: 260px;
}
.pc-none p b.ws {
  color: var(--txt-dim);
}
.pc-btn {
  margin-top: 8px;
  height: 32px;
  padding: 0 16px;
  border-radius: var(--radius);
  background: var(--accent);
  color: #fff;
  font-size: 13px;
  font-weight: 600;
}
.pc-btn.ghost {
  background: var(--surface);
  border: 1px solid var(--border-strong);
  color: var(--txt);
}
.pc-btn:hover {
  filter: brightness(1.08);
}
.pc-btn.ghost:hover {
  background: var(--surface-2);
  filter: none;
}
</style>
