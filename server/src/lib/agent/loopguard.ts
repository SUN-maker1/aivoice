// 输出死循环兜底（对齐 ios/loopguard.py）：句子/行/字符级重复 + 哈希循环 + 工具循环 + 思考拖延。
// 纯检测与裁剪，无外部状态。
import { createHash } from 'node:crypto'
import { parseJsonObject } from '../common/jsonmode.js'

const MIN_SENT_REPEAT = 5
const MIN_SENT_LEN = 8
const MIN_CHAR_REPEAT = 6
const PERIODS = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 180, 240]
const MIN_TOTAL = 80
const SENT_SPLIT = /(?<=[。！？!?；;\n])/

function sentences(text: string, limit = 60): string[] {
  return text.split(SENT_SPLIT).map((s) => s.trim()).filter(Boolean).slice(-limit)
}
function detectLines(text: string): any | null {
  const tail = text.slice(-6000)
  const lines = tail.split(/(?<=\n)/)
  if (lines.length < 8) return null
  const arr = lines.slice(-60)
  const n = arr.length
  for (let period = 1; period <= Math.min(20, Math.floor(n / 4)); period++) {
    const block = arr.slice(n - period)
    const blob = block.join('')
    if (!blob.trim()) continue
    let count = 1, i = n - period
    while (i >= period && arr.slice(i - period, i).join('') === blob) { count++; i -= period }
    if (count >= 4 && blob.length * count >= MIN_TOTAL) return { kind: 'line', unit: blob, count }
  }
  return null
}

export function detect(text: string): any | null {
  if (!text || text.length < 40) return null
  const sents = sentences(text)
  if (sents.length >= MIN_SENT_REPEAT) {
    const last = sents[sents.length - 1] || ''
    if (last.length >= MIN_SENT_LEN) {
      let n = 0
      for (let i = sents.length - 1; i >= 0; i--) {
        if (sents[i] === last) n++
        else break
      }
      if (n >= MIN_SENT_REPEAT) return { kind: 'sentence', unit: last, count: n }
    }
  }
  const lineHit = detectLines(text)
  if (lineHit) return lineHit
  const tail = text.slice(-6000)
  for (const plen of PERIODS) {
    if (tail.length < plen * MIN_CHAR_REPEAT) continue
    const unit = tail.slice(-plen)
    if (!unit.trim()) continue
    let count = 1, i = tail.length - plen
    while (i >= plen && tail.slice(i - plen, i) === unit) { count++; i -= plen }
    const need = plen <= 8 ? MIN_CHAR_REPEAT : 4
    if (count >= need && plen * count >= MIN_TOTAL) return { kind: 'char', unit, count }
  }
  return null
}

const HASH_CHUNK = 100
const HASH_MIN_REPEAT = 8
const HASH_MAX_RATIO = 1.6
export function detectHashLoop(text: string, minRepeat = HASH_MIN_REPEAT): any | null {
  if (!text) return null
  const tail = text.slice(-12000)
  if (tail.length < HASH_CHUNK * minRepeat) return null
  const positions = new Map<string, number[]>()
  for (let i = 0; i <= tail.length - HASH_CHUNK; i += Math.floor(HASH_CHUNK / 2)) {
    const chunk = tail.slice(i, i + HASH_CHUNK)
    if (!chunk.trim()) continue
    const h = createHash('md5').update(chunk, 'utf8').digest('hex').slice(0, 12)
    if (!positions.has(h)) positions.set(h, [])
    positions.get(h)!.push(i)
  }
  for (const [h, poss] of positions) {
    if (poss.length < minRepeat) continue
    const gaps: number[] = []
    for (let k = 0; k < poss.length - 1; k++) gaps.push(poss[k + 1]! - poss[k]!)
    if (!gaps.length) continue
    const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length
    if (avg > HASH_CHUNK * HASH_MAX_RATIO) continue
    const regular = gaps.filter((g) => Math.abs(g - avg) <= avg * 0.4).length
    if (regular >= gaps.length * 0.7) {
      const start = poss[poss.length - 1]!
      return { kind: 'hash', hash: h, count: poss.length, avg_gap: Math.round(avg * 10) / 10, unit: tail.slice(start, start + HASH_CHUNK) }
    }
  }
  return null
}

export function trimTail(text: string, unit: string, count: number): string {
  if (!text || !unit || count < 2) return text
  const total = unit.length * count
  if (text.length >= total && text.slice(-total) === unit.repeat(count)) {
    return (text.slice(0, text.length - total) + unit).trimEnd()
  }
  const stripped = text.trimEnd()
  const expected = unit.repeat(count).trimEnd()
  if (expected && stripped.length >= expected.length && stripped.endsWith(expected)) {
    return (stripped.slice(0, stripped.length - expected.length) + unit).trimEnd()
  }
  return text
}

