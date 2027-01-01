// 与 ios/modelmeta.py + main.py 的同名函数对齐：温度解析 / 思考参数 / 费用估算 / token 估算。
// 注释里保留的实测结论（sensenova 污染、xing4.1 的 none 等）是趟坑记录，迁移时一并带走。
import { inferCaps, inferCtx, providerModelMeta, type Cfg } from './config.js'

export const THINK_LEVELS = ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'persistent'] as const

const TEMP_PROFILE_DEFAULTS: Record<string, number> = {
  chat: 0.7,
  agent: 0.3,
  readonly: 0.1,
  plan: 0.2,
}

export function resolveTemperature(cfg: Cfg, scene = 'chat', body?: Cfg | null): number {
  body = body || {}
  if ('temperature' in body) {
    const t = Number(body.temperature)
    if (Number.isFinite(t)) return Math.max(0, Math.min(2, t))
  }
  if (scene === 'chat') {
    const t = Number(cfg.temperature ?? 0.7)
    return Number.isFinite(t) ? Math.max(0, Math.min(2, t)) : 0.7
  }
  const profiles = cfg.temperature_profiles
  if (profiles && typeof profiles === 'object' && scene in profiles) {
    const t = Number(profiles[scene])
    if (Number.isFinite(t)) return Math.max(0, Math.min(2, t))
  }
  return TEMP_PROFILE_DEFAULTS[scene] ?? 0.3
}

export function resolveThinking(cfg: Cfg, model: string, override?: unknown, preferProviderId?: string): string {
  if (typeof override === 'string' && (THINK_LEVELS as readonly string[]).includes(override)) {
    return override
  }
  const prov = providerForModel(cfg, model, preferProviderId)
  if (prov) {
    const stored = (prov.model_meta || {})[model] || {}
    const level = (providerModelMeta(prov)[model] || {}).thinking || stored.thinking || 'auto'
    if (level !== 'auto' && (THINK_LEVELS as readonly string[]).includes(level)) return level
  }
  return (THINK_LEVELS as readonly string[]).includes(cfg.thinking) ? cfg.thinking : 'auto'
}

export function thinkingParams(model: string, level: string): Cfg {
  const low = (model || '').toLowerCase()
  // xhigh/persistent 共享最大预算：把「预算档」和「持续档」分开——预算是强度，持续是行为
  const effLevel = level === 'persistent' ? 'xhigh' : level
  if (low.includes('sensenova') || low.includes('sense-nova')) {
    // 实测：该网关只有 low 档正文干净（2026-12-11 直连探测），关思考会污染输出
    if (level === 'auto') return {}
    return { reasoning_effort: ({ off: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'high' } as Record<string, string>)[effLevel] || 'low' }
  }
  if (!['off', 'low', 'medium', 'high', 'xhigh'].includes(effLevel)) return {}
  const budget = ({ low: 1024, medium: 4096, high: 16000, xhigh: 32000 } as Record<string, number>)[effLevel] ?? 0
  if (low.includes('claude') || low.includes('anthropic')) {
    if (effLevel === 'off') return { thinking: { type: 'disabled' } }
    return { thinking: { type: 'enabled', budget_tokens: budget } }
  }
  const bareK3 = /(^|[\/])k3(?:[._-]|$)/i.test(low)
  if (low.includes('kimi') || bareK3) {
    if (low.includes('k3')) {
      if (effLevel === 'off') return { reasoning_effort: 'low' }
      return { reasoning_effort: ({ low: 'low', medium: 'high', high: 'high', xhigh: 'max' } as Record<string, string>)[effLevel] || 'low' }
    }
    if (low.includes('k2.7')) return {}
    if (low.includes('k2')) return { thinking: { type: effLevel !== 'off' ? 'enabled' : 'disabled' } }
    return {}
  }
  if (['qwen', 'glm', 'hunyuan', 'ernie'].some((k) => low.includes(k))) {
    const params: Cfg = { enable_thinking: effLevel !== 'off' }
    if (effLevel !== 'off') params.thinking_budget = budget
    return params
  }
  const effortMap: Record<string, string> = { low: 'low', medium: 'medium', high: 'high' }
  if (/deepseek/.test(low)) effortMap.xhigh = 'max'
  return { reasoning_effort: effLevel === 'off' ? 'none' : (effortMap[effLevel] || 'high') }
}

