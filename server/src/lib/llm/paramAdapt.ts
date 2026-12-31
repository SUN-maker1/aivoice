// 采样/协议参数自适应纯逻辑（借鉴 Codex 不强行下发 temperature 的思路 + 严格上游通用 400 自适配）：
// - 温度自动模式：K3 等锁温度推理模型默认省略 temperature（上游用自己的默认值）；显式 body.temperature 或 manual 模式优先尊重。
// - 通用 invalid_params 400（上游报错文案不提具体参数名、param 为 null）的有序降级候选；只记录被 200 验证成功的组合。

export interface ModelParamPrefs {
  omitTemperature?: boolean
  maxTokensKey?: 'max_completion_tokens'
  omitStreamOptions?: boolean
  omitPromptCacheKey?: boolean
  at?: number
}

export function mergeParamPrefs(base?: Partial<ModelParamPrefs> | null, patch?: Partial<ModelParamPrefs> | null): ModelParamPrefs {
  const out: ModelParamPrefs = { ...(base || {}) }
  if (patch && typeof patch === 'object') {
    if (patch.omitTemperature) out.omitTemperature = true
    if (patch.omitStreamOptions) out.omitStreamOptions = true
    if (patch.omitPromptCacheKey) out.omitPromptCacheKey = true
    if (patch.maxTokensKey === 'max_completion_tokens') out.maxTokensKey = 'max_completion_tokens'
  }
  return out
}

export function isTemperatureLockedReasoning(model: string): boolean {
  const low = String(model || '').toLowerCase()
  return /(^|[\/])k3(?:[._-]|$)/i.test(low) || (low.includes('kimi') && low.includes('k3'))
}

export function shouldOmitTemperatureForSend(opts: {
  mode?: unknown
  learnedOmit?: boolean
  lockedReasoning?: boolean
  explicitBodyTemp?: boolean
  wireOmit?: boolean
}): boolean {
  if (opts.wireOmit || opts.learnedOmit) return true
  if (opts.explicitBodyTemp) return false
  if (String(opts.mode || 'auto') === 'manual') return false
  return !!opts.lockedReasoning
}

const GENERIC_PARAM_HINT_RE = /invalid[_ ]?params?|invalid[_ ]?parameter|invalid request parameters?|参数(?:错误|有误|非法|校验)|请求参数(?:错误|有误|非法)/i

/** 仅当 400/422 呈「未指明具体参数名」的通用参数错误形态时启用盲降级；带明确参数名的交给原有精确分支优先处理。 */
export function isGenericParamError400(status: number, detail: string): boolean {
  if (status !== 400 && status !== 422) return false
  const s = String(detail || '')
  if (!s || !GENERIC_PARAM_HINT_RE.test(s)) return false
  if (/context_length_exceeded|context\s+(?:length|window)|prompt\s+is\s+too\s+long|temperature|max_tokens|max_completion_tokens|stream_options|include_usage|prompt_cache_key|cache_control|reasoning_effort|thinking_budget|enable_thinking/i.test(s)) return false
  return true
}

export type GenericParamStep =
  | 'drop_temperature'
  | 'strip_thinking'
  | 'max_tokens_to_completion'
  | 'drop_stream_options'
  | 'drop_prompt_cache_key'

export interface GenericParamCandidate {
  step: GenericParamStep
  prefs: Partial<ModelParamPrefs>
  note: string
}

export const GENERIC_PARAM_MAX_STEPS = 5

/** 按对任务能力损伤最小 → 逐步扩大调整的范围排序：先动采样温度，再动思考编码、token 键名、流式统计、缓存键。 */
export function nextGenericParamCandidate(input: {
  status: number
  detail: string
  currentBody: Record<string, any>
  triedSteps: Set<GenericParamStep>
  maxSteps?: number
}): GenericParamCandidate | null {
  const maxSteps = input.maxSteps ?? GENERIC_PARAM_MAX_STEPS
  if (input.triedSteps.size >= maxSteps) return null
  if (!isGenericParamError400(input.status, input.detail)) return null
  const b = input.currentBody || {}
  const tried = input.triedSteps
  const hasThink = ['reasoning_effort', 'thinking', 'enable_thinking', 'thinking_budget'].some((k) => k in b)

  if ('temperature' in b && !tried.has('drop_temperature')) {
    return {
      step: 'drop_temperature',
      prefs: { omitTemperature: true },
      note: '上游返回未指明参数名的参数错误，已尝试省略 temperature（按上游默认温度发送）重试',
    }
  }
  if (hasThink && !tried.has('strip_thinking')) {
    return {
      step: 'strip_thinking',
      prefs: {},
      note: '省略温度仍报参数错误，已尝试本次不带思考编码参数重试（不改你的思考档设置）',
    }
  }
  if ('max_tokens' in b && !tried.has('max_tokens_to_completion')) {
    return {
      step: 'max_tokens_to_completion',
      prefs: { maxTokensKey: 'max_completion_tokens' },
      note: '仍在报参数错误，已尝试将 max_tokens 改为 max_completion_tokens 重试',
    }
  }
  if ('stream_options' in b && !tried.has('drop_stream_options')) {
    return {
      step: 'drop_stream_options',
      prefs: { omitStreamOptions: true },
      note: '仍在报参数错误，已尝试省略 stream_options 重试',
    }
  }
  if ('prompt_cache_key' in b && !tried.has('drop_prompt_cache_key')) {
    return {
      step: 'drop_prompt_cache_key',
      prefs: { omitPromptCacheKey: true },
      note: '仍在报参数错误，已尝试省略 prompt_cache_key 重试',
    }
  }
  return null
}
