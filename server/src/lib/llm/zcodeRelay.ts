import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import type { IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openAIToAnthropicBody } from './transport.js'
import { ZCODE_OFFICIAL_SYSTEM } from './zcodeSysPrompt.js'

export const ZCODE_PROVIDER_ID = 'zcode-plan'
export const ZCODE_BASE_URL_MARKER = 'http://zcode-plan.local/v1'
export const ZCODE_RELAY_BASE_PATH = '/zcode-relay/v1'

export const ZCODE_DEFAULT_UPSTREAM_URL = 'https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages'
export const ZCODE_DEFAULT_MODEL_IDS = ['GLM-5.4', 'GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo']
const ZCODE_USER_AGENT = 'ZCode/4.2.4 ai-sdk/provider-utils/4.0.27 runtime/node.js/22'
const ZCODE_PRICE_SOURCE = 'ZCode 套餐额度内免费'

export type ZcodeModelInfo = {
  id: string
  name: string
  ctx: number
  maxOutputTokens: number
  vision: boolean
}

export type ZcodeModelProbeFailure = { id: string; status: number; code?: string | number; message: string }

export class ZcodeUpstreamError extends Error {
  status: number
  code?: string | number
  type: string
  constructor(message: string, status = 502, code?: string | number, type = 'zcode_upstream_error') {
    super(message)
    this.name = 'ZcodeUpstreamError'
    this.status = normalizeHttpStatus(status)
    this.code = code
    this.type = type
  }
}

function normalizeHttpStatus(n: number): number {
  return Number.isInteger(n) && n >= 400 && n <= 599 ? n : 502
}

export function isZcodeProvider(prov: Record<string, any> | null | undefined): boolean {
  if (!prov || typeof prov !== 'object') return false
  if (prov.zcode === 'plan' || prov.zcode === true) return true
  const b = String(prov.base_url || '').trim().toLowerCase()
  return b.startsWith(ZCODE_BASE_URL_MARKER) || b.includes(ZCODE_RELAY_BASE_PATH)
}

let relayPort = 8080

export function setZcodeRelayPort(port: number): void {
  if (Number.isInteger(port) && port > 0 && port < 65536) relayPort = port
}

export function getZcodeRelayPort(): number {
  return relayPort
}

export function zcodeRelayBaseUrl(): string {
  return `http://127.0.0.1:${relayPort}${ZCODE_RELAY_BASE_PATH}`
}

export function zcodeHomeDir(): string {
  const env = String(process.env.ZCODE_HOME || '').trim()
  return env || join(homedir(), '.zcode', 'v2')
}

/* ---------------- 本地凭据解密与 Windows 凭据管理器主密钥（仅内存缓存，不落盘） ---------------- */

// 用 advapi32 CredEnumerateW 读取当前用户凭据管理器里 ZCode 的加密主密钥（@zai/keyring 写入）
const ZCODE_ENUM_PS = [
  '$src = @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public class CredManZc {',
  '  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]',
  '  public struct CREDENTIAL {',
  '    public uint Flags; public uint Type; public IntPtr TargetName; public IntPtr Comment;',
  '    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;',
  '    public uint CredentialBlobSize; public IntPtr CredentialBlob;',
  '    public uint Persist; public uint AttributeCount; public IntPtr Attributes;',
  '    public IntPtr TargetAlias; public IntPtr UserName;',
  '  }',
  '  [DllImport("advapi32.dll", EntryPoint="CredEnumerateW", SetLastError=true, CharSet=CharSet.Unicode)]',
  '  public static extern bool CredEnumerate(string filter, uint flag, out uint count, out IntPtr credentials);',
  '  [DllImport("advapi32.dll", SetLastError=true)]',
  '  public static extern bool CredFree(IntPtr buffer);',
  '}',
  '"@;',
  'Add-Type -TypeDefinition $src',
  '$cnt = [uint32]0; $ptr = [IntPtr]::Zero',
  '$arr = @()',
  'if ([CredManZc]::CredEnumerate("*.ZCode Credential Encryption", 0, [ref]$cnt, [ref]$ptr)) {',
  '  for ($i=0; $i -lt $cnt; $i++) {',
  '    $entryPtr = [Runtime.InteropServices.Marshal]::ReadIntPtr($ptr, $i * [IntPtr]::Size)',
  '    $c = [Runtime.InteropServices.Marshal]::PtrToStructure($entryPtr, [type][CredManZc+CREDENTIAL])',
  '    $blob = ""',
  '    if ($c.CredentialBlobSize -gt 0) { $blob = [Runtime.InteropServices.Marshal]::PtrToStringUni($c.CredentialBlob, [int]($c.CredentialBlobSize/2)) }',
  '    $arr += @{ blob = $blob }',
  '  }',
  '  [CredManZc]::CredFree($ptr) | Out-Null',
  '}',
  'ConvertTo-Json -InputObject @($arr) -Compress -Depth 3',
].join('\n')

type MasterKeyObj = { key: Buffer; keyId: string }
let masterKeysCache: { keys: MasterKeyObj[]; at: number } | null = null
let tokenCache: { token: string; mtimeMs: number; at: number } | null = null

export function clearZcodeCredentialCache(): void {
  masterKeysCache = null
  tokenCache = null
}

function loadMasterKeys(force = false): Promise<MasterKeyObj[]> {
  const envKey = String(process.env.ZCODE_MASTER_KEY_B64 || '').trim()
  if (envKey) {
    const key = Buffer.from(envKey, 'base64url')
    if (key.length === 32) return Promise.resolve([{ key, keyId: crypto.createHash('sha256').update(key).digest('hex').slice(0, 24) }])
  }
  if (!force && masterKeysCache && Date.now() - masterKeysCache.at < 10 * 60_000) {
    return Promise.resolve(masterKeysCache.keys)
  }
  if (process.platform !== 'win32') return Promise.resolve([])
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ZCODE_ENUM_PS],
      { timeout: 15_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([])
        try {
          const parsed = JSON.parse(String(stdout || '').trim() || '[]')
          const arr = Array.isArray(parsed) ? parsed : [parsed]
          const keys: MasterKeyObj[] = []
          for (const it of arr) {
            const b64 = String(it?.blob || '').trim()
            if (!b64) continue
            const key = Buffer.from(b64, 'base64url')
            if (key.length === 32) {
              keys.push({ key, keyId: crypto.createHash('sha256').update(key).digest('hex').slice(0, 24) })
            }
          }
          masterKeysCache = { keys, at: Date.now() }
          resolve(keys)
        } catch {
          resolve([])
        }
      },
    )
  })
}

