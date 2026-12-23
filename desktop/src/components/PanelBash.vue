<script setup lang="ts">
import { t } from '../lib/i18n'
import { localizeToolLabel } from '../lib/toolLabel'
import { computed, onMounted } from 'vue'
import { ui } from '../lib/state'
import { refreshBtasks } from '../lib/btasks'
import UiSpinner from './ui/UiSpinner.vue'

/**
 * 右面板「终端」页：
 *  - 上半：后台任务（Kimi Code「后台 Bash」式）——运行中带转圈和实时秒数，
 *    完成 ✓ / 失败 ✗，点行展开看输出尾部；
 *  - 下半：本轮前台命令列表，每行可展开看命令原文 + 输出 + 退出码。
 */
const logs = computed(() => [...((ui as any).bashLogs as { label: string; cmd?: string; out?: string; exit?: number; ts: number }[])].reverse())
const btasks = computed(() => (ui as any).btasks as { id: string; cmd: string; done: boolean; exit: number | null; ts: number; secs: number | null; out_tail: string }[])
const running = computed(() => btasks.value.filter((t) => !t.done).length)

onMounted(() => {
  void refreshBtasks()
})

function fmtSecs(bt: { done: boolean; secs: number | null; ts: number }) {
  if (bt.done) return ''
  const s = bt.secs ?? Math.max(0, Math.round(Date.now() / 1000 - bt.ts / 1000))
  return s < 60 ? t('{n} 秒', { n: String(s) }) : t('{m} 分 {s}', { m: String(Math.floor(s / 60)), s: s % 60 ? t('{n} 秒', { n: String(s % 60) }) : '' }).trim()
}

function fmtExit(e?: number | null) {
  return e == null ? '' : e === 0 ? '✓' : `✗ ${e}`
}
</script>

<template>
  <div class="bt">
    <div v-if="btasks.length" class="bt-sec">
      <div class="bt-sec-cap">
        <span>{{ t('后台任务') }}</span>
        <em v-if="running" class="bt-run-badge">{{ running }} {{ t('运行中') }}</em>
        <em v-else class="bt-idle-badge">{{ t('全部结束') }}</em>
      </div>
      <details v-for="bt in btasks" :key="'bt-' + bt.id" class="bt-row">
        <summary>
          <span class="bt-dot" :class="{ ok: bt.done && bt.exit === 0, bad: bt.done && bt.exit !== 0, run: !bt.done }">
            <UiSpinner v-if="!bt.done" :size="10" tone="current" />
            <svg v-else-if="bt.exit === 0" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
            <svg v-else width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </span>
          <span class="bt-cmd" :title="bt.cmd">{{ bt.cmd }}</span>
          <span v-if="!bt.done" class="bt-live">{{ fmtSecs(bt) }}</span>
          <span v-else-if="bt.exit != null && bt.exit !== 0" class="bt-exit bad">{{ t('act.exitCode', { code: String(bt.exit) }) }}</span>
          <svg class="bt-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
        </summary>
        <div class="bt-body">
          <div class="bt-block">
            <div class="bt-cap">{{ t('输出') }}{{ bt.done ? '' : t('（至今）') }}</div>
            <pre class="bt-pre">{{ bt.out_tail || t('（暂无输出）') }}</pre>
          </div>
        </div>
      </details>
    </div>
    <div v-if="!logs.length && !btasks.length" class="bt-none">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="3" /><path d="M6 9l4 4-4 4" /><path d="M12 17h6" /></svg>
      <b>{{ t('还没有执行过命令') }}</b>
      <p>{{ t('让 AI 在工作区里运行命令后，这里会逐条列出命令和输出，点行展开看结果。') }}</p>
    </div>
    <div v-else class="bt-list">
      <details v-for="(l, i) in logs" :key="l.ts + '-' + i" class="bt-row">
        <summary>
          <span class="bt-dot" :class="{ ok: l.exit === 0, bad: l.exit != null && l.exit !== 0 }">
            <svg v-if="l.exit === 0" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
            <svg v-else width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </span>
          <span class="bt-cmd" :title="l.cmd || localizeToolLabel(l.label)">{{ l.cmd || localizeToolLabel(l.label) }}</span>
          <span v-if="l.exit != null && l.exit !== 0" class="bt-exit bad">{{ t('act.exitCode', { code: String(l.exit) }) }}</span>
          <svg class="bt-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
        </summary>
        <div class="bt-body">
          <div v-if="l.cmd" class="bt-block">
            <div class="bt-cap">{{ t('命令') }}</div>
            <pre class="bt-pre">{{ l.cmd }}</pre>
          </div>
          <div class="bt-block">
            <div class="bt-cap">{{ t('输出') }} · {{ fmtExit(l.exit) || t('无退出码') }}</div>
            <pre class="bt-pre">{{ l.out || t('act.noOutput') }}</pre>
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
.bt-sec {
  padding: 8px 8px 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.bt-sec-cap {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 4px 6px;
  font-size: 11px;
  color: var(--txt-faint);
}
.bt-sec-cap em {
  font-style: normal;
  font-size: 10.5px;
  padding: 1px 8px;
  border-radius: 99px;
}
.bt-run-badge {
  color: var(--accent);
  background: rgba(var(--w-rgb), 0.1);
}
.bt-idle-badge {
  color: var(--txt-faint);
  background: var(--surface);
  border: 1px solid var(--line);
}
.bt-dot.run {
  color: var(--accent);
}
.bt-live {
  flex: none;
  font-size: 10.5px;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}
.bt-none b {
  display: block;
  margin: 10px 0 6px;
  color: #cdd6e4;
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
  color: #cdd6e4;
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
