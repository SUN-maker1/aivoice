<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ui, state, saveStore, liveFor, clearJobs, type JobRecord } from '../lib/state'
import { closeInsight, apiHeaders, withToken } from '../lib/api'

/**
 * 洞察中心（中视图 as-page）：两个页签共用一处入口。
 *   成本仪表盘 — 复用后端 /api/billing/usage，按天/按模型看 token 与估算花费。
 *   任务中心   — 汇总进行中任务与已结束任务，支持筛选、跳转会话、清空历史。
 */

/* ---------------- 成本仪表盘 ---------------- */
interface BillingDay { d: string; n: number; tokens: number; cost: number }
interface BillingModel {
  model: string; provider: string; requests: number; prompt: number; completion: number; cost: number
}
interface Billing {
  days: number
  total: { requests: number; prompt: number; completion: number; cached: number; cost: number; unpriced: number }
  by_model: BillingModel[]
  by_day: BillingDay[]
}

const days = ref(30)
const billing = ref<Billing | null>(null)
const loading = ref(false)
const err = ref('')

async function loadUsage() {
  if (!state.accessToken) return
  loading.value = true
  err.value = ''
  try {
    const res = await fetch(withToken(`/api/billing/usage?days=${days.value}`), { headers: apiHeaders() })
    const j = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`)
    billing.value = j as Billing
  } catch (e: any) {
    err.value = e?.message || '用量加载失败'
  } finally {
    loading.value = false
  }
}

watch(() => ui.insight, (open) => { if (open && ui.insightTab === 'cost') void loadUsage() })
watch(() => ui.insightTab, (tab) => { if (tab === 'cost' && !billing.value) void loadUsage() })
onMounted(() => { if (ui.insight && ui.insightTab === 'cost') void loadUsage() })

function fmtCost(v: number): string {
  const s = (Number(v) || 0).toFixed(4).replace(/0+$/, '').replace(/\.$/, '')
  return '¥' + (s === '' ? '0' : s)
}
function fmtTokens(n: number): string {
  n = Number(n) || 0
  if (n >= 1e8) return (n / 1e8).toFixed(2) + '亿'
  if (n >= 1e4) return (n / 1e4).toFixed(1) + '万'
  return String(n)
}
function fmtDay(d: string): string { return (d || '').slice(5) }
const maxDayCost = computed(() => Math.max(0.0001, ...(billing.value?.by_day || []).map((x) => Number(x.cost) || 0)))
const dayBars = computed(() => (billing.value?.by_day || []).map((x) => ({
  ...x,
  h: Math.max(3, Math.round((Number(x.cost) || 0) / maxDayCost.value * 100)),
})))

/* ---------------- 任务中心 ---------------- */
type Filter = 'all' | JobRecord['status']
const filter = ref<Filter>('all')
const askClear = ref(false)

const running = computed(() => state.streamingConvIds.map((id) => {
  const c = state.convs.find((x) => x.id === id)
  const lv = liveFor(id)
  let label = '处理中'
  if (lv.prep?.path) label = '写入 ' + lv.prep.path.split(/[\\/]/).pop()
  else if (lv.runningTool?.label) label = lv.runningTool.label
  else if (lv.bashRunning) label = '命令执行中'
  else if (lv.editRunning) label = '编辑中'
  else if (lv.thinking || lv.reasoningSec > 0) label = '思考中'
  else if (lv.streaming) label = '生成中'
  const todo = lv.todo || []
  return { id, title: c?.title || '新对话', label, todo: todo.length ? `${todo.filter((t: any) => t.done).length}/${todo.length}` : '' }
}))

const filteredJobs = computed(() => {
  const list = [...state.recentJobs].sort((a, b) => b.ts - a.ts)
  return filter.value === 'all' ? list : list.filter((j) => j.status === filter.value)
})
const todayJobs = computed(() => state.recentJobs.filter((j) => Date.now() - j.ts < 86400000))
const jobStats = computed(() => {
  const today = todayJobs.value
  const totalSecs = state.recentJobs.reduce((s, j) => s + (j.secs || 0), 0)
  return {
    done: today.filter((j) => j.status === 'done').length,
    error: today.filter((j) => j.status === 'error').length,
    secs: totalSecs < 60 ? `${Math.round(totalSecs)}s` : `${(totalSecs / 60).toFixed(1)}m`,
    files: state.recentJobs.reduce((s, j) => s + (j.files || 0), 0),
  }
})

function fmtWhen(ts: number): string {
  const d = new Date(ts)
  if (Date.now() - ts < 86400000) return d.toTimeString().slice(0, 5)
  return `${d.getMonth() + 1}/${d.getDate()} ${d.toTimeString().slice(0, 5)}`
}
function openConv(id: string) {
  state.activeId = id
  saveStore()
  closeInsight()
}
function doClear() {
  clearJobs()
  askClear.value = false
}
function statusIcon(s: JobRecord['status']): string { return s === 'done' ? '✓' : s === 'error' ? '!' : '■' }
</script>

<template>
  <div v-if="ui.insight" class="insight-page">
    <div class="ins-head">
      <div class="ins-title"><span class="ins-mark">◈</span> 洞察中心</div>
      <div class="ins-tabs">
        <button :class="{ on: ui.insightTab === 'cost' }" @click="ui.insightTab = 'cost'">成本仪表盘</button>
        <button :class="{ on: ui.insightTab === 'jobs' }" @click="ui.insightTab = 'jobs'">任务中心</button>
      </div>
      <button class="ins-close" title="关闭" @click="closeInsight">×</button>
    </div>

    <div class="ins-body">
      <!-- 成本仪表盘 -->
      <div v-if="ui.insightTab === 'cost'" class="ins-pane">
        <div class="ins-bar">
          <span class="ins-sub">估算花费与 token 用量</span>
          <div class="ins-seg">
            <button v-for="n in [7, 30, 90]" :key="n" :class="{ on: days === n }" @click="days = n; loadUsage()">{{ n }} 天</button>
          </div>
          <button class="ins-refresh" :disabled="loading" @click="loadUsage()">{{ loading ? '加载中' : '刷新' }}</button>
        </div>
        <div v-if="err" class="ins-err">{{ err }}</div>
        <template v-if="billing">
          <div class="ins-cards">
            <div class="ins-card">
              <span class="k">估算花费</span>
              <b class="v accent">{{ fmtCost(billing.total.cost) }}</b>
              <span class="h">近 {{ billing.days }} 天</span>
            </div>
            <div class="ins-card">
              <span class="k">请求数</span>
              <b class="v">{{ billing.total.requests }}</b>
              <span class="h">次回答</span>
            </div>
            <div class="ins-card">
              <span class="k">Token 合计</span>
              <b class="v">{{ fmtTokens(billing.total.prompt + billing.total.completion) }}</b>
              <span class="h">入 {{ fmtTokens(billing.total.prompt) }} / 出 {{ fmtTokens(billing.total.completion) }}</span>
            </div>
            <div class="ins-card">
              <span class="k">缓存命中</span>
              <b class="v">{{ fmtTokens(billing.total.cached) }}</b>
              <span class="h">缓存 token</span>
            </div>
          </div>
          <div v-if="billing.total.unpriced" class="ins-note">
            有 {{ billing.total.unpriced }} 次请求所用模型还没有单价，未计入费用。可在「设置 → 模型单价」补充。
          </div>

          <div class="ins-block">
            <div class="ins-block-head">每日花费 <span>按本地日期</span></div>
            <div v-if="dayBars.length" class="ins-chart">
              <div v-for="b in dayBars" :key="b.d" class="ins-barcol" :title="`${b.d} · ${fmtCost(b.cost)} · ${b.n} 次`">
                <div class="ins-barfill" :style="{ height: b.h + '%' }"></div>
                <span class="ins-barlab">{{ fmtDay(b.d) }}</span>
              </div>
            </div>
            <div v-else class="ins-empty">这段时间还没有用量记录。</div>
          </div>

          <div class="ins-block">
            <div class="ins-block-head">按模型 <span>费用 / 请求数</span></div>
            <div v-for="m in billing.by_model" :key="m.model + m.provider" class="ins-model">
              <div class="ins-model-name">
                <span class="ins-mdl">{{ m.model }}</span>
                <span class="ins-mpr">{{ m.provider }}</span>
              </div>
              <span class="ins-mreq">{{ m.requests }} 次 · {{ fmtTokens(m.prompt + m.completion) }} tok</span>
              <b class="ins-mcost">{{ fmtCost(m.cost) }}</b>
            </div>
            <div v-if="!billing.by_model.length" class="ins-empty">暂无模型数据。</div>
          </div>
        </template>
        <div v-else-if="!loading" class="ins-empty">正在准备用量数据…</div>
      </div>

      <!-- 任务中心 -->
      <div v-else class="ins-pane">
        <div class="ins-bar">
          <span class="ins-sub">进行中与最近结束的任务</span>
          <div class="ins-seg">
            <button v-for="f in ([['all', '全部'], ['done', '完成'], ['error', '失败'], ['stopped', '已停止']] as [Filter, string][])" :key="f[0]"
                    :class="{ on: filter === f[0] }" @click="filter = f[0]">{{ f[1] }}</button>
          </div>
          <button v-if="state.recentJobs.length" class="ins-refresh" @click="askClear ? doClear() : askClear = true">
            {{ askClear ? '确认清空' : '清空历史' }}
          </button>
        </div>

        <div class="ins-cards">
          <div class="ins-card"><span class="k">今日完成</span><b class="v ok">{{ jobStats.done }}</b><span class="h">个任务</span></div>
          <div class="ins-card"><span class="k">今日失败</span><b class="v bad">{{ jobStats.error }}</b><span class="h">个任务</span></div>
          <div class="ins-card"><span class="k">累计耗时</span><b class="v">{{ jobStats.secs }}</b><span class="h">已结束任务</span></div>
          <div class="ins-card"><span class="k">改动文件</span><b class="v">{{ jobStats.files }}</b><span class="h">累计次数</span></div>
        </div>

        <div class="ins-block">
          <div class="ins-block-head">进行中 <span>{{ running.length }}</span></div>
          <div v-for="r in running" :key="r.id" class="ins-job" @click="openConv(r.id)">
            <span class="ins-jstat run">●</span>
            <span class="ins-jtitle">{{ r.title }}</span>
            <span class="ins-jlabel">{{ r.label }}</span>
            <span v-if="r.todo" class="ins-jmeta">{{ r.todo }}</span>
            <span class="ins-jgo">跳转 ›</span>
          </div>
          <div v-if="!running.length" class="ins-empty">当前没有正在执行的任务。</div>
        </div>

        <div class="ins-block">
          <div class="ins-block-head">已结束 <span>{{ filteredJobs.length }} 条</span></div>
          <div v-for="j in filteredJobs" :key="j.convId + j.ts" class="ins-job" @click="openConv(j.convId)">
            <span class="ins-jstat" :class="j.status">{{ statusIcon(j.status) }}</span>
            <span class="ins-jtitle">{{ j.title }}</span>
            <span class="ins-jmeta">{{ fmtWhen(j.ts) }} · {{ j.secs }}s</span>
            <span v-if="j.todoAll" class="ins-jmeta">{{ j.todoDone }}/{{ j.todoAll }} 步</span>
            <span v-if="j.files" class="ins-jmeta">{{ j.files }} 文件</span>
            <span class="ins-jgo">打开 ›</span>
          </div>
          <div v-if="!filteredJobs.length" class="ins-empty">没有符合条件的任务记录。</div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.insight-page {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg, var(--panel, transparent));
  color: var(--txt);
}
.ins-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 16px 22px 12px;
  border-bottom: 1px solid var(--line);
}
.ins-title { font-size: 16px; font-weight: 600; white-space: nowrap; }
.ins-mark { color: var(--accent-text); margin-right: 4px; }
.ins-tabs { display: flex; gap: 4px; }
.ins-tabs button {
  padding: 6px 14px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  font-size: 13px;
  cursor: pointer;
}
.ins-tabs button:hover { color: var(--txt); }
.ins-tabs button.on {
  color: var(--accent-text);
  border-color: var(--line);
  background: rgba(var(--w-rgb), 0.06);
}
.ins-close {
  margin-left: auto;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
}
.ins-close:hover { background: rgba(var(--w-rgb), 0.08); color: var(--txt); }
.ins-body { flex: 1; min-height: 0; overflow-y: auto; padding: 18px 22px 40px; }
.ins-pane { max-width: 980px; }
.ins-bar { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; flex-wrap: wrap; }
.ins-sub { color: var(--muted); font-size: 13px; margin-right: auto; }
.ins-seg { display: flex; gap: 2px; padding: 3px; border: 1px solid var(--line); border-radius: 9px; }
.ins-seg button {
  padding: 4px 11px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  cursor: pointer;
}
.ins-seg button.on { background: rgba(var(--w-rgb), 0.12); color: var(--txt); }
.ins-refresh {
  padding: 5px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  cursor: pointer;
}
.ins-refresh:hover:not(:disabled) { color: var(--txt); }
.ins-refresh:disabled { opacity: 0.5; cursor: default; }
.ins-err { color: var(--danger); font-size: 12px; margin-bottom: 12px; }
.ins-cards { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 18px; }
.ins-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 13px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: rgba(var(--w-rgb), 0.025);
}
.ins-card .k { color: var(--muted); font-size: 12px; }
.ins-card .v { font-size: 22px; font-weight: 600; line-height: 1.2; }
.ins-card .v.accent { color: var(--accent-text); }
.ins-card .v.ok { color: #6BA88E; }
.ins-card .v.bad { color: var(--danger); }
.ins-card .h { color: var(--muted); font-size: 11px; }
.ins-note {
  padding: 9px 12px;
  border: 1px solid rgba(250, 199, 117, 0.35);
  border-radius: 9px;
  color: #FAC775;
  font-size: 12px;
  margin-bottom: 16px;
}
.ins-block { margin-bottom: 20px; }
.ins-block-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 10px;
}
.ins-block-head span { font-weight: 400; font-size: 11px; color: var(--muted); }
.ins-chart {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  height: 150px;
  padding: 10px 8px 0;
  border: 1px solid var(--line);
  border-radius: 12px;
  overflow-x: auto;
}
.ins-barcol { flex: 1 0 12px; min-width: 12px; height: 100%; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; gap: 4px; }
.ins-barfill { width: 100%; max-width: 22px; background: var(--accent-text); opacity: 0.75; border-radius: 3px 3px 0 0; min-height: 3px; }
.ins-barfill:hover { opacity: 1; }
.ins-barlab { font-size: 9px; color: var(--muted); white-space: nowrap; transform: rotate(-35deg); transform-origin: center; margin-bottom: -14px; }
.ins-model {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 4px;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
}
.ins-model-name { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; }
.ins-mdl { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ins-mpr { color: var(--muted); font-size: 11px; }
.ins-mreq { color: var(--muted); flex: none; }
.ins-mcost { font-weight: 600; flex: none; min-width: 62px; text-align: right; color: var(--accent-text); }
.ins-job {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  margin-bottom: 6px;
  font-size: 12.5px;
  cursor: pointer;
}
.ins-job:hover { background: rgba(var(--w-rgb), 0.06); }
.ins-jstat { flex: none; width: 18px; text-align: center; font-weight: 600; }
.ins-jstat.done { color: #6BA88E; }
.ins-jstat.error { color: var(--danger); }
.ins-jstat.stopped { color: var(--muted); }
.ins-jstat.run { color: var(--accent-text); }
.ins-jtitle { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ins-jlabel, .ins-jmeta { flex: none; color: var(--muted); font-size: 11.5px; }
.ins-jgo { flex: none; color: var(--accent-text); font-size: 11.5px; }
.ins-empty { padding: 18px; color: var(--muted); font-size: 12px; text-align: center; }
@media (max-width: 760px) {
  .ins-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ins-jlabel, .ins-jmeta { display: none; }
}
</style>
