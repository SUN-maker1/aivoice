// CU 快速决策模型（移植 freefall 的 fast decision model 分层）：
// 大模型只做规划；「做完了吗 / 到目标页了吗 / 这动作有风险吗」这类有界判断全部走这里——
// 每次只带几十~几百 token 的局部上下文（UIA 控件文本 + 可选单帧），回答强制 JSON，
// 不烧完整对话窗口。绝不把 realtime 专用模型拿到 /chat/completions 上调用。
import { loadConfig, type ConfigStore } from '../../config.js'
import { providerForModel, modelCanSee, thinkingParams } from '../../llm.js'
import { registerProviderRequest, providerReqKey, providerSlotWait, providerRpm, isQuotaExhausted } from '../../failover.js'

function isDecideQuotaError(msg: string): boolean {
  const s = String(msg || '')
  return isQuotaExhausted(0, s) || /上游返回 402\b|余额不足|额度不足|insufficient[_ ]?(?:quota|balance)|预扣费/i.test(s)
}
import { llmOnce, type Msg } from './llmonce.js'
import { recordLatency } from '../tools/cuLatency.js'
import { pickLocateModel, pickAltLocateModel } from '../tools/cuVisionLocate.js'
type Cfg = Record<string, any>

export interface CuDecideInput {
  /** 要判定的条件（自然语言，如「出现登录成功字样」「发送按钮变灰」） */
  question: string
  /** 观察到的窗口 UIA 控件文本（文本模型也能判，主要判据通道） */
  contextText?: string
  /** 可选：当前画面帧（视觉模型时作为辅助判据） */
  imageUrl?: string
  timeoutMs?: number
  /** 显式指定优先判定模型（如非 RT 完成核验用主模型自己判）；失败时最多再回退一次备选视觉模型 */
  model?: string
}

export interface CuDecideAnswer {
  yes: boolean
  confidence: 'high' | 'low'
  reason: string
  /** 本次判定消耗（prompt/completion token），供调用方落 usage_log */
  usage?: { prompt: number; completion: number; cached: number }
  /** 实际使用的判定模型与运营商（可能是 cu_aux_model，而非主模型）——调用方记账/统计必须用它 */
  model?: string
  provider?: string
  error?: string
  /** 模型是否显式输出了 confidence 字段（缺省 confidence='low' 仅为兼容旧接口，业务判断用 isDecideConfirmed） */
  confidenceSpecified?: boolean
}

/** 选出本次判定实际会用的非 realtime 模型：优先 cu_aux_model/vision_model/非 realtime 主模型；
 *  主模型是 realtime 时回落与视觉定位相同的非 realtime VL 候选（绝不返回 null 让核验全假阴性）。 */
export function pickCuDecideModel(cfg: Cfg, needVision = true): { model: string; prov: Cfg | null } | null {
  const candidates = [cfg.cu_aux_model, cfg.vision_model, cfg.model]
    .map((m) => String(m || '').trim())
    .filter((m) => m && !/realtime/i.test(m))
  for (const model of [...new Set(candidates)]) {
    const prov = providerForModel(cfg, model) || null
    if (!prov) continue
    if (needVision && !modelCanSee(cfg, model)) continue
    return { model, prov }
  }
  if (needVision) {
    const fb = pickLocateModel(cfg)
    if (fb) return { model: fb.model, prov: fb.prov }
  }
  return null
}

const DECIDE_SYSTEM = `你是桌面自动化流程里的快速判定器。给定一个判定条件和当前屏幕的文字/画面证据，判断条件是否已经满足。
只输出一个 JSON 对象，禁止输出任何其他文字：{"yes": true或false, "confidence": "high"或"low", "reason": "不超过16字的简短判据"}
禁止分析过程、不要复述证据、reason 越短越好，直接给 JSON。判据要充分：yes=true 必须能在给定证据里指出依据；证据不足或不确定时 yes=false 且 confidence="low"。`

