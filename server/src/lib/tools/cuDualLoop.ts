// MiniSkydive 非实时 Skydive 双模循环（S1 FAST_ACTION / S2 LOW_THINK_REFLECT）——论文与官方仓库 MiG-NJU/MiniSkydive 对齐实现。
// 对齐官方 prompts.py / runtime.py / reflector.py / memory.py / history_store.py / bash_tool.py：
//  1) 共享上下文与同一不可变 system prompt：S1 与 S2 在同一个 append-only CuAppendMemory 上追加 user/assistant，
//     共用同一 prompt_cache_key；S2 的 JSON 回复原样写回共享记忆，下一轮 S1 直接看到（S2 thinking tokens 绝不入库）；
//  2) S1（FAST_ACTION）：off 思考、max_tokens 768、temperature 0.1、流式纯文本命令行，行闭合即逐条执行（提示词 1-action-per-step 纪律）；
//     S1 在回合内闭环连跑，直到 done/escalate/无 GUI 动作/1-2-3 周期重复/fast_burst_max_steps(12) 才进入 S2；
//  3) S2（LOW_THINK_REFLECT）：默认 low、max_tokens 6144、temperature 0.2、response_format=json_object；
//     慢模型工具循环支持 recall_history（文本 + 均匀抽样最多 4 张历史原图）与 run_bash（危险命令护栏、超时、输出上限），
//     回放结果同样以 user→assistant 追加回共享 memory；思考耗尽正文为空时用本地兜底计划直接写回，不发额外保底 LLM 请求；
//  4) 滚动上下文：128K 窗口（inputBudget = 128K - 4096），超 90% 高水位才纯规则块压缩回滞到 50%（零 LLM 摘要调用、无轮数提前淘汰）；
//  5) 坐标与截屏：由 chat.ts 固定屏幕矩形抓帧（originX/originY/physW/physH），Node 侧按当前模型附图 W×H 换算物理像素，
//     不依赖全局 LastShotOrigin（防 focus_app/失败补帧篡改原点）；动作后模型副本画十字准星标上次落点（不影响真实屏幕）。
//  安全与边界：所有 GUI 动作仍经 runTool（handleDesktopTool）执行，确认卡、人工接管、急停、UIA/文件护栏全部保留；
//  鼠标左键按住状态在退出循环时兜底松开；模型与外部思考主档完全跟随用户，绝不写 config.json 或改 UI 档位。

import fs from 'node:fs'
import path from 'node:path'
import { apiRoot, authHeaders } from '../../config.js'
import { thinkingParams } from '../../llm.js'
import { awaitProviderSlot, providerRpm, providerReqKey } from '../../failover.js'
import { CuAppendMemory, formatCuTs } from './cuAppendMemory.js'
import { CuLineStreamParser, parseCuCommandLine, type CuLineCommand, type CuToolArgs } from './cuLineProtocol.js'
import {
  parseCuRecallDirective, recallCuArchive, cuRecallFrameDataUrl,
  parseCuBashDirective, runCuSafeBash,
  type CuArchiveEntry, type CuRecallFrameMeta,
} from './cuDualTools.js'
import { recordLatency } from './cuLatency.js'

type Cfg = Record<string, any>

export interface CuDualFrame {
  url: string
  width: number
  height: number
  hwnd?: number
  coord?: string
  originX?: number
  originY?: number
  physW?: number
  physH?: number
}

export interface CuDualLoopOpts {
  model: string
  prov: Cfg
  convId: string
  goal: string
  historyBrief?: string
  customInstructions?: string
  extraNote?: string
  s2ThinkLevel?: string
  reflectMode?: 'smart' | 'always'
  dataDir?: string
  windowTokens?: number
  maxS1Steps?: number
  maxS2Steps?: number
  maxBurstSteps?: number
  maxBurstLines?: number
  postActionSettleMs?: number
  slowMaxToolRounds?: number
  allowSlowBash?: boolean
  slowBashTimeoutSec?: number
  llmTimeoutMs?: number
  isCancelled: () => boolean
  getInjectedText?: () => string[]
  externalSignal?: AbortSignal | null
  runTool: (args: Cfg) => Promise<Cfg>
  captureFrame: () => Promise<CuDualFrame | null>
  emit: (ev: any) => void
  llmFetch?: typeof fetch
  sleepFn?: (ms: number) => Promise<void>
}

export interface CuDualLoopResult {
  ok: boolean
  text: string
  status: 'completed' | 'paused' | 'stopped' | 'limit' | 'error'
  fallbackRecommended?: boolean
  actionsExecuted: number
  s1Steps: number
  s2Steps: number
  elapsedMs: number
  usage: { prompt: number; completion: number; cached: number; rounds: number }
  ttftAvgMs: number
  ttftFirstMs: number
  ttftSumMs: number
  ttftCount: number
  genMs: number
  decodeMs: number
  lastPromptTokens: number
  lastCachedTokens: number
  tools: Array<{ args: Cfg; summary: string; ok: boolean }>
}

export interface CuDualReflection {
  taskCompleted: boolean
  shouldContinue: boolean
  nextActionPlan: string
}

const FAST_OUTPUT_HINT = 'Emit exactly one GUI command, or reply with `say "..."` + `done` (never output `noop` to a direct user request). No thinking or prose.'

