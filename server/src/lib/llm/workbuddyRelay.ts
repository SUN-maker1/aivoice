import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { resolveWorkbuddyEffortForModel } from './workbuddyEffort.js'

export const WORKBUDDY_PROVIDER_ID = 'workbuddy-ai'
export const WORKBUDDY_BASE_URL_MARKER = 'http://workbuddy-ai.local/v1'
export const WORKBUDDY_RELAY_BASE_PATH = '/wb-relay/v1'
const WORKBUDDY_UPSTREAM_CHAT_URL = 'https://www.workbuddy.ai/v2/chat/completions'
const WORKBUDDY_DEFAULT_SYS = 'You are a helpful AI assistant.'

export type WbCatalogModel = {
  id: string
  name: string
  ctx: number
  maxOutputTokens: number
  vision: boolean
  tools: boolean
  credits: string
  paywall: boolean
  supportedEfforts?: string[]
  defaultEffort?: string
  canDisableThinking?: boolean
  supportsReasoning?: boolean
}

export function isWorkbuddyProvider(prov: Record<string, any> | null | undefined): boolean {
  if (!prov || typeof prov !== 'object') return false
  if (prov.workbuddy === 'ai' || prov.workbuddy === true) return true
  const b = String(prov.base_url || '').trim().toLowerCase()
  return b.startsWith(WORKBUDDY_BASE_URL_MARKER) || b.includes('/wb-relay/v1')
}

let relayPort = 8080

export function setWorkbuddyRelayPort(port: number): void {
  if (Number.isInteger(port) && port > 0 && port < 65536) relayPort = port
}

export function getWorkbuddyRelayPort(): number {
  return relayPort
}

export function workbuddyRelayBaseUrl(): string {
  return `http://127.0.0.1:${relayPort}${WORKBUDDY_RELAY_BASE_PATH}`
}

export function workbuddyHomeDir(): string {
  const env = String(process.env.WORKBUDDY_AI_HOME || '').trim()
  return env || join(homedir(), '.workbuddy-ai')
}

function sha256HexPrefix(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)
}

export function deriveProtectorKey(atRestSecretKey: string): { key: Buffer; keyId: string } {
  if (typeof atRestSecretKey !== 'string' || !atRestSecretKey.trim()) throw new Error('atRestSecretKey 为空')
  const key = crypto.createHash('sha256').update(Buffer.from(atRestSecretKey.trim(), 'utf8')).digest()
  return { key, keyId: sha256HexPrefix(key) }
}

function encU32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}

function encLp(s: string): Buffer {
  const b = Buffer.from(s, 'utf8')
  return Buffer.concat([encU32(b.length), b])
}

function buildFieldAad(keyId: string, framing: 'file' | 'field'): Buffer {
  return Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'),
    Buffer.from([1]),
    encLp(framing === 'file' ? 'WBEF1' : 'WBEV1'),
    encLp('sym-v1'),
    encU32(1),
    encLp(keyId),
    Buffer.from([framing === 'file' ? 1 : 2]),
    Buffer.from([0]),
    Buffer.from([0]),
  ])
}

export function openEncryptedEnvelope(envB64: string, keyObj: { key: Buffer; keyId: string }, framing: 'file' | 'field' = 'field'): Buffer {
  const j = JSON.parse(Buffer.from(envB64, 'base64').toString('utf8')) as Record<string, any>
  if (j.keyId !== keyObj.keyId) throw new Error(`信封 keyId 不匹配：${j.keyId} != ${keyObj.keyId}`)
  const d = crypto.createDecipheriv('aes-256-gcm', keyObj.key, Buffer.from(String(j.nonce), 'base64'), { authTagLength: 16 })
  d.setAAD(buildFieldAad(String(j.keyId), framing))
  d.setAuthTag(Buffer.from(String(j.authTag), 'base64'))
  return Buffer.concat([d.update(Buffer.from(String(j.ciphertext), 'base64')), d.final()])
}

function secretCachePath(dataDir: string): string {
  return join(dataDir, 'workbuddy_relay_secret.json')
}

function readCachedProtectorKey(dataDir: string): { key: Buffer; keyId: string } | null {
  try {
    const j = JSON.parse(readFileSync(secretCachePath(dataDir), 'utf8')) as Record<string, any>
    if (typeof j.protectorKeyHex === 'string' && /^[0-9a-f]{64}$/i.test(j.protectorKeyHex)) {
      const key = Buffer.from(j.protectorKeyHex, 'hex')
      const keyId = sha256HexPrefix(key)
      if (keyId === j.keyId) return { key, keyId }
    }
  } catch {
    /* ignore */
  }
  return null
}

