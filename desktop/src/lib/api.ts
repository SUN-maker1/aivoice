import { state, toast, ui, codeView, setFocus, type ModelMeta, type Provider, type Workspace, type WsPerm } from './state'
import { t } from './i18n'
import { shell, palette } from './shell'

/** 所有 /api 请求统一带上访问口令头 */
export function apiHeaders(extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = { ...(extra || {}) }
  if (state.accessToken) h['X-Access-Token'] = state.accessToken
  return h
}

/** GET 类请求（音频/WebSocket）用查询参数带口令 */
export function withToken(url: string): string {
  if (!state.accessToken) return url
  return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(state.accessToken)
}

export function saveToken(token: string) {
  state.accessToken = token.trim()
  if (state.accessToken) localStorage.setItem('aivoice.token', state.accessToken)
  else localStorage.removeItem('aivoice.token')
}

/** 本机回环免口令启动：挂载前先向服务端换取真实 token（供 WS 与预览继续走原 tokenOk 校验）。 */
export async function bootstrapLocalToken(): Promise<boolean> {
  try {
    const res = await fetch('/api/local-bootstrap', { cache: 'no-store' })
    if (!res.ok) return false
    const j = await res.json()
    const tok = String(j?.token || '').trim()
    if (j?.ok && tok) {
      saveToken(tok)
      ui.tokenPrompt = false
      return true
    }
  } catch { /* 非本机回环或服务端未就绪时走原口令流程 */ }
  return false
}

async function jsonFetch(url: string, init?: RequestInit) {
  const res = await fetch(url, { cache: 'no-store', ...init, headers: apiHeaders(init?.headers as Record<string, string>) })
  let body: any = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  return { res, body }
}

/** 真正打断服务端生成：前端 abort 只断连接，agent 循环还在烧 token。 */
export function cancelChat(taskId: string | null, convId: string | null) {
  if (!taskId && !convId) return
  void fetch('/api/chat/cancel', {
    method: 'POST',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ task_id: taskId || '', conv_id: convId || '' }),
    keepalive: true,
  }).catch(() => {})
}

export async function loadConfig() {
  let failed = false
  try {
    const { res, body } = await jsonFetch('/api/config')
    if (res.status === 401) {
      ui.tokenPrompt = true
      state.cfg = {}
      return
    }
    if (!res.ok) throw new Error('config ' + res.status)
    state.cfg = body || {}
    ui.tokenPrompt = false
  } catch {
    state.cfg = {}
    failed = true
  }
  state.speakOn = state.cfg.tts_enabled !== false
  if (!failed && !state.cfg.has_key && !localStorage.getItem('aivoice.seen')) {
    setTimeout(() => {
      ui.settings = true
      ui.scrim = true
      localStorage.setItem('aivoice.seen', '1')
    }, 500)
  }
}

export async function postConfig(body: Record<string, any>) {
  const { res, body: j } = await jsonFetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (j && j.config) state.cfg = j.config
  return { ok: res.ok && !!j?.ok, error: j?.error || '', body: j }
}

/** 预览地址补全访问口令：iframe 不能带 header，且相对资源会丢 query，
 *  所以 token 必须放进路径段（/api/preview/{wsid}/x.css → /api/preview/{token}/{wsid}/x.css）。 */
