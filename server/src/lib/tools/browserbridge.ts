// 浏览器桥：ws_browser（模型 ↔ 右视图预览面板）。
// 服务端把动作事件经 SSE 推给桌面端（PanelPreview 在预览 iframe 里执行按键/点击/注入脚本），
// 前端把页面状态（分数/日志/DOM 文本/截图）POST 回 /api/browser/state 合并进这里；
// 正在等待的 ws_browser 调用据此解析。模块级单例：路由与 chat 循环跨模块共享。
export interface BrowserState {
  url?: string
  error?: string
  control?: string // user=用户已接管 / ai=AI 操作中 / idle
  score?: number
  text?: string
  log?: string[]
  focused?: boolean
  screenshot?: string // data URL（screenshot/view 动作时附上）
  updated_at?: number
}

const STATES = new Map<string, BrowserState>()
const PENDING = new Map<string, { resolve: (s: BrowserState) => void; timer: NodeJS.Timeout }>()

/** 合并前端推回的状态（部分推送：截图推送只带 screenshot，要保留其余字段） */
export function mergeBrowserState(convId: string, patch: BrowserState): BrowserState {
  const cur: BrowserState = STATES.get(convId) || {}
  const next: BrowserState = { ...cur, ...patch, updated_at: Date.now() }
  STATES.set(convId, next)
  // 任何一次状态到达都唤醒等待中的 ws_browser 调用（动作执行完前端必推一次）
  for (const [id, p] of [...PENDING]) {
    if (id.startsWith(convId + '|')) {
      PENDING.delete(id)
      clearTimeout(p.timer)
      p.resolve(next)
    }
  }
  return next
}

export function browserState(convId: string): BrowserState {
  return STATES.get(convId) || {}
}

/**
 * 发出动作并等待前端回传状态。
 * 返回 null 表示超时（预览面板没开/前端不在线）——调用方给模型明确的不可用说明。
 */
export function requestBrowserState(convId: string, timeoutMs: number): Promise<BrowserState | null> {
  const id = `${convId}|${Math.random().toString(36).slice(2, 10)}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (PENDING.delete(id)) resolve(null)
    }, timeoutMs)
    PENDING.set(id, { resolve: resolve as (s: BrowserState) => void, timer })
  })
}
