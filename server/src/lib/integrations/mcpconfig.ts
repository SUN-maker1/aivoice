// MCP 配置增强（对齐 ios/mcpconfig.py）：作用域发现 + 合并 + 校验。纯逻辑 + 文件读取。
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function sanitizeName(name: string): string {
  return String(name || '').trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32)
}

export function discoverProjectMcp(wsPath: string): Record<string, any>[] {
  try {
    if (!statSync(wsPath).isDirectory()) return []
  } catch { return [] }
  const out: Record<string, any>[] = []
  const seen = new Set<string>()
  for (const rel of ['.mcp.json', '.aivoice/mcp.json']) {
    const f = join(wsPath, rel)
    if (!existsSync(f)) continue
    let obj: any
    try { obj = JSON.parse(readFileSync(f, 'utf-8')) } catch { continue }
    let servers: Record<string, any> = {}
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const key of ['mcpServers', 'mcp-servers', 'mcp_servers', 'servers']) {
        if (obj[key] && typeof obj[key] === 'object') { servers = obj[key]; break }
      }
    } else if (Array.isArray(obj)) {
      obj.forEach((d: any, i: number) => { if (d && typeof d === 'object') servers[String(d.name || i)] = d })
    }
    for (const [name, d] of Object.entries(servers)) {
      if (!d || typeof d !== 'object') continue
      const safe = sanitizeName(name)
      if (!safe || seen.has(safe)) continue
      const entry: Record<string, any> = { name: safe, scope: 'project', source: rel }
      const url = String((d as any).url || (d as any).serverUrl || (d as any).server_url || '').trim()
      if (url) {
        entry.url = url
        const h = (d as any).headers && typeof (d as any).headers === 'object' ? (d as any).headers : {}
        entry.headers = Object.fromEntries(Object.entries(h).map(([k, v]) => [String(k), String(v)]))
      } else {
        const cmd = String((d as any).command || '').trim()
        if (!cmd) continue
        entry.command = cmd
        entry.args = ((d as any).args || []).filter((a: any) => ['string', 'number'].includes(typeof a)).map(String)
        const env = (d as any).env && typeof (d as any).env === 'object' ? (d as any).env : {}
        entry.env = Object.fromEntries(Object.entries(env).map(([k, v]) => [String(k), String(v)]))
      }
      seen.add(safe)
      out.push(entry)
    }
  }
  return out
}

export function mergeMcp(userServers: any[], projectServers: any[], disabled: string[] = []): any[] {
  const dis = new Set(disabled || [])
  const out: any[] = []
  const seen = new Set<string>()
  for (const s of projectServers) {
    const name = String(s?.name || '')
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push({ ...s, enabled: !dis.has(name) })
  }
  for (const s of userServers || []) {
    if (!s || typeof s !== 'object') continue
    const name = String(s.name || '')
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push({
      ...s,
      scope: s.scope || 'user',
      source: s.source || 'config.json',
      enabled: s.enabled === true && !dis.has(name),
    })
  }
  return out
}

export function validateEntry(entry: Record<string, any>): { ok: boolean; err: string } {
  const name = String(entry?.name || '').trim()
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return { ok: false, err: '名字只能用字母、数字、-、_，长度 1~32' }
  const url = String(entry?.url || '').trim()
  if (url && !/^https?:\/\//.test(url)) return { ok: false, err: 'URL 必须是 http:// 或 https:// 开头' }
  if (!url) {
    const cmd = String(entry?.command || '').trim()
    if (!cmd) return { ok: false, err: '需要 command（stdio）或 url（http）' }
    const args = entry?.args || []
    if (!Array.isArray(args)) return { ok: false, err: 'args 必须是数组' }
    if (args.length > 100) return { ok: false, err: 'args 太多（最多 100 项）' }
  }
  const env = entry?.env || {}
  if (!env || typeof env !== 'object' || Array.isArray(env)) return { ok: false, err: 'env 必须是对象' }
  return { ok: true, err: '' }
}
