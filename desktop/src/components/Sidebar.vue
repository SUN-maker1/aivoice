<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { state, saveStore, newConv, startNewChat, toast, ui, liveFor, clearJobs, aborts, type Conv, type Workspace, type LiveState, type JobRecord } from '../lib/state'
import { openSettings, openWsSheet, openSkills, closeSkills, loadWorkspaces, pairDevices, apiHeaders, withToken, loadAgents, retryAgentApi, cancelChat, type AgentRow } from '../lib/api'
import { shell, openPalette, toggleRemotePage, setSbW, SB_W_DEFAULT } from '../lib/shell'
import Icon from './Icon.vue'

/**
 * 桌面常驻侧栏（WorkBuddy / Claude Desktop 式）：
 *   品牌 + 收起  →  新对话 / 搜索  →  工作区树（二级对话）  →  收藏  →  按时间分组的对话  →  手机状态 / 设置
 * 数据与手机端完全一致（convs / workspaces / folder / starred），只是换了组织方式。
 */

onMounted(() => {
  void loadWorkspaces()
  void pollPhones()
  void pollAgents()
  phoneTimer = setInterval(() => void pollPhones(), 15000)
  agentTimer = setInterval(() => void pollAgents(), 5000)
})
let phoneTimer: ReturnType<typeof setInterval> | undefined
let agentTimer: ReturnType<typeof setInterval> | undefined
onUnmounted(() => {
  if (phoneTimer) clearInterval(phoneTimer)
  if (agentTimer) clearInterval(agentTimer)
})

/* ---------------- 宽度拖拽（右边缘）：双击复位 ---------------- */
function startResize(e: PointerEvent) {
  const el = e.currentTarget as HTMLElement
  el.setPointerCapture(e.pointerId)
  // rAF 节流：pointermove 频率高于刷新率，每帧最多改一次布局；松手才写 localStorage
  let rafId = 0
  let pendingW = 0
  const flush = () => {
    rafId = 0
    setSbW(pendingW, false)
  }
  const move = (ev: PointerEvent) => {
    pendingW = ev.clientX
    if (!rafId) rafId = requestAnimationFrame(flush)
  }
  const up = () => {
    el.removeEventListener('pointermove', move)
    el.removeEventListener('pointerup', up)
    el.removeEventListener('pointercancel', up)
    if (rafId) cancelAnimationFrame(rafId)
    setSbW(pendingW)
  }
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', up)
}
function resetW() {
  setSbW(SB_W_DEFAULT)
}

/* ---------------- 手机在线状态（小圆点） ---------------- */
const phoneOnline = ref(0)
async function pollPhones() {
  try {
    const list = await pairDevices()
    phoneOnline.value = list.filter((d) => d.online).length
  } catch {
    /* 静默 */
  }
}

/* ---------------- 子代理任务树（进行中 / 最近任务下方可展开） ---------------- */
const agentRows = ref<AgentRow[]>([])
const agentOpen = ref(new Set<string>())
const agentsByConv = computed(() => {
  const m: Record<string, AgentRow[]> = {}
  for (const a of agentRows.value) {
    if (a.status === 'retried') continue
    ;(m[a.conv_id] || (m[a.conv_id] = [])).push(a)
  }
  return m
})
function agentsFor(convId: string): AgentRow[] {
  return agentsByConv.value[convId] || []
}
async function pollAgents() {
  agentRows.value = await loadAgents()
}
function toggleAgentGroup(convId: string) {
  const s = new Set(agentOpen.value)
  if (s.has(convId)) s.delete(convId)
  else s.add(convId)
  agentOpen.value = s
}
const ROLE_CN: Record<string, string> = { coder: '实现', explore: '摸清', plan: '规划', review: '审阅' }
function agentRoleText(a: AgentRow): string {
  return ROLE_CN[a.role] || a.role
}
function agentScopeText(a: AgentRow): string {
  if (a.readonly) return '只读'
  if (!a.write_scopes?.length) return '可写'
  return '限写 ' + a.write_scopes.join('、')
}
function agentIcon(status: string): string {
  if (status === 'running') return '·'
  if (status === 'error') return '!'
  return '✓'
}
async function retryAgent(id: string) {
  try {
    const r = await retryAgentApi(id)
    if (!r.ok) toast(r.error || '重试失败')
    else {
      toast('已重新派发子任务')
      void pollAgents()
    }
  } catch (e: any) {
    toast(e?.message || '重试失败')
  }
}

/* ---------------- 工作区树 ---------------- */
const wsCollapsed = ref(new Set<string>())

/* 工作区右键菜单：打开所在文件夹 / 新建对话 / 管理 */
const wsMenu = ref<{ x: number; y: number; ws: Workspace } | null>(null)
function onWsMenu(e: MouseEvent, w: Workspace) {
  e.preventDefault()
  wsMenu.value = { x: e.clientX, y: e.clientY, ws: w }
}
function closeWsMenu() {
  wsMenu.value = null
}
async function revealWs() {
  const m = wsMenu.value
  closeWsMenu()
  if (!m) return
  try {
    const r = await fetch(withToken('/api/ws/reveal'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ ws_id: m.ws.id }),
    })
    const j = await r.json()
    if (!j?.ok) toast(j?.error || '打开失败')
  } catch {
    toast('打开失败')
  }
}
function newConvFromMenu() {
  const m = wsMenu.value
  closeWsMenu()
  if (m) newConv(undefined, m.ws)
}
function manageWs() {
  closeWsMenu()
  openWsSheet(true)
}
/* ---------------- 对话右键菜单（重命名 / 收藏 / 删除） ---------------- */
const convMenu = ref<{ x: number; y: number; c: Conv } | null>(null)
function onConvMenu(e: MouseEvent, c: Conv) {
  e.preventDefault()
  e.stopPropagation()
  convMenu.value = {
    x: Math.min(e.clientX, window.innerWidth - 190),
    y: Math.min(e.clientY, window.innerHeight - 150),
    c,
  }
}
function closeConvMenu() {
  convMenu.value = null
}