/** 解开 ZCode enc:v2:os:<keyId24>:<iv>.<tag>.<ct> 信封（AES-256-GCM 无 AAD），或直接返回明文 */
export async function decryptZcodeCredentialValue(raw: string): Promise<string> {
  const s = String(raw || '').trim()
  if (!s.startsWith('enc:v2:')) return s
  const m = /^enc:v2:[a-z0-9]+:([0-9a-f]{24}):([^.\s]+)\.([^.\s]+)\.([^.\s]+)$/i.exec(s)
  if (!m) throw new ZcodeUpstreamError('ZCode 本地凭据信封格式无法识别，请在 ZCode 客户端重新登录', 401)
  const keyId = m[1]!.toLowerCase()
  let keys = await loadMasterKeys(false)
  let mk = keys.find((k) => k.keyId === keyId)
  if (!mk) {
    keys = await loadMasterKeys(true)
    mk = keys.find((k) => k.keyId === keyId)
  }
  if (!mk) {
    throw new ZcodeUpstreamError('未能从 Windows 凭据管理器读取 ZCode 主密钥（仅支持已在本机登录的 ZCode 客户端）', 401)
  }
  try {
    const iv = Buffer.from(m[2]!, 'base64url')
    const tag = Buffer.from(m[3]!, 'base64url')
    const ct = Buffer.from(m[4]!, 'base64url')
    const d = crypto.createDecipheriv('aes-256-gcm', mk.key, iv, { authTagLength: 16 })
    d.setAuthTag(tag)
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8').trim()
  } catch {
    throw new ZcodeUpstreamError('ZCode 本地凭据解密失败（主密钥可能已轮换），请打开 ZCode 客户端重新登录', 401)
  }
}

/** 读取当前登录账号的 ZCode Start Plan JWT（zcodejwttoken） */
export async function getZcodeToken(opts: { forceRefresh?: boolean } = {}): Promise<string> {
  const p = join(zcodeHomeDir(), 'credentials.json')
  let mtimeMs = 0
  try {
    mtimeMs = statSync(p).mtimeMs
  } catch {
    throw new ZcodeUpstreamError(`未找到 ZCode 本地凭据（${p}），请先安装并打开 ZCode 客户端登录`, 401)
  }
  if (!opts.forceRefresh && tokenCache && tokenCache.mtimeMs === mtimeMs && Date.now() - tokenCache.at < 60_000) {
    return tokenCache.token
  }
  let parsed: Record<string, any>
  try {
    parsed = JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    throw new ZcodeUpstreamError('ZCode credentials.json 解析失败，请重新打开 ZCode 客户端', 401)
  }
  const raw = parsed?.['zcodejwttoken']
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ZcodeUpstreamError('ZCode 本地凭据中缺少 zcodejwttoken，请先在 ZCode 客户端登录账号', 401)
  }
  const token = (await decryptZcodeCredentialValue(raw)).trim()
  if (!token) throw new ZcodeUpstreamError('ZCode 登录令牌为空，请在 ZCode 客户端重新登录', 401)
  tokenCache = { token, mtimeMs, at: Date.now() }
  return token
}

/* ---------------- 模型目录与套餐可用模型探测 ---------------- */

export function findZcodeBuiltinConfigPath(): string {
  const root = join(zcodeHomeDir(), 'runtime', 'provider')
  const found: Array<{ p: string; mtime: number }> = []
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>
    try { entries = readdirSync(dir, { withFileTypes: true }) as any } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      try {
        if (e.isDirectory()) walk(full, depth + 1)
        else if (e.name === 'zcode-builtin.json' && e.isFile()) found.push({ p: full, mtime: statSync(full).mtimeMs })
      } catch { /* 忽略单个坏文件/目录 */ }
    }
  }
  if (existsSync(root)) walk(root, 0)
  found.sort((a, b) => b.mtime - a.mtime)
  for (const f of found) {
    if (f.p.includes('0.0.0-dev')) continue
    try {
      const j = JSON.parse(readFileSync(f.p, 'utf8'))
      const rules = j?.config?.providerConfigRules?.providerRules || j?.config?.providerRules || []
      const text = JSON.stringify(rules)
      if (text.includes('start-plan') || text.includes('builtinModelIds')) return f.p
    } catch { /* 继续找下一个 */ }
  }
  return found[0]?.p || ''
}

function mergeDeepSimple(base: Record<string, any>, extra: Record<string, any>): Record<string, any> {
  const out = { ...base }
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = mergeDeepSimple(out[k], v)
    } else if (v !== undefined) {
      out[k] = v
    }
  }
  return out
}

export function loadZcodeCatalog(): ZcodeModelInfo[] {
  const p = findZcodeBuiltinConfigPath()
  let ids = [...ZCODE_DEFAULT_MODEL_IDS]
  let modelRules: any[] = []
  if (p) {
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'))
      const providerRules = j?.config?.providerConfigRules?.providerRules || []
      const target = providerRules.find((r: any) => r.providerId === 'account:bigmodel-start-plan' || r.providerId === 'account:zai-start-plan')
      if (Array.isArray(target?.builtinModelIds) && target.builtinModelIds.length) {
        ids = target.builtinModelIds.map(String)
      } else if (Array.isArray(target?.config?.builtinModelIds) && target.config.builtinModelIds.length) {
        ids = target.config.builtinModelIds.map(String)
      }
      modelRules = j?.config?.modelConfigRules?.modelRules || []
    } catch { /* 用默认目录 */ }
  }
  const overrides = readZcodeProviderModelOverrides()
  return ids.map((id) => {
    let acc: Record<string, any> = {}
    for (const r of modelRules) {
      try {
        if (r?.modelMatch && new RegExp(String(r.modelMatch), 'i').test(id) && r?.config?.properties) {
          acc = mergeDeepSimple(acc, r.config.properties)
        }
      } catch { /* 非法正则跳过 */ }
    }
    // ZCode 用户侧 provider_config.json 的模型覆盖优先于内置规则（例如把 GLM-5.4 的 contextWindow 设为 1M）
    for (const o of overrides) {
      if (o.modelId.toLowerCase() !== id.toLowerCase()) continue
      if (!/start-plan/i.test(o.providerId)) continue
      acc = mergeDeepSimple(acc, o.properties)
    }
    // 上下文窗口跟随 ZCode 自己的模型配置（GLM-5.4 = 1M）：旧版在这里硬截 200K，
    // 会让界面显示 200K、自动压缩线提前 5 倍触发，与模型真实窗口不符
    const cw = Number(acc.contextWindow)
    return {
      id,
      name: id,
      ctx: Number.isFinite(cw) && cw >= 8_000 && cw <= 20_000_000 ? Math.trunc(cw) : 200_000,
      maxOutputTokens: 128_000,
      vision: !!(acc?.inputFormat?.supportsImage),
    }
  })
}

