import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const OPENCODE_PROVIDER_ID = 'opencode-free'
export const OPENCODE_BASE_URL_MARKER = 'http://opencode-free.local/v1'
export const OPENCODE_RELAY_BASE_PATH = '/oc-relay/v1'
const OPENCODE_PROVIDER_TYPE = 'opencode'

export type OpencodeModelInfo = {
  id: string
  name: string
  ctx: number
  maxOutputTokens: number
  vision: boolean
  tools: boolean
  variants: string[]
}

const DEFAULT_DENY_ACTIONS = [
  'bash', 'edit', 'write', 'patch', 'apply_patch', 'shell', 'terminal', 'subagent', 'task',
  'browser', 'webfetch', 'read', 'glob', 'grep', 'list', 'skill', 'question',
]

export function resolveOpencodeVariant(variants: string[] | undefined, effort: string): string | undefined {
  const list = Array.isArray(variants) ? variants.filter(Boolean) : []
  if (!list.length) return undefined
  const e = String(effort || '').trim().toLowerCase()
  const pick = (cands: string[]) => cands.find((c) => list.includes(c))
  if (!e || e === 'auto' || e === 'default') return undefined
  if (e === 'none' || e === 'off') return pick(['none', 'minimal', 'low'])
  if (e === 'minimal' || e === 'low') return pick(['low', 'minimal', 'none'])
  if (e === 'medium') return pick(['medium', 'low', 'high'])
  if (e === 'high') return pick(['high', 'medium', 'low', 'max'])
  if (e === 'xhigh' || e === 'max') return pick(['xhigh', 'high', 'max', 'medium'])
  return undefined
}
const DENY_PERMISSIONS = DEFAULT_DENY_ACTIONS.map((action) => ({ action, resource: '*', effect: 'deny' }))

let relayPort = 8080
let serverCache: { baseUrl: string; password: string; at: number } | null = null
let modelsCache: { models: OpencodeModelInfo[]; at: number } | null = null

export function isOpencodeProvider(prov: Record<string, any> | null | undefined): boolean {
  if (!prov || typeof prov !== 'object') return false
  if (prov.opencode === 'ai' || prov.opencode === true) return true
  const b = String(prov.base_url || '').trim().toLowerCase()
  return b.startsWith(OPENCODE_BASE_URL_MARKER) || b.includes(OPENCODE_RELAY_BASE_PATH)
}

export function setOpencodeRelayPort(port: number): void {
  if (Number.isInteger(port) && port > 0 && port < 65536) relayPort = port
}

export function getOpencodeRelayPort(): number {
  return relayPort
}

export function opencodeRelayBaseUrl(): string {
  return `http://127.0.0.1:${relayPort}${OPENCODE_RELAY_BASE_PATH}`
}

export function resetOpencodeServerCache(): void {
  serverCache = null
  modelsCache = null
}

function opencodeConfigDir(): string {
  return (process.env.OPENCODE_CONFIG_DIR || '').trim() || join(homedir(), '.config', 'opencode')
}

export function readOpencodeServerPassword(): string {
  const env = (process.env.OPENCODE_SERVER_PASSWORD || '').trim()
  if (env) return env
  try {
    const p = join(opencodeConfigDir(), 'service.json')
    if (existsSync(p)) {
      const j = JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>
      return typeof j.password === 'string' ? j.password.trim() : ''
    }
  } catch {
    /* 读不到密码时尝试无密码本地服务 */
  }
  return ''
}

function authHeaders(password: string): Record<string, string> {
  if (!password) return {}
  return { Authorization: 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64') }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function findOpencodeListenPorts(): Promise<number[]> {
  if (process.platform !== 'win32') return Promise.resolve([])
  const script = [
    "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'opencode' -and $_.CommandLine -like '*serve*' }",
    "$pids = @($procs | ForEach-Object { $_.ProcessId })",
    'if ($pids.Count -eq 0) { Write-Output "[]"; exit 0 }',
    '$ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $pids -contains $_.OwningProcess } | ForEach-Object { [int]$_.LocalPort })',
    'Write-Output ($ports | Sort-Object -Unique | ConvertTo-Json -Compress)',
  ].join('; ')
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-Command', script], { timeout: 10_000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve([])
      try {
        const parsed = JSON.parse(String(stdout).trim() || '[]')
        const arr = Array.isArray(parsed) ? parsed : [parsed]
        resolve(arr.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536))
      } catch {
        resolve([])
      }
    })
  })
}

async function probeServer(baseUrl: string, password: string, timeoutMs = 1500): Promise<boolean> {
  const base = baseUrl.replace(/\/+$/, '')
  const combos: Record<string, string>[] = []
  if (password) combos.push(authHeaders(password))
  combos.push({})
  for (const h of combos) {
    try {
      const r = await fetch(`${base}/api/provider`, { headers: h, signal: AbortSignal.timeout(timeoutMs) })
      const ct = String(r.headers.get('content-type') || '').toLowerCase()
      if (r.status === 200 && ct.includes('json')) {
        const body = (await r.text()) || '{}'
        if (body.includes('"data"') || body.includes('"id"')) return true
      }
    } catch {
      /* 尝试下一组合 */
    }
  }
  return false
}

export async function discoverOpencodeServer(force = false): Promise<{ baseUrl: string; password: string }> {
  if (!force && serverCache && Date.now() - serverCache.at < 30_000) {
    return { baseUrl: serverCache.baseUrl, password: serverCache.password }
  }
  const password = readOpencodeServerPassword()
  const candidates: string[] = []
  const pushCand = (u: string) => {
    const v = String(u || '').trim().replace(/\/+$/, '')
    if (v && !candidates.includes(v)) candidates.push(v)
  }
  const envUrl = (process.env.OPENCODE_SERVER_URL || '').trim()
  if (envUrl) pushCand(envUrl)
  if (serverCache?.baseUrl) pushCand(serverCache.baseUrl)
  if (envUrl && (await probeServer(envUrl, password))) {
    serverCache = { baseUrl: envUrl.replace(/\/+$/, ''), password, at: Date.now() }
    return { baseUrl: serverCache.baseUrl, password }
  }

  const ports = await findOpencodeListenPorts()
  for (const p of ports) pushCand(`http://127.0.0.1:${p}`)
  pushCand('http://127.0.0.1:4096')

  for (const c of candidates) {
    if (c === envUrl && c !== serverCache?.baseUrl) continue
    if (await probeServer(c, password)) {
      serverCache = { baseUrl: c.replace(/\/+$/, ''), password, at: Date.now() }
      return { baseUrl: serverCache.baseUrl, password }
    }
  }
  throw new Error('未检测到正在运行的 OpenCode 本地服务，请先打开 OpenCode Desktop（或运行 opencode serve）后重试')
}

