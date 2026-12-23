// 一次性 LLM 调用（对齐 main.py 的 _llm_once）：给 /api/btw、任务 AI 播报这类
// 「带最近几条历史、不带工具、拿一段正文就走」的场景用，不走对话主循环。
import { loadConfig, apiRoot, authHeaders, type ConfigStore } from '../../config.js'
import { providerForModel } from '../../llm.js'

export let lastLlmError = ''

export type Msg = { role: string; content: string | any[] }
type Cfg = Record<string, any>

export async function llmOnce(
  store: ConfigStore,
  cfg: any,
  messages: Msg[],
  opts: {
    maxTokens?: number; model?: string; timeoutMs?: number;
    /** 单次请求附加的 payload 字段（如临时关思考：thinking/enable_thinking/reasoning_effort），不回写用户配置 */
    extraBody?: Cfg;
    onUsage?: (usage: { prompt: number; completion: number; cached: number }) => void;
    /** 本次调用的独立错误回调（并发调用时不会读到别的请求的 lastLlmError） */
    onError?: (message: string) => void;
  } = {},
): Promise<string | null> {
  const fail = (msg: string): null => {
    lastLlmError = msg
    opts.onError?.(msg)
    return null
  }
  lastLlmError = ''
  const model = (opts.model || cfg.model || '').trim()
  if (!model) return fail('没有可用模型')
  const prov = providerForModel(cfg, model) || null
  if (!prov) return fail(`没有运营商配置了模型 ${model}`)
  // 必须走 apiRoot 归一化：用户可能把运营商 base_url 填成完整端点（如 https://host/v1/chat/completions），
  // 直接拼 /chat/completions 会变成 …/chat/completions/chat/completions → 404，CU 的视觉定位/快速判定全军覆没。
  let root = ''
  try { root = apiRoot(prov) } catch (e: any) { return fail(`运营商 base_url 无效：${e?.message || e}`) }
  const key = (prov.api_key || '').trim()
  try {
    const res = await fetch(`${root}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model, messages, max_tokens: opts.maxTokens ?? 600, stream: false, ...(opts.extraBody || {}) }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60000),
    })
    if (!res.ok) return fail(`上游返回 ${res.status}: ${(await res.text()).slice(0, 200)}`)
    const data: any = await res.json()
    const u = data?.usage || {}
    // 与 src/llm.ts usageOf 保持同一套字段，避免 DeepSeek/Anthropic/Gemini 命中被记成 0
    const rawCached = u.prompt_tokens_details?.cached_tokens
      ?? u.prompt_cache_hit_tokens
      ?? u.cache_read_input_tokens
      ?? u.cached_content_token_count
      ?? u.cached_tokens
      ?? 0
    const usage = {
      prompt: Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0,
      completion: Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0,
      cached: Number(rawCached) || 0,
    }
    if (usage.prompt || usage.completion) opts.onUsage?.(usage)
    const content = String(data?.choices?.[0]?.message?.content ?? '')
    if (content.trim()) return content.trim()
    return fail('上游返回 200 但正文为空（可能是 realtime 专用模型或思考吃光 token）')
  } catch (exc: any) {
    return fail(`${exc?.name || 'Error'}: ${exc?.message || exc}`)
  }
}