/** ZCode 用户配置 ~/.zcode/v2/provider_config.json 里的模型级覆盖：
 *  { modelId, providerId, config: { properties: { contextWindow } } }（ZCode 客户端里改的上下文窗口存在这里） */
function readZcodeProviderModelOverrides(): Array<{ modelId: string; providerId: string; properties: Record<string, any> }> {
  const p = join(zcodeHomeDir(), 'provider_config.json')
  if (!existsSync(p)) return []
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'))
    const rules = j?.config?.modelConfigRules?.providerModelRules || j?.modelConfigRules?.providerModelRules || []
    if (!Array.isArray(rules)) return []
    return rules
      .filter((r: any) => r && typeof r === 'object' && r.modelId && r?.config?.properties && typeof r.config.properties === 'object')
      .map((r: any) => ({ modelId: String(r.modelId), providerId: String(r.providerId || ''), properties: r.config.properties }))
  } catch {
    return []
  }
}

export function buildZcodeOpenAIModels(items: Array<string | { id: string; ctx?: number }>) {
  const now = Math.floor(Date.now() / 1000)
  return {
    object: 'list',
    data: items.map((it) => {
      const id = typeof it === 'string' ? it : String(it.id || '')
      const ctx = typeof it === 'string' ? 0 : Number(it.ctx) || 0
      return {
        id,
        object: 'model',
        created: now,
        owned_by: 'zcode',
        ...(ctx > 0 ? { context_length: ctx, context_window: ctx, max_input_tokens: ctx } : {}),
      }
    }),
  }
}

export function zcodePriceEntry(): { in: number; cached_in: number; out: number; source: string } {
  return { in: 0, cached_in: 0, out: 0, source: ZCODE_PRICE_SOURCE }
}

/* ---------------- OpenAI → ZCode Anthropic 请求体转换 ---------------- */

function systemTextOf(content: any): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((p) => (p && p.type === 'text' ? String(p.text || '') : '')).filter(Boolean).join('\n')
  return content == null ? '' : String(content)
}

export function resolveZcodeReasoning(payload: Record<string, any>): { thinking: Record<string, any>; outputConfig?: Record<string, any>; omitTemp: boolean } {
  let level = ''
  if (payload.reasoning_effort !== undefined && payload.reasoning_effort !== null) level = String(payload.reasoning_effort).trim().toLowerCase()
  else if (payload.enable_thinking === false) level = 'off'
  else if (payload.enable_thinking === true) level = 'low'
  else if (payload.thinking && typeof payload.thinking === 'object') {
    level = payload.thinking.type === 'disabled' ? 'off' : 'auto'
  }
  if (level === 'off' || level === 'none' || level === 'disabled' || level === 'minimal') {
    return { thinking: { type: 'disabled' }, omitTemp: false }
  }
  const effortMap: Record<string, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', persistent: 'max' }
  const eff = effortMap[level] || ''
  if (!eff) {
    return { thinking: { type: 'enabled' }, omitTemp: true }
  }
  return { thinking: { type: 'enabled' }, outputConfig: { effort: eff }, omitTemp: true }
}

export function buildZcodeSystemBlocks(customSys: string): Array<Record<string, any>> {
  // 网关实测校验：必须是 3 个 system block，且 block[0]、block[1] 为官方固定文本；
  // block[2] 内容完全自由——因此用 aivoice 自身的 system 原文替换官方第 3 块（剥除 ZCode 的记忆目录、Skill、编程规则），
  // 让用户的 agent 壳规则直接处在 Anthropic system 最高优先级位置，而非降级塞进 user 消息。
  const ticket = [structuredClone(ZCODE_OFFICIAL_SYSTEM[0]!), structuredClone(ZCODE_OFFICIAL_SYSTEM[1]!)]
  const text = String(customSys || '').trim() || 'You are a helpful AI assistant. Work with the user toward their goals.'
  return [...ticket, { type: 'text', text, cache_control: { type: 'ephemeral' } }]
}

