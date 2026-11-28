<script setup lang="ts">
import { computed } from 'vue'
import { activeConv, state } from '../lib/state'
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
const wsRemoved = computed(() => !!activeConv()?.ws && !ws.value)
</script>

<template>
  <div class="pc">
    <template v-if="wsRemoved">
      <div class="pc-none">
        <Icon name="folder" :size="28" />
        <b>这个对话绑定的工作区已被移除</b>
        <p>在输入框下方点「工作区」重新绑定一个文件夹，AI 读写过的文件会按轮次列在这里。</p>
        <button class="pc-btn" @click="openWsSheet">重新绑定</button>
      </div>
    </template>
    <template v-else-if="!hasWs">
      <div class="pc-none">
        <Icon name="folder-plus" :size="28" />
        <b>这个对话没有绑定工作区</b>
        <p>在输入框下方点「工作区」绑定一个文件夹，AI 读写过的文件会按轮次列在这里。</p>
        <button class="pc-btn" @click="openWsSheet">绑定工作区</button>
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
