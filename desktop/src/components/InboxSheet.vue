<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { t, lang } from '../lib/i18n'
import { localizeServerMessage } from '../lib/serverText'
import { state, ui, liveFor, toast, saveStore, clearJobs, aborts, type JobRecord } from '../lib/state'
import { loadAgents, closeInbox, retryAgentApi, answerConfirm, apiHeaders, withToken, cancelChat, type AgentRow } from '../lib/api'
import { removeArtifact } from '../lib/artifacts'
import { inboxItems, inboxDismissed, persistInboxDismissed, type InboxItem } from '../lib/inbox'
import { setPanelTab } from '../lib/shell'
import { resumeStoredTasks } from '../lib/chat'
import Icon from './Icon.vue'

/**
 * Inbox 收件箱：跨对话统一通知入口（原洞察中心已并入，一处看全）。
 *   待办 — 待你拍板（确认写文件 / 方案选择）、后台 Agent 完成或失败、进行中的任务、最近产物。
 *   任务 — 进行中与已结束任务的汇总，支持筛选、跳转会话、清空历史。
 *   成本 — 复用后端 /api/billing/usage，按天/按模型看 token 与估算花费。
 * 条目计算口径在 lib/inbox.ts，与侧栏角标共用（角标 = 过滤已读后的可见条目数）。
 */

const agents = ref<AgentRow[]>([])
/** 首次轮询完成前显示骨架行，避免「都处理完了」空态闪一下又冒出内容 */
const booted = ref(false)
let timer: number | undefined

/* 已读/不再显示的条目（共享状态在 lib/inbox.ts，Sidebar 角标按同一份过滤） */
function dismiss(it: InboxItem, e: Event) {
  e.stopPropagation()
  if (it.group === 'artifact' && it.action?.id) {
    removeArtifact(it.action.id)
    return
  }
  if (it.id.startsWith('job-')) {
    const i = state.recentJobs.findIndex((x) => 'job-' + x.convId + '-' + x.ts === it.id)
    if (i >= 0) { state.recentJobs.splice(i, 1); saveStore() }
    return
  }
  inboxDismissed.value.add(it.id)
  inboxDismissed.value = new Set(inboxDismissed.value)
  persistInboxDismissed()
}
/** 这条能不能删：等你拍板 / 进行中的不能删（要处理），其余都可以 */
function canDismiss(it: InboxItem): boolean {
  return it.group !== 'approval' && it.group !== 'running'
}

async function poll() {
  try { agents.value = await loadAgents() } catch { /* 保留上一帧 */ }
  booted.value = true
}
onMounted(() => { void poll(); timer = window.setInterval(poll, 5000) })
onUnmounted(() => { if (timer) window.clearInterval(timer) })

