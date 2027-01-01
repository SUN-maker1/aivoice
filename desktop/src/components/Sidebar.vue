<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { state, saveStore, newConv, startNewChat, toast, ui, removeJobsByConv, setFocus, type Conv, type Workspace } from '../lib/state'
import { openSettings, openWsSheet, openInbox, loadWorkspaces, pairDevices, apiHeaders, withToken, loadAgents, cancelChat, type AgentRow } from '../lib/api'
import { abortStream } from '../lib/chat'
import { removeArtifactsByConv } from '../lib/artifacts'
import { shell, toggleRemotePage, togglePluginsPage, toggleOfficePage, toggleBotPage, setSbW, SB_W_DEFAULT, persistShell } from '../lib/shell'
import { startLayoutDrag, isLayoutDragging } from '../lib/layoutDrag'
import { inboxVisibleCount } from '../lib/inbox'
import { t } from '../lib/i18n'
import Icon from './Icon.vue'
import SkydiveIcon from './SkydiveIcon.vue'
import { skydiveState, openSkydive, closeSkydive } from '../lib/skydiveBus'
import UiMenu from './ui/UiMenu.vue'
import UiMenuItem from './ui/UiMenuItem.vue'
import UiSpinner from './ui/UiSpinner.vue'
import UiListRow from './ui/UiListRow.vue'

/**
 * 标题超长时的「朦胧带过」（对齐 ChatGPT 侧栏）：右缘固定宽度渐隐，不是省略号。
 * 纯 CSS 做不到「只有溢出才渐隐」（短标题不该被 Fade），这里用 ResizeObserver 按行判定：
 * 挂载 / 侧栏拖拽改宽 / 标题改名后重算 scrollWidth，溢出才挂 .fade。
 */
const fadeRO = typeof ResizeObserver !== 'undefined' ? new ResizeObserver((entries) => {
  for (const e of entries) {
    const el = e.target as HTMLElement
    el.classList.toggle('fade', el.scrollWidth > el.clientWidth + 2)
  }
}) : null
const pendingFade = new WeakSet<HTMLElement>()
function checkFade(el: HTMLElement) {
  if (pendingFade.has(el)) return
  pendingFade.add(el)
  requestAnimationFrame(() => {
    pendingFade.delete(el)
    if (!isLayoutDragging() && el.isConnected) el.classList.toggle('fade', el.scrollWidth > el.clientWidth + 2)
  })
}
const vFade = {
  mounted(el: HTMLElement) {
    fadeRO?.observe(el)
    checkFade(el)
  },
  updated(el: HTMLElement) {
    if (!isLayoutDragging()) checkFade(el)
  },
  unmounted(el: HTMLElement) {
    fadeRO?.unobserve(el)
  },
}

/**
 * 桌面常驻侧栏（WorkBuddy / Claude Desktop 式）：
 *   品牌 + 收起  →  新对话 / 搜索  →  工作区树（二级对话）  →  收藏  →  按时间分组的对话  →  手机状态 / 设置
 * 数据与手机端完全一致（convs / workspaces / folder / starred），只是换了组织方式。
 */

onMounted(() => {
  void loadWorkspaces()
  void pollPhones()
  void pollAgents()
  void pollBot()
  phoneTimer = setInterval(() => void pollPhones(), 15000)
  agentTimer = setInterval(() => void pollAgents(), 5000)
  botTimer = setInterval(() => void pollBot(), 15000)
})
let phoneTimer: ReturnType<typeof setInterval> | undefined
let agentTimer: ReturnType<typeof setInterval> | undefined
let botTimer: ReturnType<typeof setInterval> | undefined
onUnmounted(() => {
  if (phoneTimer) clearInterval(phoneTimer)
  if (agentTimer) clearInterval(agentTimer)
  if (botTimer) clearInterval(botTimer)
})

