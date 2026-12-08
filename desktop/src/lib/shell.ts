import { reactive } from 'vue'

/** 桌面壳层状态：三栏布局的开合 + 命令面板。与业务 state 分离，只管「界面长什么样」。 */

export type PanelTab = 'files' | 'changes' | 'git' | 'terminal' | 'preview'

/** 中心视图页面：chat = 对话（默认），remote = 远程控制（AutoClaw 式整页） */
export type CenterPage = 'chat' | 'remote'

const LS = 'aivoice.shell.v1'

/** 侧栏默认宽度：248px（1280 窗口下约占 19%），聊天区拿剩下的，视觉重心才在中间 */
export const SB_W_DEFAULT = 248
export const SB_W_MIN = 208
export const SB_W_MAX = 380

function load(): {
  sidebar: boolean
  panel: boolean
  tab: PanelTab
  panelW: number
  sbW: number
  page: CenterPage
} {
  try {
    const j = JSON.parse(localStorage.getItem(LS) || '{}')
    const tab: PanelTab = j.tab === 'changes' || j.tab === 'git' || j.tab === 'terminal' || j.tab === 'preview' ? j.tab : 'files'
    const panelW = Math.min(640, Math.max(320, Math.round(Number(j.panelW) || 340)))
    const sbW = Math.min(SB_W_MAX, Math.max(SB_W_MIN, Math.round(Number(j.sbW) || SB_W_DEFAULT)))
    const page: CenterPage = j.page === 'remote' ? 'remote' : 'chat'
    const out = { sidebar: j.sidebar !== false, panel: j.panel === true, tab, panelW, sbW, page }
    // 深链：#panel=files|changes|phone 直接展开右面板对应页（手机配对链接 / 截图 / 分享都能用）
    const m = /^#panel=(files|changes|git|terminal|preview)$/.exec(location.hash)
    if (m) {
      out.panel = true
      out.tab = m[1] as PanelTab
      history.replaceState(null, '', location.pathname + location.search)
    }
    return out
  } catch {
    return { sidebar: true, panel: false, tab: 'files', panelW: 340, sbW: SB_W_DEFAULT, page: 'chat' }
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
        panelW: shell.panelW,
        sbW: shell.sbW,
        page: shell.page,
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

/* ---------------- 侧栏宽度（可拖拽） ---------------- */
/** 侧栏最多占多少：给中栏留 ≥480px，右面板开着时再把它的宽度扣掉 */
function sbMax() {
  const panel = shell.panel ? shell.panelW : 0
  return Math.max(SB_W_MIN, Math.min(SB_W_MAX, window.innerWidth - panel - 520))
}
function applySbW() {
  const w = Math.min(shell.sbW, sbMax())
  document.documentElement.style.setProperty('--sb-w', w + 'px')
}
applySbW()

/** 拖拽/复位侧栏宽度：208–380px，且永远给中栏留够可读宽度。
 *  persist=false 用于拖拽过程（每帧只改布局，松手才落盘） */
export function setSbW(w: number, persist = true) {
  shell.sbW = Math.round(Math.min(Math.max(w, SB_W_MIN), sbMax()))
  applySbW()
  if (persist) persistShell()
}

/* 面板宽度：写进 CSS 变量立即生效。窄窗口（≤1180）撤掉内联值，交给媒体查询收紧，避免挤压聊天区 */
function applyPanelW() {
  if (window.innerWidth <= 1180) {
    document.documentElement.style.removeProperty('--panel-w')
    return
  }
  // 上限 640 且给聊天列留 ≥700px：面板再宽也不把正视图挤成一条
  const max = Math.max(320, Math.min(640, window.innerWidth - 700))
  document.documentElement.style.setProperty('--panel-w', Math.min(shell.panelW, max) + 'px')
}
applyPanelW()
window.addEventListener('resize', () => {
  applyPanelW()
  applySbW()
})

/** 拖拽/复位面板宽度：320–760px，且永远给左侧留出 ≥620px（侧栏 264 + 聊天区最小可读宽度）。
 *  persist=false 用于拖拽过程（每帧调用）：只更新布局，落盘等松手时再做，否则同步写
 *  localStorage 会把拖拽拖到明显卡顿 */
export function setPanelW(w: number, persist = true) {
  const max = Math.max(320, Math.min(640, window.innerWidth - 700))
  shell.panelW = Math.round(Math.min(Math.max(w, 320), max))
  applyPanelW()
  applySbW() // 面板变宽可能挤压中栏，侧栏跟着收紧
  if (persist) persistShell()
}

export function toggleSidebar() {
  shell.sidebar = !shell.sidebar
  persistShell()
}

/** 不传 tab：纯开合（开着就关、关着就开）；传 tab：已停在该页再点就收起，否则切到该页并展开 */
export function togglePanel(tab?: PanelTab) {
  if (!tab) {
    shell.panel = !shell.panel
  } else if (shell.panel && shell.tab === tab) {
    shell.panel = false
  } else {
    shell.panel = true
    shell.tab = tab
  }
  applySbW()
  persistShell()
}

export function setPanelTab(tab: PanelTab) {
  shell.tab = tab
  shell.panel = true
  applySbW()
  persistShell()
}

export function closePanel() {
  shell.panel = false
  applySbW()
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