const convTitle = (id: string) => state.convs.find((c) => c.id === id)?.title || t('已删除的对话')
const fmt = (ts: number) => {
  if (!ts) return ''
  // 后端 agent 的 ts 是秒（~1.7e9），前端 job/artifact 是毫秒（~1.7e12）
  const d = new Date(ts > 1e12 ? ts : ts * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const items = computed<InboxItem[]>(() => inboxItems(agents.value))

const groupLabel = (g: InboxItem['group']): string => {
  const map: Record<InboxItem['group'], string> = {
    approval: '等你拍板', running: '进行中', failed: '失败 / 需处理', done: '已完成', artifact: '最近产物',
  }
  return t(map[g])
}
const grouped = computed(() => {
  const m = new Map<InboxItem['group'], InboxItem[]>()
  for (const it of items.value) {
    if (!m.has(it.group)) m.set(it.group, [])
    m.get(it.group)!.push(it)
  }
  return [...m.entries()]
})

/** 视图切换：status=按状态 / workspace=按工作区→对话 */
const view = ref<'status' | 'workspace'>('workspace')
/** 工作区分组折叠：对话多时收起来，只留组名和条数（localStorage 记住折叠状态） */
const WS_COLLAPSE_LS = 'aivoice.inbox.wscollapse'
const wsCollapsed = ref<Set<string>>(new Set(JSON.parse(localStorage.getItem(WS_COLLAPSE_LS) || '[]') as string[]))
function toggleWsGroup(id: string) {
  const s = new Set(wsCollapsed.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  wsCollapsed.value = s
  try { localStorage.setItem(WS_COLLAPSE_LS, JSON.stringify([...s])) } catch { /* 存不下就算了 */ }
}
/** 对话级折叠：一个对话挂多个子代理时收起来，只留对话名和条数（会话内有效） */
const convCollapsed = ref<Set<string>>(new Set())
function toggleConvGroup(key: string) {
  const s = new Set(convCollapsed.value)
  if (s.has(key)) s.delete(key)
  else s.add(key)
  convCollapsed.value = s
}
/** 按工作区分组：每个工作区下列出它名下的对话，每条对话再把事项收进去 */
const wsGrouped = computed(() => {
  const m = new Map<string, { name: string; convs: Map<string, { title: string; items: InboxItem[] }> }>()
  for (const it of items.value) {
    const key = it.wsId || '__plain__'
    if (!m.has(key)) m.set(key, { name: it.wsName || t('普通对话（无工作区）'), convs: new Map() })
    const ckey = it.convId || '__none__'
    const convMap = m.get(key)!.convs
    if (!convMap.has(ckey)) convMap.set(ckey, { title: it.convId ? convTitle(it.convId) : t('未关联对话'), items: [] })
    convMap.get(ckey)!.items.push(it)
  }
  return [...m.entries()].map(([id, g]) => ({ id, name: g.name, convs: [...g.convs.entries()] }))
})

async function act(it: InboxItem) {
  const a = it.action
  if (!a) return
  if (a.kind === 'agent-retry' && a.id) {
    const r = await retryAgentApi(a.id)
    toast(r.ok === false ? t('重试失败：') + (r.error || t('未知错误')) : t('已重试，后台运行中'))
  } else if (a.kind === 'confirm-ok' && a.id) {
    await answerConfirm(a.id, true); toast(t('已批准'))
  } else if (a.kind === 'confirm-no' && a.id) {
    await answerConfirm(a.id, false); toast(t('已拒绝'))
  } else if (a.kind === 'choice') {
    toast(t('方案卡已在输入框上方，去那里选'))
  } else if (a.kind === 'go-conv') {
    if (it.convId && state.convs.some((c) => c.id === it.convId)) state.activeId = it.convId
  } else if (a.kind === 'resume') {
    if (it.convId) {
      await resumeStoredTasks(it.convId)
      toast(t('正在接回后台任务'))
    }
  } else if (a.kind === 'open-agents') {
    setPanelTab('agents')
    window.dispatchEvent(new CustomEvent('aivoice-agent', { detail: { id: a.id || '' } }))
  } else if (a.kind === 'open-artifact') {
    setPanelTab('artifacts')
    window.dispatchEvent(new CustomEvent('aivoice-artifact', { detail: { id: a.id || '' } }))
  }
  closeInbox()
}

/* ---------------- 任务中心（原洞察中心页签） ---------------- */
type Filter = 'all' | JobRecord['status']
const filter = ref<Filter>('all')
const askClear = ref(false)

const running = computed(() => state.streamingConvIds.map((id) => {
  const c = state.convs.find((x) => x.id === id)
  const lv = liveFor(id)
  let label = t('处理中')
  if (lv.prep?.path) label = t('写入 ') + lv.prep.path.split(/[\\/]/).pop()
  else if (lv.runningTool?.label) label = lv.runningTool.label
  else if (lv.bashRunning) label = t('命令执行中')
  else if (lv.editRunning) label = t('编辑中')
  else if (lv.thinking || lv.reasoningSec > 0) label = t('思考中')
  else if (lv.streaming) label = t('生成中')
  const todo = lv.todo || []
  return { id, title: c?.title || t('新对话'), label, todo: todo.length ? `${todo.filter((t: any) => t.done).length}/${todo.length}` : '' }
}))

const recovering = computed(() => state.convs.flatMap((c) => (c.resumeTasks || []).map((t) => ({ conv: c, task: t }))))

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
  closeInbox()
}
function doClear() {
  clearJobs()
  askClear.value = false
}
/** 停止任意一个正在跑的任务：断服务端 agent 循环 + 断该对话的本地连接（与输入框停止按钮同路径） */
function stopJob(convId: string) {
  cancelChat(null, convId)
  aborts[convId]?.abort()
  toast(t('已停止该任务'))
}
function statusIcon(s: JobRecord['status']): string { return s === 'done' ? '✓' : s === 'error' ? '!' : '■' }

/* ---------------- 成本仪表盘（原洞察中心页签） ---------------- */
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
    err.value = e?.message || t('用量加载失败')
  } finally {
    loading.value = false
  }
}

