// 模型速度测试（POST /api/speedtest）：对同一段约 2~3k token 的前缀连发两次流式小请求。
//   第 1 次（冷）：测首字延迟 TTFT、生成耗时、输出速度 TPS；
//   第 2 次（暖，前缀逐字相同）：测缓存命中后的首字延迟与缓存命中 token 数（cached/prompt）。
// 只发 max_tokens=128 的小请求，成本可忽略；不改配置、不写 usage_log（避免污染费用统计）。
import { randomBytes } from 'node:crypto'
import { chatCompletionsUrl, llmHeaders, providerProtocol, type Cfg } from '../../config.js'
import { thinkingParams } from '../../llm.js'
import { buildChatRequestBody, parseNonStreamChatResponse, AnthropicStreamTranslator } from './transport.js'
import { buildThinkingWire } from './thinkingWire.js'

const FILLER_PARAS = [
  '在分布式系统中，提示词缓存通过复用相同前缀的键值缓存来减少重复计算，从而降低首字延迟和输入成本。缓存命中率取决于前缀的稳定性、长度以及服务端的路由策略。',
  '排查接口变慢时，应同时观察首字延迟、生成速度、重试次数、降级切换与缓存命中比例，而不是只看总耗时。把指标按模型和运营商拆分，才能定位是网络、网关排队还是模型本身在思考。',
  '长上下文请求的预填充阶段与输入长度近似线性相关，一旦缓存未命中，几十万 token 的历史会被完整重算，表现为每轮工具调用都像第一次对话一样慢。',
  '思考型模型会在正文之前输出较长的推理内容，这段内容同样占用输出额度并拉长首字时间。对日常编码任务，适中的思考档位往往比最高档更快，也更不容易把输出预算耗尽。',
  '流式接口的第一个有效分片既可能是正文增量，也可能是推理增量或工具调用参数；测首字延迟时应以首个有效分片为准，而不是以连接建立或空行为准。',
]
function fillerText(): string {
  // ~1600 字 ≈ 1200+ tokens：超过 OpenAI 自动缓存的最小前缀（1024 tokens），也能触发 DeepSeek/Kimi 的块级缓存
  let out = ''
  for (let i = 0; i < 24; i++) out += `第 ${i + 1} 段：${FILLER_PARAS[i % FILLER_PARAS.length]}\n`
  return out
}

export interface SpeedProbe {
  ok: boolean
  status: number
  error?: string
  detail?: string
  ttft_ms: number
  gen_ms: number
  prompt_tokens: number
  completion_tokens: number
  cached_tokens: number
  cached_known: boolean
  tps: number | null
  decode_tps: number | null
  output_chars: number
  streamed: boolean
}

function emptyProbe(status: number, ms: number, patch: Partial<SpeedProbe> = {}): SpeedProbe {
  return {
    ok: false, status, ttft_ms: 0, gen_ms: ms, prompt_tokens: 0, completion_tokens: 0,
    cached_tokens: 0, cached_known: false, tps: null, decode_tps: null, output_chars: 0, streamed: false, ...patch,
  }
}

function pickUsage(obj: any): { prompt: number; completion: number; cached: number; known: boolean } | null {
  const u = obj && typeof obj === 'object' ? obj.usage : null
  if (!u || typeof u !== 'object') return null
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0
  if (!prompt && !completion) return null
  const details = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object' ? u.prompt_tokens_details : {}
  const rawCached = details.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens ?? u.cache_read_input_tokens
  const cached = Number(rawCached)
  return { prompt, completion, cached: Number.isFinite(cached) && cached >= 0 ? cached : 0, known: rawCached != null }
}

