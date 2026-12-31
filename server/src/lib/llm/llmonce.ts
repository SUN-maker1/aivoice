// 一次性 LLM 调用：供 /api/btw、记忆提取、任务播报、cuDecide、视觉定位、子代理与摘要压缩使用。
// 支持运营商级 protocol（openai / anthropic），通过统一 transport 做协议转换。
import { loadConfig, providerProtocol, chatCompletionsUrl, llmHeaders, type ConfigStore } from '../../config.js'
import { providerForModel, usageOf } from '../../llm.js'
import { isQuotaExhausted } from '../../failover.js'
import { buildChatRequestBody, extraBodyForAnthropic, parseNonStreamChatResponse } from './transport.js'
import { isOpenAiOfficialReasoningModel, isThinkingParamError, nextThinkingCandidates } from './thinkingWire.js'

export let lastLlmError = ''

export type Msg = { role: string; content: string | any[] }
type Cfg = Record<string, any>

export interface OnceUsage {
  prompt: number
  completion: number
  cached: number
}

export interface OnceDetailedResult {
  text: string | null
  message: Cfg | null
  usage: OnceUsage | null
  status: number
  finishReason: string
  error: string
  /** 上游 Retry-After 或本地建议的瞬时错误退避毫秒数（0 表示未指定） */
  retryAfterMs: number
}

export interface OnceOptions {
  maxTokens?: number
  model?: string
  timeoutMs?: number
  provider?: Cfg
  tools?: any[]
  extraBody?: Cfg
  onUsage?: (usage: OnceUsage) => void
  onError?: (message: string) => void
  signal?: AbortSignal
}

