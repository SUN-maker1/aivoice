<script setup lang="ts">
import { t } from '../lib/i18n'
import { localizeServerMessage } from '../lib/serverText'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { loadAgents, retryAgentApi, type AgentRow } from '../lib/api'
import { state, saveStore } from '../lib/state'

/** 所有已配置运营商的模型（去重），给槽位下拉选。空串=跟随主模型。 */
const allModels = computed<string[]>(() => {
  const out: string[] = []
  for (const p of state.providers) for (const m of p.models || []) if (m && !out.includes(m)) out.push(m)
  return out
})
const SLOTS = [1, 2, 3, 4, 5]
const slotsOpen = ref(false)
function setSlotModel(slot: number, model: string) {
  if (model) state.agentModels[String(slot)] = model
  else delete state.agentModels[String(slot)]
  saveStore()
}
function clearSlots() {
  state.agentModels = {}
  saveStore()
}
const assignedCount = computed(() => Object.values(state.agentModels).filter(Boolean).length)

/**
 * 右面板「子代理」页：从胶囊点进来的那一个子任务的详情。
 * 顶部是可切换的子代理列表，下面结构化展示它负责什么、做到哪一步、结论/失败原因。
 * 数据复用 /api/agents，和胶囊同一份，5 秒刷新一次，运行中的过程会跟着长出来。
 */
const props = defineProps<{
  request: { id: string; seq: number } | null
}>()

const rows = ref<AgentRow[]>([])
const selectedId = ref('')
let timer: number | undefined