/** 官方 prompts.py 单一共享 system prompt（Windows 命令集适配：含 FAST_ACTION 与 LOW_THINK_REFLECT 两套模式说明，字节级恒定） */
export function buildCuDualSharedSystemPrompt(): string {
  const windowsTips = 'Windows tips: use `open_app "App Name"` directly instead of pressing the Windows key / Start search; use `ctrl+...` shortcuts (not `cmd+...`); use `open_url "https://..."` directly to navigate to a URL instead of clicking the address bar and typing. Keep `wait` short (300–1500 ms).'
  return `You are MiniSkydive, an always-on desktop AI assistant operating the user's real Windows desktop ("You speak, I act").
You can BOTH operate the user's Windows desktop and reply to the user with a concise answer via \`say\` or \`done\`.

Shared Memory, Grounding & Coordinate Rules:
- All interaction history and screenshots are persisted chronologically in this session's shared context and archived on disk (\`history.txt\`, \`frames/\`).
- The conversation messages above are your active 128K sliding memory window of those screenshots and actions. Rely on them faithfully.
- **Coordinate System (BOTH modes)**: ALL \`(X, Y)\` coordinates are strictly **exact screenshot pixel coordinates** matching the resolution \`W×H\` stated with each screenshot (\`0 0\` = top-left corner, \`W H\` = bottom-right corner). After a pointer action, a red crosshair on the updated screenshot marks where the last action actually landed — use it to visually calibrate immediately if a click missed.
- **Act Directly on Current Screen**: Always inspect the latest screenshot first. If the target content, button, media, or element is already visible on screen, interact with it directly instead of re-searching or re-navigating.

You operate in TWO strictly separated modes indicated by the final user message tag:

1. \`[MODE: FAST_ACTION]\` (no thinking / instant streaming execution):
   - Output ONLY plain-text executable command lines (one command per line, no prose, no markdown fences, no XML/tool-call tags).
   - Coordinates \`(X, Y)\` are exact image pixel coordinates matching the latest screenshot's \`W×H\` resolution.
   - Supported commands:
     say "concise answer or message shown to the user"
     open_app "App Name"
     open_url "https://..."
     move X Y
     click X Y [left|right|middle]
     double_click X Y
     right_click X Y
     long_press X Y [ms]   (atomic press-and-hold-release on Windows, default ~700ms, for long-press menus or text-only entry modes)
     mouse_down X Y
     mouse_up X Y
     click_text "exact visible label"
     drag X1 Y1 X2 Y2
     type "text"
     type_enter "text"     (type then Enter in one step; ONLY for chat boxes where Enter sends, never in multi-line editors/forms)
     press KEY
     hotkey KEY+KEY
     scroll X Y DX DY   (pixels; DY>0 scrolls down, DY<0 scrolls up, DX>0 scrolls right)
     wait MS
     escalate "brief reason (hand off immediately to slow planner with bash & memory recall tools)"
     noop
     done "brief summary"
   - ${windowsTips}
   - Ground actions in what is visible on screen or discovered via navigation — do not guess unverified URLs, IDs, or paths from memory.
   - For questions, summaries, or replies needing no GUI clicks and answerable directly from the current screenshot: emit \`say "..."\` (1-3 concise sentences) and \`done "answered"\` directly.
   - **When a task CANNOT be solved by quick GUI clicks alone** — such as inspecting a local code project/repo/directory, reading files, checking git history, searching logs, or querying earlier archived session memory (\`history.txt\` / past screenshots): do **NOT** guess from memory and do **NOT** click around blindly! Emit \`escalate "what to inspect via bash or memory"\` immediately so the Slow Planner takes over right away with \`run_bash\` and \`recall_history\`.
   - For desktop UI navigation/clicking: operate in a **1-action-per-step** fast closed loop — emit **EXACTLY ONE** executable action line (e.g. one \`click\`, one \`type\`, one \`press\`, one \`scroll\`, one \`long_press\`, or one \`open_url\`), then immediately stop so you receive the updated screenshot before deciding the next action. Do NOT chain blind UI clicks. Once the updated screenshot confirms the goal is achieved, emit \`done "brief summary"\`. If unsure which interaction mode a control uses (e.g. a hidden long-press vs click branch), prefer \`escalate\` over blind trial clicks.
   - Safety boundaries: never send/submit/publish content (消息发送、发表朋友圈、提交表单、支付等) unless the user's instruction explicitly asks to send/publish it — distinguish "edit/draft/fill in" from "send/publish". If human takeover or emergency stop occurs, do not fight for control.

2. \`[MODE: LOW_THINK_REFLECT]\` (low-effort thinking / strategic planner & strict verifier):
   - Called AFTER the fast action loop stops (\`done\`, repeated/oscillating actions, error, or burst limit). You are the **strategic planner and quality gatekeeper**.
   - Inspect the user's ENTIRE goal, the screenshots & action history already present in this shared conversation (\`history.txt\` on disk holds full verbatim archive), and the latest post-action screenshot.
   - Verify strictly from the visual screen whether EVERY part of the user's goal (including quality, completeness, and multi-part requirements) is genuinely achieved — NEVER rubber-stamp \`task_completed=true\` if a requested desktop change has NOT visually happened on the latest screenshot, or if the fast model only gave a lazy reply/\`noop\` without acting. Distinguish content sitting in an input box/attachment preview from a message/post/file actually sent or saved. Never mark sending/publishing complete if the user only asked to draft or edit without sending.
   - Output a SINGLE valid JSON object ONLY (no markdown fences, no extra text) with exact keys:
     {
       "task_completed": boolean,
       "should_continue": boolean,
       "next_action_plan": string
     }
   - If the entire goal is genuinely complete AND the user has already seen the result (on screen or via \`say\`/\`done\`): \`task_completed=true\`, \`should_continue=false\`, \`next_action_plan=""\`. If you gathered the final answer via \`run_bash\` or \`recall_history\` and have NOT yet presented it to the user, deliver it via \`say "..."\` (put \`say "..."\` in \`next_action_plan\`).
   - **Memory Range Recall & Bash Tools (Slow Model Only)**: You can inspect archived session memory (\`history.txt\`, \`frames/\`) or run a local shell command before deciding the next GUI step by setting \`task_completed=false\`, \`should_continue=true\`, and putting ONE tool directive in \`next_action_plan\`:
     * \`recall_history HH:MM:SS HH:MM:SS\` | \`recall_history last 5m\` | \`recall_history turns 1-6\` | \`recall_history seq 2-8\` (optionally followed by a keyword): immediately returns BOTH the recorded operations/events AND evenly sampled historical screenshots from that interval.
     * \`run_bash <shell command>\`: executes a READ-ONLY inspection shell command on this Windows host (runs through \`cmd.exe\` — use \`dir\`, \`type\`, \`findstr\`, \`tasklist\`; do NOT prefix with \`cmd /c\`. Working directory = current session archive containing \`history.txt\` and \`frames/\`). **NEVER use run_bash to launch apps (\`start\`/exe), activate windows (AppActivate/PowerShell COM), or simulate clicks/keys — launching and clicking apps must be done with GUI commands (\`open_app\`, \`click\`, \`press\`, \`long_press\`) in FAST_ACTION mode.**
   - Use \`recall_history\` / \`run_bash\` sparingly (only a genuinely targeted check, never repeated process-path hunts). Once you know the next GUI step, commit to a concrete GUI milestone plan instead of issuing more shell commands.
   - If more steps, visual refinement, or a user-facing \`say\` reply are needed: \`task_completed=false\`, \`should_continue=true\`, and write a clear, concrete **ordered milestone plan** in \`next_action_plan\` (step 1 with exact pixel coordinates \`X, Y\` in \`0..W, 0..H\` matching the latest post-action screenshot for the immediate next UI element + subsequent milestones so the fast executor stays on track). Never invent coordinates outside \`0..W\`/\`0..H\` of the current screenshot. If the fast executor is looping or stuck on a minor side effect (such as an unexpected file-picker dialog from the wrong branch of an icon), abandon the failing approach: first close/cancel the unexpected popup back to the original target UI, then switch to a cleaner strategy (e.g. direct long_press on the original icon instead of click, right_click, another entry) toward the main goal.
   - If truly blocked or waiting on user input (login/QR/captcha that must be done by the human): \`task_completed=false\`, \`should_continue=false\`, and note the blocker briefly in \`next_action_plan\`.`
}

export function formatCuCustomInstructionsBlock(customInstructions: string | undefined): string {
  const clean = String(customInstructions || '').trim().slice(0, 4000)
  if (!clean) return ''
  return `【用户长期自定义规则 Custom instructions（用户亲手设定的长期习惯，优先级高于一般默认做法；若与用户本次明确指令冲突则以本次明确指令为准）】\n${clean}`
}

export function parseCuDualReflection(raw: string): CuDualReflection | null {
  const s = String(raw || '').trim()
  if (!s) return null
  let obj: any = null
  try { obj = JSON.parse(s) } catch {
    const m = /\{[\s\S]*\}/.exec(s)
    if (!m) return null
    try { obj = JSON.parse(m[0]) } catch { return null }
  }
  if (!obj || typeof obj !== 'object') return null
  if ('need_continue' in obj && !('should_continue' in obj)) obj.should_continue = obj.need_continue
  if ('next_step' in obj && !('next_action_plan' in obj)) obj.next_action_plan = obj.next_step
  if (typeof obj.task_completed !== 'boolean') return null
  const taskCompleted = obj.task_completed === true
  const shouldContinue = typeof obj.should_continue === 'boolean' ? obj.should_continue : !taskCompleted
  return {
    taskCompleted,
    shouldContinue,
    nextActionPlan: String(obj.next_action_plan ?? '').slice(0, 2000).trim(),
  }
}

export function detectCuActionCycle(sigs: string[]): number {
  for (const k of [1, 2, 3]) {
    if (sigs.length >= 2 * k && sigs.slice(-k).join('|') === sigs.slice(-2 * k, -k).join('|')) return k
  }
  return 0
}

export function formatCuDualTakeoverText(windowLine = ''): string {
  const t = (/「([^」]+)」/.exec(windowLine)?.[1] || '当前窗口').slice(0, 30)
  return `已在「${t}」处暂停（检测到你手动操作了鼠标或键盘，已自动让出控制权）。已完成的步骤不会重做，处理好后回复「继续」即可接着执行。`
}

function clampNum(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n))
}

/** 按官方 map_windows_coords 把图内像素映射到物理屏幕矩形（本地直接换算，不依赖全局 LastShot） */
export function mapCuFramePoint(x: number, y: number, f: CuDualFrame): { fx: number; fy: number } | null {
  if (f.originX == null || f.originY == null || !(Number(f.physW) > 0) || !(Number(f.physH) > 0)) return null
  if (!(Number(f.width) > 0) || !(Number(f.height) > 0)) return null
  const ox = Number(f.originX), oy = Number(f.originY), pw = Number(f.physW), ph = Number(f.physH)
  const nx = clampNum(Number(x) / f.width, 0, 1)
  const ny = clampNum(Number(y) / f.height, 0, 1)
  return {
    fx: ox + clampNum(Math.round(nx * (pw - 1)), 0, pw - 1),
    fy: oy + clampNum(Math.round(ny * (ph - 1)), 0, ph - 1),
  }
}