export function buildZcodeAnthropicBody(payload: Record<string, any>): Record<string, any> {
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : []
  const leadingSys: string[] = []
  const nonSystem: any[] = []
  let seenTurn = false
  for (const m of rawMessages) {
    if (!m || typeof m !== 'object') continue
    if (m.role === 'system' || m.role === 'developer') {
      const t = systemTextOf(m.content).trim()
      if (!t) continue
      if (!seenTurn) leadingSys.push(t)
      else nonSystem.push({ role: 'user', content: `<system-reminder>\n${t}\n</system-reminder>` })
      continue
    }
    seenTurn = true
    nonSystem.push(m)
  }

  const maxTokensIn = Math.trunc(Number(payload.max_tokens ?? payload.max_completion_tokens)) || 4096
  const anth = openAIToAnthropicBody({
    ...payload,
    messages: nonSystem,
    max_tokens: Math.min(128_000, Math.max(1024, maxTokensIn)),
    stream: true,
    thinking: null,
  })
  const body: Record<string, any> = {
    model: String(payload.model || ''),
    max_tokens: anth.max_tokens,
    messages: Array.isArray(anth.messages) ? anth.messages : [],
    stream: true,
    // 第 3 块即 aivoice 自身 system 原文（不含 ZCode 官方第 3 块的私有记忆/Skill 规则）
    system: buildZcodeSystemBlocks(leadingSys.join('\n\n')),
  }
  if (!body.messages.length) body.messages.push({ role: 'user', content: [{ type: 'text', text: '你好' }] })
  if (body.messages[0].role !== 'user') body.messages.unshift({ role: 'user', content: [{ type: 'text', text: '请继续。' }] })

  if (Array.isArray(anth.tools) && anth.tools.length) {
    body.tools = anth.tools.map((t: any) => {
      const clean = { ...t }
      delete clean.cache_control
      return clean
    })
  }
  if (payload.tool_choice) {
    if (typeof payload.tool_choice === 'string') {
      const map: Record<string, string> = { auto: 'auto', none: 'none', required: 'any' }
      if (map[payload.tool_choice]) body.tool_choice = { type: map[payload.tool_choice] }
      else if (payload.tool_choice.startsWith('tool_')) body.tool_choice = { type: 'tool', name: payload.tool_choice.slice(5) }
    } else if (typeof payload.tool_choice === 'object') {
      const fn = payload.tool_choice.function || payload.tool_choice
      if (payload.tool_choice.type === 'function' && fn?.name) body.tool_choice = { type: 'tool', name: String(fn.name) }
      else if (payload.tool_choice.type) body.tool_choice = payload.tool_choice
    }
  }

  const reasoning = resolveZcodeReasoning(payload)
  body.thinking = reasoning.thinking
  if (reasoning.outputConfig) body.output_config = reasoning.outputConfig
  if (body.thinking.type === 'enabled') {
    // 思考开启时给足思考+正文输出预算，防止小 max_tokens 被思考吃光导致正文空响应
    body.max_tokens = Math.min(128_000, Math.max(Number(body.max_tokens) || 0, 8_192))
  }
  if (!reasoning.omitTemp) {
    const temp = Number(payload.temperature)
    if (payload.temperature !== undefined && payload.temperature !== null && Number.isFinite(temp)) body.temperature = temp
  }
  if (Array.isArray(payload.stop) && payload.stop.length) body.stop_sequences = payload.stop.slice(0, 4).map(String)
  else if (typeof payload.stop === 'string' && payload.stop) body.stop_sequences = [payload.stop]
  return body
}

/* ---------------- 上游 HTTP/SSE 传输（node:https 直连 + 全小写请求头） ---------------- */

type UpstreamResp = {
  status: number
  contentType: string
  res: IncomingMessage
  rawBody?: string
  json?: any
  retryAfterMs: number
}

function httpRequestRaw(urlStr: string, bodyObj: Record<string, any>, token: string, signal?: AbortSignal, timeoutMs = 120_000): Promise<{ status: number; contentType: string; res: IncomingMessage; retryAfterMs: number }> {
  const bodyStr = JSON.stringify(bodyObj)
  const u = new URL(urlStr)
  const isHttp = u.protocol === 'http:'
  const mod = isHttp ? http : https
  // 与 ZCode 官方客户端实测一致的请求头（键名全小写；不要加多余自定义头）
  const headers: Record<string, string | number> = {
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
    'http-referer': 'https://zcode.z.ai',
    'user-agent': ZCODE_USER_AGENT,
    'authorization': `Bearer ${token}`,
    'x-api-key': token,
    'content-length': Buffer.byteLength(bodyStr),
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (e: Error) => {
      if (settled) return
      settled = true
      reject(e)
    }
    const req = mod.request(u, { method: 'POST', headers, agent: false }, (res) => {
      const status = res.statusCode || 0
      if (status >= 200 && status < 300) {
        settled = true
        const ra = String(res.headers['retry-after'] || '')
        const raNum = Number(ra)
        const retryAfterMs = ra ? (Number.isFinite(raNum) ? Math.max(0, raNum * 1000) : Math.max(0, Date.parse(ra) - Date.now())) : 0
        resolve({ status, contentType: String(res.headers['content-type'] || '').toLowerCase(), res, retryAfterMs })
      } else {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => { if (size < 262_144) { chunks.push(c); size += c.length } })
        res.on('end', () => {
          settled = true
          try { res.destroy() } catch { /* ignore */ }
          const text = Buffer.concat(chunks).toString('utf8')
          const ra = String(res.headers['retry-after'] || '')
          const raNum = Number(ra)
          const retryAfterMs = ra ? (Number.isFinite(raNum) ? Math.max(0, raNum * 1000) : 0) : 0
          reject(makeUpstreamHttpError(status, text, retryAfterMs))
        })
      }
    })
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('ZCode 上游连接超时（无响应数据）'))
    })
    if (signal) {
      if (signal.aborted) {
        req.destroy(new Error('aborted'))
        return
      }
      const onAbort = () => { req.destroy(new Error('请求已取消')) }
      signal.addEventListener('abort', onAbort, { once: true })
      req.on('close', () => signal.removeEventListener('abort', onAbort))
    }
    req.on('error', (e) => {
      if (signal?.aborted) fail(new ZcodeUpstreamError('请求已取消', 499))
      else fail(e instanceof ZcodeUpstreamError ? e : new ZcodeUpstreamError(`连接 ZCode 上游失败：${e.message}`, 502))
    })
    req.end(bodyStr)
  })
}