async function streamOnce(prov: Cfg, model: string, payload: Cfg, timeoutMs: number): Promise<SpeedProbe> {
  const t0 = Date.now()
  const anth = providerProtocol(prov) === 'anthropic'
  const wire = buildThinkingWire(prov, model, payload.__thinkLevel || 'auto')
  delete payload.__thinkLevel
  let reqBody: Cfg
  try {
    reqBody = buildChatRequestBody(prov, model, { ...payload, ...wire.params }, {
      anthropicCache: true,
      maxCompletionTokens: wire.maxCompletionTokens,
    })
    if (wire.omitTemperature) delete reqBody.temperature
    if (wire.minMaxTokens && Number(reqBody.max_tokens || 0) < wire.minMaxTokens) reqBody.max_tokens = wire.minMaxTokens
  } catch (e: any) {
    return emptyProbe(0, 0, { error: `接口地址无效：${e?.message || e}` })
  }
  let res: Response
  try {
    res = await fetch(chatCompletionsUrl(prov), {
      method: 'POST',
      headers: llmHeaders(prov, true),
      body: JSON.stringify(reqBody),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e: any) {
    const msg = String(e?.message || e)
    const timeout = e?.name === 'TimeoutError' || /timeout|aborted/i.test(msg)
    return emptyProbe(0, Date.now() - t0, { error: timeout ? `请求超时（${Math.round(timeoutMs / 1000)}s）` : `网络错误：${e?.name || 'Error'}`, detail: msg.slice(0, 300) })
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300)
    return emptyProbe(res.status, Date.now() - t0, { error: `上游返回 ${res.status}`, detail })
  }
  const ct = String(res.headers.get('content-type') || '').toLowerCase()
  // 少数网关忽略 stream=true 直接回整包 JSON
  if (!res.body || (ct.includes('application/json') && !ct.includes('event-stream'))) {
    try {
      const text = await res.text()
      const obj = parseNonStreamChatResponse(prov, JSON.parse(text))
      if (obj?.error) return emptyProbe(200, Date.now() - t0, { error: '上游返回错误', detail: JSON.stringify(obj.error).slice(0, 300) })
      const content = String(obj?.choices?.[0]?.message?.content || obj?.choices?.[0]?.message?.reasoning_content || '')
      const u = pickUsage(obj)
      const gen = Date.now() - t0
      return {
        ok: true, status: 200, ttft_ms: gen, gen_ms: gen,
        prompt_tokens: u?.prompt || 0, completion_tokens: u?.completion || 0,
        cached_tokens: u?.cached || 0, cached_known: !!u?.known,
        tps: u && u.completion > 0 && gen > 0 ? Number((u.completion / (gen / 1000)).toFixed(1)) : null,
        decode_tps: null, // 非流式无法拆分首字，没有纯生成速度
        output_chars: content.length, streamed: false,
      }
    } catch (e: any) {
      return emptyProbe(200, Date.now() - t0, { error: '响应解析失败', detail: String(e?.message || e).slice(0, 300) })
    }
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const translator = anth ? new AnthropicStreamTranslator() : null
  let buf = ''
  let ttft = 0
  let outputChars = 0
  let usage: { prompt: number; completion: number; cached: number; known: boolean } | null = null
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')
      let idx: number
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (!data || data === '[DONE]') continue
          let obj: any
          try { obj = JSON.parse(data) } catch { continue }
          if (obj?.error) {
            const msg = typeof obj.error === 'string' ? obj.error : (obj.error?.message || JSON.stringify(obj.error))
            return emptyProbe(200, Date.now() - t0, { error: '上游流内报错', detail: String(msg).slice(0, 300), ttft_ms: ttft, output_chars: outputChars })
          }
          const objs = translator ? translator.feed(obj) : [obj]
          for (const item of objs) {
            const delta = item?.choices?.[0]?.delta || {}
            const piece = delta.content ?? delta.reasoning_content ?? delta.reasoning
            const hasTool = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0
            if (!ttft && (piece || hasTool)) ttft = Date.now() - t0
            if (typeof piece === 'string') outputChars += piece.length
            const u = pickUsage(item)
            if (u) usage = u
          }
        }
      }
    }
  } catch (e: any) {
    const msg = String(e?.message || e)
    const timeout = e?.name === 'TimeoutError' || /timeout|aborted/i.test(msg)
    return emptyProbe(0, Date.now() - t0, {
      error: timeout ? '流式读取超时' : '流式连接中断', detail: msg.slice(0, 300),
      ttft_ms: ttft, output_chars: outputChars,
      prompt_tokens: usage?.prompt || 0, completion_tokens: usage?.completion || 0,
      cached_tokens: usage?.cached || 0, cached_known: !!usage?.known,
    })
  }
  const gen = Date.now() - t0
  const firstAt = ttft || gen
  const decodeMs = Math.max(1, gen - firstAt)
  return {
    ok: true, status: 200, ttft_ms: firstAt, gen_ms: gen,
    prompt_tokens: usage?.prompt || 0, completion_tokens: usage?.completion || 0,
    cached_tokens: usage?.cached || 0, cached_known: !!usage?.known,
    tps: usage && usage.completion > 0 && gen > 0 ? Number((usage.completion / (gen / 1000)).toFixed(1)) : null,
    // 纯生成速度：分母剔除首字等待（TTFT），和用户体感「刷字有多快」一致
    decode_tps: usage && usage.completion > 0 && decodeMs > 0 ? Number((usage.completion / (decodeMs / 1000)).toFixed(1)) : null,
    output_chars: outputChars, streamed: true,
  }
}

