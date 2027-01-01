// chat.ts 拆分出的自动压缩与上下文预算辅助（对齐 Claude Code / Gemini CLI）。
import { createHash } from 'node:crypto'
import type { ConfigStore } from '../../config.js'
import { chatCompletionsUrl, llmHeaders, providerModelMeta } from '../../config.js'
import { llmOnceDetailed } from '../llm/llmonce.js'
import { estTokens, estimateCost, inferCtx, providerForModel, usageOf } from '../../llm.js'
import { buildThinkingWire } from '../llm/thinkingWire.js'
import { buildChatRequestBody, parseNonStreamChatResponse } from '../llm/transport.js'
import { clipHeadTail, serializeForSummary, shrinkMessagesToTokenBudget } from './longtask.js'
import { KIMI_COMPACT_SYSTEM_PROMPT, SUMMARY_SHRINK_RATIOS, sliceHistoryForShrink, classifySummaryAttempt, type SummaryVerdictKind } from './compactionPlan.js'
import { DEFAULT_CTX, type Cfg, type ChatStores } from './chatShared.js'

export const HISTORY_TOKEN_CAP = 24000 // main.py:8019 硬上限（无摘要时的兑底档）
// —— 自动 compaction（对齐 Claude Code / Gemini CLI 的上下文压缩）——
// 历史超预算时不再直接丢弃：被裁出的早期历史压成结构化摘要放进系统前缀，任务不断线；
// 有摘要时原文预算升到可用窗口的 65%（上限 80k），模型能看到多得多的近期上下文。
export const SUMMARY_BUDGET_CAP = 80_000  // 摘要模式下原文历史预算上限
export const SUMMARY_MIN_TOKENS = 3000    // 被裁历史少于这个 token 不调 LLM（不值得，轻量拼接即可）
export const SUMMARY_INPUT_CHARS = 48_000 // 喂给摘要模型的输入截断
export const SUMMARY_REFRESH_MIN = 8_000  // 被裁历史增长超过这么多 token 才重新调 LLM 摘要（省成本 + 缓存前缀少失效）
// —— 自动 compaction 辅助 ——
/** 消息文本抽取（多模态 content 数组取 text 块，图片记占位符）。 */
export function contentText(m: any): string {
  const c = m?.content
  if (Array.isArray(c)) {
    return c
      .map((p: any) => (p?.type === 'text' ? String(p.text || '') : p?.type === 'image_url' ? '[图片]' : ''))
      .filter(Boolean)
      .join('\n')
  }
  return String(c || '')
}

/** 被裁历史序列化（旧→新，含工具轨迹），喂给摘要模型。 */
export function droppedText(dropped: any[]): string {
  return serializeForSummary(dropped)
}

/** 零成本轻量摘要兑底：每条截 200 字拼接，总长 4000 字符封顶。 */
export function digestLite(dropped: any[]): string {
  const parts: string[] = []
  for (const m of dropped) {
    const c = contentText(m).replace(/\s+/g, ' ').trim()
    const act = Array.isArray(m?.activity)
      ? m.activity.slice(-4).map((a: any) => `工具:${String(a.label || '').slice(0, 60)}${a.cmd ? '(' + String(a.cmd).slice(0, 80) + ')' : ''}`).join('；')
      : ''
    const line = `${m.role}: ${c.slice(0, 360)}${act ? ' | ' + act : ''}`
    if (line.length > `${m.role}: `.length + 3) parts.push(line)
  }
  const txt = parts.join('\n').slice(0, 3900)
  return txt ? `（早期对话要点·轻量压缩）\n${txt}` : ''
}

/** 单轮内紧急瘦身（Codex context_length_exceeded 兜底）：保住系统前缀、最近用户指令与最近 1~2 条折叠工具结果，
 *  裁剪点落在非 tool 消息上，绝不留下孤立 tool_call_id 引发二次 400。 */
export function emergencyShrinkMessages(msgs: any[]): any[] {
  return shrinkMessagesToTokenBudget(msgs, 2400, messageTokens).messages
}

/** 摘要模型选择：config.summary_model 可指定小模型专做压缩摘要（Codex compact_model_fallback 对齐），
 *  配置无效或缺省时回落主模型。 */
export function pickSummaryTarget(cfg: Cfg, chatCfg: Cfg, modelName: string): { cfg: Cfg; model: string } {
  const sm = String(cfg.summary_model || '').trim()
  if (sm && sm !== modelName) {
    const pc = providerForModel(cfg, sm)
    if (pc) return { cfg: pc, model: sm }
  }
  return { cfg: chatCfg, model: modelName }
}