export function previewUrl(url: string): string {
  const u = String(url || '').trim()
  if (!u || /^https?:\/\//i.test(u) || u.startsWith('data:') || u.startsWith('blob:')) return u || url
  if (!u.startsWith('/api/preview/')) return withToken(u)
  const rawSegs = u.slice('/api/preview/'.length).split('/')
  const knownWs = (id: string) => state.workspaces.some((w) => String(w.id) === id)
  // 幂等：兼容 /api/preview/<wsid>/<rel>、旧的主口令前缀、以及已经转换过的票据前缀，避免重复转换叠段 404
  let wsid = ''
  let relSegs: string[] = []
  if (rawSegs[0] && knownWs(rawSegs[0])) { wsid = rawSegs[0]; relSegs = rawSegs.slice(1) }
  else if (rawSegs[1] && (knownWs(rawSegs[1]) || rawSegs[0] === state.accessToken || /^[0-9a-f]{32}$/.test(rawSegs[0]))) { wsid = rawSegs[1]; relSegs = rawSegs.slice(2) }
  else if (rawSegs[0]) { wsid = rawSegs[0]; relSegs = rawSegs.slice(1) }
  if (wsid) {
    const ticket = state.workspaces.find((w) => String(w.id) === wsid)?.preview_ticket || ''
    const cred = ticket || state.accessToken
    if (cred) return `/api/preview/${encodeURIComponent(cred)}/${encodeURIComponent(wsid)}/${relSegs.join('/')}`
  }
  return withToken(u)
}

export async function loadProviders() {
  try {
    const { res, body } = await jsonFetch('/api/providers')
    if (!res.ok) throw new Error('providers ' + res.status)
    state.providers = Array.isArray(body) ? (body as Provider[]) : []
  } catch {
    state.providers = []
  }
  if (!state.openGroups.size && activeProviderId()) state.openGroups.add(activeProviderId())
}

export function activeProviderId() {
  return (state.cfg.active && state.cfg.active.provider) || ''
}

export function providerHost(url?: string) {
  const value = (url || '').trim()
  if (!value) return t('尚未填写接口地址')
  try {
    return new URL(value).host || value
  } catch {
    return value.replace(/^https?:\/\//i, '').split('/')[0]
  }
}

function providerByIdSafe(id: string): Provider | undefined {
  return (state.providers.length ? state.providers : (state.cfg.providers as Provider[]) || []).find((p) => p.id === id)
}

export async function selectModel(providerId: string, model: string) {
  try {
    const { res, body } = await jsonFetch('/api/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: providerId, model }),
    })
    if (!res.ok || !body?.ok) {
      toast(body?.error || t('切换失败'))
      return false
    }
    state.cfg = body?.config || state.cfg
    state.openGroups.add(providerId)
    closeModelSheet()
    toast(t('已切换到 ') + model)
    // 该模型还没拿到上游真实窗口时静默拉一次 /models，避免上下文圆环停在「名称推断 / 未知」
    const meta = providerByIdSafe(providerId)?.model_meta?.[model]
    if (meta?.ctx_source !== 'manual' && meta?.ctx_source !== 'upstream') void refreshProvider(providerId, true)
    return true
  } catch (e: any) {
    toast(t('切换失败：') + e.message)
    return false
  }
}

export async function updateProviderModels(providerId: string, models: string[]) {
  const { res, body } = await jsonFetch('/api/providers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: providerId, models }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('保存模型失败'))
  // 后端只回单个 provider（{ok, provider}），没有 providers 数组；用返回的它替换本地对应项
  const saved = body?.provider as Provider | undefined
  if (saved) {
    const i = state.providers.findIndex((p) => p.id === providerId)
    if (i >= 0) state.providers[i] = saved
    else state.providers.push(saved)
  } else if (Array.isArray(body?.providers)) {
    state.providers = body.providers as Provider[]
  }
  state.openGroups.add(providerId)
}

/** 保存单个模型的能力标签 / 上下文窗口 / 思考强度（传 null 表示恢复自动） */
export async function saveModelMeta(
  providerId: string,
  model: string,
  patch: { caps?: string[] | null; ctx?: number | null; thinking?: string },
) {
  const { res, body } = await jsonFetch(`/api/providers/${providerId}/model_meta`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, ...patch }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('保存失败'))
  await loadProviders()
  const cfg = await jsonFetch('/api/config')
  if (cfg.body) state.cfg = cfg.body
  return body.meta as ModelMeta | undefined
}

export async function refreshProvider(id: string, silent: boolean) {
  try {
    const { body } = await jsonFetch(`/api/providers/${id}/refresh`, { method: 'POST' })
    if (!body?.ok) {
      if (!silent) toast(body?.error || t('获取模型失败'), 3200)
      return body
    }
    await loadProviders()
    if (!silent) toast(t('已获取 {n} 个模型', { n: String((body.models || []).length) }))
    return body
  } catch (e: any) {
    if (!silent) toast(t('获取失败：') + e.message)
    return null
  }
}

export async function saveProvider(payload: {
  id?: string | null
  name: string
  base_url: string
  api_key: string
  models: string[]
  protocol?: 'openai' | 'anthropic'
}) {
  const { res, body } = await jsonFetch('/api/providers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('保存失败'))
  return body
}

export async function getWorkbuddyStatus() {
  const { res, body } = await jsonFetch('/api/workbuddy/status')
  if (!res.ok || !body?.ok) throw new Error(body?.error || `WorkBuddy AI 状态查询失败 (${res.status})`)
  return body
}

export async function getOpencodeStatus() {
  const { res, body } = await jsonFetch('/api/opencode/status')
  if (!res.ok || !body?.ok) throw new Error(body?.error || `OpenCode 状态查询失败 (${res.status})`)
  return body
}

export async function enableOpencodeProvider(activate = false) {
  const { res, body } = await jsonFetch('/api/opencode/enable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activate }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || '接入 OpenCode 免费模型失败')
  await loadProviders()
  const cfg = await jsonFetch('/api/config')
  if (cfg.body) state.cfg = cfg.body
  if (body.provider?.id) state.openGroups.add(body.provider.id)
  return body
}

export async function enableWorkbuddyProvider(activate = false) {
  const { res, body } = await jsonFetch('/api/workbuddy/enable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activate }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || '接入 WorkBuddy AI 失败')
  await loadProviders()
  const cfg = await jsonFetch('/api/config')
  if (cfg.body) state.cfg = cfg.body
  if (body.provider?.id) state.openGroups.add(body.provider.id)
  return body
}

export async function getZcodeStatus(refresh = false) {
  const { res, body } = await jsonFetch(refresh ? '/api/zcode/status?refresh=1' : '/api/zcode/status')
  if (!res.ok || !body?.ok) throw new Error(body?.error || `ZCode 状态查询失败 (${res.status})`)
  return body
}

export async function enableZcodeProvider(activate = false) {
  const { res, body } = await jsonFetch('/api/zcode/enable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activate }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || '接入 ZCode 套餐额度失败')
  await loadProviders()
  const cfg = await jsonFetch('/api/config')
  if (cfg.body) state.cfg = cfg.body
  if (body.provider?.id) state.openGroups.add(body.provider.id)
  return body
}

export async function getQuworkStatus() {
  const { res, body } = await jsonFetch('/api/quwork/status')
  if (!res.ok || !body?.ok) throw new Error(body?.error || `QuWork 状态查询失败 (${res.status})`)
  return body
}

export async function enableQuworkProvider(activate = false) {
  const { res, body } = await jsonFetch('/api/quwork/enable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activate }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || '接入 QuWork 模型失败')
  await loadProviders()
  const cfg = await jsonFetch('/api/config')
  if (cfg.body) state.cfg = cfg.body
  if (body.provider?.id) state.openGroups.add(body.provider.id)
  return body
}

export async function deleteProvider(id: string) {
  const { res, body } = await jsonFetch(`/api/providers/${id}`, { method: 'DELETE' })
  if (!res.ok || !body?.ok) {
    toast(body?.error || t('删除失败'))
    return false
  }
  const cfg = await jsonFetch('/api/config')
  if (cfg.body) state.cfg = cfg.body
  state.openGroups.delete(id)
  await loadProviders()
  return true
}

/* ---------------- 弹层开关（原版直接改 class，这里改响应式） ---------------- */

export function openDrawer() {
  ui.drawer = true
  ui.scrim = true
}

export function closeDrawer() {
  ui.drawer = false
  if (!ui.settings && !ui.modelSheet && !ui.toolSheet) ui.scrim = false
}

export function openSettings(fresh = false, tab?: string) {
  setFocus('sheet:settings')
  ui.settings = true
  ui.scrim = true
  if (tab) ui.settingsTab = tab
  if (fresh) setTimeout(() => document.querySelector<HTMLInputElement>('#cfgBaseUrl')?.focus(), 260)
}

/* ---------------- 插件 & Skill 中心 ---------------- */
export function openSkills() {
  // 整页（与「手机连接」页同款）：会话标题栏/对话区都不渲染，插件中心独占中心列。
  // 两个整页互斥——把 shell.page 切到 plugins 即可自动退出 remote。
  ui.skills = true
  shell.page = 'plugins'
}
export function closeSkills() {
  ui.skills = false
  if (shell.page === 'plugins') shell.page = 'chat'
  if (!ui.settings && !ui.modelSheet && !ui.toolSheet && !ui.kbSheet && !ui.fsSheet && !ui.wsSheet && !ui.drawer) {
    ui.scrim = false
  }
}

/* ---------------- 收件箱：跨对话通知 + 任务中心 + 成本仪表盘 ---------------- */
export function openInbox(tab: 'todo' | 'jobs' | 'cost' = 'todo') {
  ui.inboxTab = tab
  ui.inbox = true
  shell.page = 'chat'
}
export function closeInbox() {
  ui.inbox = false
}

export function closeSettings() {
  ui.settings = false
  if (!ui.modelSheet && !ui.toolSheet && !ui.kbSheet && !ui.fsSheet) ui.scrim = false
}

/** 打开模型面板；传 'add' 时直达「添加运营商」表单（供模型浮层等入口复用） */
export function openModelSheet(intent: 'list' | 'add' = 'list') {
  state.editingProvider = null
  ui.modelSheetAddForm = intent === 'add'
  // 登记互斥焦点：收起其它全局浮层与输入栏本地弹层（ModelPickPop 等），防止透明背板盖在本弹窗上吞点击
  setFocus('sheet:modelSheet')
  ui.modelSheet = true
  ui.scrim = true
  loadProviders()
}

export function closeModelSheet() {
  ui.modelSheet = false
  ui.modelSheetAddForm = false
  state.editingProvider = null
  if (ui.focus === 'sheet:modelSheet') ui.focus = ''
  if (!ui.settings && !ui.toolSheet && !ui.kbSheet && !ui.fsSheet) ui.scrim = false
}

export function openToolSheet() {
  ui.toolSheet = true
  ui.scrim = true
}

export function closeToolSheet() {
  ui.toolSheet = false
  if (!ui.settings && !ui.modelSheet && !ui.kbSheet && !ui.fsSheet) ui.scrim = false
}

export function openFsSheet() {
  closeToolSheet()
  ui.fsSheet = true
  ui.scrim = true
}

export function closeFsSheet() {
  ui.fsSheet = false
  if (!ui.settings && !ui.toolSheet) ui.scrim = false
}

export function openWsSheet(quickAdd = false) {
  ;(ui as any).wsQuickAdd = quickAdd
  ui.wsSheet = true
  ui.scrim = true
  void loadWorkspaces()
}

/** 原生目录选择器（Electron / pywebview 桥）：返回所选路径，取消 = null，没有桥 = undefined（走内置浏览） */
export async function pickFolderNative(): Promise<string | null | undefined> {
  const sh = (window as any).aivoiceShell
  if (sh?.pickFolder) {
    try {
      return ((await sh.pickFolder()) as string | null) || null
    } catch {
      return null
    }
  }
  const pv = (window as any).pywebview?.api
  if (pv?.pick_folder) {
    try {
      return ((await pv.pick_folder()) as string | null) || null
    } catch {
      return null
    }
  }
  return undefined
}

export function closeWsSheet() {
  ui.wsSheet = false
  if (!ui.settings && !ui.toolSheet && !ui.modelSheet && !ui.kbSheet && !ui.fsSheet && !codeView.open) ui.scrim = false
}

/* ---------------- 手机连接（扫码关联电脑端） ---------------- */
/** 设备 ID：同一台手机保持稳定，重装应用/清缓存才会变 */
function deviceId(): string {
  let id = localStorage.getItem('aivoice.deviceId') || ''
  if (!id) {
    id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
    localStorage.setItem('aivoice.deviceId', id)
  }
  return id
}

/** 从 UA 推断设备显示名：iPhone · Safari / Android · Chrome / Windows · Edge … */
export function deviceLabel(): string {
  const ua = navigator.userAgent
  let os = t('手机')
  if (/iPhone/i.test(ua)) os = 'iPhone'
  else if (/iPad/i.test(ua)) os = 'iPad'
  else if (/Android/i.test(ua)) os = 'Android'
  else if (/Macintosh/i.test(ua)) os = 'Mac'
  else if (/Windows/i.test(ua)) os = 'Windows'
  let br = ''
  if (/MicroMessenger/i.test(ua)) br = t(' · 微信')
  else if (/Edg\//i.test(ua)) br = ' · Edge'
  else if (/Chrome\//i.test(ua)) br = ' · Chrome'
  else if (/Firefox\//i.test(ua)) br = ' · Firefox'
  else if (/Safari\//i.test(ua)) br = ' · Safari'
  return os + br
}

/** 配对心跳：打开页面立即一次，之后每 25s 一次（服务端 90s 无心跳算离线） */
export async function pairPing(): Promise<void> {
  if (!state.accessToken) return
  try {
    await fetch('/api/pair', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ device_id: deviceId(), name: deviceLabel(), platform: navigator.platform || '' }),
    })
  } catch {
    /* 心跳失败静默：下一轮再试 */
  }
}

let pairTimer: ReturnType<typeof setInterval> | undefined

export function startPairHeartbeat() {
  void pairPing()
  if (!pairTimer) pairTimer = setInterval(() => void pairPing(), 25000)
}

export type PairDevice = { name: string; platform: string; online: boolean; last: number }

/** 电脑端面板轮询：已登记的设备及在线状态 */
export async function pairDevices(): Promise<PairDevice[]> {
  try {
    const { res, body } = await jsonFetch('/api/pair/list')
    if (res.ok && Array.isArray(body?.devices)) return body.devices as PairDevice[]
  } catch {
    /* 服务不可达时返回空列表 */
  }
  return []
}

/* ---------------- 扫码配对 v2：加入码 + 确认码 + 设备信任 ---------------- */

export interface TrustedDevice {
  id: string
  name: string
  platform: string
  added: number
  last: number
  online: boolean
}

/** 领一次性加入码（二维码用，10 分钟有效，批准后即焚） */
export async function newJoinCode(): Promise<{ code: string; expires_in: number } | null> {
  try {
    const { body } = await jsonFetch('/api/pair/code', { method: 'POST' })
    return body?.ok ? { code: body.code, expires_in: body.expires_in } : null
  } catch {
    return null
  }
}

export interface PairReq {
  req_id: string
  name: string
  platform: string
  confirm: string
  code: string
  expires_in: number
}

/** 电脑端轮询：扫码后等待确认的手机（含 4 位确认码） */
export async function listPairRequests(): Promise<PairReq[]> {
  try {
    const { body } = await jsonFetch('/api/pair/requests')
    return body?.ok && Array.isArray(body.requests) ? (body.requests as PairReq[]) : []
  } catch {
    return []
  }
}

export async function approvePairReq(reqId: string): Promise<boolean> {
  try {
    const { body } = await jsonFetch('/api/pair/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ req_id: reqId }),
    })
    return !!body?.ok
  } catch {
    return false
  }
}

export async function denyPairReq(reqId: string): Promise<boolean> {
  try {
    const { body } = await jsonFetch('/api/pair/deny', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ req_id: reqId }),
    })
    return !!body?.ok
  } catch {
    return false
  }
}

/** 已信任设备列表（含在线状态） */
export async function listTrustedDevices(): Promise<TrustedDevice[]> {
  try {
    const { body } = await jsonFetch('/api/pair/devices')
    return body?.ok && Array.isArray(body.devices) ? (body.devices as TrustedDevice[]) : []
  } catch {
    return []
  }
}

/** 移除信任设备：它的令牌立即失效 */
export async function revokeTrustedDevice(id: string): Promise<boolean> {
  try {
    const { body } = await jsonFetch('/api/pair/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    return !!body?.ok
  } catch {
    return false
  }
}

/** 重命名已信任设备 */
export async function renameTrustedDevice(id: string, name: string): Promise<boolean> {
  try {
    const { body } = await jsonFetch('/api/pair/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name }),
    })
    return !!body?.ok
  } catch {
    return false
  }
}

export async function setPairingEnabled(enabled: boolean): Promise<boolean> {
  try {
    const { body } = await jsonFetch('/api/pair/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    })
    return !!body?.ok
  } catch {
    return false
  }
}

/** 保存公网隧道地址（Sakura TCP 隧道 → 本地 8443 HTTPS），证书几秒内自动热更新 */
export async function saveTunnelUrl(url: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const { body } = await jsonFetch('/api/pair/public_url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    })
    return { ok: !!body?.ok, error: body?.error }
  } catch (e: any) {
    return { ok: false, error: e?.message || t('网络错误') }
  }
}

/* ---------------- 远程通道（Sakura frpc） ---------------- */

export interface TunnelInfo {
  ok: boolean
  running: boolean
  on: boolean
  public_url?: string
}

export async function loadTunnel(): Promise<TunnelInfo | null> {
  try {
    const { body } = await jsonFetch('/api/tunnel')
    return body?.ok ? (body as TunnelInfo) : null
  } catch {
    return null
  }
}

export async function toggleTunnel(on: boolean): Promise<{ running: boolean; msg: string } | null> {
  try {
    const { body } = await jsonFetch('/api/tunnel/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on }),
    })
    return body?.ok ? { running: !!body.running, msg: body.msg || '' } : null
  } catch {
    return null
  }
}

/** 设置工作区分组（空串 = 移出分组） */
export async function setWsGroup(id: string, grp: string) {
  const { res, body } = await jsonFetch('/api/ws', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wsid: id, grp }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('设置失败'))
  const w = state.workspaces.find((x) => x.id === id)
  if (w) w.grp = grp
}

export function closeCodeViewer() {
  codeView.open = false
  codeView.tree = false
  if (!ui.settings && !ui.toolSheet && !ui.modelSheet && !ui.kbSheet && !ui.fsSheet && !ui.wsSheet) ui.scrim = false
}

export function openKbSheet() {
  closeToolSheet()
  ui.kbSheet = true
  ui.scrim = true
}

export function closeKbSheet() {
  ui.kbSheet = false
  if (!ui.settings && !ui.toolSheet) ui.scrim = false
}

export function closeAll() {
  closeDrawer()
  closeSettings()
  closeModelSheet()
  closeToolSheet()
  closeKbSheet()
  closeFsSheet()
  closeWsSheet()
  closeSkills()
  closeInbox()
  closeCodeViewer()
  palette.open = false
  ui.findOpen = false
  ui.voiceOpen = false
  // 清焦点：中枢会收起胶囊/弹层（Composer watch focus），并结算 scrim
  setFocus('')
  ui.scrim = false
}

/* ---------------- 工作区（AI 直接读写电脑文件夹） ---------------- */

export async function loadWorkspaces(): Promise<Workspace[]> {
  try {
    const { res, body } = await jsonFetch('/api/ws')
    if (res.ok && Array.isArray(body?.workspaces)) state.workspaces = body.workspaces
    return state.workspaces
  } catch {
    return state.workspaces
  }
}

export async function createWorkspace(path: string, name?: string): Promise<Workspace | null> {
  const { res, body } = await jsonFetch('/api/ws', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, name }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('创建失败'))
  await loadWorkspaces()
  return state.workspaces.find((w) => w.id === body.id) || null
}

export async function deleteWorkspace(id: string) {
  const { res, body } = await jsonFetch('/api/ws/' + encodeURIComponent(id), { method: 'DELETE' })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('删除失败'))
  state.workspaces = state.workspaces.filter((w) => w.id !== id)
}

