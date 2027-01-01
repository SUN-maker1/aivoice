// MCP 客户端连接池：复用 stdio 子进程 / StreamableHTTP 会话，避免每次调用重新握手。
import { createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { scrubEnv } from '../tools/cmdSandbox.js'

const CACHE_TTL_MS = 10 * 60_000
const CALL_TIMEOUT_MS = 15_000
const LIST_TIMEOUT_MS = 4_000
const EMPTY_RETRY_MS = 30_000

const pool = new Map<string, { client: Client; ts: number; fp: string }>()
const inflight = new Map<string, { fp: string; p: Promise<Client> }>()

/** 每个 MCP 服务可在配置里用 timeout_ms（连接/调用/列工具上限，默认 15s，最大 10 分钟）
 *  与 list_timeout_ms（对话首轮拉清单的等待，默认 4s，最大 15s）覆盖——
 *  供 Unity 这类冷启动慢、编译/跑测试超过 15 秒的服务使用。 */
function timeoutOf(server: Record<string, any>, key: string, def: number, max: number): number {
  const n = Number(server?.[key])
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(1000, Math.trunc(n))) : def
}

function fingerprint(server: Record<string, any>): string {
  return JSON.stringify([server.url || '', server.command || '', server.args || [], server.env || {}, server.headers || {}, server.access_token || server.oauth_access_token || server.token || ''])
}

function buildTransport(server: Record<string, any>): Transport {
  const url = String(server.url || '').trim()
  if (url) {
    const headers: Record<string, string> = server.headers && typeof server.headers === 'object' ? { ...server.headers } : {}
    // OAuth / Bearer 鉴权：支持用户填入已获取的 access token（对齐 Codex MCP OAuth 的 token 注入；交互式浏览器授权未内置）
    const tok = String(server.access_token || server.oauth_access_token || server.token || '').trim()
    if (tok && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
      headers.Authorization = /^bearer\s+/i.test(tok) ? tok : `Bearer ${tok}`
    }
    return new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers },
    })
  }
  const command = String(server.command || '').trim()
  if (!command) throw new Error('MCP 服务器缺少 command 或 url')
  return new StdioClientTransport({
    command,
    args: Array.isArray(server.args) ? server.args.map(String) : [],
    // Codex 沙箱对齐：stdio MCP 子进程不继承主进程 API Key/token；仅保留用户为该服务显式配置的 env
    env: { ...scrubEnv(process.env), ...(server.env && typeof server.env === 'object' ? server.env : {}) } as Record<string, string>,
    stderr: 'pipe',
  })
}

export async function getMcpClient(server: Record<string, any>): Promise<Client> {
  const name = String(server.name || '')
  if (!name) throw new Error('缺少 MCP 服务器名称')
  const fp = fingerprint(server)
  const hit = pool.get(name)
  if (hit && hit.fp === fp && Date.now() - hit.ts < CACHE_TTL_MS) return hit.client
  // 同一配置正在连接时复用同一个 Promise，防止设置页轮询/并发调用重复拉起 stdio 子进程
  const cur = inflight.get(name)
  if (cur && cur.fp === fp) return cur.p
  const p = (async () => {
    await closeMcp(name)
    const client = new Client({ name: 'aivoice-server', version: '1.0.0' }, { capabilities: {} })
    const transport = buildTransport(server)
    const connectTimeout = timeoutOf(server, 'timeout_ms', CALL_TIMEOUT_MS, 120_000)
    await Promise.race([
      client.connect(transport),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`连接 MCP 服务器超时（${Math.round(connectTimeout / 1000)}s）`)), connectTimeout)),
    ])
    pool.set(name, { client, ts: Date.now(), fp })
    return client
  })()
  inflight.set(name, { fp, p })
  p.finally(() => {
    const x = inflight.get(name)
    if (x && x.p === p) inflight.delete(name)
  }).catch(() => { /* 失败由调用方处理 */ })
  return p
}

