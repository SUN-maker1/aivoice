import { reactive } from 'vue'

/** 桌面壳层状态：三栏布局的开合 + 命令面板。与业务 state 分离，只管「界面长什么样」。 */

export type PanelTab = 'files' | 'code' | 'terminal' | 'todo' | 'preview' | 'agents' | 'artifacts' | 'computer'

/** 「代码」页内的子页签：本轮变更（AI 读写记录）/ Git 仓库（真实状态） */
export type CodeSub = 'changes' | 'git' | 'checkpoints'

/** 兼容旧调用：'changes' / 'git' 自动落到「代码」页对应子页签 */
export type PanelTabRequest = PanelTab | 'changes' | 'git'

/** 中心视图页面：chat = 对话（默认），remote = 远程控制，plugins = 插件中心，office = AI 办公室，bot = 飞书 BOT */
export type CenterPage = 'chat' | 'remote' | 'plugins' | 'office' | 'bot'

const LS = 'aivoice.shell.v1'

/** 侧栏默认宽度：248px（1280 窗口下约占 19%），聊天区拿剩下的，视觉重心才在中间 */
export const SB_W_DEFAULT = 248
export const SB_W_MIN = 208
export const SB_W_MAX = 380

const ALL_TABS: PanelTab[] = ['files', 'code', 'terminal', 'todo', 'preview', 'agents', 'artifacts', 'computer']

export const PANEL_W_DEFAULT = 340
/* 预览放大态的宽度：仅当用户主动点「放大预览」时启用；平时预览与其它页签共用 panelW，
   点开预览不再改变面板大小。预览页仍能拖宽/放大，那是显式操作，不再是切页的副作用。 */
const PREVIEW_W_MIN = 520
function previewDefault() {
  return Math.max(PREVIEW_W_MIN, Math.min(860, Math.round((typeof window === 'undefined' ? 1280 : window.innerWidth) * 0.52)))
}
/** 面板上限：普通态最多占窗口宽 78% 且给侧栏+中栏留 ≥680px（不再硬顶 640）；放大态去掉 1120 硬顶，只给中栏+最小侧栏留 540px。
 *  zoomed 用显式布尔传参：load() 阶段 shell 尚未初始化，本函数必须是纯函数、不能读 shell。 */
function panelMax(zoomed = false): number {
  const w = typeof window === 'undefined' ? 1280 : window.innerWidth
  return zoomed ? Math.max(PREVIEW_W_MIN, w - 540) : Math.max(320, Math.min(Math.round(w * 0.78), w - 680))
}

function load(): {
  sidebar: boolean
  panel: boolean
  tab: PanelTab
  codeSub: CodeSub
  panelW: number
  previewW: number
  previewZoom: boolean
  sbW: number
  page: CenterPage
  openTabs: PanelTab[]
} {
  try {
    const j = JSON.parse(localStorage.getItem(LS) || '{}')
    // 旧版存的是 changes/git 两个独立页签，统一迁到 code + 子页签
    const codeSub: CodeSub = j.codeSub === 'git' || j.tab === 'git' ? 'git' : j.codeSub === 'checkpoints' || j.tab === 'checkpoints' ? 'checkpoints' : 'changes'
    const rawTab = j.tab === 'changes' || j.tab === 'git' || j.tab === 'checkpoints' ? 'code' : j.tab
    const tab: PanelTab = rawTab === 'code' || rawTab === 'terminal' || rawTab === 'todo' || rawTab === 'preview' || rawTab === 'agents' || rawTab === 'artifacts' || rawTab === 'computer' ? rawTab : 'files'
    const panelW = Math.min(panelMax(false), Math.max(320, Math.round(Number(j.panelW) || (tab === 'computer' ? 440 : PANEL_W_DEFAULT))))
    // 放大态宽度：老版本没有 previewW 时用「窗口宽度的一半左右」起步
    const previewW = Math.min(panelMax(true), Math.max(320, Math.round(Number(j.previewW) || previewDefault())))
    const previewZoom = j.previewZoom === true
    const sbW = Math.min(SB_W_MAX, Math.max(SB_W_MIN, Math.round(Number(j.sbW) || SB_W_DEFAULT)))
    const page: CenterPage = j.page === 'remote' || j.page === 'plugins' || j.page === 'office' || j.page === 'bot' ? j.page : 'chat'
    // Kimi Code 式可关闭标签：只渲染用户打开过的，默认文件页；兼容旧数据（缺失时把当前 tab 放进去）
    const openTabs: PanelTab[] = Array.isArray(j.openTabs)
      ? (j.openTabs.filter((t: unknown) => ALL_TABS.includes(t as PanelTab)) as PanelTab[])
      : [tab]
    const finalTabs = openTabs.length ? openTabs : [tab]
    if (!finalTabs.includes(tab)) finalTabs.push(tab)
    const out = { sidebar: j.sidebar !== false, panel: j.panel === true, tab, codeSub, panelW, previewW, previewZoom, sbW, page, openTabs: finalTabs }
    // 深链：#panel=files|code|changes|git|phone 直接展开右面板对应页（手机配对链接 / 截图 / 分享都能用）
    const m = /^#panel=(files|code|changes|git|checkpoints|terminal|preview|agents|artifacts|computer)$/.exec(location.hash)
    if (m) {
      out.panel = true
      if (m[1] === 'changes' || m[1] === 'git' || m[1] === 'checkpoints') {
        out.tab = 'code'
        out.codeSub = m[1] as CodeSub
      } else {
        out.tab = m[1] as PanelTab
        if (!out.openTabs.includes(out.tab)) out.openTabs.push(out.tab)
      }
      history.replaceState(null, '', location.pathname + location.search)
    }
    return out
  } catch {
    return { sidebar: true, panel: false, tab: 'files', codeSub: 'changes', panelW: PANEL_W_DEFAULT, previewW: previewDefault(), previewZoom: false, sbW: SB_W_DEFAULT, page: 'chat', openTabs: ['files'] }
  }
}