/** 改工作区的写入权限档位（ask/auto/full），成功后同步本地缓存 */
export async function setWsPerm(id: string, perm: WsPerm) {
  const { res, body } = await jsonFetch('/api/ws', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wsid: id, perm }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('设置失败'))
  const w = state.workspaces.find((x) => x.id === id)
  if (w) w.perm = perm
}

/** 权限规则（Kimi Code 的 allow/ask/deny 规则）：按工具 + 路径/命令通配，首条命中生效 */
export interface WsRule {
  tool: string
  pattern: string
  action: 'allow' | 'ask' | 'deny'
}

/** 保存工作区的权限规则（全量提交）；本地缓存由调用方维护（避免覆盖正在编辑的行） */
export async function setWsRules(id: string, rules: WsRule[]) {
  const { res, body } = await jsonFetch('/api/ws', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wsid: id, rules }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('保存失败'))
  void id
}

/** 撤销工作区文件的最近一次 AI 改动（从服务端备份栈还原） */
export async function revertWsFile(id: string, path: string): Promise<{ size: number; left: number }> {
  const { res, body } = await jsonFetch('/api/ws/revert', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ws_id: id, path }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('还原失败'))
  return { size: body.size || 0, left: body.left || 0 }
}

/** 浏览电脑文件夹（新建工作区时选目录）；path 为空返回入口列表 */
export async function listFs(path: string) {
  const { res, body } = await jsonFetch('/api/fs/list?path=' + encodeURIComponent(path))
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('读取失败'))
  return body as { path: string; up: string | null; entries: { path: string; name: string; dir: boolean; size?: number }[] }
}

