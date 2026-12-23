// CU 本地防循环断路器（软件无关、零 LLM、纯状态机）：
// 1) 同一窗口内 28px 坐标桶的重复点击计数：插入 Esc/scroll 不清零，只有点击到另一坐标桶才清零；
// 2) 周期 2~3 的动作振荡识别；3) 每回合累计被拦截次数上限——防模型在拦截之间插小步绕过后无限烧模型轮。

import { recordCuLedgerStep } from './cuLedger.js'

export interface CuLoopVerdict {
  block: boolean
  fatal: boolean
  kind: string
  modelMessage: string
  userMessage: string
}

const OK: CuLoopVerdict = { block: false, fatal: false, kind: '', modelMessage: '', userMessage: '' }

function normKeys(k: unknown): string {
  return String(k || '').replace(/[{}\s]/g, '').toUpperCase()
}

export function describeCuActionForLoop(args: Record<string, any>, bucketPx = 28): { kind: string; bucket: string; key: string } {
  const a = String(args?.action || '').toLowerCase()
  const hasCoords = a === 'click' || a === 'double_click' || a === 'right_click'
  const noTarget = args?.target === undefined || args?.target === null || String(args?.target).trim() === ''
  if (hasCoords && noTarget && Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))) {
    const bx = Math.round(Number(args.x) / bucketPx)
    const by = Math.round(Number(args.y) / bucketPx)
    const scope = String(args.hwnd || '')
    const bucket = `${scope ? scope + '|' : ''}${bx},${by}`
    return { kind: 'click', bucket, key: `click:${bucket}` }
  }
  if (a === 'key') return { kind: a, bucket: '', key: `key:${normKeys(args.keys)}` }
  if (a === 'scroll') return { kind: a, bucket: '', key: `scroll:${Math.round(Number(args.delta || 0) / 3)}` }
  if (a === 'type') return { kind: a, bucket: '', key: `type:${String(args.text || '').length}:${String(args.text || '').slice(0, 12)}` }
  return { kind: a || 'unknown', bucket: '', key: `act:${a}:${String(args?.target || args?.match || '').slice(0, 40)}` }
}

export function buildCuProgressAnchor(opts: { goal: string; stepCount: number; windowLine: string; recent: string[] }): string {
  const goal = String(opts.goal || '').replace(/\s+/g, ' ').slice(0, 90)
  const win = String(opts.windowLine || '').trim().slice(0, 90) || '以最新附图窗口为准'
  const recent = (opts.recent || []).slice(-4).join(' → ').slice(0, 180) || '（刚开始）'
  return `\n【任务锚点】用户原始目标：${goal}（已执行 ${opts.stepCount} 步）｜当前窗口：${win}｜最近步骤：${recent}。先核对当前窗口和画面属于原目标的哪一步；「打开编辑/发表页」的目标是出现可输入正文的编辑界面，用户没要求传图/传文件时不要去点添加图片或附件图标。用户只说「编辑/写/填文案」不等于「发表/发送」：未明确要求提交时填好内容核对画面即可，不要擅自点最终发表或发送按钮。`
}

export interface CuTraceItem {
  ts: number
  action: string
  brief: string
  ok: boolean
  hwnd: number
  win: string
  summary: string
  stuck: number
  proc?: string
}

const TRACE_KEEP = 36
const traceByConv = new Map<string, CuTraceItem[]>()

export function formatCuTraceStepBrief(args: Record<string, any>): string {
  const a = String(args?.action || '').toLowerCase()
  if (Number(args?.hold_ms) > 0 && a === 'click') return `long_press(按住${Math.round(Number(args.hold_ms))}ms)`
  if (a === 'click' || a === 'double_click' || a === 'right_click') {
    return args?.target !== undefined && String(args.target).trim() !== ''
      ? `click(${String(args.target).slice(0, 12)})`
      : `click(${Math.round(Number(args.x) || 0)},${Math.round(Number(args.y) || 0)})`
  }
  if (a === 'type') return `type("${String(args.text || '').replace(/\s+/g, ' ').slice(0, 10)}")`
  if (a === 'key') return `key(${String(args.keys || '').slice(0, 12)})`
  if (a === 'focus_app' || a === 'launch') return `focus(${String(args.target || args.path || '').slice(0, 12)})`
  if (a === 'wait_for' || a === 'assert_text') return `${a}(${String(args.text || args.match || '').slice(0, 10)})`
  if (a === 'scroll') return `scroll(${Number(args.delta) || -3})`
  return a || 'action'
}

export function recordCuStepTrace(convId: string | undefined, args: Record<string, any>, res: Record<string, any>): void {
  const cid = String(convId || '').trim()
  if (!cid || !res || typeof res !== 'object') return
  const action = String(args?.action || '').toLowerCase()
  if (!action || action === 'batch' || action === 'ping' || action === 'watch' || action === 'watch_control' || action === 'vfs') return
  if (action === 'screenshot' && args.__internal) return

  const hwnd = Number(res.after_fg_hwnd) || Number(res.hwnd) || 0
  const prev = (traceByConv.get(cid) || []).slice(-1)[0]
  let stuck = 0
  if (action === 'click' && args.x !== undefined && args.y !== undefined) {
    const prevMatch = /click\((\d+),(\d+)\)/.exec(prev?.brief || '')
    const nearPrev = !!prevMatch && Math.abs(Number(prevMatch[1]) - Number(args.x)) <= 28 && Math.abs(Number(prevMatch[2]) - Number(args.y)) <= 28
    const sameWin = !hwnd || !prev?.hwnd || hwnd === prev.hwnd
    stuck = prev?.action === 'click' && nearPrev && sameWin ? (prev.stuck || 1) + 1 : 1
  }
  const item: CuTraceItem = {
    ts: Date.now(), action, brief: formatCuTraceStepBrief(args),
    ok: res.ok !== false && !res.interrupted, hwnd, win: String(res.window_line || '').slice(0, 50),
    summary: String(res.summary || '').slice(0, 32), stuck,
    proc: String(res.after_fg_proc || '').slice(0, 40),
  }
  try { recordCuLedgerStep(cid, args, res, stuck) } catch { /* 账本失败不影响 */ }
  const arr = traceByConv.get(cid) || []
  arr.push(item)
  if (arr.length > TRACE_KEEP) arr.splice(0, arr.length - TRACE_KEEP)
  traceByConv.set(cid, arr)
  if (traceByConv.size > 200) {
    const k0 = traceByConv.keys().next().value
    if (k0) traceByConv.delete(k0)
  }
}