// —— 费用估算（modelmeta.py 移植）——
const BUILT_IN_PRICES: Record<string, [number, number, number]> = {
  'step-5-preview': [7.0, 0.7, 20.0],
  'step-3.7-flash': [1.35, 0.27, 8.1],
  'step-3.5-flash': [0.7, 0.14, 2.1],
  'step-3.5-flash-2603': [0.7, 0.14, 2.1],
  'step-1o-turbo-vision': [2.5, 0.5, 8.0],
}
const PRICE_SOURCE_OFFICIAL = '阶跃官方价目（2026-11-26）'

export function lookupPrice(cfg: Cfg, model: string, provKey = ''): [number, number, number, string] | null {
  const m = (model || '').trim()
  if (!m) return null
  const pk = String(provKey || '').trim()
  const ptables: Array<[Record<string, any>, string]> = []
  if (pk && cfg.provider_prices && typeof cfg.provider_prices === 'object') {
    const scoped = cfg.provider_prices[pk]
    if (scoped && typeof scoped === 'object') ptables.push([scoped, `运营商(${pk})专属单价`])
  }
  const custom = cfg.prices && typeof cfg.prices === 'object' ? cfg.prices : {}
  const ml = m.toLowerCase()
  for (const [table, source] of [...ptables, [custom, ''], [BUILT_IN_PRICES, PRICE_SOURCE_OFFICIAL]] as Array<[Record<string, any>, string]>) {
    // 大小写不敏感：同一模型在不同运营商的大小写不统一（AMD 用 DeepSeek-V4.1-Flash，
    // 价格表 key 是 deepseek-v4.1-flash）。精确命中优先，再退到忽略大小写的精确/前缀匹配，
    // 否则费用面板在这些线路上会静默显示「单价表未收录」、cost=null。
    let hit: any = table[m]
    if (hit === undefined) {
      const exactCI = Object.keys(table).find((k) => k && k.toLowerCase() === ml)
      if (exactCI !== undefined) hit = table[exactCI!]
    }
    if (hit === undefined) {
      const keys = Object.keys(table)
        .filter((k) => k && ml.startsWith(k.toLowerCase() + '-'))
        .sort((a, b) => b.length - a.length)
      if (keys.length) hit = table[keys[0]!]
    }
    if (hit === undefined) continue
    try {
      if (hit && typeof hit === 'object') {
        const pin = Number(hit.in || 0)
        const pcached = Number(hit.cached_in ?? hit.in ?? 0)
        const pout = Number(hit.out || 0)
        return [pin, pcached, pout, String(hit.source || source || '自定义单价')]
      }
      const [a, b, c] = hit as [number, number, number]
      return [Number(a), Number(b), Number(c), PRICE_SOURCE_OFFICIAL]
    } catch {
      return null
    }
  }
  return null
}

export function estimateCost(cfg: Cfg, model: string, prompt: number, completion: number, cached: number, provKey = '', cacheCreate = 0): [number | null, string] {
  const price = lookupPrice(cfg, model, provKey)
  if (!price) return [null, '单价表未收录']
  const [pin, pcached, pout, source] = price
  prompt = Math.max(0, Math.trunc(prompt || 0))
  completion = Math.max(0, Math.trunc(completion || 0))
  cached = Math.max(0, Math.min(Math.trunc(cached || 0), prompt))
  // Anthropic 缓存写入（cache_creation_input_tokens）官方通常按输入价 1.25 倍计费，不能混在普通未缓存输入里按 1 倍少算
  const cc = Math.max(0, Math.min(prompt - cached, Math.trunc(Number(cacheCreate) || 0)))
  const cost = ((prompt - cached - cc) * pin + cached * pcached + cc * pin * 1.25 + completion * pout) / 1_000_000
  return [Math.max(0, cost), source]
}

