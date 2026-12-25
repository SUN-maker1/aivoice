// MiniSkydive 非实时 Skydive 双模循环（S1 FAST_ACTION / S2 LOW_THINK_REFLECT）——参考官方仓库 MiG-NJU/MiniSkydive 并按 Windows 实测加固。
//  1) 共享上下文与同一不可变 system prompt：S1 与 S2 在同一个 append-only CuAppendMemory 上追加 user/assistant，
//     共用同一 prompt_cache_key；S2 的 JSON 回复原样写回共享记忆（S2 thinking tokens 绝不入库）；
//     同一会话跨任务复用该记忆（任务结束 pruneOldImages(3) 只裁旧图保留最近 3 帧，全文本保留），让「继续/然后…」接得上上文；
//  2) S1（FAST_ACTION）：off 思考、max_tokens 768、temperature 0.1、流式纯文本命令行，行闭合即逐条执行；
//     桌面导航默认 1 行 1 动作；groupable=false（open_app/long_press/drag/file_paste 等）执行后强制断队列先看新图；
//     非法/未识别命令先把解析错误喂回 S1 原地重试（最多 2 次，不惊动 S2）；只把真实执行/消费过的命令行写回 assistant 记忆；
//  3) S2（LOW_THINK_REFLECT）：默认 low、max_tokens 2048（可用 s2MaxTokens/cu_dual_s2_max_tokens 调）、temperature 0.2、response_format=json_object；
//     工具循环支持 recall_history（文本 + 抽样最多 2 张历史原图）与 run_bash（安全护栏、超时、输出上限）；
//     思考耗尽正文为空或 JSON 解析失败时走官方 client.py 式关思考 JSON rescue（max_tokens 512，最多 4 次），仍失败用干净中文兜底；
//  4) 滚动上下文：128K 窗口（inputBudget = 128K - 4096），超 90% 高水位才纯规则块压缩回滞到 50%（零 LLM 摘要调用）；
//  5) 坐标与截屏：chat.ts 锁定单一显示器固定物理矩形抓屏（BitBlt，Skydive 悬浮窗已 WDA_EXCLUDEFROMCAPTURE 排除自捕获），
//     同一显示器内 W×H 与原点恒定；crosshair 存图像内坐标并按源/目标物理矩形换算到新图，不夹到边缘；S1 解析到 done 后停队列但继续读完流拿真实 usage；
//  安全与边界：所有 GUI 动作仍经 runTool（handleDesktopTool）执行；编辑≠发表写入 S1/S2 协议并在 chat.ts 出口接成果核验；
//  人工闸门 escalate 与连续空等直接交还人类不空转；人工接管、连续 2 次 S2 传输失败、连续 3 次 S2 无新进展均停止循环；
//  鼠标左键按住退出兜底松开；模型与外部思考主档完全跟随用户，绝不写 config.json 或改 UI 档位。

import fs from 'node:fs'
import path from 'node:path'
import { apiRoot, authHeaders } from '../../config.js'
import { thinkingParams } from '../../llm.js'
import { awaitProviderSlot, providerRpm, providerReqKey, isQuotaExhausted } from '../../failover.js'
import { CuAppendMemory, estimateCuTextTokens, formatCuTs } from './cuAppendMemory.js'
import { CuLineStreamParser, parseCuCommandLine, type CuLineCommand, type CuToolArgs } from './cuLineProtocol.js'
import {
  parseCuRecallDirective, recallCuArchive, cuRecallFrameDataUrl,
  parseCuBashDirective, runCuSafeBash,
  type CuArchiveEntry, type CuRecallFrameMeta,
} from './cuDualTools.js'
import { recordLatency } from './cuLatency.js'
import { claimsPublishedOrSent, hasNoSendConstraint, isPublishOrSendGoal } from './cuOutcomeGate.js'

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
  s2MaxTokens?: number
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
  verifyOutcome?: (claimText: string, imageUrl: string) => Promise<{ hold: boolean; verified: boolean; reason: string; error: string }>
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
  outcomeChecked?: boolean
  outcomeVerified?: boolean
  tools: Array<{ args: Cfg; summary: string; ok: boolean }>
}

export interface CuDualReflection {
  taskCompleted: boolean
  shouldContinue: boolean
  nextActionPlan: string
}

const FAST_OUTPUT_HINT = '只输出纯文本命令行（无旁白/围栏）：同一画面内确定的连续动作（点输入框→打字→同页按钮）可连写 2~5 行，会切窗口/新页面布局的动作写 1 行看新图。确认完成后写 done "结果"。'