async function drawCuCrosshair(dataUrl: string, pt: { x: number; y: number } | null): Promise<{ url: string; width: number; height: number } | null> {
  try {
    if (!dataUrl.startsWith('data:image/')) return null
    const mod: any = await import('@napi-rs/canvas')
    const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
    const img = await mod.loadImage(Buffer.from(b64, 'base64'))
    if (!img?.width || !img?.height) return null
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      return { url: dataUrl, width: img.width, height: img.height }
    }
    const c = mod.createCanvas(img.width, img.height)
    const ctx = c.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const x = clampNum(Math.round(pt.x), 0, img.width - 1)
    const y = clampNum(Math.round(pt.y), 0, img.height - 1)
    ctx.beginPath(); ctx.arc(x, y, 10, 0, Math.PI * 2)
    ctx.lineWidth = 3.2; ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.stroke()
    ctx.beginPath(); ctx.arc(x, y, 10, 0, Math.PI * 2)
    ctx.lineWidth = 1.6; ctx.strokeStyle = '#ef4444'; ctx.stroke()
    ctx.beginPath(); ctx.moveTo(x - 14, y); ctx.lineTo(x + 14, y)
    ctx.moveTo(x, y - 14); ctx.lineTo(x, y + 14)
    ctx.lineWidth = 1.6; ctx.strokeStyle = '#ef4444'; ctx.stroke()
    return { url: 'data:image/jpeg;base64,' + Buffer.from(c.toBuffer('image/jpeg', 72)).toString('base64'), width: img.width, height: img.height }
  } catch {
    return null
  }
}

function briefWindowLine(res: Cfg | null | undefined): string {
  return String(res?.window_line || '').trim().slice(0, 120)
}