export const shell = reactive(load())

export function persistShell() {
  try {
    localStorage.setItem(
      LS,
      JSON.stringify({
        sidebar: shell.sidebar,
        panel: shell.panel,
        tab: shell.tab,
        codeSub: shell.codeSub,
        panelW: shell.panelW,
        previewW: shell.previewW,
        previewZoom: shell.previewZoom,
        sbW: shell.sbW,
        page: shell.page,
        openTabs: shell.openTabs,
      }),
    )
  } catch {
    /* 存储满了就下次再记 */
  }
}

/* ---------------- 中心视图页面（对话 / 远程控制） ---------------- */

/** 切到远程控制整页；已停在该页再调一次返回对话 */
export function toggleRemotePage() {
  shell.page = shell.page === 'remote' ? 'chat' : 'remote'
  persistShell()
}

export function openRemotePage() {
  if (shell.page !== 'remote') {
    shell.page = 'remote'
    persistShell()
  }
}

export function closeRemotePage() {
  if (shell.page !== 'chat') {
    shell.page = 'chat'
    persistShell()
  }
}

/** 切到插件中心整页；已在该页再调一次返回对话 */
export function togglePluginsPage() {
  shell.page = shell.page === 'plugins' ? 'chat' : 'plugins'
  persistShell()
}

export function openPluginsPage() {
  if (shell.page !== 'plugins') {
    shell.page = 'plugins'
    persistShell()
  }
}

export function closePluginsPage() {
  if (shell.page !== 'chat') {
    shell.page = 'chat'
    persistShell()
  }
}

export function toggleOfficePage() {
  shell.page = shell.page === 'office' ? 'chat' : 'office'
  persistShell()
}

export function openOfficePage() {
  if (shell.page !== 'office') {
    shell.page = 'office'
    persistShell()
  }
}

/** 切到 BOT 整页（飞书机器人配置）；已在该页再调一次返回对话 */
export function toggleBotPage() {
  shell.page = shell.page === 'bot' ? 'chat' : 'bot'
  persistShell()
}

export function closeBotPage() {
  if (shell.page !== 'chat') {
    shell.page = 'chat'
    persistShell()
  }
}

/* ---------------- 侧栏宽度（可拖拽） ---------------- */
/** 当前页实际生效的面板宽度（存的值可能来自旧窗口尺寸，这里按当前窗口再夹一次） */
let dragPanelW: number | null = null
let dragSbW: number | null = null

