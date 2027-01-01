// Kimi Code 式 compaction 纯规划层：
// - 触发阈值（compactionTriggerRatio + reservedContextSize，used + reserved >= max 提前触发）
// - [1.0, 0.7, 0.5, 0.35] 三档以上收缩比例
// - Kimi 五类交接摘要提示词（语言一致 / 自足 / 不确定性诚实）
// - 空摘要 / 过短 / 截断 / HTTP / 额度失败分类判定
// - 完整消息组切分（保留最近完整工具组、被裁组不产生孤儿 tool 或悬空 tool_calls）
import { createHash } from 'node:crypto'
import { isQuotaExhausted } from '../../failover.js'

export const SUMMARY_SHRINK_RATIOS = [1, 0.7, 0.5, 0.35] as const
export const DEFAULT_COMPACT_TRIGGER_RATIO = 0.82
export const DEFAULT_RESERVED_CONTEXT = 50_000
/** 上游自报 1M 等大窗口时，轮内压缩/折叠工作窗口默认封顶 24 万（小窗口模型不受影响，显式传 maxTriggerTokens 可覆盖）。 */
export const DEFAULT_MAX_COMPACT_TRIGGER = 240_000

/** Kimi compaction-instruction 五类内容（已按本仓库工程约定中文化；保持五类结构不变） */
export const KIMI_COMPACT_SYSTEM_PROMPT = [
  '你是会话交接压缩器（对齐 Kimi Code compaction-instruction）。把被移出上下文的早期对话与工具轨迹压缩成一份「新会话只看这份摘要就能无缝接着干活」的自足交接文档。',
  '硬性要求：',
  '1. 语言与原始对话一致（默认中文）；全文不超过 3000 字，只留对继续任务有用的事实，绝不复述寒暄、客套与过程旁白。',
  '2. 按以下五节输出（某节确实无内容才跳过）：',
  '   【最新意图】用户当前最明确的目标与最新追加要求（保留原话关键约束）。',
  '   【生效约束】分「已确认/已决约束」与「未决/待用户拍板事项」两小类，严禁把建议或猜测写成已定决策。',
  '   【高保真记录】改动文件的精确路径与要点、执行过的确切命令与退出码/关键返回值、报错原文（保留关键报错文本不泛化）、不可重复执行的危险动作与幂等注意事项。',
  '   【未知缺口】尚未验证的假设、缺失的信息、不确定之处明确标注「未确认」，禁止把不确定的事写成已发生事实。',
  '   【前进计划】具体到文件路径与命令的下一步动作顺序。',
  '3. 路径、行号、参数、URL、错误码、命令原文等高保真细节必须准确保留，不要改写成模糊描述。',
].join('\n')

export function computeCompactThresholds(
  ctxTokens: number,
  opts: { triggerRatio?: unknown; reservedTokens?: unknown; maxTriggerTokens?: unknown } = {},
): { triggerAt: number; reservedTokens: number; ratio: number } {
  const ctx = Math.max(8000, Math.trunc(Number(ctxTokens) || 128_000))
  const rRaw = Number(opts.triggerRatio)
  const ratio = Number.isFinite(rRaw) && rRaw >= 0.5 && rRaw <= 0.92 ? rRaw : DEFAULT_COMPACT_TRIGGER_RATIO
  const rsvRaw = Math.trunc(Number(opts.reservedTokens))
  const reservedTokens = Number.isFinite(rsvRaw) && rsvRaw >= 4096
    ? Math.min(Math.max(4096, rsvRaw), Math.floor(ctx * 0.6))
    : Math.min(DEFAULT_RESERVED_CONTEXT, Math.max(12_000, Math.floor(ctx * 0.2)))
  const capRaw = Math.trunc(Number(opts.maxTriggerTokens))
  const maxTrigger = Number.isFinite(capRaw) && capRaw >= 16_000 ? capRaw : DEFAULT_MAX_COMPACT_TRIGGER
  // Kimi 语义：used + reserved >= max 提前触发，同时不超过 ratio 软线与大窗口工作上限
  const triggerAt = Math.max(6000, Math.floor(Math.min(ctx * ratio, ctx - reservedTokens, maxTrigger)))
  return { triggerAt, reservedTokens, ratio }
}

/** 按收缩比例截取历史尾部（保留最新 ratio 比例消息；纯文本按尾部字符比例） */
export function sliceHistoryForShrink(messages: any[] | string, ratio: number): any[] | string {
  const r = Math.max(0.1, Math.min(1, ratio))
  if (Array.isArray(messages)) {
    if (!messages.length) return []
    const keepN = Math.max(1, Math.min(messages.length, Math.ceil(messages.length * r)))
    return messages.slice(messages.length - keepN)
  }
  const s = String(messages || '')
  if (!s.length) return ''
  return s.slice(-Math.max(1, Math.ceil(s.length * r)))
}

export type SummaryVerdictKind = 'ok' | 'quota' | 'http' | 'empty' | 'truncated' | 'short'