// 从流式末包/非流式响应取 token 用量，兼容 OpenAI / Anthropic / DeepSeek / Gemini / 国产中转的字段名。
// 缓存命中字段名各家不统一，漏读会把真实命中记成 0，直接拉低成本基线的命中率统计：
//   OpenAI 系       : usage.prompt_tokens_details.cached_tokens
//   DeepSeek 官方   : usage.prompt_cache_hit_tokens（另有 prompt_cache_miss_tokens）
//   Anthropic       : usage.cache_read_input_tokens / cache_creation_input_tokens
//   Google Gemini   : usage.cached_content_token_count
//   部分国产中转    : usage.cached_tokens
// 兼容写法按「最具体 → 最通用」排列，取第一个有效值；miss 字段不在这里用（命中率只认 hit）。
export function usageOf(obj: Cfg | null | undefined): { prompt: number; completion: number; cached: number; reasoning: number; cacheCreate: number } | null {
  const u = obj && typeof obj === 'object' ? obj.usage : null
  if (!u || typeof u !== 'object') return null
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0
  if (!prompt && !completion) return null
  const details = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object' ? u.prompt_tokens_details : {}
  const rawCached = details.cached_tokens
    ?? u.prompt_cache_hit_tokens
    ?? u.cache_read_input_tokens
    ?? u.cached_content_token_count
    ?? u.cached_tokens
    ?? 0
  const cached = Number(rawCached)
  const reasoningRaw = u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens ?? 0
  const cacheCreate = Number(u.cache_creation_input_tokens ?? 0) || 0
  return { prompt, completion, cached: Number.isFinite(cached) && cached >= 0 ? cached : 0, reasoning: Math.max(0, Number(reasoningRaw) || 0), cacheCreate: Math.max(0, cacheCreate) }
}

// main.py:_est_tokens — 按字符类型分档估 token，宁可略高估
export function estTokens(content: unknown): number {
  const textN = (s: string): number => {
    if (!s) return 0
    let cjk = 0
    for (const ch of s) {
      const code = ch.codePointAt(0) || 0
      if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af)) cjk++
    }
    const other = s.length - cjk
    return Math.trunc(cjk * 1.2 + other * 0.35) + 8
  }
  if (Array.isArray(content)) {
    let n = 0
    for (const p of content) {
      if (p && typeof p === 'object') {
        if (typeof (p as Cfg).text === 'string') n += textN((p as Cfg).text)
        else if (typeof (p as Cfg).image_url === 'object') n += Number((p as Cfg)._vt || 0) || 85
      }
    }
    return n
  }
  return textN(typeof content === 'string' ? content : content ? JSON.stringify(content) : '')
}

export function providerForModel(cfg: Cfg, model: string, preferProviderId?: string): Cfg | null {
  const providers = cfg.providers || []
  const active = cfg.active || {}
  const activeId = String(preferProviderId || active.provider || '')
  if (activeId) {
    const bound = providers.find((p: Cfg) => String(p.id) === activeId)
    if (bound && (preferProviderId || String(active.model || '') === String(model) || (bound.models || []).includes(model))) return bound
  }
  let first: Cfg | null = null
  for (const prov of providers) {
    if ((prov.models || []).includes(model)) {
      if (activeId && String(prov.id) === activeId) return prov
      if (!first) first = prov
    }
  }
  return first
}

export function modelCanSee(cfg: Cfg, model: string, preferProviderId?: string): boolean {
  if (!model) return false
  const prov = providerForModel(cfg, model, preferProviderId)
  if (prov) {
    const stored = (prov.model_meta || {})[model] || {}
    const meta = providerModelMeta(prov)[model] || {}
    const capsCustom = Array.isArray(stored.caps) || meta.capsCustom === true
    if (capsCustom) {
      const caps = (meta.caps || stored.caps || []) as string[]
      if (caps.includes('vision')) return true
      // 只有显式否定信号才判盲：① 上游明确只吃文本（text-only）；② 纯生成型绘图模型（image 无 vision）；
      // ③ 用户/系统手填了空 caps（明确无能力）。
      if (caps.includes('text-only')) return false
      if (caps.includes('image')) return false
      // 上游只报了 reasoning 之类正向能力、没报输入模态：模态未知 → 乐观放行。
      // 把「没说支持」当「明确不支持」会误杀被中转站少报模态的视觉模型（如 ZCode 的 GLM-5.4）。
      if (caps.length) return true
      return false
    }
  }
  return true
}

export { inferCtx }