function isZeroCost(cost: any): boolean {
  if (Array.isArray(cost)) return cost.length > 0 && cost.every((c) => !Number(c?.input) && !Number(c?.output))
  if (cost && typeof cost === 'object') return !Number(cost.input) && !Number(cost.output)
  return false
}

export async function fetchOpencodeFreeModels(force = false): Promise<OpencodeModelInfo[]> {
  if (!force && modelsCache && Date.now() - modelsCache.at < 60_000) return modelsCache.models
  const { baseUrl, password } = await discoverOpencodeServer(force)
  const r = await fetch(`${baseUrl}/api/model`, { headers: authHeaders(password), signal: AbortSignal.timeout(10_000) })
  if (!r.ok) throw new Error(`OpenCode 模型列表获取失败（HTTP ${r.status}）`)
  const j = (await r.json()) as Record<string, any>
  const rawList: any[] = Array.isArray(j?.data) ? j.data : Array.isArray(j) ? j : []
  const out: OpencodeModelInfo[] = []
  for (const m of rawList) {
    if (String(m?.providerID || '') !== OPENCODE_PROVIDER_TYPE) continue
    const id = String(m?.modelID || m?.id || '').trim()
    if (!id) continue
    if (!isZeroCost(m.cost) && !/-free$|:free$/i.test(id)) continue
    const input: string[] = Array.isArray(m?.capabilities?.input) ? m.capabilities.input : []
    const limit = m?.limit || {}
    out.push({
      id,
      name: String(m?.name || id),
      ctx: Number(limit.context || m?.ctx || 262_144) || 262_144,
      maxOutputTokens: Number(limit.output || 8192) || 8192,
      vision: input.includes('image'),
      tools: m?.capabilities?.tools !== false,
      variants: Array.isArray(m?.variants) ? m.variants.map((v: any) => String(v?.id || v || '')).filter(Boolean) : [],
    })
  }
  if (!out.length) throw new Error('OpenCode 服务在线，但当前未找到 OpenCode 免费模型（provider=opencode）')
  modelsCache = { models: out, at: Date.now() }
  return out
}

export async function buildOpencodeOpenAIModels(): Promise<{ object: string; data: Array<Record<string, any>> }> {
  const models = await fetchOpencodeFreeModels(false)
  return {
    object: 'list',
    data: models.map((m) => {
      const modalities = m.vision ? ['text', 'image'] : ['text']
      return {
        id: m.id,
        object: 'model',
        created: 0,
        owned_by: 'opencode',
        context_length: m.ctx,
        max_input_tokens: m.ctx,
        max_output_tokens: m.maxOutputTokens,
        modalities,
        architecture: { input_modalities: modalities },
        supported_parameters: ['tools', 'reasoning'],
        credits: 'free',
      }
    }),
  }
}

export async function getOpencodeStatus(dataDir?: string): Promise<{
  installed: boolean
  running: boolean
  ready: boolean
  loggedIn: boolean
  freeModels: string[]
  modelCount: number
  error: string
}> {
  const homeDir = process.env.OPENCODE_DATA_HOME || join(homedir(), '.local', 'share', 'opencode')
  const installed = existsSync(homeDir) || existsSync(opencodeConfigDir()) || !!(process.env.OPENCODE_SERVER_URL || '').trim()
  void dataDir
  try {
    const models = await fetchOpencodeFreeModels(true)
    return {
      installed: true,
      running: true,
      ready: true,
      loggedIn: true,
      freeModels: models.map((m) => m.id),
      modelCount: models.length,
      error: '',
    }
  } catch (e: any) {
    return {
      installed,
      running: false,
      ready: false,
      loggedIn: false,
      freeModels: modelsCache ? modelsCache.models.map((m) => m.id) : [],
      modelCount: modelsCache?.models.length || 0,
      error: e?.message || String(e),
    }
  }
}