function writeCachedProtectorKey(dataDir: string, keyObj: { key: Buffer; keyId: string }): void {
  try {
    mkdirSync(dirname(secretCachePath(dataDir)), { recursive: true })
    writeFileSync(secretCachePath(dataDir), JSON.stringify({ protectorKeyHex: keyObj.key.toString('hex'), keyId: keyObj.keyId }), { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* 缓存失败不影响本次使用 */
  }
}

function findWorkbuddyMainPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='WorkBuddyAI-app.exe'\" | Where-Object { $_.CommandLine -notlike '*--type=*' } | Select-Object -First 1 -ExpandProperty ProcessId",
      ],
      { timeout: 10_000, windowsHide: true },
      (err, stdout) => {
        if (err) return reject(new Error(`查找 WorkBuddy AI 主进程失败：${err.message}`))
        const pid = Number(String(stdout).trim().split(/\s+/)[0])
        if (!Number.isInteger(pid) || pid <= 0) return reject(new Error('未检测到正在运行的 WorkBuddy AI，请先打开并登录 WorkBuddy AI 后重试'))
        resolve(pid)
      },
    )
  })
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function isDebugPortOpen(): Promise<boolean> {
  try {
    const r = await fetch('http://127.0.0.1:9229/json/list', { signal: AbortSignal.timeout(500) })
    return r.ok
  } catch {
    return false
  }
}

async function bootstrapProtectorKeyFromRunningApp(): Promise<string> {
  const portWasOpenBefore = await isDebugPortOpen()
  const pid = await findWorkbuddyMainPid()
  const dbgProc = (process as any)._debugProcess
  if (typeof dbgProc !== 'function') throw new Error('当前运行时支持受限，无法读取 WorkBuddy AI 登录态')
  try {
    dbgProc.call(process, pid)
  } catch (e: any) {
    throw new Error(`连接 WorkBuddy AI 调试端口失败：${e?.message || e}`)
  }

  const deadline = Date.now() + 8000
  let targets: any[] = []
  while (Date.now() < deadline) {
    try {
      const r = await fetch('http://127.0.0.1:9229/json/list', { signal: AbortSignal.timeout(1000) })
      if (r.ok) {
        targets = await r.json() as any[]
        if (Array.isArray(targets) && targets.length && targets[0].webSocketDebuggerUrl) break
      }
    } catch {
      /* 等待调试端口就绪 */
    }
    await sleep(120)
  }
  const wsUrl = targets?.[0]?.webSocketDebuggerUrl
  if (!wsUrl) throw new Error('WorkBuddy AI 调试端口未就绪，请确认 WorkBuddy AI 已启动后重试')

  const WS = (globalThis as any).WebSocket
  const ws = new WS(wsUrl)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接 WorkBuddy AI 调试器超时')), 5000)
    ws.onopen = () => { clearTimeout(timer); resolve() }
    ws.onerror = (ev: any) => { clearTimeout(timer); reject(new Error(ev?.message || 'WebSocket 连接失败')) }
  })

  let seq = 1
  const send = (method: string, params: Record<string, any> = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = seq++
      const timer = setTimeout(() => { ws.removeEventListener('message', onMsg); reject(new Error(`调试器执行 ${method} 超时`)) }, 6000)
      const onMsg = (ev: any) => {
        try {
          const m = JSON.parse(String(ev.data))
          if (m.id === id) {
            clearTimeout(timer)
            ws.removeEventListener('message', onMsg)
            resolve(m)
          }
        } catch { /* ignore */ }
      }
      ws.addEventListener('message', onMsg)
      ws.send(JSON.stringify({ id, method, params }))
    })

  const closeDebugIfOurs = () => {
    if (portWasOpenBefore) return
    try {
      ws.send(JSON.stringify({
        id: 999999,
        method: 'Runtime.evaluate',
        params: { expression: `try { process.getBuiltinModule('inspector').close(); } catch (e) {}` },
      }))
    } catch { /* ignore */ }
  }
  try {
    const r = await send('Runtime.evaluate', {
      expression: `(() => { try { return JSON.stringify({ ok: true, v: process._linkedBinding('electron_browser_workbuddy_storage').loggerGet() }); } catch (e) { return JSON.stringify({ ok: false, err: String(e && e.message || e) }); } })()`,
      returnByValue: true,
    })
    const rawVal = r?.result?.result?.value
    if (typeof rawVal !== 'string') throw new Error('未能读取 WorkBuddy AI 构建密钥')
    const parsed = JSON.parse(rawVal) as { ok: boolean; v?: string; err?: string }
    if (!parsed.ok || !parsed.v) throw new Error(`读取 WorkBuddy AI 密钥失败：${parsed.err || 'unknown'}`)
    const cfg = JSON.parse(parsed.v) as { atRestSecretKey?: string }
    if (!cfg.atRestSecretKey) throw new Error('WorkBuddy AI 返回缺少 atRestSecretKey')
    return cfg.atRestSecretKey
  } finally {
    closeDebugIfOurs()
    await sleep(250)
    try { ws.close() } catch { /* ignore */ }
  }
}