async function readNodeStreamText(stream: AsyncIterable<Buffer | string>, maxBytes = 16 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += b.length
    if (total <= maxBytes) chunks.push(b)
    else chunks.push(b.subarray(0, Math.max(0, b.length - (total - maxBytes))))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function mapBusinessCodeStatus(code: string | number | undefined, fallback: number): number {
  const n = Number(code)
  if (n === 1005) return 402 // Insufficient Start Plan balance → 套餐额度耗尽语义，上层停止重试
  if (n === 3006 || n === 3001) return 400 // 模型不可用 / 参数错误
  if (n === 3012) return 502 // 客户端门禁拒绝（理论上固定官方 system 后不会触发）
  if (n === 401 || n === 1001 || n === 1002) return 401
  return fallback
}

function makeUpstreamHttpError(status: number, rawText: string, retryAfterMs = 0): ZcodeUpstreamError {
  let msg = String(rawText || '').trim().slice(0, 400)
  let code: string | number | undefined
  let type = 'zcode_upstream_error'
  try {
    const j = JSON.parse(rawText || '{}')
    code = j?.code ?? j?.error?.code ?? j?.error?.type
    msg = String(j?.msg || j?.message || j?.error?.message || msg || `上游返回 ${status}`)
  } catch { /* 非 JSON */ }
  let mapped = status
  if (code !== undefined) mapped = mapBusinessCodeStatus(code, status)
  if (code === 1005) type = 'insufficient_quota'
  if (status === 401 || status === 403) type = 'authentication_error'
  const fullMsg = msg.startsWith('上游返回') ? msg : `ZCode 上游错误（HTTP ${mapped}${code !== undefined ? `, code ${code}` : ''}）：${msg}`
  const err = new ZcodeUpstreamError(fullMsg, mapped, code, type) as ZcodeUpstreamError & { retryAfterMs?: number }
  err.retryAfterMs = retryAfterMs
  return err
}

/** ZCode 网关有时返回 HTTP 200 + JSON {code:1005, msg:"Insufficient Start Plan balance..."} 假成功，必须识别 */
export function zcodeBusinessError(obj: any): { message: string; code?: string | number } | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  if (Array.isArray(obj.content) && obj.type === 'message') return null
  if (Array.isArray(obj.choices) && obj.choices.length) return null
  if (obj.error) {
    const e = obj.error
    const message = typeof e === 'string' ? e : String(e?.message || e?.msg || JSON.stringify(e))
    return { message: message || '上游返回错误', code: e?.code ?? e?.type }
  }
  if (obj.code !== undefined && obj.code !== null && Number(obj.code) !== 0) {
    return { message: String(obj.msg || obj.message || `上游返回错误码 ${obj.code}`), code: obj.code }
  }
  if (obj.type === 'error') {
    return { message: String(obj.msg || obj.message || '上游流错误') }
  }
  return null
}

async function openZcodeHttpOnce(payload: Record<string, any>, token: string, signal?: AbortSignal, timeoutMs = 120_000, urlOverride?: string, omitOutputConfig = false): Promise<UpstreamResp> {
  const url = urlOverride || String(process.env.ZCODE_UPSTREAM_URL || '').trim() || ZCODE_DEFAULT_UPSTREAM_URL
  const upstreamBody = buildZcodeAnthropicBody(payload)
  if (omitOutputConfig) delete upstreamBody.output_config
  const r = await httpRequestRaw(url, upstreamBody, token, signal, timeoutMs)
  if (!r.contentType.includes('text/event-stream')) {
    const text = await readNodeStreamText(r.res)
    let json: any = null
    try { json = JSON.parse(text) } catch { /* 非 JSON */ }
    if (!json) throw new ZcodeUpstreamError(`ZCode 上游未返回 SSE/JSON：${text.slice(0, 240) || '空响应'}`, 502)
    const biz = zcodeBusinessError(json)
    if (biz) {
      const st = mapBusinessCodeStatus(biz.code, 502)
      throw new ZcodeUpstreamError(`ZCode 上游业务错误（code ${biz.code ?? '-'}）：${biz.message}`, st, biz.code, biz.code === 1005 ? 'insufficient_quota' : 'zcode_upstream_error')
    }
    if (Array.isArray(json.content) || Array.isArray(json.choices)) {
      return { ...r, rawBody: text, json }
    }
    throw new ZcodeUpstreamError(`无法识别的 ZCode 上游响应：${text.slice(0, 200)}`, 502)
  }
  return r
}

async function openZcodeHttp(payload: Record<string, any>, signal?: AbortSignal, timeoutMs?: number, urlOverride?: string, tokenOverride?: string): Promise<UpstreamResp> {
  const firstToken = tokenOverride || (await getZcodeToken())
  try {
    return await openZcodeHttpOnce(payload, firstToken, signal, timeoutMs, urlOverride)
  } catch (e: any) {
    if (e instanceof ZcodeUpstreamError && e.status === 400 && /output_?config|reasoning_effort|\beffort\b/i.test(e.message) && !payload.__noEffortCfg) {
      // 个别上游模型版本不支持 output_config.effort 时仅回退一次该参数（保留 thinking 开关与内置系统规则），绝不重试额度错误
      try {
        return await openZcodeHttpOnce({ ...payload, __noEffortCfg: true }, firstToken, signal, timeoutMs, urlOverride, true)
      } catch (inner: any) {
        e = inner
      }
    }
    if (e instanceof ZcodeUpstreamError && (e.status === 401 || e.status === 403) && !tokenOverride) {
      // 本地凭据可能刚被 ZCode 刷新：强制重读一次再试一次
      let freshToken = ''
      try { freshToken = await getZcodeToken({ forceRefresh: true }) } catch { throw e }
      if (freshToken && freshToken !== firstToken) {
        return await openZcodeHttpOnce(payload, freshToken, signal, timeoutMs, urlOverride)
      }
    }
    throw e
  }
}

/* ---------------- Anthropic SSE 事件 → OpenAI chat.completion.chunk ---------------- */

const ANTH_STOP_TO_OPENAI: Record<string, string> = {
  end_turn: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
  stop_sequence: 'stop',
  pause_turn: 'stop',
}

type StreamState = {
  id: string
  model: string
  inputTokens: number
  cacheRead: number
  cacheCreate: number
  outputTokens: number
  nextToolIdx: number
  tools: Map<number, { toolIndex: number; id: string; name: string }>
  sawAnyOutput: boolean
  sawMessageStop: boolean
  finishReason: string
}

function createStreamState(model: string): StreamState {
  return {
    id: `chatcmpl-zc-${crypto.randomBytes(10).toString('hex')}`,
    model,
    inputTokens: 0,
    cacheRead: 0,
    cacheCreate: 0,
    outputTokens: 0,
    nextToolIdx: 0,
    tools: new Map(),
    sawAnyOutput: false,
    sawMessageStop: false,
    finishReason: '',
  }
}

function usageObj(st: StreamState): Record<string, any> {
  const prompt = st.inputTokens + st.cacheRead + st.cacheCreate
  return {
    prompt_tokens: prompt,
    completion_tokens: st.outputTokens,
    total_tokens: prompt + st.outputTokens,
    prompt_tokens_details: { cached_tokens: st.cacheRead },
    ...(st.cacheCreate ? { cache_creation_input_tokens: st.cacheCreate } : {}),
  }
}