export function textOfContent(content: any): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : String(content)
  return content
    .map((p) => {
      if (typeof p === 'string') return p
      if (p && typeof p === 'object') {
        if (typeof p.text === 'string') return p.text
        if (typeof p.content === 'string') return p.content
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function collectImagesFromMessages(messages: any[], dataDir: string): Array<{ uri: string; name: string }> {
  const files: Array<{ uri: string; name: string }> = []
  const imgDir = join(dataDir || homedir(), 'opencode-work')
  let seq = 0
  for (const m of messages || []) {
    if (!Array.isArray(m?.content)) continue
    for (const part of m.content) {
      if (!part || typeof part !== 'object') continue
      const url = part.type === 'image_url'
        ? String(part.image_url?.url || part.image_url || '')
        : part.type === 'image'
          ? String(part.image_url?.url || part.url || part.data || '')
          : ''
      if (!url) continue
      if (/^data:image\/([a-z0-9.+-]+);base64,/i.test(url)) {
        const mm = /^data:image\/([a-z0-9.+-]+);base64,(.*)$/is.exec(url)
        if (!mm) continue
        const mimeExt = mm[1] === 'jpeg' ? 'jpg' : mm[1]!.replace(/[^a-z0-9]/gi, '') || 'png'
        try {
          mkdirSync(imgDir, { recursive: true })
          const fname = `img_${Date.now()}_${seq++}.${mimeExt}`
          const fpath = join(imgDir, fname)
          writeFileSync(fpath, Buffer.from(mm[2]!, 'base64'))
          files.push({ uri: 'file:///' + fpath.replace(/\\/g, '/'), name: fname })
        } catch {
          /* 单张图片落盘失败不影响文字请求 */
        }
      } else if (/^(file|https?):\/\//i.test(url)) {
        files.push({ uri: url, name: `img_${seq++}` })
      }
    }
  }
  return files
}

export function buildBridgePrompt(messages: any[], tools?: any[]): string {
  const sysParts: string[] = []
  const turns: string[] = []
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue
    const role = String(m.role || '')
    if (role === 'system' || role === 'developer') {
      const t = textOfContent(m.content).trim()
      if (t) sysParts.push(t)
      continue
    }
    const text = textOfContent(m.content).trim()
    if (role === 'user') {
      turns.push(`用户：${text || '（用户发送了图片）'}`)
    } else if (role === 'assistant') {
      if (text) turns.push(`助手：${text}`)
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        for (const tc of m.tool_calls) {
          const name = String(tc?.function?.name || tc?.name || '')
          let args = tc?.function?.arguments ?? tc?.arguments ?? {}
          if (typeof args === 'string') { try { args = JSON.parse(args) } catch { /* 保留字符串 */ } }
          turns.push(`助手调用工具：${name} ${typeof args === 'string' ? args : JSON.stringify(args)}`)
        }
      }
    } else if (role === 'tool') {
      const tid = String(m.tool_call_id || '').trim()
      turns.push(`工具结果${tid ? `（${tid}）` : ''}：${text.slice(0, 24_000)}`)
    }
  }

  const sections: string[] = []
  if (sysParts.length) {
    sections.push(`<system_instructions>\n${sysParts.join('\n\n')}\n</system_instructions>`)
  }
  sections.push(
    `<conversation_history>\n${turns.length ? turns.join('\n\n') : '（空对话）'}\n</conversation_history>\n请结合上述完整对话历史，直接回答最后一轮用户请求（若最后是工具结果，则根据工具结果继续作答或给出下一步工具调用）。`,
  )

  if (Array.isArray(tools) && tools.length) {
    const compactTools = tools
      .map((t: any) => {
        const fn = t?.type === 'function' ? t.function || t : t
        if (!fn || typeof fn.name !== 'string' || !fn.name) return null
        return {
          name: fn.name,
          description: String(fn.description || '').slice(0, 500),
          parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
        }
      })
      .filter(Boolean)
    if (compactTools.length) {
      const spec = JSON.stringify(compactTools)
      sections.push(
        `【工具调用规则】\n你可以按需调用以下工具（参数须符合其 JSON Schema）：\n${spec}\n\n` +
          '需要调用工具时：严禁使用 OpenCode 自带的 bash/edit/read 等内部工具，只输出一个 JSON 对象（不要用代码围栏，不要夹杂解释文字）：\n' +
          '{"tool_calls":[{"name":"工具名","arguments":{参数对象}}]}\n' +
          '一次需要多个工具调用可放进同一个数组。若无需调用工具，请直接用自然语言回答用户，绝对不要输出 tool_calls JSON。',
      )
    }
  }
  return sections.join('\n\n')
}

type ParsedCall = { name: string; arguments: Record<string, any> }

function normalizeCallItem(item: any, allowed: Set<string>): ParsedCall | null {
  if (!item || typeof item !== 'object') return null
  const fn = item.function && typeof item.function === 'object' ? item.function : item
  const name = typeof fn.name === 'string' ? fn.name.trim() : ''
  if (!name || (allowed.size > 0 && !allowed.has(name))) return null
  let args: any = fn.arguments ?? fn.parameters ?? fn.args ?? {}
  if (typeof args === 'string') {
    try { args = JSON.parse(args || '{}') } catch { return null }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {}
  return { name, arguments: args }
}

function tryParseToolJson(obj: any, allowed: Set<string>): ParsedCall[] | null {
  if (Array.isArray(obj) && obj.length) {
    const calls = obj.map((x) => normalizeCallItem(x, allowed)).filter(Boolean) as ParsedCall[]
    return calls.length === obj.length ? calls : null
  }
  if (!obj || typeof obj !== 'object') return null
  if (Array.isArray(obj.tool_calls) && obj.tool_calls.length) {
    const calls = obj.tool_calls.map((x: any) => normalizeCallItem(x, allowed)).filter(Boolean) as ParsedCall[]
    return calls.length ? calls : null
  }
  if (typeof obj.name === 'string' && (obj.arguments !== undefined || obj.parameters !== undefined || obj.args !== undefined || allowed.has(obj.name))) {
    const single = normalizeCallItem(obj, allowed)
    return single ? [single] : null
  }
  return null
}

function extractSingleObjectAt(text: string, start: number): { end: number; raw: string } | null {
  let depth = 0
  let inStr = false
  let esc = false
  for (let j = start; j < text.length; j++) {
    const ch = text[j]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return { end: j + 1, raw: text.slice(start, j + 1) }
    }
  }
  return null
}

export function parseBridgeToolCalls(text: string, allowedNames: string[]): { cleanText: string; calls: ParsedCall[] } {
  const allowed = new Set(allowedNames)
  if (!text.trim() || !allowed.size) return { cleanText: text, calls: [] }
  const spans: Array<{ start: number; end: number }> = []
  let calls: ParsedCall[] = []

  // 线性解析：只检查 ```json 围栏块与文本里 "tool_calls" 关键字附近的 JSON 对象，绝不遍历全文的每个 { 防 O(N²)
  const fenceRe = /```(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/g
  let fm: RegExpExecArray | null
  while ((fm = fenceRe.exec(text))) {
    const inner = String(fm[1] || '').trim()
    if (!inner.startsWith('{') && !inner.startsWith('[')) continue
    try {
      const parsed = tryParseToolJson(JSON.parse(inner), allowed)
      if (parsed) {
        spans.push({ start: fm.index, end: fenceRe.lastIndex })
        calls = [...calls, ...parsed]
      }
    } catch {
      /* 非工具 JSON 代码块原样保留 */
    }
  }

  if (!calls.length) {
    let keyIdx = text.indexOf('"tool_calls"')
    let attempts = 0
    while (keyIdx >= 0 && attempts < 8) {
      let start = keyIdx
      while (start > 0 && keyIdx - start < 40 && text[start] !== '{') start--
      if (text[start] === '{' && !spans.some((s) => start >= s.start && start < s.end)) {
        const obj = extractSingleObjectAt(text, start)
        if (obj) {
          try {
            const parsed = tryParseToolJson(JSON.parse(obj.raw), allowed)
            if (parsed) {
              spans.push({ start, end: obj.end })
              calls = parsed
              break
            }
          } catch { /* 继续找下一个 */ }
        }
      }
      keyIdx = text.indexOf('"tool_calls"', keyIdx + 12)
      attempts++
    }
  }

  // 整段纯 JSON 时（模型直接输出 {name, arguments} 单调用对象），仅原生 JSON.parse 一次判断
  const trimmed = text.trim()
  if (!calls.length && trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = tryParseToolJson(JSON.parse(trimmed), allowed)
      if (parsed) {
        const s = text.indexOf(trimmed)
        spans.push({ start: s, end: s + trimmed.length })
        calls = parsed
      }
    } catch { /* ignore */ }
  }

  if (!calls.length) return { cleanText: text, calls: [] }
  spans.sort((a, b) => a.start - b.start)
  const merged: Array<{ start: number; end: number }> = []
  for (const s of spans) {
    const last = merged[merged.length - 1]
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end)
    else merged.push({ ...s })
  }
  let clean = ''
  let pos = 0
  for (const s of merged) {
    clean += text.slice(pos, s.start)
    pos = s.end
  }
  clean += text.slice(pos)
  clean = clean.replace(/\n{3,}/g, '\n\n').trim()
  return { cleanText: clean, calls }
}

/** 流式输出时暂扣潜在的 tool_calls JSON 段，避免未解析前把原始 JSON 漏给用户正文；纯文本部分照常实时流出 */
export function extractSafeStreamPrefix(buf: string, allowTools: boolean): { emit: string; rest: string } {
  if (!allowTools || !buf) return { emit: buf, rest: '' }
  let cut = buf.length
  // 只暂扣确认为 tool_calls 的 JSON（原始 {"tool_calls"... 或围栏 ```json {"tool_calls"...），绝不暂扣普通代码围栏（```html/svg 等）
  const rawMatch = /\{\s*"tool_calls"/.exec(buf)
  if (rawMatch && rawMatch.index < cut) cut = rawMatch.index
  const fenceToolMatch = /```(?:json|JSON)?[ \t]*\r?\n?[ \t]*\{\s*"tool_calls"/.exec(buf)
  if (fenceToolMatch && fenceToolMatch.index < cut) cut = fenceToolMatch.index

  // 尾部极短未完成前缀（最多十几个字符），一旦确认是 html/svg/js 等围栏会立即在下个分片放行
  const partialSeeds = [
    '```json{', '```json', '```', '``', '`',
    '{"tool_calls"', '{"tool_calls', '{"tool_cal', '{"tool_ca', '{"tool_c', '{"tool_', '{"tool', '{"to', '{"t', '{"',
  ]
  for (const seed of partialSeeds) {
    if (buf.length >= seed.length && buf.endsWith(seed)) {
      const pos = buf.length - seed.length
      if (pos < cut) cut = pos
    }
  }
  if (buf.length - cut > 65_536) return { emit: buf, rest: '' }
  return { emit: buf.slice(0, cut), rest: buf.slice(cut) }
}

type TurnEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'text'; delta: string }
  | { type: 'done'; fullText: string; finish: string; usage: Record<string, any> }

type SseEvent = Record<string, any>

class SseQueue {
  private items: SseEvent[] = []
  private waiter: ((v: SseEvent | null) => void) | null = null
  private closedErr: Error | null = null

  push(ev: SseEvent): void {
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w(ev)
    } else this.items.push(ev)
  }

  close(err?: Error): void {
    this.closedErr = err || new Error('event stream closed')
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w(null)
    }
  }

  next(timeoutMs: number): Promise<SseEvent> {
    if (this.items.length) return Promise.resolve(this.items.shift()!)
    if (this.closedErr) return Promise.reject(this.closedErr)
    return new Promise<SseEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null
        reject(new Error('OpenCode 响应超时（长时间未收到事件）'))
      }, timeoutMs)
      this.waiter = (ev) => {
        clearTimeout(timer)
        if (!ev) reject(this.closedErr || new Error('OpenCode 事件流已断开'))
        else resolve(ev)
      }
    })
  }
}