export interface WsTreeEntry {
  p: string
  d: boolean
  n?: string
  s?: number
  cut?: boolean
}

export async function wsTree(wsid: string): Promise<WsTreeEntry[]> {
  const { res, body } = await jsonFetch('/api/ws/' + encodeURIComponent(wsid) + '/tree')
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('读取文件树失败'))
  return Array.isArray(body.entries) ? body.entries : []
}

/** 单层目录列举（懒加载）：展开某个文件夹时才拉它的直接子项，避开大工程的 600 条截断。 */
export async function wsTreeChildren(wsid: string, path: string): Promise<WsTreeEntry[]> {
  const q = path ? '?path=' + encodeURIComponent(path) : ''
  const { res, body } = await jsonFetch('/api/ws/' + encodeURIComponent(wsid) + '/tree/children' + q)
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('读取目录失败'))
  return Array.isArray(body.entries) ? body.entries : []
}

/* ---------------- 文件树操作（界面里的新建/重命名/删除） ---------------- */
async function wsFsPost(ep: string, payload: Record<string, any>) {
  const { res, body } = await jsonFetch('/api/ws/fs/' + ep, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('操作失败'))
  return body as { ok: boolean; path?: string; trash?: string }
}

/** 新建文件夹（已存在会报错） */
export function wsMkdir(wsid: string, path: string) {
  return wsFsPost('mkdir', { ws_id: wsid, path })
}
/** 新建空文件（已存在会报错） */
export function wsNewFile(wsid: string, path: string) {
  return wsFsPost('newfile', { ws_id: wsid, path })
}
/** 重命名（同层改名，返回新路径） */
export function wsRename(wsid: string, path: string, name: string) {
  return wsFsPost('rename', { ws_id: wsid, path, name })
}
/** 删除（挪进数据目录的 ws_trash，不真删） */
export function wsDelete(wsid: string, path: string) {
  return wsFsPost('delete', { ws_id: wsid, path })
}
/** 在系统文件管理器里显示 */
export async function wsReveal(wsid: string, path: string) {
  const { res, body } = await jsonFetch('/api/ws/reveal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ws_id: wsid, path }),
  })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('打开失败'))
}

export async function wsFile(wsid: string, path: string) {
  const { res, body } = await jsonFetch(
    '/api/ws/' + encodeURIComponent(wsid) + '/file?path=' + encodeURIComponent(path),
  )
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('读取失败'))
  return body as { path: string; name: string; size: number; truncated: boolean; text: string; mtime?: number }
}

const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i
export function isImageFileName(name: string): boolean {
  return IMAGE_FILE_RE.test(String(name || ''))
}

export function wsFileRawUrl(wsid: string, path: string, bust = false): string {
  const u = '/api/ws/' + encodeURIComponent(wsid) + '/file/raw?path=' + encodeURIComponent(path) + (bust ? `&_t=${Date.now()}` : '')
  return withToken(u)
}

/** 编辑器手动保存 / 内联接受后落盘（带 mtime 冲突保护与自动备份） */
export async function wsSaveFile(wsid: string, path: string, content: string, baseMtime: number, opts: { force?: boolean; source?: string } = {}) {
  const { res, body } = await jsonFetch('/api/ws/' + encodeURIComponent(wsid) + '/file', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, content, base_mtime: baseMtime, force: opts.force === true, source: opts.source || 'manual' }),
  })
  return { status: res.status, ...(body as any) } as { status: number; ok: boolean; conflict?: boolean; error?: string; mtime?: number }
}

export async function wsLspQuery(wsid: string, body: Record<string, any>) {
  const { res, body: j } = await jsonFetch('/api/ws/lsp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ws_id: wsid, ...body }),
  })
  if (!res.ok || !j?.ok) throw new Error(j?.error || t('语义查询失败'))
  return j
}

export async function wsFileOutline(wsid: string, path: string): Promise<{ name: string; line: number }[]> {
  const { res, body } = await jsonFetch('/api/ws/' + encodeURIComponent(wsid) + '/outline?path=' + encodeURIComponent(path))
  if (!res.ok || !body?.ok) return []
  return (body.items || []) as { name: string; line: number }[]
}

export async function wsSymbolSearch(wsid: string, q: string): Promise<{ name: string; path: string; line: number }[]> {
  const { res, body } = await jsonFetch('/api/ws/' + encodeURIComponent(wsid) + '/symbols?q=' + encodeURIComponent(q))
  if (!res.ok || !body?.ok) return []
  return (body.items || []) as { name: string; path: string; line: number }[]
}

export async function wsInlineEdit(wsid: string, body: Record<string, any>) {
  const { body: j } = await jsonFetch('/api/ws/inline_edit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ws_id: wsid, ...body }),
  })
  return (j || { ok: false, error: '网络错误' }) as any
}

/** 打开 IDE 风格代码阅读器（只读），withTree=true 同时展开左侧文件树；path 为空 = 浏览模式（只开文件树） */
export async function openCodeViewer(wsid: string, path: string, withTree = false) {
  codeView.open = true
  codeView.wsId = wsid
  codeView.path = path
  codeView.tree = withTree
  codeView.name = path.split('/').pop() || path
  codeView.text = ''
  codeView.image = ''
  codeView.error = ''
  codeView.truncated = false
  if (!path) {
    // 浏览模式：不取文件，编辑区显示欢迎页
    codeView.loading = false
    return
  }
  if (isImageFileName(path)) {
    codeView.image = wsFileRawUrl(wsid, path, true)
    codeView.loading = false
    return
  }
  codeView.loading = true
  try {
    const f = await wsFile(wsid, path)
    codeView.text = f.text
    codeView.mtime = f.mtime || 0
    codeView.truncated = f.truncated
    codeView.name = f.name
  } catch (e: any) {
    codeView.error = e?.message || String(e)
  } finally {
    codeView.loading = false
  }
}

/** 回应 AI 的写文件确认卡：ok=true 才真正落盘；session=true 表示本次会话同类操作都放行 */
export async function answerConfirm(id: string, ok: boolean, session = false) {
  try {
    await jsonFetch('/api/tool_confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ok, session }),
    })
  } catch {
    /* 服务端 300s 超时同样按拒绝处理 */
  }
  if (state.pendingConfirm?.id === id) state.pendingConfirm = null
}

/** 回应 AI 的方案选择卡：选了 option_id，或填了自定义回答（都不填＝取消） */
export async function answerChoice(id: string, optionId: string, custom: string) {
  try {
    await jsonFetch('/api/answer-choice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, option_id: optionId, custom }),
    })
  } catch {
    /* 服务端 300s 超时同样视为放弃 */
  }
  if (state.pendingChoice?.id === id) state.pendingChoice = null
}

