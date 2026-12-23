// CU 专属流式批量执行器（仅 cu_desktop 的 action='batch' 使用）：
// 大模型流式输出 tool_calls JSON 时，每闭合 steps 数组里的一个步骤对象就立即入队顺序执行，
// 把「整段生成完 → 再执行 → 再开一轮模型」的串行等待，改成「边生成边执行」。
// 安全约束：仅白名单原子动作（禁嵌套 batch/macro_run/LLM 视觉定位）；任一步失败或人工接管即停止后续步骤。

export type CuBatchStep = Record<string, any> & { action: string }

export const CU_STREAM_STEP_ACTIONS = new Set([
  'click', 'type', 'key', 'scroll', 'drag', 'move', 'uia', 'focus_app', 'activate', 'window', 'launch',
  'wait', 'wait_for', 'screenshot', 'tree', 'read_text', 'clipboard', 'human_type', 'hold_key',
  'glide', 'snap', 'tile', 'pick_color', 'find_image', 'ping', 'assert_text',
])

const MAX_STREAM_STEPS = 30

export function sanitizeCuStreamStep(raw: any): CuBatchStep | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const action = String(raw.action || '').trim().toLowerCase()
  if (!CU_STREAM_STEP_ACTIONS.has(action)) return null
  const step: CuBatchStep = { ...raw, action }
  if (raw.fallback && typeof raw.fallback === 'object' && !Array.isArray(raw.fallback)) {
    const fbAction = String(raw.fallback.action || '').trim().toLowerCase()
    if (CU_STREAM_STEP_ACTIONS.has(fbAction)) {
      const { fallback: _ignored, observe: _obs, ...fbRest } = raw.fallback
      step.fallback = { ...fbRest, action: fbAction }
    } else {
      delete step.fallback
    }
  }
  return step
}

/** 通用步骤执行：主步骤失败（非人工接管）时本地自动执行一层 fallback，成功则继续后续步骤 */
export async function runStepWithFallback<T extends { ok?: boolean; interrupted?: string }>(
  step: CuBatchStep,
  runFn: (s: CuBatchStep) => Promise<T>,
): Promise<{ result: T; usedFallback: boolean }> {
  const { fallback, ...main } = step
  let res = await runFn(main as CuBatchStep)
  let usedFallback = false
  if (res?.ok === false && res?.interrupted !== 'human_takeover' && fallback && typeof fallback === 'object' && fallback.action) {
    const fbRes = await runFn(fallback as CuBatchStep)
    if (fbRes?.ok !== false && fbRes?.interrupted !== 'human_takeover') { res = fbRes; usedFallback = true }
  }
  return { result: res, usedFallback }
}

/** 增量扫描流式 arguments JSON，提取 steps 数组里已完整闭合的顶层对象（字符串/转义感知） */
export class CuStepsStreamParser {
  private prev = ''
  private isBatch: boolean | null = null
  private stepsStart = -1
  private scanPos = 0
  private depth = 0
  private objStart = -1
  private inStr = false
  private esc = false
  private done = false
  private objCount = 0

  reset(): void {
    this.prev = ''
    this.isBatch = null
    this.stepsStart = -1
    this.scanPos = 0
    this.depth = 0
    this.objStart = -1
    this.inStr = false
    this.esc = false
    this.done = false
    this.objCount = 0
  }