async function consumeEventStream(body: ReadableStream<Uint8Array>, queue: SseQueue): Promise<void> {
  const reader = body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      const parts = buf.split('\n\n')
      buf = parts.pop() || ''
      for (const block of parts) {
        const lines = block.split('\n').filter((l) => l.startsWith('data:'))
        if (!lines.length) continue
        const raw = lines.map((l) => l.slice(5).trimStart()).join('\n')
        try { queue.push(JSON.parse(raw)) } catch { /* 非 JSON 行忽略 */ }
      }
    }
    queue.close()
  } catch (e: any) {
    queue.close(e instanceof Error ? e : new Error(String(e)))
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}

function mapUsage(tokens: any): Record<string, any> {
  const input = Number(tokens?.input) || 0
  const output = Number(tokens?.output) || 0
  const reasoning = Number(tokens?.reasoning) || 0
  const cached = Number(tokens?.cache?.read) || 0
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoning ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  }
}

function errorMessageOf(errObj: any): { message: string; status?: number } {
  if (!errObj) return { message: 'OpenCode 会话执行失败' }
  if (typeof errObj === 'string') return { message: errObj }
  const msg = String(errObj.message || errObj.error?.message || JSON.stringify(errObj).slice(0, 500))
  return { message: msg, status: Number(errObj.status) || undefined }
}

type PoolEntry = {
  key: string
  sessionId: string
  baseUrl: string
  password: string
  modelId: string
  variant: string
  lastMsgCount: number
  lastMsgHash: string
  sysHash: string
  toolsHash: string
  busy: boolean
  lastUsedAt: number
}

const sessionPool = new Map<string, PoolEntry>()
const POOL_TTL_MS = 30 * 60 * 1000
const POOL_MAX = 25
const AGENT_BASE_SYSTEM_PROMPT = '你是 SCODE 智能助手，直接与用户对话。代码、SVG、HTML 动画或矢量图必须直接写在回复的代码块里输出，不要使用 OpenCode 自带的文件、编辑、命令或终端工具。少写开场白和重复说明，直接给完整可运行的交付代码。'
let poolSweeper: ReturnType<typeof setInterval> | null = null

