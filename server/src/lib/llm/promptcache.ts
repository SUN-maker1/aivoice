// Prompt 缓存自适应（对齐 ios/promptcache.py）。任何一步失败都静默降级，绝不让对话失败。
import { createHash } from 'node:crypto'

const EXPLICIT_CACHE_HOSTS = ['api.anthropic.com', 'anthropic']
const EXPLICIT_CACHE_MODEL_HINT = ['claude-', 'anthropic/']

export function useExplicitCache(baseUrl: string, model = ''): boolean {
  const low = String(baseUrl || '').toLowerCase()
  const mlow = String(model || '').toLowerCase()
  if (EXPLICIT_CACHE_HOSTS.some((h) => low.includes(h))) return true
  if (EXPLICIT_CACHE_MODEL_HINT.some((h) => mlow.includes(h)) && low.includes('anthropic')) return true
  return false
}

/** 给消息与工具打缓存断点（Anthropic 增量缓存），原地修改，返回统计。
 *  断点位置对齐 Claude Code：system 尾块 + 历史最后一条 + 工具尾块——
 *  多轮工具循环里，每轮请求的缓存前缀能延伸到上一轮末尾，而不是只覆盖 system+tools。 */
export function applyCacheControl(messages: any[], tools?: any[], ttl = ''): Record<string, any> {
  const info: Record<string, any> = { applied: false, breakpoints: 0, system_chars: 0 }
  if (!messages || !messages.length) return info
  const cc: Record<string, string> = { type: 'ephemeral' }
  if (ttl) cc.ttl = ttl

  const sys = messages[0]?.role === 'system' ? messages[0] : null
  if (sys) {
    const content = sys.content
    if (typeof content === 'string') {
      info.system_chars = content.length
      sys.content = [{ type: 'text', text: content, cache_control: { ...cc } }]
      info.breakpoints++
      info.applied = true
    } else if (Array.isArray(content) && content.length) {
      info.system_chars = content.filter((b) => b && typeof b === 'object')
        .reduce((n, b) => n + String(b.text || '').length, 0)
      for (let i = content.length - 1; i >= 0; i--) {
        if (content[i] && typeof content[i] === 'object' && !('cache_control' in content[i])) {
          content[i].cache_control = { ...cc }
          info.breakpoints++
          info.applied = true
          break
        }
      }
    }
  }
  // 历史尾部断点：最后一个有内容的块打上标记，下一轮请求的历史前缀整段命中。
  // content 为字符串时包成块（此函数只在显式缓存分支使用，不影响 OpenAI 兼容链路）。
  // content 为 null/空（如带 tool_calls 的 assistant 收尾消息）则跳过，Anthropic 断点上限 4 个，这里最多 3 个。
  const tail = messages[messages.length - 1]
  if (tail && tail !== sys) {
    if (typeof tail.content === 'string' && tail.content) {
      tail.content = [{ type: 'text', text: tail.content, cache_control: { ...cc } }]
      info.breakpoints++
      info.applied = true
    } else if (Array.isArray(tail.content) && tail.content.length) {
      for (let i = tail.content.length - 1; i >= 0; i--) {
        if (tail.content[i] && typeof tail.content[i] === 'object' && !('cache_control' in tail.content[i])) {
          tail.content[i].cache_control = { ...cc }
          info.breakpoints++
          info.applied = true
          break
        }
      }
    }
  }
  if (tools && tools.length) {
    const last = tools[tools.length - 1]
    if (last && typeof last === 'object' && !('cache_control' in last)) {
      last.cache_control = { ...cc }
      info.breakpoints++
      info.applied = true
    }
  }
  return info
}

/** Codex 缓存不变量诊断：system 前缀无动态数字 + tools 序列化字节稳定。
 *  Codex《Unrolling the Codex agent loop》踩过的坑：中途变更 tools 枚举顺序或未给压缩请求带同款 tools，
 *  会导致整段 prompt 缓存前缀失配、重复按全价计费。此处把 tools 前缀哈希纳入诊断，便于定位缓存击穿。 */
export function stablePrefixReport(messages: any[], tools?: any[], prevToolsSha = ''): Record<string, any> {
  const base = { ok: true, issues: [] as string[], system_chars: 0, tools_chars: 0, tools_sha: '', tools_changed: false }
  const toolsText = Array.isArray(tools) ? JSON.stringify(tools) : ''
  if (toolsText) {
    base.tools_chars = toolsText.length
    base.tools_sha = createHash('sha256').update(toolsText).digest('hex').slice(0, 16)
    if (prevToolsSha && prevToolsSha !== base.tools_sha) {
      base.tools_changed = true
      base.issues.push('tools 序列化相对上一轮变化（可能击穿 prompt 缓存前缀）')
    }
  }
  if (!messages?.length || messages[0]?.role !== 'system') {
    base.ok = !base.issues.length
    return base
  }
  const content = messages[0].content
  const text = typeof content === 'string' ? content : JSON.stringify(content)
  base.system_chars = text.length
  const patterns: [RegExp, string][] = [
    [/\b1[6-9]\d{11}\b/, '毫秒级时间戳'],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/, 'UUID'],
    [/第\s*\d+\s*轮/, '轮次计数'],
    [/耗时\s*\d+\s*(ms|秒|s)\b/, '耗时数字'],
  ]
  for (const [pat, name] of patterns) if (pat.test(text)) base.issues.push(name)
  base.ok = !base.issues.length
  return base
}