  feed(text: string): {
    isBatch: boolean | null
    steps: CuBatchStep[]
    done: boolean
    entries: Array<{ index: number; step: CuBatchStep | null; rawAction: string }>
  } {
    if (!text.startsWith(this.prev)) this.reset()
    this.prev = text
    if (this.done) return { isBatch: true, steps: [], done: true, entries: [] }

    if (this.isBatch === null) {
      const am = /"action"\s*:\s*"([^"]*)"/.exec(text)
      if (!am) return { isBatch: null, steps: [], done: false, entries: [] }
      this.isBatch = am[1]!.toLowerCase() === 'batch'
      if (!this.isBatch) return { isBatch: false, steps: [], done: false, entries: [] }
    }

    if (this.stepsStart < 0) {
      const sm = /"steps"\s*:\s*\[/.exec(text)
      if (!sm) return { isBatch: true, steps: [], done: false, entries: [] }
      this.stepsStart = sm.index + sm[0]!.length
      this.scanPos = this.stepsStart
    }

    const steps: CuBatchStep[] = []
    const entries: Array<{ index: number; step: CuBatchStep | null; rawAction: string }> = []
    const n = text.length
    for (let i = this.scanPos; i < n; i++) {
      this.scanPos = i + 1
      const ch = text[i]!
      if (this.inStr) {
        if (this.esc) this.esc = false
        else if (ch === '\\') this.esc = true
        else if (ch === '"') this.inStr = false
        continue
      }
      if (ch === '"') { this.inStr = true; continue }
      if (ch === '{') {
        if (this.depth === 0) this.objStart = i
        this.depth++
      } else if (ch === '}') {
        if (this.depth > 0) {
          this.depth--
          if (this.depth === 0 && this.objStart >= 0) {
            const rawIndex = this.objCount++
            let rawParsed: any = null
            let step: CuBatchStep | null = null
            try {
              rawParsed = JSON.parse(text.slice(this.objStart, i + 1))
              step = sanitizeCuStreamStep(rawParsed)
            } catch { /* 半截 JSON 或非对象忽略，finish 时以完整解析为准 */ }
            if (step) steps.push(step)
            entries.push({ index: rawIndex, step, rawAction: String(rawParsed?.action || '') })
            this.objStart = -1
          }
        }
      } else if (ch === ']' && this.depth === 0) {
        this.done = true
        this.scanPos = i + 1
        break
      }
      this.scanPos = i + 1
    }
    return { isBatch: true, steps, done: this.done, entries }
  }
}

type StepExecutor = (step: CuBatchStep, index: number) => Promise<any>

export class CuStreamBatchRunner {
  private parser = new CuStepsStreamParser()
  private tail: Promise<void> = Promise.resolve()
  private results: Array<{ step: number; action: string; ok: boolean; detail?: any }> = []
  private seenRawIdx = new Set<number>()
  private nextRawIdx = 0
  private executedCount = 0
  private abortedReason = ''
  private pausedReason = ''
  private startedAt = Date.now()

  constructor(
    private executeStep: StepExecutor,
    private maxSteps = MAX_STREAM_STEPS,
  ) {}