function sha1Of(v: any): string {
  return createHash('sha1').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex')
}

function toolSpecOf(tools: any[]): string {
  if (!Array.isArray(tools) || !tools.length) return ''
  const compactTools = tools
    .map((t: any) => {
      const fn = t?.type === 'function' ? t.function || t : t
      if (!fn || typeof fn.name !== 'string' || !fn.name) return null
      return {
        name: fn.name,
        description: String(fn.description || '').slice(0, 500),
        parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
      }
    })
    .filter(Boolean)
  return compactTools.length ? JSON.stringify(compactTools) : ''
}

function toolRuleText(toolsSpec: string, full: boolean): string {
  if (!toolsSpec) return ''
  if (!full) return '如需调用之前提供的业务工具，仅输出 tool_calls JSON（严禁调用环境自带工具）。'
  return (
    `【工具调用规则】\n你可以按需调用以下业务工具（参数须符合其 JSON Schema）：\n${toolsSpec}\n\n` +
    '需要调用工具时：严禁使用 OpenCode 自带的 bash/edit/read 等内部工具，只输出一个 JSON 对象（不要用代码围栏，不要夹杂解释文字）：\n' +
    '{"tool_calls":[{"name":"工具名","arguments":{参数对象}}]}\n' +
    '一次需要多个工具调用可放进同一个数组。若无需调用工具，请直接用自然语言回答用户，绝对不要输出 tool_calls JSON。'
  )
}

function formatTurnsOnly(messages: any[]): string {
  const turns: string[] = []
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue
    const role = String(m.role || '')
    const text = textOfContent(m.content).trim()
    if (role === 'user') {
      turns.push(`用户：${text || '（用户发送了图片）'}`)
    } else if (role === 'assistant') {
      if (text) turns.push(`助手：${text}`)
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        for (const tc of m.tool_calls) {
          const name = String(tc?.function?.name || tc?.name || '')
          let args = tc?.function?.arguments ?? tc?.arguments ?? {}
          if (typeof args === 'string') { try { args = JSON.parse(args) } catch { /* keep */ } }
          turns.push(`助手调用工具：${name} ${typeof args === 'string' ? args : JSON.stringify(args)}`)
        }
      }
    } else if (role === 'tool') {
      const tid = String(m.tool_call_id || '').trim()
      turns.push(`工具结果${tid ? `（${tid}）` : ''}：${text.slice(0, 24_000)}`)
    }
  }
  return turns.join('\n\n')
}

function ensureAgentConfig(dataDir: string): string {
  const workDir = join(dataDir || process.cwd(), 'opencode-work')
  mkdirSync(workDir, { recursive: true })
  const cfgPath = join(workDir, 'opencode.json')
  const content = JSON.stringify({
    default_agent: 'aivoice-chat',
    agents: {
      'aivoice-chat': {
        description: 'SCODE chat relay',
        mode: 'primary',
        system: AGENT_BASE_SYSTEM_PROMPT,
        permissions: DENY_PERMISSIONS,
      },
    },
  }, null, 2)
  try {
    if (!existsSync(cfgPath) || readFileSync(cfgPath, 'utf8') !== content) writeFileSync(cfgPath, content, 'utf8')
  } catch {
    /* 写配置失败时退回会话 permissions 兜底 */
  }
  // 清理 30 分钟前的临时图片文件，防长期使用堆积
  try {
    const cutoff = Date.now() - 30 * 60 * 1000
    for (const f of readdirSync(workDir)) {
      if (!f.startsWith('img_')) continue
      const fp = join(workDir, f)
      if (statSync(fp).mtimeMs < cutoff) unlinkSync(fp)
    }
  } catch { /* ignore */ }
  return workDir
}

async function cleanupRemoteSession(baseUrl: string, password: string, sessionId: string, alsoInterrupt: boolean): Promise<void> {
  const h = authHeaders(password)
  if (alsoInterrupt) {
    try { await fetch(`${baseUrl}/api/session/${encodeURIComponent(sessionId)}/interrupt?resume=false`, { method: 'POST', headers: h, signal: AbortSignal.timeout(3000) }).catch(() => null) } catch { /* ignore */ }
  }
  try { await fetch(`${baseUrl}/api/session/${encodeURIComponent(sessionId)}`, { method: 'DELETE', headers: h, signal: AbortSignal.timeout(3000) }).catch(() => null) } catch { /* ignore */ }
}

function ensurePoolSweeper(): void {
  if (poolSweeper) return
  poolSweeper = setInterval(() => {
    const now = Date.now()
    for (const [k, e] of sessionPool) {
      if (!e.busy && now - e.lastUsedAt > POOL_TTL_MS) {
        sessionPool.delete(k)
        void cleanupRemoteSession(e.baseUrl, e.password, e.sessionId, false)
      }
    }
  }, 60_000)
  poolSweeper.unref?.()
}

export async function clearOpencodeSessionPool(): Promise<void> {
  const entries = [...sessionPool.values()]
  sessionPool.clear()
  await Promise.all(entries.map((e) => cleanupRemoteSession(e.baseUrl, e.password, e.sessionId, false)))
}

async function createRemoteSession(baseUrl: string, password: string, modelId: string, workDir: string, signal?: AbortSignal, variant?: string): Promise<string> {
  const r = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(password) },
    signal,
    body: JSON.stringify({
      title: `aivoice-${Date.now()}`,
      agent: 'aivoice-chat',
      model: { id: modelId, providerID: OPENCODE_PROVIDER_TYPE, ...(variant ? { variant } : {}) },
      permissions: DENY_PERMISSIONS,
      location: { directory: workDir },
    }),
  })
  if (!r.ok) throw new Error(`创建 OpenCode 会话失败（HTTP ${r.status}）：${(await r.text()).slice(0, 200)}`)
  const j = (await r.json()) as Record<string, any>
  const sid = String(j?.data?.id || j?.id || '')
  if (!sid) throw new Error('OpenCode 创建会话响应缺少 session id')
  return sid
}