/** 从模型输出里稳健抽取 {"yes":...} JSON（弱模型可能包一层废话；输出被 max_tokens 截断时靠正则取回 yes/confidence） */
export function parseDecideJson(text: string): CuDecideAnswer | null {
  const t = String(text || '').trim()
  if (!t) return null
  const m = /\{[\s\S]*\}/.exec(t)
  if (m) {
    try {
      const j = JSON.parse(m[0])
      return {
        yes: j.yes === true || j.yes === 'true',
        confidence: j.confidence === 'high' ? 'high' : 'low',
        reason: String(j.reason || '').slice(0, 80),
        confidenceSpecified: typeof j.confidence === 'string' && j.confidence.length > 0,
      }
    } catch { /* 截断/残缺 JSON → 走正则兜底 */ }
  }
  const y = /"yes"\s*:\s*(true|false)/i.exec(t)
  if (!y) return null
  const c = /"confidence"\s*:\s*"(high|low)"/i.exec(t)
  const r = /"reason"\s*:\s*"([^"]{0,120})?/.exec(t)
  return {
    yes: y[1]!.toLowerCase() === 'true',
    confidence: c && /^high$/i.test(c[1]!) ? 'high' : 'low',
    reason: r && r[1] ? r[1].slice(0, 80) : '',
    confidenceSpecified: !!(c && c[1]),
  }
}

/** 业务采信口径：明确 yes 且（confidence=high 或模型未显式写 confidence）；显式 low confidence 保持保守 */
export function isDecideConfirmed(ans: CuDecideAnswer | null | undefined): boolean {
  if (!ans || ans.error || !ans.yes) return false
  return ans.confidence === 'high' || ans.confidenceSpecified === false
}

/**
 * 一次有界判定。失败（无模型/上游错/非 JSON/限流）返回带 error 的保守答案（yes=false）。
 * 429/超时/5xx 绝不立即重发翻倍放大限流；仅对「参数不被支持(400)」和「返回非 JSON」各做一次快速纠正。
 */