export async function closeMcp(name?: string): Promise<void> {
  if (!name) {
    for (const k of [...new Set([...pool.keys(), ...inflight.keys()])]) await closeMcp(k)
    return
  }
  inflight.delete(name)
  const hit = pool.get(name)
  pool.delete(name)
  if (hit) {
    try { await hit.client.close() } catch { /* 已断开 */ }
  }
}

export interface McpProbe {
  status: 'running' | 'starting' | 'error' | 'stopped'
  tools: Array<{ name: string; description: string }>
  error: string
}

/** 探测一个 MCP 服务的运行状态与工具清单：最多等 waitMs，超时返回 starting（连接仍在后台继续，下次轮询可命中）。 */
export async function probeMcpServer(server: Record<string, any>, opts: { waitMs?: number } = {}): Promise<McpProbe> {
  if (!server || server.enabled === false) return { status: 'stopped', tools: [], error: '' }
  if (!server.command && !server.url) return { status: 'error', tools: [], error: '缺少 command 或 url' }
  const waitMs = Math.min(60_000, Math.max(200, Number(opts.waitMs) || 800))
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const r = await Promise.race([
      listMcpTools(server),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs) }),
    ])
    if (timer) clearTimeout(timer)
    if (!r) return { status: 'starting', tools: [], error: '' }
    return {
      status: 'running',
      tools: (r.tools || []).filter((t: any) => t?.name).map((t: any) => ({ name: String(t.name), description: String(t.description || '') })),
      error: '',
    }
  } catch (e: any) {
    if (timer) clearTimeout(timer)
    return { status: 'error', tools: [], error: String(e?.message || e).slice(0, 300) }
  }
}

export async function callMcpTool(server: Record<string, any>, tool: string, args: Record<string, any>) {
  const client = await getMcpClient(server)
  return await client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutOf(server, 'timeout_ms', CALL_TIMEOUT_MS, 600_000) })
}

export async function listMcpTools(server: Record<string, any>) {
  const client = await getMcpClient(server)
  return await client.listTools({}, { timeout: timeoutOf(server, 'timeout_ms', CALL_TIMEOUT_MS, 120_000) })
}

// 工具清单粘性缓存：按配置指纹记住「最后一次拉取成功」的 specs，不随时间过期重列。
// tools 数组是提示缓存前缀的一部分——此前 5 分钟 TTL 到点重列、或某个 MCP 服务器瞬时超时
// （4s 内没响应就被静默丢掉）都会让 tools 数组抖一下，「system + 全部历史」的前缀缓存当场清零，
// 比多/少一个工具贵得多。配置（指纹）变了才重列；重列整体失败保留旧清单兜底。
let specCache: { fp: string; specs: any[]; ts: number; ok: boolean } | null = null
let toolTargets = new Map<string, { serverName: string; toolName: string }>()

export function mcpSafeServerName(name: string): string {
  return String(name || '').replace(/[^A-Za-z0-9_-]/g, '_') || 'srv'
}

/** 生成合法且 ≤64 字符的 OpenAI 工具函数名，并记录精确反查表（中文/点号服务器名与工具名均不丢真值） */
export function mcpFunctionName(safeServer: string, toolName: string): string {
  const cleanTool = String(toolName || '').replace(/[^A-Za-z0-9_-]/g, '_') || 'tool'
  const raw = `mcp__${safeServer}__${cleanTool}`
  if (raw.length <= 64) return raw
  const h = createHash('sha1').update(`${safeServer}\0${toolName}`).digest('hex').slice(0, 8)
  return `${raw.slice(0, 64 - h.length - 1)}_${h}`
}

export function resolveMcpToolTarget(fullName: string): { serverName: string; toolName: string } | null {
  return toolTargets.get(String(fullName || '')) || null
}

// 冷启动首轮最多等待时间：超时先放行首轮（空清单），后台继续拉取并写入粘性缓存，下一轮/下一回合直接命中，
// 不再让慢 MCP（冷启动 stdio / 远端超时）把每个新会话的首字延迟拖到 list_timeout（默认 4s）。设 0 恢复全阻塞等待。
const COLD_WAIT_MS = (() => {
  const raw = process.env.AIVOICE_MCP_COLD_WAIT_MS
  if (raw === undefined || raw === '') return 1000
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.min(10_000, Math.trunc(n)) : 1000
})()