export async function* iterateOpencodeTurn(opts: {
  dataDir: string
  payload: Record<string, any>
  signal?: AbortSignal
}): AsyncGenerator<TurnEvent> {
  const { baseUrl, password } = await discoverOpencodeServer(false)
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...authHeaders(password) }
  const rawModel = String(opts.payload.model || '').trim()
  const modelId = rawModel.startsWith('opencode/') ? rawModel.slice('opencode/'.length) : rawModel
  if (!modelId) throw new Error('缺少 model 参数')

  const dataDir = opts.dataDir || process.cwd()
  const workDir = ensureAgentConfig(dataDir)
  const allMessages: any[] = Array.isArray(opts.payload.messages) ? opts.payload.messages : []
  const nonSysMsgs = allMessages.filter((m) => m && m.role !== 'system' && m.role !== 'developer')
  const sysText = allMessages.filter((m) => m && (m.role === 'system' || m.role === 'developer')).map((m) => textOfContent(m.content).trim()).filter(Boolean).join('\n\n')
  const sysHash = sha1Of(sysText)
  const curHash = sha1Of(formatTurnsOnly(nonSysMsgs))
  const toolsSpec = toolSpecOf(opts.payload.tools || [])
  const tHash = sha1Of(toolsSpec)

  const convId = String(opts.payload.conv_id || opts.payload.conversation_id || opts.payload.prompt_cache_key || '').trim()
  const firstUser = nonSysMsgs.find((m) => m.role === 'user')
  const basePoolKey = convId || ('h:' + sha1Of(textOfContent(firstUser?.content).slice(0, 500)))
  const poolKey = `${basePoolKey}|model:${modelId}`

  let variants: string[] = modelsCache?.models.find((m) => m.id === modelId)?.variants || []
  if (!modelsCache || Date.now() - modelsCache.at >= 60_000) {
    try { variants = (await fetchOpencodeFreeModels(false)).find((m) => m.id === modelId)?.variants || variants } catch { /* 用缓存值 */ }
  }
  const effortRaw = String(opts.payload.reasoning_effort || opts.payload.reasoning?.effort || (opts.payload.enable_thinking === false ? 'none' : '')).trim().toLowerCase()
  const variant = resolveOpencodeVariant(variants, effortRaw) || ''

  const inner = new AbortController()
  const onOuterAbort = () => inner.abort()
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true })

  let sessionId = ''
  let poolEntry: PoolEntry | null = null
  let pooledMode = false
  let turnOk = false
  let promptText = ''
  let nextTurnHashes = { count: nonSysMsgs.length, hash: curHash, sysHash, tHash }

  try {
    const existing = sessionPool.get(poolKey) || null
    let reuseEntry: PoolEntry | null = null
    if (existing && !existing.busy && existing.baseUrl === baseUrl) {
      const prefixMsgs = nonSysMsgs.slice(0, existing.lastMsgCount)
      const prefixOk = nonSysMsgs.length > existing.lastMsgCount
        && computeMsgHash(prefixMsgs) === existing.lastMsgHash
        && existing.sysHash === sysHash
        && existing.variant === variant
        && existing.modelId === modelId
      if (prefixOk) {
        reuseEntry = existing
        const deltaMsgs = nonSysMsgs.slice(existing.lastMsgCount)
        promptText = formatTurnsOnly(deltaMsgs) || '请继续回答。'
        if (existing.toolsHash !== tHash && toolsSpec) promptText += '\n\n' + toolRuleText(toolsSpec, true)
      } else {
        // rewind/分支/历史改写/系统提示变化：旧会话作废清理，下一轮走全新完整上下文
        sessionPool.delete(poolKey)
        void cleanupRemoteSession(existing.baseUrl, existing.password, existing.sessionId, false)
      }
    } else if (existing && existing.busy) {
      // 同对话并发请求不干扰正在跑的会话，临时独立会话跑完后清理
    }

    let filesMsgs = reuseEntry ? nonSysMsgs.slice(reuseEntry.lastMsgCount) : allMessages
    let files = collectImagesFromMessages(filesMsgs, dataDir)

    if (reuseEntry) {
      sessionId = reuseEntry.sessionId
      poolEntry = reuseEntry
      poolEntry.busy = true
      pooledMode = true
      // 多轮增量：直接追加本轮新消息到同一 OpenCode 会话，模型拿到原生多轮上下文与前缀缓存
    } else {
      sessionId = await createRemoteSession(baseUrl, password, modelId, workDir, inner.signal, variant || undefined)
      if (!existing || !existing.busy) {
        const entry: PoolEntry = {
          key: poolKey, sessionId, baseUrl, password,
          modelId, variant,
          lastMsgCount: nonSysMsgs.length, lastMsgHash: sha1Of(formatTurnsOnly(nonSysMsgs)),
          sysHash, toolsHash: tHash, busy: true, lastUsedAt: Date.now(),
        }
        sessionPool.set(poolKey, entry)
        poolEntry = entry
        pooledMode = true
        ensurePoolSweeper()
        while (sessionPool.size > POOL_MAX) {
          const oldestKey = sessionPool.keys().next().value as string | undefined
          if (!oldestKey) break
          const oldest = sessionPool.get(oldestKey)
          sessionPool.delete(oldestKey)
          if (oldest && !oldest.busy && oldest.sessionId !== sessionId) void cleanupRemoteSession(oldest.baseUrl, oldest.password, oldest.sessionId, false)
        }
      } else {
        pooledMode = false
      }
      // 首轮：系统设定 + 完整历史上下文 + 工具规则 一次注入（之后每轮只发增量）
      promptText = buildBridgePrompt(allMessages, opts.payload.tools)
    }
    nextTurnHashes = { count: nonSysMsgs.length, hash: sha1Of(formatTurnsOnly(nonSysMsgs)), sysHash, tHash }

    const esRes = await fetch(`${baseUrl}/api/event`, { headers: authHeaders(password), signal: inner.signal })
    if (!esRes.ok || !esRes.body) throw new Error(`连接 OpenCode 事件流失败（HTTP ${esRes.status}）`)
    const queue = new SseQueue()
    void consumeEventStream(esRes.body, queue)

    const sendPrompt = async (body: Record<string, any>) => {
      const r = await fetch(`${baseUrl}/api/session/${encodeURIComponent(sessionId)}/prompt`, {
        method: 'POST', headers, signal: inner.signal, body: JSON.stringify(body),
      })
      if (!r.ok) {
        const err = new Error(`OpenCode 发送消息失败（HTTP ${r.status}）：${(await r.text()).slice(0, 300)}`) as Error & { status?: number }
        err.status = r.status
        throw err
      }
    }

    const promptBody: Record<string, any> = { text: promptText, delivery: 'steer' }
    if (files.length) promptBody.files = files
    try {
      await sendPrompt(promptBody)
    } catch (e: any) {
      if (e?.status === 404 && reuseEntry && poolEntry) {
        // 池里的 OpenCode 会话已被外部删除或服务重启：重建新会话并补发完整上下文
        poolEntry.sessionId = await createRemoteSession(baseUrl, password, modelId, workDir, inner.signal, variant || undefined)
        sessionId = poolEntry.sessionId
        promptText = buildBridgePrompt(allMessages, opts.payload.tools)
        files = collectImagesFromMessages(allMessages, dataDir)
        const retryBody: Record<string, any> = { text: promptText, delivery: 'steer' }
        if (files.length) retryBody.files = files
        await sendPrompt(retryBody)
      } else throw e
    }

    const idleTimeoutMs = Number(process.env.OPENCODE_TURN_TIMEOUT_MS) || 120_000
    let fullText = ''
    let finish = 'stop'
    let usage: Record<string, any> = {}
    let lastStepError: { message: string; status?: number } | null = null
    let steerCount = 0
    let awaitingSteerStep = false
    let activeStepMsgId = ''

    while (true) {
      const ev = await queue.next(idleTimeoutMs)
      const type = String(ev?.type || '')
      if (!type.startsWith('session.')) continue
      const data = ev?.data || {}
      const evSid = String(data?.sessionID || ev?.sessionID || '')
      if (!evSid || evSid !== sessionId) continue

      if (type === 'session.step.started') {
        activeStepMsgId = String(data.assistantMessageID || '')
        if (awaitingSteerStep) {
          awaitingSteerStep = false
          fullText = ''
        }
        continue
      }
      if (awaitingSteerStep) continue

      const finishStr = type === 'session.step.ended' ? String(data.finish || '') : ''
      const isInternalToolEvent = (type === 'session.step.ended' && /tool/i.test(finishStr)) || /tool.*(start|call|execut)/i.test(type)

      if (isInternalToolEvent) {
        if (steerCount >= 2) throw new Error('模型多次尝试调用 OpenCode 内部工具，请直接以文本形式提问或重试')
        steerCount++
        await fetch(`${baseUrl}/api/session/${encodeURIComponent(sessionId)}/interrupt?resume=false`, {
          method: 'POST', headers: authHeaders(password), signal: AbortSignal.timeout(4000),
        }).catch(() => null)
        const steerText = '（重要纠偏）严禁调用当前环境的任何文件、编辑、命令或终端工具。如果是画图/矢量图/动画需求，请直接把完整代码写在文本代码块里输出；'
          + (toolsSpec ? '如果要调用前面给你的业务工具，只输出 tool_calls JSON。' : '请直接给出完整文字回答。')
        await sendPrompt({ text: steerText, delivery: 'queue' })
        awaitingSteerStep = true
        continue
      }

      if (type === 'session.reasoning.delta') {
        if (data.assistantMessageID && activeStepMsgId && String(data.assistantMessageID) !== activeStepMsgId) continue
        const d = String(data.delta || '')
        if (d) yield { type: 'reasoning', delta: d }
      } else if (type === 'session.text.delta') {
        if (data.assistantMessageID && activeStepMsgId && String(data.assistantMessageID) !== activeStepMsgId) continue
        const d = String(data.delta || '')
        if (d) { fullText += d; yield { type: 'text', delta: d } }
      } else if (type === 'session.step.ended') {
        finish = String(data.finish || 'stop')
        if (data.tokens) usage = mapUsage(data.tokens)
      } else if (type === 'session.step.failed') {
        const info = errorMessageOf(data.error)
        lastStepError = info
        if (/FreeUsageLimit|Free usage limit|401|403|429|quota/i.test(info.message) || info.status === 401 || info.status === 403) {
          throw new Error(info.message)
        }
      } else if (type === 'session.execution.failed') {
        const info = errorMessageOf(data.error || lastStepError)
        throw new Error(info.message)
      } else if (type === 'session.execution.succeeded') {
        completedSetOk(true)
        break
      }
    }

    turnOk = true
    yield { type: 'done', fullText, finish, usage }
  } finally {
    opts.signal?.removeEventListener('abort', onOuterAbort)
    inner.abort()
    if (poolEntry) {
      poolEntry.busy = false
      poolEntry.lastUsedAt = Date.now()
      if (turnOk && pooledMode) {
        poolEntry.lastMsgCount = nextTurnHashes.count
        poolEntry.lastMsgHash = nextTurnHashes.hash
        poolEntry.sysHash = nextTurnHashes.sysHash
        poolEntry.toolsHash = nextTurnHashes.tHash
      } else {
        if (sessionPool.get(poolKey) === poolEntry) sessionPool.delete(poolKey)
        await cleanupRemoteSession(baseUrl, password, sessionId, !turnOk)
      }
    } else if (sessionId) {
      await cleanupRemoteSession(baseUrl, password, sessionId, !turnOk)
    }
  }

  function completedSetOk(v: boolean): void { turnOk = v }
  function computeMsgHash(msgs: any[]): string { return sha1Of(formatTurnsOnly(msgs)) }
}