/* ---------------- 宽度拖拽（右边缘）：双击复位；全屏 shield + 元素级 CSS 变量，拖拽帧不触发全文档样式重算 ---------------- */
let stopLayoutDrag: (() => void) | null = null
onUnmounted(() => { stopLayoutDrag?.(); stopLayoutDrag = null })
function startResize(e: PointerEvent) {
  const hostEl = (e.currentTarget as HTMLElement).closest('.sb') as HTMLElement | null
  stopLayoutDrag?.()
  stopLayoutDrag = startLayoutDrag({
    e,
    onMove: (x) => setSbW(x, false, hostEl),
    onEnd: (x) => { stopLayoutDrag = null; setSbW(x, true, hostEl) },
  })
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

/* ---------------- 飞书 BOT 运行状态（侧栏小圆点） ---------------- */
const botRunning = ref(false)
async function pollBot() {
  try {
    const r = await fetch('/api/feishu-bot/status', { headers: apiHeaders(), cache: 'no-store' })
    const j = await r.json()
    botRunning.value = !!(j?.ok && j?.running)
  } catch {
    /* 静默 */
  }
}

/* ---------------- 子代理任务数据（只给收件箱角标用；任务展示已并入收件箱） ---------------- */
const agentRows = ref<AgentRow[]>([])
async function pollAgents() {
  agentRows.value = await loadAgents()
}
/** 收件箱角标：与收件箱待办列表同一口径（lib/inbox.ts 计算后过滤已读），
 *  不再单独累加产物/任务数——之前列表里被划掉的条目角标还在计，出现「角标 1、打开全空」。 */
const inboxCount = computed(() => inboxVisibleCount(agentRows.value))

/* ---------------- 个人账号 + Skydive 悬浮球入口 ---------------- */
const userName = ref(localStorage.getItem('aivoice.profile.name') || t('个人账号'))
const editingUser = ref(false)
const userInputEl = ref<HTMLInputElement | null>(null)
function startEditUser() {
  editingUser.value = true
  nextTick(() => { userInputEl.value?.focus(); userInputEl.value?.select() })
}
function commitUserName() {
  const v = userName.value.trim() || t('个人账号')
  userName.value = v
  localStorage.setItem('aivoice.profile.name', v)
  editingUser.value = false
}
function cancelUserName() {
  userName.value = localStorage.getItem('aivoice.profile.name') || t('个人账号')
  editingUser.value = false
}
function toggleSkydive() {
  if (skydiveState.open) { closeSkydive(); return }
  openSkydive({ convId: state.activeId || undefined })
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
    if (!j?.ok) toast(j?.error || t('打开失败'))
  } catch {
    toast(t('打开失败'))
  }
}
function newConvFromMenu() {
  const m = wsMenu.value
  closeWsMenu()
  if (!m) return
  setFocus('') // 侧栏=导航动作：收掉还开着的弹层（如新建工作区表单），避免遮罩盖着新对话
  newConv(undefined, m.ws)
}
function manageWs() {
  closeWsMenu()
  openWsSheet()
}
/* ---------------- 对话右键菜单（重命名 / 收藏 / 删除） ---------------- */
const convMenu = ref<{ x: number; y: number; c: Conv } | null>(null)
function onConvMenu(e: MouseEvent, c: Conv) {
  e.preventDefault()
  e.stopPropagation()
  // 放不下时 UiMenu 会自己翻面 / 夹进视口，这里只记光标位置
  convMenu.value = { x: e.clientX, y: e.clientY, c }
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

/** 工作区下的对话：运行中的置顶（多任务并行时一眼看到谁在干活），其余按时间倒序 */
const convsByWs = computed(() => {
  const m = new Map<string, Conv[]>()
  for (const c of state.convs) {
    if (!c.ws) continue
    const arr = m.get(c.ws)
    if (arr) arr.push(c)
    else m.set(c.ws, [c])
  }
  for (const arr of m.values()) {
    arr.sort((a, b) => {
      const ar = state.streamingConvIds.includes(a.id) ? 1 : 0
      const br = state.streamingConvIds.includes(b.id) ? 1 : 0
      if (ar !== br) return br - ar
      return (b.ts || 0) - (a.ts || 0)
    })
  }
  return m
})

/** 会话标题展示：默认标题「新对话」跟随界面语言；自定义标题原样显示 */
function displayConvTitle(c: Conv): string {
  return !c.title || c.title === '新对话' ? t('nav.newChat') : c.title
}

/** 对话行 hover 摘要：标题重复时（「帮我编译一下我的工程」×3）能看出区别 */
function convHint(c: Conv): string {
  const first = (c.messages || []).find((m) => m.role === 'user')
  const text = typeof first?.content === 'string' ? first.content.replace(/\s+/g, ' ').trim().slice(0, 160) : ''
  const time = c.ts ? relTime(c.ts) : ''
  return text ? `${displayConvTitle(c)}\n${text}${time ? `\n· ${time}` : ''}` : `${displayConvTitle(c)}${time ? `\n· ${time}` : ''}`
}

function newWsConv(w: Workspace, e: Event) {
  e.stopPropagation()
  setFocus('') // 同 newConvFromMenu：侧栏导航动作先收弹层，否则新建工作区表单会一直盖着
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
  return [...list].sort((a, b) => {
    const ar = state.streamingConvIds.includes(a.id) ? 1 : 0
    const br = state.streamingConvIds.includes(b.id) ? 1 : 0
    if (ar !== br) return br - ar
    return (b.ts || 0) - (a.ts || 0)
  })
})