async function cuDecideSingle(store: ConfigStore, input: CuDecideInput, modelOverride?: string, provOverride?: Cfg | null): Promise<CuDecideAnswer> {
  const fallback: CuDecideAnswer = { yes: false, confidence: 'low', reason: '', error: '' }
  const cfg = loadConfig(store)
  const ctxText = String(input.contextText || '').trim()
  const reqImg = String(input.imageUrl || '')
  const picked = modelOverride ? null : pickCuDecideModel(cfg, reqImg ? true : false)
  const model = String(modelOverride || picked?.model || '').trim()
  const prov = modelOverride ? (provOverride || providerForModel(cfg, model) || null) : (picked?.prov || null)
  const who = { model, provider: String(prov?.name || prov?.id || '') }
  if (!model || !prov) {
    fallback.error = model ? `没有运营商配置了模型 ${model}` : '没有可用的非 realtime 判定模型'
    return fallback
  }
  const t0 = Date.now()
  const canSee = modelCanSee(cfg, model)
  const visionUrl = reqImg && canSee ? reqImg : ''
  if (reqImg && !canSee) {
    fallback.error = `判定模型 ${model} 不支持看图，且无可用的视觉辅助模型`
    fallback.model = model
    fallback.provider = who.provider
    return fallback
  }
  const userContent: any = visionUrl
    ? [
        { type: 'text', text: `判定条件：${String(input.question || '').trim()}\n${ctxText ? '当前界面控件证据：\n' + ctxText.slice(0, 3000) : '当前界面控件证据：（无标准控件文本，只能依据画面判断）'}` },
        { type: 'image_url', image_url: { url: visionUrl } },
      ]
    : `判定条件：${String(input.question || '').trim()}\n${ctxText ? '当前界面控件证据：\n' + ctxText.slice(0, 3000) : '当前界面控件证据：（未取得控件文本，无法判断，请回答 confidence=low）'}`
  const msgs: Msg[] = [
    { role: 'system', content: DECIDE_SYSTEM },
    { role: 'user', content: userContent },
  ]
  const thinkOff = thinkingParams(model, 'off')
  const hasThinkOff = !!thinkOff && Object.keys(thinkOff).length > 0
  const canDisableThinking = hasThinkOff && !/sensenova|sense-nova/i.test(model)

  const ask = async (maxTokens: number, withThinkOff: boolean, withJsonFormat: boolean): Promise<{ text: string | null; err: string }> => {
    const provKey = providerReqKey(prov, model)
    if (providerSlotWait(provKey, providerRpm(prov)) > 0) return { text: null, err: 'rate_limited: 判定模型运营商 RPM 窗口已满' }
    registerProviderRequest(provKey)
    let callErr = ''
    const extraBody: Cfg = { ...(withThinkOff && hasThinkOff ? thinkOff : {}), ...(withThinkOff ? { temperature: 0 } : {}), ...(withJsonFormat ? { response_format: { type: 'json_object' } } : {}) }
    let track: CuDecideAnswer['usage']
    const text = await llmOnce(store, cfg, msgs, {
      model, provider: prov || undefined, maxTokens, timeoutMs: input.timeoutMs ?? 20_000,
      onUsage: (u) => { track = { prompt: u.prompt, completion: u.completion, cached: u.cached } },
      onError: (m) => { callErr = m },
      ...(Object.keys(extraBody).length ? { extraBody } : {}),
    })
    if (track) usage = { prompt: (usage?.prompt || 0) + track.prompt, completion: (usage?.completion || 0) + track.completion, cached: (usage?.cached || 0) + track.cached }
    return { text, err: callErr }
  }

  let usage: CuDecideAnswer['usage']
  const firstCap = canDisableThinking ? 96 : 500
  let r = await ask(firstCap, true, true)
  const quotaAbort = r.text === null && isDecideQuotaError(r.err)
  if (!quotaAbort && r.text === null && /400|参数|param|invalid|unknown|unsupported|not allowed|response_format|temperature/i.test(r.err) && !/image|图片|vision/i.test(r.err)) {
    // 400 多为网关不支持 response_format/temperature：保留关思考参数（勿把 enable_thinking:false 一并删掉诱发长思考），非思考模型再关 thinkOff
    r = await ask(firstCap, true, false)
    if (r.text === null && hasThinkOff && /400|参数|param|invalid|unknown|unsupported|thinking|reasoning|enable_thinking/i.test(r.err) && !/image|图片|vision/i.test(r.err)) {
      r = await ask(firstCap, false, false)
    }
  }
  let ans = parseDecideJson(r.text || '')
  if (!ans && r.text !== null) {
    // 模型给了 200 正文但不是 JSON：仅对非 JSON 输出放宽 token 预算再试一次
    const r2 = await ask(300, canDisableThinking, true)
    if (r2.text !== null) {
      const a2 = parseDecideJson(r2.text)
      if (a2) { ans = a2; r.err = '' }
    } else if (r2.err) {
      r.err = r2.err
    }
  }
  const elapsed = Date.now() - t0
  if (!ans) {
    fallback.error = r.text ? '决策模型输出非 JSON' : (r.err.startsWith('rate_limited') ? r.err : (r.err ? `决策模型调用失败：${r.err.slice(0, 100)}` : '决策模型调用失败'))
    fallback.usage = usage
    fallback.model = who.model
    fallback.provider = who.provider
    recordLatency({ kind: 'cu_decide', action: 'decide', elapsed_ms: elapsed, ok: false, model: who.model, note: fallback.error.slice(0, 120) })
    return fallback
  }
  ans.usage = usage
  ans.model = who.model
  ans.provider = who.provider
  recordLatency({
    kind: 'cu_decide', action: 'decide', elapsed_ms: elapsed, ok: true, model: who.model,
    prompt: usage?.prompt ?? 0, completion: usage?.completion ?? 0, note: `${ans.yes ? 'yes' : 'no'}/${ans.confidence}`,
  })
  return ans
}

export async function cuDecide(store: ConfigStore, input: CuDecideInput): Promise<CuDecideAnswer> {
  const cfg = loadConfig(store)
  const firstModel = String(input.model || pickCuDecideModel(cfg, input.imageUrl ? true : false)?.model || '').trim()
  if (!firstModel) return cuDecideSingle(store, input)
  const first = await cuDecideSingle(store, input, firstModel)
  if (!first.error || isDecideQuotaError(first.error)) return first
  // 首选失败（典型：辅助模型 qwen3.5-flash 等不接受图片输入、超时或限流）→ 换下一个真视觉模型最多再试一次，不直接 fail-open 放行
  const alt = pickAltLocateModel(cfg, firstModel)
  if (!alt || alt.model === firstModel) return first
  const second = await cuDecideSingle(store, input, alt.model, alt.prov)
  if (first.usage) {
    second.usage = {
      prompt: first.usage.prompt + (second.usage?.prompt || 0),
      completion: first.usage.completion + (second.usage?.completion || 0),
      cached: (first.usage.cached || 0) + (second.usage?.cached || 0),
    }
  }
  return second
}