function cleanFinalText(s: string): string {
  return String(s || '').replace(/```(?:json)?/gi, '').trim().slice(0, 1200)
}

function extractSayFromPlan(plan: string): string {
  const firstLine = String(plan || '').split('\n')[0] || ''
  const cmd = parseCuCommandLine(firstLine)
  if (cmd && cmd.kind === 'say') return cmd.text
  const m = /say\s+"([^"]+)"/.exec(String(plan || ''))
  return m?.[1]?.trim() || ''
}

function lastSayText(says: string[]): string {
  return says.length ? says[says.length - 1]! : ''
}

function resNote(f: { width: number; height: number } | null): string {
  return f ? `Screenshot resolution: ${f.width}x${f.height} pixels (X in 0..${f.width}, Y in 0..${f.height}).\n` : ''
}

const POINTER_ACTIONS = new Set(['click', 'move', 'mouse_down', 'mouse_up', 'scroll'])

export async function runCuDualLoop(opts: CuDualLoopOpts): Promise<CuDualLoopResult> {
  const t0 = Date.now()
  const doFetch = opts.llmFetch || fetch
  const sleep = opts.sleepFn || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const s2Level = String(opts.s2ThinkLevel || 'low').toLowerCase() === 'off' ? 'off' : 'low'
  const reflectMode = opts.reflectMode === 'always' ? 'always' : 'smart'
  const maxStepsPerTask = clampNum(Number(opts.maxS1Steps) || 36, 4, 120)
  const maxBurstSteps = clampNum(Number(opts.maxBurstSteps) || 12, 3, 24)
  const slowMaxToolRounds = clampNum(Number(opts.slowMaxToolRounds) || 3, 1, 12)
  const allowSlowBash = opts.allowSlowBash !== false
  const slowBashTimeoutSec = Math.max(1, Number(opts.slowBashTimeoutSec) || 30)
  const settleMs = Math.max(0, Math.min(600, Number(opts.postActionSettleMs ?? 180)))
  const llmTimeoutMs = Math.max(15_000, Number(opts.llmTimeoutMs) || 45_000)

  const usage = { prompt: 0, completion: 0, cached: 0, rounds: 0 }
  let ttftFirstMs = 0
  let ttftSumMs = 0
  let ttftCount = 0
  let genMsTotal = 0
  let decodeMsTotal = 0
  let lastPromptTokens = 0
  let lastCachedTokens = 0
  let actionsExecuted = 0
  let s1Steps = 0
  let s2Steps = 0
  const tools: CuDualLoopResult['tools'] = []

  const runDir = opts.dataDir
    ? path.join(opts.dataDir, 'cu_dual_runs', `${opts.convId || 'conv'}_${t0}`.replace(/[\\/:*?"<>|\s]+/g, '_'))
    : ''
  if (runDir) { try { fs.mkdirSync(path.join(runDir, 'frames'), { recursive: true }) } catch { /* 忽略 */ } }
  const historyTxtPath = runDir ? path.join(runDir, 'history.txt') : 'history.txt'
  const archiveEntries: CuArchiveEntry[] = []
  let frameSeqCounter = 0

  const saveFrameToDisk = (url: string, label: string, width: number, height: number): CuRecallFrameMeta | null => {
    if (!url.startsWith('data:image/')) return null
    frameSeqCounter++
    const seq = frameSeqCounter
    const fname = `seq_${String(seq).padStart(4, '0')}_${label}.jpg`
    const filePath = runDir ? path.join(runDir, 'frames', fname) : fname
    if (runDir) {
      try { fs.writeFileSync(filePath, Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')) } catch { /* 忽略 */ }
    }
    return { seq, ts: Date.now(), width, height, filePath }
  }

  const archiveLog = (text: string, frameMeta: CuRecallFrameMeta | null = null) => {
    const ts = Date.now()
    const clean = text.replace(/\r?\n/g, ' | ')
    archiveEntries.push({ ts, text: `[${formatCuTs(ts)}] ${clean}`, frames: frameMeta ? [frameMeta] : [] })
    if (runDir) {
      try {
        let lines = `[${formatCuTs(ts)}] ${clean}\n`
        if (frameMeta) {
          const rel = `frames/${path.basename(frameMeta.filePath)}`
          lines += `[${formatCuTs(frameMeta.ts)}] [SCREENSHOT:log] seq=${frameMeta.seq} size=${frameMeta.width}x${frameMeta.height} file=${rel}\n`
        }
        fs.appendFileSync(historyTxtPath, lines, 'utf8')
      } catch { /* 落盘失败不影响 */ }
    }
  }

  const emitStatus = (status: string, extra: Cfg = {}) => {
    try { opts.emit({ status, ...extra }) } catch { /* 忽略 */ }
  }

  // S1 与 S2 共用同一 prompt_cache_key（共享同一条前缀缓存树，对齐原版共享 H_t）
  const sharedCacheKey = `aivoice-cu-dual-${opts.convId || 'conv'}-${opts.model}`

  interface LlmOut {
    ok: boolean; content: string; reasoning: string; usage: { prompt: number; completion: number; cached: number }
    ttftMs: number; genMs: number; decodeMs: number; status: number; error: string; cancelled: boolean
  }
  const emptyUsage = () => ({ prompt: 0, completion: 0, cached: 0 })

  const callLlm = async (
    mode: 'fast' | 'reflect',
    messages: Array<{ role: string; content: any }>,
    onFastDelta?: (delta: string) => boolean | void,
  ): Promise<LlmOut> => {
    let root = ''
    try { root = apiRoot(opts.prov) } catch (e: any) {
      return { ok: false, content: '', reasoning: '', usage: emptyUsage(), ttftMs: 0, genMs: 0, decodeMs: 0, status: 0, error: `运营商 base_url 无效：${e?.message || e}`, cancelled: false }
    }
    const isFast = mode === 'fast'
    const level = isFast ? 'off' : s2Level
    const baseBody: Cfg = {
      model: opts.model,
      messages,
      temperature: isFast ? 0.1 : 0.2,
      max_tokens: isFast ? 768 : 6144,
      ...thinkingParams(opts.model, level),
    }
    if (isFast) { baseBody.stream = true; baseBody.stream_options = { include_usage: true } }
    else baseBody.response_format = { type: 'json_object' }

    const reqKey = providerReqKey(opts.prov, opts.model)
    let stripCacheKey = false
    let stripRespFormat = false
    const maxAttempts = 3

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (opts.isCancelled() || opts.externalSignal?.aborted) {
        return { ok: false, content: '', reasoning: '', usage: emptyUsage(), ttftMs: 0, genMs: 0, decodeMs: 0, status: 0, error: '已取消', cancelled: true }
      }
      const queued = await awaitProviderSlot(reqKey, providerRpm(opts.prov))
      if (queued > 0.5) emitStatus('rate_limited', { wait: Math.round(queued * 10) / 10, queued: true })

      const body: Cfg = { ...baseBody }
      if (!stripCacheKey) body.prompt_cache_key = sharedCacheKey
      if (stripRespFormat) delete body.response_format

      const ac = new AbortController()
      const onExtAbort = () => { try { ac.abort() } catch { /* 忽略 */ } }
      if (opts.externalSignal) opts.externalSignal.addEventListener('abort', onExtAbort, { once: true })
      let gotToken = false
      const totalTimer = setTimeout(() => { try { ac.abort() } catch { /* 忽略 */ } }, llmTimeoutMs)
      const firstTimer = setTimeout(() => { if (!gotToken) { try { ac.abort() } catch { /* 忽略 */ } } }, isFast ? 15_000 : llmTimeoutMs)

      const start = Date.now()
      let ttft = 0
      let decodeStart = 0
      let content = ''
      let reasoning = ''
      let u = emptyUsage()
      let status = 0
      let errText = ''

      try {
        const res = await doFetch(`${root}/chat/completions`, {
          method: 'POST',
          headers: { ...authHeaders(opts.prov), ...(isFast ? { Accept: 'text/event-stream' } : {}) },
          body: JSON.stringify(body),
          signal: ac.signal,
        })
        status = res.status
        if (!res.ok) {
          errText = (await res.text().catch(() => '')).slice(0, 500)
          const retryAfterHeader = res.headers.get('retry-after')
          clearTimeout(totalTimer); clearTimeout(firstTimer)
          if (status === 400 && !stripCacheKey && /prompt_cache_key/i.test(errText)) { stripCacheKey = true; attempt--; continue }
          if (status === 400 && !stripRespFormat && !isFast && /response_format|json_object/i.test(errText)) { stripRespFormat = true; attempt--; continue }
          const canRetry = attempt < maxAttempts - 1 && (status === 429 || status >= 500 || status === 0)
          if (canRetry) {
            const ra = Math.max(0, Number(retryAfterHeader) || 0) * 1000
            const backoff = status === 429 ? Math.min(8000, ra || 1800 * (attempt + 1)) : 900 * (attempt + 1)
            emitStatus('cu_dual_retry', { mode, status, attempt: attempt + 1, wait_ms: Math.round(backoff) })
            await sleep(backoff)
            continue
          }
          return { ok: false, content: '', reasoning: '', usage: u, ttftMs: 0, genMs: Date.now() - start, decodeMs: 0, status, error: `上游 HTTP ${status}: ${errText.slice(0, 220)}`, cancelled: false }
        }

        if (isFast) {
          const reader = res.body!.getReader()
          const decoder = new TextDecoder()
          let buf = ''
          let doneSeen = false
          try {
            while (!doneSeen) {
              if (opts.isCancelled()) { try { await reader.cancel() } catch { /* 忽略 */ } break }
              const { done, value } = await reader.read()
              if (done) break
              buf += decoder.decode(value, { stream: true })
              const lines = buf.split('\n')
              buf = lines.pop() || ''
              for (const ln of lines) {
                const t = ln.trim()
                if (!t.startsWith('data:')) continue
                const ds = t.slice(5).trim()
                if (ds === '[DONE]') { doneSeen = true; break }
                let ev: any = null
                try { ev = JSON.parse(ds) } catch { continue }
                if (ev.usage) {
                  const rawCached = ev.usage.prompt_tokens_details?.cached_tokens ?? ev.usage.prompt_cache_hit_tokens ?? ev.usage.cached_tokens ?? 0
                  u = {
                    prompt: Number(ev.usage.prompt_tokens || 0) || 0,
                    completion: Number(ev.usage.completion_tokens || 0) || 0,
                    cached: Number(rawCached) || 0,
                  }
                }
                const ch = ev.choices?.[0]
                const dc = typeof ch?.delta?.content === 'string' ? ch.delta.content : ''
                if (dc) {
                  if (!gotToken) { gotToken = true; ttft = Date.now() - start; decodeStart = Date.now() }
                  content += dc
                  const keepGoing = onFastDelta ? onFastDelta(dc) : true
                  if (keepGoing === false) {
                    doneSeen = true
                    try { await reader.cancel() } catch { /* 忽略 */ }
                    break
                  }
                }
              }
            }
          } finally {
            try { reader.releaseLock() } catch { /* 忽略 */ }
          }
          clearTimeout(totalTimer); clearTimeout(firstTimer)
          const end = Date.now()
          if (!u.prompt && content) u.prompt = Math.ceil(JSON.stringify(messages).length / 2)
          if (!u.completion && content) u.completion = Math.max(1, Math.ceil(content.length / 3))
          usage.prompt += u.prompt; usage.completion += u.completion; usage.cached += u.cached; usage.rounds += 1
          lastPromptTokens = u.prompt; lastCachedTokens = u.cached
          genMsTotal += end - start
          if (ttft) { ttftSumMs += ttft; ttftCount++; if (!ttftFirstMs) ttftFirstMs = ttft }
          if (decodeStart && end > decodeStart) decodeMsTotal += (end - decodeStart)
          try { recordLatency({ kind: 'llm_round', action: 'cu_dual_s1', elapsed_ms: end - start, ttft_ms: ttft, prompt: u.prompt, completion: u.completion, cached: u.cached, model: opts.model }) } catch { /* 忽略 */ }
          return { ok: content.trim().length > 0 || gotToken, content, reasoning: '', usage: u, ttftMs: ttft, genMs: end - start, decodeMs: decodeStart ? Math.max(0, end - decodeStart) : 0, status: 200, error: content.trim() ? '' : 'S1 返回空内容', cancelled: opts.isCancelled() }
        } else {
          const data: any = await res.json().catch(() => null)
          clearTimeout(totalTimer); clearTimeout(firstTimer)
          const end = Date.now()
          if (!data) return { ok: false, content: '', reasoning: '', usage: u, ttftMs: 0, genMs: end - start, decodeMs: 0, status: 200, error: 'S2 返回非 JSON 响应', cancelled: false }
          const uRaw = data.usage || {}
          const rawCached = uRaw.prompt_tokens_details?.cached_tokens ?? uRaw.prompt_cache_hit_tokens ?? uRaw.cached_tokens ?? 0
          u = { prompt: Number(uRaw.prompt_tokens || 0) || 0, completion: Number(uRaw.completion_tokens || 0) || 0, cached: Number(rawCached) || 0 }
          const msg = data.choices?.[0]?.message || {}
          content = String(msg.content || '').trim()
          reasoning = String(msg.reasoning_content || msg.reasoning || '').trim()
          usage.prompt += u.prompt; usage.completion += u.completion; usage.cached += u.cached; usage.rounds += 1
          lastPromptTokens = u.prompt; lastCachedTokens = u.cached
          genMsTotal += end - start
          try { recordLatency({ kind: 'llm_round', action: 'cu_dual_s2', elapsed_ms: end - start, prompt: u.prompt, completion: u.completion, cached: u.cached, model: opts.model }) } catch { /* 忽略 */ }
          return { ok: true, content, reasoning, usage: u, ttftMs: end - start, genMs: end - start, decodeMs: 0, status: 200, error: '', cancelled: opts.isCancelled() }
        }
      } catch (e: any) {
        clearTimeout(totalTimer); clearTimeout(firstTimer)
        const cancelled = opts.isCancelled() || !!opts.externalSignal?.aborted
        const isTimeout = e?.name === 'AbortError' && !cancelled
        errText = isTimeout ? `请求超时（${Math.round(llmTimeoutMs / 1000)}s 未收完）` : String(e?.message || e).slice(0, 200)
        if (cancelled) return { ok: false, content, reasoning, usage: u, ttftMs: ttft, genMs: Date.now() - start, decodeMs: 0, status: 0, error: '已取消', cancelled: true }
        if (attempt < maxAttempts - 1) {
          await sleep(900 * (attempt + 1))
          continue
        }
        return { ok: false, content, reasoning, usage: u, ttftMs: ttft, genMs: Date.now() - start, decodeMs: 0, status: 0, error: errText, cancelled: false }
      } finally {
        if (opts.externalSignal) opts.externalSignal.removeEventListener('abort', onExtAbort)
      }
    }
    return { ok: false, content: '', reasoning: '', usage: emptyUsage(), ttftMs: 0, genMs: Date.now() - t0, decodeMs: 0, status: 0, error: '请求重试耗尽', cancelled: false }
  }

  const firstFrameRaw = await opts.captureFrame().catch(() => null)
  if (!firstFrameRaw) {
    return {
      ok: false, text: '无法获取当前桌面画面（截图失败）。请确认桌面未锁屏、操控服务正常后再试。', status: 'error', fallbackRecommended: false,
      actionsExecuted: 0, s1Steps: 0, s2Steps: 0, elapsedMs: Date.now() - t0, usage, ttftAvgMs: 0, ttftFirstMs: 0, ttftSumMs: 0, ttftCount: 0, genMs: genMsTotal, decodeMs: decodeMsTotal,
      lastPromptTokens, lastCachedTokens, tools,
    }
  }

  const sharedSystemPrompt = buildCuDualSharedSystemPrompt()
  const memory = new CuAppendMemory({
    systemPrompt: sharedSystemPrompt,
    windowTokens: opts.windowTokens,
    reserveOutputTokens: 4096,
    evictHighRatio: 0.9,
    evictTargetRatio: 0.5,
    imageTokenEstimate: 900,
  })

  const firstMeta = saveFrameToDisk(firstFrameRaw.url, 'initial', firstFrameRaw.width, firstFrameRaw.height)
  const firstFrame: CuDualFrame = firstFrameRaw
  let lastCrosshair: { x: number; y: number } | null = null
  let lastCrosshairSurface = ''
  const surfaceKeyOf = (f: CuDualFrame) => `${f.hwnd || 0}:${f.originX ?? 0},${f.originY ?? 0}`
  let lastWindowLine = ''
  let lastLeftButtonDown = false

  const withCrosshair = async (f: CuDualFrame, pt: { x: number; y: number } | null): Promise<{ modelFrame: CuDualFrame; marker: boolean; markerPt: { x: number; y: number } | null }> => {
    const ann = await drawCuCrosshair(f.url, pt)
    const drawnPt = ann && pt ? { x: Number(pt.x), y: Number(pt.y) } : null
    if (ann) return { modelFrame: { ...f, url: ann.url, width: ann.width, height: ann.height }, marker: !!drawnPt, markerPt: drawnPt }
    return { modelFrame: f, marker: false, markerPt: null }
  }

  const ciBlock = formatCuCustomInstructionsBlock(opts.customInstructions)
  const skillBlock = `${ciBlock ? ciBlock + '\n\n' : ''}${opts.extraNote ? String(opts.extraNote).trim() + '\n\n' : ''}`
  const histBlock = opts.historyBrief ? `Recent conversation context (for pronoun/follow-up reference):\n${opts.historyBrief}\n\n` : ''
  const initialUserText =
    `[MODE: FAST_ACTION]\n` +
    `Timestamp: ${formatCuTs(Date.now())}\n` +
    `User request (user): ${opts.goal}\n\n` +
    `${histBlock}${skillBlock}` +
    (firstMeta ? `Initial screenshot seq=${firstMeta.seq} captured at ${formatCuTs(firstMeta.ts)} (archived in ${historyTxtPath}).\n` : '') +
    resNote(firstFrame) +
    `Step: 1/${maxStepsPerTask}\n` +
    FAST_OUTPUT_HINT

  memory.appendUser(initialUserText, firstFrame.url, 'initial_fast', undefined, true)
  archiveLog(`用户目标: ${opts.goal}`, firstMeta)
  // 注意：SSE 字段名绝不能用 goal（前端 chat.ts 把任何 obj.goal 当 GoalBar 目标卡渲染），这里只发 summary
  emitStatus('cu_dual_start', { summary: 'Skydive 开始执行' })

  const sessionIndexText = () => {
    const entries = archiveEntries
    if (!entries.length) return ''
    return `Archived memory (history.txt & frames/ in session directory): time=${formatCuTs(entries[0]!.ts)}..${formatCuTs(entries[entries.length - 1]!.ts)}, archived_entries=${entries.length}, screenshots=${frameSeqCounter}.`
  }

  // 共享上下文中的 S2 反思轮（严格对齐官方 reflector.py：user 与 assistant JSON 都 append 到同一个 memory）
  const runReflectLlmTurn = async (promptText: string, frame: CuDualFrame | null, extraFrames: CuDualFrame[] = []): Promise<CuDualReflection | null> => {
    s2Steps++
    memory.appendUser(promptText, frame?.url, 'reflect_prompt', extraFrames.length ? extraFrames.map((f) => f.url) : undefined)
    const out = await callLlm('reflect', memory.messages())
    if (!out.ok || out.cancelled) {
      memory.appendAssistant(JSON.stringify({ task_completed: false, should_continue: true, next_action_plan: 'Planner request failed; inspect latest screenshot and proceed carefully.' }), 'reflect_transport_fallback')
      return null
    }
    let decision = parseCuDualReflection(out.content)
    let replyToStore = out.content.trim()
    if (!decision) {
      if (!out.content.trim()) {
        decision = {
          taskCompleted: false,
          shouldContinue: true,
          nextActionPlan: 'Inspect the latest live screenshot directly and execute the immediate next action now.',
        }
        replyToStore = JSON.stringify({ task_completed: false, should_continue: true, next_action_plan: decision.nextActionPlan })
      } else {
        decision = {
          taskCompleted: false,
          shouldContinue: false,
          nextActionPlan: `Planner returned invalid reflection JSON: ${out.content.slice(0, 120)}`,
        }
        replyToStore = replyToStore || JSON.stringify({ task_completed: false, should_continue: false, next_action_plan: decision.nextActionPlan })
      }
    }
    memory.appendAssistant(replyToStore || JSON.stringify({ task_completed: decision.taskCompleted, should_continue: decision.shouldContinue, next_action_plan: decision.nextActionPlan }), 'reflect_reply')
    return decision
  }

  const runS2Phase = async (
    outerStep: number,
    postFrame: CuDualFrame | null,
    burstResults: Array<{ verb: string; raw: string; ok: boolean; error?: string; summary?: string }>,
    loopNote: string,
  ): Promise<CuDualReflection | null> => {
    emitStatus('cu_dual_s2_start', { step: outerStep })
    const s2Start = Date.now()
    const executed = burstResults.length
      ? burstResults.map((r) => `- [${formatCuTs(Date.now())}] ${r.raw} -> ${r.ok ? 'ok' : 'error: ' + (r.error || r.summary || 'failed')}`).join('\n')
      : '- (no commands executed)'
    const frameNote = postFrame
      ? `Post-action screenshot (${postFrame.width}x${postFrame.height} px; use pixel coordinates X in 0..${postFrame.width}, Y in 0..${postFrame.height}) captured at ${formatCuTs(Date.now())} (archived in ${historyTxtPath}).`
      : `No new screenshot attached (earlier screenshots and full history are in shared context; archived in ${historyTxtPath}).`
    const boundsNote = `${sessionIndexText()}\n(Tools available via next_action_plan: \`recall_history HH:MM:SS HH:MM:SS\` | \`recall_history last 5m\` | \`recall_history turns A-B\` | \`recall_history seq A-B\` | \`run_bash <cmd>\`.)`
    const loopBlock = loopNote ? `\nWARNING: ${loopNote}\n` : '\n'
    const reflectPrompt =
      `[MODE: LOW_THINK_REFLECT]\n` +
      `Timestamp: ${formatCuTs(Date.now())}\n` +
      `Goal: ${opts.goal}\n` +
      `Completed step: ${outerStep}\n` +
      `Actions executed:\n${executed}\n` +
      `${frameNote}\n${boundsNote}${loopBlock}` +
      'Critically verify from the screenshot whether the ENTIRE goal (including visual quality and completeness) is truly achieved. ' +
      'If you need earlier interactions/screenshots or local shell info, invoke `recall_history ...` or `run_bash ...` in next_action_plan. ' +
      'Otherwise write a clear ordered milestone plan in next_action_plan (with exact pixel coordinates for the immediate next step). ' +
      'Return strict JSON with exact keys: task_completed, should_continue, next_action_plan.'

    let decision = await runReflectLlmTurn(reflectPrompt, postFrame)
    let toolRounds = 0
    while (decision && decision.shouldContinue && toolRounds < slowMaxToolRounds) {
      if (opts.isCancelled()) break
      const recallReq = parseCuRecallDirective(decision.nextActionPlan)
      const bashCmd = !recallReq && allowSlowBash ? parseCuBashDirective(decision.nextActionPlan) : null
      if (!recallReq && !bashCmd) break
      toolRounds++
      if (recallReq) {
        const recalled = recallCuArchive(archiveEntries, recallReq, 80, 4)
        archiveLog(`S2 recall_history (${decision.nextActionPlan.slice(0, 80)}) -> ${recalled.text.split('\n')[0]}`)
        const recalledFrames: CuDualFrame[] = []
        for (const fm of recalled.frames) {
          const dataUrl = cuRecallFrameDataUrl(fm)
          if (dataUrl) recalledFrames.push({ url: dataUrl, width: fm.width, height: fm.height })
        }
        const recallPrompt =
          `[MODE: LOW_THINK_REFLECT]\n` +
          `Timestamp: ${formatCuTs(Date.now())}\n` +
          `Goal: ${opts.goal}\n` +
          `[RECALLED HISTORY FROM ${historyTxtPath}]\n` +
          `${recalled.text}\n` +
          'Use the recalled operations and attached historical screenshots above to decide the actual task status, run another `recall_history ...` / `run_bash ...` if needed, or emit a concrete next_action_plan. ' +
          'Keep reasoning concise and emit strict JSON immediately with exact keys: task_completed, should_continue, next_action_plan.'
        const primary = recalledFrames[0] || null
        const extras = recalledFrames.slice(1)
        decision = await runReflectLlmTurn(recallPrompt, primary, extras)
      } else if (bashCmd) {
        const bashRes = await runCuSafeBash(bashCmd, runDir || process.cwd(), slowBashTimeoutSec, 6000)
        archiveLog(`S2 run_bash${bashRes.blocked ? '(blocked)' : ''} exit=${bashRes.exitCode} :: ${bashRes.command.slice(0, 120)}`)
        const bashPrompt =
          `[MODE: LOW_THINK_REFLECT]\n` +
          `Timestamp: ${formatCuTs(Date.now())}\n` +
          `Goal: ${opts.goal}\n` +
          '[BASH TOOL RESULT]\n' +
          `${bashRes.formatText(6000)}\n` +
          "Use the command result above to decide whether the goal is now complete, invoke another `run_bash ...` / `recall_history ...`, " +
          'or provide the next concrete action plan (including `say "..."` if the user needs the result shown on screen). ' +
          'Return strict JSON with exact keys: task_completed, should_continue, next_action_plan.'
        decision = await runReflectLlmTurn(bashPrompt, null)
      }
    }
    const ms = Date.now() - s2Start
    emitStatus('cu_dual_s2_done', { step: outerStep, ms, ok: !!decision })
    try { recordLatency({ kind: 'cu_decide', action: 'cu_dual_s2', elapsed_ms: ms, ok: !!decision, model: opts.model }) } catch { /* 忽略 */ }
    return decision
  }

  let activePlan = ''
  let fromReflect = false
  let lastS1DoneSummary = ''
  let consecutiveWaits = 0
  let burstSteps = 0
  let step = 0
  let burstResults: Array<{ verb: string; raw: string; ok: boolean; summary: string; error?: string }> = []
  let burstHadFailure = false
  const recentSignatures: string[] = []
  let anyGuiExecutedInTask = false
  let pendingPostModelFrame: CuDualFrame = firstFrame
  let pendingPostRawUrl = firstFrame.url
  let pendingSummary = ''

  const pendingSteer: string[] = []
  const drainSteer = () => {
    if (!opts.getInjectedText) return
    try {
      for (const t of opts.getInjectedText() || []) {
        const s = String(t || '').trim()
        if (s && !pendingSteer.includes(s) && pendingSteer.length < 8) pendingSteer.push(s.slice(0, 1000))
      }
    } catch { /* 忽略 */ }
  }
  const consumeSteerBlock = (): string => {
    if (!pendingSteer.length) return ''
    const lines = pendingSteer.splice(0)
    activePlan = ''
    fromReflect = false
    return `【用户现场指导 · Live user steering】(HIGHEST priority — overrides the previous planner plan and old approach):\nUser just said while you were working:\n${lines.map((x) => `- ${x}`).join('\n')}Completed steps must not be repeated; re-ground on the current screen and follow the user's latest instruction (if already satisfied under the new instruction, emit done "...").\n`
  }

  let finalStatus: CuDualLoopResult['status'] = 'completed'
  let finalText = ''
  let humanTakeover = false
  let humanTakeoverText = ''

  try {
    while (step < maxStepsPerTask) {
      if (opts.isCancelled() || opts.externalSignal?.aborted) { finalStatus = 'stopped'; break }
      step++
      burstSteps++
      drainSteer()

      let attachFrame: CuDualFrame | null = null
      let fastUserText = ''
      let steerNoteBlock = consumeSteerBlock()
      let fromReflectBranch = fromReflect && !steerNoteBlock

      if (step === 1) {
        attachFrame = firstFrame
        fastUserText = initialUserText + (steerNoteBlock ? '\n' + steerNoteBlock : '')
      } else if (fromReflectBranch) {
        fromReflect = false
        let thinkNote = ''
        const cand = await opts.captureFrame().catch(() => null)
        if (cand) {
          if (cand.url !== pendingPostRawUrl) {
            const { modelFrame: candModel } = await withCrosshair(cand, lastCrosshair)
            attachFrame = candModel
            pendingPostModelFrame = candModel
            pendingPostRawUrl = cand.url
            thinkNote = 'Live screen updated while planning (latest live screenshot attached below). Verify the latest live screenshot before acting (re-ground coordinates or adapt if the scene moved).\n'
          }
        }
        const resFrame = attachFrame || pendingPostModelFrame || firstFrame
        fastUserText =
          `[MODE: FAST_ACTION]\n` +
          `Timestamp: ${formatCuTs(Date.now())}\n` +
          `Goal: ${opts.goal}\n` +
          `${resNote(resFrame)}` +
          `Step: ${step}/${maxStepsPerTask}\n` +
          `${thinkNote}` +
          `Execute the planner's next_action_plan: ${activePlan}\n` +
          FAST_OUTPUT_HINT
      } else {
        fromReflect = false
        attachFrame = pendingPostModelFrame
        fastUserText =
          `[MODE: FAST_ACTION]\n` +
          `Timestamp: ${formatCuTs(Date.now())}\n` +
          `Goal: ${opts.goal}\n` +
          `${resNote(attachFrame || firstFrame)}` +
          `Step: ${step}/${maxStepsPerTask} (fast ${burstSteps}/${maxBurstSteps})\n` +
          `${pendingSummary ? `Previous action: ${pendingSummary}\n` : ''}` +
          `${steerNoteBlock ? steerNoteBlock : ''}` +
          `Inspect the latest screenshot and stream updates. If complete, emit \`done "brief summary"\`. ` +
          FAST_OUTPUT_HINT
      }

      if (step > 1) memory.appendUser(fastUserText, attachFrame?.url, `fast_prompt_step_${step}`)

      const q: CuLineCommand[] = []
      const st = { streamEnded: false, stopFeed: false, wake: null as null | (() => void) }
      const notify = () => { const w = st.wake; st.wake = null; if (w) w() }
      const waitQueue = async () => {
        if (q.length || st.streamEnded || opts.isCancelled() || st.stopFeed) return
        await new Promise<void>((r) => { st.wake = r; setTimeout(r, 25) })
      }

      const stepResults: Array<{ verb: string; raw: string; ok: boolean; summary: string; error?: string }> = []
      const rawChunks: string[] = []
      let s1DoneSummary = ''
      let s1StreamError = ''
      let s1StreamStatus = 0
      let steerInterruptedThisTurn = false

      const refFrameForCoords = attachFrame || firstFrame
      const buildRunArgs = (cmd: Extract<CuLineCommand, { kind: 'action' }>): Cfg => {
        const ta: CuToolArgs = { ...cmd.toolArgs, observe: false, __skipPanelShot: true }
        if (POINTER_ACTIONS.has(String(ta.action)) && Number.isFinite(ta.x) && Number.isFinite(ta.y)) {
          const mapped = mapCuFramePoint(Number(ta.x), Number(ta.y), refFrameForCoords)
          if (mapped) {
            delete ta.relative
            delete ta.hwnd
            ta.x = mapped.fx
            ta.y = mapped.fy
          }
        } else if (cmd.verb === 'drag') {
          const m1 = mapCuFramePoint(Number(ta.x), Number(ta.y), refFrameForCoords)
          const m2 = mapCuFramePoint(Number(ta.to_x), Number(ta.to_y), refFrameForCoords)
          if (m1 && m2) {
            delete ta.relative
            ta.x = m1.fx; ta.y = m1.fy; ta.to_x = m2.fx; ta.to_y = m2.fy
          }
        }
        return ta
      }

      const dropRemainingQueueActions = (): number => {
        let removed = 0
        for (let i = q.length - 1; i >= 0; i--) {
          if (q[i]!.kind === 'action') { q.splice(i, 1); removed++ }
        }
        return removed
      }

      const runOneAction = async (cmd: Extract<CuLineCommand, { kind: 'action' }>) => {
        const runArgs = buildRunArgs(cmd)
        const tRun = Date.now()
        let res: Cfg
        try {
          res = await opts.runTool(runArgs)
        } catch (e: any) {
          res = { ok: false, summary: `工具执行异常：${String(e?.message || e).slice(0, 120)}`, for_model: String(e?.message || e).slice(0, 120) }
        }
        const ms = Date.now() - tRun
        const winLine = briefWindowLine(res)
        if (winLine) lastWindowLine = winLine
        const summary = String(res?.summary || (res?.ok === false ? '执行失败' : '已执行')).slice(0, 160)

        if (res?.interrupted === 'human_takeover') {
          humanTakeover = true
          humanTakeoverText = formatCuDualTakeoverText(winLine || String(res.window_line || ''))
          stepResults.push({ verb: cmd.verb, raw: cmd.raw, ok: false, summary: '用户接管键鼠', error: 'human_takeover' })
          burstResults.push(stepResults[stepResults.length - 1]!)
          archiveLog(`S1 ${step} 执行中断(人工接管): ${cmd.raw}`)
          return 'takeover' as const
        }

        const ok = res?.ok !== false
        stepResults.push({ verb: cmd.verb, raw: cmd.raw, ok, summary, error: ok ? undefined : summary })
        burstResults.push(stepResults[stepResults.length - 1]!)
        if (ok) actionsExecuted++
        else { burstHadFailure = true }
        tools.push({ args: runArgs, summary, ok })
        archiveLog(`S1 ${step} 执行: ${cmd.raw} -> ${ok ? 'ok' : 'fail'} (${summary}, ${ms}ms)`)

        if (cmd.toolArgs.action === 'mouse_down' && ok) lastLeftButtonDown = true
        if (cmd.toolArgs.action === 'mouse_up') lastLeftButtonDown = false
        if (ok && POINTER_ACTIONS.has(String(cmd.toolArgs.action)) && Number.isFinite(cmd.toolArgs.x) && Number.isFinite(cmd.toolArgs.y)) {
          lastCrosshair = { x: Number(cmd.toolArgs.x), y: Number(cmd.toolArgs.y) }
          lastCrosshairSurface = surfaceKeyOf(refFrameForCoords)
        } else if (ok && cmd.verb === 'drag' && Number.isFinite(cmd.toolArgs.to_x)) {
          lastCrosshair = { x: Number(cmd.toolArgs.to_x), y: Number(cmd.toolArgs.to_y) }
          lastCrosshairSurface = surfaceKeyOf(refFrameForCoords)
        }

        // 安全护栏：动作失败时不再执行同批旧画面的后续盲坐标动作，剩余动作交下一轮看新图再决策
        if (!ok || res?.partial === true) {
          dropRemainingQueueActions()
          st.stopFeed = true
          return 'stop_burst' as const
        }
        return 'ok' as const
      }

      const producer: Promise<LlmOut> = (async () => {
        const parser = new CuLineStreamParser()
        const pushCmds = (cmds: CuLineCommand[]): boolean => {
          for (const c of cmds) {
            if (st.stopFeed) return false
            q.push(c)
            notify()
            if (c.kind === 'done' || c.kind === 'escalate') {
              st.stopFeed = true
              return false
            }
          }
          return true
        }
        try {
          const llmRes = await callLlm('fast', memory.messages(), (delta) => {
            rawChunks.push(delta)
            if (st.stopFeed) return false
            return pushCmds(parser.feed(delta))
          })
          if (!st.stopFeed) pushCmds(parser.flush())
          if (!llmRes.ok) s1StreamError = llmRes.error || 'S1 请求失败'
          s1StreamStatus = llmRes.status
          return llmRes
        } catch (e: any) {
          s1StreamError = String(e?.message || e).slice(0, 200)
          return { ok: false, content: rawChunks.join(''), reasoning: '', usage: emptyUsage(), ttftMs: 0, genMs: 0, decodeMs: 0, status: 0, error: s1StreamError, cancelled: opts.isCancelled() }
        } finally {
          st.streamEnded = true
          notify()
        }
      })()

      const consumer = (async () => {
        while (true) {
          if (!q.length && st.stopFeed) break
          await waitQueue()
          if (opts.isCancelled() || humanTakeover) { st.stopFeed = true; break }
          if (!q.length) {
            if (st.streamEnded || st.stopFeed) break
            continue
          }
          drainSteer()
          if (pendingSteer.length) {
            dropRemainingQueueActions()
            st.stopFeed = true
            steerInterruptedThisTurn = true
            break
          }

          const cmd = q.shift()!
          if (cmd.kind === 'invalid') continue
          if (cmd.kind === 'noop') {
            stepResults.push({ verb: 'noop', raw: cmd.raw, ok: true, summary: 'noop' })
            continue
          }
          if (cmd.kind === 'say') {
            stepResults.push({ verb: 'say', raw: cmd.raw, ok: true, summary: cmd.text })
            continue
          }
          if (cmd.kind === 'done') {
            s1DoneSummary = cmd.text.trim()
            stepResults.push({ verb: 'done', raw: cmd.raw, ok: true, summary: s1DoneSummary })
            q.length = 0
            st.stopFeed = true
            break
          }
          if (cmd.kind === 'escalate') {
            stepResults.push({ verb: 'escalate', raw: cmd.raw, ok: true, summary: cmd.text })
            q.length = 0
            st.stopFeed = true
            break
          }
          if (cmd.kind === 'wait') {
            let left = cmd.ms
            while (left > 0 && !opts.isCancelled() && !humanTakeover) {
              drainSteer()
              if (pendingSteer.length) break
              const tick = Math.min(50, left)
              await sleep(tick)
              left -= tick
            }
            stepResults.push({ verb: 'wait', raw: cmd.raw, ok: true, summary: `waited ${cmd.ms - left}ms` })
            burstResults.push(stepResults[stepResults.length - 1]!)
            continue
          }
          if (cmd.kind === 'action') {
            const r = await runOneAction(cmd)
            if (r === 'takeover' || r === 'stop_burst') {
              st.stopFeed = true
              if (r === 'takeover') q.length = 0
              break
            }
          }
        }
      })()

      let producerOut: LlmOut
      try {
        const settled = await Promise.all([producer, consumer])
        producerOut = settled[0]
      } catch (e: any) {
        producerOut = { ok: false, content: rawChunks.join(''), reasoning: '', usage: emptyUsage(), ttftMs: 0, genMs: 0, decodeMs: 0, status: s1StreamStatus, error: String(e?.message || e), cancelled: opts.isCancelled() }
      }

      s1Steps++
      if (humanTakeover) {
        const partial = rawChunks.join('').trim() || stepResults.map((r) => r.raw).join('\n') || '# interrupted by user'
        memory.appendAssistant(`${partial}\n# interrupted by user`, `fast_interrupted_${step}`)
        finalStatus = 'stopped'
        finalText = humanTakeoverText || formatCuDualTakeoverText(lastWindowLine)
        break
      }
      if (opts.isCancelled() || opts.externalSignal?.aborted) {
        finalStatus = 'stopped'
        finalText = '已停止桌面操作，已完成的步骤不会重做。'
        break
      }
      const rawActionText = rawChunks.join('').trim() || producerOut.content.trim() || 'noop'
      memory.appendAssistant(rawActionText, `fast_reply_step_${step}`)
      if (s1DoneSummary) lastS1DoneSummary = s1DoneSummary

      const executedActionCountInTurn = stepResults.filter((r) => !['noop', 'say', 'done', 'escalate', 'wait'].includes(r.verb)).length
      if (s1StreamError && executedActionCountInTurn === 0 && stepResults.length === 0) {
        const s = s1StreamStatus
        const hardAuthOrQuota = s === 401 || s === 403 || s === 404 || s === 429 || /quota|欠费|Arrearage|AllocationQuota/i.test(s1StreamError)
        if (hardAuthOrQuota) {
          finalStatus = 'error'
          finalText = `桌面操控模型请求失败（HTTP ${s || 0}）：${s1StreamError}`
          return {
            ok: false, text: finalText, status: 'error', fallbackRecommended: actionsExecuted === 0,
            actionsExecuted, s1Steps, s2Steps, elapsedMs: Date.now() - t0, usage,
            ttftAvgMs: ttftCount ? Math.round(ttftSumMs / ttftCount) : 0, ttftFirstMs, ttftSumMs, ttftCount, genMs: genMsTotal, decodeMs: decodeMsTotal,
            lastPromptTokens, lastCachedTokens, tools,
          }
        }
      }

      drainSteer()
      const steered = steerInterruptedThisTurn || pendingSteer.length > 0
      const sayCmds = stepResults.filter((r) => r.verb === 'say' && r.summary.trim()).map((r) => r.summary.trim())

      const hasRealAction = stepResults.some((r) => r.verb !== 'noop')
      const hadGuiAction = stepResults.some((r) => !['say', 'done', 'noop', 'escalate'].includes(r.verb))
      const isPureWait = stepResults.length > 0 && stepResults.every((r) => r.verb === 'wait')
      const fastEscalated = stepResults.some((r) => r.verb === 'escalate')
      const fastEmittedDone = stepResults.some((r) => r.verb === 'done')
      if (hadGuiAction) anyGuiExecutedInTask = true

      if (hadGuiAction && settleMs > 0) await sleep(settleMs)
      const postRawFrame = hadGuiAction ? await opts.captureFrame().catch(() => null) : null
      const basePostFrame = postRawFrame || pendingPostModelFrame || firstFrame
      const crosshairPt: { x: number; y: number } | null = lastCrosshair as { x: number; y: number } | null
      const crosshairSameWindow = !lastCrosshairSurface || lastCrosshairSurface === surfaceKeyOf(basePostFrame)
      const { modelFrame: annotatedPost, markerPt } = await withCrosshair(basePostFrame, hadGuiAction && !isPureWait && crosshairSameWindow ? crosshairPt : null)
      if (postRawFrame) {
        pendingPostRawUrl = postRawFrame.url
        pendingPostModelFrame = annotatedPost
        const meta = saveFrameToDisk(postRawFrame.url, `s1_${step}`, postRawFrame.width, postRawFrame.height)
        archiveLog(`Step ${step} 后最新画面（${postRawFrame.width}x${postRawFrame.height}）`, meta)
      }

      let cycleLen = 0
      let repeatedSameAction = false
      if (isPureWait) {
        consecutiveWaits++
        const waitCap = 8
        repeatedSameAction = consecutiveWaits >= waitCap
      } else {
        consecutiveWaits = 0
        const stepSignature = stepResults.map((r) => r.raw.trim().toLowerCase()).join('|')
        if (hadGuiAction && stepSignature) {
          recentSignatures.push(stepSignature)
          if (recentSignatures.length > 8) recentSignatures.shift()
        }
        cycleLen = detectCuActionCycle(recentSignatures)
        repeatedSameAction = cycleLen > 0
      }

      const previousActionSummary = stepResults.length
        ? stepResults.map((r) => `${r.raw} -> ${r.ok ? 'OK' : `ERR(${r.error || r.summary})`}`).join('; ') + (markerPt ? ` (red crosshair marks exact landing point ${Math.round(markerPt.x)}, ${Math.round(markerPt.y)})` : '')
        : ''
      pendingSummary = previousActionSummary

      const fastStopped =
        (!stepResults.length) ||
        fastEmittedDone ||
        fastEscalated ||
        (!hadGuiAction) ||
        repeatedSameAction ||
        (burstSteps >= maxBurstSteps) ||
        (step >= maxStepsPerTask)

      if (!fastStopped && !steered) {
        fromReflect = false
        continue
      }
      if (steered) {
        // 现场指导最高优先级：直接回 S1 下一轮处理新指令（consumeSteerBlock 在下一轮开头消费并作废 activePlan）
        fromReflect = false
        activePlan = ''
        continue
      }

      const hadError = burstResults.some((r) => !r.ok) || burstHadFailure
      const hitBurstCap = burstSteps >= maxBurstSteps && !fastEmittedDone
      const emptyStop = stepResults.length === 0
      const fastGaveUpNoop = !hasRealAction

      let needsReflect =
        reflectMode === 'always' ||
        anyGuiExecutedInTask ||
        fastEscalated ||
        fastGaveUpNoop ||
        hadError ||
        repeatedSameAction ||
        hitBurstCap ||
        emptyStop

      if (!needsReflect) {
        finalStatus = 'completed'
        finalText = cleanFinalText(s1DoneSummary || lastSayText(sayCmds) || rawActionText || '已完成处理。')
        break
      }

      let loopNote = ''
      if (cycleLen > 0) {
        loopNote = `Fast executor entered a ${cycleLen}-step repeating loop (${recentSignatures.slice(-cycleLen).join(' -> ')}). Abandon this failing sequence and choose a completely different strategy toward the main goal.`
      } else if (consecutiveWaits >= 6) {
        loopNote = `Fast executor waited ${consecutiveWaits} consecutive steps without acting. Check the latest screen state and decide whether to act now or conclude.`
      } else if (fastGaveUpNoop) {
        loopNote = 'Fast executor emitted noop without acting on the user\'s direct request. Do not leave a user request unanswered: set task_completed=false, should_continue=true, and instruct the fast executor to reply via `say "..."` + `done` or perform the requested action.'
      }

      const decision = await runS2Phase(step, annotatedPost, burstResults, loopNote)
      burstResults = []
      burstHadFailure = false
      burstSteps = 0
      recentSignatures.length = 0
      consecutiveWaits = 0
      fromReflect = true

      if (!decision) {
        // S2 传输层重试仍失败：不无限卡死，给 S1 一次无旧计划自行看新图推进机会（下轮 S1 再停会再叫 S2）
        fromReflect = false
        activePlan = ''
        continue
      }

      archiveLog(`S2 决策: task_completed=${decision.taskCompleted} should_continue=${decision.shouldContinue} plan=${decision.nextActionPlan.slice(0, 160)}`)

      if (decision.taskCompleted) {
        const planSay = extractSayFromPlan(decision.nextActionPlan)
        finalStatus = 'completed'
        finalText = cleanFinalText(planSay || s1DoneSummary || lastSayText(sayCmds) || (decision.nextActionPlan && !/^(click|type|open_app|press|hotkey)\b/i.test(decision.nextActionPlan) ? decision.nextActionPlan : '') || '已完成操作。')
        break
      }
      if (!decision.shouldContinue) {
        const planSay = extractSayFromPlan(decision.nextActionPlan)
        finalStatus = 'paused'
        finalText = cleanFinalText(planSay || decision.nextActionPlan || s1DoneSummary || '任务尚未完成，已暂停等待你的处理；处理好后回复「继续」即可接着执行。')
        break
      }

      lastS1DoneSummary = ''
      activePlan = decision.nextActionPlan
    }

    if (!finalText) {
      if (finalStatus === 'stopped') finalText = humanTakeoverText || '已停止桌面操作，已完成的步骤不会重做。'
      else if (step >= maxStepsPerTask) {
        finalStatus = 'limit'
        finalText = cleanFinalText(lastS1DoneSummary || '已达到本回合桌面操作步数上限，回复「继续」可接着执行剩余部分。')
      } else {
        finalStatus = 'completed'
        finalText = cleanFinalText(lastS1DoneSummary || '本回合桌面操控已结束。')
      }
    }
  } finally {
    if (lastLeftButtonDown) {
      try { await opts.runTool({ action: 'mouse_up', observe: false, __skipPanelShot: true }) } catch { /* 忽略 */ }
      lastLeftButtonDown = false
    }
  }

  if (runDir) {
    try { fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify({ goal: opts.goal, status: finalStatus, text: finalText, s1Steps, s2Steps, actionsExecuted, usage, elapsedMs: Date.now() - t0 }, null, 2), 'utf8') } catch { /* 忽略 */ }
  }

  return {
    ok: finalStatus === 'completed' || finalStatus === 'paused',
    text: finalText,
    status: finalStatus,
    actionsExecuted,
    s1Steps,
    s2Steps,
    elapsedMs: Date.now() - t0,
    usage,
    ttftAvgMs: ttftCount ? Math.round(ttftSumMs / ttftCount) : 0,
    ttftFirstMs,
    ttftSumMs,
    ttftCount,
    genMs: genMsTotal,
    decodeMs: decodeMsTotal,
    lastPromptTokens,
    lastCachedTokens,
    tools,
  }
}