/* ---------------- 第二大脑：资料库 ---------------- */
export interface KbDoc {
  id: number
  title: string
  folder: string
  source?: string
  chars: number
  truncated?: number
  ts: number
  date?: string
  /** 搜索结果里带的上下文片段（带「」高亮） */
  snip?: string
  text?: string
}
export interface KbFolder {
  name: string
  n: number
}

export async function loadKbDocs(q: string, folder: string): Promise<KbDoc[]> {
  try {
    const { res, body } = await jsonFetch(`/api/kb/docs?q=${encodeURIComponent(q)}&folder=${encodeURIComponent(folder)}`)
    return res.ok && Array.isArray(body?.docs) ? body.docs : []
  } catch {
    return []
  }
}

export async function loadKbFolders(): Promise<KbFolder[]> {
  try {
    const { res, body } = await jsonFetch('/api/kb/folders')
    return res.ok && Array.isArray(body?.folders) ? body.folders : []
  } catch {
    return []
  }
}

export async function addKbDoc(payload: { title: string; text: string; folder?: string }) {
  return postJson<{ ok: boolean; error?: string; id?: number; chars?: number; truncated?: boolean }>('/api/kb/docs', payload)
}

type KbUploadResult = { ok: boolean; error?: string; id?: number; title?: string; chars?: number; truncated?: boolean }

export async function uploadKbFile(file: File, folder: string): Promise<KbUploadResult> {
  const fd = new FormData()
  fd.append('file', file)
  if (folder) fd.append('folder', folder)
  try {
    const res = await fetch(withToken('/api/kb/upload'), { method: 'POST', headers: apiHeaders(), body: fd })
    const j = await res.json().catch(() => null)
    if (!res.ok || !j) throw new Error('HTTP ' + res.status)
    return j as KbUploadResult
  } catch (e: any) {
    return { ok: false, error: e?.message || t('上传失败') }
  }
}

export async function getKbDoc(id: number): Promise<KbDoc | null> {
  try {
    const { res, body } = await jsonFetch(`/api/kb/docs/${id}`)
    return res.ok && body?.doc ? body.doc : null
  } catch {
    return null
  }
}

export async function delKbDoc(id: number) {
  const { res, body: j } = await jsonFetch('/api/kb/docs/' + id, { method: 'DELETE' })
  if (!res.ok || !j?.ok) throw new Error(j?.error || t('删除失败'))
}

/* ---------------- 文件访问码（扫码访问电脑文件夹） ---------------- */
export interface FileShare {
  id: string
  path: string
  note: string
  ts: number
  date?: string
  exists?: boolean
}
export interface ServerInfo {
  lan: string[]
  lan_https?: string[]
  public_url?: string
  https_port?: number
  https_active?: boolean
  pairing_enabled?: boolean
  port: number
}

export async function loadFileShares(): Promise<FileShare[]> {
  try {
    const { res, body } = await jsonFetch('/api/files_shares')
    return res.ok && Array.isArray(body?.shares) ? body.shares : []
  } catch {
    return []
  }
}

export async function addFileShare(payload: { path: string; note?: string }) {
  return postJson<{ ok: boolean; error?: string; id?: string; path?: string }>('/api/files_shares', payload)
}

export async function delFileShare(id: string) {
  const { res, body: j } = await jsonFetch('/api/files_shares/' + encodeURIComponent(id), { method: 'DELETE' })
  if (!res.ok || !j?.ok) throw new Error(j?.error || t('删除失败'))
}

export async function loadServerInfo(): Promise<ServerInfo | null> {
  try {
    const { res, body } = await jsonFetch('/api/server_info')
    return res.ok && body?.lan ? body : null
  } catch {
    return null
  }
}

/* ---------------- MCP 扩展工具 ---------------- */
export interface McpTool {
  name: string
  description: string
}
export interface McpServer {
  name: string
  transport: 'stdio' | 'http'
  enabled: boolean
  status: 'stopped' | 'starting' | 'running' | 'error'
  error: string
  connecting?: boolean
  command: string
  args: string[]
  url: string
  env_keys: string[]
  header_keys: string[]
  desc: string
  /** 验活状态：true=工具真跑通过，false=连上但调用失败，null/undefined=还没验 */
  verified?: boolean | null
  verify_ms?: number
  verify_at?: number
  verify_tool?: string
  verify_error?: string
  tools: McpTool[]
  log: string[]
  stderr: string[]
}
/** 推荐预置：本机已装好的一键接入；needs_key 非空表示要用户先补一个 Key */
export interface McpPreset {
  id: string
  title: string
  name: string
  desc: string
  needs_key: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  header_key?: string
  header_value_prefix?: string
}
export interface McpServerPayload {
  name: string
  enabled?: boolean
  command?: string
  args?: string | string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

async function postJson<T = any>(url: string, payload: unknown): Promise<T> {
  const { res, body } = await jsonFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  })
  // 4xx/5xx 或没有 JSON 体才算异常；业务上的 ok=false 由调用方按提示处理
  if (!res.ok || !body || typeof body !== 'object') throw new Error(body?.error || 'HTTP ' + res.status)
  return body as T
}

/* ---------------- 技能插件 ---------------- */
export interface Skill {
  id: string
  name: string
  desc?: string
  content: string
  enabled: boolean
  ts?: number
}

export async function loadSkills(): Promise<Skill[]> {
  try {
    const { body } = await jsonFetch('/api/skills')
    return Array.isArray(body) ? (body as Skill[]) : []
  } catch {
    return []
  }
}

export async function saveSkill(payload: { id?: string; name: string; desc?: string; content: string; enabled?: boolean }) {
  return postJson<{ ok: boolean; id?: string; error?: string }>('/api/skills', payload)
}

export async function toggleSkill(id: string) {
  return postJson<{ ok: boolean; enabled?: boolean; error?: string }>(`/api/skills/${encodeURIComponent(id)}/toggle`, {})
}

export async function delSkill(id: string) {
  const { res, body } = await jsonFetch('/api/skills/' + encodeURIComponent(id), { method: 'DELETE' })
  if (!res.ok || !body?.ok) throw new Error(body?.error || t('删除失败'))
}

/** 导入技能（SKILL.md）：{text}=贴全文、{url}=指向 SKILL.md / 技能仓库的链接、{file}=随包市场文件名；同名直接更新 */
export async function importSkill(payload: { text?: string; url?: string; file?: string }) {
  return postJson<{ ok: boolean; id: string; name: string; updated: boolean; error?: string }>(
    '/api/skills/import',
    payload,
  )
}

/* ---------------- 市场（技能 / MCP 索引，来自 market_url，在线拉不到退本地随包目录） ---------------- */
export interface MarketSkillEntry {
  title: string
  desc?: string
  url: string
  category?: string
  icon?: string
  file?: string
}
export interface MarketMcpEntry {
  title: string
  desc?: string
  category?: string
  icon?: string
  config: Record<string, unknown>
}

export interface MarketIndex {
  ok: boolean
  source?: string
  skills: MarketSkillEntry[]
  mcp: MarketMcpEntry[]
}

/** 会话内缓存：插件中心反复开关不该反复等在线索引；刷新按钮传 force=true 绕过 */
const MARKET_TTL = 5 * 60_000
let marketCache: { at: number; data: MarketIndex } | null = null
let marketPending: Promise<MarketIndex> | null = null

export async function loadMarket(force = false): Promise<MarketIndex> {
  if (!force && marketCache && Date.now() - marketCache.at < MARKET_TTL) return marketCache.data
  if (!force && marketPending) return marketPending
  const p = (async () => {
    const { res, body } = await jsonFetch('/api/market' + (force ? '?refresh=1' : ''))
    if (!res.ok || !body?.ok) throw new Error(body?.error || 'HTTP ' + res.status)
    const data = body as MarketIndex
    marketCache = { at: Date.now(), data }
    return data
  })()
  marketPending = p
  try {
    return await p
  } finally {
    if (marketPending === p) marketPending = null
  }
}

export async function loadMcp(): Promise<McpServer[]> {
  try {
    const { body } = await jsonFetch('/api/mcp')
    return Array.isArray(body) ? body : (Array.isArray(body?.servers) ? body.servers : [])
  } catch {
    return []
  }
}