function panelWidth(tab: PanelTab = shell.tab): number {
  // 预览只有在用户主动放大后才用宽视口；切到预览页本身与其它页签一样沿用 panelW，不再改变大小。
  const zoomed = tab === 'preview' && shell.previewZoom
  const want = dragPanelW ?? (zoomed ? shell.previewW : tab === 'computer' ? Math.max(shell.panelW, 420) : shell.panelW)
  return Math.min(Math.max(want, 320), panelMax(zoomed))
}
/** 侧栏最多占多少：给中栏留 ≥480px，右面板开着时再把它的宽度扣掉 */
function sbMax() {
  const panel = shell.panel ? panelWidth() : 0
  return Math.max(SB_W_MIN, Math.min(SB_W_MAX, window.innerWidth - panel - 520))
}
let lastRootSbW = ''
function applySbW(targetEl?: HTMLElement | null) {
  const w = Math.min(dragSbW ?? shell.sbW, sbMax())
  if (targetEl) {
    // 拖拽过程只改侧栏元素自身的 CSS 变量（继承范围限于该子树），避免写 :root 触发全文档自定义属性重算
    const v = w + 'px'
    if (targetEl.style.getPropertyValue('--sb-w') !== v) targetEl.style.setProperty('--sb-w', v)
    return
  }
  const v = w + 'px'
  if (lastRootSbW !== v) {
    lastRootSbW = v
    document.documentElement.style.setProperty('--sb-w', v)
  }
}
applySbW()

/** 拖拽/复位侧栏宽度：208–380px，且永远给中栏留够可读宽度。
 *  persist=false 用于拖拽过程（只改 CSS 变量，不写响应式字段也不落盘，避免每帧触发组件重渲染） */
export function setSbW(w: number, persist = true, targetEl?: HTMLElement | null) {
  const v = Math.round(Math.min(Math.max(w, SB_W_MIN), sbMax()))
  if (!persist) {
    dragSbW = v
    applySbW(targetEl)
    return
  }
  dragSbW = null
  shell.sbW = v
  if (targetEl) targetEl.style.removeProperty('--sb-w')
  applySbW()
  persistShell()
}

/* 面板宽度：写进 CSS 变量立即生效。窄窗口（≤1180）撤掉内联值，交给媒体查询收紧，避免挤压聊天区 */
let lastRootPanelW: string | null = null
export function applyPanelW(targetEl?: HTMLElement | null) {
  if (window.innerWidth <= 1180) {
    if (lastRootPanelW !== null) {
      lastRootPanelW = null
      document.documentElement.style.removeProperty('--panel-w')
    }
    if (targetEl) targetEl.style.removeProperty('--panel-w')
    return
  }
  const v = panelWidth() + 'px'
  if (targetEl) {
    if (targetEl.style.getPropertyValue('--panel-w') !== v) targetEl.style.setProperty('--panel-w', v)
    return
  }
  if (lastRootPanelW !== v) {
    lastRootPanelW = v
    document.documentElement.style.setProperty('--panel-w', v)
  }
}
/** 标签切换 / 深链等直接改 shell.tab 的地方，必须同步一次布局宽度 */
export function applyLayout() {
  applyPanelW()
  applySbW()
}

/* 按钮触发的宽度变化（放大预览 / 双击复位 / 切离放大态）走这里：短暂挂 .layout-anim
   让 flex-basis 过渡。拖拽调宽（setPanelW）不经过此函数，因此全程无过渡、1:1 跟手。 */
let layoutAnimTimer = 0
function withLayoutAnim(update: () => void) {
  const root = document.documentElement
  const anim = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (anim) root.classList.add('layout-anim')
  update()
  if (layoutAnimTimer) window.clearTimeout(layoutAnimTimer)
  layoutAnimTimer = window.setTimeout(() => {
    root.classList.remove('layout-anim')
    layoutAnimTimer = 0
  }, 380) // 略长于 --dur-3(320ms)，留缓冲避免动画尾巴被截断
}
applyPanelW()
window.addEventListener('resize', () => {
  applyPanelW()
  applySbW()
})

/** 拖拽调宽：预览与其它页签共用 panelW（上限 panelMax(false)，可达窗口宽 78%）；放大态才改 previewW（上限 panelMax(true)）。
 *  左栏宽度由 applySbW 自动收紧。persist=false 用于拖拽过程（松手才落盘）。 */