async function ensureProtectorKey(dataDir: string, authJson: Record<string, any>): Promise<{ key: Buffer; keyId: string }> {
  const envB64 = authJson?.auth?.accessToken?.envelope
  const cached = readCachedProtectorKey(dataDir)
  if (cached) {
    try {
      openEncryptedEnvelope(envB64, cached, 'field')
      return cached
    } catch { /* 密钥已轮换，重新引导 */ }
  }
  const secret = await bootstrapProtectorKeyFromRunningApp()
  const derived = deriveProtectorKey(secret)
  openEncryptedEnvelope(envB64, derived, 'field')
  writeCachedProtectorKey(dataDir, derived)
  return derived
}

export function authFilePath(): string {
  return join(workbuddyHomeDir(), 'auth', 'workbuddy-desktop-ai.info')
}

function readAuthFileRaw(): { raw: Record<string, any>; mtimeMs: number } {
  const p = authFilePath()
  if (!existsSync(p)) throw new Error('未找到 WorkBuddy AI 登录文件，请先安装并登录 WorkBuddy AI')
  const st = statSync(p)
  return { raw: JSON.parse(readFileSync(p, 'utf8')), mtimeMs: st.mtimeMs }
}

type TokenCache = {
  mtimeMs: number
  accessToken: string
  uid: string
  domain: string
  expiresAt: number
}

let tokenCache: TokenCache | null = null

export function invalidateWorkbuddyTokenCache(): void {
  tokenCache = null
}

function decodeJwtExpAndSub(jwt: string): { exp: number; sub: string } {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1] || '', 'base64url').toString('utf8')) as Record<string, any>
    return { exp: Number(payload.exp) || 0, sub: String(payload.sub || '') }
  } catch {
    return { exp: 0, sub: '' }
  }
}

export async function getWorkbuddyToken(dataDir: string, forceReload = false): Promise<{ token: string; uid: string; domain: string; expiresAt: number }> {
  const { raw, mtimeMs } = readAuthFileRaw()
  if (!forceReload && tokenCache && tokenCache.mtimeMs === mtimeMs && tokenCache.expiresAt * 1000 - Date.now() > 60_000) {
    return { token: tokenCache.accessToken, uid: tokenCache.uid, domain: tokenCache.domain, expiresAt: tokenCache.expiresAt }
  }
  const keyObj = await ensureProtectorKey(dataDir, raw)
  const accessToken = openEncryptedEnvelope(raw.auth.accessToken.envelope, keyObj, 'field').toString('utf8').trim()
  if (!accessToken) throw new Error('WorkBuddy AI access token 为空，请在 WorkBuddy AI 中重新登录')
  const { exp, sub } = decodeJwtExpAndSub(accessToken)
  const uid = sub || String(raw?.account?.uid || '')
  const domain = String(raw?.auth?.domain || '').trim()
  const expiresAt = exp || Math.floor(Number(raw?.auth?.expiresAt || 0) / 1000)
  tokenCache = { mtimeMs, accessToken, uid, domain, expiresAt }
  return { token: accessToken, uid, domain, expiresAt }
}