export async function loadMcpPresets(): Promise<McpPreset[]> {
  try {
    const { body } = await jsonFetch('/api/mcp/presets')
    return Array.isArray(body) ? body : (Array.isArray(body?.presets) ? body.presets : [])
  } catch {
    return []
  }
}

/** 添加/更新服务器。连不上也已经保存了，调用方根据 ok / error 分别提示。 */
export async function saveMcpServer(payload: McpServerPayload) {
  return postJson<{ ok: boolean; connected?: boolean; error: string; replaced: boolean; status: string; tools: string[] }>(
    '/api/mcp/servers',
    payload,
  )
}

export async function importMcpServers(text: string) {
  return postJson<{ ok: boolean; results: { name: string; ok: boolean; connected?: boolean; error: string; tools: number }[] }>(
    '/api/mcp/servers/import',
    { text },
  )
}

/** 从链接导入 MCP 服务器（链接指向 mcpServers 风格的 JSON） */
export async function importMcpFromUrl(url: string) {
  return postJson<{ ok: boolean; results: { name: string; ok: boolean; connected?: boolean; error: string; tools: number }[] }>(
    '/api/mcp/servers/import-url',
    { url },
  )
}

export async function toggleMcpServer(name: string) {
  return postJson<{ ok: boolean; enabled: boolean; error: string }>(
    `/api/mcp/servers/${encodeURIComponent(name)}/toggle`,
    {},
  )
}

export async function reconnectMcpServer(name: string) {
  return postJson<{ ok: boolean; error: string; status: string; tools: string[] }>(
    `/api/mcp/servers/${encodeURIComponent(name)}/reconnect`,
    {},
  )
}

/** 验活：跑一次只读工具，返回是否真的可用（不只是连上） */
export function verifyMcpServer(name: string) {
  return postJson<{ ok: boolean; verified?: boolean | null; tool?: string; ms?: number; error?: string }>(
    `/api/mcp/servers/${encodeURIComponent(name)}/verify`,
    {},
  )
}

export async function delMcpServer(name: string) {
  const { res, body: j } = await jsonFetch('/api/mcp/servers/' + encodeURIComponent(name), { method: 'DELETE' })
  if (!res.ok || !j?.ok) throw new Error(j?.error || t('删除失败'))
}

/** 手动调用一个 MCP 工具（设置页试一试）；args 是 JSON 字符串，空串表示无参数 */
export async function callMcpTool(server: string, tool: string, args: string) {
  return postJson<{ ok: boolean; text: string; images?: string[] }>('/api/mcp/call', {
    server,
    tool,
    arguments: args,
  })
}

/* ---------------- 余额 / 单价 / 用量 ---------------- */
export interface BalanceRow {
  provider_id: string
  name: string
  /** balance=查到余额；usage=只能查到这把 Key 的累计已用；none=这家没有接口；error=查询出错 */
  kind: 'balance' | 'usage' | 'none' | 'error'
  balance?: number | null
  currency?: string
  used?: number | null
  system?: string
  detail?: string
  text: string
}
export interface UsageTotal {
  requests: number
  prompt: number
  completion: number
  cached: number
  cost: number
  unpriced: number
  avg_ttft_ms?: number
  avg_tps?: number
  retries?: number
  failovers?: number
  ok?: number
  errors?: number
}
export interface UsageByModel {
  model: string
  provider: string
  requests: number
  prompt: number
  completion: number
  cost: number
  priced: boolean
  avg_ttft_ms?: number
  avg_tps?: number
}
export interface UsageByDay {
  day: string
  requests: number
  tokens: number
  cost: number
}
export interface UsageRecentRow {
  ts: number
  provider: string
  model: string
  prompt: number
  completion: number
  cached: number
  cost: number | null
  rounds?: number
  kind?: string
  ttft_ms?: number
  ttft_avg_ms?: number
  gen_ms?: number
  tps?: number
  retries?: number
  retry_reasons?: string
  failovers?: number
  status?: string
  cached_pct?: number | null
  conv_id?: string
}
export interface UsageTasks {
  turns: number
  avg_rounds: number
  median_rounds: number
  p90_rounds: number
  max_rounds: number
  rounds_ge_10: number
  rounds_ge_20: number
  long_turn_prompt_pct: number
  avg_prompt_per_turn: number
}
export interface BillingUsage {
  days: number
  total: UsageTotal
  by_model: UsageByModel[]
  by_day: UsageByDay[]
  recent?: UsageRecentRow[]
  tasks?: UsageTasks
}
export interface PriceRow {
  model: string
  in: number | null
  cached_in: number | null
  out: number | null
  source: string
}

export async function loadBalance(): Promise<BalanceRow[]> {
  try {
    const { body } = await jsonFetch('/api/billing/balance')
    return body && Array.isArray(body.rows) ? body.rows : []
  } catch {
    return []
  }
}

export async function loadBillingUsage(days = 30, range?: { start: string; end: string }): Promise<BillingUsage | null> {
  try {
    const qs = range?.start && range?.end ? `start=${encodeURIComponent(range.start)}&end=${encodeURIComponent(range.end)}` : `days=${days}`
    const { res, body } = await jsonFetch(`/api/billing/usage?${qs}`)
    return res.ok && body?.total ? body : null
  } catch {
    return null
  }
}

export async function loadPrices(): Promise<PriceRow[]> {
  try {
    const { res, body } = await jsonFetch('/api/billing/prices')
    return res.ok && Array.isArray(body?.prices) ? body.prices : []
  } catch {
    return []
  }
}

export async function setPrice(model: string, p: { in: number; cached_in: number; out: number }) {
  return postJson<PriceRow>('/api/billing/prices', { model, ...p })
}

export async function clearPrice(model: string) {
  return postJson<PriceRow>('/api/billing/prices', { model, clear: true })
}

/** 从运营商站点拉它公布的单价（目前支持 NewAPI 系聚合站，如 easydata） */
export async function refreshPrices(providerId: string) {
  return postJson<{ ok: boolean; error?: string; system?: string; updated?: string[] }>(
    '/api/billing/prices/refresh',
    { provider_id: providerId },
  )
}

/* ---------------- 源代码管理（真 Git） ----------------
 * 与「变更」页不同：这里读工作区的真实 git 状态，由用户自己暂存/提交/切分支。 */
export interface GitEntry {
  path: string
  code: string
  added: number
  removed: number
}
export interface GitStatus {
  ok: boolean
  error?: string
  branch: string
  ahead_behind?: string
  groups: Record<'unstaged' | 'staged' | 'untracked', GitEntry[]>
  summary?: string
}
export interface GitDiff {
  ok: boolean
  error?: string
  text: string
  path: string
  staged: boolean
}
export interface GitBranchInfo {
  ok: boolean
  error?: string
  branches: string[]
  current: string
}
export interface GitLogItem {
  hash: string
  author: string
  date: string
  subject: string
}