const starred = computed(() => plain.value.filter((c) => c.starred))

/* 行尾相对时间：统一成英文缩写（Kimi / Claude 同款）。
   之前 `m`/`h` 用英文、`天`/`月` 用中文，同一列里「6天 / 1m / 1h / 22m / 1天」混着排，
   宽度还忽长忽短，扫读时像没对齐。现在从分钟到年一条刻度到底，列宽也稳定。 */
function relTime(ts: number): string {
  const diff = Date.now() - (ts || 0)
  const m = Math.floor(diff / 60000)
  if (m < 1) return t('nav.justNow')
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  if (d < 7) return `${d}d`
  if (d < 30) return `${Math.floor(d / 7)}w`
  if (d < 365) return `${Math.floor(d / 30)}mo`
  return `${Math.floor(d / 365)}y`
}

/* WorkBuddy 式：按文件夹分组（组名带文件夹图标、可折叠），未分组归到「最近」。
   组内会话按时间倒序；「最近」永远排在最前。 */
const groups = computed(() => {
  const out: { label: string; folder: boolean; items: Conv[] }[] = []
  const idx = new Map<string, number>()
  for (const c of plain.value) {
    if (c.starred) continue
    const label = c.folder || ''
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
    if (!a.folder) return -1
    if (!b.folder) return 1
    return a.label.localeCompare(b.label)
  })
})

/* 分组折叠状态：默认全展开 */
const collapsedGroups = ref<Record<string, boolean>>({})
function toggleGroup(label: string) {
  collapsedGroups.value = { ...collapsedGroups.value, [label]: !collapsedGroups.value[label] }
}

const hasPlain = computed(() => state.convs.some((c) => !c.ws))

/* ---------------- 操作 ---------------- */
function pick(id: string) {
  // 切会话不用 View Transitions：正文列是个随滚动走的高盒子，做共享元素补间时
  // 旧快照会从上一段滚动位置滑到新位置，正好盖住已经渲染好的会话头。
  // 进场观感交给每条消息自己的 fade（styles/shell.css .msg）。
  // 侧栏在 scrim 之上是有意的（点入口直接切换而不是只关弹层），所以这里要主动收弹层，
  // 否则切了会话，设置/工作区表单等还盖在新会话上面。
  if (id !== state.activeId) setFocus('')
  if (shell.page !== 'chat') { shell.page = 'chat'; persistShell() }
  state.activeId = id
  saveStore()
}

function newChat() {
  setFocus('')
  if (shell.page !== 'chat') { shell.page = 'chat'; persistShell() }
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
  // 边界：删除 = 用户明确表示「这活儿不用干了」——立刻掐断本地流 + 取消服务端 agent 循环，
  // 否则对话没了，后台还在空烧 token / 调工具
  abortStream(id)
  cancelChat(null, id)
  state.deletedIds.push(id)
  state.convs = state.convs.filter((x) => x.id !== id)
  removeJobsByConv(id)
  removeArtifactsByConv(id) // 产物（截图很占空间）跟着对话一起清，别在收件箱里留「已删除的对话」孤儿
  if (state.activeId === id) state.activeId = state.convs[0]?.id || ''
  saveStore(true)
}

function onFolderFilter(e: Event) {
  state.folderFilter = (e.target as HTMLSelectElement).value
}

function onPhone() {
  // 中心视图整页开关（AutoClaw 式）：已停在该页再点就回到对话。
  // 两个整页互斥——toggleRemotePage 直接把 shell.page 设成 remote，插件中心自动卸载。
  ui.skills = false
  toggleRemotePage()
}

function onBot() {
  // BOT 整页（飞书机器人配置）：与插件中心/手机连接互斥，已在该页再点回对话
  ui.skills = false
  toggleBotPage()
}