export function classifySummaryAttempt(args: {
  status?: number
  error?: string
  text?: string | null
  finishReason?: string
  inputChars: number
}): { kind: SummaryVerdictKind; detail: string } {
  const status = Number(args.status || 0)
  const err = String(args.error || '')
  const text = String(args.text || '').trim()
  if (isQuotaExhausted(status, err) || isQuotaExhausted(0, text)) return { kind: 'quota', detail: (err || text || '额度不足').slice(0, 240) }
  if (!text) {
    if (err) return { kind: 'http', detail: err.slice(0, 240) }
    return { kind: 'empty', detail: '模型返回空摘要' }
  }
  if (args.finishReason === 'length') return { kind: 'truncated', detail: '摘要被 max_tokens 截断（finish_reason=length）' }
  // 结尾悬在半句且没有收尾标点/括号：判定疑似截断
  const tailChar = text.slice(-1)
  if (text.length >= 500 && !/[。！？.!?\n}\]）)`'"`]/.test(tailChar) && /[，、；：,;:]/.test(tailChar)) {
    return { kind: 'truncated', detail: '摘要末尾疑似半句截断' }
  }
  // 有交接小节骨架的短摘要可接受；只有「无小节骨架且短」或极端短（<20 字）才判敷衍/过短重试
  const hasSections = /【[^】]{1,14}】/.test(text)
  if (text.length < 20 || (!hasSections && (text.length < 60 || (args.inputChars > 4000 && text.length < 120)))) {
    return { kind: 'short', detail: `摘要过短或缺交接小节（${text.length} 字），疑似敷衍/未压缩完整` }
  }
  if (/^(抱歉|对不起|我无法|我不能|sorry\b)/i.test(text) && text.length < 200) {
    return { kind: 'short', detail: '摘要为拒绝/道歉文本，非有效交接摘要' }
  }
  return { kind: 'ok', detail: '' }
}

function isToolImageUser(m: any): boolean {
  return m?.role === 'user' && Array.isArray(m.content)
    && m.content.some((p: any) => p?.type === 'text' && String(p.text || '').startsWith('【工具图片结果】'))
}

/** 把非 system 消息切为完整原子组（assistant + 连续 tool 回执；工具图片 user 消息并入前组） */
export function groupMessagesIntoTurnUnits(tailMessages: any[]): any[][] {
  const groups: any[][] = []
  for (const m of tailMessages) {
    if (!groups.length) { groups.push([m]); continue }
    const prevLast = groups[groups.length - 1]![groups[groups.length - 1]!.length - 1]
    const startsNew = m?.role === 'assistant' || (m?.role === 'user' && !(isToolImageUser(m) && prevLast?.role === 'tool'))
    if (startsNew) groups.push([m])
    else groups[groups.length - 1]!.push(m)
  }
  return groups
}

/**
 * 为轮内 LLM 压缩切分「旧待压缩段」与「保留的最近完整组」：
 * 保留尾部至多 keepRecentTokens 预算的完整组（至少保留最后一组），被裁段至少 minDropTokens 才值得调摘要模型。
 */
export function partitionForMidTurnCompact(
  messages: any[],
  opts: { keepRecentTokens: number; minDropTokens: number },
  measure: (m: any) => number,
): { dropped: any[]; kept: any[]; droppedTokens: number } | null {
  let sysN = 0
  while (sysN < messages.length && messages[sysN]?.role === 'system') sysN++
  const tail = messages.slice(sysN)
  const groups = groupMessagesIntoTurnUnits(tail)
  if (groups.length < 2) return null

  const keepGroupIdx = new Set<number>()
  let keepAcc = 0
  const maxKeep = Math.max(1000, opts.keepRecentTokens)
  for (let i = groups.length - 1; i >= 0; i--) {
    const gt = groups[i]!.reduce((n, m) => n + measure(m), 0)
    if (keepGroupIdx.size >= 1 && keepAcc + gt > maxKeep) break // 严格连续尾部，绝不跳过中间大组去捞更早的小组
    keepGroupIdx.add(i)
    keepAcc += gt
  }
  // 需要被裁组是「前缀连续段」：保留尾部连续若干组，遇到更早未保留组即停
  const dropGroups: any[][] = []
  const keepGroups: any[][] = []
  let inKeepTail = false
  for (let i = groups.length - 1; i >= 0; i--) {
    if (keepGroupIdx.has(i)) {
      inKeepTail = true
      keepGroups.unshift(groups[i]!)
    } else if (inKeepTail) {
      dropGroups.unshift(groups[i]!)
    } else {
      // 被夹在保留组之间但未选中的极少见，直接并入保留尾部避免打乱顺序
      keepGroups.unshift(groups[i]!)
    }
  }
  const dropped = dropGroups.flat()
  const kept = keepGroups.flat()
  if (!dropped.length || !kept.length) return null
  if (kept[0]?.role === 'tool') return null // 绝不以孤立 tool 开头
  // 被裁段里不能留下「后半段保留组的 assistant tool_calls 前缀」——组边界已保证整组切分
  const droppedTokens = dropped.reduce((n, m) => n + measure(m), 0)
  if (droppedTokens < opts.minDropTokens) return null
  return { dropped, kept, droppedTokens }
}

export function hashTextShort(s: string): string {
  return createHash('md5').update(String(s || ''), 'utf-8').digest('hex').slice(0, 12)
}

/** Codex Thread Hint（~4KB 便签 + Notes 指针）轻量对齐：
 *  压缩后不把 3000 字摘要当唯一真相，而是给主模型一份「去哪找权威信息」的指针卡，
 *  让已确认结论/决策由主模型自己沉淀到磁盘笔记，跨多次压缩持续可读。 */
export function buildThreadHint(args: {
  goalHint?: string
  notesPath?: string
  compactCount?: number
}): string {
  const notes = String(args.notesPath || '_notes/thread.md')
  const lines = [
    '<thread_hint>',
    '【接续便签（压缩后仍有效）】',
    `- 当前目标：${String(args.goalHint || '用户本轮最初目标').slice(0, 300)}`,
    `- 自管笔记：已确认决策、已验证结论与不可重复执行的动作请追加到 ${notes}（只追加、不覆盖旧内容）；后续压缩以该笔记和磁盘代码为准，不要凭摘要猜测。`,
    args.compactCount ? `- 本会话已压缩 ${args.compactCount} 次；摘要只是线索，精确命令/报错用 ws_recall 按行号取回。` : '',
    '</thread_hint>',
  ].filter(Boolean)
  return lines.join('\n').slice(0, 4096)
}