export async function gitStatus(wsId: string): Promise<GitStatus> {
  try {
    const { body } = await jsonFetch(`/api/ws/${encodeURIComponent(wsId)}/git/status`)
    return body as GitStatus
  } catch (e: any) {
    return { ok: false, branch: '', groups: { unstaged: [], staged: [], untracked: [] }, error: String(e?.message || e) }
  }
}
export async function gitDiff(wsId: string, path: string, staged = false): Promise<GitDiff> {
  try {
    const { body } = await jsonFetch(`/api/ws/${encodeURIComponent(wsId)}/git/diff?path=${encodeURIComponent(path)}&staged=${staged ? 1 : 0}`)
    return body as GitDiff
  } catch (e: any) {
    return { ok: false, text: '', path, staged, error: String(e?.message || e) }
  }
}
export function gitStage(wsId: string, paths: string[], all = false) {
  return postJson<{ ok: boolean; error?: string }>(`/api/ws/${encodeURIComponent(wsId)}/git/stage`, { paths, all })
}
export function gitUnstage(wsId: string, paths: string[]) {
  return postJson<{ ok: boolean; error?: string }>(`/api/ws/${encodeURIComponent(wsId)}/git/unstage`, { paths })
}
export function gitDiscard(wsId: string, paths: string[]) {
  return postJson<{ ok: boolean; error?: string }>(`/api/ws/${encodeURIComponent(wsId)}/git/discard`, { paths })
}
export function gitCommit(wsId: string, message: string, stagedOnly = false) {
  return postJson<{ ok: boolean; error?: string; commit?: string }>(`/api/ws/${encodeURIComponent(wsId)}/git/commit`, { message, staged_only: stagedOnly })
}
export async function gitBranches(wsId: string): Promise<GitBranchInfo> {
  try {
    const { body } = await jsonFetch(`/api/ws/${encodeURIComponent(wsId)}/git/branches`)
    return body as GitBranchInfo
  } catch {
    return { ok: false, branches: [], current: '' }
  }
}
export function gitCheckout(wsId: string, name: string, create = false) {
  return postJson<{ ok: boolean; error?: string }>(`/api/ws/${encodeURIComponent(wsId)}/git/checkout`, { name, create })
}
export async function gitLog(wsId: string, limit = 20): Promise<{ ok: boolean; error?: string; items: GitLogItem[] }> {
  try {
    const { body } = await jsonFetch(`/api/ws/${encodeURIComponent(wsId)}/git/log?limit=${limit}`)
    return body as { ok: boolean; error?: string; items: GitLogItem[] }
  } catch {
    return { ok: false, items: [] }
  }
}

/* ---------------- 扩展点：Hooks / 自定义斜杠命令 ---------------- */
export interface Hook {
  id: string
  name: string
  event: 'pre_tool' | 'post_tool' | 'file_changed'
  matcher: string
  command: string
  timeout: number
  enabled: boolean
  ts?: number
  paths?: string[]
  ws_id?: string
}
export interface SlashCommand {
  id: string
  name: string
  desc: string
  content: string
  enabled: boolean
  ts?: number
}

export async function loadHooks(): Promise<Hook[]> {
  try {
    const { body } = await jsonFetch('/api/hooks')
    return Array.isArray(body) ? body as Hook[] : []
  } catch { return [] }
}
export function saveHookApi(payload: Partial<Hook> & { name: string; command: string }) {
  return postJson<{ ok: boolean; id?: string; error?: string }>('/api/hooks', payload)
}
export function toggleHookApi(id: string) {
  return postJson<{ ok: boolean; enabled?: boolean }>(`/api/hooks/${encodeURIComponent(id)}/toggle`, {})
}
export function deleteHookApi(id: string) {
  return fetch(`/api/hooks/${encodeURIComponent(id)}`, { method: 'DELETE', headers: apiHeaders() }).then(r => r.json())
}
export async function loadCommands(): Promise<SlashCommand[]> {
  try {
    const { body } = await jsonFetch('/api/commands')
    return Array.isArray(body) ? body as SlashCommand[] : []
  } catch { return [] }
}
export function saveCommandApi(payload: Partial<SlashCommand> & { name: string; content: string }) {
  return postJson<{ ok: boolean; id?: string; error?: string }>('/api/commands', payload)
}
export function toggleCommandApi(id: string) {
  return postJson<{ ok: boolean; enabled?: boolean }>(`/api/commands/${encodeURIComponent(id)}/toggle`, {})
}
export function deleteCommandApi(id: string) {
  return fetch(`/api/commands/${encodeURIComponent(id)}`, { method: 'DELETE', headers: apiHeaders() }).then(r => r.json())
}

/* ---------------- 分层记忆（user / project） ---------------- */
export interface MemoryItem {
  id: string
  scope: 'user' | 'project'
  scope_id: string
  kind: string
  content: string
  tags: string[]
  pinned: boolean
  hits: number
  ts: number
  updated: number
}
export const MEMORY_KINDS = [
  { id: 'fact', label: '事实' }, { id: 'preference', label: '偏好' },
  { id: 'decision', label: '决定' }, { id: 'person', label: '人物' },
  { id: 'project', label: '项目约定' }, { id: 'note', label: '其他' },
]