export async function getWorkbuddyStatus(dataDir: string): Promise<{
  installed: boolean
  loggedIn: boolean
  ready: boolean
  expiresAt: number
  freeModels: string[]
  catalogCount: number
  error: string
}> {
  const catalog = loadWorkbuddyCatalog()
  const freeModels = catalog.models.filter((m) => m.credits === 'x0.00' && m.tools && !m.paywall).map((m) => m.id)
  try {
    const { raw } = readAuthFileRaw()
    const envB64 = raw?.auth?.accessToken?.envelope
    let decrypted = false
    let info: { token: string; expiresAt: number } | null = null
    if (tokenCache && tokenCache.mtimeMs === raw?.auth?.lastRefreshTime) {
      // fall through to normal path
    }
    const cached = readCachedProtectorKey(dataDir)
    if (cached) {
      try {
        const token = openEncryptedEnvelope(envB64, cached, 'field').toString('utf8')
        const { exp } = decodeJwtExpAndSub(token)
        info = { token, expiresAt: exp }
        decrypted = true
      } catch { /* 密钥轮换后待 enable 重新引导 */ }
    }
    return {
      installed: true,
      loggedIn: decrypted,
      ready: decrypted,
      expiresAt: info?.expiresAt || 0,
      freeModels,
      catalogCount: catalog.models.length,
      error: decrypted ? '' : '需要点击「一键接入」完成本机密钥初始化',
    }
  } catch (e: any) {
    return { installed: false, loggedIn: false, ready: false, expiresAt: 0, freeModels, catalogCount: catalog.models.length, error: e?.message || String(e) }
  }
}

let catalogCache: { at: number; value: { models: WbCatalogModel[]; sourceFile: string } } | null = null

export function loadWorkbuddyCatalog(force = false): { models: WbCatalogModel[]; sourceFile: string } {
  if (!force && catalogCache && Date.now() - catalogCache.at < 60_000) return catalogCache.value
  const home = workbuddyHomeDir()
  const candidates: string[] = []
  for (const sub of ['cache', 'product-snapshots']) {
    const dir = join(home, sub)
    try {
      for (const f of readdirSync(dir)) {
        if (f.startsWith('acc-product-config-v3') && f.endsWith('.json')) candidates.push(join(dir, f))
      }
    } catch { /* ignore */ }
  }
  const byMtime = candidates
    .map((p) => {
      try { return { p, mtime: statSync(p).mtimeMs } } catch { return { p, mtime: 0 } }
    })
    .sort((a, b) => b.mtime - a.mtime)

  const fallback: WbCatalogModel[] = [
    { id: 'hy4.1-flash', name: 'Hy4.1 flash', ctx: 960_000, maxOutputTokens: 64_000, vision: true, tools: true, credits: 'x0.00', paywall: false },
    { id: 'hy4flash-free', name: 'Hy4 flash', ctx: 960_000, maxOutputTokens: 64_000, vision: true, tools: true, credits: 'x0.00', paywall: false },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', ctx: 1_000_000, maxOutputTokens: 128_000, vision: true, tools: true, credits: 'x0.00', paywall: false },
  ]

  for (const { p } of byMtime.slice(0, 8)) {
    try {
      const j = JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>
      if (!Array.isArray(j.models) || !j.models.length) continue
      const paywallSet = new Set<string>()
      if (Array.isArray(j.modelTiers)) {
        for (const tier of j.modelTiers) {
          if (tier?.accessMode === 'paywall' && Array.isArray(tier.modelIds)) {
            for (const id of tier.modelIds) paywallSet.add(String(id))
          }
        }
      }
      const out: WbCatalogModel[] = []
      const seen = new Set<string>()
      for (const m of j.models) {
        const id = String(m?.id || '').trim()
        if (!id || seen.has(id)) continue
        if (id.startsWith('custom-local:')) continue
        const maxIn = Number(m.maxInputTokens) || 0
        if (maxIn < 1000) continue
        seen.add(id)
        out.push({
          id,
          name: String(m.name || id),
          ctx: maxIn,
          maxOutputTokens: Number(m.maxOutputTokens) || 32_768,
          vision: m.supportsImages !== false,
          tools: m.supportsToolCall !== false,
          credits: typeof m.credits === 'string' ? m.credits : '',
          paywall: paywallSet.has(id),
          supportedEfforts: Array.isArray(m.reasoning?.supportedEfforts) ? m.reasoning.supportedEfforts.map((x: any) => String(x).toLowerCase()).filter(Boolean) : undefined,
          defaultEffort: typeof (m.reasoning?.defaultEffort || m.reasoning?.effort) === 'string' ? String(m.reasoning.defaultEffort || m.reasoning.effort).toLowerCase() : undefined,
          canDisableThinking: typeof m.reasoning?.canDisableThinking === 'boolean' ? m.reasoning.canDisableThinking : undefined,
          supportsReasoning: m.supportsReasoning !== false,
        })
      }
      if (out.length) {
        catalogCache = { at: Date.now(), value: { models: out, sourceFile: p } }
        return catalogCache.value
      }
    } catch { /* try next */ }
  }
  catalogCache = { at: Date.now(), value: { models: fallback, sourceFile: '' } }
  return catalogCache.value
}