let inflightSpecs: { fp: string; p: Promise<any[]> } | null = null

async function loadChatMcpSpecs(servers: any[], fp: string): Promise<any[]> {
  const specs: any[] = []
  const nextTargets = new Map<string, { serverName: string; toolName: string }>()
  // 同步分配唯一 safe 前缀（按配置数组顺序，与异步返回先后无关），保证 tools 数组字节稳定
  const usedSafe = new Set<string>()
  const entries = servers.map((s: any) => {
    const base = mcpSafeServerName(String(s.name || ''))
    let safe = base
    let n = 2
    while (usedSafe.has(safe)) { safe = `${base}_${n++}`.slice(0, 40) }
    usedSafe.add(safe)
    return { s, safe }
  })
  let anyOk = false
  await Promise.all(entries.map(async ({ s, safe }: { s: any; safe: string }) => {
    try {
      const waitMs = timeoutOf(s, 'list_timeout_ms', LIST_TIMEOUT_MS, 15_000)
      const r = await Promise.race([
        listMcpTools(s),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs)),
      ])
      if (r) anyOk = true
      for (const t of r?.tools || []) {
        if (!t?.name) continue
        const fnName = mcpFunctionName(safe, String(t.name))
        if (nextTargets.has(fnName)) continue
        nextTargets.set(fnName, { serverName: String(s.name), toolName: String(t.name) })
        specs.push({
          type: 'function',
          function: {
            name: fnName,
            description: `[MCP:${safe}] ${t.description || t.name}`.slice(0, 300),
            parameters: t.inputSchema || { type: 'object', properties: {} },
          },
        })
      }
    } catch { /* 单个 MCP 连不上不影响对话 */ }
  }))
  // 全体拉取失败且配置里仍有服务器：旧清单兜底，保住前缀（配置已清空时不兜底，正常清空工具）
  if (!specs.length && servers.length > 0 && specCache?.specs.length) return specCache.specs
  specs.sort((a, b) => String(a?.function?.name).localeCompare(String(b?.function?.name)))
  specCache = { fp, specs, ts: Date.now(), ok: anyOk || !servers.length }
  toolTargets = nextTargets
  return specs
}

export async function getChatMcpSpecs(cfg: Record<string, any>): Promise<any[]> {
  const servers = (cfg.mcp_servers || []).filter((s: any) => s && s.enabled !== false && (s.command || s.url))
  const fp = JSON.stringify(servers.map(fingerprint))
  // 成功清单粘性返回；全体失败（冷启动超时等）只缓存 30 秒就重试，绝不把空清单永久钉死
  if (specCache && specCache.fp === fp) {
    if (specCache.specs.length > 0 || specCache.ok || Date.now() - specCache.ts < EMPTY_RETRY_MS) return specCache.specs
  }
  if (!servers.length) {
    specCache = { fp, specs: [], ts: Date.now(), ok: true }
    toolTargets = new Map()
    return []
  }
  if (!inflightSpecs || inflightSpecs.fp !== fp) {
    const p = loadChatMcpSpecs(servers, fp)
      .catch(() => [] as any[])
      .finally(() => { if (inflightSpecs && inflightSpecs.fp === fp) inflightSpecs = null })
    inflightSpecs = { fp, p }
  }
  const p = inflightSpecs.p
  if (COLD_WAIT_MS <= 0) return p
  const hit = await Promise.race([
    p.then((v) => v as any[] | null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), COLD_WAIT_MS)),
  ])
  if (hit) return hit
  // 冷启动超时：后台继续拉取，本轮先用空清单（不阻塞首字），下一轮/下一回合命中粘性缓存
  return specCache && specCache.fp === fp ? specCache.specs : []
}

export function parseMcpToolName(fullName: string): { server: string; tool: string } | null {
  if (!fullName.startsWith('mcp__')) return null
  const rest = fullName.slice(5)
  const idx = rest.indexOf('__')
  if (idx <= 0) return null
  return { server: rest.slice(0, idx), tool: rest.slice(idx + 2) }
}