function onPlugins() {
  // 插件中心整页：已停在该页再点就回对话。sync ui.skills 供 PluginCenter 内部 watch 用。
  const going = shell.page !== 'plugins'
  ui.skills = going
  togglePluginsPage()
}

function onOffice() {
  ui.skills = false
  toggleOfficePage()
}
</script>

<template>
  <aside v-if="shell.sidebar" class="sb">
    <div class="sb-resizer" :title="t('nav.resizeSb')" @pointerdown="startResize" @dblclick="resetW"></div>
    <nav class="sb-nav">
      <button class="sb-nav-item" :title="t('nav.newChatTip')" @click="newChat">
        <Icon name="plus" :size="16" />
        <span>{{ t('nav.newChat') }}</span>
      </button>
      <button class="sb-nav-item" :class="{ on: shell.page === 'office' }" title="AI 角色办公室：自己的团队、工位与协同办公" @click="onOffice">
        <Icon name="office" :size="16" />
        <span>AI 办公室</span>
      </button>
      <button class="sb-nav-item" :class="{ on: shell.page === 'plugins' }" :title="t('nav.pluginsTip')" @click="onPlugins">
        <Icon name="layers" :size="16" />
        <span>{{ t('nav.plugins') }}</span>
      </button>
      <button class="sb-nav-item" :class="{ on: shell.page === 'bot' }" :title="t('nav.botTip')" @click="onBot">
        <Icon name="bot" :size="16" />
        <span>{{ t('nav.bot') }}</span>
        <span class="dot" :class="{ on: botRunning }" :title="botRunning ? t('运行中') : t('未启用')"></span>
      </button>
      <button class="sb-nav-item" :class="{ on: shell.page === 'remote' }" :title="t('nav.phoneTip')" @click="onPhone">
        <Icon name="phone" :size="16" />
        <span>{{ t('nav.phone') }}</span>
        <span class="dot" :class="{ on: phoneOnline > 0 }" :title="phoneOnline ? t('nav.online', { n: String(phoneOnline) }) : t('nav.offline')"></span>
      </button>
    </nav>

    <div class="sb-divider"></div>

    <div class="sb-scroll">
      <!-- 工作区：一级工作区，二级对话 -->
      <div class="sb-sec">
        <div class="sb-sec-head">
          <span>{{ t('nav.workspaces') }}</span>
          <button class="sb-sec-act" :title="t('nav.manageWsShort')" @click="openWsSheet()"><Icon name="folder-plus" :size="14" /></button>
        </div>
        <div v-if="!state.workspaces.length" class="sb-empty">
          {{ t('nav.wsEmptyPre') }}<button class="lnk" @click="openWsSheet(true)">{{ t('nav.wsEmptyAdd') }}</button>{{ t('nav.wsEmptyPost') }}
        </div>
        <template v-for="w in state.workspaces" :key="w.id">
          <UiListRow
            class="sb-ws"
            size="sm"
            hover-actions
            :title="t('nav.wsTip', { path: w.path })"
            @click="toggleWs(w.id)"
            @contextmenu="onWsMenu($event, w)"
          >
            <template #icon>
              <Icon class="chev" :class="{ open: !wsCollapsed.has(w.id) }" name="chevron-right" :size="12" />
              <Icon class="ws-ico" name="folder" :size="15" />
            </template>
            <span class="t" :title="w.path">{{ w.name }}</span>
            <template #trailing><span v-if="w.exists === false" class="miss" :title="t('nav.wsMissing')"></span></template>
            <template #actions>
              <button :title="t('nav.newChatInWs')" @click="newWsConv(w, $event)"><Icon name="plus" :size="14" /></button>
            </template>
          </UiListRow>
          <template v-if="!wsCollapsed.has(w.id)">
            <UiListRow
              v-for="c in convsByWs.get(w.id) || []"
              :key="c.id"
              class="sb-item sub"
              size="sm"
              hover-actions
              :title="convHint(c)"
              :active="c.id === state.activeId"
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
              <span v-else class="t" v-fade>{{ displayConvTitle(c) }}</span>
              <template #trailing>
                <span v-if="c.starred" class="star-mini" :title="t('nav.starred')"><Icon name="star-filled" :size="11" /></span>
                <UiSpinner v-if="state.streamingConvIds.includes(c.id)" :title="t('nav.running')" />
                <span v-else class="sb-time">{{ relTime(c.ts) }}</span>
              </template>
              <template #actions>
                <button :title="c.starred ? t('nav.unstar') : t('nav.star')" @click="star(c.id, $event)"><Icon :name="c.starred ? 'star-filled' : 'star'" :size="13" /></button>
                <button class="danger" :title="t('nav.delete')" @click="del(c.id, $event)"><Icon name="close" :size="13" /></button>
              </template>
            </UiListRow>
          </template>
        </template>
      </div>

      <!-- 收藏 -->
      <div v-if="starred.length" class="sb-sec">
        <div class="sb-sec-head"><span>{{ t('nav.starred') }}</span></div>
        <UiListRow
          v-for="c in starred"
          :key="c.id"
          class="sb-item"
          size="sm"
          hover-actions
          :title="convHint(c)"
          :active="c.id === state.activeId"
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
          <span v-else class="t" v-fade>{{ displayConvTitle(c) }}</span>
          <template #trailing>
            <span v-if="c.folder" class="tag">{{ c.folder }}</span>
            <UiSpinner v-if="state.streamingConvIds.includes(c.id)" :title="t('nav.running')" />
            <span v-else class="sb-time">{{ relTime(c.ts) }}</span>
          </template>
          <template #actions>
            <button :title="t('nav.unstar')" @click="star(c.id, $event)"><Icon name="star-filled" :size="13" /></button>
            <button class="danger" :title="t('nav.delete')" @click="del(c.id, $event)"><Icon name="close" :size="13" /></button>
          </template>
        </UiListRow>
      </div>

      <!-- 对话：按文件夹分组的普通列表 -->
      <div v-if="state.convs.length || !state.workspaces.length" class="sb-sec">
        <div class="sb-sec-head">
          <span>{{ t('nav.chats') }}</span>
          <select
            v-if="folderNames.length"
            class="sb-filter"
            :value="state.folderFilter"
            :title="t('nav.filterFolder')"
            @change="onFolderFilter"
          >
            <option value="">{{ t('nav.all') }}</option>
            <option value="__ungrouped__">{{ t('nav.ungrouped') }}</option>
            <option v-for="f in folderNames" :key="f" :value="f">{{ f }}</option>
          </select>
        </div>
        <template v-for="g in groups" :key="g.label">
          <!-- 只有一个「最近」组时不显示分组行，直接列会话（WorkBuddy 式）；有文件夹时才分组折叠 -->
          <div v-if="groups.length > 1" class="sb-group" @click="toggleGroup(g.label)">
            <Icon :name="g.folder ? 'folder' : 'clock'" :size="14" />
            <span class="n">{{ g.folder ? g.label : t('nav.recent') }}</span>
            <span class="c">{{ g.items.length }}</span>
            <svg class="chev" :class="{ open: !collapsedGroups[g.label] }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
          </div>
          <template v-if="!collapsedGroups[g.label]">
            <UiListRow
              v-for="c in g.items"
              :key="c.id"
              class="sb-item"
              :class="{ 'in-group': groups.length > 1 }"
              size="sm"
              hover-actions
              :title="convHint(c)"
              :active="c.id === state.activeId"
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
              <span v-else class="t" v-fade>{{ displayConvTitle(c) }}</span>
              <template #trailing>
                <UiSpinner v-if="state.streamingConvIds.includes(c.id)" :title="t('nav.running')" />
                <span v-else class="sb-time">{{ relTime(c.ts) }}</span>
              </template>
              <template #actions>
                <button :title="t('nav.star')" @click="star(c.id, $event)"><Icon name="star" :size="13" /></button>
                <button class="danger" :title="t('nav.delete')" @click="del(c.id, $event)"><Icon name="close" :size="13" /></button>
              </template>
            </UiListRow>
          </template>
        </template>
        <div v-if="!plain.length" class="sb-empty">
          {{ hasPlain ? t('nav.noChatsFilter') : t('nav.noPlainChats') }}
        </div>
      </div>
    </div>

    <div class="sb-foot">
      <button class="sb-foot-item" :title="t('nav.inboxTip')" @click="openInbox()">
        <Icon name="message" :size="16" />
        <span>{{ t('nav.inbox') }}</span>
        <em v-if="inboxCount">{{ inboxCount > 99 ? '99+' : inboxCount }}</em>
      </button>
      <button class="sb-foot-item" @click="openSettings(false)">
        <Icon name="settings" :size="16" />
        <span>{{ t('nav.settings') }}</span>
      </button>
      <div class="sb-account-row">
        <div class="sb-account-left" :title="t('个人账号（点击修改昵称）')">
          <button type="button" class="sb-avatar" @click="startEditUser">{{ userName.slice(0, 1).toUpperCase() }}</button>
          <input
            v-if="editingUser" ref="userInputEl" v-model="userName"
            class="sb-account-input" maxlength="24"
            @keydown.enter="commitUserName" @keydown.esc="cancelUserName" @blur="commitUserName"
          />
          <button v-else type="button" class="sb-account-name" @click="startEditUser">{{ userName }}</button>
        </div>
        <button
          type="button" class="sb-skydive-btn" :class="{ on: skydiveState.open }"
          :aria-label="skydiveState.open ? t('停止 Skydive') : t('打开 Skydive')"
          :data-tip="skydiveState.open ? t('停止 Skydive') : t('打开 Skydive')"
          @click="toggleSkydive"
        >
          <SkydiveIcon :size="22" :active="skydiveState.open" />
        </button>
      </div>
    </div>
  </aside>

  <!-- 对话右键菜单 -->
  <UiMenu :open="!!convMenu" :point="convMenu" :label="t('nav.chatActions')" @close="closeConvMenu">
    <UiMenuItem @click="startRenameConv">{{ t('nav.rename') }}</UiMenuItem>
    <UiMenuItem @click="starFromMenu">{{ convMenu?.c.starred ? t('nav.unstar') : t('nav.star') }}</UiMenuItem>
    <UiMenuItem danger @click="delFromMenu">{{ t('nav.deleteChat') }}</UiMenuItem>
  </UiMenu>

  <!-- 工作区右键菜单 -->
  <UiMenu :open="!!wsMenu" :point="wsMenu" :label="t('nav.manageWs')" @close="closeWsMenu">
    <UiMenuItem @click="revealWs">{{ t('nav.openFolder') }}</UiMenuItem>
    <UiMenuItem @click="newConvFromMenu">{{ t('nav.newChatInWs') }}</UiMenuItem>
    <UiMenuItem @click="manageWs">{{ t('nav.manageWs') }}</UiMenuItem>
  </UiMenu>