/** 回合末压缩（对齐 Codex model_post_turn_compact_threshold_percent）：回答已交付、连接还热，
 *  用「本轮历史 + 刚交出的正文」预演下一轮的预算裁剪——有裁剪且值得调 LLM 时后台预生成摘要，
 *  下一个回合开头命中 memo 复用，用户提问零等待。任何失败静默吞掉，绝不影响主流程。 */
export async function precompactNextTurn(args: { convId: string; valid: any[]; finalText: string; chatCfg: Cfg; modelName: string; stores: ChatStores; cfg: Cfg }): Promise<void> {
  try {
    const { convId, valid, finalText, chatCfg, modelName, stores, cfg } = args
    const hist = [...valid]
    if (finalText.trim()) hist.push({ role: 'assistant', content: finalText })
    const ctxTokens = (providerModelMeta(chatCfg)[modelName] || {}).ctx || inferCtx(modelName) || DEFAULT_CTX
    const usable = Math.max(8000, ctxTokens - 16384 - 22000)
    const budgetWide = historyBudget(usable, true)
    const keptRev: any[] = []
    let acc = 0
    for (const item of [...hist].reverse()) {
      const t = estTokens(item.content)
      if (keptRev.length && acc + t > budgetWide) break
      keptRev.push(item)
      acc += t
    }
    const dropped = hist.slice(0, hist.length - keptRev.length)
    if (!dropped.length) return
    const digestInput = droppedText(dropped)
    const digestTokens = estTokens(digestInput)
    if (digestTokens < SUMMARY_MIN_TOKENS) return
    // 现有 memo 还新鲜（增量未到刷新线）就不重复调
    const memo = COMPACT_MEMO.get(convId)
    if (memo && memo.summary && digestTokens >= memo.droppedTokens && digestTokens - memo.droppedTokens < SUMMARY_REFRESH_MIN) return
    const md5 = createHash('md5').update(`${convId}|${digestInput}`).digest('hex')
    const cached = stores.sessions.summaryGet(convId, md5)
    if (cached) {
      COMPACT_MEMO.set(convId, { md5, droppedTokens: digestTokens, droppedCount: dropped.length, summary: cached })
      return
    }
    const target = pickSummaryTarget(cfg, chatCfg, modelName)
    const r = await generateSummary(target.cfg, target.model, dropped, stores.cfg)
    if (!r || !r.text) return
    const summaryText = r.text.slice(0, 4000)
    stores.sessions.summarySave(convId, md5, summaryText)
    COMPACT_MEMO.set(convId, { md5, droppedTokens: digestTokens, droppedCount: dropped.length, summary: summaryText })
    const u = r.usage
    if (u && (u.prompt || u.completion)) {
      const [scost] = estimateCost(cfg, target.model, u.prompt, u.completion, u.cached, String(target.cfg.id || target.cfg.name || ''))
      stores.sessions.logUsage({
        ts: Date.now() / 1000,
        provider: String(target.cfg.name || target.cfg.id || ''),
        model: target.model,
        prompt: u.prompt, completion: u.completion, cached: u.cached,
        cost: scost, rounds: 0, conv_id: convId, kind: 'summary',
      })
    }
  } catch {
    /* 后台优化失败就算了 */
  }
}

/** 用当前会话模型生成结构化摘要。任何失败返回 null（调用方降级到轻量拼接），绝不让对话失败。 */
/** Kimi Code 式摘要生成：五类交接提示 + [1.0,0.7,0.5,0.35] 按消息段收缩重试（最多 4 次调用）+
 *  截断(length/半句)/空/过短分类处理；额度失败立即返回 quotaError 由调用方停止整个回合。 */
