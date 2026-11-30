<script setup lang="ts">
import { computed } from 'vue'
import { activeConv, state, ui } from '../lib/state'
import { openCodeViewer, openWsSheet } from '../lib/api'
import { shell } from '../lib/shell'
import Icon from './Icon.vue'

/** 右面板「变更」页：本对话里 AI 读 / 写过的工作区文件（ZCode 式「文件变更」反馈） */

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
const ws = computed(() => {
  const c = activeConv()
  return (c?.ws && state.workspaces.find((w) => w.id === c.ws)) || null
})

/* 点文件 → 现有代码阅读器（全屏、带文件树） */
function open(c: Change) {
  if (!ws.value) return
  void openCodeViewer(ws.value.id, c.path, true)
}
function goFiles() {
  shell.tab = 'files'
}

const hasWs = computed(() => !!ws.value)

/* 「本轮改动」diff 视图：消息区文件卡点击后注入（Kimi Code 式右栏 diff） */
const view = computed(() => (ui as any).changeView as null | { wsId: string; path: string; diff: { t: string; s: string }[]; added?: number; removed?: number; truncated?: boolean })
function closeView() {
  ;(ui as any).changeView = null
}
function openFullFromView() {
  const v = view.value
  if (!v) return
  void openCodeViewer(v.wsId, v.path, true)
}
const wsRemoved = computed(() => !!activeConv()?.ws && !ws.value)
</script>

<template>
  <div class="pc">
    <!-- 本轮改动 diff 视图（点消息区文件卡进入） -->
    <template v-if="view">
      <div class="pcv-head">
        <button class="pcv-back" @click="closeView">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
        </button>
        <span class="pcv-path" :title="view.path">{{ view.path }}</span>
        <span v-if="view.added != null || view.removed != null" class="pcv-diff">
          <i v-if="view.added" class="d-add">+{{ view.added }}</i><i v-if="view.removed" class="d-rem">-{{ view.removed }}</i>
        </span>
        <button class="pcv-full" title="全屏查看当前文件" @click="openFullFromView">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" /></svg>
        </button>
      </div>
      <div v-if="view.diff && view.diff.length" class="pcv-lines">
        <div v-for="(ln, i) in view.diff" :key="i" class="dl" :class="{ add: ln.t === '+', del: ln.t === '-', ctx: ln.t === ' ' }">
          <span class="dl-sign">{{ ln.t }}</span><span class="dl-txt">{{ ln.s || ' ' }}</span>
        </div>
        <div v-if="view.truncated" class="dl more">… 改动超过 240 行已截断，点右上角图标看完整文件</div>
      </div>
      <div v-else class="pcv-none">这次写入没有留下行级 diff（可能是新文件或未记录），点右上角看完整文件。</div>
    </template>
    <template v-else-if="wsRemoved">
      <div class="pc-none">
        <Icon name="folder" :size="28" />
        <b>这个对话绑定的工作区已被移除</b>
        <p>在输入框下方点「工作区」重新绑定一个文件夹，AI 读写过的文件会按轮次列在这里。</p>
        <button class="pc-btn" @click="openWsSheet(true)">重新绑定</button>
      </div>
    </template>
    <template v-else-if="!hasWs">
      <div class="pc-none">
        <Icon name="folder-plus" :size="28" />
        <b>这个对话没有绑定工作区</b>
        <p>在输入框下方点「工作区」绑定一个文件夹，AI 读写过的文件会按轮次列在这里。</p>
        <button class="pc-btn" @click="openWsSheet(true)">绑定工作区</button>
      </div>
    </template>
    <template v-else-if="!changes.length">
      <div class="pc-none">
        <Icon name="diff" :size="28" />
        <b>还没有文件变更</b>
        <p>让 AI 读取或修改 <b class="ws">{{ ws?.name }}</b> 里的文件后，这里会列出每个文件的读 / 写记录。</p>
        <button class="pc-btn ghost" @click="goFiles">浏览工作区文件</button>
      </div>
    </template>
    <template v-else>
      <div class="pc-sum">
        <span><b>{{ changes.length }}</b> 个文件</span>
        <span v-if="written"><b>{{ written }}</b> 个被修改</span>
        <span v-if="ws" class="pc-ws" :title="ws.path"><Icon name="folder" :size="12" />{{ ws.name }}</span>
      </div>
      <div class="pc-list">
        <button v-for="c in changes" :key="c.path" class="pc-row" @click="open(c)">
          <span class="badge" :class="{ w: c.written }">{{ c.written ? '改' : '读' }}</span>
          <span class="path" :title="c.path">
            <small v-if="c.path.includes('/')">{{ c.path.split('/').slice(0, -1).join('/') }}/</small>{{ c.path.split('/').pop() }}
          </span>
          <span class="meta">{{ c.touches > 1 ? `×${c.touches}` : '' }}</span>
          <Icon name="chevron-right" :size="12" class="go" />
        </button>
      </div>
      <p class="pc-tip">写入前都经过确认卡批准；点文件可在阅读器里查看当前内容。</p>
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
  padding: 9px 10px;
  border-bottom: 1px solid var(--line);
}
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
  color: var(--txt);
}
.pcv-diff {
  flex: none;
  display: inline-flex;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
}
.pcv-diff .d-add {
  color: #7ec699;
  font-style: normal;
}
.pcv-diff .d-rem {
  color: #e06c75;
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
  padding: 6px 0;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
}
.pcv-lines .dl {
  display: flex;
  padding: 0 10px;
  white-space: pre;
}
.pcv-lines .dl-sign {
  flex: none;
  width: 14px;
  opacity: 0.7;
  user-select: none;
}
.pcv-lines .dl-txt {
  min-width: 0;
}
.pcv-lines .dl.add {
  background: rgba(126, 198, 153, 0.13);
  color: #a7d8bc;
}
.pcv-lines .dl.add .dl-sign {
  color: #7ec699;
}
.pcv-lines .dl.del {
  background: rgba(224, 108, 117, 0.12);
  color: #e5a9ae;
}
.pcv-lines .dl.del .dl-sign {
  color: #e06c75;
}
.pcv-lines .dl.ctx {
  color: var(--txt-faint);
}
.pcv-lines .dl.more {
  color: var(--txt-faint);
  padding-top: 5px;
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
  gap: 12px;
  padding: 10px 14px 8px;
  font-size: 12px;
  color: var(--txt-dim);
}
.pc-sum b {
  color: var(--txt);
  font-weight: 600;
}
.pc-ws {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt-faint);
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
  height: 32px;
  padding: 0 8px;
  border-radius: 8px;
  text-align: left;
  color: var(--txt-dim);
}
.pc-row:hover {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
.badge {
  flex: none;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  font-size: 10.5px;
  line-height: 18px;
  text-align: center;
  background: rgba(var(--accent-rgb), 0.16);
  color: var(--accent-text);
  font-weight: 600;
}
.badge.w {
  background: rgba(209, 154, 102, 0.22);
  color: #d19a66;
}
.path {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
  color: var(--txt);
}
.path small {
  color: var(--txt-faint);
  font-size: 11px;
}
.meta {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.go {
  flex: none;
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