function role(a: AgentRow) {
  const map: Record<string, string> = { coder: t('实现'), explore: t('摸清'), plan: t('规划'), review: t('审阅') }
  return map[a.role] || a.role || t('子代理')
}
function status(a: AgentRow) {
  if (a.status === 'running') return t('处理中')
  if (a.status === 'done' || a.status === 'complete') return t('完成')
  if (a.status === 'error' || a.status === 'failed') return t('失败')
  if (a.status === 'stopped') return t('已停止')
  if (a.status === 'retried') return t('已重试')
  return a.status || '—'
}
function statusKey(a: AgentRow) {
  if (a.status === 'running') return 'run'
  if (a.status === 'done' || a.status === 'complete') return 'done'
  if (a.status === 'error' || a.status === 'failed') return 'bad'
  return 'idle'
}
function fmtTime(ts: number) {
  if (!ts) return ''
  const d = new Date(ts > 1e12 ? ts : ts * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const current = computed(() => rows.value.find((a) => a.id === selectedId.value) || null)
const failed = computed(() => rows.value.filter((a) => a.status === 'error' || a.status === 'failed').length)

async function poll() {
  try {
    rows.value = await loadAgents()
  } catch {
    /* 后端短暂不可用保留上一帧，别把面板闪成空态 */
  }
}
function select(id: string) {
  selectedId.value = id
}

watch(
  () => props.request?.seq,
  () => {
    const id = props.request?.id
    if (id) selectedId.value = id
    void poll()
  },
  { immediate: true },
)

async function retry(a: AgentRow) {
  const ok = await retryAgentApi(a.id)
  if (ok.ok !== false) await poll()
}

onMounted(() => {
  void poll()
  timer = window.setInterval(poll, 5000)
})
onUnmounted(() => {
  if (timer) window.clearInterval(timer)
})
</script>

<template>
  <div class="pa">
    <!-- 模型分配：给 1~5 号并行槽位各指定一个模型，派子代理时按槽位覆盖 -->
    <div class="pa-assign">
      <button class="pa-assign-head" :aria-expanded="slotsOpen" @click="slotsOpen = !slotsOpen">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.63 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.88l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.63h.02A1.7 1.7 0 0 0 10.06 3.1V3a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 15 4.6a1.7 1.7 0 0 0 1.88-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.37 9v.02A1.7 1.7 0 0 0 20.9 10.06H21a2 2 0 1 1 0 4h-.09A1.7 1.7 0 0 0 19.4 15z"/></svg>
        <span>{{ t('模型分配') }}</span>
        <span v-if="assignedCount" class="pa-assign-n">{{ t('{n} 个槽位已设', { n: String(assignedCount) }) }}</span>
        <svg class="pa-assign-chev" :class="{ open: slotsOpen }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg>
      </button>
      <div v-if="slotsOpen" class="pa-assign-body">
        <p class="pa-assign-tip">{{ t('并行派 5 个子代理时，按槽位 1~5 给它们指定不同模型；留空则跟随主对话模型。你的设定优先于 AI 自己选的。') }}</p>
        <label v-for="s in SLOTS" :key="s" class="pa-slot">
          <span class="pa-slot-n">{{ s }}</span>
          <select
            :value="state.agentModels[String(s)] || ''"
            @change="setSlotModel(s, ($event.target as HTMLSelectElement).value)"
          >
            <option value="">{{ t('跟随主模型') }}</option>
            <option v-for="m in allModels" :key="m" :value="m">{{ m }}</option>
          </select>
        </label>
        <button v-if="assignedCount" class="pa-assign-clear" @click="clearSlots">{{ t('清空全部') }}</button>
      </div>
    </div>

    <div v-if="!rows.length" class="pa-none">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3" /><circle cx="5" cy="17" r="2.5" /><circle cx="19" cy="17" r="2.5" /><path d="M9.5 10.5L6.8 15M14.5 10.5l2.7 4.5" /></svg>
      <b>{{ t('还没有子代理任务') }}</b>
      <p>{{ t('让 AI 用并行子代理处理一件事后，这里会列出每个子任务，点开就能看它做了什么、得出什么结论。') }}</p>
    </div>

    <template v-else>
      <div class="pa-picker">
        <div class="pa-pick-head">
          <span>{{ t('子任务 · {n}', { n: String(rows.length) }) }}</span>
          <span v-if="failed" class="pa-failed">{{ t('{n} 项失败', { n: String(failed) }) }}</span>
        </div>
        <div class="pa-picks">
          <button
            v-for="a in rows"
            :key="a.id"
            class="pa-pick"
            :class="[statusKey(a), { on: a.id === selectedId }]"
            :title="a.task"
            @click="select(a.id)"
          >
            <i class="pa-dot"></i>
            <span class="pa-pick-role">{{ role(a) }}</span>
            <span class="pa-pick-task">{{ a.task }}</span>
            <span v-if="a.model" class="pa-pick-model" :title="t('模型：{name}', { name: a.model })">{{ a.model }}</span>
          </button>
        </div>
      </div>

      <div v-if="current" class="pa-detail">
        <div class="pa-title">
          <span class="pa-badge" :class="statusKey(current)">{{ status(current) }}</span>
          <span class="pa-role">{{ role(current) }}</span>
          <span v-if="current.model" class="pa-model" :title="t('这个子代理使用的模型：{name}', { name: current.model })">{{ current.model }}</span>
          <span v-if="current.secs" class="pa-secs">{{ Number(current.secs).toFixed(0) }}s</span>
          <span v-if="current.readonly" class="pa-ro">{{ t('只读') }}</span>
          <span v-else-if="current.write_scopes?.length" class="pa-scope" :title="current.write_scopes.join(', ')">{{ current.write_scopes.join(', ') }}</span>
          <span class="pa-time">{{ fmtTime(current.ts) }}</span>
          <button v-if="current.status === 'error' || current.status === 'failed' || current.status === 'done'" class="pa-retry" :title="t('重试这个子任务')" @click="retry(current)">{{ t('↻ 重试') }}</button>
        </div>

        <div class="pa-task">{{ current.task }}</div>

        <div v-if="current.steps?.length" class="pa-sec">
          <div class="pa-cap">{{ t('做了什么 · {n} 步', { n: String(current.steps.length) }) }}</div>
          <div class="pa-steps">
            <div v-for="(s, i) in current.steps" :key="i" class="pa-step"><i>{{ i + 1 }}</i>{{ s }}</div>
          </div>
        </div>

        <div v-if="(current.status === 'error' || current.status === 'failed') && current.error" class="pa-sec">
          <div class="pa-cap bad">{{ t('失败原因') }}</div>
          <pre class="pa-pre bad">{{ localizeServerMessage(current.error) }}</pre>
        </div>

        <div v-else-if="current.report" class="pa-sec">
          <div class="pa-cap">{{ t('结论 · 汇报') }}</div>
          <pre class="pa-pre">{{ current.report }}</pre>
        </div>

        <div v-else class="pa-wait">
          <i class="pa-pulse"></i>
          {{ t('正在处理中，完成后这里会显示过程与结论。') }}
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.pa {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}
.pa-assign {
  flex: none;
  border-bottom: 1px solid var(--line);
}
.pa-assign-head {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 10px 12px;
  background: transparent;
  color: var(--txt-dim);
  font-size: 11.5px;
  cursor: pointer;
}
.pa-assign-head:hover { color: var(--txt); }
.pa-assign-head > svg:first-child { color: var(--accent); flex: none; }
.pa-assign-n { margin-left: auto; color: var(--accent); font-size: 10.5px; }
.pa-assign-chev { flex: none; transition: transform 0.15s; }
.pa-assign-chev.open { transform: rotate(180deg); }
.pa-assign-body { padding: 0 12px 12px; }
.pa-assign-tip { margin: 0 0 10px; font-size: 11px; line-height: 1.6; color: var(--txt-faint); }
.pa-slot { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.pa-slot-n {
  flex: none; width: 18px; height: 18px; display: flex; align-items: center; justify-content: center;
  border-radius: 5px; background: rgba(var(--accent-rgb), 0.14); color: var(--accent-text); font-size: 10.5px;
}
.pa-slot select {
  flex: 1; min-width: 0; padding: 4px 7px; border: 1px solid var(--line); border-radius: 6px;
  background: var(--surface); color: var(--txt); font-size: 11px;
}
.pa-assign-clear {
  margin-top: 4px; padding: 3px 8px; border: 1px solid var(--line); border-radius: 6px;
  background: transparent; color: var(--txt-faint); font-size: 10.5px; cursor: pointer;
}
.pa-assign-clear:hover { color: var(--diff-del); border-color: var(--diff-del); }
.pa-pick-model { flex: none; max-width: 90px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 9.5px; color: var(--accent); opacity: 0.85; }
.pa-model {
  padding: 1px 6px; border-radius: 6px; background: rgba(var(--accent-rgb), 0.12);
  color: var(--accent-text); font-size: 10px;
}
.pa-none {
  margin: auto;
  padding: 30px 20px;
  text-align: center;
  color: var(--txt-faint);
}
.pa-none b {
  display: block;
  margin: 10px 0 6px;
  color: var(--txt-dim);
  font-size: 13px;
}
.pa-none p {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
}
.pa-picker {
  flex: none;
  padding: 10px 10px 6px;
  border-bottom: 1px solid var(--line);
}
.pa-pick-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 2px 6px;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.pa-failed {
  color: var(--diff-del);
}
.pa-picks {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 150px;
  overflow-y: auto;
}
.pa-pick {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--txt-dim);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}
.pa-pick:hover {
  background: rgba(var(--w-rgb), 0.06);
}
.pa-pick.on {
  border-color: var(--line);
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
.pa-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--txt-faint);
}
.pa-pick.run .pa-dot {
  background: var(--accent);
  animation: pa-pulse 1.1s ease-in-out infinite;
}
.pa-pick.done .pa-dot {
  background: #61afef;
}
.pa-pick.bad .pa-dot {
  background: var(--diff-del);
}
.pa-pick-role {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.pa-pick-task {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pa-detail {
  padding: 12px 12px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.pa-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
}
.pa-badge {
  padding: 2px 7px;
  border-radius: 8px;
  font-size: 10.5px;
  color: var(--txt-dim);
  background: rgba(var(--w-rgb), 0.08);
}
.pa-badge.run {
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.16);
}
.pa-badge.done {
  color: #61afef;
  background: rgba(97, 175, 239, 0.14);
}
.pa-badge.bad {
  color: var(--diff-del);
  background: rgba(248, 81, 73, 0.14);
}
.pa-role,
.pa-secs,
.pa-ro,
.pa-time {
  font-size: 10.5px;
  color: var(--txt-faint);
}
.pa-scope {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.pa-retry {
  margin-left: auto;
  padding: 3px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: transparent;
  color: var(--txt-dim);
  font-size: 10.5px;
  cursor: pointer;
}
.pa-retry:hover {
  color: var(--accent);
  border-color: var(--accent);
}
.pa-task {
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--txt);
  white-space: pre-wrap;
  word-break: break-word;
}
.pa-sec {
  border-top: 1px solid var(--line);
  padding-top: 9px;
}
.pa-cap {
  margin-bottom: 6px;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.pa-cap.bad {
  color: var(--diff-del);
}
.pa-steps {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pa-step {
  display: flex;
  align-items: baseline;
  gap: 7px;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.6;
  color: var(--txt-dim);
  word-break: break-all;
}
.pa-step i {
  flex: none;
  min-width: 15px;
  font-style: normal;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}
.pa-pre {
  margin: 0;
  padding: 9px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.7;
  color: #cdd6e4;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 420px;
  overflow: auto;
  user-select: text;
}
.pa-pre.bad {
  color: var(--diff-del);
}
.pa-wait {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: var(--txt-faint);
}
.pa-pulse {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  animation: pa-pulse 1.1s ease-in-out infinite;
}
@keyframes pa-pulse {
  0%, 100% { opacity: 0.35; }
  50% { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .pa-pick.run .pa-dot,
  .pa-pulse { animation: none; }
}
</style>