export function buildWorkbuddyOpenAIModels(): { object: string; data: Array<Record<string, any>> } {
  const { models } = loadWorkbuddyCatalog()
  return {
    object: 'list',
    data: models.map((m) => {
      const modalities = m.vision ? ['text', 'image'] : ['text']
      const supported = ['tools', 'reasoning']
      return {
        id: m.id,
        object: 'model',
        created: 0,
        owned_by: 'workbuddy-ai',
        context_length: m.ctx,
        max_input_tokens: m.ctx,
        max_output_tokens: m.maxOutputTokens,
        modalities,
        architecture: { input_modalities: modalities },
        supported_parameters: supported,
        supported_reasoning_levels: m.supportedEfforts || [],
        default_reasoning_level: m.defaultEffort || null,
        can_disable_thinking: m.canDisableThinking ?? null,
        credits: m.credits,
      }
    }),
  }
}

function textFromContent(content: any): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : typeof p === 'string' ? p : ''))
      .filter(Boolean)
      .join('\n')
  }
  return content == null ? '' : String(content)
}

export function buildWorkbuddyUpstreamBody(payload: Record<string, any>, catalog?: WbCatalogModel[]): Record<string, any> {
  const cat = catalog || loadWorkbuddyCatalog().models
  const model = String(payload?.model || '').trim()
  const meta = cat.find((m) => m.id === model)

  let messages = Array.isArray(payload?.messages) ? payload.messages.filter((m: any) => m && typeof m === 'object').map((m: any) => ({ ...m })) : []
  for (const m of messages) {
    if (m.role === 'developer') m.role = 'system'
    if (m.role === 'system' && Array.isArray(m.content)) m.content = textFromContent(m.content)
    if (typeof m.tool_call_id === 'string' && m.tool_call_id) m.tool_call_id = m.tool_call_id
  }
  if (!messages.length || messages[0].role !== 'system') {
    messages.unshift({ role: 'system', content: WORKBUDDY_DEFAULT_SYS })
  }

  const rawMax = Number(payload.max_tokens ?? payload.max_completion_tokens ?? 8192)
  let maxTokens = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 8192
  maxTokens = Math.max(64, maxTokens)
  if (meta && meta.maxOutputTokens > 0) maxTokens = Math.min(maxTokens, meta.maxOutputTokens)

  const rawEffParam = payload.reasoning_effort ? String(payload.reasoning_effort).trim().toLowerCase() : ''
  const reqLevel = rawEffParam === 'minimal' ? 'low' : rawEffParam === 'disabled' ? 'off' : rawEffParam
    ? rawEffParam
    : payload.thinking?.type === 'disabled' || payload.enable_thinking === false
      ? 'off'
      : payload.enable_thinking === true || payload.thinking?.type === 'enabled' ? 'low' : 'auto'
  const effortRes = resolveWorkbuddyEffortForModel({ level: reqLevel, rawEffort: rawEffParam || undefined, meta })
  const effort = effortRes.effort || 'low'

  const out: Record<string, any> = {
    model,
    messages,
    stream: true,
    max_tokens: maxTokens,
    reasoning_effort: effort,
  }
  if (typeof payload.temperature === 'number' && Number.isFinite(payload.temperature)) out.temperature = payload.temperature
  if (typeof payload.top_p === 'number' && Number.isFinite(payload.top_p)) out.top_p = payload.top_p
  if (Array.isArray(payload.stop) || typeof payload.stop === 'string') out.stop = payload.stop
  if (Array.isArray(payload.tools) && payload.tools.length) {
    out.tools = payload.tools
    if (payload.tool_choice !== undefined && payload.tool_choice !== null) out.tool_choice = payload.tool_choice
  }
  if (payload.response_format && typeof payload.response_format === 'object') out.response_format = payload.response_format
  return out
}