export interface SpeedtestResult extends Cfg {
  ok: boolean
  model: string
  provider: string
  thinking: string
  error?: string
  detail?: string
  ttft_ms?: number
  warm_ttft_ms?: number | null
  gen_ms?: number
  tps?: number | null
  decode_tps?: number | null
  warm_decode_tps?: number | null
  prompt_tokens?: number
  completion_tokens?: number
  cached_tokens?: number
  cache_hit_pct?: number | null
  cold_cache_pct?: number | null
  total_ms?: number
  cold?: SpeedProbe
  warm?: SpeedProbe | null
}

const THINK_LEVELS = ['auto', 'off', 'low', 'medium', 'high']

/** 测一个模型的「冷首字 / 暖首字（缓存命中）/ TPS / 缓存命中率」。 */
export async function runSpeedtest(prov: Cfg, model: string, opts: { thinking?: string; timeoutMs?: number; maxTokens?: number } = {}): Promise<SpeedtestResult> {
  const provider = String(prov?.name || prov?.id || '')
  const base = { model: String(model || ''), provider }
  try {
    chatCompletionsUrl(prov)
  } catch (e: any) {
    return { ok: false, ...base, thinking: 'auto', error: String(e?.message || e) }
  }
  if (!String(model || '').trim()) return { ok: false, ...base, thinking: 'auto', error: '没有指定模型' }
  const thinking = THINK_LEVELS.includes(String(opts.thinking || '')) ? String(opts.thinking) : 'auto'
  const timeoutMs = Math.max(5_000, Math.min(180_000, Number(opts.timeoutMs) || 60_000))
  const maxTokens = Math.max(8, Math.min(1024, Number(opts.maxTokens) || 256))
  // 每次测速换一个随机尾标：保证第 1 次是冷请求（不会命中上一次测速的缓存），第 2 次前缀逐字相同必命中
  const nonce = randomBytes(6).toString('hex')
  const messages = [
    { role: 'system', content: `${fillerText()}\n本次测速唯一标识（让首次请求绕过历史缓存）：${nonce}` },
    // 让模型稳定输出 ~120 token（1..60），比只回 ok 的 2 个 token 更能测出真实生成速度
    { role: 'user', content: '请输出从 1 到 60 的整数，用空格分隔，只输出这些数字，不要解释。' },
  ]
  const payload: Cfg = {
    model,
    messages,
    stream: true,
    ...(providerProtocol(prov) === 'anthropic' ? {} : { stream_options: { include_usage: true } }),
    max_tokens: maxTokens,
    __thinkLevel: thinking,
  }
  const tAll = Date.now()
  const cold = await streamOnce(prov, model, { ...payload }, timeoutMs)
  if (!cold.ok) {
    return {
      ok: false, ...base, thinking, stage: 'cold',
      error: cold.error || '测速失败', detail: cold.detail,
      ms: Date.now() - tAll, cold,
    }
  }
  const warm = await streamOnce(prov, model, { ...payload }, timeoutMs)
  const pct = (cached: number, prompt: number, known: boolean): number | null =>
    known && prompt > 0 ? Math.round((Math.min(cached, prompt) / prompt) * 1000) / 10 : null
  return {
    ok: true, ...base, thinking,
    ttft_ms: cold.ttft_ms,
    warm_ttft_ms: warm.ok ? warm.ttft_ms : null,
    gen_ms: cold.gen_ms,
    tps: cold.tps,
    decode_tps: cold.decode_tps,
    warm_decode_tps: warm.ok ? warm.decode_tps : null,
    prompt_tokens: cold.prompt_tokens || warm.prompt_tokens,
    completion_tokens: cold.completion_tokens,
    cached_tokens: warm.ok ? warm.cached_tokens : 0,
    cache_hit_pct: warm.ok ? pct(warm.cached_tokens, warm.prompt_tokens, warm.cached_known) : null,
    cold_cache_pct: pct(cold.cached_tokens, cold.prompt_tokens, cold.cached_known),
    total_ms: Date.now() - tAll,
    warm_ok: warm.ok,
    warm_error: warm.ok ? undefined : (warm.error || '暖请求失败'),
    streamed: cold.streamed,
    cold,
    warm,
  }
}
