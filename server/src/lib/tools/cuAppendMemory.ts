// MiniSkydive 官方 SharedKVCacheMemory 的 TS 对齐移植（论文 §3.3 Compact Rolling Context + 官方 memory.py）。
// 1) Message 0 system prompt 与可选前缀钉住区永久不动；其余消息严格 user -> assistant 交替、纯尾部追加；
// 2) 窗口预算按 inputBudget = windowTokens(默认 131072, 128K) - reserveOutputTokens(默认 4096) 计算；
//    未超 evictHighRatio(0.90) 时零驱逐、零改写；超阈值后按回滞一次性成对驱逐最旧未钉住 (user,assistant) 到 evictTargetRatio(0.50)，
//    被驱逐轮次转成一条带时间戳的文本摘要 pair 插回钉住区之后（零额外 LLM 调用），摘要不含图像负载；
// 3) 不按轮数提前淘汰（官方只按 token 预算触发），支持单个 user turn 携带多张图（recall_history 历史关键帧回放）。

export interface CuMemTurn {
  role: 'user' | 'assistant'
  text: string
  imageUrl?: string
  extraImages?: string[]
  ts: number
  tag: string
  pinned?: boolean
}

export interface CuAppendMemoryOpts {
  systemPrompt: string
  windowTokens?: number
  reserveOutputTokens?: number
  evictHighRatio?: number
  evictTargetRatio?: number
  pinPrefixTokens?: number
  keepInitialFrame?: boolean
  compactEvictedSummary?: boolean
  maxSummaryChars?: number
  imageTokenEstimate?: number
  /** 兼容旧字段：默认 0（不按轮数驱逐，与官方一致）；显式传 >0 时额外按轮数上限触发一次块压缩 */
  maxTurns?: number
}

export function estimateCuTextTokens(s: string): number {
  const str = String(s || '')
  if (!str) return 0
  let cjk = 0
  for (let i = 0; i < str.length; i++) if (str.charCodeAt(i) >= 0x4e00 && str.charCodeAt(i) <= 0x9fff) cjk++
  return Math.max(1, Math.ceil(cjk * 1.2 + (str.length - cjk) / 4) + 4)
}