function makeChunk(st: StreamState, delta: Record<string, any>, finishReason: string | null = null, withUsage = false) {
  const ch: Record<string, any> = {
    id: st.id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: st.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
  if (withUsage) ch.usage = usageObj(st)
  return ch
}

function anthEventToChunks(obj: any, st: StreamState): Record<string, any>[] {
  if (!obj || typeof obj !== 'object') return []
  const biz = zcodeBusinessError(obj)
  if (biz && obj.type !== 'ping') {
    throw new ZcodeUpstreamError(`ZCode 上游错误：${biz.message}`, mapBusinessCodeStatus(biz.code, 502), biz.code, biz.code === 1005 ? 'insufficient_quota' : 'zcode_upstream_error')
  }
  const type = String(obj.type || '')
  if (type === 'error') {
    const err = obj.error || {}
    const code = err.code ?? err.type
    const status = mapBusinessCodeStatus(code, String(err.type || '').includes('overloaded') ? 503 : 502)
    throw new ZcodeUpstreamError(`ZCode 上游流错误（${err.type || code || ''}）：${String(err.message || '未知错误').slice(0, 300)}`, status, code)
  }
  if (type === 'message_start') {
    const u = obj.message?.usage || {}
    st.id = String(obj.message?.id || st.id)
    st.inputTokens = Number(u.input_tokens || 0) || 0
    st.cacheRead = Number(u.cache_read_input_tokens || 0) || 0
    st.cacheCreate = Number(u.cache_creation_input_tokens || 0) || 0
    return [makeChunk(st, { role: 'assistant' })]
  }
  if (type === 'content_block_start') {
    const cb = obj.content_block || {}
    const idx = Number(obj.index ?? 0) || 0
    if (cb.type === 'tool_use') {
      const entry = { toolIndex: st.nextToolIdx++, id: String(cb.id || `call_${idx}`), name: String(cb.name || '') }
      st.tools.set(idx, entry)
      st.sawAnyOutput = true
      const initArgs = cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length ? JSON.stringify(cb.input) : ''
      return [makeChunk(st, { tool_calls: [{ index: entry.toolIndex, id: entry.id, type: 'function', function: { name: entry.name, ...(initArgs ? { arguments: initArgs } : {}) } }] })]
    }
    if (cb.type === 'text' && cb.text) {
      st.sawAnyOutput = true
      return [makeChunk(st, { content: String(cb.text) })]
    }
    if (cb.type === 'thinking' && cb.thinking) {
      return [makeChunk(st, { reasoning_content: String(cb.thinking) })]
    }
    return []
  }
  if (type === 'content_block_delta') {
    const d = obj.delta || {}
    if (d.type === 'text_delta' && d.text) {
      st.sawAnyOutput = true
      return [makeChunk(st, { content: String(d.text) })]
    }
    if (d.type === 'thinking_delta' && d.thinking) {
      return [makeChunk(st, { reasoning_content: String(d.thinking) })]
    }
    if (d.type === 'input_json_delta') {
      const idx = Number(obj.index ?? 0) || 0
      let entry = st.tools.get(idx)
      if (!entry) {
        entry = { toolIndex: st.nextToolIdx++, id: `call_${idx}`, name: '' }
        st.tools.set(idx, entry)
      }
      st.sawAnyOutput = true
      return [makeChunk(st, { tool_calls: [{ index: entry.toolIndex, function: { arguments: String(d.partial_json ?? '') } }] })]
    }
    return []
  }
  if (type === 'message_delta') {
    const u = obj.usage || {}
    if (u.input_tokens !== undefined) st.inputTokens = Number(u.input_tokens) || st.inputTokens
    if (u.output_tokens !== undefined) st.outputTokens = Number(u.output_tokens) || st.outputTokens
    const stop = obj.delta?.stop_reason ? String(obj.delta.stop_reason) : ''
    if (stop) {
      st.finishReason = ANTH_STOP_TO_OPENAI[stop] || 'stop'
      st.sawAnyOutput = true
    }
    return [makeChunk(st, {}, st.finishReason || null, true)]
  }
  if (type === 'message_stop') {
    st.sawMessageStop = true
    return []
  }
  return []
}

function aggregateOpenAIChunks(chunks: Array<Record<string, any>>, requestedModel: string, st: StreamState): Record<string, any> {
  let content = ''
  let reasoning = ''
  let finish = ''
  let usage: any = null
  const tools = new Map<number, { id: string; name: string; args: string }>()
  let id = ''
  for (const c of chunks) {
    if (c.id && !id) id = String(c.id)
    if (c.usage) usage = c.usage
    const choice = Array.isArray(c.choices) ? c.choices[0] : null
    if (!choice) continue
    if (choice.finish_reason) finish = String(choice.finish_reason)
    const d = choice.delta || {}
    if (typeof d.content === 'string') content += d.content
    if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const i = Number(tc.index) || 0
        let slot = tools.get(i)
        if (!slot) { slot = { id: '', name: '', args: '' }; tools.set(i, slot) }
        if (tc.id) slot.id = String(tc.id)
        if (tc.function?.name) slot.name += String(tc.function.name)
        if (tc.function?.arguments) slot.args += String(tc.function.arguments)
      }
    }
  }
  const toolCalls = [...tools.entries()].sort((a, b) => a[0] - b[0]).map(([i, t]) => ({
    id: t.id || `call_${i}`,
    type: 'function',
    function: { name: t.name, arguments: t.args || '{}' },
  }))
  const message: Record<string, any> = { role: 'assistant', content: content || (toolCalls.length ? null : '') }
  if (reasoning) message.reasoning_content = reasoning
  if (toolCalls.length) message.tool_calls = toolCalls
  return {
    id: id || st.id || `chatcmpl-zc-${crypto.randomBytes(8).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [{ index: 0, message, finish_reason: finish || (toolCalls.length ? 'tool_calls' : 'stop') }],
    usage: usage || usageObj(st),
  }
}

function nonStreamMessageToChunks(json: any, requestedModel: string): Record<string, any>[] {
  if (Array.isArray(json?.choices)) {
    return [{
      id: String(json.id || `chatcmpl-zc-${crypto.randomBytes(6).toString('hex')}`),
      object: 'chat.completion.chunk',
      created: Number(json.created) || Math.floor(Date.now() / 1000),
      model: requestedModel,
      choices: (json.choices || []).map((ch: any, i: number) => ({ index: i, delta: { role: 'assistant', ...(ch.message || {}) }, finish_reason: ch.finish_reason || 'stop' })),
      ...(json.usage ? { usage: json.usage } : {}),
    }]
  }
  // Anthropic 非流式 message JSON → 拆成标准 chunk（思考、正文、工具调用）
  const st = createStreamState(requestedModel)
  st.id = String(json.id || st.id)
  st.inputTokens = Number(json.usage?.input_tokens || 0) || 0
  st.cacheRead = Number(json.usage?.cache_read_input_tokens || 0) || 0
  st.cacheCreate = Number(json.usage?.cache_creation_input_tokens || 0) || 0
  st.outputTokens = Number(json.usage?.output_tokens || 0) || 0
  const out: Record<string, any>[] = [makeChunk(st, { role: 'assistant' })]
  const blocks = Array.isArray(json.content) ? json.content : []
  blocks.forEach((b: any, idx: number) => {
    if (!b || typeof b !== 'object') return
    if (b.type === 'thinking' && b.thinking) out.push(makeChunk(st, { reasoning_content: String(b.thinking) }))
    else if (b.type === 'text' && b.text) out.push(makeChunk(st, { content: String(b.text) }))
    else if (b.type === 'tool_use') {
      const entry = { toolIndex: st.nextToolIdx++, id: String(b.id || `call_${idx}`), name: String(b.name || '') }
      st.tools.set(idx, entry)
      out.push(makeChunk(st, { tool_calls: [{ index: entry.toolIndex, id: entry.id, type: 'function', function: { name: entry.name, arguments: JSON.stringify(b.input ?? {}) } }] }))
    }
  })
  const finish = ANTH_STOP_TO_OPENAI[String(json.stop_reason || '')] || 'stop'
  out.push(makeChunk(st, {}, finish, true))
  return out
}

type RawSseEvent = { eventName: string; obj: any }

async function* iterateAnthropicSse(res: IncomingMessage, signal?: AbortSignal): AsyncGenerator<RawSseEvent> {
  const decoder = new (await import('node:string_decoder')).StringDecoder('utf8')
  let buf = ''
  let dataLines: string[] = []
  let eventName = ''
  const emit = function* (evName: string, dLines: string[]): Generator<RawSseEvent> {
    const raw = dLines.join('\n').trim()
    if (!raw) return
    if (raw === '[DONE]') return
    let obj: any = null
    try { obj = JSON.parse(raw) } catch { return }
    yield { eventName: evName, obj }
  }
  try {
    for await (const chunk of res) {
      if (signal?.aborted) { try { res.destroy() } catch { /* ignore */ } break }
      buf += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (let line of lines) {
        line = line.replace(/\r$/, '')
        if (!line) {
          yield* emit(eventName, dataLines)
          dataLines = []
          eventName = ''
          continue
        }
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) eventName = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
      }
    }
    buf += decoder.end()
    if (buf.trim()) {
      for (const line of buf.split(/\r?\n/)) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
      }
    }
    if (dataLines.length) yield* emit(eventName, dataLines)
  } finally {
    try { res.destroy() } catch { /* ignore */ }
  }
}

/* ---------------- 对外统一调用入口（本地流式 / 非流式） ---------------- */

function sseBytes(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function sseData(obj: Record<string, any>): Uint8Array {
  return sseBytes(`data: ${JSON.stringify(obj)}\n\n`)
}

export type ZcodeChatOpenResult =
  | { mode: 'json'; body: Record<string, any> }
  | { mode: 'stream'; stream: ReadableStream<Uint8Array> }

export async function runZcodeChatCompletion(opts: {
  payload: Record<string, any>
  signal?: AbortSignal
  upstreamUrl?: string
  tokenOverride?: string
  timeoutMs?: number
}): Promise<ZcodeChatOpenResult> {
  const payload = opts.payload || {}
  const requestedModel = String(payload.model || '')
  const wantStream = payload.stream === true
  const timeoutMs = opts.timeoutMs || Number(process.env.ZCODE_UPSTREAM_TIMEOUT_MS || 120_000) || 120_000
  const up = await openZcodeHttp(payload, opts.signal, timeoutMs, opts.upstreamUrl, opts.tokenOverride)

  // 上游返回非流式 JSON（含假 200 已在 openZcodeHttp 拦截，这里只剩合法 message JSON）
  if (up.json) {
    const chunks = nonStreamMessageToChunks(up.json, requestedModel)
    const st = createStreamState(requestedModel)
    if (!wantStream) {
      const body = aggregateOpenAIChunks(chunks, requestedModel, st)
      const hasContent = String(body.choices?.[0]?.message?.content || '').length > 0 || (body.choices?.[0]?.message?.tool_calls?.length > 0)
      if (!hasContent) throw new ZcodeUpstreamError('ZCode 上游返回空响应（无正文或工具调用）', 502, undefined, 'upstream_empty_stream')
      return { mode: 'json', body }
    }
    const raw = chunks.map((c) => sseData(c)).concat([sseBytes('data: [DONE]\n\n')])
    return {
      mode: 'stream',
      stream: new ReadableStream<Uint8Array>({
        start(controller) { for (const b of raw) controller.enqueue(b); controller.close() },
      }),
    }
  }

  if (!wantStream) {
    const st = createStreamState(requestedModel)
    const chunks: Array<Record<string, any>> = []
    try {
      for await (const ev of iterateAnthropicSse(up.res, opts.signal)) {
        for (const c of anthEventToChunks(ev.obj, st)) chunks.push(c)
      }
    } catch (e) {
      try { up.res.destroy() } catch { /* ignore */ }
      throw e
    }
    const body = aggregateOpenAIChunks(chunks, requestedModel, st)
    const hasContent = String(body.choices?.[0]?.message?.content || '').length > 0 || (body.choices?.[0]?.message?.tool_calls?.length > 0)
    if (!hasContent || (!st.sawMessageStop && !st.finishReason)) {
      throw new ZcodeUpstreamError(st.sawMessageStop ? '上游返回了空响应（未生成正文或工具调用），请重试' : '上游响应流提前中断，未收到完整结束事件', 502, undefined, 'upstream_empty_stream')
    }
    return { mode: 'json', body }
  }

  // 本地流式：把 Anthropic SSE 翻成 OpenAI SSE；错误通过 data.error 透出，绝不伪造空成功
  const signal = opts.signal
  const res = up.res
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const st = createStreamState(requestedModel)
      let failed = false
      try {
        for await (const ev of iterateAnthropicSse(res, signal)) {
          if (signal?.aborted) break
          if (String(ev.obj?.type || '') === 'ping') {
            controller.enqueue(sseBytes(': keep-alive\n\n'))
            continue
          }
          const chunks = anthEventToChunks(ev.obj, st)
          for (const c of chunks) controller.enqueue(sseData(c))
        }
        if (!failed && !st.sawAnyOutput) {
          failed = true
          controller.enqueue(sseData({
            error: {
              message: '上游返回了空响应（未生成正文或工具调用），请重试',
              type: 'upstream_empty_stream',
            },
          }))
        } else if (!failed && !st.sawMessageStop && !signal?.aborted) {
          failed = true
          controller.enqueue(sseData({
            error: {
              message: '上游响应流提前中断，未收到结束事件',
              type: 'upstream_stream_error',
            },
          }))
        }
        controller.enqueue(sseBytes('data: [DONE]\n\n'))
        try { controller.close() } catch { /* 已关闭 */ }
      } catch (e: any) {
        try {
          if (!signal?.aborted) {
            controller.enqueue(sseData({
              error: {
                message: String(e?.message || '上游流异常').slice(0, 400),
                type: String(e?.type || 'zcode_upstream_error'),
                ...(e?.code !== undefined ? { code: e.code } : {}),
              },
            }))
          }
          controller.enqueue(sseBytes('data: [DONE]\n\n'))
          try { controller.close() } catch { /* ignore */ }
        } catch { /* ignore */ }
      } finally {
        try { res.destroy() } catch { /* ignore */ }
      }
    },
    cancel() {
      try { res.destroy() } catch { /* ignore */ }
    },
  })
  return { mode: 'stream', stream }
}

/* ---------------- 状态探测与可用模型筛选 ---------------- */

const probeCache = new Map<string, { ok: boolean; status: number; code?: string | number; message: string; checkedAt: number }>()

export function clearZcodeModelProbeCache(): void {
  probeCache.clear()
}

function markProbeResult(id: string, ok: boolean, status: number, message: string, code?: string | number) {
  probeCache.set(id, { ok, status, code, message, checkedAt: Date.now() })
}

/** 用极小 max_tokens 请求探测模型在当前套餐是否有余额/可用；不消耗可感知额度 */
export async function probeZcodeModel(id: string, opts: { force?: boolean; timeoutMs?: number } = {}): Promise<{ id: string; ok: boolean; status: number; code?: string | number; message: string }> {
  const hit = probeCache.get(id)
  if (!opts.force && hit && Date.now() - hit.checkedAt < (hit.ok ? 10 * 60_000 : 2 * 60_000)) {
    return { id, ok: hit.ok, status: hit.status, code: hit.code, message: hit.message }
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs || 20_000)
  try {
    const r = await runZcodeChatCompletion({
      payload: {
        model: id,
        stream: false,
        max_tokens: 64,
        reasoning_effort: 'off',
        messages: [{ role: 'user', content: '回复OK' }],
      },
      signal: ac.signal,
      timeoutMs: opts.timeoutMs || 20_000,
    })
    if (r.mode === 'json') {
      markProbeResult(id, true, 200, 'ok')
      return { id, ok: true, status: 200, message: 'ok' }
    }
    markProbeResult(id, false, 502, '流式探测异常')
    return { id, ok: false, status: 502, message: '流式探测异常' }
  } catch (e: any) {
    const status = e instanceof ZcodeUpstreamError ? e.status : (ac.signal.aborted ? 504 : 502)
    const code = e instanceof ZcodeUpstreamError ? e.code : undefined
    const message = ac.signal.aborted ? '探测超时' : String(e?.message || e).slice(0, 200)
    markProbeResult(id, false, status, message, code)
    return { id, ok: false, status, ...(code !== undefined ? { code } : {}), message }
  } finally {
    clearTimeout(timer)
  }
}

export async function probeZcodeCatalog(force = false): Promise<{ available: ZcodeModelInfo[]; unavailable: ZcodeModelProbeFailure[] }> {
  const catalog = loadZcodeCatalog()
  // 确保请求前能拿到 token（未登录直接抛清晰错误）
  await getZcodeToken()
  const results = await Promise.all(catalog.map((m) => probeZcodeModel(m.id, { force })))
  const available: ZcodeModelInfo[] = []
  const unavailable: ZcodeModelProbeFailure[] = []
  catalog.forEach((m, i) => {
    const r = results[i]!
    if (r.ok) available.push(m)
    else unavailable.push({ id: m.id, status: r.status, ...(r.code !== undefined ? { code: r.code } : {}), message: r.message })
  })
  return { available, unavailable }
}

export async function buildZcodeOpenAIModelsLive(): Promise<{ object: string; data: any[] }> {
  try {
    const { available } = await probeZcodeCatalog(false)
    if (available.length) return buildZcodeOpenAIModels(available)
  } catch { /* 探测失败退到本地目录 */ }
  return buildZcodeOpenAIModels(loadZcodeCatalog())
}

export async function getZcodeStatus(opts: { probe?: boolean } = {}): Promise<Record<string, any>> {
  const dir = zcodeHomeDir()
  const credPath = join(dir, 'credentials' + '.json')
  const installed = existsSync(credPath) || existsSync(dir)
  let loggedIn = false
  let authError = ''
  let token: string | null = null
  try {
    token = await getZcodeToken()
    loggedIn = !!token
  } catch (e: any) {
    authError = String(e?.message || e)
  }
  const catalog = loadZcodeCatalog().map((m) => m.id)
  let freeModels: string[] = []
  let unavailableModels: ZcodeModelProbeFailure[] = []
  if (loggedIn && opts.probe !== false) {
    try {
      const pr = await probeZcodeCatalog(false)
      freeModels = pr.available.map((m) => m.id)
      unavailableModels = pr.unavailable
    } catch (e: any) {
      authError = String(e?.message || e)
    }
  }
  return {
    installed,
    loggedIn,
    error: loggedIn ? '' : (authError || '请先在 ZCode 客户端登录账号并领取套餐'),
    catalogModels: catalog,
    freeModels,
    unavailableModels,
    platformSupported: process.platform === 'win32' || !!process.env.ZCODE_MASTER_KEY_B64,
  }
}