</template>

<style scoped>
/* 对话正在处理时的转圈用 UiSpinner */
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
  /* 雾面质感（对齐 ChatGPT 侧栏）：不再是纯 --bg-soft 一块底色。
     三层极淡渐变叠出纵深——左上角一点品牌色光晕、右下角提亮、纵向中间微凸；
     再铺一层 SVG 噪点纹理当「磨砂」。浅色系下 --w-rgb 翻转成黑，同一套值自动成立。 */
  background:
    radial-gradient(130% 55% at 0% 0%, rgba(var(--accent-rgb), 0.06), transparent 60%),
    radial-gradient(120% 62% at 100% 105%, rgba(var(--w-rgb), 0.05), transparent 62%),
    linear-gradient(180deg, rgba(var(--w-rgb), 0.035), rgba(var(--w-rgb), 0.012) 38%, rgba(var(--w-rgb), 0) 72%);
  background-color: var(--bg-soft);
  border-right: 1px solid var(--line-strong);
}
/* 磨砂噪点层：feTurbulence 生成的细颗粒，压在底色之上、内容之下 */
.sb::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)' opacity='0.05'/%3E%3C/svg%3E");
}
/* 内容层抬到噪点之上（::before 是首个子节点，无定位的滚动区/脚部会压在它上面，显式保险） */
.sb > * {
  position: relative;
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
.sb-run-bar i { display: block; height: 100%; background: var(--accent); transition: width var(--dur-3) var(--ease-out); }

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
  --ui-row-pad: 0 6px 0 10px;
}