function sseObj(obj: Record<string, any>): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`)
}

function makeChunk(model: string, chunkId: string, created: number, delta: Record<string, any>, finishReason: string | null, usage?: Record<string, any>): Record<string, any> {
  return {
    id: chunkId,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }
}

export function createOpencodeSseStream(opts: {
  dataDir: string
  payload: Record<string, any>
  signal?: AbortSignal
}): ReadableStream<Uint8Array> {
  const model = String(opts.payload.model || '').trim()
  const chunkId = 'chatcmpl-' + randomBytes(12).toString('hex')
  const created = Math.floor(Date.now() / 1000)
  const tools = Array.isArray(opts.payload.tools) ? opts.payload.tools : []
  const allowTools = tools.length > 0
  const allowedNames = tools
    .map((t: any) => String((t?.type === 'function' ? t.function || t : t)?.name || ''))
    .filter(Boolean)
  const abort = new AbortController()
  const onOuterAbort = () => abort.abort()
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true })
  const keepAliveMs = Math.max(20, Number(process.env.OPENCODE_RELAY_KEEPALIVE_MS) || 15_000)
  let streamClosed = false
  let kaTimer: ReturnType<typeof setInterval> | null = null
  const stopKa = () => { if (kaTimer) { clearInterval(kaTimer); kaTimer = null } }

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const kaBytes = new TextEncoder().encode(': keep-alive\n\n')
      kaTimer = setInterval(() => {
        if (streamClosed) return
        try { controller.enqueue(kaBytes) } catch { stopKa() }
      }, keepAliveMs)
      const runOpts = { ...opts, signal: abort.signal }
      let emittedCleanPrefix = ''
      let pending = ''
      let emittedAny = false
      const enqueueChunk = (delta: Record<string, any>, finish: string | null, usage?: Record<string, any>) => {
        controller.enqueue(sseObj(makeChunk(model, chunkId, created, delta, finish, usage)))
      }
      try {
        for await (const ev of iterateOpencodeTurn(runOpts)) {
          if (ev.type === 'reasoning') {
            enqueueChunk({ reasoning_content: ev.delta }, null)
            emittedAny = true
          } else if (ev.type === 'text') {
            if (!allowTools) {
              enqueueChunk({ content: ev.delta }, null)
              emittedCleanPrefix += ev.delta
              emittedAny = true
            } else {
              pending += ev.delta
              const { emit, rest } = extractSafeStreamPrefix(pending, true)
              pending = rest
              if (emit) {
                enqueueChunk({ content: emit }, null)
                emittedCleanPrefix += emit
                emittedAny = true
              }
            }
          } else if (ev.type === 'done') {
            const parsed = allowTools
              ? parseBridgeToolCalls(ev.fullText, allowedNames)
              : { cleanText: ev.fullText, calls: [] as ParsedCall[] }
            if (allowTools) {
              let tail = ''
              if (parsed.cleanText.startsWith(emittedCleanPrefix)) tail = parsed.cleanText.slice(emittedCleanPrefix.length)
              else if (pending && !parsed.calls.length) tail = pending
              if (tail) {
                enqueueChunk({ content: tail }, null)
                emittedAny = true
              }
            }
            if (parsed.calls.length) {
              for (let i = 0; i < parsed.calls.length; i++) {
                const c = parsed.calls[i]!
                enqueueChunk({
                  tool_calls: [{
                    index: i,
                    id: 'call_' + randomBytes(10).toString('hex'),
                    type: 'function',
                    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                  }],
                }, null)
              }
              enqueueChunk({}, 'tool_calls', ev.usage && Object.keys(ev.usage).length ? ev.usage : undefined)
            } else {
              if (!emittedAny && !parsed.cleanText.trim()) {
                streamClosed = true
                stopKa()
                controller.enqueue(sseObj({ error: { message: 'OpenCode 上游返回了空正文，请重试或换个免费模型', type: 'upstream_empty_stream' } }))
                controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
                controller.close()
                return
              }
              enqueueChunk({}, ev.finish === 'length' ? 'length' : 'stop', ev.usage && Object.keys(ev.usage).length ? ev.usage : undefined)
            }
          }
        }
        streamClosed = true
        stopKa()
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
        controller.close()
      } catch (e: any) {
        try {
          streamClosed = true
          stopKa()
          if (!abort.signal.aborted) {
            const msg = e?.message || String(e)
            controller.enqueue(sseObj({ error: { message: msg, type: 'opencode_relay_error' } }))
            controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
          }
          controller.close()
        } catch { /* 流已关闭 */ }
      } finally {
        opts.signal?.removeEventListener('abort', onOuterAbort)
      }
    },
    cancel() {
      streamClosed = true
      stopKa()
      opts.signal?.removeEventListener('abort', onOuterAbort)
      abort.abort()
    },
  })
}

export async function collectOpencodeCompletion(opts: {
  dataDir: string
  payload: Record<string, any>
  signal?: AbortSignal
}): Promise<Record<string, any>> {
  const model = String(opts.payload.model || '').trim()
  const tools = Array.isArray(opts.payload.tools) ? opts.payload.tools : []
  const allowedNames = tools
    .map((t: any) => String((t?.type === 'function' ? t.function || t : t)?.name || ''))
    .filter(Boolean)
  let fullText = ''
  let reasoning = ''
  let finish = 'stop'
  let usage: Record<string, any> = {}
  for await (const ev of iterateOpencodeTurn(opts)) {
    if (ev.type === 'text') fullText += ev.delta
    else if (ev.type === 'reasoning') reasoning += ev.delta
    else if (ev.type === 'done') {
      fullText = ev.fullText
      finish = ev.finish
      usage = ev.usage
    }
  }
  const parsed = tools.length ? parseBridgeToolCalls(fullText, allowedNames) : { cleanText: fullText, calls: [] as ParsedCall[] }
  const calls = parsed.calls.map((c) => ({
    id: 'call_' + randomBytes(10).toString('hex'),
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
  }))
  if (!parsed.cleanText.trim() && !calls.length) {
    const err = new Error('OpenCode 上游返回了空正文，请重试') as Error & { code?: string }
    err.code = 'upstream_empty_stream'
    throw err
  }
  const message: Record<string, any> = {
    role: 'assistant',
    content: parsed.cleanText || null,
    ...(reasoning.trim() ? { reasoning_content: reasoning } : {}),
    ...(calls.length ? { tool_calls: calls } : {}),
  }
  return {
    id: 'chatcmpl-' + randomBytes(12).toString('hex'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: calls.length ? 'tool_calls' : (finish === 'length' ? 'length' : 'stop') }],
    usage: Object.keys(usage).length ? usage : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}