export async function generateSummary(
  chatCfg: Cfg,
  model: string,
  input: string | any[],
  store?: ConfigStore,
  extra: { goalHint?: string; verificationNote?: string; signal?: AbortSignal } = {},
): Promise<{ text: string; usage: { prompt: number; completion: number; cached: number } | null; quotaError?: string; attempts?: number } | null> {
  const usageAcc = { prompt: 0, completion: 0, cached: 0 }
  const onUsage = (u: { prompt: number; completion: number; cached: number }) => {
    usageAcc.prompt += u.prompt
    usageAcc.completion += u.completion
    usageAcc.cached += u.cached
  }
  const usageObj = () => (usageAcc.prompt || usageAcc.completion ? { ...usageAcc } : null)
  const wire = buildThinkingWire(chatCfg, model, 'low')
  let prevKind: SummaryVerdictKind | '' = ''

  for (let ai = 0; ai < SUMMARY_SHRINK_RATIOS.length; ai++) {
    const ratio = SUMMARY_SHRINK_RATIOS[ai]!
    const slice = sliceHistoryForShrink(input, ratio)
    const rawBody = typeof slice === 'string' ? slice : droppedText(slice)
    const charCap = Math.floor(SUMMARY_INPUT_CHARS * (ai === 0 ? 1 : Math.max(0.3, ratio)))
    const clipped = clipHeadTail(rawBody, Math.max(4000, charCap))
    const goalBlock = extra.goalHint ? `\n\n【本轮用户目标参考（仅供判断重要性，原话目标会在交接尾部另附）】\n${extra.goalHint}` : ''
    const verifyBlock = extra.verificationNote ? `\n\n【验证状态真值参考】\n${extra.verificationNote}` : ''
    const retryNote = prevKind === 'truncated'
      ? '\n\n（重要：上一次摘要输出被长度截断，本次请务必精炼，全文严格控制在 800 字以内，五节先写全再补细节。）'
      : prevKind === 'short'
        ? '\n\n（注意：上一次摘要过短丢失了关键细节，请补全精确文件路径、命令、报错原文与下一步。）'
        : ''
    const messages: any[] = [
      { role: 'system', content: KIMI_COMPACT_SYSTEM_PROMPT },
      { role: 'user', content: `【对话与工具历史（旧→新）】\n${clipped}${goalBlock}${verifyBlock}${retryNote}` },
    ]
    // 第 1 次沿用模型 low 思考编码；失败后一律去掉思考参数直接要正文（防思考吃光预算）
    const extraBody: Cfg = ai === 0 ? { temperature: 0.2, ...wire.params } : { temperature: 0.2 }
    const maxTokens = ai === 0 ? Math.max(4600, wire.minMaxTokens || 0) : 4200

    try {
      if (store) {
        const r = await llmOnceDetailed(store, chatCfg, messages, {
          model,
          provider: chatCfg,
          maxTokens,
          timeoutMs: 45_000,
          extraBody,
          onUsage,
          signal: extra.signal,
        })
        const verdict = classifySummaryAttempt({ status: r.status, error: r.error, text: r.text, finishReason: r.finishReason, inputChars: clipped.length })
        if (verdict.kind === 'quota') return { text: '', usage: usageObj(), quotaError: verdict.detail, attempts: ai + 1 }
        if (verdict.kind === 'ok') return { text: String(r.text).trim().slice(0, 4000), usage: usageObj(), attempts: ai + 1 }
        // 5xx / 429 / 网络错误重试缩小输入也没用，立即返回交给调用方降级收缩，避免 4×45s 白等
        if (verdict.kind === 'http') {
          const st = Number(r.status || 0)
          if (st === 0 || st === 429 || st >= 500) return { text: '', usage: usageObj(), attempts: ai + 1 }
        }
        prevKind = verdict.kind
        continue
      }
      // 无 store 的旧单测直调路径
      const body = buildChatRequestBody(chatCfg, model, { model, stream: false, max_tokens: maxTokens, ...extraBody, messages }, { anthropicCache: false })
      const res = await fetch(chatCompletionsUrl(chatCfg), { method: 'POST', headers: llmHeaders(chatCfg, false), body: JSON.stringify(body), signal: AbortSignal.timeout(45_000) })
      const raw = await res.json().catch(() => null) as Cfg | null
      const data: Cfg | null = raw ? parseNonStreamChatResponse(chatCfg, raw) : null
      const text = String(data?.choices?.[0]?.message?.content || '').trim()
      const finishReason = String(data?.choices?.[0]?.finish_reason || '')
      const u = data ? usageOf(data) : null
      if (u) { usageAcc.prompt += u.prompt; usageAcc.completion += u.completion; usageAcc.cached += u.cached }
      const errMsg = res.ok ? '' : `HTTP ${res.status}`
      const verdict = classifySummaryAttempt({ status: res.status, error: errMsg, text: text || null, finishReason, inputChars: clipped.length })
      if (verdict.kind === 'quota') return { text: '', usage: usageObj(), quotaError: verdict.detail, attempts: ai + 1 }
      if (verdict.kind === 'ok') return { text: text.slice(0, 4000), usage: usageObj(), attempts: ai + 1 }
      if (verdict.kind === 'http' && (res.status === 429 || res.status >= 500)) return { text: '', usage: usageObj(), attempts: ai + 1 }
      prevKind = verdict.kind
    } catch (e: any) {
      void e
      return { text: '', usage: usageObj(), attempts: ai + 1 }
    }
  }
  // 4 次收缩重试全败也带回已累计的真实 token 用量，避免失败摘要重试在 usage_log / 本轮成本里漏记。
  return { text: '', usage: usageObj(), attempts: SUMMARY_SHRINK_RATIOS.length }
}