/* 工作区行：骨架在 UiListRow（sm 尺寸），这里只改外观变量和行内文字。
   注意：工作区行**不做选中态**——选中的是它下面的那条对话，父行再铺一层底色会变成
   「两行一起高亮」，看着像选了两个东西。工作区只当分组标题用。 */
.sb-ws {
  --ui-row-pad: 0 6px 0 4px;
  --ui-row-fg: var(--txt);
}
.sb-ws .chev {
  color: var(--txt-faint);
  transition: transform 0.15s;
}
.sb-ws .chev.open {
  transform: rotate(90deg);
}
.sb-ws .ws-ico {
  color: var(--txt-faint);
}
/* 项目名是「分组标签」，不是内容：字号小一档、字重中等、颜色降到 faint。
   之前 13.5px / 650 / 近白，和下面的对话名（12.5px / 450）抢视线，
   扫读侧栏时两个层级分不开，整列看着一样重。 */
.sb-ws .t {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 500;
  letter-spacing: 0.01em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt-faint);
}
.sb-ws:hover .t {
  color: var(--txt-dim);
}
/* 路径失效不再用红字（红色只留给真正阻断操作的状态），
   降成一个淡淡的警示点，详情走 title 提示 */
.sb-ws .miss {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--danger);
  opacity: 0.55;
}