watch(() => ui.inboxTab, (tab) => { if (ui.inbox && tab === 'cost' && !billing.value) void loadUsage() })
watch(() => ui.inbox, (open) => { if (open && ui.inboxTab === 'cost') void loadUsage() })

function fmtCost(v: number): string {
  const s = (Number(v) || 0).toFixed(4).replace(/0+$/, '').replace(/\.$/, '')
  return '¥' + (s === '' ? '0' : s)
}
function fmtTokens(n: number): string {
  n = Number(n) || 0
  if (lang.value === 'en') {
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B'
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M'
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
    return String(n)
  }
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
</script>

<template>
  <div v-if="ui.inbox" class="inbox-mask" @click.self="closeInbox">
    <section class="inbox-sheet" role="dialog" aria-modal="true" :aria-label="t('收件箱')">
      <header class="ib-head">
        <div>
          <b>{{ t('收件箱') }}</b>
        </div>
        <div class="ib-tabs">
          <button :class="{ on: ui.inboxTab === 'todo' }" @click="ui.inboxTab = 'todo'">{{ t('待办') }}</button>
          <button :class="{ on: ui.inboxTab === 'jobs' }" @click="ui.inboxTab = 'jobs'">{{ t('任务') }}</button>
          <button :class="{ on: ui.inboxTab === 'cost' }" @click="ui.inboxTab = 'cost'">{{ t('成本') }}</button>
        </div>
        <div v-if="ui.inboxTab === 'todo'" class="ib-view">
          <button :class="{ on: view === 'workspace' }" @click="view = 'workspace'">{{ t('按工作区') }}</button>
          <button :class="{ on: view === 'status' }" @click="view = 'status'">{{ t('按状态') }}</button>
        </div>
        <button class="ib-x" :title="t('关闭  Esc')" @click="closeInbox"><Icon name="close" :size="16" /></button>
      </header>
      <div class="ib-body">
        <!-- 待办 -->
        <template v-if="ui.inboxTab === 'todo'">
          <!-- 首次加载骨架（X 式）：轮询未回前不闪「都处理完了」 -->
          <div v-if="!booted" class="ib-skel">
            <div v-for="n in 3" :key="n" class="ib-skel-row">
              <i class="ib-skel-ico"></i>
              <div class="ib-skel-txt"><i></i><i class="short"></i></div>
            </div>
          </div>
          <div v-else-if="!items.length" class="ib-empty">
            <Icon name="check" :size="22" />
            <b>{{ t('都处理完了') }}</b>
            <p>{{ t('后台任务、待审批、失败提醒和最近产物会汇总到这里。当前批次的事还是看输入框上方的胶囊。') }}</p>
          </div>
          <!-- 按工作区 → 对话 -->
          <template v-if="view === 'workspace'">
            <div v-for="g in wsGrouped" :key="g.id" class="ib-ws">
              <div class="ib-ws-head" role="button" tabindex="0" @click="toggleWsGroup(g.id)" @keydown.enter="toggleWsGroup(g.id)">
                <Icon name="chevron-right" :size="11" class="ib-ws-chev" :class="{ open: !wsCollapsed.has(g.id) }" />
                <Icon :name="g.id === '__plain__' ? 'message' : 'folder'" :size="13" />
                <span>{{ g.name }}</span>
                <em>{{ g.convs.reduce((n, c) => n + c[1].items.length, 0) }}</em>
              </div>
              <template v-if="!wsCollapsed.has(g.id)">
              <div v-for="[cid, conv] in g.convs" :key="cid" class="ib-conv">
                <div class="ib-conv-head" role="button" tabindex="0" @click="toggleConvGroup(g.id + '/' + cid)" @keydown.enter="toggleConvGroup(g.id + '/' + cid)">
                  <Icon name="chevron-right" :size="11" class="ib-conv-chev" :class="{ open: !convCollapsed.has(g.id + '/' + cid) }" />
                  <span :title="conv.title">{{ conv.title }}</span>
                  <em>{{ conv.items.length }}</em>
                  <button v-if="cid !== '__none__'" class="ib-conv-jump" :title="t('打开这个对话')" @click.stop="state.activeId = cid; closeInbox()">↗</button>
                </div>
                <template v-if="!convCollapsed.has(g.id + '/' + cid)">
                <div v-for="it in conv.items" :key="it.id" class="ib-row" :class="'g-' + it.group">
                  <span class="ib-ico"><Icon :name="it.icon" :size="14" /></span>
                  <div class="ib-txt">
                    <div class="ib-title">{{ it.title }}</div>
                    <div class="ib-detail" :title="localizeServerMessage(it.detail)">{{ localizeServerMessage(it.detail) }}</div>
                  </div>
                  <button v-if="it.action" class="ib-act" @click="act(it)">{{ it.action.label }}</button>
                  <button v-if="canDismiss(it)" class="ib-del" :title="t('删除这条')" @click="dismiss(it, $event)"><Icon name="close" :size="12" /></button>
                </div>
                </template>
              </div>
              </template>
            </div>
          </template>
          <!-- 按状态 -->
          <template v-else>
            <div v-for="[g, list] in grouped" :key="g" class="ib-grp">
              <div class="ib-grp-head">{{ groupLabel(g) }} <em>{{ list.length }}</em></div>
              <div v-for="it in list" :key="it.id" class="ib-row" :class="'g-' + g">
                <span class="ib-ico"><Icon :name="it.icon" :size="14" /></span>
                <div class="ib-txt">
                  <div class="ib-title">{{ it.title }}</div>
                  <div class="ib-detail" :title="localizeServerMessage(it.detail)">{{ localizeServerMessage(it.detail) }}</div>
                  <div class="ib-meta" v-if="it.convId">{{ convTitle(it.convId) }} · {{ it.wsName ? it.wsName + ' · ' : '' }}{{ fmt(it.ts) }}</div>
                </div>
                <button v-if="it.action" class="ib-act" @click="act(it)">{{ it.action.label }}</button>
                <button v-if="canDismiss(it)" class="ib-del" :title="t('删除这条')" @click="dismiss(it, $event)"><Icon name="close" :size="12" /></button>
              </div>
            </div>
          </template>
        </template>

        <!-- 任务 -->
        <template v-else-if="ui.inboxTab === 'jobs'">
          <div class="ib-bar">
            <div class="ib-seg">
              <button v-for="f in ([['all', t('全部')], ['done', t('完成')], ['error', t('失败')], ['stopped', t('已停止')]] as [Filter, string][])" :key="f[0]"
                      :class="{ on: filter === f[0] }" @click="filter = f[0]">{{ f[1] }}</button>
            </div>
            <button v-if="state.recentJobs.length" class="ib-tool" @click="askClear ? doClear() : askClear = true">
              {{ askClear ? t('确认清空') : t('清空历史') }}
            </button>
          </div>

          <div class="ib-cards">
            <div class="ib-card"><span class="k">{{ t('今日完成') }}</span><b class="v ok">{{ jobStats.done }}</b><span class="h">{{ t('个任务') }}</span></div>
            <div class="ib-card"><span class="k">{{ t('今日失败') }}</span><b class="v bad">{{ jobStats.error }}</b><span class="h">{{ t('个任务') }}</span></div>
            <div class="ib-card"><span class="k">{{ t('累计耗时') }}</span><b class="v">{{ jobStats.secs }}</b><span class="h">{{ t('已结束任务') }}</span></div>
            <div class="ib-card"><span class="k">{{ t('改动文件') }}</span><b class="v">{{ jobStats.files }}</b><span class="h">{{ t('累计次数') }}</span></div>
          </div>

          <div class="ib-block">
            <div class="ib-block-head">{{ t('进行中') }} <span>{{ running.length }}</span></div>
            <div v-for="r in running" :key="r.id" class="ib-job" @click="openConv(r.id)">
              <span class="ib-jstat run">●</span>
              <span class="ib-jtitle">{{ r.title }}</span>
              <span class="ib-jlabel">{{ r.label }}</span>
              <span v-if="r.todo" class="ib-jmeta">{{ r.todo }}</span>
              <button class="ib-jstop" :title="t('停止该任务')" @click.stop="stopJob(r.id)">{{ t('停止') }}</button>
              <span class="ib-jgo">{{ t('跳转 ›') }}</span>
            </div>
            <div v-if="!running.length" class="ib-none">{{ t('当前没有正在执行的任务。') }}</div>
          </div>

          <div v-if="recovering.length" class="ib-block">
            <div class="ib-block-head">{{ t('待恢复') }} <span>{{ recovering.length }}</span></div>
            <div v-for="r in recovering" :key="r.conv.id + r.task.taskId" class="ib-job" @click="openConv(r.conv.id)">
              <span class="ib-jstat" :class="r.task.status === 'expired' ? 'error' : 'run'">{{ r.task.status === 'expired' ? '!' : '●' }}</span>
              <span class="ib-jtitle">{{ r.conv.title }}</span>
              <span class="ib-jlabel">{{ r.task.status === 'expired' ? t('任务已过期，请重试') : t('连接中断，等待接回') }}</span>
              <button v-if="r.task.status !== 'expired' && r.task.status !== 'failed'" class="ib-jstop" @click.stop="resumeStoredTasks(r.conv.id)">{{ t('继续') }}</button>
              <span class="ib-jgo">{{ t('打开 ›') }}</span>
            </div>
          </div>

          <div class="ib-block">
            <div class="ib-block-head">{{ t('已结束') }} <span>{{ filteredJobs.length }} {{ t('条') }}</span></div>
            <div v-for="j in filteredJobs" :key="j.convId + j.ts" class="ib-job" @click="openConv(j.convId)">
              <span class="ib-jstat" :class="j.status">{{ statusIcon(j.status) }}</span>
              <span class="ib-jtitle">{{ j.title }}</span>
              <span class="ib-jmeta">{{ fmtWhen(j.ts) }} · {{ j.secs }}s</span>
              <span v-if="j.todoAll" class="ib-jmeta">{{ t('{done}/{total} 步', { done: String(j.todoDone), total: String(j.todoAll) }) }}</span>
              <span v-if="j.files" class="ib-jmeta">{{ t('{n} 文件', { n: String(j.files) }) }}</span>
              <span class="ib-jgo">{{ t('打开 ›') }}</span>
            </div>
            <div v-if="!filteredJobs.length" class="ib-none">{{ t('没有符合条件的任务记录。') }}</div>
          </div>
        </template>

        <!-- 成本 -->
        <template v-else>
          <div class="ib-bar">
            <div class="ib-seg">
              <button v-for="n in [7, 30, 90]" :key="n" :class="{ on: days === n }" @click="days = n; loadUsage()">{{ t('{n} 天', { n: String(n) }) }}</button>
            </div>
            <button class="ib-tool" :disabled="loading" @click="loadUsage()">{{ loading ? t('加载中') : t('刷新') }}</button>
          </div>
          <div v-if="err" class="ib-err">{{ err }}</div>
          <template v-if="billing">
            <div class="ib-cards">
              <div class="ib-card"><span class="k">{{ t('估算花费') }}</span><b class="v accent">{{ fmtCost(billing.total.cost) }}</b><span class="h">{{ t('近 {n} 天', { n: String(billing.days) }) }}</span></div>
              <div class="ib-card"><span class="k">{{ t('请求数') }}</span><b class="v">{{ billing.total.requests }}</b><span class="h">{{ t('次回答') }}</span></div>
              <div class="ib-card"><span class="k">{{ t('Token 合计') }}</span><b class="v">{{ fmtTokens(billing.total.prompt + billing.total.completion) }}</b><span class="h">{{ t('入 {inp} / 出 {out}', { inp: fmtTokens(billing.total.prompt), out: fmtTokens(billing.total.completion) }) }}</span></div>
              <div class="ib-card"><span class="k">{{ t('缓存命中') }}</span><b class="v">{{ fmtTokens(billing.total.cached) }}</b><span class="h">{{ t('缓存 token') }}</span></div>
            </div>
            <div v-if="billing.total.unpriced" class="ib-note">
              {{ t('有 {n} 次请求所用模型还没有单价，未计入费用。可在「设置 → 模型单价」补充。', { n: String(billing.total.unpriced) }) }}
            </div>

            <div class="ib-block">
              <div class="ib-block-head">{{ t('每日花费') }} <span>{{ t('按本地日期') }}</span></div>
              <div v-if="dayBars.length" class="ib-chart">
                <div v-for="b in dayBars" :key="b.d" class="ib-barcol" :title="t('{d} · {cost} · {n} 次', { d: b.d, cost: fmtCost(b.cost), n: String(b.n) })">
                  <div class="ib-barfill" :style="{ height: b.h + '%' }"></div>
                  <span class="ib-barlab">{{ fmtDay(b.d) }}</span>
                </div>
              </div>
              <div v-else class="ib-none">{{ t('这段时间还没有用量记录。') }}</div>
            </div>

            <div class="ib-block">
              <div class="ib-block-head">{{ t('按模型') }} <span>{{ t('费用 / 请求数') }}</span></div>
              <div v-for="m in billing.by_model" :key="m.model + m.provider" class="ib-model">
                <div class="ib-model-name">
                  <span class="ib-mdl">{{ m.model }}</span>
                  <span class="ib-mpr">{{ m.provider }}</span>
                </div>
                <span class="ib-mreq">{{ t('{n} 次 · {tok} tok', { n: String(m.requests), tok: fmtTokens(m.prompt + m.completion) }) }}</span>
                <b class="ib-mcost">{{ fmtCost(m.cost) }}</b>
              </div>
              <div v-if="!billing.by_model.length" class="ib-none">{{ t('暂无模型数据。') }}</div>
            </div>
          </template>
          <div v-else-if="!loading" class="ib-none">{{ t('正在准备用量数据…') }}</div>
        </template>
      </div>
    </section>
  </div>
</template>

<style scoped>
.inbox-mask {
  position: fixed;
  inset: 0;
  z-index: var(--z-inbox);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 8vh 16px 16px;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(3px);
}
.inbox-sheet {
  width: min(720px, 94vw);
  max-height: 78vh;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
  overflow: hidden;
}
.ib-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--line);
}
.ib-head b { font-size: 14px; color: var(--txt); }
.ib-sub { margin-left: 10px; font-size: 11px; color: var(--txt-faint); }
.ib-tabs { display: flex; gap: 2px; padding: 2px; border-radius: 7px; background: rgba(var(--w-rgb), 0.05); }
.ib-tabs button { padding: 4px 12px; border: 0; border-radius: 5px; background: transparent; color: var(--txt-faint); font-size: 11px; cursor: pointer; }
.ib-tabs button:hover { color: var(--txt-dim); }
.ib-tabs button.on { background: var(--surface-3); color: var(--txt); }
.ib-view { margin-left: auto; display: flex; gap: 2px; padding: 2px; border-radius: 7px; background: rgba(var(--w-rgb), 0.05); }
.ib-view button { padding: 4px 10px; border: 0; border-radius: 5px; background: transparent; color: var(--txt-faint); font-size: 10.5px; cursor: pointer; }
.ib-view button:hover { color: var(--txt-dim); }
.ib-view button.on { background: var(--surface-3); color: var(--txt); }
.ib-ws { margin: 10px 0 16px; }
.ib-ws-head { display: flex; align-items: center; gap: 7px; padding: 5px 6px 7px; font-size: 11.5px; color: var(--txt); font-weight: 600; border-bottom: 1px solid var(--line); cursor: pointer; user-select: none; }
.ib-ws-head:hover { color: var(--accent); }
.ib-ws-chev { color: var(--txt-faint); transition: transform 0.15s; }
.ib-ws-chev.open { transform: rotate(90deg); }
.ib-ws-head em { margin-left: auto; font-style: normal; font-size: 10px; color: var(--txt-faint); }
.ib-conv { margin: 6px 0 8px 4px; }
.ib-conv-head { display: flex; align-items: center; gap: 5px; padding: 3px 6px; font-size: 10.5px; color: var(--txt-faint); cursor: pointer; user-select: none; }
.ib-conv-head:hover { color: var(--txt-dim); }
.ib-conv-chev { transition: transform 0.15s; }
.ib-conv-chev.open { transform: rotate(90deg); }
.ib-conv-head span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ib-conv-head em { font-style: normal; color: var(--txt-dim); }
.ib-conv-jump { border: 0; background: transparent; color: var(--txt-faint); cursor: pointer; font-size: 12px; }
.ib-conv-jump:hover { color: var(--accent); }
.ib-x { margin-left: auto; border: 0; background: transparent; color: var(--txt-dim); cursor: pointer; padding: 4px; border-radius: 6px; }
.ib-view + .ib-x { margin-left: 0; }
.ib-x:hover { background: rgba(var(--w-rgb), 0.08); color: var(--txt); }
.ib-body { flex: 1; min-height: 0; overflow-y: auto; padding: 8px 12px 16px; }
.ib-empty { margin: 40px auto; text-align: center; color: var(--txt-faint); }
.ib-empty b { display: block; margin: 8px 0 4px; color: var(--txt-dim); font-size: 13px; }
.ib-empty p { margin: 0 auto; max-width: 360px; font-size: 11.5px; line-height: 1.7; }
/* 首次加载骨架行（X 式 shimmer） */
.ib-skel { padding: 10px 4px; }
.ib-skel-row { display: flex; align-items: center; gap: 10px; padding: 9px 10px; }
.ib-skel-ico {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  background: rgba(var(--w-rgb), 0.08);
}
.ib-skel-txt { flex: 1; display: flex; flex-direction: column; gap: 6px; }
.ib-skel-txt i {
  display: block;
  height: 10px;
  border-radius: 5px;
  background: linear-gradient(90deg, rgba(var(--w-rgb), 0.07) 25%, rgba(var(--w-rgb), 0.15) 50%, rgba(var(--w-rgb), 0.07) 75%);
  background-size: 200% 100%;
  animation: ib-shimmer 1.4s linear infinite;
}
.ib-skel-txt i.short { width: 55%; }
@keyframes ib-shimmer {
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
}
.ib-grp { margin: 10px 0 14px; }
.ib-grp-head { padding: 4px 6px 7px; font-size: 10.5px; color: var(--txt-faint); text-transform: uppercase; letter-spacing: 0.04em; }
.ib-grp-head em { font-style: normal; color: var(--txt-dim); }
.ib-row { display: flex; align-items: center; gap: 10px; padding: 9px 10px; border-radius: 9px; border: 1px solid transparent; }
.ib-row:hover { background: rgba(var(--w-rgb), 0.04); border-color: var(--line); }
.ib-ico { flex: none; width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center; border-radius: 7px; background: rgba(var(--w-rgb), 0.07); color: var(--txt-dim); }
.ib-row.g-approval .ib-ico { color: #e5c07b; background: rgba(229, 192, 123, 0.14); }
.ib-row.g-failed .ib-ico { color: var(--diff-del); background: rgba(248, 81, 73, 0.14); }
.ib-row.g-running .ib-ico { color: var(--accent); background: rgba(var(--accent-rgb), 0.14); }
.ib-row.g-done .ib-ico { color: #61afef; background: rgba(97, 175, 239, 0.14); }
.ib-txt { flex: 1; min-width: 0; }
.ib-title { font-size: 12px; color: var(--txt); }
.ib-detail { margin-top: 2px; font-size: 11px; color: var(--txt-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ib-meta { margin-top: 2px; font-size: 10px; color: var(--txt-faint); }
.ib-act { flex: none; padding: 4px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: var(--txt-dim); font-size: 10.5px; cursor: pointer; }
.ib-act:hover { color: var(--accent); border-color: var(--accent); }
.ib-del { flex: none; width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 6px; background: transparent; color: var(--txt-faint); cursor: pointer; }
.ib-del:hover { background: rgba(var(--danger-rgb, 224, 108, 117), 0.12); color: var(--danger); }

/* 任务 / 成本页签 */
.ib-bar { display: flex; align-items: center; gap: 10px; margin: 8px 2px 14px; flex-wrap: wrap; }
.ib-seg { display: flex; gap: 2px; padding: 3px; border: 1px solid var(--line); border-radius: 9px; margin-right: auto; }
.ib-seg button { padding: 4px 11px; border: 0; border-radius: 6px; background: transparent; color: var(--txt-faint); font-size: 12px; cursor: pointer; }
.ib-seg button.on { background: rgba(var(--w-rgb), 0.12); color: var(--txt); }
.ib-tool { padding: 5px 12px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--txt-dim); font-size: 12px; cursor: pointer; }
.ib-tool:hover:not(:disabled) { color: var(--txt); }
.ib-tool:disabled { opacity: 0.5; cursor: default; }
.ib-err { color: var(--diff-del); font-size: 12px; margin: 0 2px 12px; }
.ib-cards { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin: 0 2px 18px; }
.ib-card { display: flex; flex-direction: column; gap: 4px; padding: 13px 14px; border: 1px solid var(--line); border-radius: 12px; background: rgba(var(--w-rgb), 0.025); }
.ib-card .k { color: var(--txt-faint); font-size: 12px; }
.ib-card .v { font-size: 22px; font-weight: 600; line-height: 1.2; color: var(--txt); }
.ib-card .v.accent { color: var(--accent); }
.ib-card .v.ok { color: #6BA88E; }
.ib-card .v.bad { color: var(--diff-del); }
.ib-card .h { color: var(--txt-faint); font-size: 11px; }
.ib-note { padding: 9px 12px; border: 1px solid rgba(250, 199, 117, 0.35); border-radius: 9px; color: #FAC775; font-size: 12px; margin: 0 2px 16px; }
.ib-block { margin: 0 2px 20px; }
.ib-block-head { display: flex; align-items: baseline; gap: 8px; font-size: 13px; font-weight: 600; color: var(--txt); margin-bottom: 10px; }
.ib-block-head span { font-weight: 400; font-size: 11px; color: var(--txt-faint); }
.ib-chart { display: flex; align-items: flex-end; gap: 4px; height: 150px; padding: 10px 8px 0; border: 1px solid var(--line); border-radius: 12px; overflow-x: auto; }
.ib-barcol { flex: 1 0 12px; min-width: 12px; height: 100%; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; gap: 4px; }
.ib-barfill { width: 100%; max-width: 22px; background: var(--accent); opacity: 0.75; border-radius: 3px 3px 0 0; min-height: 3px; }
.ib-barfill:hover { opacity: 1; }
.ib-barlab { font-size: 9px; color: var(--txt-faint); white-space: nowrap; transform: rotate(-35deg); transform-origin: center; margin-bottom: -14px; }
.ib-model { display: flex; align-items: center; gap: 10px; padding: 9px 4px; border-bottom: 1px solid var(--line); font-size: 12px; }
.ib-model-name { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; }
.ib-mdl { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--txt); }
.ib-mpr { color: var(--txt-faint); font-size: 11px; }
.ib-mreq { color: var(--txt-faint); flex: none; }
.ib-mcost { font-weight: 600; flex: none; min-width: 62px; text-align: right; color: var(--accent); }
.ib-job { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; margin-bottom: 6px; font-size: 12.5px; cursor: pointer; }
.ib-job:hover { background: rgba(var(--w-rgb), 0.06); }
.ib-jstat { flex: none; width: 18px; text-align: center; font-weight: 600; }
.ib-jstat.done { color: #6BA88E; }
.ib-jstat.error { color: var(--diff-del); }
.ib-jstat.stopped { color: var(--txt-faint); }
.ib-jstat.run { color: var(--accent); }
.ib-jtitle { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--txt); }
.ib-jlabel, .ib-jmeta { flex: none; color: var(--txt-faint); font-size: 11.5px; }
.ib-jgo { flex: none; color: var(--accent); font-size: 11.5px; }
.ib-jstop { flex: none; padding: 3px 9px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: var(--txt-dim); font-size: 11px; cursor: pointer; }
.ib-jstop:hover { color: var(--diff-del); border-color: var(--diff-del); }
.ib-none { padding: 18px; color: var(--txt-faint); font-size: 12px; text-align: center; }
@media (max-width: 760px) {
  .ib-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ib-jlabel, .ib-jmeta { display: none; }
}
</style>