/** 软件无关紧凑共享协议：语法、固定坐标系约束、Windows 通用习惯、编辑≠发表与人工边界；具体场景诀窍走用户 Custom instructions。 */
export function buildCuDualSharedSystemPrompt(): string {
  return `你是 Windows 桌面操控代理，按最后一条用户消息开头的标签工作：[MODE: FAST_ACTION] 是快执行，[MODE: LOW_THINK_REFLECT] 是慢规划核验。历史消息与截图是共享上下文，用户本次目标是唯一任务边界。

【坐标与画面（通用）】
- 所有 X Y 坐标指当前最新附图的图内像素，范围 X 0..W、Y 0..H（以消息中 Screenshot resolution 的 W×H 为准）。超出范围的坐标会被本地拒绝不执行；切换显示器或窗口变化时尺寸会变，禁止照抄旧图或计划里的像素数字，按当前这张图重新定位。
- 动作后附图上的红色十字准星标的是上一击的真实落点，用于校准偏差。
- 元规则：以最新截图反馈为准；目标已在画面里就直接操作，不要重复导航搜索；动作没产生预期效果就换交互方式，不要原地盲重。

【[MODE: FAST_ACTION] 输出协议】
- 只输出纯文本命令行：一行一条命令，不写旁白、不加 markdown 围栏、不输出 JSON 或工具调用标签。
- 命令语法：
  open_app "应用名"
  open_url "网址"
  move X Y
  click X Y [left|right|middle]
  double_click X Y
  right_click X Y
  long_press X Y [ms]
  mouse_down X Y
  mouse_up X Y
  click_text "文字"
  drag X1 Y1 X2 Y2
  type "文字"
  type_enter "文字"
  file_paste "文件绝对路径"
  press KEY
  hotkey KEY+KEY
  scroll X Y DX DY
  wait MS
  say "一句话"
  escalate "原因"
  noop
  done "结果摘要"
  （type 只输入不回车，type_enter 输入后回车；file_paste 把本地文件粘贴进当前已聚焦窗口，粘贴后必须先看新图确认文件已进去再决定是否回车；scroll DY>0 向下、DY<0 向上、DX>0 向右，单位像素。）
- 通用 Windows 习惯：启动或切换软件优先 open_app "名称"，不要按 Win 键或开始菜单搜索；打开网页优先 open_url，不要手点地址栏；组合键用 ctrl+...；wait 保持 300~1500ms。
- 节奏：同一屏幕内位置确定、不会打开新窗口/新页面的连续动作（如点输入框 → type → 点同页保存/提交按钮）可一次连写 2~5 行提高效率（系统会自动在每步间留短间隔，连写行之间不要写 wait）。会打开新窗口/改变页面布局、长按、不确定落点的动作每次只写 1 行看新图。若必须在动作后看新图才能确认是否完成，先只输出动作行，下一轮看图确认后再写 done "结果"（不要在没看结果图时提前 done）。open_app、long_press、drag、file_paste 等原语执行后系统会强制先看新图再跑后续动作。无需桌面动作即可回答时写 say 后接 done；需要查本地文件/日志或回放早期历史才能完成时写 escalate 交慢规划器；遇到登录/扫码/验证码/需手机确认等必须本人处理的环节，写 escalate "需要人工：具体原因"，不要连续 wait 空等。
- 目标身份核对：输入文字或保存前，先确认当前窗口标题/标签页与目标文件或页面一致（软件有多个标签页或多个窗口时，先点到正确目标再输入，不要在错误标签里打字保存）；刚关闭弹窗或切换窗口后先看清新界面再估后续坐标。
- 安全底线：用户没明确要求发送/发表/提交/付款时，绝不执行发送/发表/提交类动作（编辑或填写完成即可；即使 planner 计划要求点击发送/发表，只要与用户目标冲突也一律以用户目标为准拒绝执行）。遇到登录/扫码/验证码等人工环节不硬闯，遇到人工接管/急停立即停手不抢键鼠。

【[MODE: LOW_THINK_REFLECT] 输出协议】
- 只输出一个合法 JSON 对象（无围栏、无多余文字），字段严格为：
  {"task_completed":true或false,"should_continue":true或false,"next_action_plan":"字符串"}
- 核验纪律：只凭最新真实截图与执行结果判断用户目标的每一项要求是否已达成；区分输入框草稿/附件预览与已发送气泡/已发表动态；绝不把未发生的桌面变化判为完成，也绝不擅自扩大用户目标——用户只让编辑/填写/草稿时，完成编辑即目标达成，严禁把点击发送/发表按钮写进 next_action_plan。
- 决策规则：
  1) 目标已全部达成：task_completed=true, should_continue=false, next_action_plan=""（若要向用户汇报查得的信息，在 next_action_plan 写 say "结论"，或写结论摘要）。
  2) 还需执行：task_completed=false, should_continue=true，next_action_plan 写简明的有序下一步计划：以目标元素外观/方位语义描述为主，紧邻下一步可附当前附图 0..W/0..H 内坐标（注明基于哪张 W×H 图；后续尺寸变化时由 S1 按新图重新定位，不得盲抄像素）；若在循环打转，放弃旧走法换一个不同策略。
  3) 确实无法继续或需人工处理（登录/扫码/验证码/手机确认）：task_completed=false, should_continue=false，next_action_plan 用一句明确中文告诉用户要做什么（例如「请在手机上确认 QQ 登录后回复继续」）。
- 工具指令语法（仅在确需查早期历史或本机文件/日志时使用；在 next_action_plan 第一行单独写一条指令，系统执行后会把结果再交给你判断，不要连续空查）：
  recall_history HH:MM:SS HH:MM:SS | recall_history last 5m | recall_history turns A-B | recall_history seq A-B（可附关键词）：返回该区间操作记录及抽样历史截图。
  run_bash <cmd 命令>：在会话归档目录执行只读检查命令（如 dir / type / findstr / tasklist，Windows cmd 语法，不要加 cmd /c 前缀；禁止启动程序、激活窗口或模拟键鼠），返回 exit_code/stdout/stderr。`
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
const HUMAN_GATE_ESCALATE_RE = /需要人工|登录|扫码|二维码|验证码|手机确认|本人操作|手动登录|人脸识别/
const HUMAN_GATE_NOTE_RE = /登录|扫码|二维码|验证码|手机确认|确认登录|授权|密码/

const dualMemoryPool = new Map<string, { memory: CuAppendMemory; windowTokens?: number; lastUse: number }>()
export function _resetCuDualMemoryPoolForTest(): void {
  dualMemoryPool.clear()
}

function estimateCuMessagesTokens(messages: Array<{ role: string; content: any }>): number {
  let total = 0
  for (const m of messages) {
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part?.type === 'text') total += estimateCuTextTokens(String(part.text || ''))
        else if (part?.type === 'image_url') total += 900
      }
    } else {
      total += estimateCuTextTokens(String(m.content || ''))
    }
    total += 4
  }
  return total
}