/* 通用条目：标题用亮色（--conv-txt），在深色侧栏里更白更醒目；
   顶格对齐分区标题（10px），用户要求对话列表不做额外缩进 */
.sb-item {
  --ui-row-fg: var(--conv-txt);
  --ui-row-fw: 450;
}
/* 工作区二级对话：缩进两格，一眼看出从属于上面的工作区 */
.sb-item.sub {
  --ui-row-pad: 0 6px 0 30px;
}
/* 工作区右键菜单 */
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
.sb-item.act {
  color: var(--txt);
  font-weight: 600;
}
.sb-item .t {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
/* 超长标题：右缘 22px 渐隐「朦胧带过」（ChatGPT 侧栏式），由 v-fade 指令判定溢出后挂 .fade，
   短标题不受影响；hover 时行尾操作区自带同色渐变压上来，两者衔接 */
.sb-item .t.fade {
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent);
  mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent);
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

/* hover 才出现的操作：定位 / 显隐 / 渐变压住文字尾巴都交给 UiListRow（hoverActions） */
.ui-row-acts button {
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
}
.ui-row-acts button:hover {
  background: rgba(var(--w-rgb), 0.12);
  color: var(--txt);
}
.ui-row-acts button.danger:hover {
  color: var(--danger);
}
/* 行尾相对时间（Kimi Code 式）：hover 时由 UiListRow 让位给操作按钮 */
.sb-time {
  flex: none;
  align-self: center;
  font-size: 10.5px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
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
/* 空工作区不再挂任何提示：hover 弹出「还没有对话」被用户视为干扰，零占位零弹窗 */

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
.sb-account-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 5px;
  padding: 5px 6px 4px 8px;
  border-radius: 12px;
  background: rgba(var(--w-rgb), 0.035);
  border: 1px solid rgba(var(--w-rgb), 0.06);
}
.sb-account-left {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  flex: 1;
}
.sb-avatar {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: none;
  background: linear-gradient(135deg, #3b82f6, #6366f1);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.sb-account-name {
  flex: 1;
  min-width: 0;
  text-align: left;
  border: none;
  background: transparent;
  color: var(--txt);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  padding: 3px 0;
}
.sb-account-input {
  flex: 1;
  min-width: 0;
  height: 26px;
  border-radius: 6px;
  border: 1px solid var(--accent, #3b82f6);
  background: var(--bg, #1e1e1e);
  color: var(--txt);
  font-size: 12.5px;
  padding: 0 6px;
  outline: none;
}
.sb-skydive-btn {
  position: relative;
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  border: none;
  background: transparent;
  color: rgba(var(--w-rgb), 0.46);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background .18s ease, color .18s ease, transform .12s var(--ease-press, ease);
}
.sb-skydive-btn:active { transform: scale(.9); }
.sb-skydive-btn:hover { background: rgba(var(--w-rgb), 0.08); color: rgba(var(--w-rgb), 0.78); }
.sb-skydive-btn.on { color: #2f9bff; background: transparent; }
.sb-skydive-btn.on:hover { background: rgba(var(--w-rgb), 0.08); }
.sb-skydive-btn::after {
  content: attr(data-tip);
  position: absolute;
  bottom: calc(100% + 10px);
  left: 50%;
  transform: translateX(-50%) translateY(3px);
  padding: 6px 13px;
  border-radius: 999px;
  background: #1b1c1f;
  color: #f5f6f8;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  box-shadow: 0 4px 14px rgba(0,0,0,.22);
  opacity: 0;
  pointer-events: none;
  transition: opacity .16s ease, transform .16s ease;
  z-index: 200;
}
.sb-skydive-btn:hover::after { opacity: 1; transform: translateX(-50%) translateY(0); transition-delay: .35s; }

</style>