/* 行内重命名（VSCode 式：不动弹窗，直接在原位改） */
const renamingConv = ref<{ id: string; title: string } | null>(null)
function startRenameConv() {
  const m = convMenu.value
  closeConvMenu()
  if (!m) return
  renamingConv.value = { id: m.c.id, title: m.c.title || '' }
  nextTick(() => {
    const el = document.querySelector<HTMLInputElement>('.sb-rename')
    el?.focus()
    el?.select()
  })
}
function commitRenameConv() {
  const r = renamingConv.value
  if (!r) return
  const c = state.convs.find((x) => x.id === r.id)
  const t = r.title.trim()
  if (c && t && t !== c.title) {
    c.title = t
    saveStore()
  }
  renamingConv.value = null
}
function starFromMenu() {
  const m = convMenu.value
  closeConvMenu()
  if (!m) return
  const c = state.convs.find((x) => x.id === m.c.id)
  if (!c) return
  c.starred = !c.starred
  saveStore()
}
function delFromMenu() {
  const m = convMenu.value
  closeConvMenu()
  if (m) del(m.c.id)
}

function toggleWs(id: string) {
  const s = new Set(wsCollapsed.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  wsCollapsed.value = s
}

const convsByWs = computed(() => {
  const m = new Map<string, Conv[]>()
  for (const c of state.convs) {
    if (!c.ws) continue
    const arr = m.get(c.ws)
    if (arr) arr.push(c)
    else m.set(c.ws, [c])
  }
  return m
})

const activeWs = computed(() => state.convs.find((c) => c.id === state.activeId)?.ws || '')

function newWsConv(w: Workspace, e: Event) {
  e.stopPropagation()
  newConv(undefined, w)
}

/* ---------------- 普通对话（未绑定工作区） ---------------- */
const folderNames = computed(() => {
  const set = new Set<string>()
  for (const c of state.convs) if (c.folder) set.add(c.folder)
  return [...set].sort()
})

const plain = computed(() => {
  let list = state.convs.filter((c) => !c.ws)
  const ff = state.folderFilter
  if (ff === '__ungrouped__') list = list.filter((c) => !c.folder)
  else if (ff) list = list.filter((c) => c.folder === ff)
  return [...list].sort((a, b) => (b.ts || 0) - (a.ts || 0))
})

const starred = computed(() => plain.value.filter((c) => c.starred))

/* 行尾相对时间（Kimi Code 式「3m / 2h / 5天」），hover 时让位给操作按钮 */
function relTime(ts: number): string {
  const diff = Date.now() - (ts || 0)
  const m = Math.floor(diff / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  if (d < 30) return `${d}天`
  return `${Math.floor(d / 30)}月`
}

/* WorkBuddy 式：按文件夹分组（组名带文件夹图标、可折叠），未分组归到「最近」。
   组内会话按时间倒序；「最近」永远排在最前。 */
const groups = computed(() => {
  const out: { label: string; folder: boolean; items: Conv[] }[] = []
  const idx = new Map<string, number>()
  for (const c of plain.value) {
    if (c.starred) continue
    const label = c.folder || '最近'
    let i = idx.get(label)
    if (i === undefined) {
      i = out.length
      idx.set(label, i)
      out.push({ label, folder: !!c.folder, items: [] })
    }
    out[i].items.push(c)
  }
  // 「最近」排最前，其余文件夹按名字排
  return out.sort((a, b) => {
    if (a.label === '最近') return -1
    if (b.label === '最近') return 1
    return a.label.localeCompare(b.label)
  })
})

/* 分组折叠状态：默认全展开 */
const collapsedGroups = ref<Record<string, boolean>>({})
function toggleGroup(label: string) {
  collapsedGroups.value = { ...collapsedGroups.value, [label]: !collapsedGroups.value[label] }
}

const hasPlain = computed(() => state.convs.some((c) => !c.ws))

/* ---------------- 会话分支树（ws_fork 产生的父子关系） ----------------
   列表视图按文件夹分组；分支树视图按 parentId 还原「谁分叉出谁」，可逐支折叠。 */
const treeMode = ref(localStorage.getItem('aivoice.treeMode') === '1')
function toggleTreeMode() {
  treeMode.value = !treeMode.value
  localStorage.setItem('aivoice.treeMode', treeMode.value ? '1' : '0')
}
const collapsedBranches = ref<Set<string>>(new Set())
function toggleBranch(id: string) {
  const s = new Set(collapsedBranches.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  collapsedBranches.value = s
}
interface TreeRow { c: Conv; depth: number; hasKids: boolean; last: boolean; parentTitle: string }
const treeSource = computed(() => {
  let list = [...state.convs]
  const ff = state.folderFilter
  if (ff === '__ungrouped__') list = list.filter((c) => !c.folder)
  else if (ff) list = list.filter((c) => c.folder === ff)
  return list.sort((a, b) => (b.ts || 0) - (a.ts || 0))
})
const branchRows = computed<TreeRow[]>(() => {
  const list = treeSource.value
  const byId = new Map(list.map((c) => [c.id, c]))
  const kids = new Map<string, Conv[]>()
  const roots: Conv[] = []
  for (const c of list) {
    const p = c.parentId && c.parentId !== c.id ? byId.get(c.parentId) : null
    if (p) {
      const arr = kids.get(p.id) || []
      arr.push(c)
      kids.set(p.id, arr)
    } else {
      roots.push(c)
    }
  }
  const out: TreeRow[] = []
  const visit = (c: Conv, depth: number, last: boolean, seen: Set<string>) => {
    const p = c.parentId ? byId.get(c.parentId) : null
    out.push({ c, depth, hasKids: (kids.get(c.id)?.length || 0) > 0, last, parentTitle: p?.title || '' })
    if (seen.has(c.id) || collapsedBranches.value.has(c.id)) return
    const nextSeen = new Set(seen)
    nextSeen.add(c.id)
    const cs = [...(kids.get(c.id) || [])].sort((a, b) => (b.ts || 0) - (a.ts || 0))
    cs.forEach((k, i) => visit(k, depth + 1, i === cs.length - 1, nextSeen))
  }
  roots.forEach((r, i) => visit(r, 0, i === roots.length - 1, new Set()))
  return out
})
function treePrefix(row: TreeRow): string {
  if (!row.depth) return ''
  return '   '.repeat(row.depth - 1) + (row.last ? '└─ ' : '├─ ')
}

/* ---------------- 进行中：所有活跃会话的实时状态（WorkBuddy 式全局任务面板） ----------------
   数据全来自 lives / pendingConfirm，纯展示；点条目跳到那个对话。 */
const runningJobs = computed(() => {
  const out: { c: Conv; lv: LiveState; waiting: boolean }[] = []
  for (const id of state.streamingConvIds) {
    const c = state.convs.find((x) => x.id === id)
    if (!c) continue
    const lv = liveFor(id)
    out.push({
      c,
      lv,
      waiting: !!state.pendingConfirm && state.pendingConfirm.convId === id,
    })
  }
  // 等待确认的优先排前面
  return out.sort((a, b) => Number(b.waiting) - Number(a.waiting))
})
/* 全局任务面板里直接停止任意一个对话：断服务端 agent 循环 + 断该对话的本地连接。
   与输入框停止按钮走同一条路径，只是按 convId 定位而不是当前对话。 */
function stopJob(convId: string, ev: Event) {
  ev.stopPropagation()
  cancelChat(null, convId)
  aborts[convId]?.abort()
  toast('已停止该任务')
}
function jobLabel(lv: LiveState): string {
  if (lv.prep?.path) return '写入 ' + lv.prep.path.split(/[\\/]/).pop()
  if (lv.runningTool?.label) return lv.runningTool.label
  if (lv.bashRunning) return '命令执行中'
  if (lv.editRunning) return '编辑中'
  if (lv.thinking || lv.reasoningSec > 0) return '思考中'
  if (lv.streaming) return '生成中'
  return '处理中'
}
function jobTodo(lv: LiveState): string {
  if (!lv.todo?.length) return ''
  const done = lv.todo.filter((t) => t.done).length
  return `${done}/${lv.todo.length}`
}

/* 已结束任务：按状态分组（完成 / 失败 / 已停止），默认折叠只显示最近几条 */
const jobsOpen = ref(true)
const jobGroups = computed(() => {
  const g: { key: JobRecord['status']; label: string; items: JobRecord[] }[] = [
    { key: 'error', label: '失败', items: [] },
    { key: 'stopped', label: '已停止', items: [] },
    { key: 'done', label: '已完成', items: [] },
  ]
  for (const j of state.recentJobs) g.find((x) => x.key === j.status)?.items.push(j)
  return g.filter((x) => x.items.length)
})
function jobTime(ts: number) {
  const d = Date.now() - ts
  if (d < 60_000) return '刚刚'
  if (d < 3_600_000) return Math.floor(d / 60_000) + ' 分钟前'
  if (d < 86_400_000) return Math.floor(d / 3_600_000) + ' 小时前'
  return relTime(ts)
}

/* ---------------- 操作 ---------------- */
function pick(id: string) {
  state.activeId = id
  saveStore()
}

function newChat() {
  startNewChat(state.folderFilter)
}

function star(id: string, e: Event) {
  e.stopPropagation()
  const c = state.convs.find((x) => x.id === id)
  if (!c) return
  c.starred = !c.starred
  saveStore()
}

function del(id: string, e?: Event) {
  e?.stopPropagation()
  state.deletedIds.push(id)
  state.convs = state.convs.filter((x) => x.id !== id)
  if (state.activeId === id) state.activeId = state.convs[0]?.id || ''
  saveStore(true)
}

function onFolderFilter(e: Event) {
  state.folderFilter = (e.target as HTMLSelectElement).value
}

function onPhone() {
  // 中心视图整页开关（AutoClaw 式「远程控制」页）：已停在该页再点就回到对话
  closeSkills() // 两个中视图互斥：切到手机连接页时先收起插件中心
  toggleRemotePage()
}
</script>

<template>
  <aside v-if="shell.sidebar" class="sb">
    <div class="sb-resizer" title="拖拽调宽 · 双击复位" @pointerdown="startResize" @dblclick="resetW"></div>
    <nav class="sb-nav">
      <button class="sb-nav-item" title="新建对话  Ctrl+Shift+O" @click="newChat">
        <Icon name="plus" :size="16" />
        <span>新对话</span>
      </button>
      <button class="sb-nav-item" title="搜索对话与命令  Ctrl+K" @click="openPalette">
        <Icon name="search" :size="16" />
        <span>搜索</span>
      </button>
      <button class="sb-nav-item" :class="{ on: ui.skills }" title="插件 / Skill / 连接器，一键安装" @click="ui.skills ? closeSkills() : openSkills()">
        <Icon name="layers" :size="16" />
        <span>插件中心</span>
      </button>
      <button class="sb-nav-item" :class="{ on: shell.page === 'remote' }" title="手机连接与远程使用" @click="onPhone">
        <Icon name="phone" :size="16" />
        <span>手机连接</span>
        <span class="dot" :class="{ on: phoneOnline > 0 }" :title="phoneOnline ? `${phoneOnline} 台在线` : '无设备在线'"></span>
      </button>
    </nav>

    <div class="sb-divider"></div>

    <!-- 进行中：全局任务面板（只在有活跃会话时出现） -->
    <div v-if="runningJobs.length" class="sb-running">
      <div class="sb-run-head">
        <span class="sb-run-pulse"></span>
        <span>进行中</span>
        <em>{{ runningJobs.length }}</em>
      </div>
      <template v-for="j in runningJobs" :key="j.c.id">
        <div
          class="sb-run-item"
          :class="{ act: j.c.id === state.activeId, wait: j.waiting }"
          role="button"
          tabindex="0"
          @click="pick(j.c.id)"
          @keydown.enter="pick(j.c.id)"
        >
          <span class="sb-run-top">
            <span class="sb-run-title">{{ j.c.title || '新对话' }}</span>
            <span v-if="j.waiting" class="sb-run-wait">待确认</span>
            <button class="sb-run-stop" title="停止该任务" @click="stopJob(j.c.id, $event)" @keydown.stop>■</button>
          </span>
          <span class="sb-run-label">{{ jobLabel(j.lv) }}</span>
          <span class="sb-run-meta">
            <span>{{ j.lv.elapsedSec }}s</span>
            <span v-if="jobTodo(j.lv)">任务 {{ jobTodo(j.lv) }}</span>
            <span v-if="j.lv.wsFiles?.length">文件 {{ j.lv.wsFiles.length }}</span>
          </span>
          <span v-if="jobTodo(j.lv)" class="sb-run-bar">
            <i :style="{ width: (100 * j.lv.todo!.filter((t) => t.done).length / j.lv.todo!.length) + '%' }"></i>
          </span>
        </div>
        <div v-if="agentsFor(j.c.id).length" class="sb-agents">
          <button class="sb-agents-head" @click="toggleAgentGroup(j.c.id)">
            <Icon name="chevron-right" :size="10" :class="{ open: agentOpen.has(j.c.id) }" />
            <span>子任务 {{ agentsFor(j.c.id).length }}</span>
          </button>
          <template v-if="agentOpen.has(j.c.id)">
            <div v-for="a in agentsFor(j.c.id)" :key="a.id" class="sb-agent" :class="a.status">
              <span class="sb-agent-ico">{{ agentIcon(a.status) }}</span>
              <span class="sb-agent-main">
                <span class="sb-agent-task" :title="a.task">{{ a.task }}</span>
                <span class="sb-agent-meta">{{ agentRoleText(a) }} · {{ agentScopeText(a) }}<template v-if="a.secs"> · {{ a.secs }}s</template></span>
              </span>
              <button v-if="a.status === 'error' || a.status === 'done'" class="sb-agent-retry" title="重试子任务" @click.stop="retryAgent(a.id)">↻</button>
            </div>
          </template>
        </div>
      </template>
    </div>

    <!-- 最近任务：完成 / 失败 / 已停止，结束不消失 -->
    <div v-if="state.recentJobs.length" class="sb-history">
      <div class="sb-hist-head">
        <button class="sb-hist-toggle" @click="jobsOpen = !jobsOpen">
          <Icon name="chevron-right" :size="11" :class="{ open: jobsOpen }" />
          <span>最近任务</span><em>{{ state.recentJobs.length }}</em>
        </button>
        <button class="sb-hist-clear" title="清空历史" @click="clearJobs()"><Icon name="trash" :size="12" /></button>
      </div>
      <template v-if="jobsOpen">
        <div v-for="g in jobGroups" :key="g.key" class="sb-hist-group">
          <div class="sb-hist-label" :class="g.key">{{ g.label }} · {{ g.items.length }}</div>
          <template v-for="j in g.items.slice(0, 8)" :key="j.convId + j.ts">
            <button
              class="sb-hist-item"
              :class="g.key"
              :title="j.note || j.title"
              @click="pick(j.convId)"
            >
              <span class="sb-hist-ico">{{ g.key === 'done' ? '✓' : g.key === 'error' ? '!' : '■' }}</span>
              <span class="sb-hist-title">{{ j.title }}</span>
              <span class="sb-hist-meta">{{ jobTime(j.ts) }}<template v-if="j.secs"> · {{ j.secs }}s</template><template v-if="j.todoAll"> · {{ j.todoDone }}/{{ j.todoAll }}</template></span>
            </button>
            <div v-if="agentsFor(j.convId).length" class="sb-agents hist">
              <button class="sb-agents-head" @click="toggleAgentGroup(j.convId)">
                <Icon name="chevron-right" :size="10" :class="{ open: agentOpen.has(j.convId) }" />
                <span>子任务 {{ agentsFor(j.convId).length }}</span>
              </button>
              <template v-if="agentOpen.has(j.convId)">
                <div v-for="a in agentsFor(j.convId)" :key="a.id" class="sb-agent" :class="a.status">
                  <span class="sb-agent-ico">{{ agentIcon(a.status) }}</span>
                  <span class="sb-agent-main">
                    <span class="sb-agent-task" :title="a.task">{{ a.task }}</span>
                    <span class="sb-agent-meta">{{ agentRoleText(a) }} · {{ agentScopeText(a) }}<template v-if="a.secs"> · {{ a.secs }}s</template></span>
                  </span>
                  <button v-if="a.status === 'error' || a.status === 'done'" class="sb-agent-retry" title="重试子任务" @click.stop="retryAgent(a.id)">↻</button>
                </div>
              </template>
            </div>
          </template>
        </div>
      </template>
    </div>

    <div class="sb-scroll">
      <!-- 工作区：一级工作区，二级对话 -->
      <div class="sb-sec">
        <div class="sb-sec-head">
          <span>工作区</span>
          <button class="sb-sec-act" title="管理工作区" @click="openWsSheet(true)"><Icon name="folder-plus" :size="14" /></button>
        </div>
        <div v-if="!state.workspaces.length" class="sb-empty">
          还没有工作区。<button class="lnk" @click="openWsSheet(true)">添加文件夹</button>后，AI 就能读写里面的文件。
        </div>
        <template v-for="w in state.workspaces" :key="w.id">
          <div
            class="sb-ws"
            :class="{ act: activeWs === w.id }"
            :title="w.path + '（右键：打开所在文件夹）'"
            @click="toggleWs(w.id)"
            @contextmenu="onWsMenu($event, w)"
          >
            <Icon class="chev" :class="{ open: !wsCollapsed.has(w.id) }" name="chevron-right" :size="12" />
            <Icon name="folder" :size="15" />
            <span class="t" :title="w.path">{{ w.name }}</span>
            <span v-if="w.exists === false" class="miss">路径不存在</span>
            <button class="hover-act" title="在此工作区新建对话" @click="newWsConv(w, $event)"><Icon name="plus" :size="14" /></button>
          </div>
          <template v-if="!wsCollapsed.has(w.id)">
            <div
              v-for="c in convsByWs.get(w.id) || []"
              :key="c.id"
              class="sb-item sub"
              :class="{ act: c.id === state.activeId }"
              @click="pick(c.id)"
              @contextmenu="onConvMenu($event, c)"
            >
              <input
                v-if="renamingConv && renamingConv.id === c.id"
                v-model="renamingConv.title"
                class="sb-rename"
                @click.stop
                @keydown.enter.prevent="commitRenameConv"
                @keydown.esc.prevent="renamingConv = null"
                @blur="commitRenameConv"
              />
              <span v-else class="t">{{ c.title || '新对话' }}</span>
              <span v-if="c.starred" class="star-mini" title="已收藏"><Icon name="star-filled" :size="11" /></span>
              <span v-if="state.streamingConvIds.includes(c.id)" class="sb-spin" title="正在处理"></span>
              <span v-else class="sb-time">{{ relTime(c.ts) }}</span>
            <span class="acts">
                <button :title="c.starred ? '取消收藏' : '收藏'" @click="star(c.id, $event)"><Icon :name="c.starred ? 'star-filled' : 'star'" :size="13" /></button>
                <button class="danger" title="删除" @click="del(c.id, $event)"><Icon name="close" :size="13" /></button>
              </span>
            </div>
            <div v-if="!(convsByWs.get(w.id) || []).length" class="sb-ws-empty">还没有对话，点右侧 ＋ 新建</div>
          </template>
        </template>
      </div>

      <!-- 收藏 -->
      <div v-if="starred.length" class="sb-sec">
        <div class="sb-sec-head"><span>收藏</span></div>
        <div
          v-for="c in starred"
          :key="c.id"
          class="sb-item"
          :class="{ act: c.id === state.activeId }"
          @click="pick(c.id)"
          @contextmenu="onConvMenu($event, c)"
        >
          <input
            v-if="renamingConv && renamingConv.id === c.id"
            v-model="renamingConv.title"
            class="sb-rename"
            @click.stop
            @keydown.enter.prevent="commitRenameConv"
            @keydown.esc.prevent="renamingConv = null"
            @blur="commitRenameConv"
          />
          <span v-else class="t">{{ c.title || '新对话' }}</span>
          <span v-if="c.folder" class="tag">{{ c.folder }}</span>
          <span v-if="state.streamingConvIds.includes(c.id)" class="sb-spin" title="正在处理"></span>
          <span v-else class="sb-time">{{ relTime(c.ts) }}</span>
            <span class="acts">
            <button title="取消收藏" @click="star(c.id, $event)"><Icon name="star-filled" :size="13" /></button>
            <button class="danger" title="删除" @click="del(c.id, $event)"><Icon name="close" :size="13" /></button>
          </span>
        </div>
      </div>

      <!-- 对话：列表按文件夹分组；「分支」模式按分叉关系还原会话树 -->
      <div v-if="treeSource.length || !state.workspaces.length" class="sb-sec">
        <div class="sb-sec-head">
          <span>对话</span>
          <button class="sb-tree-toggle" :title="treeMode ? '切回列表' : '按分叉关系显示会话树'" @click="toggleTreeMode">
            {{ treeMode ? '列表' : '分支' }}
          </button>
          <select
            v-if="folderNames.length"
            class="sb-filter"
            :value="state.folderFilter"
            title="按文件夹筛选"
            @change="onFolderFilter"
          >
            <option value="">全部</option>
            <option value="__ungrouped__">未分组</option>
            <option v-for="f in folderNames" :key="f" :value="f">{{ f }}</option>
          </select>
        </div>
        <template v-if="treeMode">
          <div
            v-for="row in branchRows"
            :key="row.c.id"
            class="sb-item sb-tree-item"
            :class="{ act: row.c.id === state.activeId }"
            :title="row.parentTitle ? '分叉自「' + row.parentTitle + '」' : ''"
            @click="pick(row.c.id)"
            @contextmenu="onConvMenu($event, row.c)"
          >
            <button
              v-if="row.hasKids"
              class="sb-tree-caret"
              :title="collapsedBranches.has(row.c.id) ? '展开分支' : '折叠分支'"
              @click.stop="toggleBranch(row.c.id)"
            >{{ collapsedBranches.has(row.c.id) ? '▸' : '▾' }}</button>
            <span v-else class="sb-tree-caret ph">·</span>
            <span class="sb-tree-prefix">{{ treePrefix(row) }}</span>
            <span v-if="row.parentTitle" class="sb-tree-fork" title="分叉">⑂</span>
            <span class="t">{{ row.c.title || '新对话' }}</span>
            <span v-if="state.streamingConvIds.includes(row.c.id)" class="sb-spin" title="正在处理"></span>
            <span v-else class="sb-time">{{ relTime(row.c.ts) }}</span>
            <span class="acts">
              <button title="收藏" @click="star(row.c.id, $event)"><Icon name="star" :size="13" /></button>
              <button class="danger" title="删除" @click="del(row.c.id, $event)"><Icon name="close" :size="13" /></button>
            </span>
          </div>
          <div v-if="!branchRows.length" class="sb-empty">
            {{ hasPlain ? '当前筛选下没有对话' : '还没有对话。点上方「新对话」开始。' }}
          </div>
        </template>
        <template v-else>
        <template v-for="g in groups" :key="g.label">
          <!-- 只有一个「最近」组时不显示分组行，直接列会话（WorkBuddy 式）；有文件夹时才分组折叠 -->
          <div v-if="groups.length > 1" class="sb-group" @click="toggleGroup(g.label)">
            <Icon :name="g.folder ? 'folder' : 'clock'" :size="14" />
            <span class="n">{{ g.label }}</span>
            <span class="c">{{ g.items.length }}</span>
            <svg class="chev" :class="{ open: !collapsedGroups[g.label] }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
          </div>
          <template v-if="!collapsedGroups[g.label]">
            <div
              v-for="c in g.items"
              :key="c.id"
              class="sb-item"
              :class="{ act: c.id === state.activeId, 'in-group': groups.length > 1 }"
              @click="pick(c.id)"
              @contextmenu="onConvMenu($event, c)"
            >
              <input
                v-if="renamingConv && renamingConv.id === c.id"
                v-model="renamingConv.title"
                class="sb-rename"
                @click.stop
                @keydown.enter.prevent="commitRenameConv"
                @keydown.esc.prevent="renamingConv = null"
                @blur="commitRenameConv"
              />
              <span v-else class="t">{{ c.title || '新对话' }}</span>
              <span v-if="state.streamingConvIds.includes(c.id)" class="sb-spin" title="正在处理"></span>
              <span v-else class="sb-time">{{ relTime(c.ts) }}</span>
              <span class="acts">
                <button title="收藏" @click="star(c.id, $event)"><Icon name="star" :size="13" /></button>
                <button class="danger" title="删除" @click="del(c.id, $event)"><Icon name="close" :size="13" /></button>
              </span>
            </div>
          </template>
        </template>
        <div v-if="!plain.length" class="sb-empty">
          {{ hasPlain ? '当前筛选下没有对话' : '还没有普通对话。点上方「新对话」开始。' }}
        </div>
        </template>
      </div>
    </div>

    <div class="sb-foot">
      <button class="sb-foot-item" @click="openSettings(false)">
        <Icon name="settings" :size="16" />
        <span>设置</span>
      </button>
    </div>
  </aside>

  <!-- 对话右键菜单 -->
  <Teleport to="body">
    <div v-if="convMenu" class="ws-menu-bd" @pointerdown="closeConvMenu" @contextmenu.prevent="closeConvMenu">
      <div class="ws-menu" :style="{ left: convMenu.x + 'px', top: convMenu.y + 'px' }" @pointerdown.stop>
        <button @click="startRenameConv">重命名</button>
        <button @click="starFromMenu">{{ convMenu.c.starred ? '取消收藏' : '收藏' }}</button>
        <button class="danger" @click="delFromMenu">删除对话</button>
      </div>
    </div>
  </Teleport>

  <!-- 工作区右键菜单 -->
  <Teleport to="body">
    <div v-if="wsMenu" class="ws-menu-bd" @pointerdown="closeWsMenu" @contextmenu.prevent="closeWsMenu">
      <div class="ws-menu" :style="{ left: wsMenu.x + 'px', top: wsMenu.y + 'px' }" @pointerdown.stop>
        <button @click="revealWs">打开所在文件夹</button>
        <button @click="newConvFromMenu">在此工作区新建对话</button>
        <button @click="manageWs">管理工作区…</button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* 对话正在处理时的转圈（Kimi Code 式工作状态指示） */
.sb-spin {
  flex: none;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 1.6px solid rgba(var(--accent-rgb), 0.22);
  border-top-color: var(--accent);
  animation: sbspin 0.8s linear infinite;
  align-self: center;
}
@keyframes sbspin {
  to {
    transform: rotate(360deg);
  }
}

.sb {
  flex: 0 0 var(--sb-w);
  /* 提到 scrim(z40) 之上：弹层开着时侧栏入口仍可直接点，触发互斥中枢切换而不是只关弹层 */
  position: relative;
  z-index: 41;
  display: flex;
  flex-direction: column;
  min-height: 0;
  /* 关键：不写 min-width:0 的话，flex 项的最小尺寸会被内容（长标题）撑大，
     --sb-w 形同虚设（实测 248 被撑到 336），拖窄也拖不动 */
  min-width: 0;
  /* 关键：不写 min-width:0 的话，flex 项的最小尺寸会被内容（长标题）撑大，
     --sb-w 形同虚设（实测 248 被撑到 336），拖窄也拖不动 */
  min-width: 0;
  background: var(--bg-soft);
  border-right: 1px solid var(--line-strong);
}
/* 右边缘拖拽把手：命中区 7px，hover / 拖拽时显示 2px 强调线 */
.sb-resizer {
  position: absolute;
  right: -4px;
  top: 0;
  bottom: 0;
  width: 7px;
  cursor: col-resize;
  z-index: 12;
}
.sb-resizer::after {
  content: '';
  position: absolute;
  left: 3px;
  top: 0;
  bottom: 0;
  width: 2px;
  background: transparent;
  transition: background 0.12s;
}
.sb-resizer:hover::after,
.sb-resizer:active::after {
  background: rgba(var(--accent-rgb), 0.42);
}


/* 进行中：全局任务面板 */
.sb-running { flex: none; padding: 8px 10px 10px; border-bottom: 1px solid var(--line); }
.sb-run-head { display: flex; align-items: center; gap: 7px; padding: 0 6px 6px; font-size: 12px; font-weight: 500; color: var(--txt-dim); }
.sb-run-head em { margin-left: auto; font-style: normal; font-size: 10px; padding: 1px 6px; border-radius: 8px; background: rgba(var(--accent-rgb), .14); color: var(--accent); }
.sb-run-pulse { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); animation: sbrun 1.2s ease-in-out infinite; }
@keyframes sbrun { 0%,100% { opacity: .35 } 50% { opacity: 1 } }
.sb-run-item { display: flex; flex-direction: column; gap: 4px; width: 100%; padding: 8px 9px; border-radius: var(--radius-s); text-align: left; cursor: pointer; }
.sb-run-item:hover { background: rgba(var(--w-rgb), .06); }
.sb-run-item.act { background: rgba(var(--accent-rgb), .09); }
.sb-run-item.wait { border-left: 2px solid #e5a03b; }
.sb-run-top { display: flex; align-items: center; gap: 6px; }
.sb-run-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; color: var(--txt); }
.sb-run-wait { flex: none; font-size: 10px; color: #e5a03b; }
.sb-run-stop { flex: none; width: 18px; height: 18px; line-height: 1; font-size: 9px; border-radius: 4px; color: var(--txt-dim); opacity: 0; transition: opacity .15s; }
.sb-run-item:hover .sb-run-stop, .sb-run-stop:focus-visible { opacity: 1; }
.sb-run-stop:hover { background: rgba(220, 80, 80, .16); color: #e06a6a; }
.sb-run-label { font-size: 11.5px; color: var(--accent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-run-meta { display: flex; gap: 10px; font-size: 10.5px; color: var(--txt-dim); }
.sb-run-bar { display: block; height: 3px; border-radius: 2px; background: rgba(var(--w-rgb), .1); overflow: hidden; }
.sb-run-bar i { display: block; height: 100%; background: var(--accent); transition: width .3s; }

/* 子代理任务树：挂在「进行中 / 最近任务」条目下面，默认折叠 */
.sb-agents { margin: 0 0 4px 12px; padding-left: 8px; border-left: 1px solid var(--line); }
.sb-agents.hist { margin-left: 6px; }
.sb-agents-head { display: flex; align-items: center; gap: 4px; padding: 2px 4px; font-size: 10.5px; color: var(--txt-dim); }
.sb-agents-head svg { transition: transform .15s; }
.sb-agents-head svg.open { transform: rotate(90deg); }
.sb-agent { display: flex; align-items: flex-start; gap: 6px; padding: 3px 4px; border-radius: 5px; font-size: 11px; color: var(--txt-dim); }
.sb-agent-ico { flex: none; width: 11px; text-align: center; font-size: 11px; }
.sb-agent.running .sb-agent-ico { color: var(--accent); }
.sb-agent.error .sb-agent-ico { color: #d9534f; }
.sb-agent.done .sb-agent-ico { color: #61afef; }
.sb-agent-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.sb-agent-task { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--txt); }
.sb-agent-meta { font-size: 10px; color: var(--txt-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-agent-retry { flex: none; font-size: 13px; line-height: 1; color: var(--txt-faint); opacity: .7; }
.sb-agent-retry:hover { opacity: 1; color: var(--accent); }

/* 最近任务历史 */
.sb-history { flex: none; padding: 8px 10px 10px; border-bottom: 1px solid var(--line); }
.sb-hist-head { display: flex; align-items: center; }
.sb-hist-toggle { display: flex; align-items: center; gap: 5px; flex: 1; font-size: 11.5px; color: var(--txt-dim); }
.sb-hist-toggle .chev.open { transform: rotate(90deg); }
.sb-hist-toggle em { font-style: normal; font-size: 10px; padding: 1px 6px; border-radius: 8px; background: rgba(var(--w-rgb), .08); }
.sb-hist-clear { color: var(--txt-dim); opacity: .6; }
.sb-hist-clear:hover { opacity: 1; color: var(--danger, #d9534f); }
.sb-hist-group { margin-top: 8px; }
.sb-hist-label { padding: 0 6px 3px; font-size: 10.5px; color: var(--txt-dim); }
.sb-hist-label.error { color: #d9534f; }
.sb-hist-label.stopped { color: #e5a03b; }
.sb-hist-item { display: flex; align-items: center; gap: 6px; width: 100%; padding: 5px 6px; border-radius: var(--radius-s); text-align: left; }
.sb-hist-item:hover { background: rgba(var(--w-rgb), .06); }
.sb-hist-ico { flex: none; width: 13px; text-align: center; font-size: 11px; color: var(--txt-dim); }
.sb-hist-item.done .sb-hist-ico { color: #61afef; }
.sb-hist-item.error .sb-hist-ico { color: #d9534f; font-weight: 500; }
.sb-hist-item.stopped .sb-hist-ico { color: #e5a03b; }
.sb-hist-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px; color: var(--txt); }
.sb-hist-meta { flex: none; font-size: 10px; color: var(--txt-dim); }

/* 操作区：普通导航行（WorkBuddy 式，无描边按钮、无快捷键标签） */
.sb-nav {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 12px 10px 8px;
}
.sb-nav-item {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 34px;
  padding: 0 8px;
  border-radius: var(--radius-s);
  color: var(--txt);
  font-size: 13.5px;
  font-weight: 500;
  text-align: left;
  transition: background 0.15s;
}
.sb-nav-item:hover {
  background: rgba(var(--w-rgb), 0.07);
}
.sb-nav-item.on {
  background: rgba(var(--w-rgb), 0.09);
  color: var(--accent-text);
}
.sb-nav-item .dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--txt-faint);
  opacity: 0.4;
  margin-left: auto;
}
.sb-nav-item .dot.on {
  background: var(--accent);
  opacity: 1;
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.16);
}
/* 导航组与列表区的分隔线（WorkBuddy 式分区） */
.sb-divider {
  flex: none;
  height: 1px;
  margin: 12px 12px 2px;
  background: var(--line-strong);
}

/* 滚动区 */
.sb-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overflow-x: hidden;
  padding: 2px 10px 12px;
  scrollbar-width: thin;
  scrollbar-color: rgba(var(--w-rgb), 0.14) transparent;
}
.sb-scroll::-webkit-scrollbar {
  width: 8px;
}
.sb-scroll::-webkit-scrollbar-thumb {
  background: rgba(var(--w-rgb), 0.14);
  border-radius: 4px;
  border: 2px solid transparent;
  background-clip: content-box;
}

.sb-sec {
  margin-top: 10px;
}
.sb-sec + .sb-sec {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--line-strong);
}
.sb-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 26px;
  padding: 0 6px 0 8px;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: var(--txt-dim);
  user-select: none;
}
.sb-sec-act {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
}
.sb-sec-act:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.sb-filter {
  height: 22px;
  max-width: 110px;
  padding: 0 4px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--txt-dim);
  font-size: 11.5px;
  font-family: inherit;
  outline: none;
  cursor: pointer;
  text-transform: none;
  letter-spacing: 0;
}
.sb-filter:hover {
  background: rgba(var(--w-rgb), 0.07);
  border-color: var(--line);
}
/* 分组标题：文件夹图标 + 组名 + 会话数 + 折叠箭头（WorkBuddy 式） */
.sb-group {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 28px;
  margin-top: 4px;
  padding: 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--txt-dim);
  border-radius: var(--radius-s);
  cursor: pointer;
  user-select: none;
}
.sb-group:hover {
  background: rgba(var(--w-rgb), 0.05);
  color: var(--txt);
}
.sb-group > :first-child {
  flex: none;
  color: var(--txt-faint);
}
.sb-group .n {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-group .c {
  flex: none;
  font-size: 10.5px;
  font-weight: 400;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.sb-group .chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.15s;
}
.sb-group .chev.open {
  transform: rotate(90deg);
}
/* 组内会话与普通条目同一条竖线（顶格，不额外缩进——用户要求对话列表全部对齐） */
.sb-item.in-group {
  padding-left: 10px;
}

/* 工作区行 */
.sb-ws {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 6px 0 4px;
  border-radius: var(--radius-s);
  color: var(--txt);
  cursor: pointer;
  user-select: none;
  position: relative;
}
.sb-ws:hover {
  background: rgba(var(--w-rgb), 0.06);
}
.sb-ws.act {
  color: var(--accent-text);
}
.sb-ws .chev {
  color: var(--txt-faint);
  transition: transform 0.15s;
}
.sb-ws .chev.open {
  transform: rotate(90deg);
}
.sb-ws > :nth-child(2) {
  color: var(--txt-dim);
}
.sb-ws.act > :nth-child(2) {
  color: var(--accent-text);
}
.sb-ws .t {
  flex: 1;
  min-width: 0;
  font-size: 13.5px;
  font-weight: 650;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-ws .t {
  color: inherit;
}
.sb-ws .miss {
  flex: none;
  font-size: 10.5px;
  color: var(--danger);
  opacity: 0.85;
}

/* 通用条目：标题用亮色（--conv-txt），在深色侧栏里更白更醒目；
   顶格对齐分区标题（10px），用户要求对话列表不做额外缩进 */
.sb-item {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 6px 0 10px;
  border-radius: var(--radius-s);
  color: var(--conv-txt);
  font-size: 13.5px;
  font-weight: 450;
  cursor: pointer;
  user-select: none;
  position: relative;
}
/* 工作区二级对话：缩进两格，一眼看出从属于上面的工作区 */
.sb-item.sub {
  padding-left: 30px;
}
/* 工作区右键菜单 */
.ws-menu-bd {
  position: fixed;
  inset: 0;
  z-index: 300;
}
.ws-menu {
  position: fixed;
  min-width: 170px;
  padding: 5px;
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: var(--shadow-pop);
  display: flex;
  flex-direction: column;
}
.ws-menu button {
  text-align: left;
  padding: 7px 12px;
  border-radius: 7px;
  font-size: 12.5px;
  color: var(--txt-dim);
}
.ws-menu button:hover {
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--txt);
}
.ws-menu button.danger {
  color: var(--danger);
}
.ws-menu button.danger:hover {
  background: rgba(var(--danger-rgb), 0.14);
}
/* 侧栏里的行内重命名输入（VSCode 式，原位改） */
.sb-rename {
  flex: 1;
  min-width: 0;
  height: 20px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--accent);
  background: var(--bg);
  color: var(--txt);
  font-size: 12.5px;
  outline: none;
}
.sb-item:hover {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
.sb-item.act {
  background: rgba(var(--w-rgb), 0.11);
  color: var(--txt);
  font-weight: 600;
}
.sb-item .t {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.star-mini {
  flex: none;
  display: inline-flex;
  align-items: center;
  align-self: center;
  color: #e8b339;
}
.sb-item .tag {
  flex: none;
  max-width: 70px;
  padding: 0 6px;
  height: 17px;
  line-height: 17px;
  border-radius: 5px;
  font-size: 10.5px;
  color: var(--txt-faint);
  background: rgba(var(--w-rgb), 0.06);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* hover 才出现的操作：绝对定位悬浮在行右端（渐变压住文字尾巴），不再把标题挤短 */
.acts {
  display: flex;
  align-items: center;
  gap: 1px;
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  padding-left: 22px;
  background: linear-gradient(to right, transparent, var(--bg-soft) 32%);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}
.hover-act {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}
.sb-item:hover .acts,
.sb-ws:hover .hover-act {
  opacity: 1;
  pointer-events: auto;
}
.acts button,
.hover-act {
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
}
.acts button:hover {
  background: rgba(var(--w-rgb), 0.12);
  color: var(--txt);
}
.acts button.danger:hover {
  color: var(--danger);
}
.sb-item:hover .tag {
  display: none;
}
/* 行尾相对时间（Kimi Code 式）：hover 时让位给操作按钮 */
.sb-time {
  flex: none;
  align-self: center;
  font-size: 10.5px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.sb-item:hover .sb-time {
  display: none;
}

.sb-empty {
  padding: 6px 8px 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--txt-faint);
}
.sb-empty .lnk {
  color: var(--accent-text);
  padding: 0 2px;
}
.sb-empty .lnk:hover {
  text-decoration: underline;
}
.sb-ws-empty {
  padding: 2px 8px 6px 43px;
  font-size: 12px;
  color: var(--txt-faint);
}

/* 底部 */
.sb-foot {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 8px;
  border-top: 1px solid var(--line-strong);
}
.sb-foot-item {
  display: flex;
  align-items: center;
  gap: 9px;
  height: 34px;
  padding: 0 8px;
  border-radius: var(--radius-s);
  color: var(--txt-dim);
  font-size: 13.5px;
  font-weight: 500;
  text-align: left;
}
.sb-foot-item:hover,
.sb-foot-item.on {
  background: rgba(var(--w-rgb), 0.07);
  color: var(--txt);
}
.sb-foot-item span:nth-child(2) {
  flex: 1;
}
.sb-foot-item .dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--txt-faint);
  opacity: 0.4;
}
.sb-foot-item .dot.on {
  background: var(--accent);
  opacity: 1;
  box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.16);
}
.sb-foot-item em {
  font-style: normal;
  font-size: 11px;
  font-weight: 600;
  color: var(--accent-text);
  min-width: 12px;
}
.sb-foot-item .ins-ico {
  flex: none;
  width: 16px;
  text-align: center;
  font-size: 15px;
  color: var(--txt-dim);
}

/* 会话分支树 */
.sb-tree-toggle {
  flex: none;
  height: 20px;
  padding: 0 7px;
  margin-left: auto;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
}
.sb-tree-toggle:hover {
  color: var(--txt);
  background: rgba(var(--w-rgb), 0.07);
}
.sb-sec-head .sb-tree-toggle + .sb-filter {
  margin-left: 6px;
}
.sb-tree-item {
  gap: 4px;
  min-height: 30px;
}
.sb-tree-caret {
  flex: none;
  width: 14px;
  height: 18px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 10px;
  line-height: 18px;
  cursor: pointer;
}
.sb-tree-caret:hover { color: var(--txt); }
.sb-tree-caret.ph { cursor: default; opacity: 0.45; }
.sb-tree-prefix {
  flex: none;
  white-space: pre;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 11px;
  color: var(--muted);
  opacity: 0.55;
}
.sb-tree-fork {
  flex: none;
  font-size: 12px;
  color: var(--accent-text);
  opacity: 0.8;
}
</style>