export function workbuddyUpstreamHeaders(token: string, uid: string, domain: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'x-requested-with': 'XMLHttpRequest',
    'X-Conversation-ID': crypto.randomUUID(),
    'X-Conversation-Request-ID': crypto.randomUUID(),
    'acp-connection-id': crypto.randomUUID(),
    'X-Conversation-Message-ID': crypto.randomUUID(),
    'X-Request-ID': crypto.randomUUID(),
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'x-codebuddy-request': '1',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': '5.13.4',
    'X-Private-Data': 'true',
    'X-Product': 'SaaS',
    'User-Agent': 'WorkBuddy/5.13.4 WorkBuddy/5.13.4',
  }
  if (uid) headers['X-User-Id'] = uid
  if (domain) headers['X-Domain'] = domain
  return headers
}

async function postUpstream(dataDir: string, body: Record<string, any>, signal?: AbortSignal): Promise<Response> {
  let tokenInfo = await getWorkbuddyToken(dataDir, false)
  const doFetch = (token: string) =>
    fetch(WORKBUDDY_UPSTREAM_CHAT_URL, {
      method: 'POST',
      headers: workbuddyUpstreamHeaders(token, tokenInfo.uid, tokenInfo.domain),
      body: JSON.stringify(body),
      signal: signal ? combineSignals(signal, 15 * 60_000) : AbortSignal.timeout(15 * 60_000),
    })
  let res = await doFetch(tokenInfo.token)
  if (res.status === 401) {
    try { await res.body?.cancel() } catch { /* ignore */ }
    invalidateWorkbuddyTokenCache()
    tokenInfo = await getWorkbuddyToken(dataDir, true)
    res = await doFetch(tokenInfo.token)
  }
  return res
}

function combineSignals(a: AbortSignal, timeoutMs: number): AbortSignal {
  if (typeof (AbortSignal as any).any === 'function') return (AbortSignal as any).any([a, AbortSignal.timeout(timeoutMs)])
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('WorkBuddy 请求超时')), timeoutMs)
  a.addEventListener('abort', () => { clearTimeout(timer); ctrl.abort(a.reason) }, { once: true })
  return ctrl.signal
}

export async function callWorkbuddyChatRaw(dataDir: string, payload: Record<string, any>, signal?: AbortSignal): Promise<Response> {
  const body = buildWorkbuddyUpstreamBody(payload)
  return postUpstream(dataDir, body, signal)
}

export function sanitizeWorkbuddyChunk(obj: any, requestedModel: string): Record<string, any> | null {
  if (!obj || typeof obj !== 'object') return null
  const choicesIn = Array.isArray(obj.choices) ? obj.choices : []
  const choices: any[] = []
  for (const ch of choicesIn) {
    if (!ch || typeof ch !== 'object') continue
    const d = ch.delta && typeof ch.delta === 'object' ? ch.delta : {}
    const delta: Record<string, any> = {}
    if (typeof d.role === 'string' && d.role) delta.role = d.role
    if (typeof d.content === 'string' && d.content) delta.content = d.content
    const rc = d.reasoning_content ?? d.reasoning
    if (typeof rc === 'string' && rc) delta.reasoning_content = rc
    if (Array.isArray(d.tool_calls) && d.tool_calls.length) {
      const tcs: any[] = []
      for (const tc of d.tool_calls) {
        if (!tc || typeof tc !== 'object') continue
        const fn = tc.function && typeof tc.function === 'object' ? tc.function : {}
        const outTc: Record<string, any> = { index: Number.isFinite(Number(tc.index)) ? Number(tc.index) : 0 }
        if (tc.id) { outTc.id = String(tc.id); outTc.type = 'function' }
        const f: Record<string, any> = {}
        if (fn.name) f.name = String(fn.name)
        if (fn.arguments !== undefined && fn.arguments !== null && fn.arguments !== '') f.arguments = String(fn.arguments)
        outTc.function = f
        tcs.push(outTc)
      }
      if (tcs.length) delta.tool_calls = tcs
    }
    const finish = ch.finish_reason ? String(ch.finish_reason) : null
    if (!Object.keys(delta).length && !finish && !obj.usage) continue
    choices.push({ index: Number.isFinite(Number(ch.index)) ? Number(ch.index) : 0, delta, finish_reason: finish })
  }
  if (!choices.length && !obj.usage) return null
  const out: Record<string, any> = {
    id: String(obj.id || crypto.randomUUID()),
    object: 'chat.completion.chunk',
    created: Number(obj.created) || Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices,
  }
  if (obj.usage && typeof obj.usage === 'object') out.usage = obj.usage
  return out
}

