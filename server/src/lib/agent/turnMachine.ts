// Kimi Code 式显式 Turn 相位状态机（轻量状态对象，不改写外层工具执行器但约束相位迁移并落 wire 日志）。
// turn = 一次用户请求；step = 一次 LLM 调用及其工具执行。相位迁移非法会被记入 invalidTransitions 供测试审计。

export type TurnPhase =
  | 'init'
  | 'context'
  | 'llm'
  | 'tools'
  | 'verify'
  | 'compacting'
  | 'finishing'
  | 'done'
  | 'stopped'
  | 'error'

const TERMINAL = new Set<TurnPhase>(['done', 'stopped', 'error'])
const ALLOWED: Record<TurnPhase, TurnPhase[]> = {
  init: ['context', 'stopped', 'error'],
  context: ['context', 'llm', 'compacting', 'finishing', 'done', 'stopped', 'error'],
  llm: ['llm', 'tools', 'verify', 'compacting', 'finishing', 'done', 'stopped', 'error'],
  tools: ['tools', 'llm', 'verify', 'compacting', 'finishing', 'done', 'stopped', 'error'],
  verify: ['verify', 'llm', 'tools', 'compacting', 'finishing', 'done', 'stopped', 'error'],
  compacting: ['compacting', 'llm', 'context', 'tools', 'finishing', 'done', 'stopped', 'error'],
  finishing: ['finishing', 'done', 'stopped', 'error'],
  done: ['done'],
  stopped: ['stopped'],
  error: ['error'],
}

export interface PhaseTransition {
  from: TurnPhase
  to: TurnPhase
  reason: string
  ts: number
  valid: boolean
}

export class TurnPhaseMachine {
  private cur: TurnPhase
  readonly history: PhaseTransition[] = []
  readonly invalid: PhaseTransition[] = []
  transitionsCount = 0

  constructor(start: TurnPhase = 'init', private onChange?: (from: TurnPhase, to: TurnPhase, reason: string) => void, private strict = false) {
    this.cur = start
  }

  get phase(): TurnPhase {
    return this.cur
  }

  get terminal(): boolean {
    return TERMINAL.has(this.cur)
  }

  transition(next: TurnPhase, reason = ''): boolean {
    const from = this.cur
    if (from === next) return true
    const valid = ALLOWED[from].includes(next) && !(TERMINAL.has(from) && !TERMINAL.has(next))
    const rec: PhaseTransition = { from, to: next, reason: String(reason || '').slice(0, 120), ts: Date.now(), valid }
    if (!valid) {
      this.invalid.push(rec)
      if (this.strict) throw new Error(`非法 Turn 相位迁移：${from} -> ${next}（${reason}）`)
      // 非 strict 模式下若试图从终态回到非终态，直接拒绝状态回退，保护终态不可逆
      if (TERMINAL.has(from)) return false
    }
    this.history.push(rec)
    if (this.history.length > 300) this.history.shift()
    this.cur = next
    this.transitionsCount++
    try { this.onChange?.(from, next, reason) } catch { /* 日志回调不影响主循环 */ }
    return true
  }
}