export async function runCuDualLoop(opts: CuDualLoopOpts): Promise<CuDualLoopResult> {
  const t0 = Date.now()
  const doFetch = opts.llmFetch || fetch
  const sleep = opts.sleepFn || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const s2Level = String(opts.s2ThinkLevel || 'low').toLowerCase() === 'off' ? 'off' : 'low'
  const s2MaxTokens = clampNum(Number(opts.s2MaxTokens) || 2048, 256, 6144)
  const reflectMode = opts.reflectMode === 'always' ? 'always' : 'smart'
  const maxStepsPerTask = clampNum(Number(opts.maxS1Steps) || 36, 4, 120)
  const maxBurstSteps = clampNum(Number(opts.maxBurstSteps) || 12, 3, 24)
  const slowMaxToolRounds = clampNum(Number(opts.slowMaxToolRounds) || 2, 1, 12)
  const allowSlowBash = opts.allowSlowBash !== false
  const slowBashTimeoutSec = Math.max(1, Number(opts.slowBashTimeoutSec) || 30)
  const settleMs = Math.max(0, Math.min(600, Number(opts.postActionSettleMs ?? 100)))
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
      max_tokens: isFast ? 768 : s2MaxTokens,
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
      const tQueue0 = Date.now()
      const queued = await awaitProviderSlot(reqKey, providerRpm(opts.prov))
      const queueWaitMs = Date.now() - tQueue0
      if (queued > 0.5) emitStatus('rate_limited', { wait: Math.round(queued * 10) / 10, queued: true })

      const body: Cfg = { ...baseBody }
      if (!stripCacheKey) body.prompt_cache_key = sharedCacheKey
      if (stripRespFormat) delete body.response_format

      const ac = new AbortController()
      const onExtAbort = () => { try { ac.abort() } catch { /* 忽略 */ } }
      if (opts.externalSignal) opts.externalSignal.addEventListener('abort', onExtAbort, { once: true })
      let gotToken = false
      const totalTimer = setTimeout(() => { try { ac.abort() } catch { /* 忽略 */ } }, llmTimeoutMs)
      const firstTimer = setTimeout(() => { if (!gotToken) { try { ac.abort() } catch { /* 忽略 */ } } }, isFast ? 8_000 : llmTimeoutMs)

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
          const canRetry = attempt < maxAttempts - 1 && (status === 429 || status >= 500 || status === 0) && !isQuotaExhausted(status, errText)
          if (canRetry) {
            const ra = Math.max(0, Number(retryAfterHeader) || 0) * 1000
            const backoff = status === 429 ? Math.min(5000, ra || (500 * (attempt + 1) + Math.floor(Math.random() * 200))) : 900 * (attempt + 1)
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
          let stopFeedLocal = false
          let sseError: { status: number; message: string } | null = null
          let graceTimer: ReturnType<typeof setTimeout> | null = null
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
                // 200 SSE 流内嵌 error 帧（中转站余额不足/欠费/限流常走这里）：如实报真实状态，不吞成空输出重试
                if (ev?.error && typeof ev.error === 'object' && !Array.isArray(ev.choices)) {
                  const eObj = ev.error
                  const msg = `${String(eObj.code || eObj.type || '')} ${String(eObj.message || JSON.stringify(eObj))}`.trim().slice(0, 300)
                  const codeNum = Number(eObj.code)
                  const mAuth = /\b(401|403)\b/.exec(msg)
                  const st = isQuotaExhausted(0, msg) || /\b402\b/.test(msg) ? 402
                    : Number.isFinite(codeNum) && codeNum >= 400 && codeNum < 600 ? codeNum
                    : /\b429\b/.test(msg) ? 429
                    : mAuth ? Number(mAuth[1]) : 400
                  sseError = { status: st, message: msg }
                  doneSeen = true
                  break
                }
                if (ev.usage) {
                  const rawCached = ev.usage.prompt_tokens_details?.cached_tokens ?? ev.usage.prompt_cache_hit_tokens ?? ev.usage.cached_tokens ?? 0
                  u = {
                    prompt: Number(ev.usage.prompt_tokens || 0) || 0,
                    completion: Number(ev.usage.completion_tokens || 0) || 0,
                    cached: Number(rawCached) || 0,
                  }
                }
                if (stopFeedLocal) continue
                const ch = ev.choices?.[0]
                const dc = typeof ch?.delta?.content === 'string' ? ch.delta.content : ''
                if (dc) {
                  if (!gotToken) { gotToken = true; ttft = Date.now() - start; decodeStart = Date.now() }
                  content += dc
                  const keepGoing = onFastDelta ? onFastDelta(dc) : true
                  if (keepGoing === false) {
                    stopFeedLocal = true
                    graceTimer = setTimeout(() => { try { void reader.cancel() } catch { /* 忽略 */ } }, 1500)
                  }
                }
              }
            }
          } finally {
            if (graceTimer) clearTimeout(graceTimer)
            try { reader.releaseLock() } catch { /* 忽略 */ }
          }
          clearTimeout(totalTimer); clearTimeout(firstTimer)
          if (sseError) {
            return { ok: false, content, reasoning: '', usage: u, ttftMs: ttft, genMs: Date.now() - start, decodeMs: 0, status: sseError.status, error: sseError.message, cancelled: opts.isCancelled() }
          }
          const end = Date.now()
          if (!u.prompt && content) u.prompt = estimateCuMessagesTokens(messages)
          if (!u.completion && content) u.completion = Math.max(1, Math.ceil(content.length / 3))
          usage.prompt += u.prompt; usage.completion += u.completion; usage.cached += u.cached; usage.rounds += 1
          lastPromptTokens = u.prompt; lastCachedTokens = u.cached
          genMsTotal += end - start
          if (ttft) { ttftSumMs += ttft; ttftCount++; if (!ttftFirstMs) ttftFirstMs = ttft }
          if (decodeStart && end > decodeStart) decodeMsTotal += (end - decodeStart)
          try { recordLatency({ kind: 'llm_round', action: 'cu_dual_s1', elapsed_ms: end - start, ttft_ms: ttft, queue_ms: queueWaitMs, prompt: u.prompt, completion: u.completion, cached: u.cached, model: opts.model }) } catch { /* 忽略 */ }
          return { ok: content.trim().length > 0 || gotToken, content, reasoning: '', usage: u, ttftMs: ttft, genMs: end - start, decodeMs: decodeStart ? Math.max(0, end - decodeStart) : 0, status: 200, error: content.trim() ? '' : 'S1 返回空内容', cancelled: opts.isCancelled() }
        } else {
          const data: any = await res.json().catch(() => null)
          clearTimeout(totalTimer); clearTimeout(firstTimer)
          const end = Date.now()
          if (!data) return { ok: false, content: '', reasoning: '', usage: u, ttftMs: 0, genMs: end - start, decodeMs: 0, status: 200, error: 'S2 返回非 JSON 响应', cancelled: false }
          if (data.error && typeof data.error === 'object') {
            const eObj = data.error
            const msg = `${String(eObj.code || eObj.type || '')} ${String(eObj.message || JSON.stringify(eObj))}`.trim().slice(0, 300)
            const codeNum = Number(eObj.code)
            const st = isQuotaExhausted(0, msg) || /\b402\b/.test(msg) ? 402 : Number.isFinite(codeNum) && codeNum >= 400 && codeNum < 600 ? codeNum : 400
            return { ok: false, content: '', reasoning: '', usage: u, ttftMs: 0, genMs: end - start, decodeMs: 0, status: st, error: msg, cancelled: false }
          }
          const uRaw = data.usage || {}
          const rawCached = uRaw.prompt_tokens_details?.cached_tokens ?? uRaw.prompt_cache_hit_tokens ?? uRaw.cached_tokens ?? 0
          u = { prompt: Number(uRaw.prompt_tokens || 0) || 0, completion: Number(uRaw.completion_tokens || 0) || 0, cached: Number(rawCached) || 0 }
          if (!u.prompt) u.prompt = estimateCuMessagesTokens(messages)
          const msg = data.choices?.[0]?.message || {}
          content = String(msg.content || '').trim()
          reasoning = String(msg.reasoning_content || msg.reasoning || '').trim()
          usage.prompt += u.prompt; usage.completion += u.completion; usage.cached += u.cached; usage.rounds += 1
          lastPromptTokens = u.prompt; lastCachedTokens = u.cached
          genMsTotal += end - start
          try { recordLatency({ kind: 'llm_round', action: 'cu_dual_s2', elapsed_ms: end - start, queue_ms: queueWaitMs, prompt: u.prompt, completion: u.completion, cached: u.cached, model: opts.model }) } catch { /* 忽略 */ }
          return { ok: true, content, reasoning, usage: u, ttftMs: end - start, genMs: end - start, decodeMs: 0, status: 200, error: '', cancelled: opts.isCancelled() }
        }
      } catch (e: any) {
        clearTimeout(totalTimer); clearTimeout(firstTimer)
        const cancelled = opts.isCancelled() || !!opts.externalSignal?.aborted
        const isTimeout = e?.name === 'AbortError' && !cancelled
        errText = isTimeout ? `请求超时（${Math.round(llmTimeoutMs / 1000)}s 未收完）` : String(e?.message || e).slice(0, 200)
        if (cancelled) return { ok: false, content, reasoning, usage: u, ttftMs: ttft, genMs: Date.now() - start, decodeMs: 0, status: 0, error: '已取消', cancelled: true }
        const timeoutRetryExhausted = isTimeout && !isFast && attempt >= 1
        if (attempt < maxAttempts - 1 && !timeoutRetryExhausted) {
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
  const poolKey = `${opts.convId || 'conv'}::${opts.model}`
  const poolNow = Date.now()
  for (const [k, v] of dualMemoryPool) if (poolNow - v.lastUse > 2 * 3600_000) dualMemoryPool.delete(k)
  const pooled = dualMemoryPool.get(poolKey)
  const canReuseMemory = !!pooled && pooled.windowTokens === opts.windowTokens && pooled.memory.systemPrompt === sharedSystemPrompt
  const memory = canReuseMemory
    ? pooled!.memory
    : new CuAppendMemory({
        systemPrompt: sharedSystemPrompt,
        windowTokens: opts.windowTokens,
        reserveOutputTokens: 4096,
        evictHighRatio: 0.9,
        evictTargetRatio: 0.5,
        imageTokenEstimate: 900,
      })
  if (canReuseMemory) memory.pruneOldImages(3)

  const firstMeta = saveFrameToDisk(firstFrameRaw.url, 'initial', firstFrameRaw.width, firstFrameRaw.height)
  const firstFrame: CuDualFrame = firstFrameRaw
  let lastCrosshairImg: { x: number; y: number } | null = null
  let lastCrosshairSrcFrame: CuDualFrame | null = null
  let lastCrosshairSurface = ''
  const surfaceKeyOf = (f: CuDualFrame) => `${f.hwnd || 0}:${f.originX ?? 0},${f.originY ?? 0}`
  let lastWindowLine = ''
  let lastLeftButtonDown = false

  const crosshairForFrame = (f: CuDualFrame): { x: number; y: number } | null => {
    if (!lastCrosshairImg) return null
    const src = lastCrosshairSrcFrame
    if (src && src.originX != null && src.originY != null && Number(src.physW) > 0 && Number(src.physH) > 0
      && f.originX != null && f.originY != null && Number(f.physW) > 0 && Number(f.physH) > 0) {
      const fx = src.originX + (lastCrosshairImg.x / src.width) * Number(src.physW)
      const fy = src.originY + (lastCrosshairImg.y / src.height) * Number(src.physH)
      if (fx < Number(f.originX) || fy < Number(f.originY) || fx > Number(f.originX) + Number(f.physW) || fy > Number(f.originY) + Number(f.physH)) return null
      return { x: Math.round(((fx - Number(f.originX)) / Number(f.physW)) * f.width), y: Math.round(((fy - Number(f.originY)) / Number(f.physH)) * f.height) }
    }
    if (surfaceKeyOf(f) !== lastCrosshairSurface) return null
    return { x: lastCrosshairImg.x, y: lastCrosshairImg.y }
  }

  const withCrosshair = async (f: CuDualFrame, pt: { x: number; y: number } | null): Promise<{ modelFrame: CuDualFrame; marker: boolean; markerPt: { x: number; y: number } | null }> => {
    if (!pt || pt.x < 0 || pt.y < 0 || pt.x > f.width || pt.y > f.height) {
      return { modelFrame: f, marker: false, markerPt: null }
    }
    const ann = await drawCuCrosshair(f.url, pt)
    if (ann) return { modelFrame: { ...f, url: ann.url, width: ann.width, height: ann.height }, marker: true, markerPt: { x: pt.x, y: pt.y } }
    return { modelFrame: f, marker: false, markerPt: null }
  }

  const ciBlock = formatCuCustomInstructionsBlock(opts.customInstructions)
  const skillBlock = `${ciBlock ? ciBlock + '\n\n' : ''}${opts.extraNote ? String(opts.extraNote).trim() + '\n\n' : ''}`
  const histBlock = !canReuseMemory && opts.historyBrief ? `Recent conversation context (for pronoun/follow-up reference):\n${opts.historyBrief}\n\n` : ''
  const initialUserText =
    `[MODE: FAST_ACTION]\n` +
    `Timestamp: ${formatCuTs(Date.now())}\n` +
    `User request (user): ${opts.goal}\n\n` +
    `${histBlock}${skillBlock}` +
    (canReuseMemory ? '(Continuing in the same session: earlier turns above are previous completed/paused tasks; follow ONLY the latest user request above and the latest attached screenshot.)\n' : '') +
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

  let s2FailStreak = 0
  let s2InvalidStreak = 0
  let s2RescueCalls = 0

  const runS2JsonRescue = async (reasoning: string): Promise<{ decision: CuDualReflection; rawJson: string } | null> => {
    if (s2RescueCalls >= 4 || opts.isCancelled() || opts.externalSignal?.aborted) return null
    s2RescueCalls++
    const baseMessages = memory.messages()
    const last = baseMessages[baseMessages.length - 1]
    if (!last || last.role !== 'user') return null
    const rescueHint =
      `\n\n【系统格式兜底】上一轮思考摘录（供参考）：${String(reasoning || '').slice(-1500)}\n` +
      '请立即停止继续推理，只输出合法 JSON 对象，严格包含 task_completed、should_continue、next_action_plan 三个键；画面证据不足或只完成编辑不要标 task_completed=true，也不要安排用户未要求的发表/发送动作。'
    const rescueMsgs = baseMessages.slice(0, -1)
    if (Array.isArray(last.content)) {
      const cloned = last.content.map((p: any) => p?.type === 'text' ? { ...p, text: String(p.text || '') + rescueHint } : p)
      if (!cloned.some((p: any) => p?.type === 'text')) cloned.push({ type: 'text', text: rescueHint })
      rescueMsgs.push({ ...last, content: cloned })
    } else {
      rescueMsgs.push({ ...last, content: String(last.content || '') + rescueHint })
    }
    let root = ''
    try { root = apiRoot(opts.prov) } catch { return null }
    await awaitProviderSlot(providerReqKey(opts.prov, opts.model), providerRpm(opts.prov))
    const ac = new AbortController()
    const timer = setTimeout(() => { try { ac.abort() } catch { /* 忽略 */ } }, 20_000)
    const tR = Date.now()
    try {
      const res = await doFetch(`${root}/chat/completions`, {
        method: 'POST',
        headers: { ...authHeaders(opts.prov) },
        body: JSON.stringify({
          model: opts.model,
          messages: rescueMsgs,
          temperature: 0.1,
          max_tokens: 512,
          ...thinkingParams(opts.model, 'off'),
          response_format: { type: 'json_object' },
          prompt_cache_key: sharedCacheKey,
        }),
        signal: ac.signal,
      })
      if (!res.ok) return null
      const data: any = await res.json().catch(() => null)
      const msg = data?.choices?.[0]?.message
      const content = String(msg?.content || '').trim()
      const uRaw = data?.usage || {}
      const u = {
        prompt: Number(uRaw.prompt_tokens || 0) || estimateCuMessagesTokens(rescueMsgs),
        completion: Number(uRaw.completion_tokens || 0) || Math.max(1, Math.ceil(content.length / 3)),
        cached: Number(uRaw.prompt_tokens_details?.cached_tokens ?? uRaw.prompt_cache_hit_tokens ?? 0) || 0,
      }
      usage.prompt += u.prompt; usage.completion += u.completion; usage.cached += u.cached; usage.rounds += 1
      try { recordLatency({ kind: 'llm_round', action: 'cu_dual_s2_rescue', elapsed_ms: Date.now() - tR, prompt: u.prompt, completion: u.completion, cached: u.cached, model: opts.model }) } catch { /* 忽略 */ }
      const decision = parseCuDualReflection(content)
      if (!decision) return null
      const rawJson = JSON.stringify({ task_completed: decision.taskCompleted, should_continue: decision.shouldContinue, next_action_plan: decision.nextActionPlan })
      return { decision, rawJson }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  // 共享上下文中的 S2 反思轮（user 与 assistant JSON 都 append 到同一个 memory；思考耗尽/坏 JSON 走官方关思考 rescue）
  const runReflectLlmTurn = async (promptText: string, frame: CuDualFrame | null, extraFrames: CuDualFrame[] = []): Promise<CuDualReflection | null> => {
    s2Steps++
    memory.appendUser(promptText, frame?.url, 'reflect_prompt', extraFrames.length ? extraFrames.map((f) => f.url) : undefined)
    const out = await callLlm('reflect', memory.messages())
    if (!out.ok || out.cancelled) {
      s2FailStreak++
      memory.appendAssistant(JSON.stringify({ task_completed: false, should_continue: true, next_action_plan: '慢规划请求暂时失败；请直接观察最新真实截图谨慎执行紧邻的下一步，不要盲抄旧坐标。' }), 'reflect_transport_fallback')
      return null
    }
    let decision = parseCuDualReflection(out.content)
    let replyToStore = out.content.trim()
    if (decision) {
      s2FailStreak = 0
      s2InvalidStreak = 0
    } else {
      const rescued = await runS2JsonRescue(out.reasoning)
      if (rescued) {
        decision = rescued.decision
        replyToStore = rescued.rawJson
        s2FailStreak = 0
        s2InvalidStreak = 0
      } else {
        s2InvalidStreak++
        if (s2InvalidStreak >= 2) {
          decision = { taskCompleted: false, shouldContinue: false, nextActionPlan: '慢规划连续返回无法解析的内容，已暂停避免误操作。请直接告诉我下一步怎么做，或回复「继续」让我重新观察屏幕执行。' }
        } else {
          decision = {
            taskCompleted: false,
            shouldContinue: true,
            nextActionPlan: '直接根据最新真实截图判断当前进度并执行紧邻的下一步动作（基于当前这张图重新估坐标，不要照抄旧计划像素）。',
          }
        }
        replyToStore = JSON.stringify({ task_completed: decision.taskCompleted, should_continue: decision.shouldContinue, next_action_plan: decision.nextActionPlan })
      }
    }
    memory.appendAssistant(replyToStore || JSON.stringify({ task_completed: decision.taskCompleted, should_continue: decision.shouldContinue, next_action_plan: decision.nextActionPlan }), 'reflect_reply')
    return decision
  }

  const runS2Phase = async (
    outerStep: number,
    postFrame: CuDualFrame | null,
    burstResults: Array<{ verb: string; raw: string; ok: boolean; error?: string; summary?: string; winLine?: string }>,
    loopNote: string,
  ): Promise<CuDualReflection | null> => {
    emitStatus('cu_dual_s2_start', { step: outerStep })
    const s2Start = Date.now()
    const executed = burstResults.length
      ? burstResults.map((r) => `- [${formatCuTs(Date.now())}] ${r.raw} -> ${r.ok ? 'ok' : 'error'} (${(r.summary || r.error || '').slice(0, 90)})${r.winLine ? ` [window: ${r.winLine.slice(0, 70)}]` : ''}`).join('\n')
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
      'Otherwise write a clear ordered milestone plan in next_action_plan (describe target elements visually and by position on the current screenshot; never expand an edit/draft goal into sending/publishing). ' +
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
        const recalled = recallCuArchive(archiveEntries, recallReq, 80, 2)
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
  let burstResults: Array<{ verb: string; raw: string; ok: boolean; summary: string; error?: string; winLine?: string }> = []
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
        if (s && !pendingSteer.includes(s) && pendingSteer.length < 8) {
          pendingSteer.push(s.slice(0, 1000))
          emitStatus('injected', { text: s.slice(0, 1000) })
        }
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
  let pendingInvalidFeedback = ''
  let pendingStepFeedback = ''
  let invalidRetryCount = 0
  let noProgressReflectStreak = 0
  let nonActionStallStreak = 0
  let outcomeNudges = 0
  let outcomeChecked = false
  let outcomeVerified = false

  try {
    while (step < maxStepsPerTask) {
      if (opts.isCancelled() || opts.externalSignal?.aborted) { finalStatus = 'stopped'; break }
      step++
      burstSteps++
      drainSteer()

      let attachFrame: CuDualFrame | null = null
      let fastUserText = ''
      const invalidLinesBlock = pendingInvalidFeedback
        ? `【上一轮未执行命令反馈（这些行没有执行，不要当作已完成）】\n${pendingInvalidFeedback}\n只使用命令清单里的合法命令重新输出；坐标按当前附图 0..W/0..H 重新估。\n`
        : ''
      const invalidBlock = invalidLinesBlock + (pendingStepFeedback ? `${pendingStepFeedback}\n` : '')
      pendingInvalidFeedback = ''
      pendingStepFeedback = ''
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
            const { modelFrame: candModel } = await withCrosshair(cand, crosshairForFrame(cand))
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
          `${invalidBlock}` +
          `Plan from planner (re-ground on current screenshot; user's goal always overrides plan if they conflict):\nExecute the planner's next_action_plan: ${activePlan}\n` +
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
          `${invalidBlock}` +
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

      const stepResults: Array<{ verb: string; raw: string; ok: boolean; summary: string; error?: string; winLine?: string }> = []
      const rawChunks: string[] = []
      const handledRawLines: string[] = []
      const invalidFeedbacks: string[] = []
      const stepNotes: string[] = []
      let stepHadPointerAction = false
      let s1DoneSummary = ''
      let s1StreamError = ''
      let s1StreamStatus = 0
      let steerInterruptedThisTurn = false

      const refFrameForCoords = attachFrame || firstFrame
      // 返回 null 表示坐标超出当前附图 W×H（绝不夹紧到边缘盲发）
      const buildRunArgs = (cmd: Extract<CuLineCommand, { kind: 'action' }>): Cfg | null => {
        const ta: CuToolArgs = { ...cmd.toolArgs, observe: false, __skipPanelShot: true }
        const fw = Number(refFrameForCoords.width) || 0
        const fh = Number(refFrameForCoords.height) || 0
        if (fw > 0 && fh > 0) {
          if (POINTER_ACTIONS.has(String(ta.action)) && Number.isFinite(ta.x) && Number.isFinite(ta.y) && (ta.x < 0 || ta.y < 0 || ta.x > fw || ta.y > fh)) return null
          if (cmd.verb === 'drag' && (ta.x < 0 || ta.y < 0 || ta.to_x < 0 || ta.to_y < 0 || ta.x > fw || ta.y > fh || ta.to_x > fw || ta.to_y > fh)) return null
        }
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
        if (!runArgs) {
          res = {
            ok: false,
            summary: '坐标超出当前附图尺寸，未执行',
            for_model: `坐标超出当前附图尺寸（当前附图 ${refFrameForCoords.width}x${refFrameForCoords.height}，收到 ${cmd.toolArgs.x}, ${cmd.toolArgs.y}），已拒绝点击/长按（绝不夹紧到边缘盲点）。请按当前这一张附图的 W×H 重新看图估坐标，不要沿用上一张不同尺寸图的数字。`,
          }
        } else {
          try {
            res = await opts.runTool(runArgs)
          } catch (e: any) {
            res = { ok: false, summary: `工具执行异常：${String(e?.message || e).slice(0, 120)}`, for_model: String(e?.message || e).slice(0, 120) }
          }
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
        stepResults.push({ verb: cmd.verb, raw: cmd.raw, ok, summary, error: ok ? undefined : summary, winLine })
        burstResults.push(stepResults[stepResults.length - 1]!)
        if (ok) actionsExecuted++
        else { burstHadFailure = true }
        tools.push({ args: runArgs || { raw: cmd.raw }, summary, ok })
        archiveLog(`S1 ${step} 执行: ${cmd.raw} -> ${ok ? 'ok' : 'fail'} (${summary}, ${ms}ms)`)

        if (cmd.toolArgs.action === 'mouse_down' && ok) lastLeftButtonDown = true
        if (cmd.toolArgs.action === 'mouse_up') lastLeftButtonDown = false
        if (ok && POINTER_ACTIONS.has(String(cmd.toolArgs.action)) && Number.isFinite(cmd.toolArgs.x) && Number.isFinite(cmd.toolArgs.y)) {
          lastCrosshairImg = { x: Number(cmd.toolArgs.x), y: Number(cmd.toolArgs.y) }
          lastCrosshairSrcFrame = refFrameForCoords
          lastCrosshairSurface = surfaceKeyOf(refFrameForCoords)
          stepHadPointerAction = true
        } else if (ok && cmd.verb === 'drag' && Number.isFinite(cmd.toolArgs.to_x)) {
          lastCrosshairImg = { x: Number(cmd.toolArgs.to_x), y: Number(cmd.toolArgs.to_y) }
          lastCrosshairSrcFrame = refFrameForCoords
          lastCrosshairSurface = surfaceKeyOf(refFrameForCoords)
          stepHadPointerAction = true
        }

        // 安全护栏 1：动作失败（含越界坐标拒绝）时不再执行后续盲坐标动作
        if (!ok || res?.partial === true) {
          const dropped = dropRemainingQueueActions()
          if (dropped > 0) {
            stepNotes.push(`上一动作未成功，后续 ${dropped} 行连发动作已取消未执行`)
            archiveLog(`动作失败护栏截停后续未执行动作 ${dropped} 行`)
          }
          st.stopFeed = true
          return 'stop_burst' as const
        }
        // 安全护栏 2（保住试错现场）：成功点击已导致前台窗口切换或弹出系统对话框（如选图文件框）时，
        // 立即截停本段剩余队列动作，不让后续按旧截图规划的坐标继续打在新弹窗上；下一轮先看新图/S2 判断分支。
        if (res?.fg_changed === true || res?.after_is_dialog === true) {
          const dropped = dropRemainingQueueActions()
          st.stopFeed = true
          if (dropped > 0) archiveLog(`窗口/对话框切换护栏截停后续未执行动作 ${dropped} 行`)
          stepNotes.push(`动作后前台窗口/弹窗已变化${winLine ? `（${winLine.slice(0, 50)}）` : ''}${dropped > 0 ? `，后续 ${dropped} 行旧坐标动作已取消未执行` : ''}`)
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
          if (cmd.kind === 'invalid') {
            if (invalidFeedbacks.length < 6) invalidFeedbacks.push(cmd.text)
            continue
          }
          if (cmd.kind === 'noop') {
            stepResults.push({ verb: 'noop', raw: cmd.raw, ok: true, summary: 'noop' })
            continue
          }
          if (cmd.kind === 'say') {
            stepResults.push({ verb: 'say', raw: cmd.raw, ok: true, summary: cmd.text })
            handledRawLines.push(cmd.raw)
            continue
          }
          if (cmd.kind === 'done') {
            s1DoneSummary = cmd.text.trim()
            stepResults.push({ verb: 'done', raw: cmd.raw, ok: true, summary: s1DoneSummary })
            handledRawLines.push(cmd.raw)
            q.length = 0
            st.stopFeed = true
            break
          }
          if (cmd.kind === 'escalate') {
            stepResults.push({ verb: 'escalate', raw: cmd.raw, ok: true, summary: cmd.text })
            handledRawLines.push(cmd.raw)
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
            handledRawLines.push(cmd.raw)
            archiveLog(`S1 ${step} 等待: ${cmd.raw}（实际 ${cmd.ms - left}ms）`)
            continue
          }
          if (cmd.kind === 'action') {
            const r = await runOneAction(cmd)
            handledRawLines.push(cmd.raw)
            if (r === 'takeover' || r === 'stop_burst') {
              st.stopFeed = true
              if (r === 'takeover') q.length = 0
              break
            }
            if (!cmd.groupable) {
              const dropped = dropRemainingQueueActions()
              st.stopFeed = true
              stepNotes.push(`${cmd.verb} 执行后需先看新图确认，已暂停后续连发动作${dropped > 0 ? `（${dropped} 行未执行）` : ''}`)
              break
            }
          }
        }
      })()

      await Promise.all([producer, consumer]).catch(() => undefined)

      s1Steps++
      if (humanTakeover) {
        const partial = handledRawLines.length ? handledRawLines.join('\n') : '# interrupted by user before action'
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
      const doneAfterBlindWait = handledRawLines.some((l) => /^done\b/i.test(l.trim())) && handledRawLines.some((l) => /^wait\b/i.test(l.trim()))
      const storedRawLines = doneAfterBlindWait ? handledRawLines.filter((l) => !/^done\b/i.test(l.trim())) : handledRawLines
      const rawActionText = storedRawLines.length ? storedRawLines.join('\n') : 'noop'
      memory.appendAssistant(rawActionText, `fast_reply_step_${step}`)
      if (s1DoneSummary) lastS1DoneSummary = s1DoneSummary

      const executedActionCountInTurn = stepResults.filter((r) => !['noop', 'say', 'done', 'escalate', 'wait'].includes(r.verb)).length
      if (s1StreamError && executedActionCountInTurn === 0 && stepResults.length === 0) {
        const s = s1StreamStatus
        const hardAuthOrQuota = s === 401 || s === 402 || s === 403 || s === 404 || s === 429 || isQuotaExhausted(0, s1StreamError) || /quota|欠费|Arrearage|AllocationQuota/i.test(s1StreamError)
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
      const hadGuiAction = stepResults.some((r) => !['say', 'done', 'noop', 'escalate', 'wait'].includes(r.verb))
      const isPureWait = stepResults.length > 0 && stepResults.every((r) => r.verb === 'wait')
      const fastEscalated = stepResults.some((r) => r.verb === 'escalate')
      const fastEmittedDone = stepResults.some((r) => r.verb === 'done')
      const escalateText = stepResults.filter((r) => r.verb === 'escalate').map((r) => r.summary).join(' ').trim()
      if (hadGuiAction) {
        anyGuiExecutedInTask = true
        invalidRetryCount = 0
      }

      const tTail0 = Date.now()
      if (hadGuiAction && settleMs > 0) await sleep(settleMs)
      const tSettleEnd = Date.now()
      const postRawFrame = hadGuiAction || isPureWait ? await opts.captureFrame().catch(() => null) : null
      const tCapEnd = Date.now()
      const basePostFrame = postRawFrame || pendingPostModelFrame || firstFrame
      const crosshairPt = hadGuiAction && !isPureWait && stepHadPointerAction ? crosshairForFrame(basePostFrame) : null
      const { modelFrame: annotatedPost, markerPt } = await withCrosshair(basePostFrame, crosshairPt)
      const tCrossEnd = Date.now()
      if (postRawFrame) {
        pendingPostRawUrl = postRawFrame.url
        pendingPostModelFrame = annotatedPost
        const meta = saveFrameToDisk(postRawFrame.url, `s1_${step}`, postRawFrame.width, postRawFrame.height)
        archiveLog(`Step ${step} 后最新画面（${postRawFrame.width}x${postRawFrame.height}）`, meta)
      }
      const tSaveEnd = Date.now()
      if (hadGuiAction || isPureWait) {
        try { recordLatency({ kind: 'cu_overhead', action: 'cu_step_tail', elapsed_ms: tSaveEnd - tTail0, settle_ms: tSettleEnd - tTail0, capture_ms: tCapEnd - tSettleEnd, crosshair_ms: tCrossEnd - tCapEnd, save_ms: tSaveEnd - tCrossEnd }) } catch { /* 忽略 */ }
      }

      let cycleLen = 0
      let repeatedSameAction = false
      if (isPureWait) {
        consecutiveWaits++
        recentSignatures.length = 0
        const waitCap = 2
        repeatedSameAction = consecutiveWaits >= waitCap
      } else if (!hadGuiAction) {
        consecutiveWaits = 0
        recentSignatures.length = 0
      } else {
        consecutiveWaits = 0
        const stepSignature = stepResults.map((r) => r.raw.trim().toLowerCase()).join('|')
        if (stepSignature) {
          recentSignatures.push(stepSignature)
          if (recentSignatures.length > 8) recentSignatures.shift()
        }
        cycleLen = detectCuActionCycle(recentSignatures)
        repeatedSameAction = cycleLen > 0
      }

      const summaryParts = stepResults.map((r) => `${r.raw} -> ${r.ok ? 'OK' : `ERR(${r.error || r.summary})`}${r.winLine ? ` [window: ${r.winLine.slice(0, 70)}]` : ''}`)
      const extraNotes = stepNotes.concat(invalidFeedbacks.length ? [`另有 ${invalidFeedbacks.length} 行未识别命令未执行`] : [])
      const previousActionSummary = (summaryParts.length || extraNotes.length)
        ? summaryParts.join('; ') + (extraNotes.length ? `${summaryParts.length ? '；' : ''}注意：${extraNotes.join('；')}` : '') + (markerPt ? ` (red crosshair marks exact landing point ${Math.round(markerPt.x)}, ${Math.round(markerPt.y)})` : '')
        : ''
      pendingSummary = previousActionSummary

      // 人工闸门主动交还（S1 识别到登录/扫码/手机确认并 escalate）：本地直接暂停说明，零 S2 往返
      const isHumanGateEscalate = /需要人工/.test(escalateText) || (HUMAN_GATE_ESCALATE_RE.test(escalateText) && /需要|请|本人|尚未|未完成/.test(escalateText))
      if (fastEscalated && !steered && escalateText && isHumanGateEscalate) {
        finalStatus = 'paused'
        const cleanReason = escalateText.replace(/^需要人工[:：]\s*/, '').replace(/。+$/, '')
        finalText = cleanFinalText(`${cleanReason}。处理好后回复「继续」，我会接着当前画面继续操作。`)
        archiveLog(`S1 ${step} 识别人工闸门主动交还: ${escalateText}`)
        break
      }

      // 只有非法/未识别命令且 0 动作执行：先在 S1 层把解析错误喂回去原地重试（最多 2 次），不必惊动 S2
      const onlyInvalidOutput = !hadGuiAction && !fastEmittedDone && !fastEscalated && !sayCmds.length && invalidFeedbacks.length > 0
      if (onlyInvalidOutput && !steered && invalidRetryCount < 2) {
        invalidRetryCount++
        pendingInvalidFeedback = invalidFeedbacks.map((s) => `- ${s}`).join('\n')
        fromReflect = false
        recentSignatures.length = 0
        consecutiveWaits = 0
        archiveLog(`S1 ${step} 非法/未识别命令原地重试（免 S2）: ${(invalidFeedbacks[0] || '').slice(0, 90)}`)
        continue
      }

      const pureWaitKeepFast = isPureWait && !repeatedSameAction
      const fastStopped =
        (!stepResults.length) ||
        fastEmittedDone ||
        fastEscalated ||
        (!hadGuiAction && !pureWaitKeepFast) ||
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

      // 干净 done 快路径：smart 模式不再默认串行多跑一次 S2 看同一张图；
      // 只有发送/发表/提交等高风险目标才做一次关思考画面核验（off 快判 ~1s，替代 ~2.5s 的 S2 low），不通过就地交回 S1 补做。
      if (fastEmittedDone && reflectMode !== 'always' && !doneAfterBlindWait) {
        const summaryText = cleanFinalText(s1DoneSummary || lastSayText(sayCmds) || rawActionText || '已完成。')
        const cleanGoal = String(opts.goal || '').split('\n\n【用户附加')[0]!
        const needOutcomeCheck = !!opts.verifyOutcome && anyGuiExecutedInTask && (isPublishOrSendGoal(cleanGoal) || claimsPublishedOrSent(summaryText))
        if (needOutcomeCheck) {
          const judgeUrl = postRawFrame?.url || pendingPostModelFrame?.url || firstFrame.url
          const v = await opts.verifyOutcome!(summaryText, judgeUrl).catch(() => ({ hold: false, verified: false, reason: '', error: 'verify_exception' }))
          outcomeChecked = true
          if (v.verified) {
            outcomeVerified = true
            emitStatus('cu_outcome_gate', { verified: true })
            finalStatus = 'completed'
            finalText = hasNoSendConstraint(cleanGoal)
              ? '已完成编辑/填写，最新画面核验确认内容仍停留在编辑或草稿状态，未发送/发表。'
              : summaryText
            break
          }
          if (v.hold) {
            emitStatus('cu_outcome_gate', { hold: true, reason: v.reason, nudge: outcomeNudges + 1 })
            if (outcomeNudges < 2 && step < maxStepsPerTask) {
              outcomeNudges++
              archiveLog(`成果画面核验未通过（第 ${outcomeNudges} 次）交回 S1 补做: ${v.reason.slice(0, 100)}`)
              pendingStepFeedback = `【最新画面独立核验未通过】系统用画面判定器检查了当前真实截图，认为你声称的结果尚未在画面中达成${v.reason ? `（判据：${v.reason.slice(0, 120)}）` : ''}。不要盲重已确认完成的步骤，请核对当前最新附图只补做未完成部分，确认最新画面里真正出现目标结果后再输出 done。`
              fromReflect = false
              activePlan = ''
              burstSteps = 0
              recentSignatures.length = 0
              burstResults = []
              burstHadFailure = false
              continue
            }
            finalStatus = 'paused'
            finalText = hasNoSendConstraint(cleanGoal)
              ? cleanFinalText(`注意：你要求不要发送/发表，但最新画面独立核验显示内容可能已经被发出（${v.reason.slice(0, 80)}）。请立即查看当前窗口确认（必要时撤回或删除）。`)
              : cleanFinalText(`已执行了桌面操作，但最新画面核验仍未能确认目标已经真实完成/发出${v.reason ? `（判据：${v.reason.slice(0, 90)}）` : ''}，所以我不能断言已成功。请查看当前窗口确认；若未完成回复「继续」我接着处理。`)
            break
          }
        }
        finalStatus = 'completed'
        finalText = summaryText
        break
      }

      if (doneAfterBlindWait) {
        if (s1DoneSummary) lastS1DoneSummary = ''
        if (step < maxStepsPerTask) {
          pendingStepFeedback = '（系统提示）上一段动作里穿插了 wait 盲等且提前写了 done，该 done 已被忽略、尚未核实完成。请看最新附图确认目标是否已达成：未达成则继续执行剩余动作，确实在画面中确认达成后再输出不带 wait 的 done。'
          fromReflect = false
          burstSteps = 0
          recentSignatures.length = 0
          burstResults = []
          burstHadFailure = false
          continue
        }
        break
      }

      const hadError = burstResults.some((r) => !r.ok) || burstHadFailure
      const hitBurstCap = burstSteps >= maxBurstSteps && !fastEmittedDone
      const emptyStop = stepResults.length === 0
      const fastGaveUpNoop = !hasRealAction
      const nonActionStall = !hadGuiAction && !isPureWait && !fastEscalated && !fastEmittedDone && !emptyStop

      // 只说了 say 但漏了 done / 后续动作的，先低成本让 S1 接着做（最多 2 次），不要动辄拉 S2
      if (nonActionStall && nonActionStallStreak < 2 && step < maxStepsPerTask) {
        nonActionStallStreak++
        pendingStepFeedback = '（系统提示）你上一轮只输出了 say 但没有执行动作也没有写 done。若目标未完成请立即输出动作命令；若已完成请直接输出 done "结果"。'
        recentSignatures.length = 0
        consecutiveWaits = 0
        fromReflect = false
        continue
      }

      // 已达总步数上限：不再白跑一次 S2 才退出
      if (step >= maxStepsPerTask) break

      const needsReflect = reflectMode === 'always'
        ? (anyGuiExecutedInTask || fastEscalated || fastGaveUpNoop || hadError || repeatedSameAction || hitBurstCap || emptyStop || nonActionStall)
        : (fastEscalated || fastGaveUpNoop || hadError || repeatedSameAction || hitBurstCap || emptyStop || nonActionStall)

      if (!needsReflect) {
        finalStatus = 'completed'
        finalText = cleanFinalText(s1DoneSummary || lastSayText(sayCmds) || rawActionText || '已完成处理。')
        break
      }

      let loopNote = ''
      if (cycleLen > 0) {
        loopNote = `Fast executor entered a ${cycleLen}-step repeating loop (${recentSignatures.slice(-cycleLen).join(' -> ')}). Abandon this failing sequence and choose a completely different strategy toward the main goal.`
      } else if (consecutiveWaits >= 2) {
        loopNote = HUMAN_GATE_NOTE_RE.test(lastWindowLine)
          ? `Window title suggests a login/auth screen (${lastWindowLine.slice(0, 60)}) and fast executor repeated wait ${consecutiveWaits} times. If human action (phone confirmation/QR/password) is required, set task_completed=false, should_continue=false with a clear Chinese instruction telling the user exactly what to do.`
          : `Fast executor waited ${consecutiveWaits} consecutive steps without acting. Check the latest screenshot: if it is a login/QR/captcha/phone-confirmation human gate, set task_completed=false, should_continue=false with exact Chinese instructions for the user; otherwise give an immediate concrete action plan.`
      } else if (onlyInvalidOutput || (invalidFeedbacks.length > 0 && invalidRetryCount >= 2)) {
        loopNote = `Fast executor emitted invalid/unsupported command lines (${invalidFeedbacks[0] || 'unknown syntax'}). Do not repeat invalid commands: give a simple 1-line plan using only the supported commands with valid coordinates on the current screenshot.`
      } else if (fastGaveUpNoop) {
        loopNote = 'Fast executor emitted noop without acting on the user\'s direct request. Do not leave a user request unanswered: set task_completed=false, should_continue=true, and instruct the fast executor to reply via `say "..."` + `done` or perform the requested action.'
      }

      const burstMadeProgress = burstResults.some((r) => !['wait', 'noop', 'say'].includes(r.verb) && r.ok)
      const decision = await runS2Phase(step, annotatedPost, burstResults, loopNote)
      burstResults = []
      burstHadFailure = false
      burstSteps = 0
      recentSignatures.length = 0
      consecutiveWaits = 0
      fromReflect = true

      if (!decision) {
        if (s2FailStreak >= 2) {
          finalStatus = 'paused'
          finalText = '慢规划模型连续请求失败，已暂停避免空耗。你可以回复「继续」重试，或直接告诉我下一步怎么做。'
          break
        }
        fromReflect = false
        activePlan = ''
        continue
      }

      if (decision.shouldContinue && !decision.taskCompleted) {
        noProgressReflectStreak = burstMadeProgress ? 0 : noProgressReflectStreak + 1
        if (noProgressReflectStreak >= 3) {
          finalStatus = 'paused'
          finalText = '快执行与慢规划多次往返仍未产生新的桌面进展，已暂停避免空转。你可以直接告诉我下一步具体怎么做（比如点哪个按钮），或回复「继续」让我换个思路再试。'
          break
        }
      } else {
        noProgressReflectStreak = 0
      }

      archiveLog(`S2 决策: task_completed=${decision.taskCompleted} should_continue=${decision.shouldContinue} plan=${decision.nextActionPlan.slice(0, 160)}`)

      if (decision.taskCompleted) {
        const planSay = extractSayFromPlan(decision.nextActionPlan)
        outcomeChecked = true
        outcomeVerified = true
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
    try {
      memory.pruneOldImages(3)
      dualMemoryPool.delete(poolKey)
      dualMemoryPool.set(poolKey, { memory, windowTokens: opts.windowTokens, lastUse: Date.now() })
      while (dualMemoryPool.size > 16) {
        const oldestKey = dualMemoryPool.keys().next().value
        if (!oldestKey) break
        dualMemoryPool.delete(oldestKey)
      }
    } catch { /* 忽略 */ }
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
    outcomeChecked,
    outcomeVerified,
    tools,
  }
}