export async function loadMemories(scope = '', wsId = ''): Promise<MemoryItem[]> {
  try {
    const q = new URLSearchParams()
    if (scope) q.set('scope', scope)
    if (wsId) q.set('scope_id', wsId)
    const { body } = await jsonFetch(`/api/memories?${q}`)
    return Array.isArray(body) ? body : body?.items || []
  } catch { return [] }
}
export function saveMemoryApi(payload: Partial<MemoryItem> & { content: string }) {
  return postJson<{ ok: boolean; item?: MemoryItem; error?: string }>('/api/memories', payload)
}
export function updateMemoryApi(id: string, patch: Partial<MemoryItem>) {
  return fetch(`/api/memories/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: apiHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(patch),
  }).then(r => r.json())
}
export function pinMemoryApi(id: string) {
  return postJson<{ ok: boolean; item?: MemoryItem }>(`/api/memories/${encodeURIComponent(id)}/pin`, {})
}
export function deleteMemoryApi(id: string) {
  return fetch(`/api/memories/${encodeURIComponent(id)}`, { method: 'DELETE', headers: apiHeaders() }).then(r => r.json())
}
export function migrateMemoriesApi() {
  return postJson<{ ok: boolean; added: number; error?: string }>('/api/memories/migrate', {})
}
export interface MemoryArtifact {
  id: string
  scope: 'user' | 'project'
  scope_id: string
  memory_summary: string
  updated: number
}
export interface MemoryPipelineStatus {
  enabled: boolean
  running: boolean
  idle_sec: number
  artifacts: MemoryArtifact[]
}
export async function loadMemoryPipeline(): Promise<MemoryPipelineStatus> {
  const { body } = await jsonFetch('/api/memories/pipeline')
  return body || { enabled: false, running: false, idle_sec: 300, artifacts: [] }
}
export function runMemoryPipelineApi() {
  return postJson<{ ok: boolean; extracted?: number; consolidated?: number; error?: string }>('/api/memories/pipeline', {})
}

/* ---------------- 技能发现 / MCP 作用域 ---------------- */
export interface DiscoveredSkill { name: string; desc: string; path: string; allowed_tools: string[]; version: string }
export async function loadDiscoveredSkills(wsId: string): Promise<DiscoveredSkill[]> {
  try {
    const { body } = await jsonFetch(`/api/skills/discovered?ws_id=${encodeURIComponent(wsId)}`)
    return body?.items || []
  } catch { return [] }
}
export interface McpEntry { name: string; scope?: string; source?: string; enabled?: boolean; command?: string; args?: string[]; url?: string }
export async function loadMcpAll(wsId: string): Promise<McpEntry[]> {
  try {
    const { body } = await jsonFetch(`/api/mcp/all?ws_id=${encodeURIComponent(wsId)}`)
    return Array.isArray(body) ? body : (body?.items || body?.servers || [])
  } catch { return [] }
}
export async function loadDiscoveredMcp(wsId: string): Promise<McpEntry[]> {
  try {
    const { body } = await jsonFetch(`/api/mcp/discovered?ws_id=${encodeURIComponent(wsId)}`)
    return Array.isArray(body) ? body : (body?.items || body?.servers || [])
  } catch { return [] }
}
export function validateMcpApi(entry: McpEntry) {
  return postJson<{ ok: boolean; error?: string }>('/api/mcp/validate', entry)
}
export function setMcpScopeApi(name: string, scope: 'user' | 'project', wsId: string) {
  return postJson<{ ok: boolean; error?: string }>(`/api/mcp/servers/${encodeURIComponent(name)}/scope`, { scope, ws_id: wsId })
}

/* ---------------- 子代理任务树（侧栏「进行中 / 最近任务」展开用） ---------------- */
export interface AgentRow {
  id: string
  conv_id: string
  task: string
  role: string
  model?: string
  team: string
  status: string
  readonly: boolean
  write_scopes: string[]
  report: string
  error: string
  steps?: string[]
  secs: number | null
  ts: number
}
export async function loadAgents(): Promise<AgentRow[]> {
  try {
    const { body } = await jsonFetch('/api/agents')
    if (Array.isArray(body)) return body as AgentRow[]
    return Array.isArray(body?.agents) ? (body.agents as AgentRow[]) : []
  } catch {
    return []
  }
}
export function retryAgentApi(id: string) {
  return postJson<{ ok: boolean; error?: string; status?: string }>(`/api/agents/${encodeURIComponent(id)}/retry`, {})
}

/** 右视图浏览器桥：把预览页的状态/自动驾驶日志推回服务端，供 ws_browser status 读取 */
export function pushBrowserState(convId: string, state: Record<string, any>) {
  return postJson<{ ok: boolean }>('/api/browser/state', { conv_id: convId, state })
}

/* ---------------- Computer Use 实时监视与急停 ---------------- */
export type CuPoint = { kind: string; x: number; y: number; to_x?: number; to_y?: number; delta?: number }
export type CuLiveEvent = {
  phase: 'start' | 'done' | 'aborted' | 'frame' | 'paused' | 'resumed' | 'waiting_human' | 'waiting'
  conv_id?: string
  action?: string
  detail?: string
  ok?: boolean
  summary?: string
  elapsed_ms?: number
  point?: CuPoint | null
  image?: string
  meta?: { w: number; h: number; ox: number; oy: number }
  reason?: string
  ts: number
}

export function getCuStatus() {
  return jsonFetch('/api/cu/status').then((r) => r.body)
}

export function abortCu(source = 'panel-button') {
  return postJson<{ ok: boolean; aborted: boolean }>('/api/cu/abort', { source })
}

export function setCuLive(enabled: boolean, refresh = false) {
  return postJson<{ ok: boolean; live_capture: boolean; active?: boolean; frame?: { image: string; point: CuPoint | null; action: string; summary: string; ts: number } | null }>('/api/cu/live', { enabled, refresh })
}

/** 导出会话为 Markdown 文本 */
export async function exportConversationMd(conv: any): Promise<string> {
  try {
    const r = await postJson<{ ok: boolean; markdown?: string }>('/api/export-md', { conversation: conv })
    return r?.markdown || ''
  } catch { return '' }
}

/** Shell 模式：直接执行命令（不经过模型），返回输出与退出码 */
export async function runShell(command: string, wsId: string, convId = ''): Promise<{ ok: boolean; output: string; exit: number | null; error?: string }> {
  try {
    return await postJson('/api/shell', { command, ws_id: wsId, conv_id: convId })
  } catch (e: any) {
    return { ok: false, output: String(e?.message || e), exit: null }
  }
}

/** 流式期间把消息注入当前轮（不打断、不排队），模型下一轮立即看到 */
export async function injectChatMessage(taskId: string, text: string): Promise<boolean> {
  try {
    const r = await postJson<{ ok: boolean }>('/api/chat/inject', { task_id: taskId, text })
    return !!r?.ok
  } catch { return false }
}

export type BTask = { id: string; cmd: string; done: boolean; exit: number | null; ts: number; secs: number | null; conv_id: string; out_tail: string }

/** 右栏「终端」页的后台任务列表（可选按当前会话过滤） */
export async function listTasks(conv = ''): Promise<BTask[]> {
  const { body } = await jsonFetch('/api/tasks' + (conv ? '?conv=' + encodeURIComponent(conv) : ''))
  return (body?.tasks as BTask[]) || []
}

/** 系统级通知：Windows 右下角原生弹窗（后端 PowerShell WinRT toast 转发）。失败静默。 */
export async function notifyOS(title: string, body: string): Promise<void> {
  await postJson('/api/notify', { title: title.slice(0, 60), body: body.slice(0, 200) }).catch(() => {})
}

/** /doctor：环境自检结果 */
export interface DoctorCheck { name: string; ok: boolean; detail: string }
export async function doctor(): Promise<{ ok: boolean; checks: DoctorCheck[]; error?: string }> {
  try {
    const { body } = await jsonFetch('/api/doctor')
    return body || { ok: false, checks: [], error: t('无返回') }
  } catch (e: any) {
    return { ok: false, checks: [], error: e?.message || t('自检请求失败') }
  }
}

/** /init：扫描工程生成 AGENTS.md 草稿（默认只预览，force 才写入） */
export async function initGuide(wsId: string, force = false): Promise<{ ok: boolean; path?: string; content?: string; written?: boolean; exists?: boolean; error?: string }> {
  try {
    const r = await postJson<any>('/api/ws/' + encodeURIComponent(wsId) + '/init-guide', { force })
    return r
  } catch (e: any) {
    return { ok: false, error: e?.message || t('生成失败') }
  }
}

/** 检查点时间线（Claude Code Esc Esc 同款）：写入前备份按时间聚合 */
export interface Checkpoint { ts: number; startTs?: number; turn?: string; files: string[] }
export async function listCheckpoints(wsId: string): Promise<Checkpoint[]> {
  try {
    const { body } = await jsonFetch('/api/checkpoints?ws_id=' + encodeURIComponent(wsId))
    return body?.checkpoints || []
  } catch { return [] }
}
export async function restoreCheckpoint(wsId: string, ts: number): Promise<{ ok: boolean; restored: string[]; failed: string[] }> {
  return postJson('/api/checkpoints/restore', { ws_id: wsId, ts })
}
export interface CheckpointFileDiff {
  path: string
  created: boolean
  added: number
  removed: number
  diff: { t: string; s: string }[]
  truncated: boolean
}
export async function checkpointDiff(wsId: string, ts: number, path = ''): Promise<CheckpointFileDiff[]> {
  try {
    const q = new URLSearchParams({ ws_id: wsId, ts: String(ts) })
    if (path) q.set('path', path)
    const { body } = await jsonFetch(`/api/checkpoints/diff?${q}`)
    return body?.files || []
  } catch { return [] }
}
export function restoreCheckpointFile(wsId: string, ts: number, path: string) {
  return postJson<{ ok: boolean; restored: string[]; failed: string[] }>('/api/checkpoints/restore-file', { ws_id: wsId, ts, path })
}

/** 全局权限模式（Claude Code Shift+Tab 循环用）：default / acceptEdits / auto / plan / bypass */
export async function setPermMode(mode: string): Promise<boolean> {
  try {
    const r = await postJson<{ ok: boolean; error?: string }>('/api/perm-mode', { mode })
    return r.ok !== false
  } catch {
    return false
  }
}

/* ---------------- 飞书 BOT ---------------- */
export interface FeishuBotStatus {
  ok?: boolean
  enabled: boolean
  mode: 'ws' | 'webhook'
  running: boolean
  sdk_loaded: boolean
  last_error: string
  sessions: number
  busy: number
  pending_choices: number
  setup_hint: string
}
export interface FeishuBotConfigView {
  ok?: boolean
  enabled: boolean
  mode: 'ws' | 'webhook'
  app_id: string
  has_secret: boolean
  has_encrypt_key: boolean
  allow_chats: string[]
  allow_users: string[]
  ws_id: string
  group_require_mention: boolean
  max_reply_chars: number
}
export interface FeishuBotConfigPayload {
  enabled: boolean
  mode: 'ws' | 'webhook'
  app_id: string
  app_secret?: string
  encrypt_key?: string
  allow_chats: string[]
  allow_users: string[]
  ws_id: string
  group_require_mention: boolean
  max_reply_chars: number
}
export async function loadFeishuBotStatus(): Promise<FeishuBotStatus | null> {
  try {
    const { body } = await jsonFetch('/api/feishu-bot/status')
    return body && body.ok ? body as FeishuBotStatus : null
  } catch { return null }
}
export async function loadFeishuBotConfig(): Promise<FeishuBotConfigView | null> {
  try {
    const { body } = await jsonFetch('/api/feishu-bot/config')
    return body && body.ok ? body as FeishuBotConfigView : null
  } catch { return null }
}
export function saveFeishuBotConfig(payload: FeishuBotConfigPayload) {
  return postJson<{ ok: boolean; enabled?: boolean; mode?: string; has_secret?: boolean; running?: boolean; last_error?: string; error?: string }>('/api/feishu-bot/config', payload)
}