export function aggregateWorkbuddyChunks(chunks: Array<Record<string, any>>, requestedModel: string): Record<string, any> {
  let content = ''
  let reasoning = ''
  let finishReason = ''
  let usage: any = null
  const tools = new Map<number, { id: string; name: string; args: string }>()
  let id = ''
  let created = Math.floor(Date.now() / 1000)

  for (const c of chunks) {
    if (!id && c.id) id = String(c.id)
    if (c.created) created = Number(c.created) || created
    if (c.usage) usage = c.usage
    const ch = Array.isArray(c.choices) ? c.choices[0] : null
    if (!ch) continue
    if (ch.finish_reason) finishReason = String(ch.finish_reason)
    const d = ch.delta || {}
    if (typeof d.content === 'string') content += d.content
    if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const idx = Number(tc.index) || 0
        let slot = tools.get(idx)
        if (!slot) { slot = { id: '', name: '', args: '' }; tools.set(idx, slot) }
        if (tc.id) slot.id = String(tc.id)
        const fn = tc.function || {}
        if (fn.name) slot.name += String(fn.name)
        if (fn.arguments) slot.args += String(fn.arguments)
      }
    }
  }
  const toolCalls = [...tools.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, t], i) => ({
      id: t.id || `call_${idx}_${i}`,
      type: 'function',
      function: { name: t.name, arguments: t.args },
    }))
  const message: Record<string, any> = { role: 'assistant', content }
  if (reasoning) message.reasoning_content = reasoning
  if (toolCalls.length) message.tool_calls = toolCalls
  return {
    id: id || crypto.randomUUID(),
    object: 'chat.completion',
    created,
    model: requestedModel,
    choices: [{ index: 0, message, finish_reason: finishReason || (toolCalls.length ? 'tool_calls' : 'stop') }],
    usage,
  }
}

/** WorkBuddy 非 OpenAI chunk 形态的报错信封（HTTP 200 或 SSE data 内也可能带 {code,msg} 或 {error}）。 */
export function workbuddyEnvelopeError(obj: any): { message: string; code?: string | number } | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  if (Array.isArray(obj.choices) && obj.choices.length) return null
  if (obj.error) {
    const message = typeof obj.error === 'string' ? obj.error : String(obj.error?.message || obj.error?.msg || JSON.stringify(obj.error))
    return { message: message || '上游返回错误', code: obj.error?.code ?? obj.error?.type }
  }
  if (obj.code !== undefined && Number(obj.code) !== 0) {
    return { message: String(obj.msg || obj.message || `上游返回错误码 ${obj.code}`), code: obj.code }
  }
  if (obj.success === false && (obj.msg || obj.message)) {
    return { message: String(obj.msg || obj.message) }
  }
  return null
}

function toCleanErrorPayload(e: any, fallbackType = 'upstream_stream_error'): Record<string, any> {
  const src = e?.payload?.error || e?.error || null
  const message = String(e?.message || src?.message || src?.msg || '上游流异常')
  const out: Record<string, any> = { message, type: String(src?.type || fallbackType) }
  if (src?.code !== undefined && src?.code !== null) out.code = String(src.code)
  return { error: out }
}

async function* iterateSseJson(body: ReadableStream<Uint8Array>, stats?: { sawDone: boolean }): AsyncGenerator<any> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  let finished = false
  try {
    while (!finished) {
      const { done, value } = await reader.read()
      if (done) finished = true
      else buf += decoder.decode(value, { stream: true })
      if (finished) buf += decoder.decode()
      const lines = buf.split(/\r?\n/)
      buf = finished ? '' : (lines.pop() || '')
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line || line.startsWith(':') || !line.startsWith('data:')) continue
        const payloadStr = line.slice(5).trim()
        if (!payloadStr) continue
        if (payloadStr === '[DONE]') { if (stats) stats.sawDone = true; finished = true; break }
        try { yield JSON.parse(payloadStr) } catch { /* 忽略非 JSON 行 */ }
      }
    }
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}