export async function llmOnceDetailed(
  store: ConfigStore,
  cfg: any,
  messages: Msg[],
  opts: OnceOptions = {},
): Promise<OnceDetailedResult> {
  const fail = (msg: string, status = 0, usage: OnceUsage | null = null, retryAfterMs = 0): OnceDetailedResult => {
    lastLlmError = msg
    opts.onError?.(msg)
    return { text: null, message: null, usage, status, finishReason: '', error: msg, retryAfterMs }
  }
  lastLlmError = ''
  const model = (opts.model || cfg.model || '').trim()
  if (!model) return fail('没有可用模型')
  const prov = opts.provider || providerForModel(cfg, model) || null
  if (!prov) return fail(`没有运营商配置了模型 ${model}`)

  const baseMaxTokens = Math.max(1, Math.trunc(Number(opts.maxTokens ?? 600)) || 600)
  const makeBody = (extraIn: Cfg, maxTok: number): Cfg => {
    if (providerProtocol(prov) === 'anthropic') {
      const anthExtra = extraBodyForAnthropic(extraIn)
      const thinking = anthExtra.thinking
      const minMax = thinking?.type === 'enabled' ? Math.trunc(Number(thinking.budget_tokens)) + 1024 : 0
      return buildChatRequestBody(prov, model, {
        model,
        messages,
        max_tokens: Math.max(maxTok, minMax),
        stream: false,
        ...anthExtra,
        ...(opts.tools?.length ? { tools: opts.tools } : {}),
      }, { anthropicCache: false })
    }
    const extra = { ...extraIn }
    const officialReasoning = isOpenAiOfficialReasoningModel(prov, model)
    if (officialReasoning && 'temperature' in extra && Number(extra.temperature) !== 1) delete extra.temperature
    return {
      model,
      messages,
      ...(officialReasoning ? { max_completion_tokens: Math.max(maxTok, 1024) } : { max_tokens: maxTok }),
      stream: false,
      ...(opts.tools?.length ? { tools: opts.tools } : {}),
      ...extra,
    }
  }

  let currentExtra: Cfg = { ...(opts.extraBody || {}) }
  let curMaxTokens = baseMaxTokens
  const THINK_EXTRA_KEYS = ['thinking', 'reasoning_effort', 'enable_thinking', 'thinking_budget']
  const stripThinkExtra = (obj: Cfg): Cfg => {
    const out = { ...obj }
    for (const k of THINK_EXTRA_KEYS) delete out[k]
    return out
  }
  const origThinkExtra = { ...currentExtra }
  for (const k of THINK_EXTRA_KEYS) if (!(k in origThinkExtra)) delete origThinkExtra[k]
  const hasThinkParams = Object.keys(origThinkExtra).length > 0
  const origEffort = String(currentExtra.reasoning_effort || '')
  const levelHint = currentExtra.enable_thinking === false || origEffort === 'none' || currentExtra.thinking?.type === 'disabled'
    ? 'off'
    : (['off', 'low', 'medium', 'high', 'xhigh', 'persistent'].includes(origEffort) ? origEffort : 'low')
  const triedThinkJson = new Set<string>([JSON.stringify(origThinkExtra)])
  let thinkAdaptCount = 0
  const totalAttemptsMax = 4 // 首次 + 最多 3 次思考参数编码自适配

  for (let attempt = 0; attempt < totalAttemptsMax; attempt++) {
    let body: Cfg
    try {
      body = makeBody(currentExtra, curMaxTokens)
    } catch (e: any) {
      return fail(`运营商接口地址无效：${e?.message || e}`)
    }

    let res: Response
    try {
      res = await fetch(chatCompletionsUrl(prov), {
        method: 'POST',
        headers: llmHeaders(prov, false),
        body: JSON.stringify(body),
        signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 60000)]) : AbortSignal.timeout(opts.timeoutMs ?? 60000),
      })
    } catch (exc: any) {
      return fail(`${exc?.name || 'Error'}: ${exc?.message || exc}`, 0, null, 2000)
    }

    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300)
      const raHeader = res.headers.get('retry-after')
      let retryAfterMs = 0
      if (raHeader) {
        const sec = Number(raHeader)
        retryAfterMs = Number.isFinite(sec) ? Math.round(sec * 1000) : Math.max(0, Date.parse(raHeader) - Date.now())
      }
      if (!retryAfterMs && (res.status === 429 || res.status >= 500)) retryAfterMs = 2000
      // 余额/额度耗尽绝不重试、绝不换参绕试
      if (isQuotaExhausted(res.status, detail)) return fail(`上游返回 ${res.status}: ${detail}`, res.status)
      if (hasThinkParams && thinkAdaptCount < 3 && isThinkingParamError(res.status, detail)) {
        const cands = nextThinkingCandidates(prov, model, levelHint, triedThinkJson, 1)
        const next = cands[0]
        if (next) {
          thinkAdaptCount++
          currentExtra = { ...stripThinkExtra(currentExtra), ...next.params }
          const minNeed = Number((next.params.thinking as any)?.budget_tokens || next.params.thinking_budget || 0) + 1024
          if (minNeed > 1024) curMaxTokens = Math.max(curMaxTokens, minNeed)
          continue
        }
      }
      return fail(`上游返回 ${res.status}: ${detail}`, res.status, null, Math.min(60_000, Math.max(0, retryAfterMs)))
    }

    let raw: any
    try {
      raw = await res.json()
    } catch (exc: any) {
      return fail(`上游返回非 JSON：${exc?.message || exc}`, 200)
    }
    if (raw?.error && typeof raw.error === 'object' && !Array.isArray(raw.choices)) {
      const msg = String(raw.error.message || '').slice(0, 240)
      return fail(`上游错误 ${raw.error.code || raw.error.type || ''}: ${msg}`, 200)
    }
    const data: Cfg = parseNonStreamChatResponse(prov, raw)
    const u = usageOf(data)
    const usage = u ? { prompt: u.prompt, completion: u.completion, cached: u.cached } : null
    if (usage && (usage.prompt || usage.completion)) opts.onUsage?.(usage)
    const choice = data?.choices?.[0]
    const message: Cfg | null = choice?.message && typeof choice.message === 'object' ? choice.message : null
    const content = String(message?.content ?? '').trim()
    const hasToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0
    if (!message || (!content && !hasToolCalls)) {
      return fail('上游返回 200 但正文为空（可能是 realtime 专用模型或思考吃光 token）', 200, usage)
    }
    return {
      text: content || null,
      message,
      usage,
      status: 200,
      finishReason: String(choice?.finish_reason || ''),
      error: '',
      retryAfterMs: 0,
    }
  }
  return fail('上游请求重试次数已用尽')
}

export async function llmOnce(
  store: ConfigStore,
  cfg: any,
  messages: Msg[],
  opts: OnceOptions = {},
): Promise<string | null> {
  const r = await llmOnceDetailed(store, cfg, messages, opts)
  return r.text
}