/** 含 tool_calls 参数的消息 token 估算：写文件/长命令参数都在 tool_calls 里，只算 content 会漏掉大头 */
export function messageTokens(m: any): number {
  if (!m || typeof m !== 'object') return 0
  const content = typeof m.content === 'string'
    ? estTokens(m.content)
    : estTokens(m.content)
  const tc = Array.isArray(m.tool_calls) && m.tool_calls.length ? estTokens(JSON.stringify(m.tool_calls)) : 0
  return content + tc
}

export function estimateOpenAiRequestTokens(messages: any[], tools?: any): number {
  let n = 0
  for (const m of messages || []) n += messageTokens(m)
  if (Array.isArray(tools) && tools.length) n += estTokens(JSON.stringify(tools))
  return Math.max(0, n)
}

/** 严格判定「工具能力本身不被上游支持」的 400：禁止裸匹配 invalid_request / unsupported 误删工具 */
export function isToolsUnsupportedError(status: number, detail: string): boolean {
  if (status !== 400) return false
  const s = String(detail || '')
  if (!s) return false
  if (/prompt_cache_key|cache_control|stream_options|include_usage|max_tokens|max_completion_tokens|temperature|reasoning_effort|thinking|enable_thinking|response_format|image_url|image content|tool[_ ]?choice/i.test(s)) return false
  return /\btools?\b[^.;。\n]{0,50}(?:not supported|unsupported|not allowed|unavailable|disabled|invalid)|(?:does not|do not|doesn't|not)\s+support\s+(?:tool|tools|function calling|functions)|(?:unsupported|invalid)\s+(?:tools?|tool\s+schema|tool\s+use)|tool[_ ]?choice\s+(?:is\s+)?not\s+supported|function[_ ]calling\s+(?:is\s+)?not\s+supported|no endpoints?\s+found\s+that\s+support\s+tool|不支持工具|不支持函数调用|工具调用不支持|工具参数(?:非法|无效)|tools?\s*参数不支持/i.test(s)
}

export function isContextWindowError(status: number, detail: string): boolean {
  if (status !== 400 && status !== 413) return false
  const s = String(detail || '')
  return /context_length_exceeded|context\s+(?:length|window|limit)|maximum\s+context|prompt\s+is\s+too\s+long|input\s+(?:is\s+)?too\s+long|too\s+many\s+(?:input\s+)?tokens|max_context_tokens|exceed\w*\s+(?:the\s+)?(?:model'?s?\s+)?context|context\w*[^.\n]{0,24}exceed|上下文.{0,10}(?:超限|超长|过长|上限)|超出.{0,6}上下文|超过.{0,6}上下文/i.test(s)
}

// 跨用户消息的摘要备忘（进程内）：被裁集合增长不大时复用旧摘要——省一次 LLM 调用，也让缓存前缀更稳定。
export const COMPACT_MEMO = new Map<string, { md5: string; droppedTokens: number; droppedCount: number; summary: string }>()

/** 历史预算（纯函数，供测试）：摘要档 = max(24k, min(usable*65%, 80k))；兑底档 = max(4k, min(usable*40%, 24k))。 */
export function historyBudget(usable: number, withSummary: boolean): number {
  return withSummary
    ? Math.max(24000, Math.min(Math.floor(usable * 0.65), SUMMARY_BUDGET_CAP))
    : Math.max(4000, Math.min(Math.floor(usable * 0.4), HISTORY_TOKEN_CAP))
}

/** 工具调用签名（纯函数，供测试）：名字 + 排序后的参数。自由文本字段不参与，避免模型改措辞就制造「新探索」。 */
export function toolSignature(name: string, args: any): string {
  const a = args && typeof args === 'object' ? args : {}
  const SKIP = new Set(['note', 'reason', 'why', 'hint', 'description', 'comment', 'context'])
  const norm = Object.keys(a)
    .sort()
    .filter((k) => !SKIP.has(k))
    .map((k) => `${k}=${JSON.stringify(a[k] ?? null)}`)
    .join('&')
  return `${name}|${norm}`
}

// 工具/温度等可变请求字段的键（failover 换模型时先清掉旧的思考参数再注入新的）
