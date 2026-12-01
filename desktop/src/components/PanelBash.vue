<script setup lang="ts">
import { computed } from 'vue'
import { ui } from '../lib/state'

/**
 * 右面板「终端」页：本轮后台 Bash 执行的命令列表（图3 式），
 * 每行可展开看命令原文 + 输出 + 退出码（图4 式）。
 */
const logs = computed(() => [...((ui as any).bashLogs as { label: string; cmd?: string; out?: string; exit?: number; ts: number }[])].reverse())

function fmtExit(e?: number) {
  return e == null ? '' : e === 0 ? '✓' : `✗ ${e}`
}
</script>

<template>
  <div class="bt">
    <div v-if="!logs.length" class="bt-none">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="3" /><path d="M6 9l4 4-4 4" /><path d="M12 17h6" /></svg>
      <b>还没有执行过命令</b>
      <p>让 AI 在工作区里运行命令后，这里会逐条列出命令和输出，点行展开看结果。</p>
    </div>
    <div v-else class="bt-list">
      <details v-for="(l, i) in logs" :key="l.ts + '-' + i" class="bt-row">
        <summary>
          <span class="bt-dot" :class="{ ok: l.exit === 0, bad: l.exit != null && l.exit !== 0 }">
            <svg v-if="l.exit === 0" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
            <svg v-else width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </span>
          <span class="bt-cmd" :title="l.cmd || l.label">{{ l.cmd || l.label }}</span>
          <span v-if="l.exit != null && l.exit !== 0" class="bt-exit bad">退出码 {{ l.exit }}</span>
          <svg class="bt-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
        </summary>
        <div class="bt-body">
          <div v-if="l.cmd" class="bt-block">
            <div class="bt-cap">命令</div>
            <pre class="bt-pre">{{ l.cmd }}</pre>
          </div>
          <div class="bt-block">
            <div class="bt-cap">输出 · {{ fmtExit(l.exit) || '无退出码' }}</div>
            <pre class="bt-pre">{{ l.out || '（无输出）' }}</pre>
          </div>
        </div>
      </details>
    </div>
  </div>
</template>

<style scoped>
.bt {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}
.bt-none {
  margin: auto;
  padding: 30px 20px;
  text-align: center;
  color: var(--txt-faint);
}
.bt-none b {
  display: block;
  margin: 10px 0 6px;
  color: var(--txt-dim);
  font-size: 13px;
}
.bt-none p {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
}
.bt-list {
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.bt-row {
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
}
.bt-row summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.bt-row summary::-webkit-details-marker {
  display: none;
}
.bt-dot {
  flex: none;
  width: 17px;
  height: 17px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt-faint);
}
.bt-dot.ok {
  background: rgba(63, 185, 80, 0.15);
  color: var(--diff-add);
}
.bt-dot.bad {
  background: rgba(248, 81, 73, 0.15);
  color: var(--diff-del);
}
.bt-cmd {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--txt-dim);
  direction: rtl;
  text-align: left;
}
.bt-row[open] .bt-cmd {
  color: var(--txt);
}
.bt-exit.bad {
  flex: none;
  font-size: 10.5px;
  color: var(--diff-del);
}
.bt-chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.15s var(--ease);
}
.bt-row[open] .bt-chev {
  transform: rotate(90deg);
}
.bt-body {
  border-top: 1px solid var(--line);
  padding: 8px 10px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bt-cap {
  font-size: 10.5px;
  color: var(--txt-faint);
  margin-bottom: 4px;
}
.bt-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: #0b0b0d;
  border: 1px solid var(--line);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 300px;
  overflow: auto;
  color: #c9d1d9;
  user-select: text;
  cursor: auto;
}
</style>