export function loopNudge(unit: string, kind: string): string {
  const head = unit.trim().replace(/\n/g, ' ').slice(0, 60)
  if (kind === 'reasoning') {
    return '（系统提示：你刚才在思考过程里反复复述同一件事，已经被系统截断。不要再想同一件事，也不要把打算做的事再描述一遍——现在就调用工具把它做掉。）'
  }
  const what = kind === 'sentence' ? '同一句话' : '同一段内容'
  if (kind === 'hash') {
    return `（系统提示：检测到你陷入了无效循环——下面这段内容被你隔三差五重复了多次：「${head}」。你并没有取得新进展，只是在原地打转，重复部分已被截断。现在必须二选一：① 如果任务已经做完，直接用一句话汇报结果并停止；② 如果还没做完，立刻用工具推进——读文件就调 ws_read_file/ws_grep，改代码就调 ws_edit_file，验证就调 ws_run_command，一次调用到位。严禁再用文字重述背景、计划或「我接下来要…」。）`
  }
  return `（系统提示：你刚才陷入了重复输出——${what}「${head}」连续重复了多次，已被系统截断。不要再重复描述你要做什么，直接调用工具把这一步做完；如果确实需要先看文件，现在就调用 ws_read_file / ws_grep 一次性读够，不要用文字反复表达意图。）`
}

const INTENT_RE = /(?:\blet\s+(?:me|us)\b|\bi(?:'ll| will| shall| am going to)\b|\bnow\s+i\b|\bone\s+more\b|\bactually\b|\bfinal\b|\bcoming\s+up\b|\bi(?:'m| am) confident\b|让我|我来|我现在|接下来我|下面我|我打算|我准备|我先|最后一步|好的我|我再|我想|重新考虑|再想想|开始写|着手写)/i
const ACTION_RE = /(?:\bwrit(?:e|ing|es)\b|\bcod(?:e|ing|es)\b|\bbuild\b|\bimplement\b|\badd\b|\bcreate\b|\bfile\b|\bhtml\b|\bcomplete\b|\bfinish\b|\bdone\b|\breconsider\b|写|代码|文件|实现|完成|构建|修改|创建|加上|补上|生成|做完)/i
const INTENT_RATIO = 0.5
const ACTION_SENTS = 4
const STALL_CHARS_HARD = 10000
const STALL_CHARS_MIN = 100

export function detectThinkStall(text: string): any | null {
  if (!text || text.length < STALL_CHARS_MIN) return null
  if (text.length >= STALL_CHARS_HARD) return { kind: 'think_stall', unit: text.slice(-60), chars: text.length, reason: '思考链过长' }
  const sents = text.split(SENT_SPLIT).map((s) => s.trim()).filter(Boolean)
  if (sents.length < 4) return null
  const intent = sents.filter((s) => INTENT_RE.test(s)).length
  const action = sents.filter((s) => ACTION_RE.test(s)).length
  if (intent / sents.length >= INTENT_RATIO && action >= ACTION_SENTS) {
    return { kind: 'think_stall', unit: (sents[sents.length - 1] || '').slice(0, 60), chars: text.length, reason: `意图句 ${intent}/${sents.length}、动作词 ${action} 句，零产出` }
  }
  return null
}

export class ToolLoopGuard {
  private history: string[] = []
  private last: string | null = null
  private count = 0
  constructor(private limit = 3, private window = 20) {}
  private static hasCycle(seq: string[], maxPeriod = 3): boolean {
    const n = seq.length
    for (let p = 1; p <= Math.min(maxPeriod, Math.floor(n / 2)); p++) {
      if (n < p * 4) continue
      const tail = seq.slice(n - p * 4)
      if (tail.every((x, i) => x === tail[i % p])) return true
    }
    return false
  }
  feed(name: string, argsKey: string): boolean {
    const key = `${name}\u0001${argsKey}`
    if (key === this.last) this.count++
    else { this.last = key; this.count = 1 }
    this.history.push(key)
    if (this.history.length > this.window) this.history.shift()
    if (this.count >= this.limit) return true
    if (this.history.filter((x) => x === key).length >= this.limit) return true
    if (this.history.length >= 6 && ToolLoopGuard.hasCycle(this.history)) return true
    return false
  }
  reset(): void { this.last = null; this.count = 0; this.history = [] }
}

export const LOOP_JUDGE_PROMPT = `你是一个代理循环检测器。判断下面的「工具调用 → 结果」序列里，AI 助手是否陷入了无效循环：反复做相同或等价的动作却没有推进任务（例如反复读同一文件、反复跑同一条失败命令、反复改了又改回原样、只描述不行动）。

只输出一个 JSON 对象，不要解释、不要 Markdown：
{"isLoop": true/false, "confidence": 0.0-1.0, "reason": "一句话说明"}

判定要保守：正常的多步任务（读不同文件、逐步修改、修错重试）不算循环。只有明显在原地打转才 isLoop=true，且 confidence 不低于 0.8 才可信。

最近的工具序列：
%s
`
export function parseLoopVerdict(text: string): any {
  if (!text) return { isLoop: false, confidence: 0.0, reason: '' }
  try {
    const obj = parseJsonObject(text) || {}
    return { isLoop: !!obj.isLoop, confidence: Number(obj.confidence) || 0, reason: String(obj.reason || '').slice(0, 160) }
  } catch { return { isLoop: false, confidence: 0.0, reason: '' } }
}

export class NoGainGuard {
  private lastHash: string | null = null
  private count = 0
  constructor(private limit = 3) {}
  feed(resultText: string, resultLen: number): boolean {
    if (resultLen < 80 || !resultText) { this.lastHash = null; this.count = 0; return false }
    const h = createHash('md5').update(resultText, 'utf8').digest('hex')
    if (h === this.lastHash) this.count++
    else { this.lastHash = h; this.count = 1 }
    return this.count >= this.limit
  }
  reset(): void { this.lastHash = null; this.count = 0 }
}