  static mayBeBatch(argsText: string): boolean {
    const m = /"action"\s*:\s*"([^"]*)"/.exec(argsText)
    return !m || m[1]!.toLowerCase() === 'batch'
  }

  /** 已真正开始执行的步骤数（chat.ts 据此判断流式阶段是否已有动作落地，0 则整批交回常规路径从零执行一次） */
  get count(): number {
    return this.executedCount
  }

  get aborted(): string {
    return this.abortedReason || this.pausedReason
  }

  feed(argsText: string): number {
    if (this.abortedReason || this.pausedReason) return 0
    const parsed = this.parser.feed(argsText)
    if (parsed.isBatch === false) return 0
    let n = 0
    for (const e of parsed.entries) {
      if (this.enqueueEntry(e.index, e.step, e.rawAction)) n++
    }
    return n
  }

  private enqueueEntry(rawIdx: number, step: CuBatchStep | null, rawAction = ''): boolean {
    if (this.seenRawIdx.has(rawIdx)) return false
    if (rawIdx >= this.maxSteps) return false
    this.seenRawIdx.add(rawIdx)
    if (rawIdx >= this.nextRawIdx) this.nextRawIdx = rawIdx + 1
    const idx = rawIdx + 1
    if (!step) {
      // 非流式白名单步骤（如 vision_click 需结合新画面定位）或异常 JSON：按原顺序在队列里插入停点标记，
      // 前面步骤照常执行，后续步骤一律跳过（绝不跳步乱序执行，也不把已执行的步骤重跑一遍）。
      const msg = `第 ${idx} 步${rawAction ? `（${rawAction}）` : ''}需结合最新画面单独规划，流式连跑在此停止`
      this.tail = this.tail.then(() => {
        if (!this.abortedReason && !this.pausedReason) this.abortedReason = msg
        this.results.push({ step: idx, action: rawAction || '?', ok: false, detail: { skipped: true, unsupported: true, error: msg } })
      })
      return false
    }
    this.tail = this.tail.then(async () => {
      if (this.abortedReason || this.pausedReason) {
        this.results.push({ step: idx, action: step.action, ok: false, detail: { skipped: true, error: this.abortedReason || this.pausedReason } })
        return
      }
      this.executedCount++
      try {
        const { result: r, usedFallback } = await runStepWithFallback(step, (s) => this.executeStep(s, idx))
        const interrupted = r?.interrupted === 'human_takeover'
        const ok = r?.ok !== false && !interrupted
        this.results.push({ step: idx, action: usedFallback ? `${step.action}→fallback` : step.action, ok, detail: r })
        if (!ok) {
          this.abortedReason = interrupted
            ? 'human_takeover'
            : String(r?.summary || r?.for_model || `第 ${idx} 步 (${step.action}) 执行失败`).slice(0, 200)
        } else if (r?.pause_visual) {
          this.pausedReason = 'visual_checkpoint'
        } else if (r?.batch_stop_kind) {
          this.pausedReason = String(r.batch_stop_kind)
        }
      } catch (e: any) {
        const msg = String(e?.message || e).slice(0, 200)
        this.results.push({ step: idx, action: step.action, ok: false, detail: { error: msg } })
        this.abortedReason = msg
      }
    })
    return true
  }

  /** 流结束后补齐尾部尚未入队的步骤（按原始数组下标，已入队下标绝不重复）并等待队列排空；未真正执行任何步骤则返回 null 交回普通执行路径 */
  async finish(finalArgs?: Record<string, any>): Promise<{
    results: Array<{ step: number; action: string; ok: boolean; detail?: any }>
    aborted: string
    paused?: string
    total: number
    elapsed_ms: number
  } | null> {
    const finalSteps = Array.isArray(finalArgs?.steps) ? finalArgs!.steps : []
    const total = Math.min(this.maxSteps, Math.max(this.nextRawIdx, finalSteps.length))
    for (let i = this.nextRawIdx; i < total; i++) {
      const raw = finalSteps[i]
      const step = sanitizeCuStreamStep(raw)
      this.enqueueEntry(i, step, String(raw?.action || ''))
    }
    await this.tail
    if (this.executedCount === 0) return null
    return {
      results: this.results,
      aborted: this.abortedReason || this.pausedReason,
      paused: this.pausedReason,
      total,
      elapsed_ms: Date.now() - this.startedAt,
    }
  }
}

export const CU_STREAM_SINGLE_ACTIONS = new Set([
  'focus_app', 'screenshot', 'tree', 'click', 'type', 'key', 'scroll', 'vision_click',
  'uia', 'wechat_send', 'send_message', 'apps',
])

/** 单个非 batch 的 cu_desktop 调用流式提前执行：arguments JSON 一闭合就立即执行（仅本轮第 0 个工具且已免确认授权时挂载），
 *  把工具执行与模型后续 token 生成重叠；未提前启动则 finish 返回 null 走普通串行路径。 */
export class CuStreamSingleRunner {
  private started = false
  private disabled = false
  private promise: Promise<Record<string, any>> | null = null

  constructor(private executeFn: (args: Record<string, any>) => Promise<Record<string, any>>) {}

  static mayBeSingle(argsText: string): boolean {
    const m = /"action"\s*:\s*"([^"]*)"/.exec(argsText)
    return !m || m[1]!.toLowerCase() !== 'batch'
  }

  get startedEarly(): boolean {
    return this.started
  }

  feed(argsText: string): void {
    if (this.started || this.disabled) return
    if (!argsText || !argsText.trim().startsWith('{')) return
    let obj: any
    try { obj = JSON.parse(argsText) } catch { return }
    if (!obj || typeof obj !== 'object') { this.disabled = true; return }
    const action = String(obj.action || '').toLowerCase()
    if (!CU_STREAM_SINGLE_ACTIONS.has(action)) { this.disabled = true; return }
    this.started = true
    this.promise = Promise.resolve().then(() => this.executeFn({ ...obj, action }))
  }

  async finish(finalArgs?: Record<string, any>): Promise<{ result: Record<string, any> } | null> {
    if (this.started && this.promise) return { result: await this.promise }
    if (finalArgs && CU_STREAM_SINGLE_ACTIONS.has(String(finalArgs.action || '').toLowerCase())) {
      // 流结束后首次完整拿到参数但 feed 未触发（极少见）时不必补跑，交回主路径保证确定性
      return null
    }
    return null
  }
}