export function setPanelW(w: number, persist = true, targetEl?: HTMLElement | null) {
  const zoomed = shell.tab === 'preview' && shell.previewZoom
  const v = Math.round(Math.min(Math.max(w, 320), panelMax(zoomed)))
  if (!persist) {
    dragPanelW = v
    applyPanelW(targetEl)
    applySbW() // 内部去重：值没变时零 DOM 写入
    return
  }
  dragPanelW = null
  if (targetEl) targetEl.style.removeProperty('--panel-w')
  if (zoomed) {
    shell.previewW = v
    // 放大态下拖窄到上限以下就退出放大，回到统一的 panelW 体系
    if (v < panelMax(true) - 2) {
      shell.previewZoom = false
      shell.panelW = v
    }
  } else {
    shell.panelW = v
  }
  applyPanelW()
  applySbW() // 面板变宽可能挤压中栏，侧栏跟着收紧
  if (persist) persistShell()
}
/** 双击复位：统一回到默认宽度，放大态一并退出（带过渡） */
export function resetPanelW() {
  withLayoutAnim(() => {
    shell.panelW = PANEL_W_DEFAULT
    shell.previewW = previewDefault()
    shell.previewZoom = false
    applyLayout()
  })
  persistShell()
}
/** 预览页「放大/还原」：一键占满可用宽度，并把侧栏临时收到最窄；再点回到普通宽度。
 *  这是显式操作——点开预览页本身不再改变大小，只有主动点这个按钮才放大（带过渡）。 */
export function togglePreviewZoom() {
  withLayoutAnim(() => {
    if (shell.previewZoom) {
      shell.previewZoom = false
    } else {
      shell.previewW = panelMax(true)
      shell.sbW = Math.min(shell.sbW, SB_W_MIN)
      shell.previewZoom = true
    }
    applyLayout()
  })
  persistShell()
}

export function toggleSidebar() {
  shell.sidebar = !shell.sidebar
  persistShell()
}

/** 不传 tab：纯开合（开着就关、关着就开）；传 tab：已停在该页再点就收起，否则切到该页并展开 */
export function togglePanel(tab?: PanelTabRequest) {
  if (!tab) {
    shell.panel = !shell.panel
  } else {
    const { tab: t, sub } = resolveTab(tab)
    if (shell.panel && shell.tab === t && (!sub || shell.codeSub === sub)) {
      shell.panel = false
    } else {
      shell.panel = true
      shell.tab = t
      if (sub) shell.codeSub = sub
      if (!shell.openTabs.includes(t)) shell.openTabs.push(t)
    }
  }
  applyLayout()
  persistShell()
}

/** 把旧版 'changes' / 'git' 请求解析成 code 页 + 子页签 */
function resolveTab(tab: PanelTabRequest): { tab: PanelTab; sub?: CodeSub } {
  if (tab === 'changes' || tab === 'git') return { tab: 'code', sub: tab }
  return { tab }
}

export function setPanelTab(tab: PanelTabRequest) {
  const { tab: t, sub } = resolveTab(tab)
  shell.tab = t
  if (sub) shell.codeSub = sub
  if (!shell.openTabs.includes(t))   shell.openTabs.push(t)
  shell.panel = true
  // 放大态是预览页的临时视图：切到别的页就清掉，避免下次点预览时被残留状态撑宽
  if (t !== 'preview' && shell.previewZoom) shell.previewZoom = false
  applyLayout()
  persistShell()
}

/** 关闭单个面板标签：关掉当前页就切到相邻页；全关完则收起整个右面板 */
export function closePanelTab(tab: PanelTab) {
  const idx = shell.openTabs.indexOf(tab)
  if (idx < 0) return
  shell.openTabs.splice(idx, 1)
  if (shell.openTabs.length === 0) {
    shell.panel = false
  } else if (shell.tab === tab) {
    // 优先保留右边一个，没有就取左边一个
    shell.tab = shell.openTabs[Math.min(idx, shell.openTabs.length - 1)]
  }
  applyLayout()
  persistShell()
}

export function closePanel() {
  shell.panel = false
  if (shell.previewZoom) shell.previewZoom = false
  applyLayout()
  persistShell()
}

/* ---------------- 命令面板（Ctrl+K） ---------------- */
export const palette = reactive({ open: false })

export function openPalette() {
  palette.open = true
}

export function closePalette() {
  palette.open = false
}

export function togglePalette() {
  palette.open = !palette.open
}
