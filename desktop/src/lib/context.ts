/** 上下文用量估算。
 *
 *  不依赖上游返回 usage（很多中转站不返回），用字符类别粗估：
 *  中日韩文字 ≈ 0.75 token/字，其余字符 ≈ 1 token/3.6 字符（偏保守）。
 *  单条消息再按 4 token 的格式开销计，图片按 850 token 估。
 */
import type { Msg } from './state'

const CJK = /[\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/

export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (CJK.test(ch)) cjk++
    else other++
  }
  return Math.ceil(cjk * 0.75 + other / 3.6)
}

export function messagesTokens(messages: Msg[], systemPrompt = ''): number {
  let total = systemPrompt ? estimateTokens(systemPrompt) + 8 : 0
  for (const m of messages) {
    total += 4
    total += estimateTokens(m.content || '')
    if (m.images?.length) total += m.images.length * 850
  }
  return total
}

/** 完整上下文窗口本地兜底估算：除对话正文外，工具结果/命令输出/参数、思考链与当前流式尾巴也会回传给模型，必须计入。
 *  服务端下发 ctxPrompt / last_prompt（含工具 schema 与系统提示）时优先用服务端值，本函数只在尚未收到服务端口径前兜底。 */
export function fullContextTokens(messages: Msg[], systemPrompt = '', liveReasoning = '', liveText = ''): number {
  let total = systemPrompt ? estimateTokens(systemPrompt) + 8 : 0
  for (const m of messages) {
    total += 4 + estimateTokens(m.content || '')
    if (m.images?.length) total += m.images.length * 850
    for (const a of m.activity || []) {
      total += 6 + estimateTokens(a.out || '') + estimateTokens(a.cmd || '') + estimateTokens(a.label || '')
    }
    if (m.reasoning) total += estimateTokens(m.reasoning)
    else if (m.thinkSegs?.length) {
      for (const s of m.thinkSegs) if (!s.commentary && s.text) total += estimateTokens(s.text)
    }
  }
  total += estimateTokens(liveReasoning) + estimateTokens(liveText)
  return total
}

/** 12345 → 12.3k */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M'
  if (n >= 1000) return (n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '') + 'k'
  return String(n)
}