export function formatCuTs(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

const SUMMARY_USER_TAG = 'compaction_summary_user'
const SUMMARY_ASSISTANT_TAG = 'compaction_summary_assistant'

export class CuAppendMemory {
  readonly systemPrompt: string
  private turns: CuMemTurn[] = []
  private archivedLines: string[] = []
  private evictedTurnsTotal = 0
  private evictions = 0
  private prefixEpoch = 0
  private readonly maxTokens: number
  private readonly reserveOutputTokens: number
  private readonly evictHighRatio: number
  private readonly evictTargetRatio: number
  private readonly pinPrefixTokens: number
  private readonly keepInitialFrame: boolean
  private readonly compactEvictedSummary: boolean
  private readonly maxSummaryChars: number
  private readonly imageTokenEstimate: number
  private readonly maxTurns: number

  constructor(opts: CuAppendMemoryOpts) {
    this.systemPrompt = String(opts.systemPrompt || '')
    this.maxTokens = Math.max(8192, Number(opts.windowTokens) || 131072)
    this.reserveOutputTokens = Math.max(256, Number(opts.reserveOutputTokens ?? 4096))
    this.evictHighRatio = Math.min(0.98, Math.max(0.5, Number(opts.evictHighRatio ?? 0.9)))
    this.evictTargetRatio = Math.min(0.8, Math.max(0.2, Number(opts.evictTargetRatio ?? 0.5)))
    this.pinPrefixTokens = Math.max(0, Number(opts.pinPrefixTokens ?? 0))
    this.keepInitialFrame = opts.keepInitialFrame === true
    this.compactEvictedSummary = opts.compactEvictedSummary !== false
    this.maxSummaryChars = Math.max(400, Number(opts.maxSummaryChars) || 3200)
    this.imageTokenEstimate = Math.max(100, Number(opts.imageTokenEstimate) || 900)
    this.maxTurns = Math.max(0, Number(opts.maxTurns) || 0)
  }

  get inputBudget(): number {
    return Math.max(2048, this.maxTokens - this.reserveOutputTokens)
  }

  private turnImages(t: CuMemTurn): string[] {
    const out: string[] = []
    if (t.imageUrl) out.push(t.imageUrl)
    if (Array.isArray(t.extraImages)) out.push(...t.extraImages.filter(Boolean))
    return out
  }

  private turnTokens(t: CuMemTurn): number {
    return estimateCuTextTokens(t.text) + this.turnImages(t).length * this.imageTokenEstimate
  }

  private totalTokens(): number {
    return estimateCuTextTokens(this.systemPrompt) + this.turns.reduce((n, t) => n + this.turnTokens(t), 0)
  }

  estimatedTokens(): number {
    return this.totalTokens()
  }

  appendUser(text: string, imageUrl?: string, tag = 'user', extraImages?: string[], pinned = false): boolean {
    if (this.turns.length && this.turns[this.turns.length - 1]!.role === 'user') {
      this.turns.push({ role: 'assistant', text: '(interrupted before reply)', ts: Date.now(), tag: 'interrupted' })
    }
    const ts = Date.now()
    const raw = String(text || '')
    const stamped = raw.startsWith('[') ? raw : `[${formatCuTs(ts)}] ${raw}`
    this.turns.push({
      role: 'user', text: stamped, imageUrl: imageUrl || undefined,
      extraImages: Array.isArray(extraImages) && extraImages.length ? extraImages.slice() : undefined,
      ts, tag, pinned: pinned || undefined,
    })
    return this.maybeBlockEvict()
  }

  appendAssistant(text: string, tag = 'assistant'): void {
    this.turns.push({ role: 'assistant', text: String(text || ''), ts: Date.now(), tag })
  }

  private pinnedPrefixEndIndex(): number {
    const sysTokens = estimateCuTextTokens(this.systemPrompt)
    const pinBudget = Math.max(0, Math.min(this.pinPrefixTokens, Math.floor(this.inputBudget * 0.45)))
    let acc = sysTokens
    let idx = 0
    const maxPinIdx = Math.max(0, this.turns.length - 2)
    while (idx < maxPinIdx) {
      const t = this.turns[idx]!
      if (t.tag === SUMMARY_USER_TAG) break
      const pairLen = t.role === 'user' && idx + 1 < maxPinIdx && this.turns[idx + 1]!.role === 'assistant' ? 2 : 1
      let pairTokens = 0
      for (let k = idx; k < idx + pairLen; k++) pairTokens += this.turnTokens(this.turns[k]!)
      const explicitlyPinned = !!t.pinned && this.keepInitialFrame
      const withinPinBudget = pinBudget > 0 && acc + pairTokens <= pinBudget
      if (explicitlyPinned || withinPinBudget) {
        acc += pairTokens
        idx += pairLen
      } else {
        break
      }
    }
    return idx
  }

  private snippetOf(t: CuMemTurn): string {
    const lines = t.text.split('\n').map((ln) => ln.trim()).filter(Boolean)
      .filter((ln) => !/^(Emit the next|Return strict JSON|Completed step:|Timestamp:)/i.test(ln))
    let body = (lines.length ? lines.join(' | ') : t.text).replace(/\s+/g, ' ').trim()
    if (body.length > 160) body = `${body.slice(0, 157)}...`
    const imgs = this.turnImages(t)
    const imgTag = imgs.length > 1 ? ` [img x${imgs.length}]` : imgs.length === 1 ? ' [img]' : ''
    return `- [${formatCuTs(t.ts)}] (${t.role})${imgTag}: ${body}`
  }

  private makeSummaryPair(now = Date.now()): CuMemTurn[] {
    // 128K 标准窗口下上限即官方 3200 字符；极小窗口按目标水位比例收缩，保证摘要本身不吃掉高/低水位之间的回滞空间
    const effMaxChars = Math.min(this.maxSummaryChars, Math.max(300, Math.floor(this.inputBudget * this.evictTargetRatio * 4 * 0.12)))
    const kept: string[] = []
    let used = 0
    for (let i = this.archivedLines.length - 1; i >= 0; i--) {
      const line = this.archivedLines[i]!
      if (used + line.length + 1 > effMaxChars && kept.length) break
      kept.push(line)
      used += line.length + 1
    }
    kept.reverse()
    const text = '[ARCHIVED MEMORY SUMMARY — older middle turns compacted to preserve KV-cache window budget; full verbatim log & screenshot paths are persisted in history.txt]\n' + kept.join('\n')
    return [
      { role: 'user', text, ts: now, tag: SUMMARY_USER_TAG },
      { role: 'assistant', text: 'Acknowledged archived summary. Continuing with full awareness of earlier context and history.txt.', ts: now, tag: SUMMARY_ASSISTANT_TAG },
    ]
  }

  private maybeBlockEvict(): boolean {
    let total = this.totalTokens()
    const highLimit = Math.floor(this.inputBudget * this.evictHighRatio)
    const targetLimit = Math.floor(this.inputBudget * this.evictTargetRatio)
    const overTurns = this.maxTurns > 0 && this.turns.length > this.maxTurns
    if (total <= highLimit && !overTurns) return false

    const pinEnd = this.pinnedPrefixEndIndex()
    if (this.turns[pinEnd]?.tag === SUMMARY_USER_TAG && this.turns[pinEnd + 1]?.tag === SUMMARY_ASSISTANT_TAG) {
      total -= this.turnTokens(this.turns[pinEnd]!) + this.turnTokens(this.turns[pinEnd + 1]!)
      this.turns.splice(pinEnd, 2)
    }

    const evicted: CuMemTurn[] = []
    let idx = pinEnd
    while ((total > targetLimit || (this.maxTurns > 0 && this.turns.length > this.maxTurns)) && idx + 2 <= this.turns.length - 1) {
      const t = this.turns[idx]!
      if (t.role === 'user' && this.turns[idx + 1]?.role === 'assistant') {
        total -= this.turnTokens(t) + this.turnTokens(this.turns[idx + 1]!)
        const pair = this.turns.splice(idx, 2)
        evicted.push(...pair)
      } else {
        break
      }
    }
    if (!evicted.length) return false

    if (this.compactEvictedSummary) {
      for (const turn of evicted) this.archivedLines.push(this.snippetOf(turn))
      if (this.archivedLines.length > 200) this.archivedLines = this.archivedLines.slice(-200)
      this.turns.splice(pinEnd, 0, ...this.makeSummaryPair())
    }

    this.evictedTurnsTotal += evicted.length
    this.evictions++
    this.prefixEpoch++
    return true
  }

  messages(): Array<{ role: string; content: string | Array<Record<string, unknown>> }> {
    const out: Array<{ role: string; content: string | Array<Record<string, unknown>> }> = [{ role: 'system', content: this.systemPrompt }]
    for (const t of this.turns) {
      const imgs = this.turnImages(t)
      if (t.role === 'user' && imgs.length) {
        out.push({
          role: 'user',
          content: [{ type: 'text', text: t.text }, ...imgs.map((u) => ({ type: 'image_url', image_url: { url: u } }))],
        })
      } else {
        out.push({ role: t.role, content: t.text })
      }
    }
    return out
  }

  pruneOldImages(keepRecentFrames = 3): number {
    const keep = Math.max(0, Math.floor(keepRecentFrames))
    let framesSeen = 0
    let pruned = 0
    for (let i = this.turns.length - 1; i >= 0; i--) {
      const t = this.turns[i]!
      const imgs = this.turnImages(t)
      if (!imgs.length) continue
      if (framesSeen < keep) {
        framesSeen += imgs.length
        continue
      }
      t.imageUrl = undefined
      t.extraImages = undefined
      if (!t.text.includes('[archived img')) t.text = `${t.text}\n[archived img in session archive; full screenshots persisted on disk]`
      pruned += imgs.length
    }
    if (pruned) this.prefixEpoch++
    return pruned
  }

  stats(): { turns: number; estimatedTokens: number; prefixEpoch: number; evictions: number; evictedTurns: number; images: number; pinnedTurns: number } {
    return {
      turns: this.turns.length,
      estimatedTokens: this.totalTokens(),
      prefixEpoch: this.prefixEpoch,
      evictions: this.evictions,
      evictedTurns: this.evictedTurnsTotal,
      images: this.turns.reduce((n, t) => n + this.turnImages(t).length, 0),
      pinnedTurns: this.pinnedPrefixEndIndex(),
    }
  }
}