export function getCuTraceSince(convId: string | undefined, sinceMs = 0): CuTraceItem[] {
  return (traceByConv.get(String(convId || '')) || []).filter((t) => t.ts >= sinceMs).map((t) => ({ ...t }))
}

export function buildCuShortTermTraceNote(convId: string | undefined, maxItems = 5): string {
  const items = (traceByConv.get(String(convId || '')) || []).slice(-maxItems)
  if (!items.length) return ''
  const seq = items.map((t, i) => `${i + 1}.${t.brief}${t.ok ? '' : '✗'}${t.action === 'wait_for' && t.ok && /自绘|暂停|交回画面/.test(t.summary) ? '(暂停看图)' : ''}`).join(' → ').slice(0, 260)
  const last = items[items.length - 1]!
  const warn = last.stuck >= 2
    ? `\n【重复点击提醒】你在坐标区域 ${last.brief} 已连续点击 ${last.stuck} 次（窗口未变）。若画面仍未推进原目标，禁止继续点这片坐标：请改用 vision_click(query="图标外观+位置")、检查是否有遮挡弹窗或换其它入口。`
    : ''
  return `\n【近期执行轨迹】${seq}${warn}`
}

export function _resetCuStepTraceForTest(): void { traceByConv.clear() }

export class CuLoopBreaker {
  private history: string[] = []
  private bucketCounts = new Map<string, number>()
  private lastClickBucket = ''
  private windowScope = ''
  private blockedCountByKey = new Map<string, number>()
  private totalBlocked = 0

  constructor(private bucketPx = 28, private bucketLimit = 3, private maxBlockedPerTurn = 5) {}

  private scopeArgs(args: Record<string, any>): Record<string, any> {
    if (args.hwnd) return args
    if (this.windowScope) return { ...args, hwnd: this.windowScope }
    return args
  }

  checkBefore(args: Record<string, any>): CuLoopVerdict {
    const d = describeCuActionForLoop(this.scopeArgs(args), this.bucketPx)
    const prior = d.bucket ? (this.bucketCounts.get(d.bucket) || 0) : 0
    let kind = ''
    if (d.bucket && prior >= this.bucketLimit - 1) kind = 'bucket_repeat'
    if (!kind && d.kind !== 'scroll') {
      const seq = [...this.history, d.key].slice(-12)
      for (let p = 2; p <= 3; p++) {
        if (seq.length < p * 3) continue
        const tail = seq.slice(-p * 3)
        if (tail.every((x, i) => x === tail[i % p])) { kind = `cycle_p${p}`; break }
      }
    }
    if (!kind) return OK

    this.totalBlocked++
    const perKey = (this.blockedCountByKey.get(d.key) || 0) + 1
    this.blockedCountByKey.set(d.key, perKey)
    const fatal = perKey >= 2 || this.totalBlocked >= this.maxBlockedPerTurn
    const userMessage = fatal
      ? '已暂停自动操作：模型在同一区域反复点击未推进目标，本地防循环保护已连续拦截，为避免误点/烧 token 已停止执行。请查看当前画面并手动处理当前窗口或弹窗后回复「继续」，或换一个更明确的目标描述。'
      : ''
    const modelMessage = fatal
      ? '【本地防循环停止】重复点击同一小片坐标且换参数/插键鼠绕过已被多次拦截，系统即将结束本轮工具循环。请直接如实向用户说明当前卡在哪一步、当前窗口是什么、已尝试过哪些无效方法，不要再尝试点击同一区域。'
      : `【防循环拦截 · 本次未执行点击】检测到你准备在约 28px 范围内第 ${prior + 1} 次重复点击同一位置，而之前的点击没有让你离开当前页面/达成子目标（中间按 Esc/滚动也不会重置该计数）。本次动作未执行。禁止换几个像素坐标或插 Esc/scroll 继续点同一处。请先看当前窗口标题与附图：若处在非预期弹窗/系统文件对话框，用 key Esc 或 click(target="取消") 退出；若入口图标点错，换 vision_click(query="图标外观+位置") 或重新规划子步骤；仍无进展就如实向用户求助，禁止继续死磕。`
    return { block: true, fatal, kind, modelMessage, userMessage }
  }

  recordResult(args: Record<string, any>, result: Record<string, any>): void {
    this.blockedCountByKey.clear()
    const afterHwnd = Number(result?.after_fg_hwnd) || Number(result?.observed_hwnd) || 0
    if (afterHwnd > 0) this.windowScope = String(afterHwnd)
    const d = describeCuActionForLoop(this.scopeArgs(args), this.bucketPx)
    this.history.push(d.key)
    if (this.history.length > 24) this.history.shift()
    if (d.bucket && result?.ok !== false && !result?.loop_blocked) {
      if (this.lastClickBucket && this.lastClickBucket !== d.bucket) this.bucketCounts.clear()
      this.bucketCounts.set(d.bucket, (this.bucketCounts.get(d.bucket) || 0) + 1)
      this.lastClickBucket = d.bucket
    }
  }
}
