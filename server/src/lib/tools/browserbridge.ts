// 浏览器桥：ws_browser（模型 ↔ 右视图预览面板）。
// 服务端把动作事件经 SSE 推给桌面端（PanelPreview 在预览 iframe 里执行按键/点击/注入脚本），
// 前端把页面状态（分数/日志/DOM 文本/截图）POST 回 /api/browser/state 合并进这里；
// 正在等待的 ws_browser 调用据此解析。模块级单例：路由与 chat 循环跨模块共享。
export interface BrowserState {
  url?: string
  title?: string
  eval_result?: string
  error?: string
  page_errors?: string[]
  control?: string // user=用户已接管 / ai=AI 操作中 / idle
  score?: number
  text?: string
  log?: string[]
  focused?: boolean
  screenshot?: string // data URL（screenshot/view 动作时附上）
  bridge_id?: string // 本次 ws_browser 请求标识，防止被后台定时轮询的旧状态提前唤醒
  shot_done?: boolean // 本次浏览器动作已完成（含截图失败/报错）的回执；后台定时轮询不置 true，失败也能立即唤醒
  updated_at?: number
}

const STATES = new Map<string, BrowserState>()
const PREVIEW_URL = new Map<string, string>()
const PREVIEW_EPOCH = new Map<string, number>()
const LAST_HTML_REL = new Map<string, string>()
let localServerOrigin = ''

export function noteLocalServerHost(host?: string | null): void {
  const h = String(host || '').trim()
  if (!h) return
  const m = /^(?:localhost|127\.0\.0\.1|\[[^\]]+\]|[^:\s]+)(:\d+)?$/.exec(h)
  if (m) localServerOrigin = `http://127.0.0.1${m[1] || ''}`
}

export function getLocalServerOrigin(): string {
  return localServerOrigin
}

export function notePreviewOpened(convId: string, url: string): void {
  const cid = String(convId || '')
  if (!cid || !url) return
  PREVIEW_URL.set(cid, String(url))
  PREVIEW_EPOCH.set(cid, (PREVIEW_EPOCH.get(cid) || 0) + 1)
}

export function markPreviewDirty(convId: string, htmlRelPath?: string): void {
  const cid = String(convId || '')
  if (!cid) return
  PREVIEW_EPOCH.set(cid, (PREVIEW_EPOCH.get(cid) || 0) + 1)
  if (htmlRelPath) LAST_HTML_REL.set(cid, String(htmlRelPath).replace(/\\/g, '/'))
}

export function getConvPreviewSnapshot(convId: string): { url: string; epoch: number; lastHtmlRel: string } {
  const cid = String(convId || '')
  return { url: PREVIEW_URL.get(cid) || '', epoch: PREVIEW_EPOCH.get(cid) || 0, lastHtmlRel: LAST_HTML_REL.get(cid) || '' }
}
const PENDING = new Map<string, { resolve: (s: BrowserState) => void; timer: NodeJS.Timeout; bridgeId?: string; wantScreenshot?: boolean }>()

/** 合并前端推回的状态（部分推送：截图推送只带 screenshot，要保留其余字段） */
export function mergeBrowserState(convId: string, patch: BrowserState): BrowserState {
  const cur: BrowserState = STATES.get(convId) || {}
  const next: BrowserState = { ...cur, ...patch, updated_at: Date.now() }
  STATES.set(convId, next)
  // 带 bridgeId 的请求只被同一请求的回执唤醒；不带 bridgeId 的旧调用保持“任意新状态到达即唤醒”兼容
  for (const [id, p] of [...PENDING]) {
    if (!id.startsWith(convId + '|')) continue
    if (p.bridgeId && next.bridge_id !== p.bridgeId) continue
    // 截图请求只忽略无 shot_done 的后台轮询；一旦动作完成（有图或带 shot_done 的失败回执）立即返回，绝不傻等满超时
    if (p.wantScreenshot && !(patch.screenshot || patch.shot_done === true)) continue
    PENDING.delete(id)
    clearTimeout(p.timer)
    p.resolve(next)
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
export function requestBrowserState(convId: string, timeoutMs: number, bridgeId?: string, wantScreenshot = false): Promise<BrowserState | null> {
  const id = `${convId}|${Math.random().toString(36).slice(2, 10)}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (PENDING.delete(id)) resolve(null)
    }, timeoutMs)
    PENDING.set(id, { resolve: resolve as (s: BrowserState) => void, timer, bridgeId, wantScreenshot })
  })
}

/** 非 CU 的视觉自检多轮截图会把大量 base64 留在同一轮 payload.messages 里反复重发：只保留最近 keepLast 条带图消息原图。 */
export function foldTurnImagesToLatest(msgs: any[], keepLast = 2): void {
  const idxs: number[] = []
  for (let i = 0; i < msgs.length; i++) {
    const c = msgs[i]?.content
    if (Array.isArray(c) && c.some((p: any) => p && p.type === 'image_url')) idxs.push(i)
  }
  const keep = new Set(idxs.slice(-Math.max(1, keepLast)))
  for (const i of idxs) {
    if (keep.has(i)) continue
    const c = msgs[i].content as any[]
    const n = c.filter((p: any) => p && p.type === 'image_url').length
    msgs[i] = {
      ...msgs[i],
      content: [
        ...c.filter((p: any) => p && p.type !== 'image_url'),
        { type: 'text', text: `【早前 ${n} 张自检截图已折叠以节省上下文，仅保留最新画面原图；需要回看更早时刻可重新截图。】` },
      ],
    }
  }
}
