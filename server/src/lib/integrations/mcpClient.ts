// MCP 客户端连接池：复用 stdio 子进程 / StreamableHTTP 会话，避免每次调用重新握手。
import { createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

const CACHE_TTL_MS = 10 * 60_000
const CALL_TIMEOUT_MS = 15_000

const pool = new Map<string, { client: Client; ts: number; fp: string }>()

function fingerprint(server: Record<string, any>): string {
  return JSON.stringify([server.url || '', server.command || '', server.args || [], server.env || {}, server.headers || {}])
}

function buildTransport(server: Record<string, any>): Transport {
  const url = String(server.url || '').trim()
  if (url) {
    const headers = server.headers && typeof server.headers === 'object' ? server.headers : {}
    return new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers },
    })
  }
  const command = String(server.command || '').trim()
  if (!command) throw new Error('MCP 服务器缺少 command 或 url')
  return new StdioClientTransport({
    command,
    args: Array.isArray(server.args) ? server.args.map(String) : [],
    env: { ...process.env, ...(server.env && typeof server.env === 'object' ? server.env : {}) } as Record<string, string>,
    stderr: 'pipe',
  })
}

export async function getMcpClient(server: Record<string, any>): Promise<Client> {
  const name = String(server.name || '')
  if (!name) throw new Error('缺少 MCP 服务器名称')
  const fp = fingerprint(server)
  const hit = pool.get(name)
  if (hit && hit.fp === fp && Date.now() - hit.ts < CACHE_TTL_MS) return hit.client
  await closeMcp(name)
  const client = new Client({ name: 'aivoice-server', version: '1.0.0' }, { capabilities: {} })
  const transport = buildTransport(server)
  await Promise.race([
    client.connect(transport),
    new Promise((_, reject) => setTimeout(() => reject(new Error('连接 MCP 服务器超时（15s）')), CALL_TIMEOUT_MS)),
  ])
  pool.set(name, { client, ts: Date.now(), fp })
  return client
}

export async function closeMcp(name?: string): Promise<void> {
  if (!name) {
    for (const k of [...pool.keys()]) await closeMcp(k)
    return
  }
  const hit = pool.get(name)
  pool.delete(name)
  if (hit) {
    try { await hit.client.close() } catch { /* 已断开 */ }
  }
}

export async function callMcpTool(server: Record<string, any>, tool: string, args: Record<string, any>) {
  const client = await getMcpClient(server)
  return await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS })
}

export async function listMcpTools(server: Record<string, any>) {
  const client = await getMcpClient(server)
  return await client.listTools({}, { timeout: CALL_TIMEOUT_MS })
}

// 工具清单粘性缓存：按配置指纹记住「最后一次拉取成功」的 specs，不随时间过期重列。
// tools 数组是提示缓存前缀的一部分——此前 5 分钟 TTL 到点重列、或某个 MCP 服务器瞬时超时
// （4s 内没响应就被静默丢掉）都会让 tools 数组抖一下，「system + 全部历史」的前缀缓存当场清零，
// 比多/少一个工具贵得多。配置（指纹）变了才重列；重列整体失败保留旧清单兜底。
let specCache: { fp: string; specs: any[] } | null = null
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

export async function getChatMcpSpecs(cfg: Record<string, any>): Promise<any[]> {
  const servers = (cfg.mcp_servers || []).filter((s: any) => s && s.enabled !== false && (s.command || s.url))
  const fp = JSON.stringify(servers.map(fingerprint))
  if (specCache && specCache.fp === fp) return specCache.specs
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
  await Promise.all(entries.map(async ({ s, safe }: { s: any; safe: string }) => {
    try {
      const r = await Promise.race([
        listMcpTools(s),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
      ])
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
  specCache = { fp, specs }
  toolTargets = nextTargets
  return specs
}

export function parseMcpToolName(fullName: string): { server: string; tool: string } | null {
  if (!fullName.startsWith('mcp__')) return null
  const rest = fullName.slice(5)
  const idx = rest.indexOf('__')
  if (idx <= 0) return null
  return { server: rest.slice(0, idx), tool: rest.slice(idx + 2) }
}
