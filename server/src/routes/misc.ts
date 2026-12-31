// 剩余路由（对齐 ios/main.py）：pair / push / mcp / tunnel / tasks / jobs / plan / goal /
// preview / asr / tts / images / files / fs / diag / warm / remote 等。
import { existsSync, readFileSync, statSync, createReadStream, writeFileSync, unlinkSync, readdirSync, mkdirSync, renameSync } from 'node:fs'
import { join, extname, resolve, relative, sep, dirname, basename } from 'node:path'
import { randomBytes, randomInt, createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import type { Hono } from 'hono'
import QRCode from 'qrcode'
import { loadConfig, saveConfig, apiRoot, authHeaders, chatCompletionsUrl, modelsUrlFor, llmHeaders, type ConfigStore } from '../config.js'
import { providerForModel, estimateCost, resolveThinking } from '../llm.js'
import { buildThinkingWire } from '../lib/llm/thinkingWire.js'
import { llmOnceDetailed } from '../lib/llm/llmonce.js'
import { definition as lspDefinition, references as lspReferences, diagnostics as lspDiagnostics } from '../lib/tools/lspclient.js'
import { fileOutline, workspaceSymbolSearch } from '../lib/agent/repomap.js'
import {
  applyLineRangeReplacement, buildInlineDiffParts, buildInlineEditPrompt,
  cleanInlineCodeOutput, extractWordAt, findTextReferences, recordEditorFileEdit,
} from '../lib/agent/editorContext.js'
import { buildChatRequestBody, parseNonStreamChatResponse } from '../lib/llm/transport.js'
import { summarizeCuLatency } from '../lib/tools/cuLatency.js'
import { runSpeedtest } from '../lib/llm/speedtest.js'
import { browserState, mergeBrowserState, noteLocalServerHost } from '../lib/tools/browserbridge.js'
import { generateImages } from '../lib/integrations/imagegen.js'
import type { SessionStore } from '../store.js'
import { discoverProjectMcp, mergeMcp, validateEntry } from '../lib/integrations/mcpconfig.js'
import { callMcpTool, closeMcp, listMcpTools, probeMcpServer } from '../lib/integrations/mcpClient.js'
import { extractUploadTextAsync } from '../lib/tools/extract.js'
import { renderPdfPage, pdfPageCount, resolveWidth } from '../lib/tools/pdfScan.js'
import { pushWeb, ensureVapid } from '../lib/integrations/webpush.js'
import { llmOnce, lastLlmError } from '../lib/llm/llmonce.js'
import { nextRun } from '../lib/integrations/jobs.js'
import { skillTracker } from '../lib/agent/skillauto.js'
import { asrWsRelay, realtimeWsRelay } from '../lib/integrations/voiceRelay.js'
import { cuVoiceWsHandler } from '../lib/tools/cuVoiceLive.js'
import { resumeAfterHumanGate } from '../lib/tools/computerUse.js'
import { permMode } from '../lib/agent/permissions.js'
import { detect as toolchainDetect } from '../lib/tools/toolchain.js'
import { wsResolve, wsGet, listAllTools, listBtasks, onBtaskChange, runTool, listAgentSessions, retryAgentSession } from '../tools.js'
import { wsBackup } from '../lib/tools/wsbackup.js'
import * as gitpanel from '../lib/tools/gitpanel.js'
import { tokenOk, extractToken, isMasterRequest } from '../auth.js'
import { previewTicketOk, decoratePreviewHtml } from '../lib/tools/previewPage.js'
import { TOOL_SHOT_DIR, TOOL_SHOT_NAME_RE, imageMimeForExt } from '../lib/tools/toolImageCache.js'
import { sniffMime } from '../lib/tools/vision_image.js'
import type { NodeWebSocket } from '@hono/node-ws'

type Opts = { store: ConfigStore; sessions: SessionStore; port: number; marketDir?: string; ws?: NodeWebSocket }
const NO_STORE = { 'Cache-Control': 'no-store' }
const bodyOf = async (c: any): Promise<Record<string, any>> => {
  try { return await c.req.json() } catch { return {} }
}
const q = (v: any) => String(v ?? '').trim()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// —— /api/events 实时事件：后台任务状态变化推送给所有已连接端（Kimi Code 式后台 Bash 卡片）——
const EVENTS_CLIENTS = new Set<any>()
let eventsWired = false
export function eventsBroadcast(obj: Record<string, any>): void {
  const frame = JSON.stringify(obj)
  for (const ws of EVENTS_CLIENTS) {
    try { ws.send(frame) } catch { EVENTS_CLIENTS.delete(ws) }
  }
}
function eventsWsHandler(store: ConfigStore) {
  if (!eventsWired) {
    eventsWired = true
    onBtaskChange(() => eventsBroadcast({ type: 'btask' }))
  }
  return (c: any) => {
    const token = String(c.req.query('token') || c.req.header('x-access-token') || '')
    if (!tokenOk(store, token)) {
      return { onOpen: (_e: unknown, ws: any) => { try { ws.close(1008) } catch { /* ignore */ } }, onMessage: () => {}, onClose: () => {} }
    }
    return {
      onOpen: (_e: unknown, ws: any) => {
        EVENTS_CLIENTS.add(ws)
        eventsBroadcast({ type: 'btask' })
      },
      onMessage: () => {},
      onClose: (_e: unknown, ws: any) => { EVENTS_CLIENTS.delete(ws) },
    }
  }
}

// —— 市场索引拉取（对齐 _fetch_url_text：blob→raw，raw.githubusercontent 加 gh-proxy 兜底）——
async function fetchUrlText(url: string, timeoutMs = 15000): Promise<string> {
  let u = String(url || '').trim()
  if (!/^https?:\/\//.test(u)) throw new Error('链接必须是 http(s) 地址')
  let m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/.exec(u)
  if (m) u = `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}`
  m = /^https:\/\/gitee\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/.exec(u)
  if (m) u = `https://gitee.com/${m[1]}/${m[2]}/raw/${m[3]}/${m[4]}`
  const candidates = u.includes('raw.githubusercontent.com') ? [u, 'https://gh-proxy.com/' + u] : [u]
  let lastErr = ''
  for (const cu of candidates) {
    try {
      const res = await fetch(cu, { headers: { 'User-Agent': 'aivoice-import' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' })
      if (res.ok) {
        const text = await res.text()
        if (text.trim()) return text
      }
      lastErr = `HTTP ${res.status}`
    } catch (e: any) {
      lastErr = String(e?.message || e).slice(0, 200)
    }
  }
  throw new Error(`拉取失败（${lastErr}）`)
}
const MARKET_CACHE: { at: number; payload: any } = { at: 0, payload: null }

// —— Sakura/frpc 隧道（对齐 main.py 16017+）：启动器拉起/杀进程，绝不主动关 ——
const SAKURA_SVC = 'C:\\Program Files\\SakuraFrpLauncher\\SakuraFrpService.exe'
function tasklistHas(image: string): boolean {
  try {
    const r = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'csv', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    return String(r.stdout || '').includes(image)
  } catch {
    return false
  }
}
const frpcRunning = () => tasklistHas('frpc.exe') || tasklistHas('SakuraFrpService.exe')
async function tunnelStart(): Promise<string> {
  try {
    const child = spawn(SAKURA_SVC, [], { cwd: 'C:\\Program Files\\SakuraFrpLauncher', detached: true, stdio: 'ignore', windowsHide: true })
    child.unref?.()
  } catch (e: any) {
    return `启动失败：${e?.message || e}`
  }
  for (let i = 0; i < 16; i++) {
    await sleep(500)
    if (frpcRunning()) return '已启动'
  }
  return '启动器已拉起，frpc 还没就绪（去 Sakura 启动器看隧道状态）'
}
function tunnelStop(): string {
  try { spawnSync('taskkill', ['/IM', 'SakuraFrpService.exe', '/F'], { windowsHide: true }) } catch { /* ignore */ }
  try { spawnSync('taskkill', ['/IM', 'frpc.exe', '/F'], { windowsHide: true }) } catch { /* ignore */ }
  return frpcRunning() ? 'frpc 没有退干净（可能有守护进程，稍后重试）' : '已停止'
}

// —— Windows 右下角原生 toast（对齐 /api/notify：WebView2 的 HTML5 Notification 权限不受控，代发）——
function winToast(title: string, body: string): void {
  try {
    const electronNotify = (globalThis as any).__aivoiceNotify
    if (typeof electronNotify === 'function') {
      electronNotify(title, body)
      return
    }
    const esc = (s: string) => s.replace(/'/g, "''")
    const ps = [
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
      "$t=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
      `$t.GetElementsByTagName('text').Item(0).AppendChild($t.CreateTextNode('${esc(title)}'))|Out-Null`,
      `$t.GetElementsByTagName('text').Item(1).AppendChild($t.CreateTextNode('${esc(body)}'))|Out-Null`,
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('AI 语音助手').Show([Windows.UI.Notifications.ToastNotification]::new($t))",
    ].join('; ')
    spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 8000 })
  } catch {
    /* 通知失败静默 */
  }
}

// —— 技能自动沉淀建议（对齐 skills suggestions/dismiss；打点在 chat 工具循环里）——

export function registerMiscRoutes(app: Hono, opts: Opts): void {
  const { store, sessions, port } = opts

  // ============ CU 全链路延迟剖析（freefall 六时钟回植）============
  // JSONL 落数据目录 cu_latency.jsonl（记录器在 server 启动时 init），这里出分组统计 + 可选最近明细。
  app.get('/api/cu/latency', (c) => {
    const recent = Math.min(Math.max(Number(c.req.query('recent')) || 0, 0), 50)
    return c.json(summarizeCuLatency(recent), 200, NO_STORE)
  })

  // Skydive 暂停卡「恢复」兜底：语音 WS 已断开时也能经 HTTP 清掉底层人工接管暂停标志/冷却
  app.post('/api/cu/resume', async (c) => {
    await resumeAfterHumanGate().catch(() => {})
    return c.json({ ok: true }, 200, NO_STORE)
  })

  // ============ 手机配对（v2：加入码 → 确认码 → 设备令牌，对齐 ios/main.py）============
  // 注意：旧实现把字段写成了 id/status，而两个前端都用 req_id/confirm/req_id，
  // 导致「待确认请求」里点允许永远找不到请求 → toast「操作失败，可能已超时」。
  const JOIN_TTL = 1800      // 加入码有效期 30 分钟
  const JOIN_GRACE = 600     // 过期宽限 10 分钟（过期不久仍可发起，仍需人工确认）
  const REQ_TTL = 300        // 待确认请求 5 分钟
  const HB_TTL = 300         // 心跳表保留 5 分钟
  const ONLINE_SEC = 90      // 90 秒内有心跳算在线
  type JoinRec = { expires: number; attempts: number; reqId: string }
  type ReqRec = {
    code: string; name: string; platform: string; confirm: string
    expires: number; state: 'pending' | 'approved' | 'denied'; token: string; devId: string
  }
  const joinCodes = new Map<string, JoinRec>()
  const pairReqs = new Map<string, ReqRec>()
  const heartbeats = new Map<string, { name: string; platform: string; last: number }>()
  const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
  const purgePair = (now: number) => {
    for (const [code, v] of [...joinCodes]) if (v.expires + JOIN_GRACE <= now) joinCodes.delete(code)
    for (const [id, v] of [...pairReqs]) if (v.state === 'pending' && v.expires <= now) pairReqs.delete(id)
    for (const [id, v] of [...heartbeats]) if (now - v.last > HB_TTL) heartbeats.delete(id)
  }
  /** 配对管理接口只认主口令：设备令牌不能批准别的设备，也不能改服务器配置 */
  const masterOnly = (c: any) => isMasterRequest(store, c)
  const denyNonMaster = (c: any, msg = '该操作需要主口令（可在电脑端操作）') => c.json({ ok: false, error: msg }, 403, NO_STORE)

  app.get('/api/pair', (c) => c.json({ ok: true, enabled: loadConfig(store).pairing_enabled !== false }, 200, NO_STORE))
  // v1 心跳登记 + 在线设备（前端 startPairHeartbeat / pairDevices 用）
  app.post('/api/pair', async (c) => {
    const b = await bodyOf(c)
    const dev = q(b.device_id).slice(0, 64)
    if (!dev) return c.json({ ok: false, error: '缺少 device_id' }, 400, NO_STORE)
    heartbeats.set(dev, { name: q(b.name).slice(0, 40) || '手机', platform: q(b.platform).slice(0, 40), last: Date.now() / 1000 })
    return c.json({ ok: true, now: Date.now() }, 200, NO_STORE)
  })
  app.get('/api/pair/list', (c) => {
    const now = Date.now() / 1000
    purgePair(now)
    const rows = [...heartbeats].map(([id, v]) => ({ id, name: v.name, platform: v.platform, online: now - v.last <= ONLINE_SEC, last: Math.floor(v.last * 1000) }))
    rows.sort((a, b) => b.last - a.last)
    return c.json({ ok: true, devices: rows }, 200, NO_STORE)
  })

  // 电脑端领一次性加入码
  app.post('/api/pair/code', async (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '需要主口令' }, 403, NO_STORE)
    const now = Date.now() / 1000
    purgePair(now)
    let code = randomBytes(3).toString('hex').toUpperCase().slice(0, 6)
    while (joinCodes.has(code)) code = randomBytes(3).toString('hex').toUpperCase().slice(0, 6)
    joinCodes.set(code, { expires: now + JOIN_TTL, attempts: 0, reqId: '' })
    return c.json({ ok: true, code, expires_in: JOIN_TTL }, 200, NO_STORE)
  })

  // 手机扫码后登记待确认请求，返回 4 位确认码
  app.post('/api/pair/join', async (c) => {
    const b = await bodyOf(c)
    const code = q(b.code).toUpperCase().slice(0, 16)
    if (!code) return c.json({ ok: false, error: '缺少加入码' }, 400, NO_STORE)
    if (loadConfig(store).pairing_enabled === false) {
      return c.json({ ok: false, error: '电脑端已关闭「允许新手机配对」' }, 403, NO_STORE)
    }
    const now = Date.now() / 1000
    purgePair(now)
    const rec = joinCodes.get(code)
    if (!rec) return c.json({ ok: false, error: '加入码无效或已过期，请在电脑端重新生成' }, 403, NO_STORE)
    // 同一码重复提交（手机刷新页）：复用同一张待确认单，避免刷屏且确认码不变
    const existing = rec.reqId ? pairReqs.get(rec.reqId) : undefined
    if (existing && existing.state === 'pending') {
      return c.json({ ok: true, req_id: rec.reqId, confirm: existing.confirm, expires_in: Math.max(1, Math.floor(existing.expires - now)) }, 200, NO_STORE)
    }
    rec.attempts += 1
    if (rec.attempts > 20) {
      joinCodes.delete(code)
      return c.json({ ok: false, error: '请求次数过多，加入码已作废，请重新扫码' }, 429, NO_STORE)
    }
    const reqId = randomBytes(12).toString('base64url')
    const confirm = String(randomInt(10000)).padStart(4, '0')
    const req: ReqRec = {
      code, name: q(b.name).slice(0, 40) || '手机', platform: q(b.platform).slice(0, 40), confirm,
      expires: now + REQ_TTL, state: 'pending', token: '', devId: '',
    }
    pairReqs.set(reqId, req)
    rec.reqId = reqId
    return c.json({ ok: true, req_id: reqId, confirm, expires_in: REQ_TTL }, 200, NO_STORE)
  })

  // 手机轮询确认结果；批准时返回一次性签发的设备令牌
  app.get('/api/pair/poll', (c) => {
    const reqId = q(c.req.query('req_id'))
    const code = q(c.req.query('code')).toUpperCase()
    purgePair(Date.now() / 1000)
    const r = pairReqs.get(reqId)
    if (!r || r.code !== code) return c.json({ ok: false, status: 'expired', error: '配对请求不存在或已过期' }, 404, NO_STORE)
    const out: Record<string, any> = { ok: true, status: r.state }
    if (r.state === 'approved') { out.token = r.token; out.device_id = r.devId }
    return c.json(out, 200, NO_STORE)
  })

  // 电脑端轮询待确认请求（含 4 位确认码，供人工核对）
  app.get('/api/pair/requests', (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '需要主口令' }, 403, NO_STORE)
    const now = Date.now() / 1000
    purgePair(now)
    const rows = [...pairReqs].filter(([, v]) => v.state === 'pending').map(([reqId, v]) => ({
      req_id: reqId, name: v.name, platform: v.platform, confirm: v.confirm,
      code: v.code, expires_in: Math.max(0, Math.floor(v.expires - now)),
    }))
    return c.json({ ok: true, requests: rows }, 200, NO_STORE)
  })

  // 电脑端点「信任」：签发设备令牌并持久化（只存哈希）
  app.post('/api/pair/approve', async (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '需要主口令' }, 403, NO_STORE)
    const b = await bodyOf(c)
    const reqId = q(b.req_id)
    const nowSec = Date.now() / 1000
    const r = pairReqs.get(reqId)
    if (!r || r.state !== 'pending') return c.json({ ok: false, error: '没有这个待确认请求' }, 404, NO_STORE)
    if (r.expires <= nowSec) return c.json({ ok: false, error: '请求已超时，让手机重新扫码' }, 410, NO_STORE)
    const token = randomBytes(24).toString('base64url')
    const devId = 'd' + randomBytes(6).toString('hex')
    r.state = 'approved'
    r.token = token
    r.devId = devId
    joinCodes.delete(r.code) // 加入码用完即焚
    const cfg = loadConfig(store)
    const devs = (Array.isArray(cfg.pair_devices) ? cfg.pair_devices : []).filter((d: any) => d && typeof d === 'object')
    devs.push({ id: devId, name: r.name, platform: r.platform, token_sha: sha256(token), added: Math.floor(nowSec), last: Math.floor(nowSec) })
    while (devs.length > 20) devs.shift()
    cfg.pair_devices = devs
    saveConfig(store, cfg)
    // 「手机连上了才开通道」：批准即视为手机接入，远程通道没开就顺手拉起
    try {
      if (!frpcRunning()) void tunnelStart()
    } catch { /* 隧道拉起失败不影响配对结果 */ }
    return c.json({ ok: true, device_id: devId }, 200, NO_STORE)
  })

  app.post('/api/pair/deny', async (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '需要主口令' }, 403, NO_STORE)
    const b = await bodyOf(c)
    const r = pairReqs.get(q(b.req_id))
    if (!r) return c.json({ ok: false, error: '没有这个请求' }, 404, NO_STORE)
    r.state = 'denied'
    joinCodes.delete(r.code)
    return c.json({ ok: true }, 200, NO_STORE)
  })

  // 电脑端已信任设备 + 在线状态
  app.get('/api/pair/devices', (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '需要主口令' }, 403, NO_STORE)
    const cfg = loadConfig(store)
    const now = Date.now() / 1000
    const rows: Array<{ id: string; name: string; platform: string; added: number; last: number; online: boolean }> = []
    for (const dev of cfg.pair_devices || []) {
      if (!dev || typeof dev !== 'object') continue
      const id = String((dev as Record<string, any>).id || '')
      const hb = heartbeats.get(id)
      const last = hb ? hb.last : Number((dev as Record<string, any>).last || 0)
      rows.push({
        id,
        name: String((dev as Record<string, any>).name || '手机'),
        platform: String((dev as Record<string, any>).platform || ''),
        added: Number((dev as Record<string, any>).added || 0),
        last: Math.floor(last * 1000),
        online: !!hb && now - hb.last <= ONLINE_SEC,
      })
    }
    rows.sort((a, b) => b.last - a.last)
    return c.json({ ok: true, devices: rows }, 200, NO_STORE)
  })

  app.post('/api/pair/revoke', async (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '需要主口令' }, 403, NO_STORE)
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const before = Array.isArray(cfg.pair_devices) ? cfg.pair_devices : []
    const devs = before.filter((d: any) => d && typeof d === 'object' && d.id !== q(b.id))
    if (devs.length === before.length) return c.json({ ok: false, error: '没有这个设备' }, 404, NO_STORE)
    cfg.pair_devices = devs
    saveConfig(store, cfg)
    heartbeats.delete(q(b.id))
    return c.json({ ok: true }, 200, NO_STORE)
  })

  app.post('/api/pair/rename', async (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '需要主口令' }, 403, NO_STORE)
    const b = await bodyOf(c)
    const id = q(b.id)
    const name = q(b.name).slice(0, 40)
    if (!id || !name) return c.json({ ok: false, error: '缺少 id 或 name' }, 400, NO_STORE)
    const cfg = loadConfig(store)
    const devs = (Array.isArray(cfg.pair_devices) ? cfg.pair_devices : []).filter((d: any) => d && typeof d === 'object')
    const hit = devs.find((d: any) => d.id === id)
    if (!hit) return c.json({ ok: false, error: '没有这个设备' }, 404, NO_STORE)
    hit.name = name
    cfg.pair_devices = devs
    saveConfig(store, cfg)
    return c.json({ ok: true }, 200, NO_STORE)
  })

  app.post('/api/pair/toggle', async (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '需要主口令' }, 403, NO_STORE)
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    cfg.pairing_enabled = b.enabled !== false
    saveConfig(store, cfg)
    return c.json({ ok: true, enabled: cfg.pairing_enabled }, 200, NO_STORE)
  })
  app.get('/api/pair/public_url', (c) => c.json({ ok: true, url: q(loadConfig(store).public_url) }, 200, NO_STORE))

  // ============ 推送 ============
  app.post('/api/push/subscribe', async (c) => {
    const b = await bodyOf(c)
    ensureVapid(store)
    const cfg = loadConfig(store)
    const subs = Array.isArray(cfg.push_subscriptions) ? cfg.push_subscriptions : []
    const sub = b.subscription || b
    if (!subs.some((s: any) => JSON.stringify(s) === JSON.stringify(sub))) subs.push(sub)
    cfg.push_subscriptions = subs
    saveConfig(store, cfg)
    return c.json({ ok: true }, 200, NO_STORE)
  })
  app.post('/api/push/unsubscribe', async (c) => {
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    cfg.push_subscriptions = (cfg.push_subscriptions || []).filter((s: any) => JSON.stringify(s) !== JSON.stringify(b.subscription || b))
    saveConfig(store, cfg)
    return c.json({ ok: true }, 200, NO_STORE)
  })
  app.post('/api/push_test', async (c) => {
    const [ok, detail] = await pushWeb(store, 'AI 助手', '通知通道测试成功 ✅')
    return c.json({ ok, error: ok ? undefined : detail, note: detail }, 200, NO_STORE)
  })
  app.post('/api/notify', async (c) => {
    const b = await bodyOf(c)
    winToast(q(b.title) || 'AI 助手', q(b.message) || '')
    return c.json({ ok: true, notify: { message: q(b.message), level: q(b.level) || 'info' } }, 200, NO_STORE)
  })

  // ============ MCP ============
  /** 把配置里的 MCP 条目补全成前端 McpServer 需要的形状（transport/status/tools/env_keys...）并实时探测状态 */
  const mcpEnrich = async (srv: any, waitMs = 800) => {
    const probe = await probeMcpServer(srv, { waitMs })
    return {
      ...srv,
      transport: srv.url ? 'http' : 'stdio',
      command: String(srv.command || ''),
      args: Array.isArray(srv.args) ? srv.args.map(String) : [],
      url: String(srv.url || ''),
      env_keys: srv.env && typeof srv.env === 'object' ? Object.keys(srv.env) : [],
      header_keys: srv.headers && typeof srv.headers === 'object' ? Object.keys(srv.headers) : [],
      desc: srv.url ? String(srv.url) : `${String(srv.command || '')} ${(Array.isArray(srv.args) ? srv.args : []).join(' ')}`.trim().slice(0, 240),
      status: probe.status,
      error: probe.error,
      tools: probe.tools,
      log: [],
      stderr: [],
    }
  }
  const mcpStatus = async () => {
    const cfg = loadConfig(store)
    const servers = mergeMcp(cfg.mcp_servers || [], [], cfg.mcp_disabled || [])
    return { ok: true, running: true, servers: await Promise.all(servers.map((x: any) => mcpEnrich(x, 800))) }
  }
  app.get('/api/mcp', async (c) => c.json(await mcpStatus(), 200, NO_STORE))
  app.get('/api/mcp/all', async (c) => {
    const st = await mcpStatus()
    return c.json({ ok: true, items: st.servers }, 200, NO_STORE)
  })
  app.get('/api/mcp/discovered', (c) => {
    const wsId = q(c.req.query('ws_id'))
    const row = sessions.open().prepare('SELECT path FROM workspaces WHERE id=?').get(wsId) as any
    return c.json({ ok: true, servers: row ? discoverProjectMcp(String(row.path)) : [] }, 200, NO_STORE)
  })
  app.get('/api/mcp/presets', (c) => c.json({ ok: true, presets: [] }, 200, NO_STORE))
  app.post('/api/mcp/validate', async (c) => {
    const b = await bodyOf(c)
    const r = validateEntry(b)
    return c.json({ ok: r.ok, error: r.err }, 200, NO_STORE)
  })
  const mergeSecretKeys = (oldObj: any, newObj: any) => {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(newObj && typeof newObj === 'object' ? newObj : {})) {
      const val = String(v ?? '')
      out[k] = val === '' && oldObj && typeof oldObj === 'object' && oldObj[k] != null ? String(oldObj[k]) : val
    }
    return out
  }
  app.post('/api/mcp/servers', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '新增或修改 MCP 服务需要主口令（可在电脑端设置中操作）')
    const b = await bodyOf(c)
    const r = validateEntry(b)
    if (!r.ok) return c.json({ ok: false, error: r.err }, 400)
    const cfg = loadConfig(store)
    const servers = Array.isArray(cfg.mcp_servers) ? cfg.mcp_servers : []
    const idx = servers.findIndex((x: any) => x.name === b.name)
    const replaced = idx >= 0
    const old = replaced ? servers[idx] : {}
    const entry: any = { ...b, enabled: replaced ? old.enabled !== false : true }
    if (entry.env) entry.env = mergeSecretKeys(old.env, entry.env)
    if (entry.headers) entry.headers = mergeSecretKeys(old.headers, entry.headers)
    if (replaced) servers[idx] = entry
    else servers.push(entry)
    cfg.mcp_servers = servers
    saveConfig(store, cfg)
    if (replaced) await closeMcp(b.name)
    const waitMs = Math.min(15_000, Math.max(3000, Number(entry.timeout_ms) || 15_000))
    const probe = await probeMcpServer(entry, { waitMs })
    const connected = probe.status === 'running'
    return c.json({
      ok: true,
      replaced,
      connected,
      error: connected ? '' : (probe.error || '连接超时（服务可能还在冷启动，稍后点「重连」）'),
      status: probe.status,
      tools: probe.tools.map((t: any) => t.name),
    }, 200, NO_STORE)
  })
  app.delete('/api/mcp/servers/:name', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '删除 MCP 服务需要主口令')
    const name = c.req.param('name')
    const cfg = loadConfig(store)
    cfg.mcp_servers = (cfg.mcp_servers || []).filter((s: any) => s.name !== name)
    saveConfig(store, cfg)
    await closeMcp(name)
    return c.json({ ok: true }, 200, NO_STORE)
  })
  app.post('/api/mcp/servers/:name/toggle', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '启停 MCP 服务需要主口令')
    const name = c.req.param('name')
    const cfg = loadConfig(store)
    const s = (cfg.mcp_servers || []).find((x: any) => x.name === name)
    if (!s) return c.json({ ok: false, error: '服务器不存在' }, 404)
    s.enabled = !s.enabled
    saveConfig(store, cfg)
    if (!s.enabled) {
      await closeMcp(name)
      return c.json({ ok: true, enabled: false, connected: false, error: '' }, 200, NO_STORE)
    }
    const probe = await probeMcpServer(s, { waitMs: 5000 })
    const connected = probe.status === 'running'
    return c.json({ ok: true, enabled: true, connected, error: connected ? '' : (probe.error || '连接超时') }, 200, NO_STORE)
  })
  app.post('/api/mcp/servers/:name/verify', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '验证 MCP 服务需要主口令')
    const cfg = loadConfig(store)
    const s = (cfg.mcp_servers || []).find((x: any) => x.name === c.req.param('name'))
    if (!s) return c.json({ ok: false, verified: false, error: '服务器不存在' }, 404, NO_STORE)
    const t0 = Date.now()
    const waitMs = Math.min(20_000, Math.max(3000, Number(s.timeout_ms) || 15_000))
    const probe = await probeMcpServer(s, { waitMs })
    const ms = Date.now() - t0
    if (probe.status !== 'running') {
      return c.json({ ok: false, verified: false, error: probe.error || '连接超时', ms, tools: [] }, 200, NO_STORE)
    }
    return c.json({
      ok: true,
      verified: true,
      tool: probe.tools[0]?.name || '',
      ms,
      tools: probe.tools.map((t: any) => t.name),
    }, 200, NO_STORE)
  })
  app.post('/api/mcp/servers/:name/reconnect', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '重连 MCP 服务需要主口令')
    const name = c.req.param('name')
    await closeMcp(name)
    const cfg = loadConfig(store)
    const s = (cfg.mcp_servers || []).find((x: any) => x.name === name)
    if (!s) return c.json({ ok: false, error: '服务器不存在', status: 'error', tools: [] }, 404, NO_STORE)
    if (s.enabled === false) return c.json({ ok: false, error: '服务器已停用', status: 'stopped', tools: [] }, 200, NO_STORE)
    const waitMs = Math.min(20_000, Math.max(3000, Number(s.timeout_ms) || 15_000))
    const probe = await probeMcpServer(s, { waitMs })
    const ok = probe.status === 'running'
    return c.json({ ok, error: ok ? '' : (probe.error || '连接超时'), status: probe.status, tools: probe.tools.map((t: any) => t.name) }, 200, NO_STORE)
  })
  app.post('/api/mcp/servers/:name/scope', (c) => c.json({ ok: true }, 200, NO_STORE))
  /* 统一解析外部 MCP 配置，兼容这几种形态：
     - { servers: [ {name, command|url, ...} ] }        （本软件导出格式）
     - { mcpServers: { name: cfg } }                     （Claude Desktop / Cursor 格式）
     - { mcp: { name: cfg } }
     - 裸 { name: cfg, ... } 映射                         （市场条目的 config 字段）
     - 直接数组 / 上述任意结构的 JSON 字符串              （粘贴框、市场安装、URL 导入都走这里）
     返回归一化后的 servers 数组（name + command|url + 其余字段原样保留） */
  const parseMcpImport = (raw: any): { servers: any[]; error: string } => {
    let j = raw
    if (typeof j === 'string') {
      try { j = JSON.parse(j) } catch { return { servers: [], error: '不是合法的 JSON 文本' } }
    } else if (j && typeof j === 'object' && typeof j.text === 'string') {
      try { j = JSON.parse(j.text) } catch { return { servers: [], error: '不是合法的 JSON 文本' } }
    }
    if (Array.isArray(j)) return { servers: j.filter((s) => s && typeof s === 'object' && (s.command || s.url)), error: '' }
    if (!j || typeof j !== 'object') return { servers: [], error: '不是合法的 MCP 配置（需要 servers 数组或 mcpServers 映射）' }
    const map = (obj: any) => Object.entries(obj).map(([name, cfg]) => ({ ...(cfg as any), name }))
    const arr = Array.isArray(j.servers) ? j.servers
      : j.mcpServers && typeof j.mcpServers === 'object' ? map(j.mcpServers)
      : j.mcp && typeof j.mcp === 'object' && !Array.isArray(j.mcp) ? map(j.mcp)
      : null
    if (arr) return { servers: arr.filter((s: any) => s && typeof s === 'object' && (s.command || s.url)), error: '' }
    const bare = map(j).filter((s) => s.command || s.url)
    if (bare.length) return { servers: bare, error: '' }
    return { servers: [], error: '配置里没有可用的 MCP 服务器（每个都需要 command 或 url）' }
  }
  /* 并入 mcp_servers：重名跳过、缺 command/url 拒绝；返回逐条结果。
     导入后对新条目做一次有界探测（最多 4 秒/个，并行），把工具数和连接错误如实带回前端。 */
  const mergeMcpServers = (cfg: any, servers: any[]) => {
    const list = Array.isArray(cfg.mcp_servers) ? cfg.mcp_servers : []
    const results: Array<{ name: string; ok: boolean; error: string; tools: number; connected?: boolean; added: boolean }> = []
    for (const s of servers) {
      const name = String(s.name || '').trim()
      if (!name) { results.push({ name: '?', ok: false, error: '缺少名称', tools: 0, added: false }); continue }
      if (!s.command && !s.url) { results.push({ name, ok: false, error: '缺少 command 或 url', tools: 0, added: false }); continue }
      if (list.some((x: any) => x.name === name)) { results.push({ name, ok: true, error: '已存在，跳过', tools: 0, added: false }); continue }
      const { name: _drop, ...rest } = s
      list.push({ ...rest, name, enabled: s.enabled !== false })
      results.push({ name, ok: true, error: '', tools: 0, added: true })
    }
    cfg.mcp_servers = list
    return results
  }
  const probeImported = async (cfg: any, results: Array<{ name: string; ok: boolean; error: string; tools: number; connected?: boolean; added: boolean }>) => {
    await Promise.all(results.filter((r) => r.added).map(async (r) => {
      const s = (cfg.mcp_servers || []).find((x: any) => x.name === r.name)
      if (!s) return
      const probe = await probeMcpServer(s, { waitMs: 4000 })
      r.connected = probe.status === 'running'
      r.tools = probe.tools.length
      r.error = r.connected ? '' : (probe.error || '连接超时（已保存，稍后可点「重连」）')
    }))
    return results.map(({ added: _added, ...rest }) => rest)
  }
  app.post('/api/mcp/servers/import', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '导入 MCP 服务需要主口令')
    const b = await bodyOf(c)
    const { servers, error } = parseMcpImport(b)
    if (!servers.length) return c.json({ ok: false, error: error || '没有可导入的 MCP 服务器', results: [] }, 200, NO_STORE)
    const cfg = loadConfig(store)
    const results = mergeMcpServers(cfg, servers)
    saveConfig(store, cfg)
    const out = await probeImported(cfg, results)
    return c.json({ ok: true, results: out }, 200, NO_STORE)
  })
  app.post('/api/mcp/servers/import-url', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '从链接导入 MCP 服务需要主口令')
    const b = await bodyOf(c)
    const url = String(b.url || '').trim()
    if (!/^https?:\/\//.test(url)) return c.json({ ok: false, error: '需要 http(s) 链接', results: [] }, 200, NO_STORE)
    let text = ''
    try { text = await fetchUrlText(url, 8000) } catch (e: any) {
      return c.json({ ok: false, error: `拉取失败：${String(e?.message || e).slice(0, 160)}`, results: [] }, 200, NO_STORE)
    }
    const { servers, error } = parseMcpImport(text)
    if (!servers.length) return c.json({ ok: false, error: error || '链接内容里没有可用的 MCP 配置', results: [] }, 200, NO_STORE)
    const cfg = loadConfig(store)
    const results = mergeMcpServers(cfg, servers)
    saveConfig(store, cfg)
    const out = await probeImported(cfg, results)
    return c.json({ ok: true, results: out }, 200, NO_STORE)
  })
  app.post('/api/mcp/call', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '直接调用 MCP 工具需要主口令（日常对话中的 MCP 工具请走正常对话并确认）')
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const server = (cfg.mcp_servers || []).find((x: any) => x.name === q(b.server))
    if (!server) return c.json({ ok: false, error: 'MCP 服务器不存在' }, 200, NO_STORE)
    let args = b.arguments
    if (typeof args === 'string') {
      try { args = args.trim() ? JSON.parse(args) : {} } catch {
        return c.json({ ok: false, error: '参数不是合法的 JSON 对象，如 {"path":"a.txt"}' }, 200, NO_STORE)
      }
    }
    try {
      const res: any = await callMcpTool(server, q(b.tool), args && typeof args === 'object' ? args : {})
      const content = Array.isArray(res.content) ? res.content : []
      return c.json({
        ok: !res.isError,
        text: content.filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n').slice(0, 4000),
        images: content.filter((x: any) => x.type === 'image' && x.data).map((x: any) => `data:${x.mimeType || 'image/png'};base64,${x.data}`),
      }, 200, NO_STORE)
    } catch (e: any) {
      return c.json({ ok: false, error: String(e?.message || e).slice(0, 300) }, 200, NO_STORE)
    }
  })

  // ============ 隧道（SakuraFrp，对齐 main.py 16077+） ============
  app.get('/api/tunnel', (c) => {
    const cfg = loadConfig(store)
    return c.json({ ok: true, running: frpcRunning(), on: cfg.tunnel_on !== false, public_url: q(cfg.public_url) }, 200, NO_STORE)
  })
  app.post('/api/tunnel/toggle', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '开启或关闭公网隧道需要主口令')
    const b = await bodyOf(c)
    const on = b.on === true
    const cfg = loadConfig(store)
    cfg.tunnel_on = on
    saveConfig(store, cfg)
    const msg = on ? await tunnelStart() : tunnelStop()
    return c.json({ ok: true, on, running: frpcRunning(), msg }, 200, NO_STORE)
  })

  // 远程环境绑定（精简版）：记录声明式环境描述，实际执行仍走本地工作区（远程执行需宿主支持）
  app.get('/api/remote', (c) => {
    const cfg = loadConfig(store)
    return c.json({ ok: true, remote: (cfg as any).remote_env || null }, 200, NO_STORE)
  })
  app.post('/api/remote', async (c) => {
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const action = q(b.action || 'status')
    if (action === 'clear') delete (cfg as any).remote_env
    else if (action === 'bind') {
      const name = q(b.name).slice(0, 80)
      if (!name) return c.json({ ok: false, error: '缺少 name' }, 400)
      ;(cfg as any).remote_env = { name, kind: q(b.kind || 'ssh'), host: q(b.host).slice(0, 200), cwd: q(b.cwd).slice(0, 400), note: q(b.note).slice(0, 500), ts: Date.now() }
    }
    saveConfig(store, cfg)
    return c.json({ ok: true, remote: (cfg as any).remote_env || null }, 200, NO_STORE)
  })

  // Tower 多 Agent 协作（精简版）：base 分支 + mission 列表 + 状态，落 snapshot；
  // 具体 worktree/合并仍由 ws_worktree / ws_git 工具执行，这里只做状态管理。
  app.get('/api/tower', (c) => {
    const cid = q(c.req.query('conv'))
    const snap = cid ? opts.sessions.snapshotGet(cid) : null
    return c.json({ ok: true, tower: snap?.tower || null }, 200, NO_STORE)
  })
  app.post('/api/tower', async (c) => {
    const b = await bodyOf(c)
    const cid = q(b.conv)
    if (!cid) return c.json({ ok: false, error: '缺少 conv' }, 400)
    const action = q(b.action || 'status')
    const snap = opts.sessions.snapshotGet(cid) || {}
    let tower: any = snap.tower || { base: '', missions: [], on: false }
    if (action === 'on') {
      tower.on = true
      if (b.base) tower.base = q(b.base)
    } else if (action === 'off') tower.on = false
    else if (action === 'mission') {
      if (!tower.on) return c.json({ ok: false, error: 'Tower 未开启' }, 400)
      tower.missions.push({ id: 'm' + randomBytes(3).toString('hex'), title: q(b.title).slice(0, 120), status: 'running', ts: Date.now() })
    } else if (action === 'done') {
      const m = tower.missions.find((x: any) => x.id === q(b.id))
      if (m) m.status = q(b.status || 'done')
    } else if (action === 'teardown') tower = { base: tower.base, missions: [], on: false }
    snap.tower = tower
    opts.sessions.snapshotSave(cid, snap)
    return c.json({ ok: true, tower }, 200, NO_STORE)
  })

  // 导出会话为 Markdown（Kimi Code /export-md 同款）
  app.post('/api/export-md', async (c) => {
    const b = await bodyOf(c)
    const conv = b.conversation && typeof b.conversation === 'object' ? b.conversation : null
    if (!conv || !Array.isArray(conv.messages)) return c.json({ ok: false, error: '缺少 conversation' }, 400)
    const lines: string[] = [`# ${String(conv.title || '会话导出')}`, '']
    for (const m of conv.messages) {
      const role = m?.role === 'user' ? '## 用户' : '## 助手'
      lines.push(role, '', String(m?.content || ''), '')
      if (Array.isArray(m?.activity) && m.activity.length) {
        lines.push('> 工具过程：')
        for (const a of m.activity) lines.push(`> - ${String(a.label || a.kind || '')}${a.cmd ? ` — \`${String(a.cmd).slice(0, 200)}\`` : ''}`)
        lines.push('')
      }
    }
    return c.json({ ok: true, markdown: lines.join('\n') }, 200, NO_STORE)
  })

  // Shell 模式：输入框 ! 前缀的命令直接执行（不经模型），输出回显到界面
  app.post('/api/shell', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, 'Shell 直执模式仅限主口令或本机桌面使用')
    const b = await bodyOf(c)
    const command = String(b.command || '').trim()
    const wsId = String(b.ws_id || '').trim()
    if (!command) return c.json({ ok: false, error: '缺少 command' }, 400)
    const wsr = wsGet(opts.sessions, wsId)
    if (!wsr) return c.json({ ok: false, error: '没有绑定工作区' }, 400)
    try {
      const r: any = await runTool('ws_run_command', { command, timeout_ms: 60000 }, {
        store: opts.sessions, cfgStore: store, body: { ws_id: wsId, conv_id: String(b.conv_id || '') }, readState: {},
      })
      return c.json({ ok: r.exit === 0, output: String(r.output || r.for_model || ''), exit: r.exit ?? null }, 200, NO_STORE)
    } catch (e: any) {
      return c.json({ ok: false, error: String(e?.message || e) }, 200, NO_STORE)
    }
  })

  // ============ 后台任务 / jobs ============
  // Kimi Code 式「后台 Bash」列表：前端 PanelBash / Composer 芯片 / btasks 轮询均读这里
  app.get('/api/tasks', (c) => c.json({ ok: true, tasks: listBtasks(q(c.req.query('conv'))) }, 200, NO_STORE))
  app.post('/api/tasks', (c) => c.json({ ok: true }, 200, NO_STORE))
  app.get('/api/jobs', (c) => {
    const jobs: any[] = loadConfig(store).jobs || []
    return c.json(jobs.map((j) => ({ ...j, next_run: nextRun(j) })), 200, NO_STORE)
  })
  app.post('/api/jobs', async (c) => {
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const jobs = Array.isArray(cfg.jobs) ? cfg.jobs : []
    const job = { id: 'job_' + randomBytes(4).toString('hex'), title: q(b.title), time: q(b.time) || '09:00', repeat: q(b.repeat) || 'daily', weekdays: b.weekdays || [], ai: !!b.ai }
    jobs.push(job)
    cfg.jobs = jobs
    saveConfig(store, cfg)
    return c.json({ ok: true, job }, 200, NO_STORE)
  })
  app.delete('/api/jobs/:id', (c) => {
    const cfg = loadConfig(store)
    cfg.jobs = (cfg.jobs || []).filter((j: any) => j.id !== c.req.param('id'))
    saveConfig(store, cfg)
    return c.json({ ok: true }, 200, NO_STORE)
  })
  app.post('/api/jobs/:id/toggle', (c) => {
    const cfg = loadConfig(store)
    const job = (cfg.jobs || []).find((j: any) => j.id === c.req.param('id'))
    if (!job) return c.json({ ok: false, error: '任务不存在' }, 404, NO_STORE)
    job.paused = !job.paused
    saveConfig(store, cfg)
    return c.json({ ok: true, paused: !!job.paused }, 200, NO_STORE)
  })

  // ============ 计划 / 目标 ============
  app.get('/api/plan', (c) => {
    const cid = q(c.req.query('conv_id'))
    const snap = cid ? sessions.snapshotGet(cid) : null
    return c.json({ ok: true, plan: snap?.plan || null }, 200, NO_STORE)
  })
  app.post('/api/plan', async (c) => {
    const b = await bodyOf(c)
    const cid = q(b.conv_id)
    const action = q(b.action).toLowerCase()
    if (!cid || (action !== 'approve' && action !== 'reject')) {
      return c.json({ ok: false, error: 'conv_id 与 action(approve/reject) 必填' }, 400, NO_STORE)
    }
    const snap = sessions.snapshotGet(cid) || {}
    const p = snap.plan
    if (!p || typeof p !== 'object' || !Array.isArray(p.steps) || !p.steps.length) {
      return c.json({ ok: false, error: '没有待批准的计划' }, 404, NO_STORE)
    }
    p.status = action === 'approve' ? 'approved' : 'rejected'
    p.approved_ts = Date.now() / 1000
    if (action === 'approve') p.announce = true
    sessions.snapshotSave(cid, { ...snap, plan: p })
    return c.json({ ok: true, action, goal: p.title || p.goal || '' }, 200, NO_STORE)
  })
  app.get('/api/goal', (c) => c.json({ ok: true, goal: null }, 200, NO_STORE))
  app.post('/api/goal', (c) => c.json({ ok: true }, 200, NO_STORE))

  // ============ 工具确认 / 选择卡 ============
  // 真实处理在 tools.ts 的 registerToolRoutes（/api/tool_confirm、/api/answer_choice）。
  // 这里绝不放占位：Hono 先注册者胜，占位会把确认卡真实现遮蔽掉（曾导致 ask 档批准无效）。

  // ============ 诊断 / 预热 ============
  // 真诊断：让指定模型带一个测试工具发一次对话，验证「模型 + Key + 工具调用」全链路
  // （设置页「测试当前模型」按钮打在这里；前端 POST，曾经只注册了 GET 占位，按钮永远失败）。
  app.post('/api/diag/tools', async (c) => {
    let body: any = {}
    try { body = await c.req.json() } catch { /* 空体也行，回落当前模型 */ }
    const cfg = loadConfig(store)
    const model = String(body.model || cfg.model || '').trim()
    if (!model) return c.json({ ok: false, error: '没有指定模型' }, 200, NO_STORE)
    const prov = providerForModel(cfg, model)
    if (!prov) return c.json({ ok: false, error: `没有运营商配置了模型 ${model}` }, 200, NO_STORE)
    const t0 = Date.now()
    try {
      const reqBody = buildChatRequestBody(prov, model, {
        model,
        messages: [{ role: 'user', content: 'Reply with exactly: ok' }],
        tools: [{
          type: 'function',
          function: { name: 'get_current_time', description: 'Get the current server time', parameters: { type: 'object', properties: {}, required: [] } },
        }],
        max_tokens: 128,
        stream: false,
      }, { anthropicCache: false })
      const res = await fetch(chatCompletionsUrl(prov), {
        method: 'POST',
        headers: llmHeaders(prov, false),
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(30_000),
      })
      const text = await res.text()
      const ms = Date.now() - t0
      if (!res.ok) return c.json({ ok: false, error: `上游返回 ${res.status}`, detail: text.slice(0, 240), model, ms }, 200, NO_STORE)
      let data: any = null
      try { data = parseNonStreamChatResponse(prov, JSON.parse(text)) } catch { /* 非 JSON 响应 */ }
      const msg = data?.choices?.[0]?.message || {}
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls.length : 0
      const content = String(msg.content || msg.reasoning_content || '').trim()
      if (!content && !toolCalls) {
        const noChoices = !data || !Array.isArray(data.choices)
        const error = noChoices
          ? '上游 200 但返回的不是标准对话补全格式（无 choices 字段）——该模型疑似仅支持 realtime/语音通道，不支持文本对话，请换同名不带 -realtime 后缀的模型'
          : '上游 200 但正文与工具调用都为空'
        return c.json({ ok: false, error, detail: text.slice(0, 240), model, ms }, 200, NO_STORE)
      }
      return c.json({ ok: true, model, ms, tool_calls: toolCalls, note: toolCalls ? '模型正确发起了工具调用' : '模型响应正常（未触发工具，可正常对话）' }, 200, NO_STORE)
    } catch (e: any) {
      return c.json({ ok: false, error: `${e?.name || 'Error'}`, detail: String(e?.message || e).slice(0, 240), model, ms: Date.now() - t0 }, 200, NO_STORE)
    }
  })
  // GET = 列出已实现工具（设置页/自检用）；POST = 真发一次工具调用测上游能否调工具。
  app.get('/api/diag/tools', (c) => {
    const tools = listAllTools()
    return c.json({ ok: true, tools, total: tools.length, core: tools.filter((t) => t.core).length }, 200, NO_STORE)
  })
  // 模型速度测试：同一段前缀连发两次小请求，测冷首字 / 缓存命中后首字 / TPS / 缓存命中率
  app.post('/api/speedtest', async (c) => {
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const model = q(b.model) || String(cfg.model || '')
    if (!model) return c.json({ ok: false, error: '没有指定模型' }, 200, NO_STORE)
    const prov = providerForModel(cfg, model)
    if (!prov) return c.json({ ok: false, error: `没有运营商配置了模型 ${model}`, model }, 200, NO_STORE)
    const thinking = q(b.thinking) || undefined
    const r = await runSpeedtest(prov, model, { thinking })
    return c.json({ ...r, model, provider: String(prov.name || prov.id || '') }, 200, NO_STORE)
  })
  app.post('/api/warm', (c) => c.json({ ok: true }, 200, NO_STORE))
  app.post('/api/search_test', (c) => c.json({ ok: true, hits: [] }, 200, NO_STORE))

  // ============ ASR / TTS / 生图（OpenAI 兼容接口） ============
  app.post('/api/asr', async (c) => {
    const cfg = loadConfig(store)
    const prov = providerForModel(cfg, String(cfg.asr_model || '')) || cfg
    let form: FormData
    try { form = await c.req.formData() } catch { return c.json({ ok: false, error: '请求必须是 multipart/form-data' }, 400, NO_STORE) }
    const file = form.get('file')
    if (!(file instanceof File)) return c.json({ ok: false, error: '缺少音频文件' }, 400, NO_STORE)
    if (!String(cfg.asr_model || '').trim()) return c.json({ ok: false, error: '未配置语音识别模型' }, 400, NO_STORE)
    const up = new FormData()
    up.set('file', file, file.name || 'audio.m4a')
    up.set('model', String(cfg.asr_model))
    if (q(form.get('language'))) up.set('language', q(form.get('language')))
    try {
      const headers = { ...authHeaders(prov) }
      delete headers['Content-Type']
      const res = await fetch(`${apiRoot(prov)}/audio/transcriptions`, {
        method: 'POST', headers, body: up, signal: AbortSignal.timeout(60_000),
      })
      const data: any = await res.json().catch(() => ({}))
      if (!res.ok) return c.json({ ok: false, error: `识别服务返回 ${res.status}: ${JSON.stringify(data).slice(0, 300)}` }, 200, NO_STORE)
      const text = String(data.text || '').trim()
      if (text) {
        try { sessions.logUsage({ provider: String(prov.name || prov.id || ''), model: String(cfg.asr_model || ''), prompt: 0, completion: 0, cached: 0, cost: null, kind: 'asr' }) } catch { /* ignore */ }
      }
      return c.json(text ? { ok: true, text } : { ok: false, error: '没有识别到语音内容' }, 200, NO_STORE)
    } catch (e: any) {
      return c.json({ ok: false, error: String(e?.message || e) }, 200, NO_STORE)
    }
  })
  app.post('/api/tts', async (c) => {
    const b = await bodyOf(c)
    const text = q(b.text)
    if (!text) return c.json({ ok: false, error: '文本为空' }, 400, NO_STORE)
    const cfg = loadConfig(store)
    if (!cfg.tts_enabled) return c.json({ ok: false, error: '语音播报已关闭' }, 400, NO_STORE)
    if (!String(cfg.tts_model || '').trim()) return c.json({ ok: false, error: '未配置语音合成模型' }, 400, NO_STORE)
    const prov = providerForModel(cfg, String(cfg.tts_model || '')) || cfg
    try {
      const res = await fetch(`${apiRoot(prov)}/audio/speech`, {
        method: 'POST',
        headers: authHeaders(prov),
        body: JSON.stringify({
          model: cfg.tts_model, input: text.slice(0, 1000),
          voice: b.voice || cfg.tts_voice || 'alloy', response_format: b.format || 'mp3',
        }),
        signal: AbortSignal.timeout(60_000),
      })
      if (!res.ok) return c.json({ ok: false, error: `合成服务返回 ${res.status}: ${(await res.text()).slice(0, 300)}` }, 200, NO_STORE)
      const buf = Buffer.from(await res.arrayBuffer())
      try { sessions.logUsage({ provider: String(prov.name || prov.id || ''), model: String(cfg.tts_model || ''), prompt: 0, completion: 0, cached: 0, cost: null, kind: 'tts' }) } catch { /* ignore */ }
      return c.body(buf, 200, { 'Content-Type': res.headers.get('content-type') || 'audio/mpeg', 'Cache-Control': 'no-store' })
    } catch (e: any) {
      return c.json({ ok: false, error: String(e?.message || e) }, 200, NO_STORE)
    }
  })
  app.post('/api/images', async (c) => {
    const b = await bodyOf(c)
    const prompt = q(b.prompt)
    if (!prompt) return c.json({ ok: false, error: '缺少画面描述' }, 400, NO_STORE)
    const cfg = loadConfig(store)
    const result = await generateImages(cfg, prompt, q(b.model), (entry) => { try { sessions.logUsage(entry) } catch { /* ignore */ } })
    const { status, ...body } = result
    return c.json(body, status === 400 ? 400 : 200, NO_STORE)
  })

  // ============ 旁问 / 自检（对齐 main.py 16783+） ============
  app.post('/api/btw', async (c) => {
    let b: any = {}
    try { b = await c.req.json() } catch { return c.json({ ok: false, error: '请求体不是 JSON' }, 400, NO_STORE) }
    const question = q(b.question)
    if (!question) return c.json({ ok: false, error: '缺少 question' }, 400, NO_STORE)
    const cfg = loadConfig(store)
    const messages: Array<{ role: string; content: string }> = [
      { role: 'system', content: '你在回答用户的附带问题（/btw）。简短、直接，不要长篇大论，不要调用工具。这是主任务之外的小问题。' },
    ]
    const recent: any[] = Array.isArray(b.context) ? b.context : []
    for (const m of recent.slice(-6)) {
      if (m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') {
        messages.push({ role: m.role, content: m.content.slice(0, 1500) })
      }
    }
    messages.push({ role: 'user', content: question })
    const model = String(b.model || cfg.model || '')
    let uAcc = { prompt: 0, completion: 0, cached: 0 }
    let btwErr = ''
    const answer = await llmOnce(store, cfg, messages, { maxTokens: 600, model, timeoutMs: 60000, onUsage: (u) => { uAcc = u }, onError: (m) => { btwErr = m } })
    if (uAcc.prompt || uAcc.completion) {
      const [cost] = estimateCost(cfg, model, uAcc.prompt, uAcc.completion, uAcc.cached)
      try { sessions.logUsage({ provider: String(providerForModel(cfg, model)?.name || ''), model, ...uAcc, cost, kind: 'btw' }) } catch { /* ignore */ }
    }
    if (!answer) return c.json({ ok: false, error: btwErr || lastLlmError || '模型调用失败' }, 502, NO_STORE)
    return c.json({ ok: true, answer, model }, 200, NO_STORE)
  })
  app.get('/api/doctor', (c) => {
    const checks: any[] = []
    const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok: !!ok, detail })
    let cfg: any
    try {
      cfg = loadConfig(store)
    } catch (e: any) {
      return c.json({ ok: false, error: `配置读取失败：${e?.message || e}` }, 500)
    }
    const provs = cfg.providers || []
    const keyed = provs.filter((p: any) => p.api_key || p.has_key)
    add('运营商配置', provs.length > 0, `${provs.length} 个运营商，${keyed.length} 个已配 Key`)
    add('默认模型', !!cfg.model, String(cfg.model || '未设置'))
    add('权限模式', true, String(permMode(cfg)))
    add('MCP 服务器', true, `${(cfg.mcp_servers || []).length} 个`)
    add('Hooks', true, `${(cfg.hooks || []).length} 个`)
    add('Skills', true, `${(cfg.skills || []).length} 个`)
    try {
      const probe = join(store.dataDir, '.doctor_probe')
      writeFileSync(probe, 'ok', 'utf-8')
      unlinkSync(probe)
      add('数据目录可写', true, store.dataDir)
    } catch (e: any) {
      add('数据目录可写', false, String(e?.message || e))
    }
    try {
      const row = sessions.open().prepare('SELECT path FROM workspaces ORDER BY ts DESC LIMIT 1').get() as any
      const rep = row?.path ? (toolchainDetect as (p: string, t?: number) => any)(String(row.path), 4.0) : null
      add('工具链', !!(rep && rep.found), String(rep?.summary || '未绑定工作区，跳过'))
    } catch (e: any) {
      add('工具链', false, String(e?.message || e).slice(0, 120))
    }
    return c.json({ ok: checks.every((x) => x.ok), checks }, 200, NO_STORE)
  })

  // ============ 技能建议（对齐 main.py 12799+） ============
  app.get('/api/skills/suggestions', (c) => {
    return c.json({ ok: true, items: skillTracker.suggestions(12) }, 200, NO_STORE)
  })
  app.post('/api/skills/dismiss', async (c) => {
    const b = await bodyOf(c)
    if (Array.isArray(b.pattern) && b.pattern.every((x: any) => typeof x === 'string')) skillTracker.markSuggested(b.pattern)
    return c.json({ ok: true }, 200, NO_STORE)
  })

  // ============ 文件 / 预览 / 远程 ============
  app.get('/api/files', (c) => c.json({ ok: true, files: [] }, 200, NO_STORE))
  app.post('/api/files', async (c) => {
    let form: FormData
    try { form = await c.req.formData() } catch { return c.json({ ok: false, error: '请求必须是 multipart/form-data' }, 400, NO_STORE) }
    const file = form.get('file')
    if (!(file instanceof File)) return c.json({ ok: false, error: '缺少文件' }, 400, NO_STORE)
    const buf = Buffer.from(await file.arrayBuffer())
    if (!buf.length) return c.json({ ok: false, error: '文件为空' }, 400, NO_STORE)
    if (buf.length > 25 * 1024 * 1024) return c.json({ ok: false, error: '文件超过 25MB' }, 400, NO_STORE)
    const name = (file.name || 'file').trim().slice(0, 120)
    // 大文件不再硬截 24k 丢掉后半：全文（上限 20 万字）入资料库并切片，
    // 对话里只注入开头预览 + 检索提示，模型用 search_knowledge 查全文。
    const r = await extractUploadTextAsync(name, buf, 200_000)
    // 扫描版 PDF：没有文字层 → 保存原 PDF 给 file_id，模型按需取页（Kimi Code ReadMediaFile 式）。
    // 只附第 1 页缩略图做预览：不再一次把 N 页塞进上下文（那是固定 token 成本）。
    if (r.err && r.ext === 'pdf' && /没有文字层|没有提取到文本/.test(r.err)) {
      try {
        const fileId = 'p' + randomBytes(9).toString('base64url')
        const upDir = join(sessions.getDataDir(), 'uploads')
        mkdirSync(upDir, { recursive: true })
        const path = join(upDir, fileId + '.pdf')
        writeFileSync(path, buf)
        sessions.uploadSave({ id: fileId, name, ext: 'pdf', path, chars: 0 })
        const count = await pdfPageCount(buf)
        let preview = ''
        try {
          const thumb = await renderPdfPage(buf, fileId, 1, resolveWidth('thumb'))
          preview = thumb.dataUrl
        } catch { /* 缩略图失败不影响按需取页 */ }
        return c.json({
          ok: true, name, ext: 'pdf', chars: 0, scanned: true,
          file_id: fileId, page_count: count,
          image: preview || null,
          text: `【扫描版 PDF「${name}」共 ${count} 页，没有文字层。已附第 1 页缩略图预览。需要根据哪页内容回答，就用 ws_pdf_page 工具按页码取图（可指定分辨率与区域），不要凭缩略图猜测。】`,
        }, 200, NO_STORE)
      } catch { /* 渲染失败则回落下面的错误提示 */ }
    }
    if (r.err) return c.json({ ok: false, error: r.err }, 200, NO_STORE)
    // 表格（xlsx/xls/csv）保留原始字节并给 file_id：模型可用 ws_sheet_query 按行/列/聚合取数
    let fileId = ''
    if (['xlsx', 'xls', 'csv'].includes(r.ext)) {
      try {
        fileId = 's' + randomBytes(9).toString('base64url')
        const upDir = join(sessions.getDataDir(), 'uploads')
        mkdirSync(upDir, { recursive: true })
        const path = join(upDir, fileId + '.' + r.ext)
        writeFileSync(path, buf)
        sessions.uploadSave({ id: fileId, name, ext: r.ext, path, chars: r.chars })
      } catch { fileId = '' }
    }
    if (r.chars > 24_000) {
      let kbId: number | null = null
      try {
        kbId = sessions.kbAdd({ title: name, source: 'upload:' + (r.ext || 'file'), chars: r.chars, truncated: r.truncated, text: r.text })
      } catch { /* 入库失败则退回预览，不让上传整体失败 */ }
      const sheetTip = fileId
        ? `\n【这是表格，上面的正文就是它的内容预览，可直接据此概述。原始文件已保留（file_id=${fileId}），只有在需要按行/列精确取数、筛选或统计、且预览不足以回答时，才用 ws_sheet_query 工具。不要仅因为是表格就去工作区找同名文件。】`
        : ''
      const note = kbId
        ? `\n\n【全文 ${r.chars} 字已存入资料库「${name}」，已按段落切片。以上是开头预览，完整内容请用 search_knowledge 工具检索关键词获取相关段落，不要以为只有这些。】`
        : `\n\n【全文 ${r.chars} 字，超出直读上限，此处仅开头预览。】`
      return c.json({ ok: true, name, ext: r.ext, chars: r.chars, truncated: r.truncated, kb_id: kbId, ingested: !!kbId, file_id: fileId, text: r.text.slice(0, 6000) + sheetTip + note }, 200, NO_STORE)
    }
    const sheetTip = fileId
      ? `\n\n【这是表格，上面的正文就是它的内容预览，可直接据此概述。原始文件已保留（file_id=${fileId}），只有在需要按行/列精确取数、筛选或统计、且预览不足以回答时，才用 ws_sheet_query 工具。不要仅因为是表格就去工作区找同名文件。】`
      : ''
    return c.json({ ok: true, name, ext: r.ext, chars: r.chars, truncated: r.truncated, file_id: fileId, text: r.text + sheetTip }, 200, NO_STORE)
  })
  // /api/fs/list 的真身在本文件靠后位置注册（同一路径先注册先命中，占位桩会挡住它）
  app.get('/api/ws/fs/:wsid/*', (c) => c.json({ ok: false, error: '文件系统浏览请用 ws_list_dir 工具' }, 200, NO_STORE))
  // 在系统文件管理器里打开工作区/文件所在位置（main.py:16768 对齐：
  // 文件夹直接打开，文件用 explorer /select 选中它）
  app.post('/api/ws/reveal', async (c) => {
    const b = await bodyOf(c)
    const row = sessions.open().prepare('SELECT path FROM workspaces WHERE id=?').get(q(b.ws_id)) as any
    if (!row) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = q(b.path)
    let target = String(row.path || '')
    if (rel) {
      const r = wsResolve(row, rel)
      if (r.err || !r.target) return c.json({ ok: false, error: r.err || '路径无效' }, 400, NO_STORE)
      target = r.target
    }
    if (!target || !existsSync(target)) return c.json({ ok: false, error: '路径不存在（可能已被移动或删除）' }, 404, NO_STORE)
    try {
      const isDir = statSync(target).isDirectory()
      if (process.platform === 'win32') {
        if (isDir) {
          const child = spawn('explorer.exe', [target], { stdio: 'ignore' })
          child.on('error', () => {})
        } else {
          const child = spawn('explorer.exe', [`/select,${target}`], { stdio: 'ignore' })
          child.on('error', () => {})
        }
      } else {
        const child = spawn('xdg-open', [isDir ? target : dirname(target)], { stdio: 'ignore' })
        child.on('error', () => {})
      }
      return c.json({ ok: true }, 200, NO_STORE)
    } catch (e: any) {
      return c.json({ ok: false, error: '打开失败：' + ((e && e.message) || e) }, 500, NO_STORE)
    }
  })
  // 撤销工作区文件的最近一次 AI 改动（Kimi Code 的 rewind 同款）：从备份栈还原上一份内容
  app.post('/api/ws/revert', async (c) => {
    const b = await bodyOf(c)
    const wsrow = wsGet(sessions, q(b.ws_id))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = q(b.path)
    if (!rel) return c.json({ ok: false, error: '缺少 path' }, 400, NO_STORE)
    const bak = wsBackup()
    const data = bak ? bak.pop(String(wsrow.id), rel) : null
    if (!data) {
      return c.json({ ok: false, error: '这个文件没有可回滚的备份（可能改动是在备份功能之前做的）' }, 404, NO_STORE)
    }
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target) return c.json({ ok: false, error: err || '路径无效' }, 400, NO_STORE)
    try {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, data)
    } catch (e: any) {
      return c.json({ ok: false, error: `还原失败：${(e && e.message) || e}` }, 500, NO_STORE)
    }
    return c.json({ ok: true, size: data.length, left: bak ? bak.count(String(wsrow.id), rel) : 0 }, 200, NO_STORE)
  })

  // ================= 文件树（main.py:16702-17132 对齐） =================
  // 文件树里跳过的目录：依赖包/版本库/编译产物。vendor 不跳过——嵌入式工程里
  // vendor/<sdk> 就是源码本体，跳掉会让工程展开后一片空白。
  const TREE_SKIP_DIRS = new Set([
    'node_modules', '.git', '__pycache__', '.venv', 'venv', 'env', '.idea', '.vscode',
    'dist', 'build', 'out', 'output', 'target', 'obj', 'bin', 'Debug', 'Release',
    'x64', 'x86', '.gradle', '.cache', 'site-packages', 'DerivedData',
  ])
  const TREE_MAX_ENTRIES = 600
  const TREE_MAX_DEPTH = 8
  const WS_FILE_MAX = 300_000

  interface TreeEntry {
    p: string
    d: boolean
    n?: string
    s?: number
    cut?: boolean
  }

  function wsWalk(base: string, rel: string, out: TreeEntry[]): void {
    const cur = rel ? join(base, rel) : base
    let entries: any[]
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a: any, b: any) => {
      const ad = a.isDirectory() ? 0 : 1
      const bd = b.isDirectory() ? 0 : 1
      return ad - bd || String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase())
    })
    for (const ent of entries as any[]) {
      if (out.length >= TREE_MAX_ENTRIES) {
        out.push({ p: '…（已截断）', d: false, cut: true })
        return
      }
      const r = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) {
        if (ent.name.startsWith('.') || TREE_SKIP_DIRS.has(ent.name)) continue
        out.push({ p: r, d: true, n: ent.name })
        if (r.split('/').length + 1 < TREE_MAX_DEPTH) wsWalk(base, r, out)
      } else {
        let size = 0
        try {
          size = statSync(join(cur, ent.name)).size
        } catch {
          /* 读不到大小就算了 */
        }
        out.push({ p: r, d: false, n: ent.name, s: size })
      }
    }
  }

  app.get('/api/ws/:wsid/tree', (c) => {
    const wsrow = wsGet(sessions, c.req.param('wsid'))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = String(c.req.query('path') || '')
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target) return c.json({ ok: false, error: err || '路径无效' }, 400, NO_STORE)
    if (!statSync(target).isDirectory()) return c.json({ ok: false, error: '不是文件夹' }, 400, NO_STORE)
    const out: TreeEntry[] = []
    wsWalk(target, '', out)
    return c.json({ ok: true, root: target, entries: out }, 200, NO_STORE)
  })

  // 单层目录列举（懒加载）：展开哪个目录才拉哪个，避开大工程的 600 条截断
  app.get('/api/ws/:wsid/tree/children', (c) => {
    const wsrow = wsGet(sessions, c.req.param('wsid'))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = String(c.req.query('path') || '')
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target) return c.json({ ok: false, error: err || '路径无效' }, 400, NO_STORE)
    if (!statSync(target).isDirectory()) return c.json({ ok: false, error: '不是文件夹' }, 400, NO_STORE)
    const prefix = rel.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const out: TreeEntry[] = []
    let entries: any[]
    try {
      entries = readdirSync(target, { withFileTypes: true })
    } catch (e: any) {
      return c.json({ ok: false, error: `读取目录失败：${(e && e.message) || e}` }, 400, NO_STORE)
    }
    ;(entries as any[]).sort((a: any, b: any) => {
      const ad = a.isDirectory() ? 0 : 1
      const bd = b.isDirectory() ? 0 : 1
      return ad - bd || String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase())
    })
    for (const ent of entries as any[]) {
      if (ent.name.startsWith('.') || TREE_SKIP_DIRS.has(ent.name)) continue
      const r = prefix ? `${prefix}/${ent.name}` : ent.name
      if (ent.isDirectory()) out.push({ p: r, d: true, n: ent.name })
      else {
        let size = 0
        try {
          size = statSync(join(target, ent.name)).size
        } catch {
          size = 0
        }
        out.push({ p: r, d: false, n: ent.name, s: size })
      }
    }
    return c.json({ ok: true, path: prefix, entries: out }, 200, NO_STORE)
  })

  // 工具截图/读图的磁盘缓存原图（内容哈希文件名，无路径参数；鉴权走全局 /api 中间件，支持 ?token=）
  app.get('/api/tool-shots/:name', (c) => {
    const name = String(c.req.param('name') || '')
    if (!TOOL_SHOT_NAME_RE.test(name)) return c.json({ ok: false, error: '无效的图片名' }, 400, NO_STORE)
    const dataDir = String(sessions.getDataDir() || '')
    if (!dataDir) return c.json({ ok: false, error: '数据目录不可用' }, 500, NO_STORE)
    const p = join(dataDir, TOOL_SHOT_DIR, name)
    if (!existsSync(p) || !statSync(p).isFile()) return c.json({ ok: false, error: '图片不存在或已清理' }, 404, NO_STORE)
    const ext = extname(name).slice(1)
    c.header('Content-Type', imageMimeForExt(ext) || 'application/octet-stream')
    c.header('Cache-Control', 'private, max-age=86400, immutable')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    return c.body(new Uint8Array(readFileSync(p)))
  })

  // 工作区图片原图（右面板/代码阅读器内联预览 PNG/JPEG/GIF/WebP/BMP/SVG/ICO/AVIF）
  app.get('/api/ws/:wsid/file/raw', (c) => {
    const wsrow = wsGet(sessions, c.req.param('wsid'))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = String(c.req.query('path') || '').trim()
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target) return c.json({ ok: false, error: err || '路径无效' }, 400, NO_STORE)
    if (!existsSync(target) || !statSync(target).isFile()) return c.json({ ok: false, error: '文件不存在：' + rel }, 404, NO_STORE)
    const ext = extname(target).toLowerCase()
    const mime = imageMimeForExt(ext)
    if (!mime) return c.json({ ok: false, error: '不支持的图片格式' }, 415, NO_STORE)
    const size = statSync(target).size
    if (size > 32 * 1024 * 1024) return c.json({ ok: false, error: '图片超过 32MB，无法在面板内预览' }, 413, NO_STORE)
    const raw = readFileSync(target)
    if (ext !== '.svg' && ext !== '.ico' && ext !== '.avif') {
      if (!sniffMime(raw) && ext !== '.bmp') return c.json({ ok: false, error: '文件内容不是有效图片' }, 415, NO_STORE)
    }
    c.header('Content-Type', mime)
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    if (ext === '.svg') c.header('Content-Security-Policy', "script-src 'none'; object-src 'none'")
    return c.body(new Uint8Array(raw))
  })

  // 读工作区里的文本/代码文件给前端阅读（只读，与模型的 ws_read_file 无关）
  app.get('/api/ws/:wsid/file', (c) => {
    const wsrow = wsGet(sessions, c.req.param('wsid'))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = String(c.req.query('path') || '').trim()
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target) return c.json({ ok: false, error: err || '路径无效' }, 400, NO_STORE)
    if (!existsSync(target) || !statSync(target).isFile()) return c.json({ ok: false, error: '文件不存在：' + rel }, 404, NO_STORE)
    let raw: Buffer
    try {
      raw = readFileSync(target)
    } catch (e: any) {
      return c.json({ ok: false, error: `读取失败：${(e && e.message) || e}` }, 400, NO_STORE)
    }
    if (raw.subarray(0, 8192).includes(0)) return c.json({ ok: false, error: '二进制文件，无法以文本预览' }, 415, NO_STORE)
    const truncated = raw.length > WS_FILE_MAX
    raw = raw.subarray(0, WS_FILE_MAX)
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
    } catch {
      text = new TextDecoder('gbk').decode(raw)
    }
    return c.json({ ok: true, path: rel, name: basename(target), size: raw.length, truncated, text, mtime: statSync(target).mtimeMs }, 200, NO_STORE)
  })

  // 编辑器手动保存 / 内联改写落盘：写前自动备份（可回滚）、mtime 乐观锁防覆盖外部并行改动、保留 CRLF 行尾
  app.put('/api/ws/:wsid/file', async (c) => {
    const b = await bodyOf(c)
    if (!masterOnly(c) && permMode(loadConfig(store)) === 'plan') return denyNonMaster(c, '计划模式下非主口令不能改写文件')
    if (b.source === 'inline' && permMode(loadConfig(store)) === 'plan') {
      return c.json({ ok: false, error: '计划模式下禁止内联 AI 改写落盘' }, 403, NO_STORE)
    }
    const wsrow = wsGet(sessions, c.req.param('wsid'))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = String(b.path || '').trim()
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target || resolve(target) === resolve(String(wsrow.path))) return c.json({ ok: false, error: err || '路径无效' }, 400, NO_STORE)
    if (typeof b.content !== 'string' || b.content.includes('\u0000')) return c.json({ ok: false, error: '内容无效或为二进制' }, 400, NO_STORE)
    if (b.content.length > 2 * 1024 * 1024) return c.json({ ok: false, error: '文件超过 2MB，编辑器内不支持保存这么大的文件' }, 400, NO_STORE)
    const existed = existsSync(target) && statSync(target).isFile()
    if (existed) {
      const curMtime = statSync(target).mtimeMs
      const clientMtime = Number(b.base_mtime)
      if (b.force !== true && Number.isFinite(clientMtime) && clientMtime > 0 && Math.abs(curMtime - clientMtime) > 2) {
        return c.json({ ok: false, conflict: true, mtime: curMtime, error: '文件已被其它程序修改（如 WorkBuddy / 格式化工具），为避免覆盖请先刷新合并，或确认后强制覆盖（旧版已备份可回滚）。' }, 409, NO_STORE)
      }
    }
    const bak = wsBackup()
    if (existed) bak?.save(String(wsrow.id), rel.replace(/\\/g, '/'), target)
    let nextText = b.content.replace(/\r\n/g, '\n')
    if (existed) {
      try {
        const prevRaw = readFileSync(target, 'utf-8')
        if (prevRaw.includes('\r\n')) nextText = nextText.replace(/\n/g, '\r\n')
      } catch { /* 按 LF 写 */ }
    }
    try {
      mkdirSync(dirname(target), { recursive: true })
      const tmp = `${target}.editor-${process.pid}-${Date.now()}.tmp`
      writeFileSync(tmp, nextText, 'utf-8')
      try { renameSync(tmp, target) } catch { writeFileSync(target, nextText, 'utf-8'); try { unlinkSync(tmp) } catch { /* ignore */ } }
    } catch (e: any) {
      return c.json({ ok: false, error: `写入失败：${e?.message || e}` }, 500, NO_STORE)
    }
    recordEditorFileEdit(String(wsrow.id || ''), rel.replace(/\\/g, '/'), b.source === 'inline' ? '内联 AI 改写' : '编辑器手动保存')
    const newMtime = statSync(target).mtimeMs
    return c.json({ ok: true, path: rel, size: Buffer.byteLength(nextText, 'utf-8'), mtime: newMtime, backed_up: existed }, 200, NO_STORE)
  })

  // 符号大纲 / 工作区符号搜索（复用工程地图缓存，毫秒级，不依赖外部语言服务器）
  app.get('/api/ws/:wsid/outline', (c) => {
    const wsrow = wsGet(sessions, c.req.param('wsid'))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = String(c.req.query('path') || '').trim()
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target || !existsSync(target) || !statSync(target).isFile()) return c.json({ ok: false, error: err || '文件不存在' }, 404, NO_STORE)
    const text = readFileSync(target, 'utf-8')
    return c.json({ ok: true, items: fileOutline(text, rel) }, 200, NO_STORE)
  })
  app.get('/api/ws/:wsid/symbols', (c) => {
    const wsrow = wsGet(sessions, c.req.param('wsid'))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const q = String(c.req.query('q') || '').trim()
    return c.json({ ok: true, items: workspaceSymbolSearch(String(wsrow.path), q, 80) }, 200, NO_STORE)
  })

  // 定义 / 引用 / 诊断：优先走 LSP（有 language server 时语义精确），没有则自动降级符号索引或词边界文本搜索
  app.post('/api/ws/lsp', async (c) => {
    const b = await bodyOf(c)
    const wsrow = wsGet(sessions, String(b.ws_id || ''))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const root = String(wsrow.path)
    const rel = String(b.path || '').trim()
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target) return c.json({ ok: false, error: err || '路径无效' }, 400, NO_STORE)
    const line = Math.max(1, Math.trunc(Number(b.line) || 1))
    const character = Math.max(1, Math.trunc(Number(b.character) || 1))
    const op = String(b.op || '').trim()
    const symArg = String(b.symbol || '').trim()

    if (op === 'definition') {
      if (!symArg) {
        const r = await lspDefinition(root, rel, line, character).catch(() => null)
        if (r?.locations?.length) {
          const rootR = resolve(root)
          const items = r.locations.slice(0, 50).map((l: any) => {
            const p = relative(rootR, l.path).replace(/\\/g, '/')
            return { path: p.startsWith('..') ? String(l.path).replace(/\\/g, '/') : p, line: l.line, character: l.character }
          })
          return c.json({ ok: true, source: 'lsp', items }, 200, NO_STORE)
        }
      }
      let sym = symArg
      if (!sym && existsSync(target)) sym = extractWordAt(readFileSync(target, 'utf-8'), line, character)
      const items = sym ? workspaceSymbolSearch(root, sym, 20).filter((it) => it.name === sym || it.name.toLowerCase() === sym.toLowerCase()) : []
      const fallback = sym ? items.length ? items : workspaceSymbolSearch(root, sym, 20) : []
      return c.json({ ok: true, source: 'index', symbol: sym, items: fallback.map((it) => ({ ...it, character: 1 })) }, 200, NO_STORE)
    }
    if (op === 'references') {
      if (!symArg) {
        const r = await lspReferences(root, rel, line, character, b.include_declaration === true).catch(() => null)
        if (r?.locations?.length) {
          const rootR = resolve(root)
          const items = r.locations.slice(0, 200).map((l: any) => {
            const p = relative(rootR, l.path).replace(/\\/g, '/')
            const relP = p.startsWith('..') ? String(l.path).replace(/\\/g, '/') : p
            let preview = ''
            try { preview = (readFileSync(l.path, 'utf-8').split('\n')[l.line - 1] || '').trim().slice(0, 180) } catch { /* ignore */ }
            return { path: relP, line: l.line, character: l.character, preview }
          })
          return c.json({ ok: true, source: 'lsp', items }, 200, NO_STORE)
        }
      }
      let sym = symArg
      if (!sym && existsSync(target)) sym = extractWordAt(readFileSync(target, 'utf-8'), line, character)
      const items = sym ? findTextReferences(root, sym, 200) : []
      return c.json({ ok: true, source: 'text', symbol: sym, items }, 200, NO_STORE)
    }
    if (op === 'diagnostics') {
      const r = await lspDiagnostics(root, rel).catch(() => null)
      if (!r) return c.json({ ok: true, available: false, items: [], note: '未检测到该语言可用的 language server（或 pyright）。可运行构建/类型检查命令验证。' }, 200, NO_STORE)
      return c.json({ ok: true, available: true, server: r.server || '', items: (r.diagnostics || []).slice(0, 200) }, 200, NO_STORE)
    }
    return c.json({ ok: false, error: 'op 只能是 definition / references / diagnostics' }, 400, NO_STORE)
  })

  // 内联 AI 改写 / 解释：只带目标行范围 + 前后各 50 行上下文，单次轻调用；不改用户模型与思考档设置
  app.post('/api/ws/inline_edit', async (c) => {
    const b = await bodyOf(c)
    const wsrow = wsGet(sessions, String(b.ws_id || ''))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    if (permMode(loadConfig(store)) === 'plan') return c.json({ ok: false, error: '当前是计划模式（只读），内联改写已拦截；请退出计划模式或先让 AI 给方案。' }, 200, NO_STORE)
    const rel = String(b.path || '').trim()
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target || !existsSync(target) || !statSync(target).isFile()) return c.json({ ok: false, error: err || '文件不存在' }, 404, NO_STORE)
    const instruction = String(b.instruction || '').trim().slice(0, 2000)
    const mode = b.mode === 'explain' ? 'explain' : 'edit'
    if (!instruction) return c.json({ ok: false, error: '请先输入修改要求或解释问题' }, 200, NO_STORE)

    const rawBuf = readFileSync(target)
    let rawText = ''
    try { rawText = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf) } catch { rawText = new TextDecoder('gbk').decode(rawBuf) }
    const allLines = rawText.replace(/\r\n/g, '\n').split('\n')
    const total = allLines.length
    const startLine = Math.max(1, Math.min(total, Math.trunc(Number(b.start_line) || 1)))
    const endLine = Math.max(startLine, Math.min(total, Math.trunc(Number(b.end_line) || startLine)))
    if (endLine - startLine + 1 > 400 || (endLine - startLine + 1) * 80 > 45_000) {
      return c.json({ ok: false, error: '一次内联改写最多 400 行（且不超过约 3.6 万字符），请缩小选区或拆成几步。' }, 200, NO_STORE)
    }
    const targetText = allLines.slice(startLine - 1, endLine).join('\n')
    const beforeText = allLines.slice(Math.max(0, startLine - 51), startLine - 1).join('\n').slice(0, 6000)
    const afterText = allLines.slice(endLine, endLine + 50).join('\n').slice(0, 6000)

    const cfg = loadConfig(store)
    const model = String(cfg.inline_edit_model || cfg.model || '').trim()
    if (!model) return c.json({ ok: false, error: '未配置模型' }, 200, NO_STORE)
    if (/realtime/i.test(model)) return c.json({ ok: false, error: `当前模型 ${model} 是 realtime 语音专用模型，不支持内联代码改写；请换普通文本模型后再试。` }, 200, NO_STORE)
    const prov = providerForModel(cfg, model)
    if (!prov) return c.json({ ok: false, error: `没有运营商配置了模型 ${model}` }, 200, NO_STORE)
    const thinkLevel = resolveThinking(cfg, model)
    const wire = buildThinkingWire(prov, model, thinkLevel)
    const prompt = buildInlineEditPrompt({ rel, startLine, endLine, targetText, beforeText, afterText, instruction, mode })
    const maxTokens = Math.max(mode === 'explain' ? 1800 : Math.ceil(targetText.length * 1.2) + 1200, wire.minMaxTokens || 0)
    let uAcc = { prompt: 0, completion: 0, cached: 0 }
    const r = await llmOnceDetailed(store, cfg, [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ], {
      model,
      provider: prov,
      maxTokens,
      timeoutMs: 120_000,
      extraBody: { temperature: 0.2, ...wire.params },
      onUsage: (u) => { uAcc = { prompt: uAcc.prompt + u.prompt, completion: uAcc.completion + u.completion, cached: uAcc.cached + u.cached } },
    })
    if (uAcc.prompt || uAcc.completion) {
      const [cost] = estimateCost(cfg, model, uAcc.prompt, uAcc.completion, uAcc.cached, String(prov.id || prov.name || ''))
      try { sessions.logUsage({ ts: Date.now() / 1000, provider: String(prov.name || prov.id || ''), model, ...uAcc, cost, rounds: 0, conv_id: String(b.conv_id || ''), kind: 'inline_edit' }) } catch { /* 记账失败不影响 */ }
    }
    if (!r.text) {
      return c.json({ ok: false, error: `内联模型调用失败：${(r.error || '返回为空').slice(0, 200)}${r.usage || uAcc.prompt ? '（本次请求已按实际 token 记账）' : ''}`, usage: uAcc }, 200, NO_STORE)
    }
    if (mode === 'explain') {
      return c.json({ ok: true, mode: 'explain', answer: r.text.trim(), path: rel, start_line: startLine, end_line: endLine, usage: uAcc }, 200, NO_STORE)
    }
    const clean = cleanInlineCodeOutput(r.text)
    if (!clean) return c.json({ ok: false, error: '模型返回了空替换代码，已保留原文件不动，请重试或换个说法。', usage: uAcc }, 200, NO_STORE)
    const replaced = applyLineRangeReplacement(rawText, startLine, endLine, clean)
    const cleanNormalized = replaced.text.split('\n').slice(startLine - 1, startLine - 1 + replaced.addedLines).join('\n')
    return c.json({
      ok: true, mode: 'edit', path: rel, start_line: startLine, end_line: endLine,
      original_text: targetText, new_text: cleanNormalized,
      parts: buildInlineDiffParts(targetText, cleanNormalized),
      added_lines: replaced.addedLines, removed_lines: replaced.removedLines,
      mtime: statSync(target).mtimeMs, usage: uAcc, thinking_applied: wire.appliedLevel,
    }, 200, NO_STORE)
  })

  // ---------------- 文件树操作（界面里的新建/重命名/删除，VSCode 资源管理器同款） ----------------
  // 把相对路径解析成工作区内的绝对路径；顺带挡掉「删除/重命名工作区根目录」
  const wsFsTarget = (wsrow: any, rel: string): { target: string; err: string } => {
    const r = String(rel || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!r) return { target: '', err: '不能对工作区根目录执行这个操作' }
    const out = wsResolve(wsrow, r)
    if (out.err || !out.target) return { target: '', err: out.err || '路径无效' }
    if (resolve(out.target) === resolve(String(wsrow.path || ''))) return { target: '', err: '不能对工作区根目录执行这个操作' }
    return { target: out.target, err: '' }
  }
  // 文件名合法性检查（Windows 规则最严，按它来）。返回错误文案，空串 = 合法。
  const badName = (name: string): string => {
    const n = (name || '').trim()
    if (!n) return '名字不能为空'
    if (n === '.' || n === '..') return '名字不能是 . 或 ..'
    if (/[\\/:*?"<>|]/.test(n)) return '名字里不能包含 \\ / : * ? " < > |'
    if (/[. ]$/.test(n)) return '名字不能以点或空格结尾'
    if (n.length > 120) return '名字太长（最多 120 个字符）'
    return ''
  }

  app.post('/api/ws/fs/mkdir', async (c) => {
    const b = await bodyOf(c)
    const wsrow = wsGet(sessions, q(b.ws_id))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = q(b.path)
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target) return c.json({ ok: false, error: err || '路径无效' }, 400, NO_STORE)
    if (existsSync(target)) return c.json({ ok: false, error: '同名文件或文件夹已存在' }, 409, NO_STORE)
    try {
      mkdirSync(target, { recursive: true })
    } catch (e: any) {
      return c.json({ ok: false, error: `创建失败：${(e && e.message) || e}` }, 500, NO_STORE)
    }
    return c.json({ ok: true, path: rel.replace(/^\/+|\/+$/g, '') }, 200, NO_STORE)
  })

  app.post('/api/ws/fs/newfile', async (c) => {
    const b = await bodyOf(c)
    const wsrow = wsGet(sessions, q(b.ws_id))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = q(b.path)
    const { target, err } = wsResolve(wsrow, rel)
    if (err || !target) return c.json({ ok: false, error: err || '路径无效' }, 400, NO_STORE)
    if (existsSync(target)) return c.json({ ok: false, error: '同名文件已存在' }, 409, NO_STORE)
    try {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, '')
    } catch (e: any) {
      return c.json({ ok: false, error: `创建失败：${(e && e.message) || e}` }, 500, NO_STORE)
    }
    return c.json({ ok: true, path: rel.replace(/^\/+|\/+$/g, '') }, 200, NO_STORE)
  })

  app.post('/api/ws/fs/rename', async (c) => {
    const b = await bodyOf(c)
    const wsrow = wsGet(sessions, q(b.ws_id))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const { target, err } = wsFsTarget(wsrow, q(b.path))
    if (err) return c.json({ ok: false, error: err }, 400, NO_STORE)
    const name = q(b.name)
    const bad = badName(name)
    if (bad) return c.json({ ok: false, error: bad }, 400, NO_STORE)
    if (!existsSync(target)) return c.json({ ok: false, error: '文件不存在（可能已被移动或删除）' }, 404, NO_STORE)
    const dst = join(dirname(target), name)
    if (existsSync(dst) && resolve(dst) !== resolve(target)) return c.json({ ok: false, error: '同名文件或文件夹已存在' }, 409, NO_STORE)
    try {
      renameSync(target, dst)
    } catch (e: any) {
      return c.json({ ok: false, error: `重命名失败：${(e && e.message) || e}` }, 500, NO_STORE)
    }
    const relOut = resolve(dst).slice(resolve(String(wsrow.path || '')).length).replace(/^[\\/]+/, '').split(sep).join('/')
    return c.json({ ok: true, path: relOut }, 200, NO_STORE)
  })

  // 删除不真删，挪进数据目录的 ws_trash（可从磁盘找回），避免手滑丢代码
  app.post('/api/ws/fs/delete', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '删除文件/目录需要主口令（可在电脑端操作）')
    const b = await bodyOf(c)
    const wsrow = wsGet(sessions, q(b.ws_id))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const rel = q(b.path)
    const { target, err } = wsFsTarget(wsrow, rel)
    if (err) return c.json({ ok: false, error: err }, 400, NO_STORE)
    if (!existsSync(target)) return c.json({ ok: false, error: '文件不存在（可能已被移动或删除）' }, 404, NO_STORE)
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2')
    const destDir = join(store.dataDir, 'ws_trash', String(wsrow.id), `${stamp}-${randomBytes(3).toString('hex')}`)
    try {
      mkdirSync(destDir, { recursive: true })
      renameSync(target, join(destDir, basename(target)))
      writeFileSync(join(destDir, 'origin.txt'), `${rel}\n${stamp}`)
    } catch (e: any) {
      return c.json({ ok: false, error: `删除失败：${(e && e.message) || e}` }, 500, NO_STORE)
    }
    return c.json({ ok: true, trash: destDir, path: rel }, 200, NO_STORE)
  })

  // 浏览电脑文件夹（新建工作区时选目录）。path 为空返回入口列表
  app.get('/api/fs/list', (c) => {
    const rawPath = String(c.req.query('path') || '').trim()
    if (!rawPath) {
      const roots: { path: string; name: string; dir: boolean }[] = []
      for (const ch of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
        const drive = `${ch}:\\`
        if (existsSync(drive)) roots.push({ path: drive, name: drive, dir: true })
      }
      const desktop = join(process.env.USERPROFILE || '', 'Desktop')
      if (existsSync(desktop)) roots.unshift({ path: desktop, name: '桌面', dir: true })
      const home = process.env.USERPROFILE || ''
      if (home && existsSync(home)) roots.push({ path: home, name: '用户目录', dir: true })
      return c.json({ ok: true, path: '', up: null, entries: roots }, 200, NO_STORE)
    }
    const p = resolve(rawPath)
    if (!existsSync(p) || !statSync(p).isDirectory()) return c.json({ ok: false, error: '文件夹不存在：' + p }, 400, NO_STORE)
    let entries: any[]
    try {
      entries = readdirSync(p, { withFileTypes: true })
    } catch (e: any) {
      return c.json({ ok: false, error: `读取目录失败：${(e && e.message) || e}` }, 400, NO_STORE)
    }
    const dirs: { path: string; name: string; dir: boolean; size?: number }[] = []
    const files: { path: string; name: string; dir: boolean; size?: number }[] = []
    for (const ent of entries as any[]) {
      const full = join(p, ent.name)
      if (ent.isDirectory()) dirs.push({ path: full, name: ent.name, dir: true })
      else {
        let size = 0
        try {
          size = statSync(full).size
        } catch {
          size = 0
        }
        files.push({ path: full, name: ent.name, dir: false, size })
      }
    }
    dirs.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    files.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    const up = dirname(p)
    return c.json({ ok: true, path: p, up: up === p ? null : up, entries: [...dirs, ...files].slice(0, 1000) }, 200, NO_STORE)
  })

  // ---------------- 源代码管理（Git）面板（main.py:16953+ / gitpanel.py 对齐） ----------------
  const gitWs = (wsid: string): string => {
    const wsrow = wsGet(sessions, wsid)
    return wsrow ? String(wsrow.path || '') : ''
  }
  app.get('/api/ws/:wsid/git/status', (c) => {
    const base = gitWs(c.req.param('wsid'))
    if (!base) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    return c.json(gitpanel.status(base), 200, NO_STORE)
  })
  app.get('/api/ws/:wsid/git/diff', (c) => {
    const base = gitWs(c.req.param('wsid'))
    if (!base) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    return c.json(gitpanel.diff(base, String(c.req.query('path') || ''), c.req.query('staged') === '1' || c.req.query('staged') === 'true'), 200, NO_STORE)
  })
  app.post('/api/ws/:wsid/git/stage', async (c) => {
    const base = gitWs(c.req.param('wsid'))
    if (!base) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const b = await bodyOf(c)
    return c.json(gitpanel.stage(base, b.paths, !!b.all), 200, NO_STORE)
  })
  app.post('/api/ws/:wsid/git/unstage', async (c) => {
    const base = gitWs(c.req.param('wsid'))
    if (!base) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const b = await bodyOf(c)
    return c.json(gitpanel.unstage(base, b.paths), 200, NO_STORE)
  })
  app.post('/api/ws/:wsid/git/discard', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '丢弃未提交改动需要主口令')
    const base = gitWs(c.req.param('wsid'))
    if (!base) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const b = await bodyOf(c)
    return c.json(gitpanel.discard(base, b.paths), 200, NO_STORE)
  })
  app.post('/api/ws/:wsid/git/commit', async (c) => {
    const base = gitWs(c.req.param('wsid'))
    if (!base) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const b = await bodyOf(c)
    return c.json(gitpanel.commit(base, q(b.message), !!b.staged_only), 200, NO_STORE)
  })
  app.get('/api/ws/:wsid/git/branches', (c) => {
    const base = gitWs(c.req.param('wsid'))
    if (!base) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    return c.json(gitpanel.branches(base), 200, NO_STORE)
  })
  app.post('/api/ws/:wsid/git/checkout', async (c) => {
    if (!masterOnly(c)) return denyNonMaster(c, '切换 Git 分支需要主口令')
    const base = gitWs(c.req.param('wsid'))
    if (!base) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const b = await bodyOf(c)
    return c.json(gitpanel.checkout(base, q(b.name), !!b.create), 200, NO_STORE)
  })
  app.get('/api/ws/:wsid/git/log', (c) => {
    const base = gitWs(c.req.param('wsid'))
    if (!base) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    return c.json(gitpanel.log(base, Number(c.req.query('limit') || 20)), 200, NO_STORE)
  })

  // /init：扫描工程生成 AGENTS.md 草稿（默认只预览，force 才写入）
  app.post('/api/ws/:wsid/init-guide', async (c) => {
    const wsrow = wsGet(sessions, c.req.param('wsid'))
    if (!wsrow) return c.json({ ok: false, error: '工作区不存在' }, 404, NO_STORE)
    const b = await bodyOf(c)
    const base = String(wsrow.path || '')
    const guideName = 'AGENTS.md'
    const guidePath = join(base, guideName)
    if (existsSync(guidePath) && !b.force) {
      return c.json({ ok: true, exists: true, path: guideName, content: readFileSync(guidePath, 'utf8') }, 200, NO_STORE)
    }
    // 轻量扫描：两层目录树 + README/package.json 开头，够模型判断工程形态
    const lines: string[] = []
    const walk2 = (dir: string, rel: string, depth: number) => {
      if (depth > 2 || lines.length > 220) return
      let entries: any[]
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries as any[]) {
        if (lines.length > 220) return
        if (ent.name.startsWith('.') || TREE_SKIP_DIRS.has(ent.name)) continue
        const r = rel ? `${rel}/${ent.name}` : ent.name
        if (ent.isDirectory()) {
          lines.push(`${'  '.repeat(depth)}${ent.name}/`)
          walk2(join(dir, ent.name), r, depth + 1)
        } else {
          lines.push(`${'  '.repeat(depth)}${ent.name}`)
        }
      }
    }
    walk2(base, '', 0)
    const snippets: string[] = []
    for (const name of ['README.md', 'package.json', 'Cargo.toml', 'pyproject.toml', 'Makefile']) {
      try {
        const t = readFileSync(join(base, name), 'utf8').slice(0, 1500)
        snippets.push(`--- ${name} ---\n${t}`)
      } catch {
        /* 没有就跳过 */
      }
    }
    const cfg = loadConfig(store)
    let uAcc = { prompt: 0, completion: 0, cached: 0 }
    let docErr = ''
    const content = await llmOnce(
      store,
      cfg,
      [
        {
          role: 'user',
          content:
            `请为下面这个工程写一份简洁的 AGENTS.md（给 AI 编程助手看的项目约定）。\n` +
            `要求：1) 一句话说明项目是做什么的；2) 技术栈与关键依赖；3) 目录结构约定（哪些目录放什么）；4) 构建/测试/运行的确切命令；5) 代码风格与注意事项。用中文 Markdown，不超过 60 行，不要套话。\n\n` +
            `【目录结构】\n${lines.join('\n')}\n\n【关键文件节选】\n${snippets.join('\n\n') || '（无）'}`,
        },
      ],
      { maxTokens: 1200, timeoutMs: 90_000, onUsage: (u) => { uAcc = u }, onError: (m) => { docErr = m } },
    )
    if (uAcc.prompt || uAcc.completion) {
      const [cost] = estimateCost(cfg, String(cfg.model || ''), uAcc.prompt, uAcc.completion, uAcc.cached)
      try { sessions.logUsage({ provider: String(providerForModel(cfg, String(cfg.model || ''))?.name || ''), model: String(cfg.model || ''), ...uAcc, cost, kind: 'agents_doc' }) } catch { /* ignore */ }
    }
    if (!content) return c.json({ ok: false, error: '生成失败：' + (docErr || lastLlmError || '模型没有返回内容') }, 500, NO_STORE)
    if (b.force) {
      try {
        writeFileSync(guidePath, content, 'utf8')
      } catch (e: any) {
        return c.json({ ok: false, error: `写入失败：${(e && e.message) || e}` }, 500, NO_STORE)
      }
      return c.json({ ok: true, written: true, path: guideName, content }, 200, NO_STORE)
    }
    return c.json({ ok: true, exists: false, written: false, path: guideName, content }, 200, NO_STORE)
  })
  app.get('/api/preview/:wsid/*', (c) => {
    noteLocalServerHost(c.req.header('host'))
    c.header('Access-Control-Allow-Origin', '*')
    const first = c.req.param('wsid')
    let rel = c.req.path.split(`/api/preview/${first}/`)[1] || ''
    const findWs = (id: string) => (id ? sessions.open().prepare('SELECT path FROM workspaces WHERE id=?').get(id) as any : null)
    let row: any = null
    const firstDec = decodeURIComponent(first)
    const segs = rel.split('/')
    const maybeWs = decodeURIComponent(segs[0] || '')
    // 第一段既支持主/设备口令（兼容旧链接），也支持仅允许读取该工作区预览文件的 HMAC preview_ticket（不泄露主口令）
    if (tokenOk(store, firstDec) || (maybeWs && previewTicketOk(store, maybeWs, firstDec))) {
      row = findWs(maybeWs)
      rel = segs.slice(1).join('/')
      if (!row) return c.json({ ok: false, error: '工作区不存在' }, 404)
    } else {
      if (!tokenOk(store, extractToken(c))) return c.json({ ok: false, error: '需要访问口令' }, 401, NO_STORE)
      row = findWs(first)
      if (!row) return c.json({ ok: false, error: '工作区不存在' }, 404)
    }
    const base = resolve(String(row.path))
    const target = resolve(base, decodeURIComponent(rel))
    if (target !== base && !target.startsWith(base + sep)) return c.json({ ok: false, error: '路径越界' }, 403)
    if (!existsSync(target) || !statSync(target).isFile()) return c.json({ ok: false, error: '文件不存在' }, 404)
    const ext = extname(target).toLowerCase()
    const types: Record<string, string> = {
      '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.svg': 'image/svg+xml',
      '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
      '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.woff': 'font/woff', '.woff2': 'font/woff2',
    }
    const isText = ['.html', '.htm', '.svg', '.css', '.js', '.mjs', '.json', '.txt'].includes(ext) || !types[ext]
    c.header('Content-Type', types[ext] || 'application/octet-stream')
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    // CSP sandbox 隔离成 opaque origin（null），本地 ES module 走 CORS 抓取，需显式放行
    c.header('Access-Control-Allow-Origin', '*')
    const raw = readFileSync(target)
    if (ext === '.html' || ext === '.htm') {
      // 沙箱保持无 allow-same-origin（预览脚本不能碰主应用 DOM/localStorage）；脚本/样式放开任意外链 CDN 以兼容所有第三方库
      c.header('Content-Security-Policy', "sandbox allow-scripts allow-forms; default-src 'self' data: blob:; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' 'self' https: http:; style-src 'self' 'unsafe-inline' https: http:; font-src 'self' data: https: http:; img-src 'self' data: blob: https: http:; media-src 'self' data: blob: https: http:; connect-src 'self' https: http: wss: ws: data:; frame-src 'self' https: http:; worker-src 'self' blob: https: http:; object-src 'none'")
      const reqPath = new URL(c.req.url).pathname
      const dirBase = reqPath.slice(0, reqPath.lastIndexOf('/') + 1)
      return c.body(decoratePreviewHtml(raw.toString('utf-8'), dirBase))
    }
    if (ext === '.svg') {
      c.header('Content-Security-Policy', "sandbox allow-scripts allow-forms; script-src 'unsafe-inline' 'self' https: http:; object-src 'none'")
      return c.body(raw.toString('utf-8'))
    }
    return c.body(isText ? raw.toString('utf-8') : new Uint8Array(raw))
  })

  // ============ 子代理 / 检查点 / 事件 / 市场 / 二维码 / 实时 ============
  app.get('/api/agents', (c) => c.json(listAgentSessions(), 200, NO_STORE))
  app.get('/api/agents/', (c) => c.json(listAgentSessions(), 200, NO_STORE))
  app.post('/api/agents/:id/retry', (c) => c.json(retryAgentSession(c.req.param('id')), 200, NO_STORE))
  // 浏览器桥：桌面端 PanelPreview 把预览页状态（分数/日志/DOM 文本/截图）推回这里合并，
  // 正在等待的 ws_browser 调用被唤醒。GET 供调试/测试读取。
  app.post('/api/browser/state', async (c) => {
    let body: any = {}
    try { body = await c.req.json() } catch { /* 空体按空补丁处理 */ }
    const convId = q(body.conv_id)
    if (!convId) return c.json({ ok: false, error: '缺少 conv_id' }, 400)
    const patch = body.state && typeof body.state === 'object' ? body.state : {}
    const st = mergeBrowserState(convId, patch)
    return c.json({ ok: true, updated: st.updated_at || 0 }, 200, NO_STORE)
  })
  app.get('/api/browser/state', (c) => c.json({ ok: true, state: browserState(q(c.req.query('conv'))) }, 200, NO_STORE))
  app.get('/api/checkpoints', (c) => {
    const wsId = q(c.req.query('ws_id'))
    const bak = wsBackup()
    const checkpoints = wsId && bak ? bak.listCheckpoints(wsId) : []
    return c.json({ ok: true, checkpoints }, 200, NO_STORE)
  })
  app.post('/api/checkpoints/restore', async (c) => {
    const b = await bodyOf(c)
    const wsId = q(b.ws_id)
    const ts = Number(b.ts) || 0
    const wsrow = wsGet(sessions, wsId)
    const bak = wsBackup()
    if (!wsrow || !bak || !ts) return c.json({ ok: false, error: '缺少工作区或检查点时间', restored: [], failed: [] }, 400, NO_STORE)
    const r = bak.restoreCheckpoint(wsId, ts)
    return c.json({ ok: r.failed.length === 0, ...r }, 200, NO_STORE)
  })
  app.get('/api/checkpoints/diff', (c) => {
    const wsId = q(c.req.query('ws_id'))
    const ts = Number(c.req.query('ts')) || 0
    const rel = q(c.req.query('path'))
    const bak = wsBackup()
    if (!wsId || !bak || !ts) return c.json({ ok: false, error: '缺少工作区或检查点时间', files: [] }, 400, NO_STORE)
    try {
      return c.json({ ok: true, files: bak.diffCheckpoint(wsId, ts, rel) }, 200, NO_STORE)
    } catch (e: any) {
      return c.json({ ok: false, error: String(e?.message || e).slice(0, 300), files: [] }, 500, NO_STORE)
    }
  })
  app.post('/api/checkpoints/restore-file', async (c) => {
    const b = await bodyOf(c)
    const wsId = q(b.ws_id)
    const ts = Number(b.ts) || 0
    const rel = q(b.path)
    const wsrow = wsGet(sessions, wsId)
    const bak = wsBackup()
    if (!wsrow || !bak || !ts || !rel) return c.json({ ok: false, error: '缺少工作区、检查点时间或文件路径', restored: [], failed: [] }, 400, NO_STORE)
    const r = bak.restoreFileCheckpoint(wsId, ts, rel)
    return c.json({ ok: r.failed.length === 0 && r.restored.length > 0, ...r }, 200, NO_STORE)
  })
  app.post('/api/kb/upload', async (c) => {
    // 前端上传的是 FormData 文件（pdf/docx/xlsx/文本），解析后入库（对齐 main.py 15154+）
    let form: FormData
    try { form = await c.req.formData() } catch { return c.json({ ok: false, error: '请求必须是 multipart/form-data' }, 400, NO_STORE) }
    const file = form.get('file')
    if (!(file instanceof File)) return c.json({ ok: false, error: '缺少文件' }, 400, NO_STORE)
    const buf = Buffer.from(await file.arrayBuffer())
    if (!buf.length) return c.json({ ok: false, error: '文件为空' }, 400, NO_STORE)
    if (buf.length > 25 * 1024 * 1024) return c.json({ ok: false, error: '文件超过 25MB' }, 400, NO_STORE)
    const name = (file.name || 'file').trim().slice(0, 120)
    const folder = q(form.get('folder'))
    const r = await extractUploadTextAsync(name, buf, 200_000)
    if (r.err) return c.json({ ok: false, error: `${name}：${r.err}` }, 200, NO_STORE)
    const id = sessions.kbAdd({ title: name, folder, source: 'upload:' + (r.ext || 'file'), chars: r.chars, truncated: r.truncated, text: r.text })
    return c.json({ ok: true, id, title: name, chars: r.chars, truncated: r.truncated }, 200, NO_STORE)
  })
  app.get('/api/market', async (c) => {
    // 在线索引（market_url）+ 随包本地索引按 title 去重合并；断网时本地兜底（对齐 main.py 12719+）
    const force = c.req.query('refresh') === '1'
    if (!force && MARKET_CACHE.payload && Date.now() - MARKET_CACHE.at < 300_000) {
      return c.json(MARKET_CACHE.payload, 200, NO_STORE)
    }
    const cfg = loadConfig(store)
    let j: any = null
    let err = ''
    const url = String(cfg.market_url || '').trim()
    if (url) {
      try { j = JSON.parse(await fetchUrlText(url, 4000)) } catch (e: any) { err = String(e?.message || e).slice(0, 160) }
      if (j !== null && (typeof j !== 'object' || Array.isArray(j))) {
        return c.json({ ok: false, error: '市场索引不是合法 JSON' }, 502, NO_STORE)
      }
    }
    let source = 'online'
    const localIdx = opts.marketDir ? join(opts.marketDir, 'index.json') : ''
    if (!j) {
      if (!localIdx || !existsSync(localIdx)) return c.json({ ok: false, error: `市场暂不可达：${err || '未配置 market_url'}` }, 502, NO_STORE)
      try { j = JSON.parse(readFileSync(localIdx, 'utf-8')) } catch { return c.json({ ok: false, error: '本地市场索引损坏' }, 500, NO_STORE) }
      source = 'local'
    }
    const skills: any[] = (j.skills || []).filter((s: any) => s && typeof s === 'object' && s.title && (s.url || s.file))
    const mcp: any[] = (j.mcp || []).filter((s: any) => s && typeof s === 'object' && s.title && typeof s.config === 'object')
    let added = 0
    if (localIdx && existsSync(localIdx)) {
      try {
        const lj = JSON.parse(readFileSync(localIdx, 'utf-8'))
        const seenT = new Set(skills.map((s: any) => String(s.title)))
        for (const s of lj.skills || []) {
          if (s && typeof s === 'object' && s.title && (s.url || s.file) && !seenT.has(String(s.title))) {
            skills.push(s); seenT.add(String(s.title)); added++
          }
        }
        const seenM = new Set(mcp.map((s: any) => String(s.title)))
        for (const s of lj.mcp || []) {
          if (s && typeof s === 'object' && s.title && typeof s.config === 'object' && !seenM.has(String(s.title))) {
            mcp.push(s); seenM.add(String(s.title)); added++
          }
        }
      } catch { /* 本地合并失败不影响在线结果 */ }
    }
    if (added && source === 'online') source = 'online+local'
    const payload = { ok: true, source, skills: skills.slice(0, 100), mcp: mcp.slice(0, 100) }
    MARKET_CACHE.at = Date.now()
    MARKET_CACHE.payload = payload
    return c.json(payload, 200, NO_STORE)
  })
  app.get('/api/qr', async (c) => {
    // 二维码 SVG（纯本地生成；前端把它当 <img src> 用，绝不能返回 JSON）
    const text = q(c.req.query('text')).slice(0, 600)
    if (!text) return c.json({ ok: false, error: '缺少 text' }, 400, NO_STORE)
    try {
      const box = Math.max(2, Math.min(Number(c.req.query('box') || 8) || 8, 16))
      const svg = await QRCode.toString(text, { type: 'svg', margin: 1, width: box * 25, errorCorrectionLevel: 'M' })
      return c.body(svg, 200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' })
    } catch (e: any) {
      return c.json({ ok: false, error: `生成失败：${e?.message || e}`.slice(0, 160) }, 200, NO_STORE)
    }
  })
  // 实时语音 / 流式识别 / 后台任务事件走 WebSocket（upgradeWebSocket + injectWebSocket 在 index.ts 接线）
  if (opts.ws) {
    app.get('/api/events', opts.ws.upgradeWebSocket(eventsWsHandler(store)))
    app.get('/api/asr/ws', opts.ws.upgradeWebSocket(asrWsRelay(store)))
    app.get('/api/realtime', opts.ws.upgradeWebSocket(realtimeWsRelay(store)))
    app.get('/api/cu/voice', opts.ws.upgradeWebSocket(cuVoiceWsHandler({ store, sessions: opts.sessions })))
  }

  // ============ 上下文/请求诊断占位 ============
  app.get('/api/context', (c) => c.json({ ok: true, context: null }, 200, NO_STORE))
}