function sseDataLine(obj: Record<string, any>): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`)
}

export function createWorkbuddyCleanStream(upstreamBody: ReadableStream<Uint8Array>, requestedModel: string): ReadableStream<Uint8Array> {
  const stats = { sawDone: false }
  const gen = iterateSseJson(upstreamBody, stats)
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let emitted = 0
      let failed = false
      try {
        while (true) {
          const { done, value } = await gen.next()
          if (done) break
          const envErr = workbuddyEnvelopeError(value)
          if (envErr) {
            const errObj: Record<string, any> = { message: envErr.message, type: 'workbuddy_upstream_error' }
            if (envErr.code !== undefined) errObj.code = String(envErr.code)
            controller.enqueue(sseDataLine({ error: errObj }))
            failed = true
            break
          }
          const clean = sanitizeWorkbuddyChunk(value, requestedModel)
          if (clean) { emitted++; controller.enqueue(sseDataLine(clean)) }
        }
        // 空流绝不能伪装成正常 [DONE] 收尾，否则上层 empty_reply 降档追问会诱发模型编造完成汇报
        if (!failed && emitted === 0) {
          controller.enqueue(sseDataLine({
            error: {
              message: stats.sawDone ? '上游返回了空响应（未生成正文或工具调用），请重试' : '上游响应流提前中断，未收到有效内容，请重试',
              type: 'upstream_empty_stream',
            },
          }))
          failed = true
        }
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
        controller.close()
      } catch (e: any) {
        try {
          controller.enqueue(sseDataLine(toCleanErrorPayload(e)))
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
          controller.close()
        } catch { /* 已关闭 */ }
      } finally {
        try { await gen.return(undefined as any) } catch { /* ignore */ }
        if (failed) { try { await upstreamBody.cancel('upstream stream aborted').catch(() => null) } catch { /* ignore */ } }
      }
    },
    async cancel(reason) {
      try { await gen.return(undefined as any) } catch { /* ignore */ }
      try { await upstreamBody.cancel(reason) } catch { /* ignore */ }
    },
  })
}

export async function collectWorkbuddyCompletion(upstreamBody: ReadableStream<Uint8Array>, requestedModel: string): Promise<Record<string, any>> {
  const chunks: Array<Record<string, any>> = []
  try {
    for await (const obj of iterateSseJson(upstreamBody)) {
      const envErr = workbuddyEnvelopeError(obj)
      if (envErr) {
        const err = new Error(envErr.message) as Error & { payload?: any }
        err.payload = { error: { message: envErr.message, ...(envErr.code !== undefined ? { code: String(envErr.code) } : {}) } }
        throw err
      }
      const clean = sanitizeWorkbuddyChunk(obj, requestedModel)
      if (clean) chunks.push(clean)
    }
  } catch (e: any) {
    try { await upstreamBody.cancel('collect failed').catch(() => null) } catch { /* ignore */ }
    throw e
  }
  if (!chunks.length) {
    const err = new Error('上游返回空响应流（无正文、无工具调用、无用量），请重试') as Error & { payload?: any }
    err.payload = { error: { message: err.message, type: 'upstream_empty_stream' } }
    throw err
  }
  return aggregateWorkbuddyChunks(chunks, requestedModel)
}

/** 上游在要求 stream=true 时仍回了非 SSE JSON（合法 chat.completion 或 {code,msg} 错误）。 */
export function handleNonSseUpstreamJson(json: any, rawText: string, requestedModel: string, wantStream: boolean): { ok: true; body: Record<string, any> } | { ok: false; message: string; code?: any } {
  const envErr = workbuddyEnvelopeError(json)
  if (envErr && !Array.isArray(json?.choices)) return { ok: false, message: envErr.message, code: envErr.code }
  if (json && Array.isArray(json.choices) && json.choices.length) {
    const msg = json.choices[0].message || {}
    const out = { ...json, model: requestedModel }
    if (!wantStream) return { ok: true, body: out }
    const delta: Record<string, any> = { role: String(msg.role || 'assistant'), content: typeof msg.content === 'string' ? msg.content : '' }
    if (msg.reasoning_content) delta.reasoning_content = String(msg.reasoning_content)
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) delta.tool_calls = msg.tool_calls.map((tc: any, i: number) => ({ ...tc, index: i }))
    const chunk = {
      id: String(json.id || crypto.randomUUID()), object: 'chat.completion.chunk', created: Number(json.created) || Math.floor(Date.now() / 1000), model: requestedModel,
      choices: [{ index: 0, delta, finish_reason: json.choices[0].finish_reason || (delta.tool_calls ? 'tool_calls' : 'stop') }],
      ...(json.usage ? { usage: json.usage } : {}),
    }
    return { ok: true, body: { __sseRaw: `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n` } }
  }
  const msg = json ? String(json.msg || json.message || JSON.stringify(json).slice(0, 300)) : (rawText || '上游返回非流式异常响应').slice(0, 300)
  return { ok: false, message: `上游未返回 SSE 流：${msg}` }
}
