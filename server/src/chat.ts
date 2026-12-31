// 对话主链路 + 任务机 + 工具循环 + 多运营商 failover（main.py:7807-11328 对齐）。
// 本层是「接什么烂 API 都能跑」的护城河：
//   · failover 降级链：429 等 Retry-After 重试同一家一次 → 仍失败切备用（一轮最多 2 家）
//   · 冷却记忆：额度耗尽 30min / 限流 1min / 其它 10min，冷却期内不再选它
//   · 坏模型黑名单：404「model not found」记 (provider,model)，降级挑选时跳过
//   · caps 记忆：400 拒绝 tools 记 tools:false 落盘，以后不再浪费 400 往返
//   · RPM 闸门：60s 滑动窗口排队（kimi/moonshot 试用档 RPM=3），窗口满且等待>20s 放行撞 429 兜底
//   · 上下文预算：usable 窗口的 40%（上限 24k token）喂历史，超出的裁掉；
//     超预算部分自动压成 LLM 摘要进系统前缀（增量 <8k 复用，回合末后台预生成），行号级存档可 ws_recall 取回
// 已实现：compaction 摘要 / failover 文本工具协议回退 / MCP / 子代理 / 计划卡 / 技能（use_skill + 目录渐进披露）。
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { Hono } from 'hono'
import { stream } from 'hono/streaming'
import type { ConfigStore } from './config.js'
import {
  capsOf,
  capsSave,
  chatCompletionsUrl,
  learnContextWindowSave,
  llmHeaders,
  loadConfig,
  modelParamPrefsOf,
  saveModelParamPrefs,
  normalizeConfig,
  providerModelMeta,
  providerProtocol,
} from './config.js'
import { llmOnceDetailed } from './lib/llm/llmonce.js'
import { nextGenericParamCandidate, shouldOmitTemperatureForSend, isTemperatureLockedReasoning, type GenericParamStep, type ModelParamPrefs } from './lib/llm/paramAdapt.js'
import {
  FAILOVER_COOLDOWN_S,
  FAILOVER_MAX_PER_TURN,
  QUOTA_COOLDOWN_S,
  RATE_LIMIT_COOLDOWN_S,
  awaitProviderSlot,
  failoverBanned,
  failoverCandidates,
  failoverMark,
  failoverModelScore,
  isQuotaExhausted,
  markModelBroken,
  modelIsBroken,
  pickFailoverModel,
  providerRpm,
} from './failover.js'
import {
  estTokens,
  estimateCost,
  inferCtx,
  modelCanSee,
  providerForModel,
  resolveTemperature,
  resolveThinking,
  usageOf,
} from './llm.js'
import type { SessionStore } from './store.js'
import { AGENT_SYSTEM } from './lib/agent/agentPrompt.js'
import { taskRhythmCard, classifyTaskRhythm, visualEvidenceGateCheck, wantsExplicitFullFile, persistentRhythmCard, resolveContextTaskRhythm, type TaskRhythmKind } from './lib/agent/taskRhythm.js'
import { resolveTurnPolicy, delegationHintText, checkLargeFullRewrite, searchCallsLimitForPolicy, SUBAGENT_POLICY, type TurnPolicy } from './lib/agent/turnPolicy.js'
import { skillTracker } from './lib/agent/skillauto.js'
import { discoverProjectSkills, discoverUserSkills, findSkill, mergeSkills, metaPrompt, refPrompt } from './lib/agent/skills.js'
import { workspaceOverview, rootGuideForSystem, alwaysRulesForSystem } from './lib/agent/workspaceContext.js'
import { setBackupTurn } from './lib/tools/wsbackup.js'
import { capUiCommandOutput } from './lib/tools/detailFormat.js'
import { persistToolImagesForUi } from './lib/tools/toolImageCache.js'
import { AsyncCompactionPrewarmer, hashMessagesForPrewarm, prewarmThresholdTokens, shouldSendContextWindowReminder } from './lib/agent/asyncCompaction.js'
import {
  fullToolSpec,
  isCardResolved,
  isComputerUseDangerous,
  consumeBtasksForConv,
  getBgTask,
  listBtasks,
  onBtaskChange,
  onBgChoiceAnswered,
  registerBgChoice,
  readBgTaskResult,
  takeUnconsumedBtasksForConv,
  waitBgTaskDone,
  waitAnyBgTaskDone,
  type BgTaskView,
  computerUseStatus,
  onComputerUseAbort,
  onComputerUseLive,
  resetComputerUseAbort,
  resumeAfterHumanGate,
  tryCuInstantCommand,
  registerToolRoutes,
  runTool,
  selectToolSpec,
  sessionApproved,
  waitChoice,
  waitConfirm,
  wsApplyEdits,
  wsGet,
  wsPerm,
  wsResolve,
} from './tools.js'
import { allows, commandRisk, needConfirmCommand, needConfirmWrite, permMode } from './lib/agent/permissions.js'
import { resolveCuInitialThinkLevel, resolveCuNextThinkLevel, CU_MODE_DIRECTIVE } from './lib/agent/cuThinkRoute.js'
import { CuLoopBreaker, buildCuProgressAnchor, buildCuShortTermTraceNote } from './lib/tools/cuLoopBreaker.js'
import { CuStreamBatchRunner, CuStreamSingleRunner } from './lib/tools/cuStreamBatch.js'
import { checkCuEarlyDone, detectHumanGate, isCuFreeMode, beginComputerUseTurn, checkCuSegmentWindowChange, buildCuSegmentOutcome, captureCuSegmentFrame, checkCuStepExpect, grabCuFilmFrame, attachCuFilmstripToOutcome, callCuDaemonRaw, type CuSegmentStopKind } from './lib/tools/computerUse.js'
import { initCuLedgerForTurn, buildCuLedgerText } from './lib/tools/cuLedger.js'
import { actionNeedsFrameFence, fenceMatches, readLiveForegroundFence, type CuFenceFrame } from './lib/tools/cuFrameFence.js'
import { isFileOrSendGoal, claimsDoneSuccess, buildOutcomeVerifyQuestion, runOutcomeEvidenceCheck, buildCuDualOutcomeQuestion } from './lib/tools/cuOutcomeGate.js'
import { isRealtimeModelName, runCuRealtimeTurn, cuRealtimeDownInfo } from './lib/tools/cuRealtime.js'
import { runCuDualLoop, formatCuCustomInstructionsBlock } from './lib/tools/cuDualLoop.js'
import { recordLatency } from './lib/tools/cuLatency.js'
import { cuDecide, isDecideConfirmed } from './lib/llm/cuDecide.js'
import {
  isPlanApprove, isPlanExit, isPlanIntent, isPlanReject, planApprovedText,
  planFromSnapshot, planRejectedText, planSystemPrompt, READ_ONLY_TOOLS,
} from './lib/agent/planmode.js'
import { callMcpTool, getChatMcpSpecs, parseMcpToolName, resolveMcpToolTarget, mcpSafeServerName } from './lib/integrations/mcpClient.js'
import {
  buildThinkingWire,
  isThinkingParamError,
  nextThinkingCandidates,
  learnThinkingSuccess,
  isOpenAiOfficialReasoningModel,
  effortMinMaxTokensForLevel,
  resolveTurnBaseMaxTokens,
  resolveStreamBudgetMs,
  type ThinkingWire,
} from './lib/llm/thinkingWire.js'
import { buildToolPrepInfo } from './lib/agent/toolPrep.js'
import { buildChatRequestBody, parseNonStreamChatResponse, AnthropicStreamTranslator } from './lib/llm/transport.js'
import { applyCacheControl, useExplicitCache } from './lib/llm/promptcache.js'
import { requestBrowserState, noteLocalServerHost, markPreviewDirty, getConvPreviewSnapshot, notePreviewOpened } from './lib/tools/browserbridge.js'
import { runCdpBrowserAction } from './lib/tools/cdpBrowser.js'
import { previewTicketFor } from './lib/tools/previewPage.js'
import {
  buildProgressNudge,
  budgetToolResult,
  buildResumeContext,
  clipHeadTail,
  foldOldAttachmentText,
  foldSupersededWriteArgs,
  foldStaleToolCallArgs,
  foldStaleToolImages,
  foldStaleToolOutputs,
  isDocOnlyPath,
  isWriteTool,
  needsVerificationNudge,
  userExplicitlyForbidsTestRun,
  repairDanglingToolCalls,
  serializeForSummary,
  shrinkMessagesToTokenBudget,
  detectVerifyClaims,
  verifyCommandKind,
  completionGateCheck,
} from './lib/agent/longtask.js'
import { isScratchWritePath, extractReadContentLines, isNovelReadProgress, isScratchShellWrite, isFileSliceShellCommand, hashText } from './lib/agent/loopProgress.js'
import { eventsBroadcast } from './routes/misc.js'
import { runHooksAsync, emitHookAsync } from './lib/integrations/extensions.js'
import { discoverAgentFiles, applyAgentTools, type AgentFile } from './lib/agent/agentFiles.js'
import { archiveAppend, archiveAppendLoop } from './lib/agent/histarchive.js'
import { appendWire, recordWireToolResult, lookupWireToolResult } from './lib/agent/wireLog.js'
import { TurnPhaseMachine, type TurnPhase } from './lib/agent/turnMachine.js'
import { ToolLoopGuard, NoGainGuard } from './lib/agent/loopguard.js'
import {
  KIMI_COMPACT_SYSTEM_PROMPT, SUMMARY_SHRINK_RATIOS, computeCompactThresholds,
  sliceHistoryForShrink, classifySummaryAttempt, partitionForMidTurnCompact, type SummaryVerdictKind,
} from './lib/agent/compactionPlan.js'
import { buildEditorContextBlock, drainEditorFileEdits } from './lib/agent/editorContext.js'
import { drainFileWatchNotes } from './lib/integrations/fileWatcher.js'
import { MemorySystem } from './lib/agent/memory.js'
import { scheduleMemoryPipeline } from './lib/agent/memoryPipeline.js'
import { buildTurnTrace, emptyWorkMemory, mergeWorkMemory, recordWorkMemory, renderTurnTrace, renderWorkMemory } from './lib/agent/workMemory.js'
import { filterOfficeToolSpecs, officePermMode, officeToolGate } from './lib/office/policy.js'
import {
  resolvePersistentPolicy, planPersistentCompaction, evaluatePersistentBoundary,
  buildPersistentTaskBoard, buildPersistentCheckpointMessage, evaluatePersistentEarlyStop, refreshPersistentDeadlineIfDue,
} from './lib/agent/persistentPolicy.js'

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
  Connection: 'keep-alive',
}
const FIRST_TOKEN_TIMEOUT = 120_000
// 流式空闲看门狗：拿到响应头后，超过 60s 没有任何 SSE 分片（中转站/上游常见的中途卡死）就断开重试/切换。
// 正常高思考模型会以 30~60 tok/s 持续吐 reasoning 分片，不会触发；完全静默 60s 基本是连接已死。
const STREAM_IDLE_TIMEOUT = Math.max(1_000, Number(process.env.AIVOICE_STREAM_IDLE_MS) || 60_000)
const TASK_TTL = 900_000 // 15 分钟
const UPSTREAM_TIMEOUT = 300_000
// 工具调用「请求详情」下发给前端展示的字符上限（对齐 Kimi Code：UI 数据保留完整，
// 展示层折叠；这里只留一个兜底上限防极端情况撑爆 sqlite）。
// 这份数据走 UI 事件通道（result.detail → pushEvent），不进 payload.messages，不影响 token。
// 24000 覆盖绝大多数单文件源码（实测 6.5KB 的 html 完整放得下）；前端代码块默认折叠、
// 点开看全文。再大的文件走兜底截断，避免单条 detail 让 sqlite 膨胀失控。
// UI 明细（tool 事件 detail.req）的字符上限：只进前端展示、不进模型上下文，可以放大——
// Kimi Code/Codex 都是完整留存的工具入参 + 前端按字段折叠展示；截太短「点击展开」也看不到全文。
const TOOL_REQ_DETAIL_MAX = 120_000
// 非 CU 各思考档只是思考强度，默认不设工具轮数上限（POLICY_TABLE.maxRoundsDefault=0）；仅显式 body.max_rounds 才限轮。
// MAX_TOOL_ROUNDS 保留作兼容回退参考值，不再覆盖非 plan 策略表的 0 默认。
const MAX_TOOL_ROUNDS = 30
// 对齐 Codex persistent：默认不按固定工具轮数或累计 token 上限停（0=关），靠 24h 滚动 deadline（12h 自动续期）+ 15 轮零新信息死循环打转兜底 + 显式 token_hard/persistent_token_hard；显式 body.max_rounds 仍可设轮数上限
const PERSISTENT_DEFAULT_MAX_ROUNDS = 0
// 非 persistent 不按「多轮重发累计输入 token」设默认软/硬预算闸（多轮重发含大量缓存命中与上下文重读，按累计量停任务会误伤正常创作）。
// 默认只靠步数上限 maxRounds、无进展熔断与按上下文窗口触发的压缩保护；累计输入 token 闸仅在调用方显式传 body.token_soft / body.token_hard 时生效。
// 连续多少轮没有任何进展信号（写盘 / 命令输出变化 / 用户拍板）就判定为原地打转。
// 只读工具带新签名算探索进展，所以连续 5 轮真打转才熔断，不会误伤「先读 10 个文件再改」的正常流程。
const STALL_ROUNDS = 5
// 算作「有进展」的工具：写盘类 + 交互类。只读工具（读文件/grep/列目录）不计，
// 否则模型「换个参数读同一个文件」永远算有进展，正是 119 轮那种死循环的成因。
const PROGRESS_TOOLS = new Set([
  'ws_write_file', 'ws_edit_file', 'ws_replace_in_files', 'ws_notebook_edit',
  'ws_artifact', 'generate_image', 'ask_choice',
  // 注意：ws_run_command 不在此列——同一条命令反复跑出相同输出不算进展，由下方输出变化判定。
])
const PARALLEL_READ_TOOLS = new Set([
  'ws_list_dir', 'ws_read_file', 'ws_read_media', 'ws_grep', 'ws_glob',
  'ws_symbols', 'ws_find', 'ws_definition', 'ws_references', 'ws_diagnostics',
  'ws_tool_search', 'ws_task_output', 'ws_task_list', 'ws_usage',
  'web_search', 'agent_search', 'read_url', 'search_knowledge', 'ws_sheet_query', 'ws_pdf_page', 'weather', 'unit_convert', 'translate', 'ip_lookup', 'whois', 'market', 'deep_research',
])
// 单轮联网检索默认上限（普通任务 4 次；persistent/reasoning 深度研究档由 searchCallsLimitForPolicy 放宽到 8 次）：
// 模型会为「搜到更好结果」反复换词重搜，到上限后不再执行搜索，直接要求基于已有结果作答。
const SEARCH_TOOL_NAMES = new Set(['agent_search', 'web_search', 'deep_research'])
const HISTORY_TOKEN_CAP = 24000 // main.py:8019 硬上限（无摘要时的兑底档）
const DEFAULT_CTX = 128000
// —— 自动 compaction（对齐 Claude Code / Gemini CLI 的上下文压缩）——
// 历史超预算时不再直接丢弃：被裁出的早期历史压成结构化摘要放进系统前缀，任务不断线；
// 有摘要时原文预算升到可用窗口的 65%（上限 80k），模型能看到多得多的近期上下文。
const SUMMARY_BUDGET_CAP = 80_000  // 摘要模式下原文历史预算上限
const SUMMARY_MIN_TOKENS = 3000    // 被裁历史少于这个 token 不调 LLM（不值得，轻量拼接即可）
const SUMMARY_INPUT_CHARS = 48_000 // 喂给摘要模型的输入截断
const SUMMARY_REFRESH_MIN = 8_000  // 被裁历史增长超过这么多 token 才重新调 LLM 摘要（省成本 + 缓存前缀少失效）

type Cfg = Record<string, any>

const sse = (obj: any) => `data: ${JSON.stringify(obj)}\n\n`

// —— 任务机（main.py:11194-11249 对齐）——
interface ChatTask {
  id: string
  events: any[]
  subs: Set<{ notify: () => void }>
  listeners: Set<(ev: any) => void>
  done: boolean
  cancelled: boolean
  controller: AbortController | null
  created: number
  body: Cfg | null
  /** 用户在流式期间注入当前轮的消息（Ctrl+S / Enter 插队），每轮开头取出并 appendToTail */
  injectQueue: string[]
}

const CHAT_TASKS = new Map<string, ChatTask>()

/** 用户是否明确要求可视化（对齐 main.py _wants_visual 的口径，含交互演示卡片） */
function wantsVisual(text: string): boolean {
  const s = String(text || '')
  return /(画图|画个图|流程图|图解|画图说明|画一张|画个示意|可视化|出图|绘制|画出来|卡片|交互|可点击|可操作|演示|动画|动效|状态切换|界面效果|组件|widget|svg|draw|diagram|interactive|card|demo)/i.test(s)
}

/**
 * 把易变上下文（目录树 / 工程画像 / repo map）拼到最后一条用户消息尾部。
 * 不放系统消息：系统提示 + 工具 schema 是整条请求里最该稳定的前缀，前缀变一个字，
 * 运营商的提示缓存就整段失效。放尾部则只重发末尾这一小段。
 */
function appendToTail(messages: any[], text: string): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    if (Array.isArray(m.content)) {
      m.content = [...m.content, { type: 'text', text: `\n\n${text}` }]
    } else {
      m.content = `${m.content || ''}\n\n${text}`
    }
    return
  }
  messages.push({ role: 'user', content: text })
}

/** 工具循环内部追加新尾注：若末尾是 tool/assistant 消息则新增一条 user（不回改前面的历史 user 击穿缓存），
 *  协议转换层会把连续 user 合并并保证 tool_result 在前，OpenAI/Anthropic 均合法。 */
function appendLoopTail(messages: any[], text: string): void {
  const last = messages[messages.length - 1]
  if (last?.role === 'user') {
    if (typeof last.content === 'string') last.content = `${last.content}\n\n${text}`
    else if (Array.isArray(last.content)) last.content = [...last.content, { type: 'text', text: `\n\n${text}` }]
    else last.content = text
  } else {
    messages.push({ role: 'user', content: text })
  }
}

function newTask(id: string): ChatTask {
  return { id, events: [], subs: new Set(), listeners: new Set(), done: false, cancelled: false, controller: null, created: Date.now(), body: null, injectQueue: [] }
}

/**
 * Kimi Code 式空闲自动续跑：后台任务进入终态、且该会话没有活跃回合时，服务端自动起一轮，
 * 把结果作为新消息喂给模型，无需用户手动回「继续」。
 * 与当前进行中的同会话回合互斥（回合忙时每 1s 复查直到空闲）：同一结果只消费一次，并发由 AUTO_RESUME_PENDING 去重。
 */
const AUTO_RESUME_PENDING = new Set<string>()
const AUTO_CHAIN = new Map<string, { depth: number; lastAt: number }>()
const AUTO_RESUME_DEFAULT_MAX_CHAIN = 5
const AUTO_RESUME_CHAIN_WINDOW_MS = 15 * 60_000
let btaskContinuationWired = false

/** 自动续跑链上限纯判定：空闲窗口内连续自动起轮最多 maxDepth 次，超过必须停下等用户回复（结果保留不消费）。 */
export function decideAutoContinuation(
  prev: { depth: number; lastAt: number } | undefined,
  opts: { now?: number; maxDepth?: number } = {},
): { allow: boolean; nextDepth: number } {
  const now = opts.now ?? Date.now()
  const maxDepth = Math.max(1, Math.min(50, Math.trunc(Number(opts.maxDepth) || AUTO_RESUME_DEFAULT_MAX_CHAIN)))
  const cur = prev && now - prev.lastAt <= AUTO_RESUME_CHAIN_WINDOW_MS ? prev.depth : 0
  if (cur >= maxDepth) return { allow: false, nextDepth: cur }
  return { allow: true, nextDepth: cur + 1 }
}

export function _resetAutoChainForTest(): void {
  AUTO_CHAIN.clear()
  AUTO_RESUME_PENDING.clear()
}

/** 通用「自动续跑」入口：构造一条新 user 消息注入会话，推 btask_resume 让前端接回 SSE 流。
 *  供后台任务完成、后台提问作答、排队消息注入等复用。 */
export function startContinuationTurn(convId: string, text: string, stores: ChatStores, extra?: Cfg): string | null {
  if (!convId || !text.trim()) return null
  try {
    // 回合正常结束时服务端会删除 turn_checkpoints 行，因此优先用内存里最近一轮 CHAT_TASKS 的 body/最终正文兜底
    let latestTask: any = null
    for (const [, t] of CHAT_TASKS) {
      if (String(t.body?.conv_id || '') === convId && (!latestTask || t.created > latestTask.created)) latestTask = t
    }
    const cp = stores.sessions.turnCheckpointLatestForConv(convId)
    let cpBody: Cfg | null = null
    try { cpBody = cp?.body ? JSON.parse(cp.body) : null } catch { /* ignore */ }
    const body: Cfg = (latestTask?.body && typeof latestTask.body === 'object' ? latestTask.body : cpBody) || { conv_id: convId, model: loadConfig(stores.cfg).model }
    const cleanHistory = (arr: any[]): any[] => (Array.isArray(arr) ? arr : [])
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
      .map((m) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : contentText(m.content) }))
      .filter((m) => m.content && !m.content.startsWith('[system placeholder'))
    let history: any[] = []
    try {
      const row = stores.sessions.open().prepare('SELECT messages FROM convs WHERE id=?').get(convId) as any
      const msgs = typeof row?.messages === 'string' ? JSON.parse(row.messages) : row?.messages
      if (Array.isArray(msgs) && msgs.length) history = cleanHistory(msgs)
    } catch { /* ignore */ }
    if (!history.length && Array.isArray(body.messages)) history = cleanHistory(body.messages)
    const lastFinal = String(latestTask?.finalAnswerText || '').trim()
    if (!history.length) {
      if (!lastFinal) return null
      history.push({ role: 'user', content: '（上一轮任务）' }, { role: 'assistant', content: lastFinal })
    } else if (history[history.length - 1].role !== 'assistant') {
      // 前端尚未把刚生成的回复同步进 SQLite 时，用服务端本轮正文补齐，保证 user→assistant 严格交替
      history.push({ role: 'assistant', content: lastFinal || '[system placeholder: previous turn finished]' })
    } else if (lastFinal && history[history.length - 1].content !== lastFinal) {
      history[history.length - 1].content = lastFinal
    }
    const taskId = randomBytes(16).toString('hex')
    const task = newTask(taskId)
    CHAT_TASKS.set(taskId, task)
    eventsBroadcast({ type: 'btask_resume', task_id: taskId, conv_id: convId })
    const nextBody: Cfg = {
      ...body, ...(extra || {}),
      conv_id: convId,
      _auto_resume: true,
      messages: [...history, { role: 'user', content: text }],
    }
    void runChatTask(taskId, nextBody, stores).catch((e) => {
      publish(task, { error: `自动续跑异常：${(e && e.message) || e}`.slice(0, 300) })
      task.done = true
    })
    return taskId
  } catch { return null }
}
export function wireBtaskAutoContinuation(stores: ChatStores): void {
  if (btaskContinuationWired) return
  btaskContinuationWired = true
  // 会话仍忙时每 1s 复查一次（最多 20 分钟）：后台任务在当前回合结束前完成时绝不丢回调
  const scheduleIdleCheck = (cid: string, attempt: number) => {
    const timer = setTimeout(() => {
      if (!AUTO_RESUME_PENDING.has(cid)) return
      try {
        const active = [...CHAT_TASKS.values()].some((t) => !t.done && String(t.body?.conv_id || '') === cid)
        if (active) {
          if (attempt < 1200) scheduleIdleCheck(cid, attempt + 1)
          else AUTO_RESUME_PENDING.delete(cid)
          return
        }
        AUTO_RESUME_PENDING.delete(cid)
        const now = Date.now()
        for (const [k, v] of AUTO_CHAIN) if (now - v.lastAt > AUTO_RESUME_CHAIN_WINDOW_MS) AUTO_CHAIN.delete(k)
        const maxDepth = Number((loadConfig(stores.cfg) as any).auto_resume_chain_max) || AUTO_RESUME_DEFAULT_MAX_CHAIN
        const decision = decideAutoContinuation(AUTO_CHAIN.get(cid), { now, maxDepth })
        if (!decision.allow) {
          AUTO_CHAIN.set(cid, { depth: decision.nextDepth + 1, lastAt: now })
          eventsBroadcast({ type: 'btask_auto_paused', conv_id: cid, reason: '后台任务自动续跑已达连续次数上限，结果已保留未消费；请回复「继续」处理。' })
          return
        }
        AUTO_CHAIN.set(cid, { depth: decision.nextDepth, lastAt: now })
        const finished = takeUnconsumedBtasksForConv(cid)
        if (!finished.length) return
        const resultText = finished.map((t) =>
          `- 任务 ${t.id}：${t.cmd}\n  退出码 ${t.exit ?? '未知'}\n  输出：\n${readBgTaskResult(t.id, 5000) || '（无输出）'}`,
        ).join('\n\n')
        startContinuationTurn(cid, `【后台任务结果】之前放到后台的任务已结束，请据此继续完成未完成的工作并给出结论：\n${resultText}`, stores)
      } catch {
        AUTO_RESUME_PENDING.delete(cid)
      }
    }, attempt === 0 ? 700 : 1000)
    timer.unref?.()
  }
  onBtaskChange((info) => {
    if (!info.done || info.consumed || !info.conv_id || AUTO_RESUME_PENDING.has(info.conv_id)) return
    const cid = info.conv_id
    AUTO_RESUME_PENDING.add(cid)
    scheduleIdleCheck(cid, 0)
  })
}

/** 旧图折叠：只保留最近 keepLast 条带图消息的原图，更早消息里的 image_url 换成文字占位。
 *  图片是 base64 data URL，留在历史里每轮请求都会重传（长任务后提问变慢的主因之一）。 */
function foldStaleHistoryImages(valid: any[], keepLast: number): void {
  const idxs: number[] = []
  for (let i = 0; i < valid.length; i++) {
    const c = valid[i]?.content
    if (Array.isArray(c) && c.some((p: any) => p && p.type === 'image_url')) idxs.push(i)
  }
  if (idxs.length <= keepLast) return
  const keep = new Set(idxs.slice(-keepLast))
  for (const i of idxs) {
    if (keep.has(i)) continue
    const c = valid[i].content as any[]
    const n = c.filter((p: any) => p && p.type === 'image_url').length
    if (!n) continue
    valid[i].content = [
      ...c.filter((p: any) => p && p.type !== 'image_url'),
      { type: 'text', text: `【这条消息里原有 ${n} 张图片，为节省传输已从历史中折叠；当前问题与那些图片强相关时请让用户重新发一下。】` },
    ]
  }
}

/** 当前模型不支持看图时的剥图兜底：图片部件全部换成文字占位，纯文本模型照常回答。
 *  与 foldStaleHistoryImages 不同——这是「模型看不见」而非「为省流量」，占位里明说原因与出路。 */
function stripImagesForBlindModel(valid: any[], model: string): void {
  for (const m of valid) {
    const c = m?.content
    if (!Array.isArray(c)) continue
    const n = c.filter((p: any) => p && p.type === 'image_url').length
    if (!n) continue
    m.content = [
      { type: 'text', text: `【图片已省略】这条消息包含 ${n} 张图片，但当前模型 ${model} 不支持图片识别，已省略。请基于文字部分继续；如必须看图，让用户换支持视觉的模型后重新发送。` },
      ...c.filter((p: any) => p && p.type !== 'image_url'),
    ]
  }
}

function publish(task: ChatTask, event: any): void {
  task.events.push(event)
  for (const fn of task.listeners) {
    try { fn(event) } catch { /* 内部监听器异常不影响主循环 */ }
  }
  for (const sub of task.subs) {
    try {
      sub.notify()
    } catch {
      /* 订阅者掉了就算了 */
    }
  }
}

/** 按对话 id 取消所有在跑的任务（sync 墓碑 / 删除对话时调用：用户说「不用干了」） */
export function cancelTasksForConvs(convIds: string[]): number {
  const set = new Set(convIds.map((x) => String(x || '')))
  let n = 0
  for (const [, task] of CHAT_TASKS) {
    if (task.done) continue
    const b = task.body || {}
    if (set.has(String(b.conv_id || ''))) {
      task.cancelled = true
      task.controller?.abort()
      n += 1
    }
  }
  return n
}

/** 有活动（未结束）任务的对话 id 集合——sync 删除保护：任务还在跑的对话不允许被同步删除，
 * 否则会出现「对话框消失、任务还在后台烧 token / 动键鼠」的灵异状态 */
export function activeChatConvIds(): Set<string> {
  const set = new Set<string>()
  for (const [, task] of CHAT_TASKS) {
    if (task.done) continue
    const cid = String(task.body?.conv_id || '')
    if (cid) set.add(cid)
  }
  return set
}

export interface ServerChatRunResult {
  taskId: string
  cancelled: boolean
  text: string
  error: string
  usage: Cfg | null
  turnStatus?: string
  forcedFinal?: boolean
}

/** 供服务端内部运行时（如办公室）复用完整主循环：无需 HTTP 自回调，直接订阅实时事件。 */
export function startServerChatRun(
  body: Cfg,
  stores: ChatStores,
  onEvent?: (ev: Cfg) => void,
): { taskId: string; promise: Promise<ServerChatRunResult>; cancel: () => void; inject: (text: string) => void } {
  const taskId = randomBytes(16).toString('hex')
  const task = newTask(taskId)
  CHAT_TASKS.set(taskId, task)
  let text = ''
  let error = ''
  let usage: Cfg | null = null
  let turnStatus = ''
  let forcedFinal = false
  const listener = (ev: Cfg) => {
    if (ev.status === 'turn_reset' || (ev.reset && !ev.status)) text = ''
    else if (typeof ev.delta === 'string' && ev.status !== 'commentary') text += ev.delta
    if (ev.error && !ev.status) error = String(ev.error).slice(0, 600)
    if (ev.status === 'tool_limit') { forcedFinal = true; turnStatus = turnStatus || 'limit' }
    if (ev.usage && typeof ev.usage === 'object') {
      usage = ev.usage
      if (ev.usage.turn_status) turnStatus = String(ev.usage.turn_status)
      if (ev.usage.forced_final) forcedFinal = true
    }
    try { onEvent?.(ev) } catch { /* 观察回调异常不影响执行 */ }
  }
  task.listeners.add(listener)
  const promise = runChatTask(taskId, body, stores)
    .catch((e: any) => {
      error = String(e?.message || e).slice(0, 600)
      publish(task, { error })
    })
    .then((): ServerChatRunResult => ({ taskId, cancelled: task.cancelled, text, error, usage, turnStatus, forcedFinal }))
    .finally(() => { task.listeners.delete(listener) })
  return {
    taskId,
    promise,
    cancel: () => { task.cancelled = true; try { task.controller?.abort() } catch { /* ignore */ } },
    inject: (t: string) => { const s = String(t || '').trim(); if (s) task.injectQueue.push(s.slice(0, 4000)) },
  }
}

async function* taskEventStream(task: ChatTask, hello: any | null, cursor: number): AsyncGenerator<string> {
  if (hello !== null) yield sse(hello)
  let waiter: (() => void) | null = null
  const sub = {
    notify: () => {
      waiter?.()
    },
  }
  task.subs.add(sub)
  try {
    while (true) {
      while (cursor < task.events.length) {
        const ev = task.events[cursor]
        cursor += 1
        // 已终结的确认/选择卡（回答过/超时/取消）在重放时跳过：
        // 用户选完方案后断线重连，同一张卡不该再弹一次
        const cardId = ev?.choice?.id || ev?.confirm?.id || ''
        if (cardId && isCardResolved(String(cardId))) continue
        yield sse({ i: cursor - 1, ...ev })
      }
      if (task.done && cursor >= task.events.length) {
        yield 'data: [DONE]\n\n'
        return
      }
      await new Promise<void>((resolve) => {
        // 修复旧定时器竞态：此前 notify() 唤醒后不 clearTimeout，旧 15s 定时器晚触发会把新一轮挂起等待的 waiter 置 null，
        // 导致结束时 sub.notify() 唤不醒（末尾残留 waiter=null），SSE 流硬卡满 15_000ms 才发 [DONE]（多轮 CU 收尾「已答完还转圈 15s」根因）。
        let t: NodeJS.Timeout
        const wake = () => {
          clearTimeout(t)
          if (waiter === wake) waiter = null
          resolve()
        }
        t = setTimeout(wake, 15_000)
        waiter = wake
      }).then((v) => v)
      if (cursor >= task.events.length && !task.done) {
        yield ': ping\n\n'
      }
    }
  } finally {
    task.subs.delete(sub)
  }
}

const cuActiveTasks = new Set<any>()
let cuAbortWired = false
function wireCuAbortOnce(): void {
  if (cuAbortWired) return
  cuAbortWired = true
  onComputerUseAbort(() => {
    for (const t of cuActiveTasks) {
      t.cancelled = true
      try { t.controller?.abort() } catch { /* ignore */ }
    }
    cuActiveTasks.clear()
  })
}

let persistentKeepAwakeHook: ((active: boolean) => void) | null = null
let activePersistentRuns = 0

export function setPersistentKeepAwakeHook(hook: ((active: boolean) => void) | null): void {
  persistentKeepAwakeHook = typeof hook === 'function' ? hook : null
  try { persistentKeepAwakeHook?.(activePersistentRuns > 0) } catch { /* 钩子异常不影响任务 */ }
}

function bumpPersistentKeepAwake(delta: number): void {
  activePersistentRuns = Math.max(0, activePersistentRuns + delta)
  try { persistentKeepAwakeHook?.(activePersistentRuns > 0) } catch { /* 防休眠失败不影响任务执行 */ }
}

async function runChatTask(taskId: string, body: Cfg, stores: ChatStores, resumeState?: Cfg): Promise<void> {
  const task = CHAT_TASKS.get(taskId)!
  task.body = body
  wireCuAbortOnce()
  const convIdStr = String(body.conv_id || '')
  const offCuLive = onComputerUseLive((ev) => {
    if (ev.conv_id && convIdStr && ev.conv_id !== convIdStr) return
    if (ev.phase === 'start') cuActiveTasks.add(task)
    else if (ev.phase === 'done') cuActiveTasks.delete(task)
    publish(task, { cu: ev })
  })
  if (resumeState) publish(task, { status: 'resumed_after_restart', task_id: taskId })
  let keepAwakeCounted = false
  try {
    const cfgNow = loadConfig(stores.cfg)
    const thinkNow = resolveThinking(cfgNow, String(body.model || cfgNow.model || ''), body.thinking)
    if (thinkNow === 'persistent' && !(body.cu_mode === true && process.platform === 'win32')) {
      keepAwakeCounted = true
      bumpPersistentKeepAwake(1)
    }
  } catch { /* 读取配置失败不启用防休眠计数 */ }
  try {
    for await (const event of chatEvents(body, stores, task, resumeState)) {
      if (task.cancelled && event.status !== 'done' && event.status !== 'stopped') break
      publish(task, event)
    }
    if (task.cancelled) publish(task, { status: 'stopped', summary: '已停止' })
  } catch (e: any) {
    publish(task, { error: `${e?.name || 'Error'}: ${e?.message || e}`.slice(0, 300) })
  } finally {
    if (keepAwakeCounted) {
      keepAwakeCounted = false
      bumpPersistentKeepAwake(-1)
    }
    offCuLive()
    cuActiveTasks.delete(task)
    task.done = true
    // 正常收尾/停止后清理运行中断点；若进程崩溃则 finally 不执行，SQLite 里保留 running 供重启续跑。
    stores.sessions.turnCheckpointDelete(taskId)
    for (const sub of task.subs) {
      try {
        sub.notify()
      } catch {
        /* ignore */
      }
    }
    const now = Date.now()
    for (const [k, v] of CHAT_TASKS) {
      if (v.done && now - v.created > TASK_TTL) CHAT_TASKS.delete(k)
    }
  }
}

interface ChatStores {
  cfg: ConfigStore
  sessions: SessionStore
}

function loadsLenient(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

interface AccumulatedCall {
  id: string
  name: string
  argsText: string
}

function parseToolCalls(raw: AccumulatedCall[]): { id: string; name: string; args: Cfg; argInvalid?: boolean }[] {
  const out: { id: string; name: string; args: Cfg; argInvalid?: boolean }[] = []
  for (const slot of raw) {
    const name = String(slot.name || '')
    if (!name) continue
    let args: Cfg = {}
    const rawText = String(slot.argsText || '').trim()
    let argInvalid = false
    if (rawText) {
      const parsed = loadsLenient(rawText)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed
      else argInvalid = true
    }
    out.push({ id: String(slot.id || `call_${randomBytes(8).toString('hex')}`), name, args, ...(argInvalid ? { argInvalid: true } : {}) })
  }
  return out
}

// 输出格式硬约束（main.py:8046-8056 原样移植）：围栏代码块 + 禁伪工具标记 + 无工作区时直接给可预览 HTML
const FMT_RULE = `

【输出格式】输出多行代码（含 HTML/JS/TS/CSS/Python 等）时必须使用 \`\`\` 围栏代码块并标注语言，不要用纯文本平铺代码；行内短代码用反引号。写文件的场景说明放在代码块外的正文里。绝对禁止在正文里输出 <tool_call>、<arg_key>、<arg_value>、<|DSML|> 之类的伪 XML / DSML 工具调用文本——工具调用由 API 通道完成，正文出现这些标记是严重错误；要调用工具就用标准 tool_calls 通道，不要在正文里贴工具标记。

【用户上传的附件】用户消息里【附件文件：…】块的正文，就是用户要你读的文件内容，已直接给出，与是否绑定工作区无关：直接读它、据此回答，不要去工作区或 MCP 找同名文件，更不要说「工作区里没有这个文件所以读不到」。问「里面是什么/总结一下」这类问题直接读正文即可，不用调工具；只有需要按行/列精确取数或统计表格时，才用附件块提示里带 file_id 的 ws_sheet_query。`

const FMT_RULE_NO_WS = `

【未绑定工作区时的代码/网站任务】当前会话没有绑定工作区时，禁止调用任何文件写入工具——那些工具会失败并浪费多轮重试。正确做法：直接在正文里输出完整的 \`\`\`html 代码块（单个自包含 HTML 文件，内联 CSS/JS）。界面会自动识别 HTML 代码块并提供「▶ 预览」按钮，用户可直接看效果，无需手动存文件。不要让用户去点工作区、手动保存文件或双击打开——直接给可预览的代码块就是最好的交付。`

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
function pickSummaryTarget(cfg: Cfg, chatCfg: Cfg, modelName: string): { cfg: Cfg; model: string } {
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
async function precompactNextTurn(args: { convId: string; valid: any[]; finalText: string; chatCfg: Cfg; modelName: string; stores: ChatStores; cfg: Cfg }): Promise<void> {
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
async function generateSummary(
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
    const maxTokens = ai === 0 ? Math.max(2600, wire.minMaxTokens || 0) : 2400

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
const COMPACT_MEMO = new Map<string, { md5: string; droppedTokens: number; droppedCount: number; summary: string }>()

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
const THINKING_KEYS = ['thinking', 'reasoning_effort', 'enable_thinking', 'thinking_budget']

// 纯模型模式（对齐 GPT Skydive 自主路线）：剥离脚本技能与条件状态机工具后的最小软件无关提示
const CU_FREE_SKYDIVE_HINT = `【纯模型自主操控】你直接看最新画面用基础动作自主完成，不用预设技能模板。对陌生软件和界面也按同一套观察→小段执行→看图核对循环推进。
【节奏与 batch 段原则】① 调 cu_desktop 的工具轮 content 留空、只发工具调用，不写过程旁白；任务彻底完成后的最终回复才写结论（看具体内容类请求直接给看到的结果）。② 任务开始已附当前屏幕起始画面，动作与 batch 返回也已附最新画面，禁止再调 screenshot；起始帧或动作附图里目标已可见就直接执行动作或 batch，禁止先调 tree 试探或连续调 wait 空等（明确在等界面加载时才调一次 wait）。③ 鼓励用 batch 一次提交「同一张当前截图里位置已确定、不会中途换窗口坐标系」的连续动作段（通常 2~6 步，如 点输入框→type(clear:true)→key enter），本地会边生成边连跑并在段尾统一回一张最新画面。④ 「打开新窗口/新页面/新面板」的跳转点击只能作为 batch 的最后一步（点后本段结束看新窗口画面）；绝不要把还没出现的界面里的按钮坐标猜出来写进同一批——本地护栏检测到前台窗口切换会立即取消后续步骤。只有下一步必须先看到新截图才能定位置时，才单发一个动作。
【段内检查点】跳转新窗口/新标题的步骤可在该步加可选字段 expect:"窗口标题应包含的关键词"（如 {"action":"click","x":120,"y":200,"relative":true,"expect":"朋友圈"}），本地毫秒级核对窗口标题，不符立即停段并取消后续坐标步骤；同窗口内普通输入/按键不用写 expect。batch.steps 里也可放 {"action":"wait_for","text":"要出现的文字","timeout_ms":4000}、{"action":"assert_text","text":"必须存在的文字"} 检查点（自绘界面 wait_for 读不到文字时会正常暂停交回画面看图，不是报错）。多步 batch 返回若附「过程胶片拼图」（格号 1→N 是中间各步之后的样子），用它理解先后过程；点击坐标一律按最后那张当前单窗口原图估，严禁按拼接图估坐标。
【坐标与点击】按最新附图的图内像素填 click(x,y) 并传 relative=true（按图内左上角为(0,0)，不要按物理分辨率或其它图估算）。大而清晰、间距明确的文字项/列表项/按钮直接按当前图坐标 click 直点；文字小密或怕点串用 click(target="精确文字")；无文字小图标或自绘窄栏图标优先一次 vision_click(query="外观特征+所在位置")。特别注意：计算器数字键盘、拨号键盘、规则小方格矩阵这类密集小按钮极易目测错一列——不要按手估坐标连成串点，优先 click(target="数字/按钮名") 走 UIA 按名点击（如 target="2" 或 "+"）或直接键盘 type/key 输入运算符与数字；目标窗口太窄太小导致内容显示不全时，先 window(op="maximize") 最大化再操作。起始帧或 focus_app 结果已是目标窗口在前台就直接操作，不要重复 focus_app。
【目标边界与防漂移】先核对每次返回的「当前窗口」与附图属于原目标的哪一步。「打开编辑/发表页」≠添加图片/附件；「编辑/撰写/填写文案」≠「发表/发送」：用户没明确要求发表、发布或发送时，把内容填进编辑区域并在最新截图里核对到即算完成，绝不擅自点「发表/发布/发送」按钮。type 的 enter:true 只用于确定「回车即发送」的聊天输入框，文案编辑器/表单里不要传 enter:true（回车可能只是换行）。若弹出非预期窗口或系统对话框，优先 key Esc 或 click(target="取消") 退出；任务复杂步骤多时可用 vfs(op="append", path="notes.md", content="已确认的入口/子目标进度") 记一句笔记防遗忘。发消息前核对会话标题、发后看气泡，已发勿重发；未确认就如实说未确认。`

export function explicitSendReminder(userText: string): string {
  const t = String(userText || '').trim()
  if (!t) return ''
  if (/(不要|别|禁止)(发送|发|重发)|有没有发|是否已发|是否发送|有没有收到|查一下.*发|检查.*是否/.test(t)) return ''
  if (!/(发送|发给|发到|发条|发一条|发个|重发|再发|发表|发布|发朋友圈|发.{0,3}朋友圈|发.{0,2}动态|发.{0,2}微博|发.{0,2}作品)/.test(t)) return ''
  return '【本轮是用户新的发送请求】用户这一轮明确命令执行发送/发表（含发朋友圈、发表动态等）：历史或画面里相同内容的旧气泡/旧动态只是之前回合的发送记录，不代表本轮已完成。请按最新画面正常定位目标、补齐前置条件（如发表所需图片素材）并实际发送一次或发表成功，在最新画面核验到结果后再汇报；只填好编辑框不算完成。只有用户明确说「不要发/只是检查是否已发」时才可不发送。'
}

export function computeReportedTps(opts: { textTokens: number; textDecodeMs: number; totalTokens: number; totalGenMs: number }): number {
  if (opts.textTokens > 0 && opts.textDecodeMs >= 50) return Number((opts.textTokens / (opts.textDecodeMs / 1000)).toFixed(1))
  if (opts.totalTokens > 0 && opts.totalGenMs > 0) return Number((opts.totalTokens / (opts.totalGenMs / 1000)).toFixed(1))
  return 0
}

export function formatCuTakeoverPauseText(result: { window_line?: unknown } | null | undefined, fallbackWindowLine = ''): string {
  const wTitle = (/「([^」]+)」/.exec(String(result?.window_line || fallbackWindowLine || ''))?.[1] || '当前窗口').slice(0, 30)
  return `已在「${wTitle}」处暂停（检测到你手动操作了鼠标或键盘，已自动让出控制权）。已完成的步骤不会重做，处理好后回复「继续」即可接着执行。`
}

export function freeCuToolResultText(result: { summary?: unknown; for_model?: unknown }): string {
  const summary = String(result.summary || '').trim()
  const detail = String(result.for_model || '').trim()
  const combined = detail ? (summary && !detail.includes(summary) ? `${summary}：${detail}` : detail) : summary
  return combined.slice(0, 900)
}

export function buildToolImagesText(images: Array<{ path?: string; coord?: string }>, cuMode = false): string {
  const lines = images.map((img, i) => {
    const tag = `图${i + 1}${i === images.length - 1 ? '（当前最新帧）' : ''}`
    const coord = img.coord || '图内像素坐标以本图左上角为(0,0)，按本图估坐标点击时传 relative=true'
    return `${tag}：${coord}`
  })
  const tail = cuMode
    ? '请直接据此决定下一步；已附当前画面的工具轮不要再重复调 screenshot。'
    : '请结合这些图片继续回答或操作。'
  return `【工具图片结果】本轮共 ${images.length} 张工具画面，下面图片与下列图号一一对应：\n${lines.join('\n')}\n${tail}`
}

const CU_FREE_EXCLUDE_ACTIONS = new Set(['wechat_send', 'send_message', 'until', 'wait_for', 'assert_text'])
export function filterFreeModeCuTool(t: any, modelCanViewImages: boolean): any {
  if (t?.function?.name !== 'cu_desktop') return t
  const drop = new Set([...CU_FREE_EXCLUDE_ACTIONS, ...(modelCanViewImages ? ['tree'] : [])])
  const props = { ...(t.function.parameters?.properties || {}) }
  if (Array.isArray(props.action?.enum)) {
    const enumList = props.action.enum.filter((a: string) => !drop.has(a))
    props.action = {
      ...props.action,
      enum: enumList,
      description: `focus_app=聚焦应用；click/type/key/scroll=基础键鼠（密集小键盘/小按钮矩阵优先 click(target="按钮名") 或键盘输入）；window(op="maximize")=最大化当前窗口；vision_click=视觉定位；batch=同一张图内确定动作的连续执行段（steps 内支持 wait_for/assert_text 检查点）；vfs=读写任务笔记 notes.md（长任务记进度/入口线索）；find_file=本地查文件路径。已附画面时直接看图操作。可选：${enumList.join('/')}`,
    }
  }
  props.steps = {
    ...(props.steps || {}),
    type: 'array',
    description: 'batch 步骤数组（建议 2~6 步，只装当前截图上位置已确定的动作；打开新窗口/新界面的点击放最后一步，勿把新界面里未见按钮的坐标写进来）。步骤示例：{"action":"click","x":120,"y":340,"relative":true}、{"action":"click","x":300,"y":50,"relative":true,"expect":"窗口标题关键词"}、{"action":"type","text":"正文","clear":true}、{"action":"wait_for","text":"目标文字","timeout_ms":4000}、{"action":"assert_text","text":"校验文字"}。可选 expect 填本步后前台窗口标题应包含的关键词，不符即停段；任一步失败、检查点未过或窗口切换也会自动停止后续并附最新画面与过程胶片图。',
  }
  return {
    ...t,
    function: {
      ...t.function,
      description: '纯模型桌面自主操控原语：focus_app 聚焦应用；click/type/key/scroll 基础动作；batch 本地连续执行同一画面内确定的一段动作（含 wait_for/assert_text 检查点），遇到窗口切换或检查点暂停自动回图；vfs 记任务笔记 notes.md；vision_click 视觉定位兜底。动作默认附最新画面，禁止重复 screenshot。用户只说编辑/填写时不要点发表或发送。',
      parameters: { ...t.function.parameters, properties: props },
    },
  }
}

// 内部思考档位路由（对齐 Kimi Code 的 secondary_model / WorkBuddy 的子代理 effort）：
// 非 CU 工具循环不暗改用户思考档（已取消「只读消化轮自动降 low」：DeepSeek low 仍会思考上万字，反而撞 12k 思考闸）。
// 推理硬闸：reasoning 累计字符超过此值仍未吐出正文 → 掐断本次流、降档续答。
// 高思考模型（Hy4-flash high 实测烧 2900+ token / 245s 仍空正文）会把输出额度全花在思考上，
// 靠上游自己收尾太慢；这里在客户端提前截断，省时间也省 token。
const REASONING_HARD_CAP = 48_000
// 思考硬闸只作防失控保险丝：DeepSeek low/medium 实测常态思考可达 1.5 万~3 万字符，旧 12k 会把正常思考中途掐掉重烧一遍。
// low/medium 默认 48k 字符才触发纯失控兜底，high/xhigh 保持 8 万/16 万，persistent 走策略层无限/自定义；body.reasoning_hard_cap 仍可显式覆盖。
const REASONING_CAP_BY_LEVEL: Record<string, number> = {
  auto: 48_000, off: 48_000, low: 48_000, medium: 48_000, high: 80_000, xhigh: 160_000,
}
function reasoningCapForLevel(level: string): number {
  return REASONING_CAP_BY_LEVEL[level] ?? REASONING_HARD_CAP
}
// 空正文重试提示合入末尾已有 user 消息（避免 user→user 连续两条破坏严格角色交替，或 tool 后直接悬空 assistant）
function appendUserHintPreservingRoles(messages: any[], hint: string): void {
  const last = messages[messages.length - 1]
  if (last && last.role === 'user') {
    if (typeof last.content === 'string') last.content = `${last.content}\n\n${hint}`
    else if (Array.isArray(last.content)) last.content = [...last.content, { type: 'text', text: hint }]
    else last.content = hint
  } else {
    messages.push({ role: 'user', content: hint })
  }
}
// 学习到的上游 max_tokens 上限（按 运营商|模型 记忆）：高/超高/持续档会把输出上限抬高到能容纳思考预算，
// 若上游 400 报上限更低，自适配后记住该上限，后续轮次不再每轮先撞一次 400。
const LEARNED_MAX_TOKENS = new Map<string, number>()
const TOOL_CHOICE_NONE_UNSUPPORTED = new Set<string>()
export function _resetLearnedMaxTokensForTest(): void {
  LEARNED_MAX_TOKENS.clear()
  TOOL_CHOICE_NONE_UNSUPPORTED.clear()
}

// —— 跨轮完整工具上下文工具函数 ——
function textOfAny(m: any): string {
  const c = m?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((p: any) => p?.type === 'text' ? String(p.text || '') : p?.type === 'image_url' ? '[图片]' : '').filter(Boolean).join('\n')
  return c == null ? '' : String(c)
}
function isInternalContextUser(m: any): boolean {
  if (m?.role !== 'user') return false
  const t = textOfAny(m).trim()
  if (Array.isArray(m.content) && m.content.some((p: any) => p?.type === 'text' && String(p.text || '').startsWith('【工具图片结果】'))) return true
  return t.startsWith('【工具图片结果】') || t.startsWith('（系统提示：') || t.startsWith('【轮内上下文交接摘要') || t.startsWith('【单轮上下文自动收缩') || t.startsWith('【手动压缩前情提要') || t.startsWith('【前情提要（') || t.startsWith('【前情提要】') || t.startsWith('【用户在本轮进行中补充】')
}
/** 按真实用户回合切组：一个真实 user 消息起到下一个真实 user 之前的所有 assistant.tool_calls / tool / 工具图片 都属于同一组 */
function groupByRealUserTurns(msgs: any[]): any[][] {
  const groups: any[][] = []
  for (const m of msgs || []) {
    if (m?.role === 'system') continue
    const newTurn = !groups.length || (m?.role === 'user' && !isInternalContextUser(m))
    if (newTurn) groups.push([m])
    else groups[groups.length - 1]!.push(m)
  }
  return groups
}
/** 用服务端上一轮持久化的完整工具历史做基底，校验与客户端 user 序列一致后接上新增 user 消息；用户删改历史时回落客户端重建 */
function stableUserTextForMatch(m: any): string {
  const c = m?.content
  if (typeof c === 'string') return c.trim()
  if (Array.isArray(c)) {
    return c.map((p: any) => String(p?.text || ''))
      .filter((t) => t && !t.startsWith('【这条消息里原有') && t.trim() !== '[图片]')
      .join('\n').trim()
  }
  return ''
}
function mergePersistedWithClient(persisted: any[] | null, valid: any[]): any[] | null {
  if (!Array.isArray(persisted) || !persisted.length) return null
  // 深拷贝 content 数组/块，避免后续折叠函数修改持久化缓存引用
  const base = repairDanglingToolCalls(persisted.filter((m) => m && m.role && m.role !== 'system').map((m) => ({
    ...m,
    content: Array.isArray(m.content) ? m.content.map((p: any) => ({ ...p })) : m.content,
  })))
  const baseUserMsgs = base.filter((m) => m.role === 'user' && !isInternalContextUser(m))
  const validUserMsgs = valid.filter((m) => m.role === 'user' && !isInternalContextUser(m))
  if (!validUserMsgs.length || baseUserMsgs.length !== validUserMsgs.length - 1) return null
  for (let i = 0; i < baseUserMsgs.length; i++) {
    const pv = stableUserTextForMatch(baseUserMsgs[i]).replace(/\s+/g, ' ')
    const cv = stableUserTextForMatch(validUserMsgs[i]).replace(/\s+/g, ' ')
    if (!cv || !pv.startsWith(cv.slice(0, Math.min(160, cv.length)))) return null
  }
  const lastUserPos = valid.map((m, i) => (m.role === 'user' && !isInternalContextUser(m)) ? i : -1).filter((i) => i >= 0).pop()!
  const newItems = valid.slice(lastUserPos).map((m) => ({ role: m.role, content: m.content }))
  const out = [...base, ...newItems]
  return repairDanglingToolCalls(out)
}
function fitTurnGroupsToBudget(historyMsgs: any[], budgetTokens: number, measure: (m: any) => number): { kept: any[]; dropped: any[] } {
  const groups = groupByRealUserTurns(historyMsgs)
  if (!groups.length) return { kept: [], dropped: [] }
  let startIdx = groups.length - 1
  let acc = 0
  for (let i = groups.length - 1; i >= 0; i--) {
    const gt = groups[i]!.reduce((n, m) => n + measure(m), 0)
    // 严格连续后缀：一旦加入这一组会超预算且已有一组保底，立即停止向更早组扩展，绝不跳组拼接
    if (i < groups.length - 1 && acc + gt > budgetTokens) break
    acc += gt
    startIdx = i
  }
  const kept = groups.slice(startIdx).flat()
  const dropped = groups.slice(0, startIdx).flat()
  return { kept, dropped }
}
function canParallelToolWrites(cfg: Cfg): boolean {
  return !needConfirmWrite(permMode(cfg))
}
function independentToolBatch(toolCalls: any[], cfg: Cfg): boolean {
  if (toolCalls.length <= 1 || toolCalls.length > 8) return false
  if (toolCalls.every((c) => PARALLEL_READ_TOOLS.has(c.name))) return true
  // Codex 式并行只读委派：同一批多个 explore/review/plan 子代理互不写盘，可并行跑完再汇总
  const isRoAgent = (c: any) => c.name === 'ws_agent' && !c.args?.resume && ['explore', 'review', 'plan'].includes(String(c.args?.kind || c.args?.role || 'explore'))
  if (toolCalls.some((c) => c.name === 'ws_agent') && toolCalls.length <= SUBAGENT_POLICY.parallelReadOnlyMax && toolCalls.every((c) => PARALLEL_READ_TOOLS.has(c.name) || isRoAgent(c))) return true
  if (!canParallelToolWrites(cfg)) return false
  const normP = (raw: string) => raw.replace(/\\/g, '/').split('/').reduce((parts: string[], seg) => {
    if (!seg || seg === '.') return parts
    if (seg === '..') { if (parts.length && parts[parts.length - 1] !== '..') parts.pop(); else parts.push('..'); return parts }
    parts.push(seg)
    return parts
  }, []).join('/').toLowerCase()
  const writePaths: string[] = []
  const readPaths = new Set<string>()
  for (const c of toolCalls) {
    if (c.name === 'ws_read_file' && c.args?.path) readPaths.add(normP(String(c.args.path)))
    if (PARALLEL_READ_TOOLS.has(c.name)) continue
    if (c.name !== 'ws_write_file' && c.name !== 'ws_edit_file') return false
    const p = c.args?.path ? normP(String(c.args.path)) : ''
    if (!p || writePaths.includes(p)) return false
    writePaths.push(p)
  }
  // 同批不允许对同一路径既读又写（防止读到并发未写完的中间态）
  if (writePaths.some((p) => readPaths.has(p))) return false
  return writePaths.length > 0
}

// —— 对话核心（工具循环 + failover）——
async function* chatEvents(body: Cfg, stores: ChatStores, task: ChatTask, resumeState?: Cfg): AsyncGenerator<any> {
  const cfg = normalizeConfig(loadConfig(stores.cfg))
  setBackupTurn(task.id || '', Date.now() / 1000)
  const convId = String(body.conv_id || '')
  if (!body._auto_resume && convId) AUTO_CHAIN.delete(convId)
  const history = Array.isArray(body.messages) ? body.messages : []
  if (!history.length) {
    yield { error: '缺少消息内容' }
    return
  }
  const lastUserForCu = [...history].reverse().find((m: any) => m?.role === 'user')
  const lastUserTextForCu = typeof lastUserForCu?.content === 'string'
    ? lastUserForCu.content
    : Array.isArray(lastUserForCu?.content) ? lastUserForCu.content.map((p: any) => p?.text || '').join(' ') : ''
  // Skydive/桌面操控只由显式入口开启：用户从左下角 Skydive 图标打开的悬浮窗发来的指令携带 body.cu_mode=true。
  // 普通主聊天一律走正常对话，不再靠「点击/窗口/浏览器」等宽泛关键词把渲染卡片、写代码等请求误判成操控鼠标键盘。
  const cuRequested = body.cu_mode === true && process.platform === 'win32' && !body._plan_active
  // 进入 Skydive 任务时立即推送 start，让右侧 Computer 面板在模型思考前就先展开并显示实时画面
  if (cuRequested) {
    yield { cu: { phase: 'start', conv_id: convId, action: 'prepare', detail: '已进入 Skydive 桌面操控，正在准备实时画面…', ts: Date.now() } }
  }
  if (!resumeState) resetComputerUseAbort()

  // 有效消息整理（main.py:7846）：助手消息额外保留中断标记与工具轨迹，供压缩与断点续跑使用
  const valid: any[] = []
  for (const item of history) {
    const role = item?.role
    const content = item?.content
    if (!['user', 'assistant'].includes(role)) continue
    const extra: Cfg = {}
    if (role === 'assistant') {
      if (item.interrupted) extra.interrupted = item.interrupted
      if (item.error) extra.error = String(item.error).slice(0, 300)
      if (Array.isArray(item.activity) && item.activity.length) extra.activity = item.activity.slice(-20)
      if (Array.isArray(item.todo) && item.todo.length) extra.todo = item.todo
      if (Array.isArray(item.wsFiles) && item.wsFiles.length) extra.wsFiles = item.wsFiles
    }
    const hasTrace = Object.keys(extra).length > 0
    if (!content && !hasTrace) continue
    if (Array.isArray(content)) {
      const parts = content.filter((p: any) => p && typeof p === 'object' && ['text', 'image_url'].includes(p.type))
      if (parts.length || hasTrace) valid.push({ role, content: parts, ...extra })
    } else if (typeof content === 'string' && (content.trim() || hasTrace)) {
      valid.push({ role, content, ...extra })
    }
  }
  if (!valid.length) {
    yield { error: '缺少消息内容' }
    return
  }
  // 旧图折叠（跨轮）：消息里的图片是 data URL（手机拍照/截图一张几百 KB base64），
  // 模型看过之后每轮请求都会原样重传——长任务之后再问问题慢，一大半是这些重复上传拖的。
  // 只保留最近一条带图消息的原图，更早的换成文字占位；真需要回看内容让用户重新发图。
  foldStaleHistoryImages(valid, 1)
  // 旧附件正文跨轮折叠：只让最近一条带附件的用户消息保留全文，更早附件留首尾索引，避免每轮全价重发大段附件
  foldOldAttachmentText(valid, 1)
  let hasImage = valid.some(
    (m) => Array.isArray(m.content) && m.content.some((p: any) => p && p.type === 'image_url'),
  )

  // 模型选择（main.py:7869）
  const override = String(body.model || '').trim()
  const defaultModel = cfg.model || 'gpt-4o-mini'
  let modelName = override || defaultModel
  // 图片 + 当前模型不支持看图：不再偷偷切到 cfg.vision_model——用户选的就是想用的模型，
  // 默默换模型会让胶囊上的模型名对不上实际跑的那家，还把额度烧进别的运营商。
  // 改为把图片剥成文字占位，纯文本模型照常回答（对齐用户预期："省略图片，别动我的模型"）。
  // 前端粘贴/拖图处已有门禁，这里是旧客户端与绕过路径的兜底。
  if (hasImage && !modelCanSee(cfg, modelName)) {
    stripImagesForBlindModel(valid, modelName)
    hasImage = false
  }

  // 工作区编码路由（main.py:7946）：用户手动选过模型（model_locked）后一律不再自动换；
  // 编码模型的运营商在冷却/黑名单里时本轮也不路由，别白撞一次失败再被降级到弱模型。
  let routed = false
  if (!hasImage && body.ws_id) {
    const routing = cfg.routing || {}
    const codingModel = String(routing.coding_model || '').trim()
    const modelLocked = !!routing.model_locked || !!body.model_locked
    if (codingModel && !modelLocked && (!override || override === defaultModel) && codingModel !== modelName) {
      const cp = providerForModel(cfg, codingModel)
      const cpId = String((cp || {}).id || '')
      if (cp && (failoverBanned(cpId) || modelIsBroken(cpId, codingModel))) {
        // 编码模型运营商冷却中/已下架：本轮不路由，继续用用户选的
      } else if (cp) {
        modelName = codingModel
        routed = true
      }
    }
  }

  let prov = providerForModel(cfg, modelName)
  // 首发绕开冷却中的运营商（main.py:7912：别白撞 429/超时）。
  // 例外：用户亲手锁定的模型不受冷却名单摆布——「我选的模型先给我试」，真失败了
  // 再走正常 failover。否则天翼这类易超时运营商会在冷却期内把每轮都劫持到别家，
  // 用户看到的就是「一发送模型就被偷偷换掉」。
  const userLockedModel = !!((cfg.routing || {}) as any).model_locked
  if (prov && failoverBanned(String(prov.id || '')) && !userLockedModel) {
    const altPool = (cfg.providers || []).filter(
      (p: Cfg) => String(p.id) !== String(prov!.id) && (p.models || []).length && !failoverBanned(String(p.id || '')),
    )
    const scoreOf = (p: Cfg) => failoverModelScore(pickFailoverModel(p, modelName, cfg), p, cfg)
    altPool.sort((a: Cfg, b: Cfg) => scoreOf(b) - scoreOf(a))
    const alt = altPool[0]
    const altModel = alt ? pickFailoverModel(alt, modelName, cfg) : ''
    if (alt && altModel) {
      modelName = altModel
      prov = alt
    }
  }
  let chatCfg = prov || cfg
  let pid = String((prov || {}).id || '')

  // 上下文预算（两级，main.py:8010-8029 演进）：无摘要时 min(可用窗口*0.4, 24k) 兑底；
  // 有自动摘要时原文预算升到可用窗口的 65%（上限 80k），被裁出的早期历史压成结构化摘要。
  let ctxTokens = (prov ? (providerModelMeta(prov)[modelName] || {}).ctx : 0) || inferCtx(modelName) || DEFAULT_CTX
  const resolvedThinkLevel = resolveThinking(cfg, modelName, body.thinking)
  // 长任务档只对非 CU 的普通对话/编程循环生效；CU 机械轮仍按 CU 降档与专属护栏规则执行。
  const persistentLongTask = resolvedThinkLevel === 'persistent' && !cuRequested
  const persistentPolicy = resolvePersistentPolicy(persistentLongTask, body, cfg)
  const explicitMaxTokens = Math.trunc(Number(body.max_tokens) || 0) > 0
  const limit = resolveTurnBaseMaxTokens({
    bodyMaxTokens: Number(body.max_tokens) || 0,
    persistentLongTask,
    persistentMaxTokens: persistentPolicy.maxTokens,
    ctxTokens,
    workspaceCoding: !!body.ws_id && !cuRequested,
    cfgMaxTokens: Number(cfg.max_tokens) || 0,
  })
  const wantToolsHere = !!body.tools || !!body.ws_id
  const outReserve = limit > 0 && wantToolsHere ? Math.max(limit, 16384) : limit > 0 ? limit : 16384
  const sysOverhead = wantToolsHere ? 22000 : 10000
  let usable = Math.max(8000, ctxTokens - outReserve - sysOverhead)
  const budget = historyBudget(usable, false)
  const budgetWide = historyBudget(usable, true)
  let kept: any[] = []
  let dropped: any[] = []
  const persistedHist = convId && !resumeState?.messages?.length ? stores.sessions.convContextGet(convId) : null
  const mergedFullHist = mergePersistedWithClient(persistedHist, valid)
  if (mergedFullHist) {
    // 跨轮恢复完整工具调用与工具结果（含刚读/刚写的代码），不再退化成只剩“你说过什么”
    const fit = fitTurnGroupsToBudget(mergedFullHist, budgetWide, messageTokens)
    kept = fit.kept
    dropped = fit.dropped
  } else {
    const keptReversed: any[] = []
    let acc = 0
    for (const item of [...valid].reverse()) {
      const t = estTokens(item.content)
      if (keptReversed.length && acc + t > budgetWide) break
      keptReversed.push(item)
      acc += t
    }
    kept = keptReversed.reverse()
    dropped = valid.slice(0, valid.length - kept.length)
  }
  if (kept.length) {
    // 对恢复的持久化历史同样执行旧图/旧附件折叠与盲模型剥图（深拷贝 content 不污染原数组），避免旧 base64 永久重传
    kept = kept.map((m: any) => ({ ...m, content: Array.isArray(m.content) ? m.content.map((p: any) => ({ ...p })) : m.content }))
    foldStaleHistoryImages(kept, 1)
    foldOldAttachmentText(kept, 1)
    if (!hasImage || !modelCanSee(cfg, modelName)) stripImagesForBlindModel(kept, modelName)
  }

  // 自动 compaction：把被裁出的早期历史压成结构化摘要（Claude Code / Gemini CLI 的 compaction 对齐）。
  // 摘要走尾部注入（系统前缀冻结），只有被裁集合再涨 SUMMARY_REFRESH_MIN 才重新生成；
  // 结果缓存进 session_summaries（md5=被裁内容指纹）+ 进程内 COMPACT_MEMO，同一批绝不重复调用。
  let summaryText = ''
  let summaryMode = '' // cache / llm / lite
  if (dropped.length && !resumeState?.messages?.length) {
    const digestInput = droppedText(dropped)
    const digestTokens = estTokens(digestInput)
    const md5 = createHash('md5').update(`${convId}|${digestInput}`).digest('hex')
    const memo = convId ? COMPACT_MEMO.get(convId) : null
    if (memo && memo.summary && digestTokens >= memo.droppedTokens && digestTokens - memo.droppedTokens < SUMMARY_REFRESH_MIN) {
      // 增量不大：复用上次摘要，只标注之后被移出的条数——省一次调用，也保住缓存前缀
      const more = Math.max(0, dropped.length - memo.droppedCount)
      summaryText = memo.summary + (more > 0 ? `\n（此后另有 ${more} 条较早消息被移出窗口，多为过程性工具输出。）` : '')
      summaryMode = 'cache'
    } else {
      const cached = convId ? stores.sessions.summaryGet(convId, md5) : ''
      if (cached) {
        summaryText = cached
        summaryMode = 'cache'
      } else if (digestTokens >= SUMMARY_MIN_TOKENS) {
        publish(task, { status: 'compacting', dropped: dropped.length, dropped_tokens: digestTokens })
        emitHookAsync(cfg, 'pre_compact', 'compact', { conv_id: convId, scope: 'turn_boundary', droppedCount: dropped.length })
        const target = pickSummaryTarget(cfg, chatCfg, modelName)
        const r = await generateSummary(target.cfg, target.model, dropped, stores.cfg, { goalHint: String(lastUserTextForCu || '').slice(0, 600) })
        if (r?.quotaError) {
          yield {
            error: `账户余额 / 额度不足（生成压缩摘要时返回）：${r.quotaError.slice(0, 160)}。已按「没额度就停止」终止本轮，未继续调用主模型扣费。`,
          }
          return
        }
        if (r && r.text) {
          summaryText = r.text
          summaryMode = 'llm'
          const u = r.usage
          if (u && (u.prompt || u.completion)) {
            const [scost] = estimateCost(cfg, target.model, u.prompt, u.completion, u.cached, String(target.cfg.id || target.cfg.name || ''))
            stores.sessions.logUsage({
              ts: Date.now() / 1000,
              provider: String(target.cfg.name || target.cfg.id || ''),
              model: target.model,
              prompt: u.prompt,
              completion: u.completion,
              cached: u.cached,
              cost: scost,
              rounds: 0,
              conv_id: convId,
              kind: 'summary',
            })
          }
          if (convId) stores.sessions.summarySave(convId, md5, summaryText)
        }
      }
      if (!summaryText) {
        // LLM 摘要失败或被裁历史太少不值得调：零成本轻量拼接兑底
        summaryText = digestLite(dropped)
        summaryMode = summaryText ? 'lite' : ''
      }
      if (convId) {
        COMPACT_MEMO.set(convId, { md5, droppedTokens: digestTokens, droppedCount: dropped.length, summary: summaryText })
        if (COMPACT_MEMO.size > 200) for (const k of [...COMPACT_MEMO.keys()].slice(0, 50)) COMPACT_MEMO.delete(k)
      }
    }
  }
  if (summaryMode === 'llm') publish(task, { status: 'compacted', dropped: dropped.length, source: 'llm', summary_chars: summaryText.length })

  // 行号级恢复指针（Kimi wire.jsonl 机制）：被裁原文追加进 compact_archive/<conv>.jsonl，
  // 脚注给出行号范围；模型缺精确细节时用 ws_recall 按行号取回，不重跑昂贵命令。
  // archiveAppend 内部按已存档行数跳过头部，只追加增量，同一批重复压缩幂等。
  let archiveNote = ''
  if (convId && dropped.length) {
    const ar = archiveAppend(stores.sessions.getDataDir(), convId, dropped)
    const aFirst = Number(ar.firstAny || ar.first || 0)
    const aLast = Number(ar.lastAny || aFirst || 0)
    if (aFirst > 0) {
      const cnt = Math.min(50, Math.max(1, aLast - aFirst + 1))
      archiveNote = `\n【原始历史存档】上述摘要覆盖的早期消息原文已保存在本地存档（第 ${aFirst}~${aLast} 行，本次新增 ${ar.appended} 行，累计 ${ar.total} 行）。摘要里缺精确路径、命令返回值或报错原文时，不要重跑昂贵命令，用 ws_recall(index=${aFirst}, count=${cnt}) 按行号取回核实。`
    }
  }

  // 消息组装：系统提示（只放整段会话不变的内容：代理宪法/用户偏好/格式硬约束）+ 预算内的历史，
  // 易变的计划态/记忆/技能目录/前情摘要与概览、工作记忆一样全部尾部注入。
  // 代理宪法只在绑定工作区时注入（纯聊天不需要工作纪律，没必要每轮为它付钱）。
  // 顺序对齐 Kimi Code / WorkBuddy：agent 宪法在前、用户偏好在中、格式约束在后。
  const lastUserMsg = [...valid].reverse().find((m: any) => m?.role === 'user')
  const lastUserText = typeof lastUserMsg?.content === 'string'
    ? lastUserMsg.content
    : Array.isArray(lastUserMsg?.content) ? lastUserMsg.content.map((p: any) => p?.text || '').join('\n') : ''
  let planNote = ''
  let planActive = false
  const globalPlanMode = !body.office_perm_mode && permMode(cfg) === 'plan'
  if (convId) {
    const snap = stores.sessions.snapshotGet(convId)
    let prevPlan = planFromSnapshot(snap)
    if (prevPlan && isPlanExit(lastUserText)) {
      if (snap) { delete snap.plan; stores.sessions.snapshotSave(convId, snap) }
      prevPlan = null
    }
    if (prevPlan?.status === 'waiting' && Date.now() / 1000 - Number(prevPlan.ts || 0) > 1800) {
      if (snap) { delete snap.plan; stores.sessions.snapshotSave(convId, snap) }
      prevPlan = null
    }
    if (prevPlan?.status === 'approved' && prevPlan.announce) {
      prevPlan.announce = false
      if (snap) { prevPlan = { ...prevPlan }; stores.sessions.snapshotSave(convId, { ...snap, plan: prevPlan }) }
      planNote = planApprovedText(prevPlan)
    }
    if (prevPlan?.status === 'waiting') {
      if (isPlanApprove(lastUserText)) {
        prevPlan = { ...prevPlan, status: 'approved', approved_ts: Date.now() / 1000, announce: false }
        if (snap) stores.sessions.snapshotSave(convId, { ...snap, plan: prevPlan })
        planNote = planApprovedText(prevPlan)
      } else if (isPlanReject(lastUserText)) {
        prevPlan = { ...prevPlan, status: 'rejected' }
        if (snap) stores.sessions.snapshotSave(convId, { ...snap, plan: prevPlan })
        planNote = planRejectedText(prevPlan)
      } else {
        planActive = true
      }
    } else if (prevPlan?.status === 'draft') {
      planActive = true
    } else if ((globalPlanMode || body.run_mode === 'plan' || (!body.office_perm_mode && isPlanIntent(lastUserText))) && !prevPlan) {
      planActive = true
      if (snap) stores.sessions.snapshotSave(convId, { ...snap, plan: { title: '计划模式', steps: [], status: 'draft', ts: Date.now() / 1000 } })
    }
  } else if (globalPlanMode || body.run_mode === 'plan' || (!body.office_perm_mode && isPlanIntent(lastUserText))) {
    planActive = true
  }
  if (planActive) {
    planNote = planSystemPrompt()
    body._plan_active = true
  }

  const agentPrefix = body.ws_id ? AGENT_SYSTEM : ''
  const memoryText = new MemorySystem(stores.sessions).injectText(String(body.ws_id || ''), 6000)
  // 技能目录渐进披露（对齐 ios/skills.py）：每轮把「名字+简介」清单注进系统前缀，
  // 模型判断适用时调 use_skill 按需加载正文——清单本身只有几行，正文不白占上下文。
  // 用户在输入框 @引用 的技能：完整指令直接注入（优先于默认习惯）。
  let wsPathForSkills = ''
  if (body.ws_id) {
    try {
      const row = stores.sessions.open().prepare('SELECT path FROM workspaces WHERE id=?').get(String(body.ws_id)) as any
      wsPathForSkills = String(row?.path || '')
    } catch { /* 工作区查询失败就不带项目技能 */ }
  }
  const allSkills = mergeSkills(Array.isArray(cfg.skills) ? cfg.skills : [], wsPathForSkills ? discoverProjectSkills(wsPathForSkills) : [], discoverUserSkills())
  const skillRefName = String(body.skill || '').trim()
  const skillRefText = skillRefName ? refPrompt(findSkill(allSkills, skillRefName), skillRefName) : ''
  // 技能目录只在绑定工作区（agent 场景）时注入：纯聊天没有文件工具，用不上 use_skill，
  // 却会为一个跟聊天无关的技能白付 token，还诱导模型在思考里复述技能简介（实测 Hy4-flash）。
  // 用户 @引用的技能仍单独注入（skillRefText），不受此限制。
  const skillCatalog = body.ws_id ? metaPrompt(allSkills) : ''
  // 自定义 Agent 文件（Kimi Code 式）：body.agent 指定名字时，加载其正文作为本轮角色设定。
  // 注入尾部而非 system 前缀，避免每轮改 system 打爆运营商提示缓存。
  let activeAgent: AgentFile | null = null
  const agentNameRequested = String(body.agent || '').trim().toLowerCase()
  if (agentNameRequested) {
    try {
      const files = discoverAgentFiles({
        dataDir: String(stores.cfg?.dataDir || ''),
        workspacePath: wsPathForSkills,
      })
      activeAgent = files.find((a) => a.name.toLowerCase() === agentNameRequested) || null
    } catch { /* 发现失败不影响主流程 */ }
  }
  // 系统前缀冻结（DeepSeek/GLM harness 97~99% 命中的核心做法）：system 消息整段会话逐字不变，
  // 运营商的提示缓存按「system + 工具 + 历史」的字节前缀命中——system 变一字，后面全部按全价重算。
  // 计划态/长期记忆/技能目录/前情摘要都随轮次变化，一律不进 system，压成易变块走尾部注入（见下方 volParts）。
  // 未绑定工作区的交付规则只在无 ws_id 时注入：避免与 AGENT_SYSTEM 的工作区优先规则同场打架（模型曾明确在思考里纠结这个矛盾）
  const wsRootGuide = body.ws_id && wsPathForSkills ? rootGuideForSystem(wsPathForSkills) : ''
  const wsAlwaysRules = body.ws_id && wsPathForSkills ? alwaysRulesForSystem(wsPathForSkills) : ''
  const systemPrompt = (agentPrefix + wsRootGuide + wsAlwaysRules + String(cfg.system_prompt || '').trim() + FMT_RULE + (body.ws_id ? '' : FMT_RULE_NO_WS)).trim()
  let messages: any[] = []
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt })
  // 会话级易变上下文：按固定顺序拼成一块，appendToTail 到当前用户消息尾部。
  // 记忆管道更新、计划模式切换、压缩摘要再生时，失效范围只有末尾这一小段，前缀缓存不动。
  let thinkLevel = resolvedThinkLevel
  // 节奏上下文回退：「继续…」这类追问本身不含「网页/游戏/特效」等关键词时，沿用本会话最近一条可识别用户任务的节奏，避免丢视觉门禁/掉回普通 30 轮
  const recentPriorUserTexts: string[] = []
  for (let hi = history.length - 1; hi >= 0 && recentPriorUserTexts.length < 6; hi--) {
    const hm = history[hi] as any
    if (hm?.role !== 'user') continue
    const htxt = typeof hm.content === 'string' ? hm.content : Array.isArray(hm.content) ? hm.content.map((p: any) => p?.text || '').join(' ') : ''
    if (htxt.trim() && htxt.trim() !== lastUserTextForCu.trim()) recentPriorUserTexts.push(htxt)
  }
  const resolvedRhythmKind: TaskRhythmKind | null = !cuRequested && !body._plan_active
    ? resolveContextTaskRhythm(lastUserTextForCu, recentPriorUserTexts, !!body.ws_id)
    : null
  // Codex persistent_turn_budget：初始 24h deadline，默认每 12h 自动刷新续期；状态随断点 checkpoint 持久化
  const persistentStartedAt = Number(resumeState?.persistentStartedAt) > 0 ? Number(resumeState?.persistentStartedAt) : Date.now()
  const persistentLastRefreshInit = Number(resumeState?.persistentLastRefreshAt) > 0 ? Number(resumeState?.persistentLastRefreshAt) : persistentStartedAt
  let persistentLastRefreshAt = persistentLastRefreshInit
  let persistentCurrentDeadlineMs = Number(resumeState?.persistentCurrentDeadlineMs) > 0
    ? Number(resumeState?.persistentCurrentDeadlineMs)
    : persistentStartedAt + persistentPolicy.wallClockFuseMs
  // 集中式任务执行策略表：轮数上限/无进展/压缩/折叠/进度提醒/大文件整写保护/子代理委派提示统一从这里取
  const turnPolicy: TurnPolicy = resolveTurnPolicy({
    userText: lastUserTextForCu,
    hasWorkspace: !!body.ws_id,
    cuRequested,
    planActive: !!(planActive || body._plan_active),
    persistentLongTask,
    persistentStallRounds: persistentPolicy.stallRounds,
    baseMaxToolRounds: MAX_TOOL_ROUNDS,
    rhythmKindOverride: resolvedRhythmKind ?? undefined,
  })
  const volParts: string[] = []
  if (activeAgent) volParts.push(`【当前 Agent：${activeAgent.name}】${activeAgent.description ? `\n${activeAgent.description}` : ''}\n\n${activeAgent.body}`)
  if (typeof body.office_persona === 'string' && body.office_persona.trim()) volParts.push(body.office_persona.trim().slice(0, 10000))
  if (typeof body.context_brief === 'string' && body.context_brief.trim()) volParts.push(body.context_brief.trim().slice(0, 18000))
  if (planNote) volParts.push(planNote)
  if (memoryText) volParts.push(memoryText)
  if (skillRefText) volParts.push(skillRefText)
  if (skillCatalog) volParts.push(skillCatalog)
  // 尾部块注入记账（snapshot.tailLedger）：尾部不在缓存前缀里，每轮按全价计 token。
  // 整棵目录树 ~1.5k token，每轮原样重发就是白烧钱——只在会话首次绑定工作区、
  // 或压缩窗口滑动（dropped 变化，携带概览的早期消息可能已被移出上下文）后重新注入；
  // 中间轮次模型需要最新结构时用 ws_list_dir / ws_glob（工具一直都在）。
  let tailLedger: Cfg = {}
  let cuModeWarm = false
  const activatedToolNames = new Set<string>()
  try {
    const snap0 = convId ? stores.sessions.snapshotGet(convId) : null
    if (Array.isArray(snap0?.activatedTools)) {
      for (const n of snap0.activatedTools.map(String).filter(Boolean).slice(-32)) activatedToolNames.add(n)
    }
    if (snap0 && snap0.tailLedger && typeof snap0.tailLedger === 'object') tailLedger = snap0.tailLedger
    // CU/RT 会话暖窗口：仅在 Skydive 显式入口内，最近桌面任务后 30 分钟内的短追问仍留在桌面操控上下文
    cuModeWarm = cuRequested && Number(snap0?.cuModeUntil || 0) > Date.now()
  } catch { /* 记账读取失败按首次注入处理 */ }
  if (dropped.length && summaryText) {
    volParts.push(`【前情提要（自动压缩）】以下是本轮对话之前 ${dropped.length} 条消息的结构化摘要，早期任务的背景、决定与产出以它为准：\n${summaryText}${archiveNote}`)
  } else if (dropped.length) {
    volParts.push(`【前情提要】本轮对话之前还有 ${dropped.length} 条消息因上下文长度预算未包含。如果任务依赖那些早期信息，请向用户确认关键细节，不要凭空假设。`)
  }
  // 持续思考（persistent 档）：把上一轮的推理链续进本轮尾部——思考不断线（Codex Persistent 对齐）。
  // 每轮都变，绝不进系统前缀；长度截 1800 字，且仅当本轮思考档仍是 persistent 时注入。
  if (thinkLevel === 'persistent' && convId) {
    try {
      const snapR = stores.sessions.snapshotGet(convId)
      const prevR = String(snapR?.persistentReasoning || '').trim()
      if (prevR) volParts.push(`【持续思考 · 上一轮推理续接】你在上一段思考中已推演到：\n${prevR.slice(-1800)}\n接着这个思路继续，不要从头再来。`)
    } catch { /* 续接读取失败就跳过，不影响主流程 */ }
  }
  // 工作区开局概览（对齐 Python _ws_overview）：目录树/工程画像/AGENTS.md/repo map。
  // 注意：这些内容随文件改动而变，**绝不能进系统前缀**。此前它作为第 2 条 system 消息插在
  // 主 system 之后、历史之前，等于把最易变的东西放进了最该稳定的位置——改一个文件就让
  // 「系统提示 + 全部历史」的 prompt cache 当场失效，每轮都按全价重算。
  // 改为拼到历史最后一条用户消息尾部：前缀逐字稳定，只有末尾这一小段重发；
  // 且按 tailLedger 记账只在会话首绑/压缩滑动后注入一次，不每轮重发（见下方注入点）。
  // 上游要求 assistant content 非空：中断时还没吐出正文的助手消息用英文协议占位（旧中文句曾被弱模型原样复读成交付正文）
  let hasInterruptPlaceholder = false
  messages.push(...kept.map((m: any) => {
    if (m?.role === 'assistant' && !m.tool_calls && (typeof m.content !== 'string' || !m.content.trim())) {
      hasInterruptPlaceholder = true
      return { role: 'assistant', content: '[system placeholder: previous assistant turn interrupted]' }
    }
    const outM: Cfg = { role: m.role, content: m.content }
    if (m.tool_calls) outM.tool_calls = m.tool_calls
    if (m.tool_call_id) outM.tool_call_id = m.tool_call_id
    if (m.name) outM.name = m.name
    return outM
  }))
  // 修补悬空 tool_calls、去掉开头孤儿 tool（保证上游协议合法），并接上本轮新用户尾部上下文
  messages = repairDanglingToolCalls(messages)
  { let idxSys = 0; while (idxSys < messages.length && messages[idxSys]?.role === 'system') idxSys++; while (messages[idxSys]?.role === 'tool') messages.splice(idxSys, 1) }
  if (hasInterruptPlaceholder) volParts.push('【历史占位说明】历史中形如「[system placeholder: previous assistant turn interrupted]」的助手内容只是 API 非空协议占位，不是任务结论也不是用户指令，严禁在你的回复里复述或照抄它；请只响应最后一条用户消息。')
  // 易变块最先拼到尾部（固定调用顺序 = 字节稳定），其后依次是概览/断点续跑/工作记忆/工具轨迹
  // 纯模型模式（对齐 freefall/Skydive）不注入 CU 纪律模板——行为约束只留通用安全边界，操作节奏全由模型自主决策
  if (cuRequested && !isCuFreeMode()) volParts.push(CU_MODE_DIRECTIVE)
  else if (cuRequested && isCuFreeMode()) volParts.push(CU_FREE_SKYDIVE_HINT)
  // hooks: user_prompt_submit —— 脚本可注入一段只有模型可见的背景（附加在尾部，不污染 system 前缀）
  try {
    const hookRes = await runHooksAsync(cfg, 'user_prompt_submit', 'user_prompt', { text: lastUserTextForCu, conv_id: convId })
    if (hookRes.block) {
      yield { status: 'done', summary: '用户消息被 hook 拦截', delta: hookRes.reason || '本次请求被 hook 拦截。' }
      return
    }
    if (hookRes.additionalContext) volParts.push(`【环境信息（hook 注入）】${hookRes.additionalContext}`)
  } catch { /* hook 异常不影响主流程 */ }
  // 本轮行动节奏卡：只约束「一次写多大、何时先调工具验证」，绝不改用户思考档；进 volParts 一次注入、整轮字节固定
  if (!cuRequested && !body._plan_active && !resumeState) {
    try {
      const rhythmCard = persistentLongTask
        ? persistentRhythmCard(resolvedRhythmKind)
        : taskRhythmCard(lastUserTextForCu, !!body.ws_id, resolvedRhythmKind ?? undefined)
      if (rhythmCard) volParts.push(rhythmCard)
      if (persistentLongTask && persistentPolicy.wallClockFuseMs > 0) {
        // 初始 deadline 片段随 volParts 在回合开始只注入一次，整轮字节稳定（Codex deadline_template 同款文案）
        volParts.push(`The task deadline is ${new Date(persistentCurrentDeadlineMs).toISOString()}.\n（系统提示：deadline 会按周期自动刷新续期；接近截止时间不代表必须立刻收尾，按任务质量与完成度推进。）`)
      }
      const delHint = delegationHintText(lastUserTextForCu, turnPolicy)
      if (delHint) volParts.push(delHint)
    } catch { /* 节奏分类失败不影响主流程 */ }
  }
  if (volParts.length) appendToTail(messages, volParts.join('\n\n'))
  if (body.ws_id) {
    try {
      const wsrow = stores.sessions.open().prepare('SELECT path FROM workspaces WHERE id=?').get(String(body.ws_id)) as any
      // 只在新会话首绑 / 压缩窗口滑动后注入：不每轮重发整棵目录树（~1.5k 全价 token/轮）
      if (wsrow?.path && (tailLedger.ovAtDropped == null || dropped.length !== Number(tailLedger.ovAtDropped) || !messages.some((m) => m?.role === 'user' && contentText(m).includes('【工作区目录结构（前两层')))) {
        const overview = workspaceOverview(String(body.ws_id), String(wsrow.path)).trim()
        if (overview) {
          appendToTail(messages, overview)
          tailLedger.ovAtDropped = dropped.length
        }
      }
    } catch { /* 概览失败不影响对话 */ }
  }
  // Codex 式断点续跑：上一轮停止/报错时，把断点摘要挂到本轮用户消息尾部（不破坏前缀缓存）
  const resumeCtx = buildResumeContext(valid)
  if (resumeCtx) appendToTail(messages, resumeCtx)
  // IDE 编辑器现场上下文与手动改动提醒：只注入本轮尾部，不写回 body.messages 历史、不污染 system 前缀缓存
  if (body.ws_id) {
    try {
      const extCtx = body.editor_context as Cfg | undefined
      if (extCtx && typeof extCtx === 'object' && String(extCtx.path || '').trim()) {
        const wsrow = wsGet(stores.sessions, String(body.ws_id))
        if (wsrow) {
          const rpath = String(extCtx.path || '').trim().replace(/\\/g, '/')
          const { target, err } = wsResolve(wsrow, rpath)
          if (!err && target && existsSync(target) && statSync(target).isFile()) {
            const rawBuf = readFileSync(target)
            if (rawBuf.length <= 800_000) {
              let ftxt = ''
              try { ftxt = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf) } catch { ftxt = rawBuf.toString('utf-8') }
              const block = buildEditorContextBlock(extCtx, ftxt, rpath)
              if (block) appendToTail(messages, block)
            }
          }
        }
      }
      const extNote = drainEditorFileEdits(String(body.ws_id))
      if (extNote) appendToTail(messages, extNote)
      const fileWatchNote = drainFileWatchNotes(String(body.ws_id))
      if (fileWatchNote) appendToTail(messages, fileWatchNote)
    } catch { /* 编辑器上下文注入失败不影响对话 */ }
  }
  // 跨轮工作记忆：上一轮改过/读过/跑过什么，拼到尾部注入（同样不污染 system 前缀）。
  // 只放指针级信息，不塞文件正文；模型据此跳过重复探索，直接定点继续。
  if (convId) {
    try {
      const memSnap = stores.sessions.snapshotGet(convId)
      const memText = renderWorkMemory(memSnap?.workMemory)
      if (memText) appendToTail(messages, memText)
      // 上一轮工具轨迹（压缩）：追问「刚才改了什么/文件里那行写了啥」时不用重读/重跑；纯模型视觉闭环不带旧屏幕原点/旧分辨率轨迹防干扰
      if (!(cuRequested && isCuFreeMode())) {
        const traceText = renderTurnTrace(memSnap?.lastTurnTrace)
        if (traceText) appendToTail(messages, traceText)
      }
    } catch { /* 工作记忆读取失败不影响对话 */ }
  }
  // 回合启动/恢复时若有已结束但尚未消费的后台任务（例如用户新消息抢先到达），
  // 尾注进本轮输入，保证结果绝不丢失也不会被自动续跑重复处理。
  if (convId) {
    const finished = takeUnconsumedBtasksForConv(convId)
    if (finished.length) {
      const text = finished.map((t) =>
        `【后台任务结果】任务 ${t.id}：${t.cmd}\n退出码 ${t.exit ?? '未知'}，输出：\n${readBgTaskResult(t.id, 5000) || '（无输出）'}`,
      ).join('\n\n')
      appendToTail(messages, `${text}\n请据此继续完成未完成的工作并给出结论。`)
    }
  }

  const reqTemp = resolveTemperature(cfg, planActive || body._plan_active ? 'plan' : body.ws_id ? 'agent' : 'chat', body)
  const payload: Cfg = {
    model: modelName,
    messages,
    stream: true,
    temperature: reqTemp,
    stream_options: { include_usage: true },
  }
  if (limit > 0) {
    payload.max_tokens = limit
  } else if (wantToolsHere) {
    payload.max_tokens = 16384
  }
  // 用户思考档保持当前选定值：编码路由默认档只在局部变量上计算，绝不回写 thinkLevel 主变量；
  // 纯聊天也不再把用户选好的 high/medium 偷降为 low。
  const baseThinkLevel = (routed && thinkLevel === 'auto' && body.thinking == null) ? 'medium' : thinkLevel
  // auto 属于自动模式而非手动锁档；用户手动选定的档位（off/low/medium/high/xhigh/persistent）是整轮主基调，
  // 只在首轮与后续「感知/宏回放」轮通过 sendPayload 副本临时切档，规划/写操作轮自动回到主基调。
  const explicitThink = typeof body.thinking === 'string' && ['off', 'low', 'medium', 'high', 'xhigh', 'persistent'].includes(body.thinking)
  // CU 上下文判定：仅本轮或近期历史涉及桌面操控时为 true；普通聊天/编程会话恒为 false，不挂载任何 CU 逻辑。
  const cuHistoryActive = history.some((m: any) =>
    (m?.role === 'assistant' && Array.isArray(m?.tool_calls) && m.tool_calls.some((tc: any) => String(tc?.function?.name || '') === 'cu_desktop'))
    || (m?.role === 'tool' && /桌面 ›/.test(String(m?.content || ''))))
  const cuFirstLevel = cuRequested ? resolveCuInitialThinkLevel(lastUserText, baseThinkLevel, explicitThink, true) : null
  let currentThinkLevel = cuFirstLevel && cuFirstLevel !== baseThinkLevel ? cuFirstLevel : baseThinkLevel
  let oneShotThinkLevel: string | null = null
  let oneShotMaxTokens: number | null = null
  for (const k of THINKING_KEYS) delete payload[k]
  let lastThinkingInfo: { requested: string; applied: string; style: string; clamped: boolean; note?: string } = {
    requested: thinkLevel, applied: thinkLevel, style: 'default', clamped: false,
  }

  // 工具清单（含 MCP 扩展工具）；caps 记忆说这家不支持 tools → 本轮不带
  const spec = selectToolSpec(body)
  // Skydive 桌面操控轮直接带上 cu_desktop 完整 schema，省掉模型先 ws_tool_search 再 cu_desktop 的一整轮往返；
  // 普通对话保持精简常驻 schema（不挤掉 ws_tool_search，保证跨轮 tools 字节稳定）。
  if (wantToolsHere && cuRequested) {
    const cuSpec = fullToolSpec('cu_desktop')
    if (cuSpec) {
      const cuIdx = spec.findIndex((t) => t?.function?.name === 'cu_desktop')
      if (cuIdx >= 0) spec[cuIdx] = cuSpec
      else spec.push(cuSpec)
      const tsIdx = spec.findIndex((t) => t?.function?.name === 'ws_tool_search')
      if (tsIdx >= 0) spec.splice(tsIdx, 1)
    }
  }
  // 先判定自由模式纯 CU 工具集：这类轮次只下发 cu_desktop，绝不能在过滤前先 await getChatMcpSpecs 去冷启动 stdio MCP 进程（拉完又全丢，重启首轮实测白等 ~2s）
  const isFreeCuTurnTools = isCuFreeMode() && cuRequested
  // MCP 工具也走渐进披露：默认只下发已激活过的 MCP schema（跨回合从 snapshot 恢复），其余名字交给 ws_tool_search 检索激活
  const chatMcpSpecs: any[] = (wantToolsHere && !body._plan_active && !isFreeCuTurnTools && Array.isArray(cfg.mcp_servers) && cfg.mcp_servers.length)
    ? await getChatMcpSpecs(cfg)
    : []
  if (chatMcpSpecs.length) {
    spec.push(...chatMcpSpecs.filter((t: any) => activatedToolNames.has(String(t?.function?.name || ''))))
    if (!body._plan_active) {
      const tsIdx = spec.findIndex((t: any) => t?.function?.name === 'ws_tool_search')
      const deferredMcpNames = chatMcpSpecs
        .map((t: any) => String(t?.function?.name || ''))
        .filter((n: string) => n && !activatedToolNames.has(n))
      if (tsIdx >= 0 && deferredMcpNames.length) {
        spec[tsIdx] = {
          ...spec[tsIdx],
          function: {
            ...spec[tsIdx].function,
            description: `${spec[tsIdx].function.description} MCP 扩展工具（同样用 ws_tool_search 检索激活）：${deferredMcpNames.join(', ').slice(0, 3000)}`,
          },
        }
      }
    }
  }
  // 内置激活工具跨轮恢复（与上一轮 payload.tools 追加顺序一致，保 tools 字节稳定）：此前只恢复了 MCP 工具
  if (!body._plan_active && activatedToolNames.size) {
    const haveSpec = new Set(spec.map((t: any) => t?.function?.name))
    for (const n of activatedToolNames) {
      if (!n || haveSpec.has(n) || String(n).startsWith('mcp__')) continue
      const full = fullToolSpec(n)
      if (full) { spec.push(full); haveSpec.add(n) }
    }
  }
  const provCaps = capsOf(cfg, pid, modelName)
  // 纯模型模式（Skydive 原生自主路线）：cu_desktop 只下发通用原语动作枚举，剥离脚本模板技能（wechat_send/send_message）
  // 与固定条件状态机（until/wait_for/assert_text）；模型能看图时也不下发 tree（避免在自绘软件里反复读空壳控件树）。
  // 注意 batch 保留：batch 不是预设脚本，而是模型当场规划的一串动作交给本地连续执行。
  // 纯模型模式的桌面操控轮只下发 cu_desktop 一个工具（全量 schema）：砍掉无关工作区/扩展工具 schema 降低每轮 prefill，
  // 也避免模型在纯桌面任务里转去调 shell/文件工具绕路。非 CU 的纯模型问答仍保留常规工具列表。
  const filteredTools = isCuFreeMode() ? spec.map((t: any) => filterFreeModeCuTool(t, modelCanSee(cfg, modelName))) : spec
  const finalSpec = filterOfficeToolSpecs(isFreeCuTurnTools ? filteredTools.filter((t: any) => t?.function?.name === 'cu_desktop') : filteredTools, body)
  const agentFilteredSpec = activeAgent ? applyAgentTools(activeAgent, finalSpec) : finalSpec
  if (agentFilteredSpec.length && provCaps.tools !== false) payload.tools = agentFilteredSpec
  if (resumeState?.messages?.length) {
    payload.messages = repairDanglingToolCalls(resumeState.messages)
  }

  const runtimeNow = {
    model: modelName,
    provider: String(chatCfg.name || chatCfg.id || ''),
    reason: hasImage ? 'vision' : routed ? 'coding' : override ? 'selected' : 'default',
    requested: override || defaultModel,
    thinking: thinkLevel,
  }
  yield { runtime_model: runtimeNow }

  // —— failover 状态（一轮内有效）——
  const firstModel = modelName
  const firstProvider = String(chatCfg.name || chatCfg.id || '').trim()
  let usedModel = modelName
  let usedProvider = firstProvider
  // 真正发过的运营商才进 tried（编码路由改道时，用户原来的运营商没失败过，
  // failover 必须能带着用户选的模型回到那家）——无路由时 pid==active，行为不变
  const tried = new Set<string>([pid].filter(Boolean))
  // 降级优先回到「用户原本选的模型」（want=requested）：本轮若被编码路由/failover 改过，
  // 用户选的模型往往没毛病，与其降级到弱模型不如回到用户选的那家（main.py _fb_want 对齐）
  const fbWant = String(runtimeNow.requested || '') || modelName
  let failovers = failoverCandidates(cfg, tried)
  let failoverCount = 0
  let didFailover = false
  let rlWaited = false // 429 每轮对同一家只等重试一次
  let stallWaited = false // 流式中途卡死：同一家先重试一次，仍卡死再走备用切换
  let retries5xxThisRound = 0 // 5xx 上游节点瞬时故障：每个模型轮次独立允许 2 次退避重试（共 3 次尝试）
  let curUrl = chatCompletionsUrl(chatCfg)
  let curHeaders = llmHeaders(chatCfg, true)
  let textProtoInjected = provCaps.tools === false
  let ctxShrinks = 0
  let emptyReplyRetried = false // 高思考烧光输出额度导致空正文时，一次性关思考(off)续答兜底（DeepSeek low/medium 实测仍想上万字）
  let lastEmptyReasoningChars = 0 // 最近一次空正文轮上游实际已吐出的思考字符数（报错如实区分「想太多没写完」与「真空输出」）
  let emptyReplyBoostTried = false // high/xhigh 空正文先同档抬高 max_tokens 续答一次（像 ChatGPT 保持思考档不降级）
  // DeepSeek/Kimi 式 Preserved Thinking：本轮回传工具轮思考链，让模型接着上一轮思路改而不是失忆重想。
  // 只存在请求发送副本上，不写进 payload.messages 快照，避免撑大本地 checkpoint/DB。
  const turnAssistantReasoning = new Map<string, string>()
  let dropReasoningPassback = false
  let prevRoundCuLevel: string | null = null
  let prevRoundHadTools = false
  let cuStallNudges = 0
  let cuOutcomeGateNudges = 0
  let cuVerifiedSendSeen = false
  let lastCuTypeAt = 0 // 最近一次成功 type 的时间戳，用于识别「打字后紧跟回车」的提交动作
  let currentFirstTokenTimeoutMs = FIRST_TOKEN_TIMEOUT
  // 非 CU 流空闲默认对齐 Codex DEFAULT_STREAM_IDLE_TIMEOUT_MS=300s（允许模型深度思考 5 分钟无新 chunk 不判死连接）；CU 保持 60s 快抓卡死；显式环境变量覆盖两者
  const streamIdleMs = process.env.AIVOICE_STREAM_IDLE_MS ? STREAM_IDLE_TIMEOUT : cuRequested ? STREAM_IDLE_TIMEOUT : 300_000
  let pseudoToolRetried = false // 弱模型把 <function> 工具标记当正文输出（没真走工具通道）：纠正一次
  // 拒过缓存参数的运营商 id（同一家不再重试带参；failover 换家后允许重新带上——
  // 用户多家中转站混用时，被严格站剥参一次不该连累支持缓存的备用站）。
  // 个别严格校验的中转站不认 prompt_cache_key / cache_control，收到 400 后对该站剥离重试。
  let cacheStrippedPid = ''
  // 参数自适应学习（按 运营商|模型 键隔离，failover 换家不串）：磁盘 model_meta.param_prefs + 本轮已学运行态
  const sessionParamPrefs = new Map<string, ModelParamPrefs>()
  const sessionUnsavedPrefs = new Map<string, Partial<ModelParamPrefs>>()
  const sessionStripThink = new Set<string>()
  const prefsForModel = (pidVal: string, prov: Cfg, modelVal: string): ModelParamPrefs => ({
    ...modelParamPrefsOf(prov, modelVal),
    ...(sessionParamPrefs.get(`${pidVal}|${modelVal}`) || {}),
  })

  const usageTotal = { prompt: 0, completion: 0, cached: 0, ...(resumeState?.usageTotal || {}) }
  // 本轮闸门：默认收紧值，调用方可显式放宽（长任务 / 批处理场景）。clamp 防误传把闸彻底关掉。
  const clampInt = (v: any, def: number, lo: number, hi: number) => {
    const n = Math.trunc(Number(v))
    return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : def
  }
  // 计划模式（_plan_active）放宽步数与无进展轮数；累计输入 token 闸默认关闭（0=关），仅显式 body.token_soft/token_hard 传入时生效。
  const deepTask = body._plan_active === true
  const maxRoundsExplicit = Number(body.max_rounds) > 0
  const tokenHardExplicit = Number(body.token_hard) > 0
  const tokenSoftExplicit = Number(body.token_soft) > 0
  const defaultMaxRounds = turnPolicy.maxRoundsDefault
  const maxRounds = maxRoundsExplicit ? clampInt(body.max_rounds, defaultMaxRounds || 30, 5, persistentLongTask ? 2000 : 80) : defaultMaxRounds
  const tokenSoft = tokenSoftExplicit ? clampInt(body.token_soft, 50_000, 50_000, 50_000_000) : turnPolicy.tokenSoftDefault
  const tokenHard = tokenHardExplicit ? clampInt(body.token_hard, 100_000, 100_000, 100_000_000) : turnPolicy.tokenHardDefault
  const stallRounds = clampInt(body.stall_rounds, turnPolicy.stallRoundsDefault, 2, persistentLongTask ? 60 : 20)
  // 窗口占用看「最后一次请求」的 prompt；genMsTotal 累计每轮模型请求墙钟（含 TTFT，剔除工具执行），decodeMsTotal 累计首字后解码耗时
  const compactionPrewarmer = new AsyncCompactionPrewarmer<{ text: string; usage: { prompt: number; completion: number; cached: number } | null; quotaError?: string; attempts?: number }>()
  let contextWindowReminderSent = false
  let lastPromptTokens = 0
  let lastPromptMsgCount = 0 // 上次拿到真实 usage 时的请求消息条数：用增量估算补上之后新增工具结果，防估算偏低漏判窗口压力
  let lastCachedTokens = 0
  let genMsTotal = 0
  let decodeMsTotal = 0 // 各轮「首个输出 token → 本轮流结束」纯解码耗时合计（不含 TTFT），用于真实 tps
  let textRoundTokens = 0 // 无工具调用（最终正文回答轮）的 completion tokens
  let textDecodeMsTotal = 0 // 无工具调用（最终正文回答轮）的解码耗时
  let llmFirstTokenNotified = false
  let usageLogged = false
  let usageRounds = 0
  // —— 耗时/稳定性埋点（落 usage_log，事后可查「哪家/哪个模型/哪一轮慢」）——
  let ttftFirstMs = 0 // 首轮首字延迟（用户体感最直接的那一下）
  let ttftSumMs = 0 // 各轮首字延迟累计（含工具轮）
  let ttftCount = 0
  let turnStatus = 'ok' // ok / error / stopped / limit
  const retryReasons: Record<string, number> = {}
  const noteRetry = (reason: string) => {
    retryReasons[reason] = (retryReasons[reason] || 0) + 1
  }
  const usageBuckets = new Map<string, {
    provider: string; model: string; prompt: number; completion: number; cached: number;
    cost: number; unpriced: boolean; rounds: number; reasoning: number;
  }>()
  let usageCostSum = 0
  let usageCostUnpriced = false
  let usageReasoningTotal = 0
  let usageEstimated = false
  const budgetTokensNow = () => {
    const rawW = body.token_budget_cached_weight ?? cfg.token_budget_cached_weight
    const w = Number.isFinite(Number(rawW)) ? Math.max(0, Math.min(1, Number(rawW))) : 0.1
    // 预算按真实成本权重计：未缓存全计 + 缓存命中按权重（默认 0.1 折算）+ 输出；不再把 90% 缓存命中当成全价新输入掐停正常任务
    return (usageTotal.prompt - usageTotal.cached) + Math.round(usageTotal.cached * w) + usageTotal.completion
  }
  const addUsageRecord = (
    u: { prompt: number; completion: number; cached: number; reasoning?: number; cacheCreate?: number } | null,
    model: string,
    prov: Cfg,
    estimated = false,
    promptEst = 0,
    completionEst = 0,
  ): boolean => {
    const prompt = Math.max(0, Math.trunc(Number(u?.prompt ?? 0) || promptEst || 0))
    const completion = Math.max(0, Math.trunc(Number(u?.completion ?? 0) || completionEst || 0))
    const cached = Math.min(prompt, Math.max(0, Math.trunc(Number(u?.cached ?? 0) || 0)))
    if (!prompt && !completion) return false
    const provPriceKey = String(prov?.id || prov?.name || '')
    const [cost] = estimateCost(cfg, model, prompt, completion, cached, provPriceKey, Number(u?.cacheCreate || 0))
    usageTotal.prompt += prompt
    usageTotal.completion += completion
    usageTotal.cached += cached
    usageRounds += 1
    usageReasoningTotal += Math.max(0, Number(u?.reasoning || 0) || 0)
    usageCostSum += cost || 0
    if (cost == null) usageCostUnpriced = true
    if (estimated) usageEstimated = true
    const provId = String(prov?.id || prov?.name || '')
    const key = `${provId}|${model}`
    const b = usageBuckets.get(key) || { provider: String(prov?.name || prov?.id || ''), model, prompt: 0, completion: 0, cached: 0, cost: 0, unpriced: false, rounds: 0, reasoning: 0 }
    b.prompt += prompt
    b.completion += completion
    b.cached += cached
    b.rounds += 1
    b.reasoning += Math.max(0, Number(u?.reasoning || 0) || 0)
    b.cost += cost || 0
    if (cost == null) b.unpriced = true
    usageBuckets.set(key, b)
    return true
  }

  const logUsageNow = () => {
    if (usageLogged) return
    if (!usageTotal.prompt && !usageTotal.completion) return
    usageLogged = true
    const retries = Object.values(retryReasons).reduce((a, b) => a + b, 0)
    const reasonStr = Object.entries(retryReasons).map(([k, v]) => (v > 1 ? `${k}×${v}` : k)).join(',')
    if (usageBuckets.size) {
      const rows = [...usageBuckets.values()]
      rows.forEach((b, idx) => {
        const firstRow = idx === 0
        stores.sessions.logUsage({
          ts: Date.now() / 1000,
          provider: b.provider,
          model: b.model,
          prompt: b.prompt,
          completion: b.completion,
          cached: b.cached,
          cost: b.unpriced ? null : Number(b.cost.toFixed(8)),
          rounds: b.rounds,
          conv_id: convId,
          kind: 'chat',
          ttft_ms: firstRow ? Math.round(ttftFirstMs) : 0,
          ttft_avg_ms: firstRow && ttftCount ? Math.round(ttftSumMs / ttftCount) : 0,
          gen_ms: firstRow ? Math.round(genMsTotal) : 0,
          tps: firstRow ? computeReportedTps({ textTokens: textRoundTokens, textDecodeMs: textDecodeMsTotal, totalTokens: usageTotal.completion, totalGenMs: genMsTotal }) : 0,
          retries: firstRow ? retries : 0,
          retry_reasons: firstRow ? reasonStr : '',
          failovers: firstRow ? failoverCount : 0,
          status: task.cancelled ? 'stopped' : turnStatus,
          reasoning_tokens: b.reasoning,
        })
      })
      return
    }
    const [cost] = estimateCost(cfg, firstModel, usageTotal.prompt, usageTotal.completion, usageTotal.cached)
    stores.sessions.logUsage({
      ts: Date.now() / 1000,
      provider: firstProvider,
      model: firstModel,
      prompt: usageTotal.prompt,
      completion: usageTotal.completion,
      cached: usageTotal.cached,
      cost,
      rounds: usageRounds,
      conv_id: convId,
      kind: 'chat',
      ttft_ms: Math.round(ttftFirstMs),
      ttft_avg_ms: ttftCount ? Math.round(ttftSumMs / ttftCount) : 0,
      gen_ms: Math.round(genMsTotal),
      tps: computeReportedTps({ textTokens: textRoundTokens, textDecodeMs: textDecodeMsTotal, totalTokens: usageTotal.completion, totalGenMs: genMsTotal }),
      retries,
      retry_reasons: reasonStr,
      failovers: failoverCount,
      status: task.cancelled ? 'stopped' : turnStatus,
      reasoning_tokens: usageReasoningTotal,
    })
  }

  const readState: Record<string, number> = {}
  const toolCtx = { store: stores.sessions, cfgStore: stores.cfg, body, readState, ruleScope: String(convId || ''), mcpSpecs: chatMcpSpecs, currentModel: usedModel, currentProviderId: String(chatCfg.id || pid || ''), isCancelled: () => task.cancelled }
  let toolRounds = Number(resumeState?.toolRounds) || 0
  // —— Kimi Code 式事件溯源日志（wire.jsonl）+ 显式 Turn 相位状态机 + kimi-guard 通用循环守卫 ——
  const wireDataDir = String(stores.sessions.getDataDir() || '')
  const wireConvId = String(convId || task.id || '')
  const wireTurnId = String(task.id || '')
  const turnMachine = new TurnPhaseMachine('init', (_from, _to, reason) => {
    if (wireDataDir && wireConvId) appendWire(wireDataDir, wireConvId, 'phase', { turn: wireTurnId, to: _to, reason })
  })
  turnMachine.transition('context', 'turn_init')
  emitHookAsync(cfg, 'turn_started', 'chat', { text: String(lastUserText || '').slice(0, 2000), conv_id: convId, model: modelName })
  if (!history.some((h: any) => h?.role === 'assistant')) emitHookAsync(cfg, 'session_start', 'chat', { conv_id: convId, model: modelName })
  if (wireDataDir && wireConvId) {
    appendWire(wireDataDir, wireConvId, 'turn_start', {
      turn: wireTurnId, model: modelName, provider: String(chatCfg?.id || pid || ''),
      thinking: thinkLevel, resumed: !!resumeState, toolRounds, policy: turnPolicy.kind,
      userText: String(lastUserText || '').slice(0, 1200),
    })
  }
  const toolLoopGuard = new ToolLoopGuard(4, 12)
  // 大文件整文件重写保护账本（本轮内按规范化相对路径记账）
  const fullWritePaths = new Set<string>()
  const rewriteNudgedPaths = new Set<string>()
  const preWriteChars = new Map<string, number>()
  let turnWorldGen = 0 // 环境代际：文件写入成功后递增，改完代码再跑同一命令/读同一文件不算“无变化重复”
  const lastToolImgSig = new Map<string, string>() // 各工具上一次返回的图像指纹：画面变了就不是重复截图
  const noGainGuards = new Map<string, NoGainGuard>()
  let toolLoopStrikes = 0
  let roundNoGainHits = 0
  let inTurnCompactCount = Number(resumeState?.inTurnCompactCount) || 0
  let lastCompactToolRound = Number(resumeState?.lastCompactToolRound ?? -9999)
  let nextCheckpointRound = (Math.floor(toolRounds / (persistentPolicy.checkpointRounds || 100)) + 1) * (persistentPolicy.checkpointRounds || 100)
  let nextCheckpointPrompt = (Math.floor(usageTotal.prompt / (persistentPolicy.checkpointTokenStep || 3_000_000)) + 1) * (persistentPolicy.checkpointTokenStep || 3_000_000)
  let persistStallRetries = 0
  const initialLiveTodo: string[] = (() => {
    for (let i = history.length - 1; i >= 0; i--) {
      if (Array.isArray(history[i]?.todo)) {
        return history[i].todo.filter((t: any) => t && !t.done).map((t: any) => String(t.text || '')).filter(Boolean).slice(0, 8)
      }
    }
    return Array.isArray(resumeState?.persistentTodo) ? resumeState.persistentTodo.slice(0, 8).map(String) : []
  })()
  let liveTodoItems: string[] = initialLiveTodo
  const COMPACT_IN_TURN_ENABLED = cfg.compact_in_turn !== false && body.compact_in_turn !== false
  const modifiedSet = new Set<string>()
  let modifiedFiles: string[] = Array.isArray(resumeState?.modifiedFiles) ? [...resumeState.modifiedFiles] : []
  for (const f of modifiedFiles) modifiedSet.add(f)
  let lastWriteRound = Number(resumeState?.lastWriteRound ?? -1)
  let lastVerifyRound = Number(resumeState?.lastVerifyRound ?? -1)
  const visualRhythmKind: TaskRhythmKind | null = resolvedRhythmKind
  let lastWriteTs = Number(resumeState?.lastWriteTs || 0)
  let lastVisualVerifyTs = 0
  let visualPreviewUsed = false
  let visualScreenshotCount = 0
  let lastVisualPageErrors: string[] = []
  let lastVisualErrorTs = 0
  let visualGateNudges = 0
  let persistentStopNudges = 0
  let visualBudgetWarned = false
  let visualCapGraceGranted = false
  let lastVisualBrowserRound = -1
  let lastVerifyOk: boolean | null = resumeState?.lastVerifyOk ?? null
  // Completion gate 状态：改动后跑过的验证类别（写盘后清空重计）+ 已拦截次数（防死循环）
  let verifyKinds: Set<string> = new Set(Array.isArray(resumeState?.verifyKinds) ? resumeState.verifyKinds : [])
  let gateNudges = Number(resumeState?.gateNudges ?? 0)
  let ffGateNudges = 0 // forcedFinal 收尾虚报独立计数：不被前面的普通轮 gateNudges 耗尽
  let verifyNudged = !!resumeState?.verifyNudged
  let forcedFinal = !!resumeState?.forcedFinal // 已进入收尾轮（禁执行工具，优先 tool_choice:'none' 保前缀缓存）
  let forcedFinalTextRetries = 0
  let forcedFinalDropTools = false
  let noProgressRounds = Number(resumeState?.noProgressRounds) || 0
  let lastCmdOutput = '' // 上一次命令输出，用来判断这条命令有没有带来新信息
  let lastProgressImgSig = '' // 上一次带来进展的画面指纹：新帧截图算真实推进，同一画面空转不算
  let lastFoldToolRound = Number(resumeState?.lastFoldToolRound ?? -100)
  let lastCompactFallbackRound = -9999 // 硬收缩兜底单独计时：绝不刷新 lastCompactToolRound 饿死 LLM 压缩
  const turnSeenLineHashes = new Set<string>() // 本轮已提供给模型的代码行哈希（判内容新颖度，防换名切片假探索）
  const turnSeenOutcomeHashes = new Set<string>() // 搜索/目录等结果文本哈希
  const turnFileWriteHashes = new Map<string, Set<string>>() // 每路径已写内容哈希（检测 A→B→A 写回旧版本震荡）
  let searchCallsThisTurn = 0 // 本轮联网检索调用计数（SEARCH_CALLS_PER_TURN 硬上限）
  let finalAnswerText = '' // 终轮正文（回合末压缩要用：body.messages 里没有本轮回复）
  let reasoningBuf = '' // 本轮思考正文累积：persistent 档跨轮续接用（超 4000 字符截尾）
  // 跨轮工作记忆：本轮工具轨迹顺手记下来，回合结束合并进 snapshot（见 workMemory.ts 头注释）
  const curWorkMem = emptyWorkMemory()
  const buildForcedFinalFallback = () => {
    const files = modifiedFiles.length ? `已改动文件：${modifiedFiles.slice(-5).join('、')}。` : ''
    const verify = lastVerifyRound >= 0
      ? (lastVerifyOk === false ? '最近一次验证未通过。' : '最近一次验证已通过。')
      : '尚未运行验证命令。'
    return `\n\n[系统] 已到达长任务上限或安全保险丝，模型仍尝试调用工具，已停止执行。已执行 ${toolRounds} 个工具轮。${files}${verify}请回复「继续」接着处理剩余部分。`
  }
  const buildLiveTaskBoard = (compactCountOverride?: number) => buildPersistentTaskBoard({
    goal: String(lastUserText || ''),
    toolRounds,
    modifiedFiles,
    lastWriteRound,
    lastVerifyRound,
    lastVerifyOk,
    verifyKinds: [...verifyKinds],
    pendingTodo: liveTodoItems.length ? liveTodoItems : curWorkMem.pendingTodo,
    compactCount: compactCountOverride ?? inTurnCompactCount,
    recentFailures: curWorkMem.failures.map((f) => `${f.tool}：${f.summary}`),
  })
  const traceEntries: { name: string; args: any; result: string }[] = []

  const pushEvent = (ev: any) => publish(task, ev)

  // 后台命令非阻塞交付：超过前台等待时间的进程转后台独立运行，当前回合不原地卡等（旧版阻塞回收最长 600s 且重发同 id tool 事件）。
  // 回合结束后由 wireBtaskAutoContinuation 在会话空闲时自动起续跑轮把结果喂回模型；用户点停止则 consumeBtasksForConv 禁止续跑。
  const bgAsyncIds: string[] = []
  let bgAsyncNotified = false
  const notifyBgAsyncOnce = () => {
    if (bgAsyncNotified || !bgAsyncIds.length) return
    bgAsyncNotified = true
    pushEvent({ status: 'bg_waiting', count: bgAsyncIds.length, ids: bgAsyncIds.slice(), async: true })
  }
  let pendingCommentary = ''
  const flushCommentary = () => {
    if (!pendingCommentary) return
    pushEvent({ status: 'commentary', text: pendingCommentary })
    pendingCommentary = ''
  }
  // 上下文窗口实时用量：请求发出前按完整请求体（系统+工具 schema+工具结果/参数）估算推送，
  // 上游返回真实 prompt_tokens 后再用精确值校准——前端不再拿只含对话正文的本地估算（几十 token）冒充窗口占用。
  const pushContextUsage = (promptVal: number, exact: boolean, msgs: any[], tools?: any) => {
    if (!promptVal || promptVal <= 0) return
    const list = Array.isArray(msgs) ? msgs : []
    let sysCount = 0
    let sysTok = 0
    for (const m of list) {
      if (m?.role === 'system') { sysCount++; sysTok += estTokens(m.content) } else break
    }
    const toolDefTok = Array.isArray(tools) && tools.length ? estTokens(JSON.stringify(tools)) : 0
    const histTok = list.slice(sysCount).reduce((n: number, m: any) => n + messageTokens(m), 0)
    pushEvent({
      status: 'context_usage',
      prompt: promptVal,
      exact,
      breakdown: { system: sysTok, history: histTok, tools: toolDefTok, cached: lastCachedTokens, other: Math.max(0, promptVal - sysTok - toolDefTok - histTok) },
    })
  }

  /** 失败原因的人话描述（错误链还原用）：把 HTTP 状态/特征翻译成用户能行动的话 */
  const describeFailure = (status: number, detail: string): string => {
    if (isQuotaExhausted(status, detail) || status === 402) return '余额不足 / 额度耗尽'
    if (status === 429) return '被限流（429，免费/试用档最常见，等几十秒通常恢复）'
    if (status === 401 || status === 403) return '鉴权失败（Key 无效或没有该模型权限）'
    if (status === 404) return '模型不存在（可能已下架）'
    if (status >= 500) return `上游服务器故障（${status}）`
    if (status === 0 && detail === 'reasoning_cap') {
      return `推理触发了本地思考长度保护（累计已思考约 ${lastEmptyReasoningChars || 12000} 字）仍未写出正文`
    }
    if (status === 0 && detail === 'empty_body') {
      return lastEmptyReasoningChars > 0
        ? `模型连续只思考未写出正文（累计已思考约 ${lastEmptyReasoningChars} 字，输出额度被推理耗尽或上游未给正文）`
        : '模型连续返回空输出'
    }
    if (status === 0 && detail === 'stream_eof_no_finish') return '上游流提前中断（未发结束标记就断开）'
    if (status === 0 && detail === 'upstream_total_timeout') return '上游响应总超时'
    if (status === 0) return `网络错误（${(detail || '').split(':')[0] || '连不上'}）`
    return `上游返回 ${status}`
  }
  // 整条失败链：首发失败 + 每次 failover 的失败。只报最后一家会误导——
  // 首发 429（免费限流，等几十秒能好）+ 备用没余额时，旧文案说「都额度不足」，
  // 用户真以为主账户没钱，错过了「等一下重试」这个正确动作。
  const failChain: string[] = []

  const sleepInterruptible = async (ms: number): Promise<boolean> => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (task.cancelled) return false
      await new Promise((r) => setTimeout(r, Math.min(150, Math.max(10, end - Date.now()))))
    }
    return !task.cancelled
  }

  // 统一失败处理：429 等待重试 / 400 变体重试 / failover 切换 / 最终报错。
  // 返回 'retry' = 换种方式重发，'abort' = 已发终态事件，调用方 return。
  const handleFailure = async (
    status: number,
    detail: string,
    retryAfterHeader?: string | null,
    adapt?: {
      thinking?: () => boolean
      maxTokens?: () => boolean
      streamOptions?: () => boolean
      toolChoice?: () => boolean
      temperature?: () => boolean
      generic400?: () => boolean
    },
  ): Promise<'retry' | 'abort'> => {
    const emitLocal = (ev: any) => publish(task, ev)
    const pidNow = String(chatCfg.id || pid || '')
    {
      const d = describeFailure(status, detail)
      if (failChain[failChain.length - 1] !== d) failChain.push(d)
    }
    // 用户拍板铁律：没额度就停止——余额不足/额度耗尽（含部分网关 200/400/429 塞额度错误）立即终止，
    // 绝不重试、绝不 failover 到其它运营商或模型去烧另一把 Key 的钱。
    if (status === 402 || isQuotaExhausted(status, detail)) {
      turnStatus = 'error'
      noteRetry('quota_stop')
      const who = `${usedProvider || '未知运营商'} / ${usedModel}`
      emitLocal({
        error: `账户余额 / 额度不足：失败的是 ${who}。已按「没额度就停止」策略终止本轮，未自动切换其它模型或别家 Key 继续扣费。请给该运营商充值，或手动更换模型后再试。`,
        detail,
      })
      return 'abort'
    }
    // 400/422 思考参数自学习、max_tokens 兼容与 stream_options 剥离优先于一切删工具/剥缓存分支
    if ((status === 400 || status === 422) && !dropReasoningPassback && turnAssistantReasoning.size > 0
      && /(?:reasoning_content.*(?:unknown|unsupported|not support|unexpected|extra field|invalid)|(?:unknown|unexpected|extra field)[^\n]{0,40}reasoning_content)/i.test(detail || '')) {
      dropReasoningPassback = true
      noteRetry('reasoning_passback')
      return 'retry'
    }
    if (adapt?.thinking && adapt.thinking()) return 'retry'
    if (adapt?.maxTokens && adapt.maxTokens()) return 'retry'
    if (adapt?.streamOptions && adapt.streamOptions()) return 'retry'
    if (adapt?.toolChoice && adapt.toolChoice()) return 'retry'
    // 429 且非额度问题：按 Retry-After 等一次重试同一家（上限 60s，尊重上游真实冷却时间）
    if (status === 429 && !rlWaited && !isQuotaExhausted(status, detail)) {
      rlWaited = true
      noteRetry('429')
      let waitS = 3.0
      const ra = Number(retryAfterHeader)
      if (Number.isFinite(ra)) waitS = Math.min(Math.max(ra, 1.0), 60.0)
      emitLocal({ status: 'rate_limited', wait: waitS })
      await sleepInterruptible(waitS * 1000)
      return 'retry'
    }
    // 400 工具能力本身被拒（严格匹配，不含裸 invalid_request / unsupported）
    if (
      isToolsUnsupportedError(status, detail) &&
      'tools' in payload &&
      !textProtoInjected
    ) {
      textProtoInjected = true
      noteRetry('tools')
      capsSave(stores.cfg, cfg, pidNow, usedModel, { tools: false })
      delete payload.tools
      emitLocal({ status: 'tools_unsupported', model: usedModel })
      return 'retry'
    }
    // 400 温度被拒：去掉 temperature 重试并记住该模型以后不带 temperature（写 param_prefs，不碰用户温度配置）
    if ((status === 400 || status === 422) && /temperature/i.test(detail || '') && (adapt?.temperature ? true : 'temperature' in payload)) {
      if (adapt?.temperature) adapt.temperature()
      else delete payload.temperature
      const tpKey = `${pidNow}|${usedModel}`
      sessionParamPrefs.set(tpKey, { ...(sessionParamPrefs.get(tpKey) || {}), omitTemperature: true })
      saveModelParamPrefs(stores.cfg, pidNow, usedModel, { omitTemperature: true })
      noteRetry('temp')
      emitLocal({ status: 'retry_temp' })
      return 'retry'
    }
    // 400 缓存参数被拒：严格校验的中转站不认 prompt_cache_key / cache_control 时剥离重试（按运营商记账）
    if (status === 400 && /prompt_cache_key|cache_control/i.test(detail || '') && cacheStrippedPid !== pidNow) {
      cacheStrippedPid = pidNow
      if (cacheStrippedPid === pidNow && /prompt_cache_key/i.test(detail)) {
        const kpKey = `${pidNow}|${usedModel}`
        sessionParamPrefs.set(kpKey, { ...(sessionParamPrefs.get(kpKey) || {}), omitPromptCacheKey: true })
        saveModelParamPrefs(stores.cfg, pidNow, usedModel, { omitPromptCacheKey: true })
      }
      noteRetry('cache_param')
      emitLocal({ status: 'cache_param_stripped' })
      return 'retry'
    }
    // 400/413 上下文窗口超长（不与 max_tokens 输出长度超限混淆）
    if (isContextWindowError(status, detail) && ctxShrinks < 2) {
      ctxShrinks += 1
      noteRetry('ctx')
      // 学习更保守的真实可用窗口（尊重 manual 手填窗口不覆盖），后续折叠阈值同步按新窗口算
      const learnedCtx = Math.max(8000, Math.min(ctxTokens - 2048, lastPromptTokens ? Math.floor((lastPromptTokens + outReserve) * 0.85) : Math.floor(ctxTokens * 0.7)))
      if (learnedCtx < ctxTokens) {
        ctxTokens = learnedCtx
        usable = Math.max(6000, ctxTokens - outReserve - sysOverhead)
        learnContextWindowSave(stores.cfg, pidNow, usedModel, learnedCtx)
      }
      const msgs = payload.messages as any[]
      let sysN = 0
      while (sysN < msgs.length && msgs[sysN]?.role === 'system') sysN++
      const sysPart = msgs.slice(0, sysN)
      const tail = msgs.slice(sysN)
      if (ctxShrinks === 1) {
        foldStaleToolOutputs(tail, 1, 600)
        foldStaleToolCallArgs(tail, 1, 1000)
        const uidx = tail.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0)
        const cut = uidx.length >= 2 ? uidx[uidx.length - 2]! : 0
        if (cut > 0) {
          const lite = digestLite(tail.slice(0, cut))
          payload.messages = [
            ...sysPart,
            { role: 'system', content: `【上下文超限自动压缩】较早的 ${cut} 条历史因超出模型窗口已移出，要点如下：\n${lite}` },
            ...tail.slice(cut),
          ]
          emitLocal({ status: 'retry_ctx', stage: 1, dropped: cut })
          return 'retry'
        }
      }
      payload.messages = emergencyShrinkMessages(msgs)
      emitLocal({ status: 'retry_ctx', stage: 2 })
      return 'retry'
    }
    // 通用 400/422 invalid_params（报错不提参数名，如 Sophnet param:null）有序盲降级：剥温度→去思考编码→换 max_completion_tokens→剥 stream_options→剥缓存键
    if (adapt?.generic400 && adapt.generic400()) return 'retry'
    const stallRetryable = detail === 'stream_idle_timeout' || detail === 'terminated' || detail === 'first_token_timeout' || detail === 'stream_eof_no_finish' || (persistentLongTask && detail === 'upstream_total_timeout')
    // 流式中途卡死或首字超时：非 CU 默认对齐 Codex DEFAULT_STREAM_MAX_RETRIES=5（每段连续故障最多原地退避重试 5 次，工具轮成功后清零；402/额度错不走此分支）；CU 保持原 1 次快速兜底
    const stallRetryLimit = persistentLongTask ? persistentPolicy.stallRetryMax : 5
    if (status === 0 && stallRetryable && (persistentLongTask || !cuTurnActive ? persistStallRetries < stallRetryLimit : !stallWaited)) {
      persistStallRetries += 1
      stallWaited = true
      noteRetry('stall')
      emitLocal({ status: 'stream_stalled', model: usedModel, provider: usedProvider, idle_sec: detail === 'stream_eof_no_finish' ? 0 : Math.round(streamIdleMs / 1000), reason: detail, retrying: true })
      await sleepInterruptible(Math.min(15_000, 1000 * 2 ** (persistStallRetries - 1)))
      return 'retry'
    }
    // 5xx 上游节点瞬时故障：非 CU 对齐 Codex request_max_retries=4（每轮最多退避重试 4 次），CU 保持 2 次，仍失败再冷却/降级
    if (status >= 500 && status !== 501 && status !== 505 && retries5xxThisRound < (cuTurnActive ? 2 : 4)) {
      retries5xxThisRound += 1
      noteRetry('5xx')
      emitLocal({ status: 'retry_5xx', http_status: status, model: usedModel, provider: usedProvider, attempt: retries5xxThisRound })
      await sleepInterruptible(Math.min(15_000, 1500 * retries5xxThisRound))
      return 'retry'
    }
    // failover 决策（main.py:9108-9176）
    const quotaHit = isQuotaExhausted(status, detail)
    // 400「产品未开通/未激活」是账户级永久错误：等多久都不会恢复，坏的是这个模型在该运营商的授权。
    // 旧逻辑 400 不在 failover 名单 → 直接把原始 JSON 甩给用户收场；现在标记坏模型并允许跳下一家。
    const notActivated = status === 400 && /not activated|未开通|未激活|product/i.test(detail || '')
    const canFailover = !hasImage && (status === 0 || [401, 402, 403, 404, 429].includes(status) || status >= 500 || notActivated)
    if (canFailover) {
      if (pidNow) {
        const cd = quotaHit ? QUOTA_COOLDOWN_S : status === 429 ? RATE_LIMIT_COOLDOWN_S : FAILOVER_COOLDOWN_S
        failoverMark(pidNow, cd)
      }
      if ((status === 404 || notActivated) && pidNow) markModelBroken(pidNow, usedModel)
      // 可选：锁模型名但允许同模型换健康运营商渠道（same_model_failover=true 开启；默认 false 保持严格锁模型契约）
      const allowSameModelChannelFailover = body.same_model_failover === true || cfg.same_model_failover === true || (cfg.routing || {}).same_model_failover === true
      if (allowSameModelChannelFailover && !!((cfg.routing || {}).model_locked || cfg.model_locked || body.model_locked)) {
        // 只匹配其它运营商上同名（大小写归一后一致）的模型，绝不降级到不同模型名
        while (failovers.length && failoverCount < FAILOVER_MAX_PER_TURN) {
          const c = failovers.shift()!
          const cpId = String(c.id || '')
          if (failoverBanned(cpId) || cpId === pidNow || tried.has(cpId)) continue
          const sameList = (c.models || []).map(String).filter((m: string) => m.toLowerCase() === String(usedModel).toLowerCase())
          const targetM = sameList[0] || ''
          if (!targetM) continue
          failoverCount += 1
          didFailover = true
          const fromProvider = usedProvider
          curUrl = chatCompletionsUrl(c)
          curHeaders = llmHeaders(c, true)
          usedModel = targetM
          usedProvider = String(c.name || c.id || '').trim()
          chatCfg = c
          pid = cpId
          tried.add(cpId)
          retries5xxThisRound = 0
          stallWaited = false
          rlWaited = false
          emitLocal({ status: 'failover', from_model: modelName, from_provider: fromProvider, model: targetM, provider: usedProvider, requested: runtimeNow.requested, reason: 'same_model_channel' })
          emitLocal({ runtime_model: { model: targetM, provider: usedProvider, reason: 'failover', requested: runtimeNow.requested, thinking: thinkLevel } })
          return 'retry'
        }
        turnStatus = 'error'
        emitLocal({ error: `模型「${usedModel}」在当前运营商调用失败（${failChain.join(' → ')}），其它运营商无同名可用模型可容错切换（已开启仅锁模型名模式，未换其它模型）。`, detail })
        return 'abort'
      }
      // 锁模型（model_locked）不再自动切到其它模型/别家 Key：原地把允许的 429/5xx/断流重试耗尽后如实停下
      if (!!((cfg.routing || {}).model_locked || cfg.model_locked || body.model_locked)) {
        turnStatus = 'error'
        emitLocal({
          error: `你锁定的模型「${firstModel}」调用失败（${failChain.join(' → ')}）。因已锁定模型，未自动切换到其它模型或别家 Key；请稍候重试，或在模型列表手动切换。`,
          detail,
        })
        return 'abort'
      }
      if (failoverCount >= FAILOVER_MAX_PER_TURN) {
        // 额度不足是持续性错误：等再久也不会恢复，必须充值或换模型。
        // 别再说「等 1-2 分钟重试」，会误导用户以为是可自愈的上游抖动。
        // 但要把整条链讲清楚：首发限流 + 备用没余额时，正确动作是「等几十秒重试」而非「去充值」。
        const chainTxt = failChain.join(' → ')
        const sawRateLimit = failChain.some((s) => s.includes('429'))
        emitLocal({
          error:
            `「${firstModel}」${chainTxt}（已自动切换 ${failoverCount} 次）。` +
            (quotaHit
              ? ' 最后一跳是账户余额问题，等/重试都不会恢复：请给那家运营商充值，或在「设置 → 模型」换一家有额度的模型。'
              : ' 上游故障通常是持续性的，请稍等 1-2 分钟重试，或在「设置 → 模型」手动换一个模型。') +
            (sawRateLimit ? ' 首发是限流的话，等几十秒点「重试」通常能恢复。' : ''),
          detail,
        })
        return 'abort'
      }
      let cand: Cfg | null = null
      let fbModel = ''
      while (failovers.length) {
        const c = failovers.shift()!
        if (failoverBanned(String(c.id || ''))) continue
        const m = pickFailoverModel(c, fbWant, cfg)
        if (m) {
          cand = c
          fbModel = m
          break
        }
      }
      if (cand && fbModel) {
        const fromModel = usedModel
        const fromProvider = usedProvider
        failoverCount += 1
        didFailover = true
        curUrl = chatCompletionsUrl(cand)
        curHeaders = llmHeaders(cand, true)
        usedModel = fbModel
        usedProvider = String(cand.name || cand.id || '').trim()
        chatCfg = cand
        pid = String(cand.id || '')
        tried.add(pid)
        // 备用运营商有独立的健康状态，重置瞬时故障重试配额
        retries5xxThisRound = 0
        stallWaited = false
        persistStallRetries = 0
        rlWaited = false
        // 换模型的思考参数：用户显式选了档就沿用（含 xhigh/persistent/off），仅 auto 时降 low 兜底
        const fbThink = explicitThink ? (body.thinking as string) : (thinkLevel !== 'auto' ? thinkLevel : 'low')
        for (const k of THINKING_KEYS) delete payload[k]
        currentThinkLevel = fbThink
        payload.model = fbModel
        // failover 换模型后同步重算目标模型的窗口预算；若当前请求已超目标模型预算，先按完整工具组收缩再重发
        ctxTokens = (providerModelMeta(chatCfg)[usedModel] || {}).ctx || inferCtx(usedModel) || DEFAULT_CTX
        usable = Math.max(8000, ctxTokens - outReserve - sysOverhead)
        const fbBudget = Math.max(6000, Math.floor((ctxTokens - outReserve - 2000) * 0.85))
        if (estimateOpenAiRequestTokens(payload.messages, payload.tools) > fbBudget) {
          const shrunk = shrinkMessagesToTokenBudget(payload.messages, Math.floor(fbBudget * 0.85), messageTokens)
          payload.messages = repairDanglingToolCalls(shrunk.messages)
        }
        emitLocal({
          status: 'failover',
          from_model: fromModel,
          from_provider: fromProvider,
          model: fbModel,
          provider: usedProvider,
          requested: runtimeNow.requested,
          reason: quotaHit ? 'quota' : 'error',
        })
        emitLocal({
          runtime_model: {
            model: fbModel,
            provider: usedProvider,
            reason: 'failover',
            requested: runtimeNow.requested,
            thinking: fbThink,
          },
        })
        return 'retry'
      }
    }
    // 没有可用备用 / 带图不降级：终态报错（点名实际失败的是哪家哪个模型，main.py:9146-9175）
    const who = `${usedProvider || '未知运营商'} / ${usedModel}`
    const fbNote = didFailover
      ? `注意：你选的是「${runtimeNow.requested}」；这个模型不可用，已降级到「${who}」。报错来自降级后的这家，不是你选的那个模型。`
      : ''
    let err: string
    if (quotaHit) {
      // 余额不足是持续性错误：等/重试都不会恢复。点名具体失败方，别再建议「重试一次」。
      err = `账户余额 / 额度不足：失败的是 ${who}。${fbNote}这是运营商账户余额问题，等待和重试都不会恢复——请给这家运营商充值，或到「设置 → 模型」换一家有额度的模型。`
    } else if (status === 402) {
      err = `模型额度不足（402 quota_exceeded）：失败的是 ${who}。${fbNote}这个 Key 所属账户/套餐的额度或权限不够。`
    } else if (notActivated) {
      // 账户级「产品未开通」：等/重试都不会恢复，坏的是该模型在此运营商的授权。
      err = `模型「${usedModel}」在 ${who} 未开通/未激活（账户级错误，重试不会恢复）。${fbNote}已自动标记该模型不可用；若所有备用都不可用，请到「设置 → 模型」换一家或换个模型。`
    } else {
      err = status === 0 ? `网络错误：${(detail || '').split(':')[0]}` : `上游返回 ${status}`
      if (detail === 'stream_idle_timeout') {
        err = `上游响应中断（${Math.round(streamIdleMs / 1000)} 秒无新数据）（${who}）`
      } else if (detail === 'first_token_timeout') {
        err = `上游首字超时（${Math.round(currentFirstTokenTimeoutMs / 1000)} 秒未响应）（${who}）`
      } else if (detail === 'stream_eof_no_finish') {
        err = `上游流提前中断：未返回结束标记 finish_reason（正文或思考未完成即断开，${who}）。请重试，或把思考档调低/切到关闭思考（off）。`
      } else if (detail === 'empty_body' || detail === 'reasoning_cap') {
        err = lastEmptyReasoningChars > 0
          ? `模型「${usedModel}」连续两轮只思考未写出正文（${usedProvider || '未知运营商'}，累计思考约 ${lastEmptyReasoningChars} 字）：该模型思考消耗极大（部分模型 low/medium 档也会思考上万字），建议把思考档切到「关闭思考 / off」直接生成，或更换模型。`
          : `模型「${usedModel}」连续两轮没有任何输出（${usedProvider || '未知运营商'}）：可能是模型端点只回空壳（如误选 realtime 专用模型），请换普通文本模型或切换思考档后重试。`
      } else {
        err = `${err}（${who}）`
      }
      err = `${err}${fbNote ? ' ' + fbNote : ''}`
    }
    turnStatus = 'error'
    emitLocal({ error: err, detail })
    return 'abort'
  }

  const cuTurnActive = cuRequested && !resumeState?.messages?.length
  const newSendRem = cuTurnActive ? explicitSendReminder(lastUserTextForCu) : ''
  if (newSendRem) appendToTail(payload.messages, newSendRem)

  if (cuTurnActive) {
    initCuLedgerForTurn(String(convId || ''), String(lastUserTextForCu || lastUserText || ''))
    // 手动长期规则（对齐 Skydive Custom instructions）：仅注入用户在设置里亲手写的规则，不做后台自动经验卡蒸馏/检索
    const customInst = String(cfg.cu_custom_instructions || '').trim().slice(0, 4000)
    if (customInst) appendToTail(payload.messages, formatCuCustomInstructionsBlock(customInst))
  }

  // 标准工具循环也在新用户指令开始时统一复位一次接管残留（清掉用户在 Skydive/主窗口点发送留下的钩子标志、冷却与面板横幅）；
  // 每轮用户指令只调这一次，同轮内部连续工具步骤绝不调用，执行途中的真实人工接管不会被抹掉。
  if (cuTurnActive && process.platform === 'win32') {
    try { await beginComputerUseTurn(String(convId || '')) } catch { /* 复位失败不影响主流程 */ }
  }

  // —— 免模型即时指令（freefall instant command grammar 的安全子集）：会话已在桌面操控
  // 上下文里 + 整条消息精确命中机械小词表 → 跳过 LLM 直接执行（仍走 handleDesktopTool
  // 确认闸门/急停/接管检测），把「往下滚/截个图」这类中途微调的「一整轮模型调用」降到零 token。——
  if (cuTurnActive) {
    const instant = tryCuInstantCommand(lastUserTextForCu)
    if (instant) {
      if (cuHistoryActive || cuModeWarm) {
        yield { cu: { phase: 'start', conv_id: convId, action: instant.action, detail: `即时指令：${instant.reply}`, ts: Date.now() } }
        const ires = await handleDesktopTool({ action: instant.action, ...instant.args }, convId, toolCtx, pushEvent, thinkLevel)
        const reply = ires?.interrupted === 'human_takeover'
          ? '检测到你正在操作电脑，已立即暂停。'
          : ires?.ok === false
            ? `操作没成功：${ires?.summary || '未知原因'}。`
            : instant.reply
        pushEvent({ status: 'instant_cmd', action: instant.action })
        pushEvent({ delta: reply })
        finalAnswerText = reply
        return
      }
    }
  }

  // —— Skydive 实时操控通道：主模型本身是 realtime 模型（如 qwen3.5-omni-plus-realtime）
  // 时走常驻 Realtime WS（Manual 单帧快照、动作后本地稳定观察、每 7 视频轮安全轮换，VAD 语音全双工见 cuVoiceLive）。
  // 主模型是普通模型（含普通多模态）→ 不进实时通道，回落下方标准 CU 工具循环（用主模型自己看图定位）。
  // 已不再有独立的「视觉模型」设置：一切跟随当前选中的主模型。——
  const rtModel = isRealtimeModelName(modelName) ? modelName : ''
  let handledByRt = false
  let handledByDual = false
  if (cuTurnActive && rtModel) {
    // RT 模型看不到普通聊天历史（它只拿 WS 里发的 promptText）——短句如「1/继续/重试」若不附上最近上下文，
    // 模型只会收到孤零零一个「1」而当成闲聊问候。把当前用户消息之前的最近几轮对话摘要一并带上。
    let lastUserIdx = -1
    for (let i = history.length - 1; i >= 0; i--) if (history[i]?.role === 'user') { lastUserIdx = i; break }
    const cuHistoryBrief = history
      .slice(0, lastUserIdx >= 0 ? lastUserIdx : history.length)
      .map((m: any) => {
        if (m?.role !== 'user' && m?.role !== 'assistant') return ''
        const raw = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((c: any) => c?.text || '').join(' ') : ''
        const text = String(raw || '').replace(/\s+/g, ' ').trim()
        return text ? `${m.role === 'user' ? '用户' : '助手'}：${text.slice(0, 300)}` : ''
      })
      .filter(Boolean)
      .slice(-6)
      .join('\n')
    const rt = await runCuRealtimeTurn({
      cfg, model: rtModel, convId, cfgStore: toolCtx.cfgStore,
      userText: lastUserTextForCu,
      historyBrief: cuHistoryBrief,
      needsConfirm: () => desktopNeedsConfirm(loadConfig(toolCtx.cfgStore), convId, { action: 'click' }, String(toolCtx?.cfgStore?.dataDir || '')),
      _strictOutcome: true,
      // 统一走 handleDesktopTool：已授权/会话放行零弹卡直跑，未授权弹标准确认卡（可「本会话允许」）；人工闸门走 gate watch
      runTool: (args) => handleDesktopTool({ ...args }, convId, toolCtx, pushEvent, thinkLevel),
      emit: pushEvent,
      isCancelled: () => !!task.cancelled,
    })
    if (rt && !rt.ok && rt.fallbackRecommended && !isRealtimeModelName(modelName) && !task.cancelled) {
      // RT 中途异常且主模型本身是常规模型：把已完成步骤写进上下文回落标准循环，绝不从头重做
      pushEvent({ status: 'cu_realtime_fallback', model: rtModel, reason: rt.text })
      for (const t of rt.tools) traceEntries.push({ name: 'cu_desktop', args: t.args, result: t.summary.slice(0, 400) })
      usageTotal.prompt += rt.usage.prompt
      usageTotal.completion += rt.usage.completion
      usageTotal.cached += rt.usage.cached
      usageRounds += rt.usage.rounds
      payload.messages.push({
        role: 'user',
        content: `（系统：实时通道中途异常退出，以下步骤已执行过，请勿重做：\n${rt.tools.map((t, i) => `${i + 1}. ${t.summary.slice(0, 120)}`).join('\n') || rt.text}\n请先用 tree 或 screenshot 确认当前界面状态，然后继续完成剩余目标：${lastUserTextForCu}）`,
      })
    } else if (rt) {
      handledByRt = true
      const replyText = rt.text || '本轮实时操控已结束。'
      finalAnswerText = replyText
      turnStatus = rt.ok || !rt.fallbackRecommended ? 'ok' : 'error'
      if (task.cancelled) turnStatus = 'stopped'
      for (const t of rt.tools) traceEntries.push({ name: 'cu_desktop', args: t.args, result: t.summary.slice(0, 400) })
      payload.messages.push({ role: 'assistant', content: replyText })
      // RT 模型用量按真实 rtModel 记 usage_log（若 rtModel 来自 vision_model，不能记到 cfg.model 头上），并推送 UI usage 事件
      if (rt.usage.prompt || rt.usage.completion) {
        const [rtCost] = estimateCost(cfg, rtModel, rt.usage.prompt, rt.usage.completion, rt.usage.cached)
        try {
          const rtProv = (cfg.providers || []).find((p: any) => Array.isArray(p.models) && p.models.includes(rtModel))
          stores.sessions.logUsage({
            ts: Date.now() / 1000, provider: String(rtProv?.name || rtProv?.id || usedProvider || ''), model: rtModel,
            prompt: rt.usage.prompt, completion: rt.usage.completion, cached: rt.usage.cached,
            cost: rtCost, rounds: rt.usage.rounds, conv_id: convId, kind: 'chat',
            ttft_ms: 0, ttft_avg_ms: 0, gen_ms: Math.round(rt.elapsed_ms), tps: 0,
            retries: 0, retry_reasons: '', failovers: 0, status: turnStatus,
          })
        } catch { /* 记账失败不影响交付 */ }
        usageLogged = true
        pushEvent({
          usage: {
            model: rtModel, provider: usedProvider, reason: runtimeNow.reason, requested: String(runtimeNow.requested || ''),
            prompt: rt.usage.prompt, completion: rt.usage.completion, cached: rt.usage.cached,
            cache_hit_rate: rt.usage.prompt ? Math.min(100, Math.round(rt.usage.cached / rt.usage.prompt * 100)) : 0,
            cost: rtCost != null ? Number(rtCost.toFixed(6)) : null, gen_ms: Math.round(rt.elapsed_ms),
            verify: 'none',
          },
        })
      }
      if (convId) {
        try {
          const snap = stores.sessions.snapshotGet(convId) || {}
          snap.cuModeUntil = Date.now() + 30 * 60_000
          stores.sessions.snapshotSave(convId, snap)
        } catch { /* snapshot 写入失败不影响回复 */ }
      }
      pushEvent({ delta: replyText })
      pushEvent({ status: rt.ok || !rt.fallbackRecommended ? 'cu_realtime_done' : 'cu_realtime_failed', model: rtModel, elapsed_ms: rt.elapsed_ms })
    } else if (isRealtimeModelName(modelName)) {
      // 主模型本身是 realtime 且实时通道握手失败/冷却：不能拿它去跑 /chat/completions（必返回空壳），如实说明并交还
      handledByRt = true
      turnStatus = 'error'
      const down = cuRealtimeDownInfo(cfg, modelName)
      const reason = String(down?.reason || '').trim()
      const provName = String(chatCfg?.name || chatCfg?.id || '所选运营商')
      let msg: string
      if (/AllocationQuota|FreeTierOnly|免费额度|insufficient_quota|额度已耗尽|欠费|Arrearage/i.test(reason)) {
        msg = `实时桌面通道连接失败（${provName} · ${modelName}）：${reason}\n这是额度/套餐限制，不是网络抖动，重试不会恢复。请到该运营商控制台关闭「仅免费额度」模式或开通付费，或在底部切换到其它有额度的模型。`
      } else if (/model_not_allowed|Model not allowed|没有该模型权限|403/i.test(reason)) {
        msg = `实时桌面通道连接失败（${provName} · ${modelName}）：${reason}\n这是运营商侧的模型授权问题（重试不会恢复）。请确认当前 API Key 已在 ${provName} 开通此模型权限；已锁定该运营商，不会自动跨家借用同名模型。`
      } else {
        msg = `实时桌面通道当前连接不可用（${provName} · ${modelName}${reason ? '：' + reason : '，握手失败或处于短时冷却'}）。请稍后重发一次；若提示欠费/额度/权限问题请先处理运营商侧额度与授权，或临时切换为非实时主模型。`
      }
      finalAnswerText = msg
      pushEvent({ delta: msg })
    }
  }

  // —— 非实时视觉模型的 Skydive 双模循环（S1 无思考纯文本行流式快做 + S2 事后核验规划，借鉴 MiniSkydive）——
  // 仅在纯模型模式（cu_free_mode）+ 非 realtime 主模型 + 能看图时启用；模型与主思考档完全跟随用户（S1 单次 payload off、
  // S2 默认 low 对齐论文原版（2026-12-23 用户拍板），S1 全程 payload off；可用 cu_dual_s2_think:'off' 关闭 S2 low，绝不写 config.json 或改主档。
  const useCuDualLoop = cuTurnActive && !rtModel && isCuFreeMode() && !resumeState && modelCanSee(cfg, modelName) && cfg.cu_dual_loop !== false && !task.cancelled
  if (useCuDualLoop) {
    let dualHistBrief = ''
    let lastUserIdxDual = -1
    for (let i = history.length - 1; i >= 0; i--) if (history[i]?.role === 'user') { lastUserIdxDual = i; break }
    dualHistBrief = history
      .slice(0, lastUserIdxDual >= 0 ? lastUserIdxDual : history.length)
      .map((m: any) => {
        if (m?.role !== 'user' && m?.role !== 'assistant') return ''
        const raw = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((c: any) => c?.text || '').join(' ') : ''
        const text = String(raw || '').replace(/\s+/g, ' ').trim()
        return text ? `${m.role === 'user' ? '用户' : '助手'}：${text.slice(0, 300)}` : ''
      })
      .filter(Boolean)
      .slice(-6)
      .join('\n')
    const dualExtraNote = newSendRem || ''

    const dualS2Level = body.cu_s2_think === 'off' || cfg.cu_dual_s2_think === 'off' ? 'off' : 'low'
    // 固定单一显示器 BitBlt 抓屏（不再随任意同进程小窗切换 PrintWindow 裁剪尺寸/原点）：
    // 同一显示器内每帧 originX/originY/physW/physH/W×H 完全恒定，弹窗与主界面在同一画面里看到；
    // Skydive 悬浮窗已由 Electron 标记 WDA_EXCLUDEFROMCAPTURE，不会出现在抓屏里也不会被误当成目标窗口。
    let dualDisplays: Array<{ index: number; x: number; y: number; w: number; h: number; primary: boolean }> = []
    let dualMonitorIdx: number | null = null
    const pickDualMonitorIndex = async (): Promise<number> => {
      if (!dualDisplays.length) {
        const d = await callCuDaemonRaw({ action: 'displays' }, { timeoutMs: 3000 }).catch(() => null)
        if (Array.isArray(d?.displays)) dualDisplays = d.displays.map((m: Cfg) => ({ index: Number(m.index) || 0, x: Number(m.x) || 0, y: Number(m.y) || 0, w: Number(m.w) || 0, h: Number(m.h) || 0, primary: m.primary === true }))
      }
      const fg = await callCuDaemonRaw({ action: 'fg_info' }, { timeoutMs: 3000 }).catch(() => null)
      const fgTitle = String(fg?.title || '')
      const fgLooksSkydive = /skydive/i.test(fgTitle) && Number(fg?.w || 999) < 600
      if (fg && !fgLooksSkydive && Number(fg.w) >= 150 && Number(fg.h) >= 120) {
        const cx = Number(fg.x) + Number(fg.w) / 2
        const cy = Number(fg.y) + Number(fg.h) / 2
        const hit = dualDisplays.find((m) => cx >= m.x && cx <= m.x + m.w && cy >= m.y && cy <= m.y + m.h)
        if (hit) return hit.index
      }
      const prim = dualDisplays.find((m) => m.primary)
      return prim ? prim.index : 0
    }
    const dual = await runCuDualLoop({
      model: modelName,
      prov: chatCfg,
      convId: String(convId || ''),
      goal: String(lastUserTextForCu || lastUserText || ''),
      historyBrief: dualHistBrief,
      customInstructions: String(cfg.cu_custom_instructions || '').trim().slice(0, 4000),
      extraNote: dualExtraNote,
      s2ThinkLevel: dualS2Level,
      ...(Number(cfg.cu_dual_s2_max_tokens) > 0 ? { s2MaxTokens: Number(cfg.cu_dual_s2_max_tokens) } : {}),
      dataDir: String(stores.cfg.dataDir || toolCtx.cfgStore?.dataDir || ''),
      maxS1Steps: Number(body.max_rounds) > 0 ? Math.min(120, Number(body.max_rounds)) : 36,
      maxBurstSteps: Number(cfg.cu_dual_max_burst_steps) > 0 ? Number(cfg.cu_dual_max_burst_steps) : 12,
      postActionSettleMs: Number.isFinite(Number(cfg.cu_dual_settle_ms)) ? Number(cfg.cu_dual_settle_ms) : 100,
      reflectMode: cfg.cu_dual_reflect_mode === 'always' ? 'always' : 'smart',
      slowMaxToolRounds: Number(cfg.cu_dual_slow_tool_rounds) > 0 ? Math.min(12, Number(cfg.cu_dual_slow_tool_rounds)) : 2,
      slowBashTimeoutSec: 30,
      isCancelled: () => !!task.cancelled,
      getInjectedText: () => {
        const injected = task.injectQueue.length ? task.injectQueue.splice(0) : []
        if (injected.length) dualMonitorIdx = null
        return injected
      },
      externalSignal: task.controller?.signal || null,
      verifyOutcome: async (claimText, imageUrl) => {
        const goalClean = String(lastUserTextForCu || lastUserText || '').split('\n\n【用户附加')[0]!
        return runOutcomeEvidenceCheck(
          { ...(toolCtx?.cfgStore ? { cfgStore: toolCtx.cfgStore } : {}), ...(modelName && !isRealtimeModelName(modelName) ? { model: modelName } : {}) },
          buildCuDualOutcomeQuestion(goalClean, claimText),
          imageUrl,
        )
      },
      runTool: async (args) => {
        const r = await handleDesktopTool({ ...args }, convId, toolCtx, pushEvent, thinkLevel)
        if (String(args.action || '') === 'focus_app' && r?.ok !== false) dualMonitorIdx = null
        return r
      },
      captureFrame: async () => {
        if (dualMonitorIdx == null) dualMonitorIdx = await pickDualMonitorIndex()
        let shot = await callCuDaemonRaw({ action: 'screen', model_only: true, monitor: dualMonitorIdx, modelw: 1470, modelq: 70 }, { timeoutMs: 8000 }).catch(() => null)
        if (!shot || shot.ok === false || !shot.model_b64) {
          dualMonitorIdx = await pickDualMonitorIndex()
          shot = await callCuDaemonRaw({ action: 'screen', model_only: true, monitor: dualMonitorIdx, modelw: 1470, modelq: 70 }, { timeoutMs: 8000 }).catch(() => null)
        }
        if (!shot || shot.ok === false || !shot.model_b64) return null
        const physW = Number(shot.width) || 1920
        const physH = Number(shot.height) || 1080
        const modelW = Number(shot.model_width) || 1470
        const modelH = Number(shot.model_height) || Math.round(physH * (modelW / physW)) || 1080
        const url = 'data:image/jpeg;base64,' + String(shot.model_b64)
        return {
          url,
          width: modelW,
          height: modelH,
          hwnd: Number(shot.hwnd) || undefined,
          originX: Number.isFinite(Number(shot.origin_x)) ? Number(shot.origin_x) : 0,
          originY: Number.isFinite(Number(shot.origin_y)) ? Number(shot.origin_y) : 0,
          physW,
          physH,
        }
      },
      emit: pushEvent,
    })

    usageTotal.prompt += dual.usage.prompt
    usageTotal.completion += dual.usage.completion
    usageTotal.cached += dual.usage.cached
    usageRounds += dual.usage.rounds
    genMsTotal += dual.genMs
    decodeMsTotal += dual.decodeMs
    if (dual.ttftFirstMs && !ttftFirstMs) ttftFirstMs = dual.ttftFirstMs
    ttftSumMs += dual.ttftSumMs
    ttftCount += dual.ttftCount
    toolRounds += dual.s1Steps

    if (dual.fallbackRecommended && dual.actionsExecuted === 0 && !task.cancelled) {
      // 一步未执行且是上游鉴权/参数/限流类启动失败：交回旧工具循环（由旧循环的 failover/参数容错继续处理）
      pushEvent({ status: 'cu_dual_fallback', reason: dual.text.slice(0, 140) })
      try { recordLatency({ kind: 'llm_round', action: 'cu_dual_fallback', elapsed_ms: dual.elapsedMs, prompt: dual.usage.prompt, completion: dual.usage.completion, model: modelName }) } catch { /* 忽略 */ }
    } else {
      handledByDual = true
      const replyText = dual.text || '本轮桌面操控已结束。'
      const dualOutcomeVerified = dual.outcomeVerified === true
      turnStatus = task.cancelled || dual.status === 'stopped' ? 'stopped' : dual.status === 'error' ? 'error' : dual.status === 'limit' ? 'limit' : 'ok'
      // 成果核验已在双模循环内通过 verifyOutcome 对发送/发表类目标做一次 off 快判（失败就地补做，最多 2 次），
      // 此处不再对同一张最终截图重复跑第二次 cuDecide（实测重复核验白耗 ~1.1s/次）。
      finalAnswerText = replyText
      for (const t of dual.tools) traceEntries.push({ name: 'cu_desktop', args: t.args, result: t.summary.slice(0, 400) })
      payload.messages.push({ role: 'assistant', content: replyText })
      pushEvent({ delta: replyText })
      pushEvent({ status: 'cu_dual_done', ok: dual.status === 'completed', reason: dual.status, elapsed_ms: Math.round(dual.elapsedMs), s1_steps: dual.s1Steps, s2_steps: dual.s2Steps, actions: dual.actionsExecuted })
      if (usageTotal.prompt || usageTotal.completion) {
        const [cost] = estimateCost(cfg, modelName, usageTotal.prompt, usageTotal.completion, usageTotal.cached)
        pushEvent({
          usage: {
            model: modelName, provider: usedProvider, reason: runtimeNow.reason, requested: String(runtimeNow.requested || ''),
            prompt: usageTotal.prompt, completion: usageTotal.completion, cached: usageTotal.cached,
            cache_hit_rate: usageTotal.prompt ? Math.min(100, Math.round(usageTotal.cached / usageTotal.prompt * 100)) : 0,
            cost: cost != null ? Number(cost.toFixed(6)) : null, gen_ms: Math.round(genMsTotal),
            verify: dualOutcomeVerified ? 'outcome_gate' : 'none',
          },
        })
      }
    }
  }

  try {
    if (!handledByRt && !handledByDual) {
    // 纯模型 CU 首轮直接预置当前屏幕起始帧：本地截图几十毫秒，省掉模型第一轮「先调 screenshot」的整轮 TTFT（实测 ~1.5–2s/轮）
    if (isCuFreeMode() && cuTurnActive && !resumeState && modelCanSee(cfg, modelName) && !task.cancelled) {
      const shot = await handleDesktopTool({ action: 'screenshot', compare: false, __internal: true }, convId, toolCtx, pushEvent, thinkLevel).catch(() => null)
      const mImgs = Array.isArray(shot?.model_images) ? shot.model_images.filter((im: any) => im?.url).slice(-1) : []
      if (shot && shot.ok !== false && mImgs.length) {
        if (shot.fence_frame) (toolCtx as any).cuFenceFrame = shot.fence_frame
        const lastImg = mImgs[mImgs.length - 1]!
        const coordNote = String(lastImg.coord || shot.for_model || '').slice(0, 360)
        payload.messages.push({
          role: 'user',
          content: [
            { type: 'text', text: `【工具图片结果】当前屏幕起始画面（任务开始前的实时窗口帧；坐标一律按这张图估并传 relative=true）：${coordNote}\n窗口若正是目标软件就直接据此执行第一步或 batch，禁止再调 screenshot。` },
            { type: 'image_url', image_url: { url: String(lastImg.url) } },
          ],
        })
      }
    }
    const cuLoopBreaker = new CuLoopBreaker()
    let cuLastActionWasWait = false
    let cuTakeoverStopText = ''
    let cuOutcomeOverridden = false
    let cuFatalLoopUserMessage = ''
    const cuRecentSummaries: string[] = []
    let cuStepCount = 0
    let cuLastWindowLine = ''
    // —— 工具循环（main.py:8859 while True）——
    // 三道闸：轮数上限 / 单轮 token 预算 / 无进展熔断。命中任一条先走「收尾轮」——
    // 摘掉工具让模型总结「已完成 / 未完成 / 下一步」，用户回「继续」就能接着做，
    // 而不是跑到上限硬停、交一张断头清单。
    while (true) {
      if (task.cancelled) {
        yield { status: 'stopped', summary: '已停止' }
        return
      }
      const roundStartWindowLine = String(cuLastWindowLine || '')
      // 流式期间用户注入的消息（Ctrl+S / Enter 插队）：不打断本轮，直接补进当前上下文尾部，
      // 模型下一轮推理立即看到；system 前缀不动，缓存不失效。
      if (task.injectQueue.length) {
        const injected = task.injectQueue.splice(0)
        for (const msg of injected) {
          appendLoopTail(payload.messages, `【用户在本轮进行中补充】${msg}`)
          pushEvent({ status: 'injected', text: msg })
        }
      }
      // —— 轮内 compaction（Codex async_compaction 预生成 + Kimi 摘要链）：用真实 prompt_tokens（含本轮新工具增量估算）对照触发线 ——
      // persistent 长任务放开「最多 3 次」上限，改为最小工具轮间隔防压缩风暴；到线只换窗口不结束任务。
      if (!forcedFinal && COMPACT_IN_TURN_ENABLED && !(cuTurnActive && isCuFreeMode())) {
        const rsvOpt = body.compact_reserved_tokens ?? cfg.compact_reserved_tokens
        const maxTrigOpt = body.compact_max_trigger_tokens ?? cfg.compact_max_trigger_tokens ?? turnPolicy.compact.maxTriggerTokens
        const compactOpts = persistentLongTask
          ? { triggerRatio: body.compact_trigger_ratio ?? cfg.compact_trigger_ratio ?? turnPolicy.compact.triggerRatio, reservedTokens: Math.max(Number(rsvOpt) || 0, outReserve), maxTriggerTokens: maxTrigOpt }
          : { triggerRatio: body.compact_trigger_ratio ?? cfg.compact_trigger_ratio ?? turnPolicy.compact.triggerRatio, reservedTokens: rsvOpt, maxTriggerTokens: maxTrigOpt }
        const th = computeCompactThresholds(ctxTokens, compactOpts)
        const reqTokEst = estimateOpenAiRequestTokens(payload.messages, payload.tools)
        const deltaTokEst = lastPromptMsgCount > 0 && payload.messages.length > lastPromptMsgCount ? payload.messages.slice(lastPromptMsgCount).reduce((n: number, m: any) => n + messageTokens(m), 0) : 0
        const pressureTokens = Math.max(reqTokEst, (lastPromptTokens || 0) + deltaTokEst)

        // 预生成摘要若遇 402/额度耗尽，按「没额度就停止」红线立即终止整轮（即便还没正式到压缩线也不继续烧主模型）
        const prewarmQuota = compactionPrewarmer.takeQuotaError()
        if (prewarmQuota) {
          turnStatus = 'error'
          turnMachine.transition('error', 'quota_prewarm_summary_stop')
          yield { error: `账户余额 / 额度不足（预生成轮内压缩摘要调用返回）：${prewarmQuota.slice(0, 160)}。已按「没额度就停止」终止本轮，未继续调用主模型扣费。` }
          return
        }

        const keepBudget = Math.max(6000, Math.min(24_000, Math.floor((ctxTokens - outReserve) * 0.25)))
        const minDropTok = Math.max(1200, Math.min(6000, Math.floor(th.triggerAt * 0.08)))
        const cpPlan = planPersistentCompaction({
          enabled: persistentLongTask,
          inTurnCompactCount,
          toolRounds,
          lastCompactToolRound,
          minIntervalRounds: persistentPolicy.compactMinIntervalRounds,
          nearHardOverflow: pressureTokens >= ctxTokens - outReserve,
        })
        const sumTarget = pickSummaryTarget(cfg, chatCfg, usedModel)
        const sumVerNote = modifiedFiles.length
          ? `已改文件：${modifiedFiles.slice(-8).join('、')}；最近验证轮=${lastVerifyRound}、写文件轮=${lastWriteRound}、验证结果=${lastVerifyOk === null ? '未跑' : lastVerifyOk ? '通过' : '失败'}`
          : '本轮尚未改动文件'
        const sumGoalHint = String(lastUserText || '').slice(0, 800)

        if (!cuTurnActive && pressureTokens < th.triggerAt) {
          // Codex token_budget <context_window_reminder>：距压缩线余量带内提醒一次（不催促收尾，只提醒落好待办/接续信息）
          if (pressureTokens < th.triggerAt * 0.5) contextWindowReminderSent = false
          if (shouldSendContextWindowReminder({ pressureTokens, triggerAt: th.triggerAt, alreadySent: contextWindowReminderSent })) {
            contextWindowReminderSent = true
            const remainApprox = Math.max(1, Math.round((th.triggerAt - pressureTokens) / 1000))
            const rMsg = `<context_window_reminder>当前上下文接近自动压缩线（距触发约 ${remainApprox}K tokens 余量）。系统会在超线时自动压缩旧历史并生成带 Goal Anchor 的交接摘要。请继续当前任务，无需提前收尾；只需确保关键目标、已改文件与下一步已体现在待办清单（需要时用 todo_write 简要更新）中，压缩后直接接续下一步、不要重做已完成工作。</context_window_reminder>`
            const lastToolMsg = [...payload.messages].reverse().find((m: any) => m?.role === 'tool')
            if (lastToolMsg) lastToolMsg.content = String(lastToolMsg.content || '') + `\n\n${rMsg}`
            else appendLoopTail(payload.messages, rMsg)
            appendWire(wireDataDir, wireConvId, 'context_window_reminder', { turn: wireTurnId, toolRounds, remainingTokens: th.triggerAt - pressureTokens })
          }

          // Codex async_compaction：在预热线（min(65% 窗口, 85% 触发线)）后台预生成候选摘要；冻结前缀水位 + SHA256 校验，到线零等待取用
          const prewarmAt = prewarmThresholdTokens(ctxTokens, th.triggerAt)
          if (persistentLongTask && prewarmAt > 0 && pressureTokens >= prewarmAt && cpPlan.tryLlm) {
            const prePart = partitionForMidTurnCompact(payload.messages, { keepRecentTokens: keepBudget, minDropTokens: minDropTok }, messageTokens)
            if (prePart && prePart.dropped.length) {
              let sysN0 = 0
              while (sysN0 < payload.messages.length && payload.messages[sysN0]?.role === 'system') sysN0++
              const prefixLen = prePart.dropped.length
              const snapMsgs = payload.messages.slice(sysN0, sysN0 + prefixLen).map((m: any) => ({ ...m }))
              const preKey = hashMessagesForPrewarm(snapMsgs)
              compactionPrewarmer.start(preKey, prefixLen, (signal) => generateSummary(sumTarget.cfg, sumTarget.model, snapMsgs, stores.cfg, {
                goalHint: sumGoalHint,
                verificationNote: sumVerNote,
                signal,
              }))
            }
          }
        }

        if (pressureTokens >= th.triggerAt) {
          const part = partitionForMidTurnCompact(payload.messages, { keepRecentTokens: keepBudget, minDropTokens: minDropTok }, messageTokens)
          // 先尝试取水位哈希一致的预生成结果；不匹配则走正常 part + 同步摘要（保证摘要内容严格覆盖被替换的同一批前缀消息）
          let sysNPre = 0
          while (sysNPre < payload.messages.length && payload.messages[sysNPre]?.role === 'system') sysNPre++
          const nonSysCount = payload.messages.length - sysNPre
          const hashPrefixNow = (plen: number) => hashMessagesForPrewarm(payload.messages.slice(sysNPre, sysNPre + plen))
          const maxUsablePlen = Math.max(0, nonSysCount - 1)
          let preReady = compactionPrewarmer.takeReady(hashPrefixNow, maxUsablePlen)
          let prewarmCancelledAtTrigger = false
          if (!preReady && compactionPrewarmer.hasInFlight()) {
            // 预生成仍在跑：原地等它最多 20s 完成复用，绝不并发发第二个摘要 HTTP；超时仍不完则取消并走本地收缩（不发新摘要请求）
            await compactionPrewarmer.waitForActive(20_000)
            preReady = compactionPrewarmer.takeReady(hashPrefixNow, maxUsablePlen)
            if (!preReady && compactionPrewarmer.hasInFlight()) {
              compactionPrewarmer.cancelActive()
              prewarmCancelledAtTrigger = true
            }
          }
          const prewarmHit = !!(preReady && preReady.result?.text)
          const droppedApply = prewarmHit ? payload.messages.slice(sysNPre, sysNPre + preReady!.prefixLen) : part?.dropped
          const keptApply = prewarmHit ? payload.messages.slice(sysNPre + preReady!.prefixLen) : part?.kept
          if (droppedApply && droppedApply.length && keptApply && keptApply.length) {
            let compactedOk = false
            if (prewarmHit || (cpPlan.tryLlm && !prewarmCancelledAtTrigger)) {
              inTurnCompactCount++
              turnMachine.transition('compacting', `context_pressure_${pressureTokens}`)
              publish(task, { status: 'compacting', dropped: droppedApply.length, dropped_tokens: part?.droppedTokens || 0, source: 'midturn' })
              const target = sumTarget
              const sr = prewarmHit && preReady
                ? preReady.result
                : await generateSummary(target.cfg, target.model, droppedApply, stores.cfg, {
                  goalHint: sumGoalHint,
                  verificationNote: sumVerNote,
                })
              if (sr?.usage && (sr.usage.prompt || sr.usage.completion)) {
                const [scost] = estimateCost(cfg, target.model, sr.usage.prompt, sr.usage.completion, sr.usage.cached, String(target.cfg.id || target.cfg.name || ''))
                try {
                  stores.sessions.logUsage({
                    ts: Date.now() / 1000, provider: String(target.cfg.name || target.cfg.id || ''), model: target.model,
                    prompt: sr.usage.prompt, completion: sr.usage.completion, cached: sr.usage.cached,
                    cost: scost, rounds: 0, conv_id: convId, kind: 'summary',
                  })
                } catch { /* 记账失败不影响 */ }
              }
              if (!sr?.text && persistentLongTask) lastCompactToolRound = toolRounds // 摘要失败退避：至少隔 minInterval 轮再试，避免每轮 4 次空转
              // 没额度就停止：摘要模型额度耗尽说明上游账户已没钱，绝不继续发主模型请求
              if (sr?.quotaError) {
                turnStatus = 'error'
                turnMachine.transition('error', 'quota_summary_stop')
                yield { error: `账户余额 / 额度不足（轮内压缩摘要调用返回）：${sr.quotaError.slice(0, 160)}。已按「没额度就停止」终止本轮，未继续调用主模型扣费。` }
                return
              }
              if (sr?.text) {
                let sysN = 0
                while (sysN < payload.messages.length && payload.messages[sysN]?.role === 'system') sysN++
                const sysPart = payload.messages.slice(0, sysN)
                const ar = convId ? archiveAppendLoop(stores.sessions.getDataDir(), convId, droppedApply) : { first: 0, appended: 0, total: 0 }
                const loopNote = ar.appended > 0
                  ? `\n【本轮压缩原文存档】上述摘要覆盖的第 ${ar.first}~${ar.first + ar.appended - 1} 行原文已按行追加保存；摘要缺精确路径、命令返回值或报错原文时，用 ws_recall(index=${ar.first}, count=3, scope="turn") 按行号取回，不要凭空猜或重跑昂贵命令。`
                  : ''
                const goalAnchor = String(lastUserText || '').trim().slice(0, 1500)
                const boardNote = persistentLongTask ? `\n\n${buildLiveTaskBoard(inTurnCompactCount)}` : ''
                const compactMsg = `【轮内上下文交接摘要（上下文接近安全线自动压缩，对齐 Codex async_compaction / Kimi compaction）】\n${sr.text}\n\n【Goal Anchor · 原始目标锚点（压缩后必须继续对齐此目标）】\n${goalAnchor || '继续完成用户本轮最初目标'}${loopNote}${boardNote}`
                payload.messages = repairDanglingToolCalls([
                  ...sysPart,
                  { role: 'user', content: compactMsg },
                  ...keptApply.map((m: any) => ({ ...m })),
                ])
                compactionPrewarmer.clearReady()
                lastPromptTokens = 0; lastPromptMsgCount = 0 // 压缩后旧 prompt 基数作废，防止下一轮拿旧大数连续重复压缩
                compactedOk = true
                lastCompactToolRound = toolRounds
                pushEvent({ status: 'compacted', dropped: droppedApply.length, source: 'midturn_llm', summary_chars: compactMsg.length })
                appendWire(wireDataDir, wireConvId, 'compact', {
                  turn: wireTurnId, scope: 'turn', mode: 'llm_summary', prewarm: prewarmHit, droppedCount: droppedApply.length,
                  droppedTokens: part?.droppedTokens || 0, summaryChars: sr.text.length,
                  archiveFirst: ar.first, archiveLast: ar.appended ? ar.first + ar.appended - 1 : 0,
                  inputRatioApplied: SUMMARY_SHRINK_RATIOS[0], attempts: sr.attempts || 1, triggerAt: th.triggerAt,
                })
              }
            }
            // 摘要失败或非首次超限：回退确定性完整工具组收缩保底，保证上下文不撑爆窗口
            const minFbGap = persistentLongTask ? Math.max(1, persistentPolicy.compactMinIntervalRounds) : 2
            if (!compactedOk && cpPlan.allowFallback && (toolRounds - lastCompactFallbackRound >= minFbGap)) {
              // 触发线含工具 schema，收缩预算也要扣掉 tools 占用，否则小窗口模型会算出「无需 drop」导致反复压缩失败
              const toolsTokEst = Array.isArray(payload.tools) && payload.tools.length ? estTokens(JSON.stringify(payload.tools)) : 0
              const fbBudget = Math.max(2000, Math.floor(th.triggerAt * 0.7) - toolsTokEst)
              const fb = shrinkMessagesToTokenBudget(payload.messages, fbBudget, messageTokens)
              if (fb.dropped > 0) {
                // 只对实际被整组移出的 fb.droppedMessages 落盘存档（不能用 LLM 压缩计划里的 part.dropped，两者集合不同）
                const fbAr = convId && fb.droppedMessages?.length ? archiveAppendLoop(stores.sessions.getDataDir(), convId, fb.droppedMessages) : { first: 0, appended: 0, total: 0, firstAny: 0, lastAny: 0 }
                const fbStart = Number(fbAr.firstAny || fbAr.first || 0)
                const fbEnd = Number(fbAr.lastAny || fbStart || 0)
                payload.messages = repairDanglingToolCalls(fb.messages)
                if (fbStart > 0) {
                  const sysN0 = payload.messages.filter((m: any) => m?.role === 'system').length
                  const noticeMsg = payload.messages[sysN0]
                  if (noticeMsg && noticeMsg.role === 'user' && String(noticeMsg.content || '').startsWith('【单轮上下文自动收缩交接】')) {
                    noticeMsg.content = String(noticeMsg.content) + `\n【被移出原文存档】第 ${fbStart}~${fbEnd} 行（本轮存档），缺精确细节用 ws_recall(scope="turn", index=${fbStart}, count=${Math.min(50, Math.max(1, fbEnd - fbStart + 1))}) 取回，不要凭空重读重做。`
                  }
                }
                lastPromptTokens = 0; lastPromptMsgCount = 0
                lastCompactFallbackRound = toolRounds // 只记兜底时间，不动 LLM 压缩计时器 lastCompactToolRound
                pushEvent({ status: 'compacted', dropped: fb.dropped, source: 'midturn' })
                appendWire(wireDataDir, wireConvId, 'compact', { turn: wireTurnId, scope: 'turn', mode: 'group_shrink_fallback', droppedCount: fb.dropped, triggerAt: th.triggerAt })
              }
            }
          }
        }
      }

      if (persistentLongTask) {
        // Codex PersistentTurnBudgetState：每 12h（可配）自动把 deadline 顺延 24h，并向模型尾部下发新的 UTC 截止时间（不改 system/历史中段）
        if (!forcedFinal) {
          const r = refreshPersistentDeadlineIfDue({
            nowMs: Date.now(),
            lastRefreshMs: persistentLastRefreshAt,
            budgetMs: persistentPolicy.wallClockFuseMs,
            refreshMs: persistentPolicy.wallClockRefreshMs,
          })
          if (r.refreshed) {
            persistentLastRefreshAt = r.lastRefreshMs
            persistentCurrentDeadlineMs = r.deadlineMs
            const lastTool = [...payload.messages].reverse().find((m: any) => m?.role === 'tool')
            const refreshNote = `${r.message}\n（系统提示：长任务 deadline 已自动续期，请继续按原目标推进，无需因旧截止时间接近而仓促收尾。）`
            if (lastTool) lastTool.content = String(lastTool.content || '') + `\n\n${refreshNote}`
            else payload.messages.push({ role: 'user', content: refreshNote })
            pushEvent({ persistent_deadline_refresh: { tool_rounds: toolRounds, deadline: new Date(r.deadlineMs).toISOString() } })
            appendWire(wireDataDir, wireConvId, 'persistent_deadline_refresh', { turn: wireTurnId, toolRounds, deadline: new Date(r.deadlineMs).toISOString() })
          }
        }
        if (!forcedFinal) {
          const b = evaluatePersistentBoundary({
            toolRounds,
            maxRounds,
            maxRoundsExplicit,
            defaultMaxRounds: PERSISTENT_DEFAULT_MAX_ROUNDS,
            usagePrompt: usageTotal.prompt,
            tokenHard,
            tokenHardExplicit,
            tokenFuse: persistentPolicy.tokenFuse,
            tokenFuseExplicit: persistentPolicy.tokenFuseExplicit,
            weightedBudgetTokens: budgetTokensNow(),
            noProgressRounds,
            stallRounds,
            wallClockFuseMs: persistentPolicy.wallClockFuseMs,
            wallElapsedMs: Date.now() - persistentStartedAt,
            remainingWallMs: persistentPolicy.wallClockFuseMs > 0 ? persistentCurrentDeadlineMs - Date.now() : undefined,
            nextCheckpointRound,
            nextCheckpointPrompt,
            checkpointRounds: persistentPolicy.checkpointRounds,
            checkpointTokenStep: persistentPolicy.checkpointTokenStep,
          })
          if (b.action === 'forced_final') {
            turnStatus = 'limit'
            forcedFinal = true
            turnMachine.transition('finishing', b.reason)
            payload.messages.push({
              role: 'user',
              content: `（系统提示：${b.reason}，这是长任务的保险丝收口而非任务失败，接下来这一轮不能再调用工具。请先用一段话总结「已完成什么、验证结果如何」，再列出「未完成 / 下一步」清单（含关键文件路径、已排除的方案、下一步确切动作），让用户能直接回「继续」无损接着做。）`,
            })
            yield { status: 'tool_limit', reason: b.reason }
            continue
          }
          if (b.action === 'checkpoint') {
            nextCheckpointRound = b.nextRoundThreshold
            nextCheckpointPrompt = b.nextPromptThreshold
            // 盘点附在最后一条 tool 结果尾部（只动尾部，前缀缓存不破）；绝不以新 user 消息注入——
            // 否则模型容易把盘点当新问题直接用正文回答，长任务提前收尾。
            const cpText = buildPersistentCheckpointMessage(buildLiveTaskBoard(), b.kind)
            const lastToolMsg = [...payload.messages].reverse().find((m: any) => m?.role === 'tool')
            if (lastToolMsg) lastToolMsg.content = String(lastToolMsg.content || '') + `\n\n${cpText}`
            else payload.messages.push({ role: 'user', content: cpText })
            pushEvent({ persistent_checkpoint: { kind: b.kind, tool_rounds: toolRounds, compact_count: inTurnCompactCount, prompt_tokens: usageTotal.prompt } })
          }
        }
      } else {
        // 累计输入硬闸仅在显式传 body.token_hard 时生效（默认 0 关闭，不按累计重发量停正常任务）
        if (tokenHard > 0 && budgetTokensNow() >= tokenHard) {
          turnStatus = 'limit'
          const hardText = '\n\n[系统] 本轮加权输入预算已达显式硬上限（含缓存折算），我先停在这里。回一句「继续」我就接着做剩下的。'
          payload.messages.push({ role: 'assistant', content: hardText })
          finalAnswerText = hardText
          pushEvent({ status: 'tool_limit', reason: `显式输入预算 token_hard（加权）已到 ${Math.round(budgetTokensNow() / 10000)} 万` })
          yield {
            status: 'done',
            summary: `本轮加权输入预算已达显式硬上限，自动停止`,
            delta: hardText,
          }
          return
        }
        if (!forcedFinal) {
          let why = ''
          const effStallLimit = (cuTurnActive && isCuFreeMode()) ? Math.min(stallRounds, 4) : stallRounds
          const baseMaxRounds = maxRounds > 0 ? Math.min(80, maxRounds + (visualGateNudges > 0 ? 3 : 0)) : 0
          let effectiveMaxRounds = baseMaxRounds
          if (visualRhythmKind === 'visual' && baseMaxRounds > 0) {
            const appendTailNote = (txt: string) => {
              const last = payload.messages[payload.messages.length - 1]
              if (!last) payload.messages.push({ role: 'user', content: txt })
              else if (typeof last.content === 'string') last.content += `\n\n${txt}`
              else if (Array.isArray(last.content)) last.content = [...last.content, { type: 'text', text: txt }]
              else payload.messages.push({ role: 'user', content: txt })
            }
            const inVisualVerifyFlow = lastVisualBrowserRound >= 0 && toolRounds - lastVisualBrowserRound <= 2
            if (!visualCapGraceGranted && toolRounds >= baseMaxRounds && (lastWriteTs > lastVisualVerifyTs || inVisualVerifyFlow)) {
              visualCapGraceGranted = true
              effectiveMaxRounds = Math.min(85, baseMaxRounds + 5)
              appendTailNote('（系统宽限 · 只做验证收尾）原定工具轮数已到，但你还在改后验证或排查画面问题阶段。特批最多 5 轮验证收尾宽限：请直接完成手头最后一项检查/小修（优先用一次 ws_browser screenshot 带 js 参数先固定状态再截图，或改后用 screenshot 复检）；确认无要紧问题就直接写最终交付正文，最多再改 1 次并复检。严禁再开启新一轮美化或大改；若仍有确实未修完的问题，在正文如实简短列出。）')
              pushEvent({ status: 'visual_step_grace', rounds: 5 })
            } else {
              if (visualCapGraceGranted) effectiveMaxRounds = Math.min(85, baseMaxRounds + 5)
              if (!visualBudgetWarned && toolRounds >= Math.max(8, effectiveMaxRounds - 7)) {
                visualBudgetWarned = true
                appendTailNote(`（系统预算提醒）距离本轮工具步数上限约剩 ${effectiveMaxRounds - toolRounds} 轮。请收拢改动：把多个文件的独立小修改合并到同一轮并行调用多个 tool_calls、同文件多处改动合并进一个 edits 数组；截图前改状态用 ws_browser screenshot 带 js 一次完成，至少给最后一次复检留出预算，不要在最后一步改完代码就直接撞上限。`)
              }
            }
          }
          if (baseMaxRounds > 0 && toolRounds >= effectiveMaxRounds) why = `工具轮数达到上限 ${effectiveMaxRounds}`
          else if (noProgressRounds >= effStallLimit) {
            why = cuTurnActive
              ? `连续 ${noProgressRounds} 轮桌面操作未带来可见画面或窗口推进，判定在原地打转（已停止继续盲试）`
              : `连续 ${noProgressRounds} 轮没有产生新的文件改动或新的命令输出，判定在原地打转`
          } else if (tokenSoft > 0 && budgetTokensNow() >= tokenSoft) {
            why = `显式输入预算 token_soft 已到 ${Math.round(budgetTokensNow() / 10000)} 万加权 tokens（缓存已折算）`
          }
          if (why) {
            forcedFinal = true
            turnStatus = 'limit'
            turnMachine.transition('finishing', why)
            payload.messages.push({
              role: 'user',
              content: `（系统提示：${why}，接下来不能再调用工具。请基于已有成果给出完整交付说明（已完成什么、产物路径、验证结果如何）。若最后几条工具结果里还有正在排查但未定位/未修完的异常或未复检项，必须如实单列「遗留问题」写清现象与位置（不要写成已解决），也不要把仅口头计划过而未验证的步骤算进已完成；若核心产物确实已完整可用，不要硬凑「遗留问题 / 下一步」标题。可提示用户回「继续」接着处理遗留项。）`,
            })
            yield { status: 'tool_limit', reason: why }
            continue
          }
        }
      }

      if (!forcedFinal) turnMachine.transition('llm', 'llm_round')
      appendWire(wireDataDir, wireConvId, 'step_start', { turn: wireTurnId, toolRounds, model: usedModel, provider: usedProvider, msgCount: payload.messages.length, compactCount: inTurnCompactCount })

      // —— 单次上游请求（含全部失败重试/failover 路径）——
      let res: Response | null = null
      let reqStart = Date.now()
      let sentReqBody: Cfg = {}
      let lastAttemptPromptEst = 0
      let lastSentWire: ThinkingWire = buildThinkingWire(chatCfg, usedModel, currentThinkLevel)
      let effectiveRoundLevel = currentThinkLevel
      let roundOneShotLevel: string | null = null
      let pendingWire: ThinkingWire | null = null
      let triedWireJson = new Set<string>()
      let wireRetryCount = 0
      let maxTokenKeyOverride: boolean | null = null
      let maxTokensValueOverride: number | null = null
      let maxTokenAdaptCount = 0
      let dropStreamOptionsLocal = false
      let dropTempLocal = false
      let genericStepsTried = new Set<GenericParamStep>()
      let adaptKey = ''
      let lastThinkNotice = ''
      const emitLocalThinkingAdapt = (w: ThinkingWire) => {
        const note = w.note || `思考参数已按上游支持格式调整为 ${w.appliedLevel}（未改动工具与你的思考档设置）`
        lastThinkingInfo = { requested: w.requestedLevel, applied: w.appliedLevel, style: w.style, clamped: w.clamped, note }
        pushEvent({ status: 'thinking_adapted', requested: w.requestedLevel, applied: w.appliedLevel, note })
      }
      const emitLocalStreamOptionsStrip = () => {
        pushEvent({ status: 'cache_param_stripped' })
      }

      requestLoop: for (;;) {
        if (task.cancelled) {
          yield { status: 'stopped', summary: '已停止' }
          return
        }
        const pmKey = `${chatCfg.id || ''}|${usedModel}|${providerProtocol(chatCfg)}`
        if (pmKey !== adaptKey) {
          adaptKey = pmKey
          pendingWire = null
          triedWireJson = new Set<string>()
          wireRetryCount = 0
          maxTokenKeyOverride = null
          maxTokensValueOverride = null
          maxTokenAdaptCount = 0
          dropStreamOptionsLocal = false
          dropTempLocal = false
          genericStepsTried = new Set()
        }
        const controller = new AbortController()
        task.controller = controller
        // CU 工具循环后续收尾/追问轮（非首轮规划）首字预算收紧到 20s：上游偶发卡首包时尽快触发原地重试，而不是让 UI 空转 45s
        currentFirstTokenTimeoutMs = cuTurnActive ? (toolRounds >= 1 ? 20_000 : 45_000) : persistentLongTask ? persistentPolicy.firstTokenTimeoutMs : FIRST_TOKEN_TIMEOUT
        const totalTimer = setTimeout(() => controller.abort(), persistentPolicy.upstreamTimeoutMs)
        let gotFirstToken = false
        const firstTokenTimer = setTimeout(() => {
          if (!gotFirstToken) controller.abort()
        }, currentFirstTokenTimeoutMs)

        // 同运营商限流闸门（按 运营商+模型 分窗，与 cuDecide/定位一致；排队>0.5s 时发事件）
        const pidNow = String(chatCfg.id || pid || 'default')
        const queued = await awaitProviderSlot(`${pidNow}|${usedModel}`, providerRpm(chatCfg), () => task.cancelled)
        if (task.cancelled) {
          yield { status: 'stopped', summary: '已停止' }
          return
        }
        if (queued > 0.5) {
          pushEvent({ status: 'rate_limited', wait: Math.round(queued * 10) / 10, queued: true })
        }

        // 只在发送副本上按当前有效思考档构建协议/上游专用编码：用户 thinkLevel 与磁盘配置绝不改动
        effectiveRoundLevel = currentThinkLevel
        const restoreAfterFirstCuRound = toolRounds > 0 && !!(cuFirstLevel && cuFirstLevel !== thinkLevel)
        const nextEffectiveCuLevel = prevRoundCuLevel || (restoreAfterFirstCuRound ? thinkLevel : null)
        if (nextEffectiveCuLevel && usedModel && (thinkLevel !== nextEffectiveCuLevel || restoreAfterFirstCuRound)) {
          effectiveRoundLevel = nextEffectiveCuLevel
        }
        // 一次性恢复降档（仅空正文/思考硬闸后的当次请求生效，本轮成功后立即恢复用户主档）
        if (oneShotThinkLevel) effectiveRoundLevel = oneShotThinkLevel
        roundOneShotLevel = oneShotThinkLevel

        const wire = pendingWire || buildThinkingWire(chatCfg, usedModel, effectiveRoundLevel)
        pendingWire = null
        lastSentWire = wire
        triedWireJson.add(JSON.stringify(wire.params))
        if (wire.clamped && wire.note && wire.note !== lastThinkNotice) {
          lastThinkNotice = wire.note
          lastThinkingInfo = { requested: wire.requestedLevel, applied: wire.appliedLevel, style: wire.style, clamped: true, note: wire.note }
          pushEvent({ status: 'thinking_adapted', requested: wire.requestedLevel, applied: wire.appliedLevel, note: wire.note })
        } else {
          lastThinkingInfo = { requested: wire.requestedLevel, applied: wire.appliedLevel, style: wire.style, clamped: wire.clamped, note: wire.note || undefined }
        }

        const pPrefs = prefsForModel(pidNow, chatCfg, usedModel)
        const sendPayload: Cfg = { ...payload }
        for (const k of THINKING_KEYS) delete sendPayload[k]
        Object.assign(sendPayload, wire.params)
        // 输出上限：high/xhigh 的 effort 风格也要留足「思考+正文」空间（显式 body.max_tokens 优先不强抬）；
        // 上游上限更低时由 400 自适配并把上限记进 LEARNED_MAX_TOKENS，后续轮次直接按学习值发。
        let desiredMax = Number(sendPayload.max_tokens || 0) || 0
        const effortFloor = (!explicitMaxTokens && wire.style === 'effort') ? effortMinMaxTokensForLevel(effectiveRoundLevel) : undefined
        const floorMin = Math.max(wire.minMaxTokens || 0, effortFloor || 0)
        if (floorMin > 0 && desiredMax < floorMin) desiredMax = floorMin
        if (maxTokensValueOverride !== null) desiredMax = maxTokensValueOverride
        if (oneShotMaxTokens !== null) desiredMax = Math.max(desiredMax, oneShotMaxTokens)
        const learnedMax = LEARNED_MAX_TOKENS.get(`${pidNow}|${usedModel}`)
        if (learnedMax && desiredMax > learnedMax) desiredMax = learnedMax
        if (desiredMax > 0) sendPayload.max_tokens = desiredMax
        const omitTempNow = shouldOmitTemperatureForSend({
          mode: cfg.temperature_mode,
          learnedOmit: !!pPrefs.omitTemperature,
          lockedReasoning: isTemperatureLockedReasoning(usedModel),
          explicitBodyTemp: Object.prototype.hasOwnProperty.call(body, 'temperature'),
          wireOmit: wire.omitTemperature,
        })
        if (omitTempNow || dropTempLocal) delete sendPayload.temperature
        if (dropStreamOptionsLocal || pPrefs.omitStreamOptions) delete sendPayload.stream_options
        if (sessionStripThink.has(`${pidNow}|${usedModel}`)) for (const k of THINKING_KEYS) delete sendPayload[k]
        if (sendPayload.tools && capsOf(cfg, pidNow, usedModel).tools === false) delete sendPayload.tools

        const nativeAnthropic = providerProtocol(chatCfg) === 'anthropic'
        if (forcedFinal) {
          const tcKey = `${pidNow}|${usedModel}`
          // CU 收尾保持原有物理摘除 tools 契约；非 CU 编程/视觉收尾优先 tool_choice:'none' 保 tools 前缀缓存与推理上下文
          if (!cuTurnActive && !nativeAnthropic && !forcedFinalDropTools && !TOOL_CHOICE_NONE_UNSUPPORTED.has(tcKey) && Array.isArray(sendPayload.tools) && sendPayload.tools.length) {
            sendPayload.tool_choice = 'none'
          } else {
            delete sendPayload.tools
            delete sendPayload.tool_choice
          }
        }
        // 前缀缓存：OpenAI 兼容站保留既有 cache_control / prompt_cache_key 逻辑；原生 Anthropic 走原生 cache_control 断点
        if (cacheStrippedPid !== pidNow && !nativeAnthropic) {
          if (useExplicitCache(curUrl, usedModel)) {
            sendPayload.messages = payload.messages.map((m: any) => ({
              ...m,
              content: Array.isArray(m?.content) ? m.content.map((b: any) => ({ ...b })) : m?.content,
            }))
            if (Array.isArray(sendPayload.tools)) {
              sendPayload.tools = sendPayload.tools.map((t: any, i: number, arr: any[]) => (i === arr.length - 1 ? { ...t } : t))
            }
            applyCacheControl(sendPayload.messages, sendPayload.tools)
          } else if (convId && !pPrefs.omitPromptCacheKey) {
            sendPayload.prompt_cache_key = `aivoice-${convId}-${usedModel}`
          }
        }

        // DeepSeek 官方思考+工具循环要求回传历史 reasoning_content（Preserved Thinking）：模型接着前轮推理继续，而非每轮失忆重想。
        // 仅在 OpenAI 兼容协议的 DeepSeek 系模型启用（已实测蚂蚁网关兼容）；不支持该字段的严格网关 400 会自动剥离重试。
        if (!nativeAnthropic && !dropReasoningPassback && turnAssistantReasoning.size > 0 && usedModel.toLowerCase().includes('deepseek')) {
          sendPayload.messages = (sendPayload.messages as any[]).map((m: any) => {
            const key = m?.role === 'assistant' && Array.isArray(m?.tool_calls) && m.tool_calls.length ? String(m.tool_calls[0]?.id || '') : ''
            const r = key ? turnAssistantReasoning.get(key) : undefined
            return r && key ? { ...m, reasoning_content: r } : m
          })
        }

        const maxCompTokens = maxTokenKeyOverride !== null ? maxTokenKeyOverride : (pPrefs.maxTokensKey === 'max_completion_tokens' || wire.maxCompletionTokens || isOpenAiOfficialReasoningModel(chatCfg, usedModel))
        const reqBody = buildChatRequestBody(chatCfg, usedModel, sendPayload, {
          anthropicCache: nativeAnthropic && cacheStrippedPid !== pidNow,
          maxCompletionTokens: maxCompTokens,
        })
        sentReqBody = reqBody
        lastAttemptPromptEst = estimateOpenAiRequestTokens(sendPayload.messages || payload.messages, sendPayload.tools)
        pushContextUsage(lastAttemptPromptEst, false, sendPayload.messages || payload.messages, sendPayload.tools || payload.tools)

        let fetchErr: any = null
        let httpStatus = 0
        let httpDetail = ''
        let retryAfter: string | null = null
        reqStart = Date.now()
        try {
          res = await fetch(curUrl, {
            method: 'POST',
            headers: curHeaders,
            body: JSON.stringify(reqBody),
            signal: controller.signal,
          })
          httpStatus = res.status
          if (!res.ok) {
            httpDetail = (await res.text().catch(() => '')).slice(0, 2000)
            retryAfter = res.headers.get('retry-after')
          }
        } catch (e: any) {
          fetchErr = e
          httpStatus = 0
          httpDetail = String(e?.message || e).slice(0, 400)
        } finally {
          clearTimeout(totalTimer)
          clearTimeout(firstTokenTimer)
        }

        if (fetchErr || !res || !res.ok) {
          const action = await handleFailure(httpStatus, httpDetail, retryAfter, {
            thinking: () => {
              if ((httpStatus !== 400 && httpStatus !== 422) || !isThinkingParamError(httpStatus, httpDetail) || wireRetryCount >= 3) return false
              const cands = nextThinkingCandidates(chatCfg, usedModel, effectiveRoundLevel, triedWireJson, 3)
              const next = cands[0]
              if (!next) return false
              wireRetryCount += 1
              noteRetry('think_param')
              pendingWire = next
              emitLocalThinkingAdapt(next)
              return true
            },
            maxTokens: () => {
              if ((httpStatus !== 400 && httpStatus !== 422) || !/max_tokens|max_completion_tokens/i.test(httpDetail)) return false
              if (isContextWindowError(httpStatus, httpDetail)) return false
              if (/unsupported|not support|does not support|unknown|unrecognized|extra field|not permitted|use [`'"]?max_completion_tokens/i.test(httpDetail)) {
                if (maxTokenAdaptCount >= 3) return false
                const curIsComp = 'max_completion_tokens' in reqBody
                if (!curIsComp) maxTokenKeyOverride = true
                else if (/max_completion_tokens/i.test(httpDetail)) maxTokenKeyOverride = false
                else return false
                maxTokenAdaptCount += 1
                noteRetry('max_tokens_key')
                return true
              }
              if (/exceed|maximum|too (?:high|large)|at most|less than|must be (?:at most|<|<=)|最大|上限/i.test(httpDetail)) {
                if (maxTokenAdaptCount >= 3) return false
                const curMax = Number(reqBody.max_tokens ?? reqBody.max_completion_tokens ?? sendPayload.max_tokens ?? 16384)
                const mNum = /(?:at most|less than|maximum(?:\s+of)?|limit\s+of|<=?)\s*(?:is\s*)?(\d{3,7})/i.exec(httpDetail)
                const capNum = mNum ? Number(mNum[1]) : 0
                const nextMax = Math.max(256, Math.floor(Math.min(capNum > 0 ? capNum : curMax / 2, curMax - 256)))
                if (!(nextMax > 0 && nextMax < curMax)) return false
                maxTokensValueOverride = nextMax
                LEARNED_MAX_TOKENS.set(`${String(chatCfg.id || pid || 'default')}|${usedModel}`, nextMax)
                maxTokenAdaptCount += 1
                noteRetry('max_tokens_range')
                return true
              }
              return false
            },
            streamOptions: () => {
              if ((httpStatus !== 400 && httpStatus !== 422) || dropStreamOptionsLocal || !/stream_options|include_usage/i.test(httpDetail)) return false
              dropStreamOptionsLocal = true
              noteRetry('stream_options')
              emitLocalStreamOptionsStrip()
              return true
            },
            toolChoice: () => {
              if ((httpStatus !== 400 && httpStatus !== 422) || !forcedFinal || reqBody.tool_choice !== 'none' || !/tool[_ ]?choice/i.test(httpDetail)) return false
              const key = `${pidNow}|${usedModel}`
              TOOL_CHOICE_NONE_UNSUPPORTED.add(key)
              if (TOOL_CHOICE_NONE_UNSUPPORTED.size > 256) TOOL_CHOICE_NONE_UNSUPPORTED.delete(TOOL_CHOICE_NONE_UNSUPPORTED.values().next().value as string)
              noteRetry('tool_choice')
              return true
            },
            temperature: () => {
              dropTempLocal = true
              delete payload.temperature
              return true
            },
            generic400: () => {
              if (httpStatus !== 400 && httpStatus !== 422) return false
              const cand = nextGenericParamCandidate({ status: httpStatus, detail: httpDetail, currentBody: reqBody, triedSteps: genericStepsTried })
              if (!cand) return false
              genericStepsTried.add(cand.step)
              const gKey = `${pidNow}|${usedModel}`
              sessionParamPrefs.set(gKey, { ...(sessionParamPrefs.get(gKey) || {}), ...cand.prefs })
              sessionUnsavedPrefs.set(gKey, { ...(sessionUnsavedPrefs.get(gKey) || {}), ...cand.prefs })
              if (cand.step === 'strip_thinking') sessionStripThink.add(gKey)
              else if (cand.step === 'drop_temperature') dropTempLocal = true
              else if (cand.step === 'max_tokens_to_completion') maxTokenKeyOverride = true
              else if (cand.step === 'drop_stream_options') dropStreamOptionsLocal = true
              else if (cand.step === 'drop_prompt_cache_key') cacheStrippedPid = pidNow
              noteRetry('param_auto')
              pushEvent({ status: 'retry_param', kind: cand.step, model: usedModel, note: cand.note })
              return true
            },
          })
          if (action === 'retry') continue
          return
        }
        learnThinkingSuccess(chatCfg, usedModel, effectiveRoundLevel, lastSentWire, stores.cfg)
        const unsavedPrefsOk = sessionUnsavedPrefs.get(`${pidNow}|${usedModel}`)
        if (unsavedPrefsOk && Object.keys(unsavedPrefsOk).length) {
          if (saveModelParamPrefs(stores.cfg, pidNow, usedModel, unsavedPrefsOk)) {
            pushEvent({ status: 'param_prefs_learned', model: usedModel, prefs: unsavedPrefsOk })
          }
          sessionUnsavedPrefs.delete(`${pidNow}|${usedModel}`)
        }
        if (!lastSentWire.learnedFromDisk && lastSentWire.clamped && lastSentWire.note && lastSentWire.note !== lastThinkNotice) {
          lastThinkNotice = lastSentWire.note
          pushEvent({ status: 'thinking_adapted', requested: lastSentWire.requestedLevel, applied: lastSentWire.appliedLevel, note: lastSentWire.note })
        }
        break requestLoop
      }
      oneShotThinkLevel = null
      oneShotMaxTokens = null

      // —— 流式解析 ——
      const controller2 = task.controller!
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      const nativeAnthropicStream = providerProtocol(chatCfg) === 'anthropic'
      const anthTranslator = nativeAnthropicStream ? new AnthropicStreamTranslator() : null
      const ctHeader = String(res.headers.get('content-type') || '').toLowerCase()
      const isJsonWholeBody = ctHeader.includes('application/json') && !ctHeader.includes('event-stream')
      let buf = ''
      let reasoningStarted = false
      let reasoningChars = 0 // 本轮累计思考字符，硬闸用（防高思考模型把正文额度全烧在 reasoning）
      let reasoningCapped = false
      let gotFirstToken = false
      let stalledByIdle = false
      let finishReason = ''
      let sawDoneMarker = false
      const roundContent: string[] = []
      let roundReasoning = ''
      const rawToolCalls: AccumulatedCall[] = []
      // 仅 CU 轮次且已获桌面执行授权时，为 cu_desktop(batch) 挂载流式边生成边执行器；普通工具轮恒为空 Map
      const cuStreamRunners = new Map<number, CuStreamBatchRunner>()
      const toolPrepLastAt = new Map<number, number>()
      let toolPreambleFlushed = ''
      const cuStreamFilmFrames = new Map<number, Array<{ url: string; label: string }>>()
      const cuSingleRunners = new Map<number, CuStreamSingleRunner>()
      // 非 RT 帧代际栅栏：模型规划依据的是上一轮工具返回的观察帧，执行前对账前台窗口 hwnd+矩形；不一致拒执行并当场补新画面
      const runCuToolWithFence = async (a: Cfg): Promise<Cfg> => {
        const fenceNow = (toolCtx as any).cuFenceFrame as CuFenceFrame | undefined
        if (cuTurnActive && !task.cancelled) {
          const v = cuLoopBreaker.checkBefore(a)
          if (v.block) {
            pushEvent({ status: 'tool_loop', reason: v.kind, summary: v.fatal ? '桌面防循环已暂停重复操作' : '已拦截同区域重复点击' })
            const fresh = await handleDesktopTool({ action: 'screenshot', compare: false, __internal: true }, convId, toolCtx, pushEvent, thinkLevel).catch(() => null)
            if (v.fatal) cuFatalLoopUserMessage = v.userMessage
            return {
              ok: false, loop_blocked: true,
              summary: v.fatal ? '桌面防循环已暂停重复操作' : '已拦截同区域重复盲点（未执行点击）',
              for_model: `${v.modelMessage}${fresh ? '最新画面已附，直接据此换方法，不要再调 screenshot。' : ''}`,
              label: '桌面 › 防循环保护',
              window_line: String(cuLastWindowLine || ''),
              model_images: fresh?.model_images || [], images: fresh?.images || [], elapsed_ms: 0,
            }
          }
        }
        // 纯模型模式每步动作后已直接回传最新画面，模型自己看新图纠错；不在执行前用旧代际拦截拒点（误拦一次要白走两轮模型+截图）
        if (fenceNow && !isCuFreeMode() && actionNeedsFrameFence(a) && !task.cancelled) {
          const cur = await readLiveForegroundFence()
          if (cur && !fenceMatches(fenceNow, cur)) {
            const freshShot = await handleDesktopTool({ action: 'screenshot', compare: false }, convId, toolCtx, pushEvent, thinkLevel).catch(() => null)
            if (freshShot?.fence_frame) (toolCtx as any).cuFenceFrame = freshShot.fence_frame
            const cnt = Number((toolCtx as any).cuFenceRejects || 0) + 1
            ;(toolCtx as any).cuFenceRejects = cnt
            pushEvent({ status: 'cu_frame_fence', count: cnt })
            const extra = cnt >= 3 ? '已连续多次触发代际栅栏，请先 focus_app 锁定目标软件窗口并拿新截图，再执行下一步。' : ''
            return {
              ok: false, stale_display_input: true,
              summary: '帧代际栅栏拦截：画面已切换，旧坐标动作未执行',
              for_model: `帧代际栅栏拦截（stale_display_input）：自你查看上一张画面后，前台窗口已切换、移动或尺寸变化，本次动作未执行以防点错窗口或打错字。已附当前最新画面，请直接按新画面重新定位并下发这一步（不要沿用旧坐标）。${extra}`,
              label: '桌面 › 代际栅栏拦截',
              model_images: freshShot?.model_images || [],
              images: freshShot?.images || [],
              elapsed_ms: 0,
            }
          }
        }
        const res = await handleDesktopTool(a, convId, toolCtx, pushEvent, thinkLevel)
        if (res?.fence_frame) (toolCtx as any).cuFenceFrame = res.fence_frame
        if (cuTurnActive) {
          cuLoopBreaker.recordResult(a, res || {})
          cuStepCount++
          if (res?.window_line) cuLastWindowLine = String(res.window_line)
          cuRecentSummaries.push(String(res?.summary || '').slice(0, 50))
          if (cuRecentSummaries.length > 8) cuRecentSummaries.shift()
        }
        return res
      }
      let firstTokenTimer2: NodeJS.Timeout | null = setTimeout(() => {
        if (!gotFirstToken) controller2.abort()
      }, currentFirstTokenTimeoutMs)

      let idleTimer: NodeJS.Timeout | null = null
      const streamBudgetMs = resolveStreamBudgetMs({
        overrideMs: Number(body.upstream_timeout_ms || cfg.upstream_timeout_ms) || 0,
        persistentLongTask,
        persistentBudgetMs: persistentPolicy.upstreamTimeoutMs,
        workspaceNonCu: !!body.ws_id && !cuRequested,
      })
      const streamDeadlineAt = reqStart + streamBudgetMs
      let deadlineExceeded = false
      const readChunk = () =>
        Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            const remainMs = streamDeadlineAt - Date.now()
            const waitMs = Math.max(250, Math.min(streamIdleMs, remainMs))
            idleTimer = setTimeout(() => {
              stalledByIdle = true
              deadlineExceeded = remainMs <= 0
              try { controller2.abort() } catch { /* 已断开 */ }
              reject(new Error(deadlineExceeded ? 'upstream_total_timeout' : 'stream_idle_timeout'))
            }, waitMs)
          }),
        ]).finally(() => {
          if (idleTimer) clearTimeout(idleTimer)
          idleTimer = null
        })

      let streamFailed: { status: number; detail: string } | null = null
      let roundFirstTokAt = 0 // 本轮首个有效 token（正文/思考/工具调用）到达时刻：TTFT 口径，不含心跳空行
      const noteRoundFirstToken = () => {
        if (!roundFirstTokAt) roundFirstTokAt = Date.now()
        if (!gotFirstToken) {
          gotFirstToken = true
          if (firstTokenTimer2) clearTimeout(firstTokenTimer2)
          firstTokenTimer2 = null
        }
        // 工具轮正文留空时首轮没有任何 delta；主动通知「上游首个有效 token 已到」，避免前端拿工具执行完时间冒充 TTFT
        if (!llmFirstTokenNotified) { llmFirstTokenNotified = true; pushEvent({ status: 'llm_first_token' }) }
      }

      const processChunkObj = (obj: any) => {
        const fr = obj?.choices?.[0]?.finish_reason
        if (fr) finishReason = String(fr)
        const delta = obj?.choices?.[0]?.delta || {}
        const reasonPiece = delta.reasoning_content ?? delta.reasoning
        if (reasonPiece) {
          noteRoundFirstToken()
          if (!reasoningStarted) {
            reasoningStarted = true
            pushEvent({ status: 'reasoning' })
          }
          reasoningChars += String(reasonPiece).length
          const capOverride = Number(body.reasoning_hard_cap) > 0 ? Number(body.reasoning_hard_cap) : 0
          // 一次性恢复请求常因上游不支持关思考而实际仍在低档思考：给 32k 字符余量，避免刚恢复又在 12k 被掐断
          const baseCap = reasoningCapForLevel(effectiveRoundLevel)
          const reasoningCapChars = capOverride || (persistentLongTask ? persistentPolicy.reasoningHardCapChars : roundOneShotLevel ? Math.max(32_000, baseCap) : baseCap)
          if (reasoningChars > reasoningCapChars && !roundContent.join('').trim() && !reasoningCapped) {
            reasoningCapped = true
            pushEvent({ status: 'reasoning_capped', chars: reasoningChars })
            try { controller2.abort() } catch { /* 已断开 */ }
          }
          if (!reasoningCapped) {
            pushEvent({ reasoning: reasonPiece })
            roundReasoning += String(reasonPiece)
            reasoningBuf += String(reasonPiece)
            if (reasoningBuf.length > 4000) reasoningBuf = reasoningBuf.slice(-3600)
          }
        }
        const piece = delta.content
        if (piece) {
          noteRoundFirstToken()
          roundContent.push(piece)
          pushEvent({ delta: piece })
        }
        if (Array.isArray(delta.tool_calls)) {
          if (delta.tool_calls.length) noteRoundFirstToken()
          for (const tc of delta.tool_calls) {
            const i = Number(tc.index ?? 0) || 0
            while (rawToolCalls.length <= i) rawToolCalls.push({ id: '', name: '', argsText: '' })
            const slot = rawToolCalls[i]!
            if (tc.id) slot.id = String(tc.id)
            const fn = tc.function || {}
            if (fn.name) slot.name += String(fn.name)
            if (tc.__replaceArgs || fn.__replaceArgs) slot.argsText = String(fn.arguments ?? '')
            else if (fn.arguments) slot.argsText += String(fn.arguments)
            // 工具参数开始流出时，开头的过渡句立即归档为「过程说明」并从正文撤回，不再挂几分钟正文最后又挪走；
            // 大文件写入参数生成期同步发 tool_prep（120ms 节流），前端 PrepStreamBody 在本地 rAF 逐字摊匀成丝滑打字机。
            if (!cuTurnActive && !task.cancelled) {
              if (!toolPreambleFlushed && roundContent.join('').trim()) {
                toolPreambleFlushed = roundContent.join('').trim()
                pushEvent({ status: 'commentary', text: toolPreambleFlushed })
              }
              const nowMs = Date.now()
              if (nowMs - (toolPrepLastAt.get(i) || 0) >= 120) {
                const info = buildToolPrepInfo(slot.name, slot.argsText)
                if (info) { toolPrepLastAt.set(i, nowMs); pushEvent({ status: 'tool_prep', ...info }) }
              }
            }
            if (cuTurnActive && slot.name === 'cu_desktop' && slot.argsText && !reasoningCapped) {
              const cuAuthed = !desktopNeedsConfirm(cfg, convId, { action: 'batch', steps: [{ action: 'click' }] }, String(toolCtx?.cfgStore?.dataDir || ''))
              if (i === 0 && cuAuthed) {
                let ssr = cuSingleRunners.get(0)
                if (!ssr && CuStreamSingleRunner.mayBeSingle(slot.argsText)) {
                  ssr = new CuStreamSingleRunner(async (parsedArgs) => {
                    if (task.cancelled) return { ok: false, summary: '任务已停止', for_model: '任务已停止' }
                    return runCuToolWithFence(parsedArgs)
                  })
                  cuSingleRunners.set(0, ssr)
                }
                if (ssr) { ssr.feed(slot.argsText); continue }
              }
              let sr = cuStreamRunners.get(i)
              if (!sr && CuStreamBatchRunner.mayBeBatch(slot.argsText) && cuAuthed) {
                let streamSegHwnd = Number((toolCtx as any).cuFenceFrame?.hwnd) || 0
                const filmArr: Array<{ url: string; label: string }> = []
                cuStreamFilmFrames.set(i, filmArr)
                let streamStepNo = 0
                sr = new CuStreamBatchRunner(async (step) => {
                  if (task.cancelled) return { ok: false, summary: '任务已停止', for_model: '任务已停止' }
                  const r = await runCuToolWithFence({ ...step, observe: false, __inBatch: true })
                  streamStepNo++
                  if (!streamSegHwnd) streamSegHwnd = Number(r?.prev_fg_hwnd) || Number(r?.after_fg_hwnd) || 0
                  if (r?.ok !== false && !r?.pause_visual) {
                    const chk = checkCuSegmentWindowChange(String(step.action || ''), streamSegHwnd, r || {})
                    if (chk.stop) return { ...r, batch_stop_kind: chk.reason }
                    if (chk.hwnd) streamSegHwnd = chk.hwnd
                    const exp = checkCuStepExpect(step.expect, r || {})
                    if (exp.active && !exp.pass) return { ...r, batch_stop_kind: 'expect_mismatch', expect_keyword: exp.keyword, expect_actual_title: exp.actualTitle }
                    if (filmArr.length < 2 && String(step.action || '').toLowerCase() !== 'wait') {
                      const fr = await grabCuFilmFrame()
                      if (fr?.url) filmArr.push({ url: fr.url, label: `第${streamStepNo}步(${step.action})后` })
                    }
                  }
                  return r
                })
                cuStreamRunners.set(i, sr)
              }
              sr?.feed(slot.argsText)
            }
          }
        }
        const usage = usageOf(obj)
        if (usage) roundUsage = usage
      }

      const handleRawSseData = (data: string) => {
        if (!data) return
        if (data.trim() === '[DONE]') { sawDoneMarker = true; return }
        let obj: any
        try { obj = JSON.parse(data) } catch { return }
        if (obj?.error && !obj?.choices) {
          const e = obj.error
          throw new Error(`upstream_error: ${String(e?.code || e?.type || '')} ${String(e?.message || JSON.stringify(e)).slice(0, 300)}`)
        }
        if (anthTranslator) {
          for (const ch of anthTranslator.feed(obj)) processChunkObj(ch)
        } else {
          processChunkObj(obj)
        }
      }
      const consumeSseText = (text: string) => {
        for (const line of text.split('\n')) {
          if (!line.startsWith('data:')) continue
          handleRawSseData(line.slice(5).trim())
        }
      }

      // 本轮 usage：只取最后一个 usage 分片记一次；断流/重试时已收到的 usage 也会入账
      let roundUsage: { prompt: number; completion: number; cached: number; reasoning?: number; cacheCreate?: number } | null = null
      try {
        while (true) {
          if (task.cancelled || reasoningCapped) break
          const { value, done } = await readChunk()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          if (isJsonWholeBody) continue
          buf = buf.replace(/\r\n/g, '\n')
          let idx: number
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            consumeSseText(block)
            if (reasoningCapped || task.cancelled) break
          }
        }
        if (!isJsonWholeBody && buf.trim()) consumeSseText(buf)
        if (isJsonWholeBody && buf.trim()) {
          const rawObj = parseNonStreamChatResponse(chatCfg, JSON.parse(buf))
          if (rawObj?.error && !rawObj?.choices) throw new Error(`upstream_error: ${String(rawObj.error.message || '').slice(0, 300)}`)
          const ch0 = rawObj?.choices?.[0] || {}
          const msg = ch0.message || {}
          processChunkObj({
            choices: [{
              delta: {
                content: msg.content || undefined,
                reasoning_content: msg.reasoning_content || undefined,
                tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls.map((tc: any, idx: number) => ({ ...tc, index: Number.isFinite(Number(tc?.index)) ? Number(tc.index) : idx })) : undefined,
              },
              finish_reason: ch0.finish_reason || 'stop',
            }],
            usage: rawObj?.usage,
          })
        }
      } catch (e: any) {
        if (firstTokenTimer2) clearTimeout(firstTokenTimer2)
        if (reasoningCapped && !task.cancelled) {
          streamFailed = { status: 0, detail: 'reasoning_cap' }
        } else if (stalledByIdle && !task.cancelled) {
          pushEvent({
            status: 'stream_stalled',
            model: usedModel,
            provider: usedProvider,
            idle_sec: Math.round((deadlineExceeded ? streamBudgetMs : streamIdleMs) / 1000),
            had_output: gotFirstToken,
          })
          streamFailed = { status: 0, detail: deadlineExceeded ? 'upstream_total_timeout' : 'stream_idle_timeout' }
        } else if (!gotFirstToken && !task.cancelled && /abort|timeout/i.test(String(e?.name || e?.message || ''))) {
          pushEvent({
            status: 'first_token_timeout',
            model: usedModel,
            provider: usedProvider,
            timeout: currentFirstTokenTimeoutMs / 1000,
            reason: 'first_token_timeout',
          })
          streamFailed = { status: 0, detail: 'first_token_timeout' }
        } else if (!task.cancelled) {
          const detail = String(e?.message || e).slice(0, 300)
          pushEvent({ status: 'stream_disconnected', detail })
          streamFailed = { status: 0, detail }
        }
      } finally {
        if (firstTokenTimer2) clearTimeout(firstTokenTimer2)
        if (idleTimer) clearTimeout(idleTimer)
      }

      const attemptModel = usedModel
      const attemptProv = chatCfg
      const accountCurrentAttempt = (forcePromptEst: boolean) => {
        if (roundUsage) {
          const ok = addUsageRecord(roundUsage, attemptModel, attemptProv, false)
          if (ok) { lastPromptTokens = roundUsage.prompt; lastCachedTokens = roundUsage.cached; lastPromptMsgCount = payload.messages.length }
          return
        }
        const roundTextLen = roundContent.join('').length
        const tcEst = rawToolCalls.map((t) => t.argsText || '').join('')
        const completionEst = estTokens(roundContent.join('')) + estTokens(roundReasoning) + (tcEst ? estTokens(tcEst) : 0)
        const promptEst = forcePromptEst || roundFirstTokAt ? lastAttemptPromptEst : 0
        if (!promptEst && !completionEst && !roundTextLen) return
        const ok = addUsageRecord(null, attemptModel, attemptProv, true, promptEst, completionEst)
        if (ok) { lastPromptTokens = promptEst; lastCachedTokens = Math.min(promptEst, lastCachedTokens); lastPromptMsgCount = payload.messages.length }
      }

      // 上游流 EOF 无 finish_reason：只有思考无正文/工具，或未发 [DONE] 就断流的半截正文/工具流，都属于提前断流。
      // 已显式收到 [DONE] 只是 quirky 网关省略 finish_reason 字段时，半截判定不误伤正常结束。
      const emptyThinkEof = !rawToolCalls.length && !roundContent.join('').trim() && reasoningChars > 0
      const partialEofNoFinish = !sawDoneMarker && (roundContent.join('').trim().length > 0 || rawToolCalls.length > 0)
      if (!streamFailed && !task.cancelled && !reasoningCapped && !finishReason && (emptyThinkEof || partialEofNoFinish)) {
        pushEvent({ status: 'stream_disconnected', detail: 'stream_eof_no_finish', reasoning_chars: reasoningChars, partial: partialEofNoFinish })
        streamFailed = { status: 0, detail: 'stream_eof_no_finish' }
      }

      if (task.cancelled) {
        accountCurrentAttempt(true)
        pushEvent({ status: 'stopped', summary: '已停止' })
        return
      }
      if (streamFailed) {
        accountCurrentAttempt(false)
        // 思考硬闸命中：同一家、一次性关思考(off)续答一次，不走 failover（DeepSeek low 实测仍会想 1.5 万字烧光预算）。
        if (streamFailed.detail === 'reasoning_cap' && !emptyReplyRetried) {
          emptyReplyRetried = true
          oneShotThinkLevel = 'off'
          for (const k of THINKING_KEYS) delete payload[k]
          appendUserHintPreservingRoles(payload.messages, '（系统提示：上一轮推理过长、没有产出正文。请停止长篇思考，直接给出简洁的最终回答。）')
          pushEvent({ status: 'empty_reply_retry', model: usedModel, finish_reason: 'reasoning_cap' })
          noteRetry('reasoning_cap')
          continue
        }
        if (streamFailed.status === 0) {
          if (forcedFinal && sentReqBody.tool_choice === 'none' && /tool[_ ]?choice/i.test(streamFailed.detail || '')) {
            const tcKey = `${String(chatCfg.id || pid || '')}|${usedModel}`
            TOOL_CHOICE_NONE_UNSUPPORTED.add(tcKey)
            noteRetry('tool_choice')
            pushEvent({ status: 'turn_reset', reset: true })
            continue
          }
          const action = await handleFailure(0, streamFailed.detail)
          if (action === 'retry') {
            if (roundContent.join('').length > 0) pushEvent({ status: 'turn_reset', reset: true })
            continue
          }
        }
        turnStatus = 'error'
        return
      }

      // —— 轮次收尾：无工具调用 = 终轮；否则执行工具进下一轮 ——
      accountCurrentAttempt(true)
      if (lastPromptTokens > 0) pushContextUsage(lastPromptTokens, !!roundUsage, payload.messages, payload.tools)
      if (roundFirstTokAt) {
        const ttft = Math.max(0, roundFirstTokAt - reqStart)
        if (!ttftFirstMs) ttftFirstMs = ttft
        ttftSumMs += ttft
        ttftCount += 1
      }
      const roundEndAt = Date.now()
      const roundGenMs = roundEndAt - reqStart
      genMsTotal += roundGenMs
      const roundDecodeMs = roundFirstTokAt ? Math.max(50, roundEndAt - roundFirstTokAt) : Math.max(50, roundGenMs)
      decodeMsTotal += roundDecodeMs
      if (!rawToolCalls.length && Number((roundUsage as any)?.completion || 0) > 0) {
        textRoundTokens += Number(roundUsage!.completion)
        textDecodeMsTotal += roundDecodeMs
      }
      if (toolRounds > 0 && usageTotal.completion > 0 && genMsTotal > 0) {
        pushEvent({ status: 'round_usage', prompt: lastPromptTokens, completion: usageTotal.completion, gen_ms: genMsTotal, decode_ms: Math.round(decodeMsTotal), tps: computeReportedTps({ textTokens: textRoundTokens, textDecodeMs: textDecodeMsTotal, totalTokens: usageTotal.completion, totalGenMs: genMsTotal }), tool_rounds: toolRounds })
        // 六时钟剖析：LLM 轮推理时延（freefall 同款 JSONL 的 llm_round 列）；记「本轮」耗时而非累计值，p50/p90 才有意义
        recordLatency({ kind: 'llm_round', action: 'chat', elapsed_ms: roundGenMs, prompt: lastPromptTokens, completion: usageTotal.completion, tool_rounds: toolRounds, model: usedModel })
      }
      const roundText = roundContent.join('')
      const toolCalls = parseToolCalls(rawToolCalls)
      if (toolCalls.some((t) => t.argInvalid)) {
        // 工具参数被 max_tokens 截断：不执行残缺 JSON；下一次请求临时抬高输出预算，并提示拆小写入
        oneShotMaxTokens = Math.min(65_536, Math.max(49_152, Math.trunc(Number(payload.max_tokens || 0) * 1.5)))
      }
      appendWire(wireDataDir, wireConvId, 'llm_response', {
        turn: wireTurnId, toolRounds, model: usedModel, finishReason,
        contentChars: roundText.length,
        toolCalls: toolCalls.map((t) => ({ id: t.id, name: t.name })),
        promptTokens: Number((roundUsage as any)?.prompt || 0),
        completionTokens: Number((roundUsage as any)?.completion || 0),
        cachedTokens: Number((roundUsage as any)?.cached || 0),
      })
      if (!forcedFinal) turnMachine.transition(toolCalls.length ? 'tools' : 'verify', toolCalls.length ? 'tool_calls_emitted' : 'text_reply')
      toolCtx.currentModel = usedModel
      toolCtx.currentProviderId = String(chatCfg.id || pid || '')
      prevRoundHadTools = toolCalls.length > 0
      prevRoundCuLevel = resolveCuNextThinkLevel(toolCalls, (cuFirstLevel && cuFirstLevel !== thinkLevel) ? cuFirstLevel : thinkLevel, explicitThink)
      if (!toolCalls.length) {
        // 弱模型（实测 MiniCPM5-2B）偶发把 <function name="use_skill"> 这类伪工具标记当正文输出：
        // 工具根本没被调用（时间线里的「Generate image」只是这段文本的渲染），用户看到的答案就是一串 XML。
        // 检测到就给一次明确纠正；执迷不悟就按失败交付说明，绝不把伪标记当正常答案交出去。
        const PSEUDO_TOOL = /<function\b[^>]*>|<tool_call>|<arg_key>|<arg_value>|<\|DSML\|>|<\|tool\|>/i
        if (PSEUDO_TOOL.test(roundText) && !pseudoToolRetried) {
          pseudoToolRetried = true
          // 从伪标记里拆出它想调的工具，纠正提示对症下药：想生图 → 直接指代码绘制活路
          const wantTool = /<function\b[^>]*name="([^"]+)"/i.exec(roundText)?.[1] || ''
          const hint = /generate_image|image/i.test(wantTool)
            ? '用户要的视觉内容请改用纯代码实现：写 HTML+CSS+JS（或 SVG 动画），需要落盘就用 ws_write_file 存进工作区，界面可直接预览。不要依赖生图接口。'
            : '确实需要调工具就通过标准工具通道重新调用。'
          payload.messages.push({
            role: 'user',
            content: `（系统提示：你上一条回复里出现了 <function...> 工具调用标记文本，但工具并没有被调用——工具调用必须由 API 的 tool_calls 通道发起，正文写标记是无效的，用户也看不懂。请丢掉标记，直接用自然语言+实际行动回答用户的问题。${hint}）`,
          })
          pushEvent({ status: 'turn_reset', reset: true })
          pushEvent({ status: 'pseudo_tool_retry', model: usedModel })
          noteRetry('pseudo_tool')
          continue
        }
        if (PSEUDO_TOOL.test(roundText)) {
          const tip = `抱歉，模型「${usedModel}」连续两轮把工具调用标记（如 <function ...>）当成了正文输出，工具实际没有执行。这通常是模型太小、工具调用能力不稳的表现——建议在「设置 → 模型」换一个更强的模型再试。`
          pushEvent({ status: 'pseudo_tool_failed', model: usedModel })
          pushEvent({ delta: tip })
          finalAnswerText = tip
          turnStatus = 'error'
          break
        }
        // 高思考模型常见翻车：reasoning 把 max_tokens 烧光（finish_reason=length），正文一个字没出就结束。
        // 像 ChatGPT 那样先保持 high/xhigh 原档、临时抬高 max_tokens 续答一次；仍空才一次性关思考(off)兜底，绝不静默交白卷。
        if (!roundText.trim()) {
          lastEmptyReasoningChars = reasoningChars
          const canBoostSameLevel = !emptyReplyBoostTried && finishReason === 'length' && effectiveRoundLevel !== 'off'
          if (canBoostSameLevel) {
            emptyReplyBoostTried = true
            const curMax = Math.max(
              Number(payload.max_tokens || 0),
              Number(lastSentWire?.minMaxTokens || 0),
              lastSentWire?.style === 'effort' ? (effortMinMaxTokensForLevel(effectiveRoundLevel) || 0) : 0,
            )
            oneShotMaxTokens = Math.min(65_536, Math.max(curMax * 2, 32_768))
            for (const k of THINKING_KEYS) delete payload[k]
            if (roundText.length) pushEvent({ status: 'turn_reset', reset: true })
            appendUserHintPreservingRoles(payload.messages, '（系统提示：上一轮思考用完了输出长度限制、还没写出正文。请直接写出最终正文/代码，不要再从头重复设计推演。）')
            pushEvent({ status: 'empty_reply_retry', model: usedModel, finish_reason: finishReason || 'empty', boost: oneShotMaxTokens })
            noteRetry('empty_reply')
            continue
          }
          if (!emptyReplyRetried) {
            emptyReplyRetried = true
            oneShotThinkLevel = 'off'
            for (const k of THINKING_KEYS) delete payload[k]
            if (roundText.length) pushEvent({ status: 'turn_reset', reset: true })
            appendUserHintPreservingRoles(payload.messages, '（系统提示：上一轮因思考过长或输出长度限制没有产出正文。本次已临时关闭思考，请直接写出最终答案/代码。）')
            pushEvent({ status: 'empty_reply_retry', model: usedModel, finish_reason: finishReason || 'empty', level: 'off' })
            noteRetry('empty_reply')
            continue
          }
        }
        // 降档续答后仍空：绝不静默交白卷。连续空正文对这家多为持续性故障
        // （典型：realtime 专用模型在对话补全端点返回 200 空壳、 thinking 烧光输出），
        // 先走统一失败处理 failover 到备用运营商；没有备用或切换打满才交终态说明。
        if (!roundText.trim()) {
          pushEvent({ status: 'empty_reply_failed', model: usedModel, finish_reason: finishReason || 'empty' })
          const action = await handleFailure(0, 'empty_body')
          if (action === 'retry') {
            if (roundText.length) pushEvent({ status: 'turn_reset', reset: true })
            continue
          }
          if (forcedFinal) {
            turnStatus = 'limit'
            const notice = buildForcedFinalFallback()
            flushCommentary()
            pushEvent({ status: 'turn_reset', reset: true })
            pushEvent({ delta: notice })
            finalAnswerText = notice
          }
          break
        }
        // Codex 式验证闭环：本轮改过文件但改完后没跑验证，或验证失败（退出码非 0）就想收工，拦截一次。
        if (!forcedFinal && !verifyNudged && modifiedFiles.length && visualRhythmKind !== 'visual') {
          const forbidTestRun = userExplicitlyForbidsTestRun(String(lastUserText || lastUserTextForCu || ''))
          const unverified = !forbidTestRun && needsVerificationNudge(modifiedFiles, lastWriteRound, lastVerifyRound)
          const redVerify = lastVerifyRound >= lastWriteRound && lastVerifyOk === false
          if (unverified || redVerify) {
            verifyNudged = true
            const list = modifiedFiles.slice(-5).join('、')
            const tip = unverified
              ? `（系统提示：你本轮修改了文件（${list}），但改完后还没有运行任何验证命令。请先用 ws_run_command 做一次最小化验证（构建 / 测试 / 语法检查），确认通过后再汇报；若环境确实无法运行，请在汇报中明确说明未验证及原因。）`
              : `（系统提示：你刚才运行的验证命令退出码非 0（未通过）。请先根据报错修复并重新运行验证；如果确认是既有问题或环境限制无法修复，请在汇报里如实说明失败项与原因。）`
            payload.messages.push({ role: 'user', content: tip })
            pushEvent({ status: 'verify_nudge', files: modifiedFiles.slice(-5), failed: redVerify, reset: true })
            continue
          }
        }
        // 视觉交付证据门禁：改过网页/动画后必须重新亲眼截图（且页面无运行报错）才准收尾，最多拦 2 次。
        if (roundText.trim() && !forcedFinal && visualRhythmKind === 'visual' && !task.cancelled && modelCanSee(cfg, usedModel, String(chatCfg.id || pid || ''))) {
          const vg = visualEvidenceGateCheck({
            kind: visualRhythmKind,
            enabled: true,
            lastWriteTs,
            lastVisualVerifyTs,
            previewUsed: visualPreviewUsed,
            screenshotCount: visualScreenshotCount,
            pageErrors: lastVisualPageErrors,
            pageErrorTs: lastVisualErrorTs,
            text: roundText,
            nudgesUsed: visualGateNudges,
            maxNudges: 2,
          })
          if (vg.block) {
            visualGateNudges += 1
            pushEvent({ status: 'commentary', text: roundText })
            pushEvent({ status: 'turn_reset', reset: true })
            pushEvent({ status: 'completion_gate', reason: vg.reason, detail: vg.tip.slice(0, 200) })
            payload.messages.push({ role: 'assistant', content: roundText })
            payload.messages.push({ role: 'user', content: vg.tip })
            continue
          }
        }
        // Completion gate（kimi-guard）：对账「声明 vs 证据」。模型宣称「测试/构建通过」，
        // 但改动后没跑过对应类别的验证、或最近一次验证红着 → 拦截回去补证据，最多 2 次防死循环。
        if (roundText.trim()) {
          const gate = completionGateCheck({
            text: roundText, modifiedFiles, lastWriteRound, lastVerifyRound, lastVerifyOk,
            verifyKinds, nudgesUsed: forcedFinal ? ffGateNudges : gateNudges, maxNudges: forcedFinal ? 1 : 2,
          })
          if (gate.block) {
            if (forcedFinal) ffGateNudges++
            else gateNudges++
            if (forcedFinal) {
              // 强制收尾工具已禁用：绝不提示模型“去跑测试”（会诱发空转），只让它删去无证据断言后重写正文
              payload.messages.push({ role: 'assistant', content: roundText })
              payload.messages.push({
                role: 'user',
                content: `（系统核验拦截：你的说明宣称了「${gate.claims.map((c) => c.quote).join('、')}」，但本地证据显示缺少对应验证或最近验证未通过。当前收尾阶段工具已禁用、不能再执行命令。请重写一份完整的最终交付说明，删除未经证实的通过断言，如实写明实际验证状态（未运行验证 / 验证未通过 / 已通过的具体项目）后再交付；严禁再调用工具。）`,
              })
            } else {
              payload.messages.push({ role: 'assistant', content: roundText })
              payload.messages.push({ role: 'user', content: gate.tip })
            }
            pushEvent({ status: 'turn_reset', reset: true })
            pushEvent({ status: 'completion_gate', reason: gate.reason, claims: gate.claims.map((c) => c.quote) })
            continue
          }
        }
        // 防提前交接（覆盖 persistent 与所有工作区编码思考档）：工具未禁用时，模型用「回继续 / 轮数到上限 / 未完成清单+开放 Todo」收尾 → 拦回继续干
        if (!cuTurnActive && (persistentLongTask || (!!body.ws_id && (modifiedFiles.length > 0 || (liveTodoItems.length || curWorkMem.pendingTodo.length) > 0))) && !forcedFinal && !task.cancelled && roundText.trim()) {
          const es = evaluatePersistentEarlyStop({
            enabled: persistentLongTask || (!!body.ws_id && (modifiedFiles.length > 0 || (liveTodoItems.length || curWorkMem.pendingTodo.length) > 0)),
            forcedFinal,
            cancelled: !!task.cancelled,
            toolRounds,
            defaultMaxRounds: PERSISTENT_DEFAULT_MAX_ROUNDS,
            text: roundText,
            pendingTodos: liveTodoItems.length ? liveTodoItems : curWorkMem.pendingTodo,
            consecutiveNudges: persistentStopNudges,
            maxConsecutiveNudges: 3,
          })
          if (es.nudge) {
            persistentStopNudges++
            // 不发 turn_reset 抹掉已显示正文：只发段落分隔信号，前端保留已读原文、把后续正文顺接在下面继续流式输出
            pushEvent({ status: 'continue_nudge', reason: es.reason, tool_rounds: toolRounds })
            appendWire(wireDataDir, wireConvId, 'persistent_continue_nudge', { turn: wireTurnId, toolRounds, reason: es.reason })
            payload.messages.push({ role: 'assistant', content: roundText })
            payload.messages.push({ role: 'user', content: es.tip })
            continue
          }
        }
        // CU 防早停：桌面任务已执行过工具但模型只输出「让我先查看/接下来我…」等中间计划旁白就结束回合时，
        // 推它继续调用工具完成剩余目标（仅 CU 上下文生效，最多 2 次，普通问答不受影响）
        if (cuTurnActive && prevRoundHadTools && cuStallNudges < 2
          && /(让我|接下来|下面我|我需要|先查看|先等待|先确认|然后进行|继续执行)/.test(roundText)
          && !/(已完成|已发送|已打开并|任务完成|无法完成|需要你手动)/.test(roundText)) {
          cuStallNudges += 1
          payload.messages.push({
            role: 'user',
            content: '（系统提示：桌面任务尚未全部完成，不要只描述下一步计划或提前结束回合。请立即继续调用 cu_desktop 工具执行剩余操作；若界面刚弹出搜索框/下拉菜单，直接 type 输入目标名称并选择。全部完成后再汇报结果。）',
          })
          pushEvent({ status: 'turn_reset', reset: true })
          pushEvent({ status: 'cu_stall_nudge' })
          continue
        }
        // 非 RT 成果证据闸门：桌面文件/消息发送任务模型口头宣布成功、但没有任何已核验工具背书时，
        // 用主模型自己（关思考轻量判，故障再回退视觉备选）看最新画面独立核验；判未达成拦回续做，核验失败/超限如实交付绝不替模型撒谎。
        let outcomeFinalOverride = ''
        if (cuTurnActive && !isCuFreeMode() && !task.cancelled && !forcedFinal && !cuVerifiedSendSeen && claimsDoneSuccess(roundText) && isFileOrSendGoal(lastUserTextForCu)) {
          const vShot = await handleDesktopTool({ action: 'screenshot', compare: false }, convId, toolCtx, pushEvent, thinkLevel).catch(() => null)
          if (vShot?.fence_frame) (toolCtx as any).cuFenceFrame = vShot.fence_frame
          const vUrl = vShot?.model_images?.slice(-1)[0]?.url || ''
          if (vUrl) {
            const v = await runOutcomeEvidenceCheck(
              { ...(toolCtx?.cfgStore ? { cfgStore: toolCtx.cfgStore } : {}), ...(usedModel && !isRealtimeModelName(usedModel) ? { model: usedModel } : {}) },
              buildOutcomeVerifyQuestion(lastUserTextForCu, roundText),
              vUrl,
            )
            if (v.hold && cuOutcomeGateNudges < 2) {
              cuOutcomeGateNudges += 1
              pushEvent({ status: 'commentary', text: roundText })
              pushEvent({ status: 'cu_outcome_gate', reason: v.reason, nudge: cuOutcomeGateNudges })
              payload.messages.push({
                role: 'user',
                content: `（系统画面核验未通过：独立画面判定认为目标文件/消息尚未出现在消息区已发送位置${v.reason ? `（判据：${v.reason}）` : ''}。不要凭按键已发出就声称已发送——请继续调用 cu_desktop 完成真实发送（文件还在输入框附件预览就按回车/点发送，没看到文件卡片就重新确认输入框聚焦并重新粘贴；找不到路径先 find_file），确认最新画面里出现目标气泡后再汇报。）`,
              })
              continue
            }
            if (!v.verified) {
              cuOutcomeOverridden = true
              outcomeFinalOverride = `已执行了桌面操作，但画面核验未能确认文件/消息已经出现在聊天记录的已发送位置${v.error ? `（核验器提示：${v.error.slice(0, 50)}）` : (v.reason ? `（画面判据：${v.reason.slice(0, 50)}）` : '')}，所以我不能断言已经发送成功。请你瞄一眼当前窗口确认；如果没发出去，回复「继续」我接着处理。`
            }
          }
        }
        notifyBgAsyncOnce()
        flushCommentary()
        if (outcomeFinalOverride) {
          pushEvent({ status: 'commentary', text: roundText })
          pushEvent({ delta: outcomeFinalOverride })
          finalAnswerText = outcomeFinalOverride
        } else {
          finalAnswerText = roundText
        }
        if (forcedFinal) {
          turnStatus = 'limit'
          // 强制收尾事实核验脚注：未通过或未跑验证时附在交付末尾，防模型口头“通过”误导用户/审阅者
          if (modifiedFiles.length || lastVerifyRound < 0) {
            const stTxt = lastVerifyRound >= lastWriteRound && lastWriteRound >= 0 && lastVerifyOk === true ? '' : lastVerifyRound >= lastWriteRound && lastWriteRound >= 0 && lastVerifyOk === false
              ? `最近一次验证命令退出码非 0（未通过，第 ${lastVerifyRound} 轮）`
              : '改动后尚未运行测试/构建验证命令'
            if (stTxt && detectVerifyClaims(finalAnswerText).length > 0 && !finalAnswerText.includes('[系统核验：实际验证状态]')) {
              const note = `\n\n[系统核验：实际验证状态] ${stTxt}，请以本行与上方命令退出码为准。`
              finalAnswerText += note
              pushEvent({ delta: note })
            }
          }
        }
        break
      }
      // 收尾轮里模型如果仍硬要调工具，绝不执行工具；先给最多 2 次纯文本催促（并物理摘除 sendPayload.tools），
      // 仍不听话就把模型已写出的正文与本地交接说明拼接交付（turn_reset 防重复），绝不交空回答或丢掉已写好的总结。
      if (forcedFinal) {
        if (toolCalls.length > 0 && forcedFinalTextRetries < 2 && !cuTurnActive) {
          forcedFinalTextRetries += 1
          forcedFinalDropTools = true
          for (const k of THINKING_KEYS) delete payload[k]
          payload.messages.push({
            role: 'user',
            content: '（系统提示：这是收尾轮，工具已禁用，请不要再调用任何工具；请直接给出完整交付说明（已完成什么、产物路径、验证结果如何），仍有未修完/未复检的问题如实列出（不要写成已解决），可提示回「继续」。）',
          })
          flushCommentary()
          pushEvent({ status: 'turn_reset', reset: true })
          continue
        }
        flushCommentary()
        const notice = buildForcedFinalFallback()
        const combined = roundText.trim() ? `${roundText.trim()}\n\n${notice.replace(/^\s+/, '')}` : notice
        if (roundText.trim()) pushEvent({ status: 'turn_reset', reset: true })
        pushEvent({ delta: combined })
        finalAnswerText = combined
        turnStatus = 'limit'
        break
      }
      // 工具轮里的过渡旁白（「我先读取源代码…」「开始修复…」）不混进最终回答：
      // 前端把它从正文尾部摘下，归档到操作时间线的「过程说明」。
      // 但若本轮发起了后台任务，这段文字改为正文先出（Kimi Code：先答正文，后台继续转）。
      pendingCommentary = toolPreambleFlushed && roundText.startsWith(toolPreambleFlushed)
        ? roundText.slice(toolPreambleFlushed.length).trim()
        : roundText.trim()
      // CU 工具轮的旁白必须在工具执行前先归档：若等工具跑完才撤回，前端工具事件的 tl 会记到旁白长度上，
      // 撤回后旧 tl 就会把最终正文切碎、穿插进工具列表；同时旁白时间戳也错误地排在它所引导的工具之后。
      if (cuTurnActive || toolCalls.some((c) => c.name === 'cu_desktop')) flushCommentary()

      const assistantToolMsg: Cfg = {
        role: 'assistant',
        content: roundText || null,
        tool_calls: toolCalls.map((t) => ({
          id: t.id,
          type: 'function',
          function: { name: t.name, arguments: JSON.stringify(t.args || {}) },
        })),
      }
      if (roundReasoning.trim() && toolCalls[0]?.id) turnAssistantReasoning.set(String(toolCalls[0].id), roundReasoning)
      payload.messages.push(assistantToolMsg)

      const executeCallInner = async (rawCall: any, callIndex = -1, runCtx?: Parameters<typeof runTool>[2]): Promise<Cfg> => {
        if (rawCall?.argInvalid) {
          return {
            ok: false,
            summary: `参数超长被截断，${rawCall.name} 未执行`,
            for_model: `工具 ${rawCall.name} 的参数 JSON 未完整闭合（通常是一次性写入文件过大、输出达到 max_tokens 上限被截断），本次已在本地拦截，文件未被改动。请直接继续完成：不要重复一次输出超大全文，先写文件主体再用 ws_edit_file 小块局部补齐（或大文件分段续写小块），确保每次工具调用的 JSON 参数在单次输出预算内完整闭合。`,
            label: '工作区 › 参数被截断未执行',
          }
        }
        const execBody = runCtx?.body || body
        const officeGate = officeToolGate(execBody, String(rawCall?.name || ''), rawCall?.args || {})
        if (!officeGate.ok) {
          return { ok: false, summary: '角色权限拦截', for_model: officeGate.reason }
        }
        if (activeAgent && applyAgentTools(activeAgent, [{ function: { name: String(rawCall.name || '') } }]).length === 0) {
          return { ok: false, quiet: true, summary: 'Agent 工具白名单拦截', for_model: `当前自定义 Agent（${activeAgent.name}）的工具白名单未允许 ${String(rawCall.name || '')}，本次未执行。` }
        }
        // hooks: pre_tool —— 可阻断、可改写工具入参
        let call = rawCall
        try {
          const pre = await runHooksAsync(cfg, 'pre_tool', call.name, { args: call.args || {}, conv_id: convId })
          if (pre.block) return { ok: false, summary: 'Hook 拦截', for_model: `本次 ${call.name} 被 hook 拦截：${pre.reason || '未提供原因'}。请改用其它方式。` }
          if (Object.keys(pre.args || {}).length) call = { ...call, args: { ...(call.args || {}), ...pre.args } }
        } catch { /* fail-open */ }
        const gate = allows({ ...cfg, perm_mode: officePermMode(execBody) || permMode(cfg) }, call.name)
        if (!gate.ok || (execBody._plan_active && (!READ_ONLY_TOOLS.has(call.name) || (call.name === 'ws_git' && /commit/i.test(String(call.args?.action || '')))))) {
          return {
            ok: false,
            summary: gate.ok ? '计划模式已拦截写操作' : '权限已拦截',
            for_model: !gate.ok ? gate.reason : `当前处于计划模式（只读），${call.name} 不会执行。请先用只读工具摸清工程并调用 ws_plan 提交计划，等用户批准后再执行。`,
          }
        }
        pushEvent({
          tool_start: {
            id: String(call.id || ''),
            name: call.name,
            summary: String(call.args?.path || call.args?.command || call.args?.query || call.args?.pattern || '').slice(0, 180),
            // 命令开始执行时下发完整命令文本（summary 只截前 180 字，长命令执行阶段不能一直显示半截 prep.tail）
            ...(call.name === 'ws_run_command' ? { cmd: String(call.args?.command || '').slice(0, 20000) } : {}),
            path: typeof call.args?.path === 'string' ? call.args.path : undefined,
            ts: Date.now(),
          },
        })
        // 检索硬上限：超了就短路（quiet 不进时间线），并把「别搜了，直接答」写进 for_model。
        if (SEARCH_TOOL_NAMES.has(call.name)) {
          searchCallsThisTurn++
          const searchCap = searchCallsLimitForPolicy(turnPolicy)
          if (searchCallsThisTurn > searchCap) {
            return {
              ok: false,
              quiet: true,
              summary: '本轮检索已达上限',
              for_model: `本轮联网检索已达上限（${searchCap} 次）。不要再换词重搜或重复调用本工具——重复调用只会继续被拦截并额外消耗一整轮模型请求。请直接基于已获得的资料与本地已下载素材推进实现/作答；如信息仍不足，在最终回答里如实说明缺什么。`,
            }
          }
        }
        if (call.name === 'ws_read_media' && !modelCanSee(cfg, usedModel, String(chatCfg.id || pid || ''))) {
          return {
            ok: false,
            summary: '当前模型不支持看图',
            for_model: `当前模型 ${usedModel} 不支持图片输入，无法查看 ${String(call.args?.path || '')}。请切换到支持视觉的模型后再读取图片。`,
          }
        }
        if (call.name === 'ws_wait_for') {
          const secs = Math.max(1, Math.min(90, Math.trunc(Number(call.args?.timeout) || 0)))
          if (!call.args?.timeout) return { ok: false, summary: '缺 timeout', for_model: 'ws_wait_for 必须传 timeout 秒数（上限 90）。' }
          const tid = String(call.args?.id || '').trim()
          const wasInjected = task.injectQueue.length
          const r = tid
            ? await waitBgTaskDone(tid, secs * 1000, () => task.injectQueue.length > wasInjected)
            : await waitAnyBgTaskDone(secs * 1000, () => task.injectQueue.length > wasInjected)
          const injected = task.injectQueue.length > wasInjected
          const running = listBtasks().filter((x) => !x.done)
          const finished = tid ? r === 'done' : !!r
          const summary = injected ? '等待被新消息打断' : finished ? '后台任务已结束' : r === 'timeout' ? '等待超时' : '没有可等待的任务'
          const detail = injected
            ? '用户在你等待期间发来了新消息，已提前结束等待；请先看注入的消息再决定下一步。'
            : finished
              ? `后台任务 ${tid || r} 已结束。结果会自动送回，也可用 ws_task_output 查完整输出。`
              : `等待 ${secs} 秒后仍未结束${running.length ? `，仍在运行：${running.map((x) => x.id).join(', ')}` : ''}。超时不是错误，可以继续做别的，结果稍后自动通知。`
          return { ok: true, summary, for_model: detail, label: '等待后台任务' }
        }
        if (call.name === 'ws_progress') {
          const title = String(call.args?.title || '').trim().slice(0, 80)
          const message = String(call.args?.message || '').trim().slice(0, 4000)
          if (!message) return { ok: false, summary: '进展为空', for_model: 'ws_progress 需要 message 参数。' }
          pushEvent({ progress: { id: call.id, title, message, ts: Date.now() } })
          traceEntries.push({ name: 'ws_progress', args: call.args || {}, result: `${title}：${message}`.slice(0, 300) })
          return { ok: true, summary: title || message.slice(0, 40), for_model: `进展已展示给用户：${title || message.slice(0, 40)}。继续当前任务。`, label: '进展播报' }
        }
        if (call.name === 'ask_choice') return handleAskChoice(call.args, convId, pushEvent)
        if (call.name === 'ws_browser') return handleBrowserTool(call.args, convId, pushEvent, { wsId: String(execBody.ws_id || ''), cfgStore: (runCtx || toolCtx).cfgStore })
        if (call.name === 'cu_desktop') {
          if (!cuTurnActive) {
            return { ok: false, quiet: true, summary: '普通对话未开启桌面操控', for_model: '当前是普通对话，用户未从 Skydive 入口发起桌面操控。禁止调用 cu_desktop 操作鼠标键盘或桌面软件；请直接用文字/代码/渲染内容回答用户，如需桌面操控请提示用户点击左下角 Skydive 图标。' }
          }
          const cuActName = String(call.args?.action || '').toLowerCase()
          if (isCuFreeMode() && ['wechat_send', 'send_message'].includes(cuActName)) {
            return { ok: false, summary: '纯模型模式不使用脚本发送技能', for_model: '当前为纯模型自主模式，不使用预设发送技能；请结合最新画面用 click/type/key/batch 基础动作自己完成这一步。' }
          }
          // 纯模型模式拦截慢速 tree 试探（实测 tree 中位耗时 ~5.3s 且纯视觉模型有附图可读，一次 tree 白烧一整轮模型请求）
          if (isCuFreeMode() && cuActName === 'tree' && modelCanSee(cfg, usedModel, String(chatCfg.id || pid || ''))) {
            cuLastActionWasWait = false
            return { ok: false, quiet: true, summary: '已省略慢速控件树读取', for_model: '当前为纯视觉模式，已省略慢速 tree 读取（一次要好几秒）。请直接根据已附的最新画面按图内像素 click(relative=true) 操作；文字小密怕点串用 click(target="精确文字")，不要再调 tree 或 screenshot。' }
          }
          const ssr = callIndex >= 0 ? cuSingleRunners.get(callIndex) : undefined
          const sOut = ssr ? await ssr.finish(call.args) : null
          const sr = callIndex >= 0 ? cuStreamRunners.get(callIndex) : undefined
          const cuRes = sOut
            ? sOut.result
            : sr && sr.count > 0
              ? await sr.finish(call.args).then((out) => out ? finalizeStreamedCuBatch(out, toolCtx, String(convId || ''), callIndex >= 0 ? cuStreamFilmFrames.get(callIndex) || [] : []) : runCuToolWithFence(call.args))
              : await runCuToolWithFence(call.args)
          if (cuActName === 'wait' && cuRes?.ok !== false && cuLastActionWasWait) {
            cuRes.for_model = `${String(cuRes.for_model || '')}\n已连续两次调 wait 空等画面稳定；若目标元素已在最新画面里出现，请立即直接执行下一步动作，不要再调 wait。`
          }
          cuLastActionWasWait = cuActName === 'wait'
          const handledByStream = !!sOut || !!(sr && sr.count > 0)
          if (!handledByStream && cuRes && Array.isArray(call.args?.steps) && call.args.steps.length > 1 && typeof cuRes.executed_steps === 'number') {
            cuStepCount += Math.max(0, cuRes.executed_steps - 1)
          }
          if (cuRes?.fence_frame) (toolCtx as any).cuFenceFrame = cuRes.fence_frame
          if (cuRes?.ok !== false && !cuRes?.interrupted && isComputerUseDangerous(call.args, String(toolCtx?.cfgStore?.dataDir || ''))) {
            lastCuWriteOk = true
            lastCuWriteSummary = `${lastCuWriteSummary}\n${String(cuRes?.summary || '')} ${String(cuRes?.for_model || '').slice(0, 400)}`
          }
          if (cuRes?.ok !== false && !cuRes?.interrupted && cuRes?.verified === true) {
            verifiedCuReply = String(cuRes.reply || cuRes.summary || '桌面操作已完成并核对到结果。')
            cuVerifiedSendSeen = true
          }
          if (cuRes?.ok !== false && !cuRes?.interrupted) {
            const cuAct = String(call.args?.action || '').toLowerCase()
            if (cuAct === 'type') {
              lastCuTypeAt = Date.now()
              if ((call.args as any)?.enter) submittedByEnterThisRound = true
            } else if (cuAct === 'key' && /enter|return/i.test(String(call.args?.keys || '')) && lastCuTypeAt > 0 && Date.now() - lastCuTypeAt < 20_000) {
              submittedByEnterThisRound = true
            }
          }
          return cuRes
        }
        if (call.name === 'ws_write_file' || call.name === 'ws_edit_file') {
          const isAppendWrite = call.name === 'ws_write_file' && (call.args?.append === true || String(call.args?.append || '').toLowerCase() === 'true')
          if (call.name === 'ws_write_file' && !isAppendWrite) {
            const relNorm = String(call.args?.path || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
            if (relNorm) {
              let preChars = preWriteChars.get(relNorm)
              if (preChars == null) {
                preChars = 0
                try {
                  const wrow = wsGet(stores.sessions, String(execBody.ws_id || ''))
                  const tpath = wrow ? wsResolve(wrow, String(call.args?.path || '')).target : null
                  if (tpath && existsSync(tpath) && statSync(tpath).isFile()) preChars = statSync(tpath).size
                } catch { preChars = 0 }
                preWriteChars.set(relNorm, preChars)
              }
              const decision = checkLargeFullRewrite({
                policy: turnPolicy,
                contentChars: String(call.args?.content || '').length,
                existedCharsBeforeTurn: preChars,
                alreadyFullWrittenThisTurn: fullWritePaths.has(relNorm),
                alreadyNudgedThisTurn: rewriteNudgedPaths.has(relNorm),
                userWantsFullFile: wantsExplicitFullFile(String(lastUserTextForCu || '')),
              })
              if (decision.block) {
                rewriteNudgedPaths.add(relNorm)
                return { ok: false, quiet: true, rewrite_guard: true, summary: '已拦截大文件整文件重写（建议局部 edit）', for_model: decision.reason, label: '工作区 › 改用局部编辑' }
              }
            }
          }
          const wr = await handleWriteTool(call.name, call.args, convId, runCtx || toolCtx, pushEvent)
          if (call.name === 'ws_write_file' && !isAppendWrite && wr?.ok !== false) {
            const relNorm = String(call.args?.path || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
            if (relNorm) fullWritePaths.add(relNorm)
          }
          return wr
        }
        if (call.name === 'ws_run_command') return handleRunCommand(call.args, convId, runCtx || toolCtx, pushEvent)
        if (call.name.startsWith('mcp__')) {
          const mapped = resolveMcpToolTarget(call.name)
          const parsed: { server: string; tool: string } | null = parseMcpToolName(call.name)
          const targetServerName = String(mapped?.serverName || parsed?.server || '')
          const realToolName = String(mapped?.toolName || parsed?.tool || '')
          const srv = targetServerName
            ? (cfg.mcp_servers || []).find((x: any) => x.name === targetServerName || (!mapped && mcpSafeServerName(x.name) === targetServerName))
            : null
          if (!srv || !realToolName) return { ok: false, summary: 'MCP 服务器不存在', for_model: `找不到 MCP 服务器 ${targetServerName}，请检查配置。` }
          try {
            const r: any = await callMcpTool(srv, realToolName, call.args || {})
            const textFull = (r.content || []).filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n')
            const text = textFull.slice(0, 6000) // 模型侧上限不动
            return {
              ok: !r.isError,
              summary: `MCP ${targetServerName} › ${realToolName}`,
              for_model: text || JSON.stringify(r).slice(0, 4000),
              detail: {
                t: 'reqres',
                title: `${targetServerName} › ${realToolName}`,
                ok: !r.isError,
                req: JSON.stringify(call.args || {}, null, 2).slice(0, TOOL_REQ_DETAIL_MAX),
                res: textFull || JSON.stringify(r, null, 2), // UI 明细全量：不进模型上下文
              },
            }
          } catch (e: any) {
            return {
              ok: false,
              summary: 'MCP 调用失败',
              for_model: `MCP 调用失败：${String(e?.message || e).slice(0, 300)}`,
              detail: { t: 'reqres', title: `${targetServerName} › ${realToolName}`, ok: false, req: JSON.stringify(call.args || {}, null, 2).slice(0, TOOL_REQ_DETAIL_MAX), res: String(e?.message || e).slice(0, 2000) },
            }
          }
        }
        return runTool(call.name, call.args, runCtx || toolCtx)
      }
      // Kimi Code 式工具执行外层包装：wire 幂等去重（同一 tool_call_id 重放直接复用结果不重复执行）+
      // 通用 ToolLoopGuard（重复指纹/ping-pong/窗口高频，首次软提醒、连击硬拦截）+ NoGainGuard（同结果零增益）。
      const executeCall = async (rawCall: any, callIndex = -1, runCtx?: Parameters<typeof runTool>[2]): Promise<Cfg> => {
        const name = String(rawCall?.name || '')
        const callId = String(rawCall?.id || '')
        if (callId && wireDataDir && wireConvId) {
          const prev = lookupWireToolResult(wireDataDir, wireConvId, callId, wireTurnId)
          if (prev) {
            return {
              ok: prev.ok, summary: prev.summary, for_model: `${prev.for_model}\n（幂等恢复：该 tool_call_id 在 wire 日志中已有执行结果，本次未重复执行副作用动作）`,
              label: prev.name || name, _wireReplay: true,
            }
          }
        }

        let loopSoftHint = ''
        if (name !== 'cu_desktop' && name !== 'ask_choice') {
          const argsKey = `${toolSignature(name, rawCall?.args || {})}@gen${turnWorldGen}#${lastToolImgSig.get(name) || ''}`
          if (toolLoopGuard.feed(name, argsKey)) {
            toolLoopStrikes += 1
            if (toolLoopStrikes >= 2) {
              pushEvent({ status: 'tool_loop', reason: 'repeat_guard', summary: `已拦截重复工具调用 ${name}` })
              const blocked = {
                ok: false, quiet: true, loop_blocked: true,
                summary: '重复工具调用已拦截（未执行）',
                for_model: `防循环硬拦截：在文件与画面均未变化的情况下反复以相同参数调用 ${name} 或周期振荡，本次未执行。请改变输入条件、修改代码或基于已有结果推进。`,
              }
              if (callId && wireDataDir && wireConvId) recordWireToolResult(wireDataDir, wireConvId, callId, { name, ok: false, summary: blocked.summary, for_model: blocked.for_model }, wireTurnId)
              return blocked
            }
            loopSoftHint = `\n（防循环提醒：在文件与画面未变化的情况下检测到重复调用 ${name}。本次仍放行；若环境没变，继续原样重复收益不大。）`
          } else {
            toolLoopStrikes = Math.max(0, toolLoopStrikes - 1)
          }
        }

        let r = await executeCallInner(rawCall, callIndex, runCtx)
        const imgUrls: string[] = Array.isArray(r.model_images)
          ? r.model_images.map((im: any) => String(im?.url || '')).filter(Boolean)
          : []
        const curImgSig = imgUrls.length
          ? createHash('md5').update(imgUrls.join('|')).digest('hex')
          : ''
        if (curImgSig) lastToolImgSig.set(name, curImgSig)
        if (isWriteTool(name) && (r.ok !== false || !!r.syntax_error)) turnWorldGen += 1
        else if (name === 'ws_batch' && r.ok !== false) turnWorldGen += 1
        else if (name === 'ws_run_command' && Array.isArray(r.changedFiles) && r.changedFiles.length) turnWorldGen += 1

        let forModel = String(r.for_model ?? r.summary ?? '')
        if (loopSoftHint) forModel += loopSoftHint

        if (name !== 'cu_desktop') {
          const resText = String(r.for_model ?? r.summary ?? '')
          let ng = noGainGuards.get(name)
          if (!ng) { ng = new NoGainGuard(3); noGainGuards.set(name, ng) }
          // 图像工具把图像指纹一起喂入：画面不同但 DOM 文字相同的截图绝不能判为“零信息增益”
          if (ng.feed(curImgSig ? `${resText}\n#img:${curImgSig}` : resText, resText.length + curImgSig.length)) {
            roundNoGainHits += 1
            forModel += `\n（无信息增益提示：${name} 连续多次返回完全相同的文本与画面，原样重复不会产生新信息；如仍有改动可继续。）`
          }
        }
        if (forModel !== String(r.for_model ?? r.summary ?? '')) r = { ...r, for_model: forModel }

        if (callId && wireDataDir && wireConvId) {
          recordWireToolResult(wireDataDir, wireConvId, callId, {
            name,
            ok: r.ok !== false,
            summary: String(r.summary || '').slice(0, 300),
            for_model: String(r.for_model || r.summary || '').slice(0, 4000),
          }, wireTurnId)
        }
        return r
      }
      // 子代理内部工具复用主循环完整权限、确认闸门与 pre/post hooks（tools.ts 通过该回调调用）
      ;(toolCtx as any).execAgentTool = async (name: string, args: Cfg, ruleScope?: string, subAgentCtx?: any) => {
        const subRunCtx = {
          ...toolCtx,
          ...(subAgentCtx || {}),
          ruleScope: ruleScope || subAgentCtx?.ruleScope || toolCtx.ruleScope,
          body: subAgentCtx?.body || toolCtx.body,
          readState: subAgentCtx?.readState || {},
        }
        const r = await executeCall({ id: `sub_${randomBytes(4).toString('hex')}`, name, args }, -1, subRunCtx)
        try {
          const post = await runHooksAsync(cfg, 'post_tool', name, { args, result: String(r.for_model || r.summary || '').slice(0, 60_000), conv_id: convId })
          if (Object.keys(post.replace || {}).length) return { ...r, ...post.replace }
        } catch { /* fail-open */ }
        return r
      }
      roundNoGainHits = 0
      const prepared = new Map<number, Cfg>()
      if (independentToolBatch(toolCalls, cfg)) {
        const settled = await Promise.all(toolCalls.map(async (call, index) => ({ index, result: await executeCall(call, index) })))
        for (const item of settled) prepared.set(item.index, item.result)
      }

      let roundProgress = false
      let roundDupReadCount = 0
      let roundScratchWriteCount = 0
      let roundChurnWriteCount = 0
      let lastCuWriteOk = false
      let lastCuWriteSummary = ''
      let verifiedCuReply = ''
      let submittedByEnterThisRound = false
      const roundImages: Array<{ url: string; path?: string; coord?: string }> = []
      let roundCuProgress = false
      for (let callIndex = 0; callIndex < toolCalls.length; callIndex++) {
        if (task.cancelled) break
        const call = toolCalls[callIndex]!
        if (cuTakeoverStopText) {
          payload.messages.push({ role: 'tool', tool_call_id: call.id, content: '（已因用户接管键鼠暂停，本次调用未执行）' })
          continue
        }
        let result = prepared.get(callIndex) || await executeCall(call, callIndex)
        // hooks: post_tool —— 可替换工具结果（updatedToolOutput），模型看到的是替换后的内容
        try {
          const post = await runHooksAsync(cfg, 'post_tool', call.name, { args: call.args || {}, result: String(result.for_model || result.summary || '').slice(0, 60_000), conv_id: convId })
          if (Object.keys(post.replace || {}).length) result = { ...result, ...post.replace }
        } catch { /* fail-open */ }
        // ws_tool_search 命中的扩展工具：把完整 schema 激活进后续轮次的 tools（渐进披露下半程）
        if (Array.isArray(result.activated_tools) && Array.isArray(payload.tools)) {
          const have = new Set(payload.tools.map((t: any) => t?.function?.name))
          for (const n of result.activated_tools) {
            const nameStr = String(n)
            if (have.has(nameStr)) continue
            const fullSpec = fullToolSpec(nameStr) || chatMcpSpecs.find((t: any) => t?.function?.name === nameStr)
            if (fullSpec && (!body._plan_active || READ_ONLY_TOOLS.has(fullSpec.function.name)) && officeToolGate(body, nameStr, {}).ok && (!activeAgent || applyAgentTools(activeAgent, [fullSpec]).length > 0)) {
              payload.tools.push(fullSpec)
              have.add(nameStr)
              activatedToolNames.add(nameStr)
              while (activatedToolNames.size > 32) activatedToolNames.delete(activatedToolNames.values().next().value as string)
            }
          }
        }
        if (result.ok !== false && Array.isArray(result.model_images) && result.model_images.length) {
          if (modelCanSee(cfg, usedModel, String(chatCfg.id || pid || ''))) {
            for (const img of result.model_images) {
              if (img?.url) roundImages.push({ url: String(img.url), path: img.path ? String(img.path) : undefined, coord: img.coord ? String(img.coord) : undefined })
            }
          } else if (call.name === 'cu_desktop') {
            result.for_model = `${result.for_model || ''}\n（注：当前模型 ${usedModel} 不支持图片输入，已省略画面图片；请优先用 tree / read_text 获取界面文字与控件坐标。）`
          } else {
            result.for_model = `${result.for_model || ''}\n（注：当前模型 ${usedModel} 不支持图片输入，已省略附图；请改用 action=eval/status 读取 DOM、画布或场景数据验证结果。）`
          }
        }
        // show_widget 硬拦截：用户没明确要图就不下发卡片（对齐 Python 的行为）
        if (call.name === 'show_widget' && result.widget) {
          const msgs: any[] = Array.isArray(body.messages) ? body.messages : []
          const lastUser = [...msgs].reverse().find((m: any) => m?.role === 'user')
          const userText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '')
          if (!wantsVisual(userText)) {
            result = { summary: '用户没要图，卡片已拦截', for_model: '用户这次没有明确要求可视化，不要用 show_widget；直接用文字把答案讲清楚。', ok: false }
          }
        }
        // 长任务状态追踪：写盘成功记文件与轮次；跑过构建/测试/语法检查记验证轮次。
        if ((result.ok !== false || result.syntax_error) && isWriteTool(call.name)) {
          const paths = [call.args?.path, ...(Array.isArray(call.args?.paths) ? call.args.paths : [])].filter((x) => typeof x === 'string' && x.trim())
          for (const p of paths) {
            if (!modifiedSet.has(p)) {
              modifiedSet.add(p)
              modifiedFiles.push(p)
            }
          }
          // 只有改动代码/配置才要求重新验证；写完代码后再补 README/REPORT 不应作废已跑绿的测试
          if (!paths.length || paths.some((p) => !isDocOnlyPath(p))) {
            lastWriteRound = toolRounds
            lastVerifyOk = null
            verifyKinds.clear()
            lastWriteTs = Date.now()
            const htmlRel = paths.find((p) => /\.html?$/i.test(String(p)))
            markPreviewDirty(convId, htmlRel ? String(htmlRel).replace(/\\/g, '/') : undefined)
          }
        }
        if (call.name === 'ws_run_command') {
          const tid = String(result.bg_task_id || '')
          const shellChanged: string[] = Array.isArray((result as any).changedFiles) ? (result as any).changedFiles.map(String) : []
          if (shellChanged.length && result.scope_rolled_back === undefined) {
            let nonDocShellChange = false
            for (const p of shellChanged) {
              if (!modifiedSet.has(p)) { modifiedSet.add(p); modifiedFiles.push(p) }
              if (!isDocOnlyPath(p)) nonDocShellChange = true
            }
            if (nonDocShellChange) {
              lastWriteRound = toolRounds
              lastVerifyOk = null
              verifyKinds.clear()
              lastWriteTs = Date.now()
            }
            markPreviewDirty(convId)
          }
          if (tid && result.running) {
            // 登记待回收：进程超时转后台后不杀，正文先出，回收完成再自动续跑
            if (!bgAsyncIds.includes(tid)) bgAsyncIds.push(tid)
          } else {
            const vk = verifyCommandKind(String(call.args?.command || ''))
            if (vk && typeof result.exit === 'number') {
              lastVerifyRound = toolRounds
              lastVerifyOk = result.exit === 0
              verifyKinds.add(vk)
            }
            const cmdStr = String(call.args?.command || '')
            if (result.exit === 0 && /(?:^|[\s;&|])(copy|xcopy|robocopy|move|mv|cp|mkdir|ren|touch|Set-Content|Out-File|New-Item)\b|>>?/i.test(cmdStr)) markPreviewDirty(convId)
          }
        }
        // 进展信号按「结果内容是否真新」判定：写 tmp 切片文件、换文件名/微调行号重读同一内容、写回同内容旧版本都不算进展。
        if (call.name === 'ws_write_file') {
          if (result.ok !== false) {
            const relP = String(call.args?.path || '')
            const cHash = hashText(String(call.args?.content || ''))
            let hashes = turnFileWriteHashes.get(relP)
            if (!hashes) { hashes = new Set(); turnFileWriteHashes.set(relP, hashes) }
            const dupContent = hashes.has(cHash)
            hashes.add(cHash)
            if (!isScratchWritePath(relP) && !dupContent) roundProgress = true
            else if (isScratchWritePath(relP)) roundScratchWriteCount++
            else roundChurnWriteCount++
          }
        } else if (PROGRESS_TOOLS.has(call.name) && result.ok !== false) {
          roundProgress = true
        } else if (call.name === 'ws_git' && /commit/i.test(String((call.args || {}).action || ''))) {
          roundProgress = true
        } else if (call.name === 'ws_run_command') {
          const cmdText = String(call.args?.command || call.args?.cmd || '')
          const out = String(result.output ?? result.for_model ?? '').trim()
          const prevCmdOut = lastCmdOutput
          lastCmdOutput = out || lastCmdOutput
          if (result.ok !== false && isScratchShellWrite(cmdText)) {
            roundScratchWriteCount++
          } else if (result.ok !== false && isFileSliceShellCommand(cmdText)) {
            const lines = out.split(/\r?\n/).map((l: string) => l.trim()).filter(Boolean)
            if (lines.length && isNovelReadProgress(lines, turnSeenLineHashes)) roundProgress = true
            else roundDupReadCount++
          } else if (result.ok !== false && (result as any).scope_rolled_back === undefined && Array.isArray((result as any).changedFiles) && (result as any).changedFiles.length) {
            roundProgress = true
          } else if (out && out !== prevCmdOut) {
            // 失败命令但产出了新输出（如新的编译/测试报错行）也是诊断推进，不能按零进展把正常调试逼进熔断
            roundProgress = true
          }
        } else if (call.name === 'ws_preview' || call.name === 'ws_browser') {
          // 开关预览/查状态本身不是实质推进：同一地址重复打开、同内容状态重复查询不再重置无进展计数
          if (result.ok !== false) {
            const keyP = call.name === 'ws_preview'
              ? 'pv:' + String((call.args || {}).url || '') + '|' + String(result.summary || '')
              : 'bw:' + hashText(String(result.for_model || ''))
            if (!turnSeenOutcomeHashes.has(keyP)) { turnSeenOutcomeHashes.add(keyP); roundProgress = true }
            else roundDupReadCount++
          }
        } else if (call.name === 'ws_read_file') {
          if (result.ok !== false) {
            if (isNovelReadProgress(extractReadContentLines(String(result.for_model || '')), turnSeenLineHashes)) roundProgress = true
            else roundDupReadCount++
          }
        } else if (call.name === 'ws_grep' || call.name === 'ws_glob' || call.name === 'ws_list_dir' || call.name === 'ws_batch') {
          if (result.ok !== false) {
            const oh = hashText(String(result.for_model || result.summary || ''))
            if (!turnSeenOutcomeHashes.has(oh)) {
              turnSeenOutcomeHashes.add(oh)
              roundProgress = true
            } else roundDupReadCount++
          }
        }
        if (call.name === 'ws_preview' && result.ok !== false) visualPreviewUsed = true
        if (call.name === 'ws_browser' && result.ok !== false) lastVisualBrowserRound = toolRounds
        if (call.name === 'ws_browser' && Array.isArray(result.page_errors)) {
          lastVisualPageErrors = result.page_errors.map((x: unknown) => String(x)).filter(Boolean).slice(0, 10)
          lastVisualErrorTs = lastVisualPageErrors.length ? Date.now() : 0
        }
        // 视觉自检拿到与上一张不同的新画面也是有效信息推进，不因截图参数相同误判为原地打转
        if (result.ok !== false && Array.isArray(result.model_images) && result.model_images.length) {
          if (call.name === 'ws_browser' || call.name === 'ws_read_media') {
            lastVisualVerifyTs = Date.now()
            lastVerifyRound = toolRounds
            lastVerifyOk = true
            verifyKinds.add('check')
            if (call.name === 'ws_browser') visualScreenshotCount += 1
          }
          const fsig = createHash('md5').update(String(result.model_images[result.model_images.length - 1]?.url || '')).digest('hex')
          const isPureScreenshot = call.name === 'ws_browser' && String(call.args?.action || 'screenshot').toLowerCase() === 'screenshot'
          // 动画自转时每张截图 md5 都不同：纯看截图不算实质进展，避免模型光盯着画面空转绕过无进展熔断；有编辑/代码执行仍正常算推进
          if (fsig && fsig !== lastProgressImgSig && !isPureScreenshot) {
            lastProgressImgSig = fsig
            roundProgress = true
          }
        }
        const shotActName = String(call.args?.action || '').toLowerCase()
        const wantUiImgs = call.name === 'ws_read_media'
          || call.name === 'ws_browser'
          || (call.name === 'cu_desktop' && ['screenshot', 'view', 'preview'].includes(shotActName))
        const uiToolImages = wantUiImgs ? persistToolImagesForUi(wireDataDir, result, 4) : []
        const doneEv: Cfg = {
          id: String(call.id || ''),
          path: typeof call.args?.path === 'string' ? call.args.path : undefined,
          ok: result.ok !== false,
          name: call.name,
          label: result.label || '',
          status: 'done',
          summary: result.summary || '',
          secs: result._secs,
          images: call.name === 'generate_image' ? result.images : (uiToolImages.length ? uiToolImages : undefined),
          sources: result.sources,
        }
        // quiet：模型自己能恢复的内部小失败（工具搜索没命中、生图接口挂了、路径写错马上重试），
        // 不下发成红色错误行——for_model 已把恢复路径告诉模型，用户只看得到最终方案（对齐 Codex 的静默恢复）。
        if (result.quiet || result.summary === '路径无效') doneEv.quiet = true
        if (result.diff) doneEv.diff = result.diff
        if (Array.isArray((result as any).changedFiles) && (result as any).changedFiles.length) doneEv.changedFiles = (result as any).changedFiles
        if ((result as any).syntax_error) doneEv.syntax_error = (result as any).syntax_error
        if (result.detail) doneEv.detail = result.detail
        if (result.cmd !== undefined) {
          doneEv.cmd = result.cmd
          doneEv.output = capUiCommandOutput(result.output || '')
          doneEv.exit = result.exit
        }
        pushEvent({ tool: doneEv })
        if (result.preview) pushEvent({ preview: result.preview })
        if (result.todo) {
          pushEvent({ todo: result.todo })
          if (Array.isArray(result.todo)) {
            liveTodoItems = result.todo.filter((t: any) => t && !t.done).map((t: any) => String(t.text || '')).filter(Boolean).slice(0, 8)
          }
        }
        if (result.widget) pushEvent({ widget: result.widget })
        if (result.plan) pushEvent({ plan: result.plan })
        if (result.media) pushEvent({ media: result.media })
        if (result.browser) pushEvent({ browser: result.browser })
        try { recordWorkMemory(curWorkMem, call.name, call.args, result, toolRounds) } catch { /* 记忆记录失败不影响主流程 */ }
        try { traceEntries.push({ name: call.name, args: call.args, result: String(result.for_model ?? result.summary ?? '') }) } catch { /* ignore */ }
        const cuAnchor = cuTurnActive && call.name === 'cu_desktop'
          ? (isCuFreeMode()
            ? buildCuLedgerText(String(convId || ''))
            : buildCuProgressAnchor({ goal: lastUserTextForCu, stepCount: cuStepCount, windowLine: String(result.window_line || cuLastWindowLine || ''), recent: cuRecentSummaries }))
          : ''
        // ws_read_file 内部已按 READ_MAX_CHARS(12k) 沿行边界截断并给出准确 offset 续读提示；
        // 不能再被外层 5000 字 budgetToolResult 掐头去尾删掉代码中间段（曾逼模型用 node 切 tmp 文件取完整代码）。
        const rawToolContent = String(result.for_model ?? result.summary ?? '') + cuAnchor
        // 按需路径规则块完整移到 tool 消息最末尾，放在 budgetToolResult 之后避免掐头去尾截断规则正文
        const rcText = String((result as any).rules_context || '')
        const rcIdx = rcText ? rawToolContent.lastIndexOf(rcText) : -1
        const bodyOnlyText = rcIdx >= 0 ? rawToolContent.slice(0, rcIdx) + rawToolContent.slice(rcIdx + rcText.length) : rawToolContent
        const rulesTailText = rcIdx >= 0 ? rcText : ''
        payload.messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: call.name === 'ws_read_file'
            ? rawToolContent
            : call.name === 'use_skill'
              ? rawToolContent.slice(0, 32_000) // 技能允许 3 万字，旧 5000 字 budgetToolResult 会把技能中间流程截没
              : budgetToolResult(
                isCuFreeMode() && call.name === 'cu_desktop' ? freeCuToolResultText(result) + cuAnchor : bodyOnlyText,
                call.name === 'ws_browser' ? 7000 : call.name === 'ws_batch' ? 20_000 : call.name === 'ws_tool_search' ? 12_000 : undefined,
              ) + rulesTailText,
        })
        if (cuTurnActive && call.name === 'cu_desktop') {
          const ca = String(call.args?.action || '').toLowerCase()
          if (result?.interrupted === 'human_takeover') {
            cuTakeoverStopText = formatCuTakeoverPauseText(result, String(cuLastWindowLine || ''))
            continue
          }
          if (['screenshot', 'preview', 'windows', 'apps', 'displays', 'ping'].includes(ca)) { /* 纯看屏不算推进 */ }
          else if (result?.observe_changed === true || result?.fg_changed === true || result?.verified === true || (!!result?.window_line && String(result.window_line) !== roundStartWindowLine) || (ca === 'batch' && result?.ok !== false) || (ca === 'type' && result?.ok !== false) || (result?.ok !== false && result?.observe_changed !== false && !result?.loop_blocked && !result?.segment_paused)) {
            roundCuProgress = true
          }
        }
      }
      if (cuFatalLoopUserMessage) {
        flushCommentary()
        pushEvent({ delta: cuFatalLoopUserMessage })
        finalAnswerText = cuFatalLoopUserMessage
        turnStatus = 'limit'
        break
      }
      const imagesForNextRound = (isCuFreeMode() && cuTurnActive && roundImages.length > 2) ? roundImages.slice(-2) : roundImages
      if (imagesForNextRound.length) {
        payload.messages.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text: buildToolImagesText(imagesForNextRound, cuTurnActive),
            },
            ...imagesForNextRound.map((img) => ({ type: 'image_url', image_url: { url: img.url } })),
          ],
        })
      }
      if (cuTakeoverStopText) {
        // 人工接管本地收口：不再多发一轮 LLM 写长篇暂停报告，直接一句清晰说明收尾（已完成步骤与当前截图保留在历史供「继续」接续）
        flushCommentary()
        pushEvent({ delta: cuTakeoverStopText })
        finalAnswerText = cuTakeoverStopText
        turnStatus = 'stopped'
        break
      }
      // 技能自动沉淀：记录本轮工具序列，重复组合推一条「可保存为技能」建议（对齐 Python）
      skillTracker.record(String(convId), toolCalls.map((t) => t.name))
      const skillSug = skillTracker.popSuggestion()
      if (skillSug) pushEvent({ skill_suggest: skillSug })
      const onlyCuToolRound = cuTurnActive && toolCalls.length > 0 && toolCalls.every((c) => c.name === 'cu_desktop')
      // CU 专用工具轮不再按「坐标参数每次不同」算假进展（换几个像素点乱试曾让 noProgressRounds 永远归零、熔断失效）；只看真实画面/窗口推进
      if (onlyCuToolRound) roundProgress = roundCuProgress
      // 非进展轮在已有 tool 结果尾部追加纠偏提醒；临近熔断阈值时提前一轮明确警告（防模型被突然拔工具只能回继续）
      if (!onlyCuToolRound && !roundProgress) {
        const stallCapLocal = (cuTurnActive && isCuFreeMode()) ? Math.min(stallRounds, 4) : stallRounds
        const nextStallCount = noProgressRounds + 1
        const nearFuse = nextStallCount >= Math.max(2, stallCapLocal - 1)
        const dupHint = (roundDupReadCount > 0 || roundScratchWriteCount > 0 || roundChurnWriteCount > 0)
          ? '本轮重复读取了已给过的代码 / 写了临时切片文件 / 写回重复版本内容，未计为进展。'
          : '本轮工具执行失败或未带来新结果，未计为进展。'
        const guide = cuTurnActive
          ? (nearFuse ? `警告：已连续 ${nextStallCount} 轮无进展，再出现 1 轮无进展将强制停止全部工具并结束任务！请立即停止失败的截图/下载/环境探测；直接用已写入且语法可检查的文件整理最终交付说明，或在这一轮内执行一次确定能生效的小步修改。` : '请停止重复无效的尝试，直接基于已有信息修改或交付。')
          : (nearFuse
              ? `警告：已连续 ${nextStallCount} 轮没有任何新信息（纯无新信息死循环到达防熔断阈值才会停工具，正常有新报错/新输出的调试不会触发）。请立刻换思路破局：精读报错行对应的源码定位根因、缩小复现范围、用 ws_browser 看真实画面与 page_errors 报错，或派 ws_agent(kind="explore") 独立排查；基于新报错一次批量修多处，禁止换汤不换药地硬试同一方向。`
              : '请换一种方法继续推进目标（改参数范围/换定位工具/读报错对应源码），不要原样重发同一调用，也不要提前交半成品。')
        for (let mi = payload.messages.length - 1; mi >= 0; mi--) {
          const m = payload.messages[mi]
          if (m?.role === 'tool' && typeof m.content === 'string') {
            m.content += `\n（系统提醒：${dupHint}${guide}）`
            break
          }
        }
      }
      flushCommentary()
      notifyBgAsyncOnce()
      toolRounds += 1
      // 手动 type(enter=true) / 打字后紧跟回车已提交发送：先用快速视觉判定模型（cu_aux_model）小图核一次气泡，
      // 确认已出现在消息区即走 verifiedCuReply 直接交付结束，不再让主模型带全量上下文多跑一轮收尾（实测该收尾轮在蚂蚁上游卡 45s 首字超时误报 error）。
      if (cuTurnActive && !isCuFreeMode() && !forcedFinal && !verifiedCuReply && !cuVerifiedSendSeen && submittedByEnterThisRound && isFileOrSendGoal(lastUserTextForCu)) {
        try {
          let checkUrl = String(roundImages[roundImages.length - 1]?.url || '')
          if (!checkUrl) {
            const s = await handleDesktopTool({ action: 'screenshot', compare: false }, convId, toolCtx, pushEvent, thinkLevel).catch(() => null)
            checkUrl = String(s?.model_images?.slice(-1)[0]?.url || '')
          }
          if (checkUrl && toolCtx?.cfgStore) {
            const v = await cuDecide(toolCtx.cfgStore, {
              question: `用户原始要求：「${lastUserTextForCu.slice(0, 160)}」。刚刚执行了输入并按回车提交。请只依据这张最新屏幕画面核对：用户要发送的消息内容是否已经在聊天消息区的已发送气泡中出现（仍在底部输入框里或只是历史旧消息不算）？`,
              imageUrl: checkUrl, timeoutMs: 2000,
            })
            try {
              if (v.usage) stores.sessions.logUsage({ provider: v.provider || '', model: v.model || '', prompt: v.usage.prompt, completion: v.usage.completion, cached: v.usage.cached || 0, kind: 'cu_decide', status: v.error ? 'error' : 'ok' })
            } catch { /* 记账失败不影响 */ }
            if (isDecideConfirmed(v)) {
              verifiedCuReply = `已发送并核验到消息气泡（${String(v.reason || '').trim() || '最新消息已出现在会话消息区'}）。`
              cuVerifiedSendSeen = true
            }
          }
        } catch { /* 核验异常回落常规收尾流程 */ }
      }
      // 已核验即停：wechat_send / send_message 等技能已在本地核对到发送结果，直接交付，不再消耗一轮规划模型
      if (cuTurnActive && verifiedCuReply && !forcedFinal && toolCalls.every((c) => c.name === 'cu_desktop')) {
        flushCommentary()
        payload.messages.push({ role: 'assistant', content: verifiedCuReply })
        pushEvent({ delta: verifiedCuReply })
        finalAnswerText = verifiedCuReply
        turnStatus = 'done'
        break
      }
      // Freefall early_done 提前收尾：最多等 450ms（超时立即放行进入下一轮规划，不再每轮串行白等 1~4 秒判定模型往返）
      if (cuTurnActive && !isCuFreeMode() && lastCuWriteOk && roundImages.length > 0 && modelCanSee(cfg, usedModel, String(chatCfg.id || pid || '')) && !forcedFinal) {
        const early = await Promise.race([
          checkCuEarlyDone({
            cfgStore: toolCtx?.cfgStore,
            taskText: lastUserTextForCu,
            contextText: lastCuWriteSummary,
            imageUrl: roundImages[roundImages.length - 1]!.url,
            convId,
            logUsage: (entry) => { try { stores.sessions.logUsage(entry as any) } catch { /* 记账失败不影响主流程 */ } },
          }).catch(() => null),
          new Promise<null>((resolve) => { const t = setTimeout(() => resolve(null), 450); t.unref?.() }),
        ])
        if (early?.done) {
          const reply = `已完成：${early.reason || lastCuWriteSummary.trim().split('\n').pop() || '桌面操作已核对完成'}。`
          flushCommentary()
          payload.messages.push({ role: 'assistant', content: reply })
          pushEvent({ status: 'cu_early_done', reason: early.reason })
          pushEvent({ delta: reply })
          finalAnswerText = reply
          turnStatus = 'done'
          break
        }
      }
      // 每成功完成一轮工具，重置本轮的瞬时故障重试配额（长任务中不同轮次各自遇到 5xx/断流/429 都能自愈）
      retries5xxThisRound = 0
      stallWaited = false
      rlWaited = false
      // 每成功完成一轮工具，空正文/思考截断恢复配额随模型回复轮独立重置（此前仅 persistent 重置，非 persistent 整次任务只给一次，第二次截断直接报 empty_body）
      emptyReplyRetried = false
      emptyReplyBoostTried = false
      persistentStopNudges = 0
      if (!cuTurnActive) persistStallRetries = 0
      if (persistentLongTask) {
        ctxShrinks = 0
      }
      // 阶段进度提醒：非 persistent 到 15/30 轮引导模型验证收尾；persistent 每 25 轮同步一次 Task Board，提醒对齐目标但不催收尾。
      if (persistentLongTask) {
        if (toolRounds > 0 && toolRounds % 25 === 0) {
          const lastTool = [...payload.messages].reverse().find((m: any) => m?.role === 'tool')
          if (lastTool) lastTool.content = String(lastTool.content || '') + `\n\n${buildPersistentCheckpointMessage(buildLiveTaskBoard(), 'rounds')}`
        }
      } else {
        const nudge = buildProgressNudge(toolRounds, modifiedFiles, turnPolicy.progressNudges)
        if (nudge) {
          const lastTool = [...payload.messages].reverse().find((m: any) => m?.role === 'tool')
          if (lastTool) lastTool.content = String(lastTool.content || '') + nudge
        }
      }
      // 工具输出折叠：源码读写（ws_read_file 结果、ws_write_file/ws_edit_file 参数）是模型改代码的记忆，
      // 非 CU 任务绝不在窗口宽裕时掐头去尾（剪断后模型只能 grep 常量/重读，还会打断前缀缓存）。
      // 只有接近窗口触发线才折叠非代码类冗长输出，真正超预算再走整组收缩或 LLM 摘要。
      {
        const reqTokEst = estimateOpenAiRequestTokens(payload.messages, payload.tools)
        const deltaTokEst = lastPromptMsgCount > 0 && payload.messages.length > lastPromptMsgCount ? payload.messages.slice(lastPromptMsgCount).reduce((n: number, m: any) => n + messageTokens(m), 0) : 0
        const pressureTokNow = Math.max(reqTokEst, (lastPromptTokens || 0) + deltaTokEst)
        const pRsvOpt = body.compact_reserved_tokens ?? cfg.compact_reserved_tokens
        const maxTrigOpt = body.compact_max_trigger_tokens ?? cfg.compact_max_trigger_tokens
        const compactTriggerAt = computeCompactThresholds(ctxTokens, persistentLongTask
          ? { triggerRatio: body.compact_trigger_ratio ?? cfg.compact_trigger_ratio, reservedTokens: Math.max(Number(pRsvOpt) || 0, outReserve), maxTriggerTokens: maxTrigOpt }
          : { triggerRatio: body.compact_trigger_ratio ?? cfg.compact_trigger_ratio, reservedTokens: pRsvOpt, maxTriggerTokens: maxTrigOpt }).triggerAt
        const turnWindowBudget = persistentLongTask
          ? compactTriggerAt
          : Math.max(8000, Math.min(Math.floor((ctxTokens - outReserve) * 0.85), compactTriggerAt))
        const pressure = pressureTokNow / Math.max(1, turnWindowBudget)
        if (isCuFreeMode() && cuTurnActive) {
          foldStaleToolOutputs(payload.messages, 2, pressure > 0.6 ? 180 : 280)
          foldStaleToolCallArgs(payload.messages, 2, 1200)
          foldStaleToolImages(payload.messages, 1)
        } else {
          // 批次水位折叠（不每轮滑动改历史中段）：距上次折叠 ≥ intervalRounds 且压力超线才动一次（参数集中在 turnPolicy.fold）；
          // 折完一批后中间若干轮保持前缀字节不变，避免每轮删旧图/折旧输出把后半段 prompt cache 反复击穿。
          const fk = turnPolicy.fold
          const checkpointTick = toolRounds - lastFoldToolRound >= fk.intervalRounds && pressure > fk.pressure
          const urgent = pressure > fk.urgentPressure
          if (checkpointTick || urgent) {
            foldSupersededWriteArgs(payload.messages)
            if (pressure > Math.max(0, fk.urgentPressure - 0.03) || urgent) {
              foldStaleToolOutputs(payload.messages, Math.max(8, fk.keepTools - 4), 3000, { protectCodeReads: true })
              foldStaleToolCallArgs(payload.messages, Math.max(10, fk.keepArgs - 6), 12000, { protectWriteCode: true })
            } else {
              foldStaleToolOutputs(payload.messages, fk.keepTools, fk.keepChars, { protectCodeReads: true })
              foldStaleToolCallArgs(payload.messages, fk.keepArgs, fk.keepArgChars, { protectWriteCode: true })
            }
            foldStaleToolImages(payload.messages, pressure > 0.85 ? 2 : 4)
            lastFoldToolRound = toolRounds
          }
        }
        if (pressureTokNow > turnWindowBudget) {
          const shrunk = shrinkMessagesToTokenBudget(payload.messages, Math.floor(turnWindowBudget * 0.8), messageTokens)
          if (shrunk.dropped > 0) {
            const ar = convId && shrunk.droppedMessages.length ? archiveAppendLoop(stores.sessions.getDataDir(), convId, shrunk.droppedMessages) : { first: 0, appended: 0, total: 0 }
            const note = ar.appended ? `\n\n被移出的原文已按行存入本轮存档第 ${ar.first}~${ar.first + ar.appended - 1} 行，缺精确细节用 ws_recall(scope="turn", index=${ar.first}, count=3) 取回，勿凭记忆硬改。` : ''
            // 把存档行号说明追加到收缩交接提示消息尾部（user 角色，位置固定不再每轮变动）
            payload.messages = repairDanglingToolCalls(shrunk.messages)
            const sysCount = payload.messages.filter((m: any) => m?.role === 'system').length
            const firstAfterSys = payload.messages[sysCount]
            if (firstAfterSys && firstAfterSys.role === 'user' && String(firstAfterSys.content || '').startsWith('【单轮上下文自动收缩交接】')) {
              firstAfterSys.content = String(firstAfterSys.content || '') + note
            } else if (note) {
              appendLoopTail(payload.messages, `（系统提示：${note.replace(/^\n+/g, '')}）`)
            }
            lastPromptTokens = 0; lastPromptMsgCount = 0
            pushEvent({ status: 'compacted', dropped: shrunk.dropped, source: 'midturn' })
          }
        }
      }
      if (toolCalls.length > 0 && roundNoGainHits >= toolCalls.length) roundProgress = false
      if (roundProgress) noProgressRounds = 0
      else noProgressRounds += 1
      // 每轮工具结束落盘断点：进程重启后 /api/chat/stream/:task_id 可从这一轮继续跑。
      if (task.id) {
        stores.sessions.turnCheckpointSave(task.id, convId, 'running', body, {
          messages: payload.messages,
          toolRounds, noProgressRounds, modifiedFiles, lastWriteRound, lastVerifyRound, lastVerifyOk, verifyNudged, forcedFinal, usageTotal,
          verifyKinds: [...verifyKinds], gateNudges, turnPhase: turnMachine.phase,
          ...(persistentLongTask ? { inTurnCompactCount, lastCompactToolRound, persistentStartedAt, persistentLastRefreshAt, persistentCurrentDeadlineMs, persistentTodo: liveTodoItems } : {}),
        })
      }
    }
    }
  } finally {
    compactionPrewarmer.dispose()
    logUsageNow()
    try {
      const finalPhase: TurnPhase = task.cancelled || turnStatus === 'stopped' ? 'stopped' : turnStatus === 'error' ? 'error' : 'done'
      if (!turnMachine.terminal) turnMachine.transition(finalPhase, `turn_status_${turnStatus}`)
      if (wireDataDir && wireConvId) {
        appendWire(wireDataDir, wireConvId, 'turn_end', {
          turn: wireTurnId, phase: turnMachine.phase, turnStatus, toolRounds,
          promptTokens: usageTotal.prompt, completionTokens: usageTotal.completion, cachedTokens: usageTotal.cached,
          invalidTransitions: turnMachine.invalid.length,
        })
      }
    } catch { /* wire 收尾记录失败不影响主流程 */ }
    ;(task as any).turnStatus = turnStatus
    emitHookAsync(cfg, 'stop', 'chat', { conv_id: convId, status: task.cancelled ? 'stopped' : turnStatus })
    emitHookAsync(cfg, 'session_end', 'chat', { conv_id: convId, status: task.cancelled ? 'stopped' : turnStatus })
    // 跨轮完整工具上下文持久化：下一轮从含 tool_calls/tool 结果的完整序列恢复，而非只剩对话正文
    if (convId && Array.isArray(payload?.messages) && !(cuTurnActive && isCuFreeMode())) {
      try {
        let sysCnt = 0
        while (sysCnt < payload.messages.length && payload.messages[sysCnt]?.role === 'system') sysCnt++
        let histSnap = repairDanglingToolCalls(payload.messages.slice(sysCnt).map((m: any) => ({ ...m })))
        const txt = String(finalAnswerText || '').trim()
        if (txt) {
          const lastM = histSnap[histSnap.length - 1]
          if (!(lastM?.role === 'assistant' && String(lastM.content || '') === txt)) histSnap.push({ role: 'assistant', content: txt })
        } else if (histSnap.length) {
          histSnap.push({ role: 'assistant', content: '[system placeholder: previous assistant turn interrupted]' })
        }
        if (histSnap.length && JSON.stringify(histSnap).length > 1_400_000) {
          foldSupersededWriteArgs(histSnap)
          foldStaleToolOutputs(histSnap, 8, 3000, { protectCodeReads: true })
          foldStaleToolCallArgs(histSnap, 6, 8000, { protectWriteCode: true })
        }
        if (histSnap.length) stores.sessions.convContextSave(convId, histSnap)
      } catch { /* 跨轮上下文持久化失败不影响本轮 */ }
    }
    // 回合收尾：把本轮工作记忆、压缩工具轨迹与尾部注入记账合并进 snapshot（保留 plan 等其它字段）。
    // 取消/报错也要落盘——用户点停止后再发「继续」，靠它接上断点。
    if (convId && (activatedToolNames.size > 0 || cuTurnActive || Object.keys(tailLedger).length || curWorkMem.modified.length || curWorkMem.reads.length || curWorkMem.commands.length || curWorkMem.failures.length || curWorkMem.pendingTodo.length || traceEntries.length || (thinkLevel === 'persistent' && reasoningBuf.trim()))) {
      try {
        const snap = stores.sessions.snapshotGet(convId) || {}
        snap.tailLedger = tailLedger
        if (activatedToolNames.size > 0) snap.activatedTools = [...activatedToolNames].slice(-32)
        if (cuTurnActive) snap.cuModeUntil = Date.now() + 30 * 60_000
        // 持续思考（persistent）：本轮推理链落盘，下一轮尾部续接——思考不断线
        if (thinkLevel === 'persistent' && reasoningBuf.trim()) snap.persistentReasoning = reasoningBuf.slice(-1800)
        else if (thinkLevel !== 'persistent' && snap.persistentReasoning) delete snap.persistentReasoning // 退出 persistent 档即清空，免得旧推理污染后续轮次
        if (curWorkMem.modified.length || curWorkMem.reads.length || curWorkMem.commands.length || curWorkMem.failures.length || curWorkMem.pendingTodo.length) {
          snap.workMemory = mergeWorkMemory(snap.workMemory, curWorkMem)
        }
        const trace = isCuFreeMode() ? '' : buildTurnTrace(traceEntries)
        if (isCuFreeMode()) delete snap.lastTurnTrace
        else if (trace) snap.lastTurnTrace = { ts: Date.now() / 1000, text: trace }
        stores.sessions.snapshotSave(convId, snap)
      } catch { /* 快照写失败不影响本轮结果 */ }
    }
  }

  // usage 事件（main.py:10861 形状；记账归最初选的模型，展示归实际干活的模型）
  // prompt/cached 是本轮多轮累计（计费口径）；窗口圆环用 last_prompt / last_cached（末次请求口径）。
  if (!handledByRt && !handledByDual && (usageTotal.prompt || usageTotal.completion)) {
    const [legacyCost, source] = estimateCost(cfg, firstModel, usageTotal.prompt, usageTotal.completion, usageTotal.cached)
    const totalCostVal = usageBuckets.size ? Number(usageCostSum.toFixed(6)) : (legacyCost == null ? null : Number(legacyCost.toFixed(6)))
    const finalMsgs = payload.messages as any[]
    let sysN = 0
    let sysTok = 0
    for (const m of finalMsgs) {
      if (m?.role === 'system') { sysN++; sysTok += estTokens(m.content) } else break
    }
    const toolDefTok = payload.tools ? estTokens(JSON.stringify(payload.tools)) : 0
    const histTok = finalMsgs.slice(sysN).reduce((n: number, m: any) => n + messageTokens(m), 0)
    const windowPrompt = lastPromptTokens || sysTok + toolDefTok + histTok
    const breakdown = {
      system: sysTok,
      history: histTok,
      tools: toolDefTok,
      cached: lastCachedTokens,
      other: Math.max(0, windowPrompt - sysTok - toolDefTok - histTok),
    }
    yield {
      usage: {
        model: usedModel || firstModel,
        provider: usedProvider,
        reason: runtimeNow.reason,
        requested: String(runtimeNow.requested || ''),
        provider_label: usedProvider,
        prompt: usageTotal.prompt,
        completion: usageTotal.completion,
        cached: usageTotal.cached,
        // 缓存命中率可观测：个别上游 cached 口径可能 > prompt，clamp 到 100% 避免前端显示 >100%。
        cache_hit_rate: usageTotal.prompt > 0
          ? Math.min(100, Math.round(usageTotal.cached / usageTotal.prompt * 100))
          : 0,
        // 成本护栏提示：命中率过低 + 累计输入偏大，说明这轮在反复重发全量前缀，值得提醒。
        cost_warning: usageTotal.prompt > 60000 && usageTotal.cached / usageTotal.prompt < 0.3
          ? `本轮输入 ${Math.round(usageTotal.prompt / 1000)}k，缓存命中仅 ${Math.round(usageTotal.cached / usageTotal.prompt * 100)}%，成本偏高；可换缓存稳定的模型或缩小工作区`
          : '',
        last_prompt: windowPrompt,
        last_cached: lastCachedTokens,
        gen_ms: genMsTotal,
        decode_ms: Math.round(decodeMsTotal),
        tps: computeReportedTps({ textTokens: textRoundTokens, textDecodeMs: textDecodeMsTotal, totalTokens: usageTotal.completion, totalGenMs: genMsTotal }),
        breakdown,
        cost: totalCostVal,
        price_source: usageCostUnpriced ? `${source}（部分模型/调用未收录单价）` : source,
        cost_partial_unpriced: usageCostUnpriced || undefined,
        reasoning_tokens: usageReasoningTotal || undefined,
        estimated: usageEstimated || undefined,
        thinking_applied: lastThinkingInfo.applied,
        thinking_note: lastThinkingInfo.note || '',
        forced_final: forcedFinal || undefined,
        turn_status: turnStatus,
        policy_kind: turnPolicy.kind,
        verify: modifiedFiles.length
          ? (lastVerifyRound >= lastWriteRound && lastVerifyOk === true ? 'passed' : lastVerifyRound >= lastWriteRound && lastVerifyOk === false ? 'failed' : 'unverified')
          : 'none',
      },
    }
  }

  ;(task as any).finalAnswerText = finalAnswerText

  // —— 回合末压缩（Codex post-turn compaction）：回答已交付、连接还热，若下一轮会因预算裁掉历史，
  // 趁现在后台预生成摘要——下一条提问命中缓存零等待。被取消/无正文/续跑的回合不做。
  if (!task.cancelled && convId && finalAnswerText.trim() && !resumeState?.messages?.length) {
    void precompactNextTurn({ convId, valid, finalText: finalAnswerText, chatCfg, modelName, stores, cfg })
  }
}

// 写工具确认闸门（main.py:9909-9994 对齐：perm ask/auto+exists/会话放行）
async function handleWriteTool(name: string, args: Cfg, convId: string, ctx: any, emit: (ev: any) => void): Promise<Cfg> {
  const wsrow = wsGet(ctx.store, String(ctx.body.ws_id || ''))
  if (!wsrow) {
    return {
      summary: '没有工作区',
      for_model: '当前会话没有绑定工作区，写入中止。请告诉用户：点输入栏的「工作区」按钮，选择或新建一个工作区（从已开放的文件夹里挑），然后再试。',
    }
  }
  let rel = String(args.path || '')
  let content: string | null = null
  if (name === 'ws_write_file') {
    if (!rel || typeof args.content !== 'string') {
      return { summary: '参数不全', for_model: 'ws_write_file 需要 path（相对路径）和 content（append=true 时为追加片段，否则为完整新内容）。', ok: false }
    }
    content = args.content
  } else {
    const r = wsApplyEdits(wsrow, args)
    if (r.err || r.content === null) {
      return { summary: '编辑未生效', for_model: r.err || '编辑失败。', label: '工作区 › 编辑 ' + (r.rel || '?'), ok: false, quiet: true }
    }
    content = r.content
    rel = rel || r.rel
  }

  const { target } = wsResolve(wsrow, rel)
  const exists = !!target && existsSync(target)
  /* 授权只认「一个旋钮」：显式设过 perm_mode 就完全以它为准，工作区 perm 不再插一脚。
     判定表在 lib/permissions.ts 的 needConfirmWrite（plan 已在 allows() 拦掉，走不到这里）。
     没设过 perm_mode 的老配置仍走工作区 perm，行为不变。
     mode 每次工具调用时实时重读配置：用户中途切到「完全访问」立即生效，
     不用等下一轮——恢复旧任务（resume）时也不会拿着发起那会的旧档位弹卡。 */
  const freshCfg = loadConfig(ctx.cfgStore)
  const mode = officePermMode(ctx.body) || permMode(freshCfg)
  const perm = wsPerm(wsrow)
  const explicit = !!ctx.body?.office_perm_mode || !!String(freshCfg?.perm_mode || '').trim()
  let needConfirm = explicit ? needConfirmWrite(mode as any) : perm === 'ask' || (perm === 'auto' && exists)
  if (needConfirm && sessionApproved(convId, name)) needConfirm = false

  if (!needConfirm) {
    const result = await runTool(name, args, ctx)
    if (!explicit && perm === 'auto') {
      result.for_model = (result.for_model || '') + '\n（自动审核模式：新建文件已直接写入；之后覆盖已有文件仍会先请用户确认。）'
    }
    return result
  }

  const card: Cfg = {
    conv_id: convId,
    tool: name,
    ws: wsrow.name,
    path: rel,
    exists,
    chars: content.length,
    preview: String(content).slice(0, 1500),
  }
  const approved = await waitConfirm(card, convId, name, emit)
  if (!approved) {
    return {
      summary: '用户未批准写入',
      for_model: '用户拒绝（或超时未确认）了这次文件写入。不要重复尝试同样的写入；先问清楚用户想怎么改。',
      ok: false,
    }
  }
  return runTool(name, args, ctx)
}

// 命令执行确认闸门（main.py:10058+ 对齐：perm ask=弹确认卡展示命令全文；auto/full=放行）
async function handleRunCommand(args: Cfg, convId: string, ctx: any, emit: (ev: any) => void): Promise<Cfg> {
  const wsrow = wsGet(ctx.store, String(ctx.body.ws_id || ''))
  if (!wsrow) {
    return {
      summary: '没有工作区',
      for_model: '当前会话没有绑定工作区，命令执行中止。请告诉用户先点输入栏的「工作区」按钮绑定一个文件夹。',
    }
  }
  const command = String(args.command || '').trim()
  if (!command) {
    return { summary: '缺少命令', for_model: 'ws_run_command 需要 command 参数（要执行的命令文本）。', ok: false }
  }
  /* 命令闸门按风险分级判定（needConfirmCommand）：
     auto 只放只读/普通命令，危险与碰密钥的仍弹卡——之前 auto 等于 bypass，rm -rf 都不问，
     和界面上写的「危险操作才问」对不上。acceptEdits 只放只读命令。
     档位实时重读配置，中途切换立即生效（与写文件闸门一致）。 */
  const freshCfg = loadConfig(ctx.cfgStore)
  const mode = officePermMode(ctx.body) || permMode(freshCfg)
  const perm = wsPerm(wsrow)
  const explicit = !!ctx.body?.office_perm_mode || !!String(freshCfg?.perm_mode || '').trim()
  const risk = commandRisk(command, String(args.kind || 'cmd')).level
  let needConfirm = explicit ? needConfirmCommand(mode as any, risk) : perm === 'ask'
  if (needConfirm && sessionApproved(convId, 'ws_run_command')) needConfirm = false
  if (!needConfirm) return runTool('ws_run_command', args, ctx)
  const card: Cfg = {
    conv_id: convId,
    tool: 'ws_run_command',
    ws: wsrow.name,
    path: command.slice(0, 200),
    preview: command.slice(0, 1500),
  }
  const approved = await waitConfirm(card, convId, 'ws_run_command', emit)
  if (!approved) {
    return {
      summary: '用户未批准执行',
      for_model: '用户拒绝（或超时未确认）了这条命令的执行。不要重复尝试同样的命令；先问清楚用户想怎么做。',
      ok: false,
    }
  }
  return runTool('ws_run_command', args, ctx)
}

// persistent 档专属「人工闸门守候」：遇到登录/扫码/验证码时，不碰键鼠，用本地 UIA 控件表与窗口状态检测，
// 用户完成验证后自动清除接管冷却并续跑；90s 超时或非 persistent 档则立即交还人类。
async function execDesktopWithGateWatch(args: Cfg, convId: string, toolCtx: any, emit: (ev: any) => void, thinkLevel: string): Promise<Cfg> {
  // 纯模型模式：不做本地词表判定的自动闸门守候——是否等待人工环节由模型看帧自主决策（对齐 freefall/Skydive）
  if (isCuFreeMode()) return runTool('cu_desktop', args, toolCtx)
  const res = await runTool('cu_desktop', args, toolCtx)
  if (res?.ok === false) return res
  const action = String(args.action || '').toLowerCase()
  const procName = /process=([^\s。]+)/.exec(String(res?.for_model || ''))?.[1] || ''
  let gateHit = String(res?.for_model || '').includes('【人工闸门')
  // focus_app / launch / activate 内部已做闸门词表探测并在 for_model 带【人工闸门】标记（上方已检查）；不再重复跑 UIA tree 探针拖慢焦点切换
  if (!gateHit) return res

  emit({ cu: { phase: 'waiting_human', conv_id: convId, action: 'gate_watch', detail: '检测到需要登录/验证，请在电脑上操作（最长守候 90 秒），完成后自动继续…', ts: Date.now() } })
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 800))
    if (toolCtx?.body?.cancelled || computerUseStatus().aborted_until > Date.now()) break
    const probe = await runTool('cu_desktop', { action: 'tree', ...(procName ? { match: procName } : {}) }, toolCtx)
    if (!String(probe?.for_model || '').includes('【人工闸门') && detectHumanGate(String(probe?.for_model || '')) === '') {
      await resumeAfterHumanGate()
      emit({ cu: { phase: 'resumed', conv_id: convId, action: 'gate_watch', detail: '人工验证已完成，自动继续任务', ts: Date.now() } })
      return {
        ok: true, summary: '人工验证已完成',
        for_model: '用户已在电脑上完成登录/验证，主界面已就绪。请立即基于当前窗口继续执行原任务（如发送消息），不要重复启动应用或再次等待。',
      }
    }
  }
  emit({ cu: { phase: 'paused', conv_id: convId, action: 'gate_watch', reason: 'gate_timeout', summary: '已暂停：等待人工登录超时', ts: Date.now() } })
  return {
    ok: false, summary: '等待人工登录超时',
    for_model: '已守候 90 秒仍未完成登录/验证。请明确告知用户需要先手动完成登录，待用户回复“继续”后再接着执行原任务。',
  }
}

function desktopNeedsConfirm(cfg: Cfg, convId: string, args: Cfg, dataDir = ''): boolean {
  if (!isComputerUseDangerous(args, dataDir)) return false
  const mode = permMode(cfg)
  const explicit = !!String(cfg?.perm_mode || '').trim()
  // 完全访问（bypass）档跳过确认；其余档位都确认（桌面操作影响面大，比写文件更该谨慎）
  const needConfirm = explicit ? mode !== 'bypass' : true
  return needConfirm && !sessionApproved(convId, 'cu_desktop')
}

async function finalizeStreamedCuBatch(
  out: { results: Array<{ step: number; action: string; ok: boolean; detail?: any }>; aborted: string; paused?: string; total: number; elapsed_ms: number },
  toolCtx: any,
  convId = '',
  filmFrames: Array<{ url: string; label: string }> = [],
): Promise<Cfg> {
  const { results, aborted, paused, total, elapsed_ms } = out
  let stopKind: CuSegmentStopKind = ''
  if (paused) {
    stopKind = paused === 'visual_checkpoint' || paused === 'dialog_opened' || paused === 'expect_mismatch' ? paused : 'window_changed'
  } else if (aborted) {
    const lastExecuted = results.filter((r) => !r.detail?.skipped).slice(-1)[0]
    stopKind = out.aborted === 'human_takeover' || lastExecuted?.detail?.interrupted === 'human_takeover' ? 'human_takeover' : 'fail'
  }
  const dataDir = String(toolCtx?.cfgStore?.dataDir || '')
  const anyWrite = results.some((r) => r.ok && !r.detail?.skipped && isComputerUseDangerous({ action: r.action }, dataDir))
  let shot: Cfg | null = null
  if (anyWrite || stopKind) {
    try {
      shot = await captureCuSegmentFrame({ convId, dataDir, cfgStore: toolCtx?.cfgStore, logUsage: (entry: Cfg) => { try { toolCtx?.store?.logUsage?.(entry) } catch { /* 忽略 */ } } })
    } catch { /* 补帧失败不影响结果 */ }
  }
  const failed = results.find((r) => !r.ok && !r.detail?.skipped)
  const base = buildCuSegmentOutcome({
    results, total, elapsed: elapsed_ms, stopKind,
    stopText: aborted && !paused ? `${aborted}${failed?.detail?.summary ? `（${failed.detail.summary}）` : ''}` : '',
    shot,
  })
  return attachCuFilmstripToOutcome(base, filmFrames, shot)
}

// computer use 桌面操控闸门：截图/列窗口/读控件树/读剪贴板是只读，直接执行；
// 点击/输入/按键/滚动/拖拽/窗口/启动/批量写操作会改变桌面状态，走确认卡（安全默认值：默认权限也需要用户过目）。
async function handleDesktopTool(args: Cfg, convId: string, toolCtx: any, emit: (ev: any) => void, thinkLevel = 'auto'): Promise<Cfg> {
  const action = String(args.action || '').toLowerCase()
  if (!desktopNeedsConfirm(loadConfig(toolCtx.cfgStore), convId, args, String(toolCtx?.cfgStore?.dataDir || ''))) {
    return execDesktopWithGateWatch(args, convId, toolCtx, emit, thinkLevel)
  }
  const stepBrief = (s: any) => {
    const sa = String(s?.action || '')
    if (sa === 'type') return `输入「${String(s.text || '').slice(0, 120)}」`
    if (sa === 'wechat_send') return `微信发消息给「${s.match || ''}」：「${String(s.text || '').slice(0, 120)}」`
    if (sa === 'click') return s.target ? `点击控件 ${s.target}` : `点击 (${s.x ?? 0}, ${s.y ?? 0})`
    if (sa === 'key') return `${Array.isArray(s.files) && s.files.length ? `粘贴 ${s.files.length} 个文件并` : ''}按键 ${[s.ctrl ? 'Ctrl' : '', s.alt ? 'Alt' : '', s.shift ? 'Shift' : '', s.win ? 'Win' : '', s.keys || ''].filter(Boolean).join('+')}`
    return `${sa} ${s.match || s.target || s.text || ''}`.trim()
  }
  const detail = action === 'type' ? String(args.text || '').slice(0, 400)
    : action === 'key' ? `${Array.isArray(args.files) && args.files.length ? `粘贴 ${args.files.length} 个文件并` : ''}按键 ${[args.ctrl ? 'Ctrl' : '', args.alt ? 'Alt' : '', args.shift ? 'Shift' : '', args.win ? 'Win' : '', String(args.keys || '')].filter(Boolean).join('+')}`
    : action === 'click' ? (args.target ? `控件 ${args.target}（UIA/坐标）` : `坐标 (${args.x ?? 0}, ${args.y ?? 0}) ${args.button ? '右键' : '左键'}${args.clicks > 1 ? ' ×' + args.clicks : ''}`)
    : action === 'scroll' ? `在 (${args.x ?? 0}, ${args.y ?? 0}) 滚动 ${args.delta ?? -3} 格`
    : action === 'drag' ? `从 (${args.x ?? 0}, ${args.y ?? 0}) 拖到 (${args.to_x ?? 0}, ${args.to_y ?? 0})`
    : action === 'activate' || action === 'window' ? `${args.op || '激活'}「${String(args.match || '')}」`
    : action === 'launch' ? String(args.path || args.target || '')
    : action === 'uia' ? `${args.op || 'invoke'} 控件 ${args.target || ''} ${args.text || ''}`
    : action === 'batch' ? (Array.isArray(args.steps) ? args.steps.slice(0, 8).map((s: any, i: number) => `${i + 1}. ${stepBrief(s)}`).join('\n') : '批量操作')
    : action === 'clipboard' ? String(args.text || '').slice(0, 400)
    : JSON.stringify(args).slice(0, 400)
  const card: Cfg = {
    conv_id: convId,
    tool: 'cu_desktop',
    ws: '真实桌面',
    path: `桌面操作 · ${action}`,
    preview: detail,
  }
  const approved = await waitConfirm(card, convId, 'cu_desktop', emit)
  if (!approved) {
    return {
      ok: false,
      summary: '用户未批准桌面操作',
      for_model: '用户拒绝（或超时未确认）了这次桌面操作。不要重复尝试；先问清楚用户想怎么做。',
    }
  }
  return execDesktopWithGateWatch(args, convId, toolCtx, emit, thinkLevel)
}

// ws_browser：优先在服务端独立无头 Chrome 的同一页面会话里执行 eval/click/key 与截图（不依赖桌面窗口可见性）；
// Chrome 不可用时回落桌面右侧「预览」面板 postMessage 桥（动作事件立即经 SSE 推给 PanelPreview，再 POST 回 /api/browser/state）。
export async function handleBrowserTool(args: Cfg, convId: string, emit: (ev: any) => void, ctx?: { wsId?: string; cfgStore?: any }): Promise<Cfg> {
  const action = String(args.action || 'status').trim().toLowerCase()
  const ACT = new Set(['key', 'click', 'eval', 'play', 'stop', 'status', 'screenshot', 'view'])
  if (!ACT.has(action)) {
    return { summary: '未知动作', for_model: `ws_browser 动作「${action}」不存在。可用：key / click / eval / play / stop / status / screenshot / view。`, ok: false }
  }
  const shotAct = action === 'screenshot' || action === 'view'
  const evalWantsShot = action === 'eval' && args.screenshot === true
  const expectShot = shotAct || evalWantsShot
  const cdpArgs: Cfg = { ...args }
  const wsId = String(ctx?.wsId || '')
  const ticket = wsId && ctx?.cfgStore ? previewTicketFor(ctx.cfgStore, wsId) : ''
  if (!String(cdpArgs.url || '').trim()) {
    const snap = getConvPreviewSnapshot(convId)
    if (ticket && snap.lastHtmlRel) {
      const u = `/api/preview/${ticket}/${wsId}/${snap.lastHtmlRel}`
      const curPath = (snap.url.startsWith('http') ? (() => { try { return new URL(snap.url).pathname } catch { return '' } })() : snap.url).split('?')[0] || ''
      if (!curPath.endsWith('/' + snap.lastHtmlRel.replace(/^\/+/, ''))) {
        notePreviewOpened(convId, u)
        cdpArgs.url = u
      }
    }
  } else {
    const raw = String(cdpArgs.url).trim().replace(/\\/g, '/')
    if (!/^https?:\/\//i.test(raw) && !raw.startsWith('/') && ticket) {
      cdpArgs.url = `/api/preview/${ticket}/${wsId}/${raw.replace(/^\/+/, '')}`
    }
  }

  const snap0 = getConvPreviewSnapshot(convId)
  const hasKnownPage = !!String(cdpArgs.url || '').trim() || !!snap0.url || !!(ticket && snap0.lastHtmlRel)
  // 没有已知目标页面时不截 about:blank 空白页：直接回落右侧 UI 预览桥截当前预览面板
  let st = hasKnownPage ? await runCdpBrowserAction(convId, cdpArgs) : null
  if (!st) {
    const runBridge = async (payloadArgs: Cfg, wantShotImg: boolean, ms: number) => {
      const bridgeId = `br_${randomBytes(8).toString('hex')}`
      emit({ browser: { ...payloadArgs, conv_id: convId, bridge_id: bridgeId } })
      return requestBrowserState(convId, ms, bridgeId, wantShotImg)
    }
    const shotPreJs = shotAct ? String(args.js || '').trim() : ''
    if (evalWantsShot || shotPreJs) {
      const preSt = await runBridge({ ...args, action: 'eval', screenshot: false, ...(shotPreJs ? { js: shotPreJs } : {}) }, false, 8000)
      if (!preSt) {
        st = null
      } else if (preSt.error) {
        st = preSt
      } else {
        const shSt = await runBridge({ ...args, action: 'screenshot' }, true, 15000)
        st = shSt
          ? { ...shSt, eval_result: preSt.eval_result !== undefined ? preSt.eval_result : shSt.eval_result, error: shSt.error || '' }
          : { ...preSt, error: '预览桥截图超时未回执' }
      }
    } else {
      st = await runBridge(args, shotAct, shotAct ? 15000 : 8000)
    }
    if (!st) {
      return {
        summary: '自检浏览器与预览桥均未回传',
        page_errors: [],
        for_model: `本次没有拿到浏览器自检回执（不代表用户看不到页面，右侧预览可能仍在正常展示）。不要连续刷相同失败截图空转；若刚改过代码或页面状态可稍后重试一次 ws_browser ${action}。也不要运行 npm install puppeteer/playwright、探测 Program Files 或自写脚本下载浏览器。若多次环境性失败仍无回执，直接交付当前文件并如实说明截图验证缺口，请用户看右侧预览效果。`,
        ok: false,
      }
    }
    if (!st.page_errors && Array.isArray(st.log)) {
      st.page_errors = st.log.filter((l) => /ONERROR|REJECT|^ERROR /.test(String(l))).map(String).slice(-10)
    }
  }
  const lines: string[] = []
  if (st.control) {
    lines.push(`操作权：${st.control === 'user' ? '用户已接管（你的动作会被拦下，等用户交还或请他点「交还给 AI」）' : st.control === 'ai' ? 'AI 操作中' : '空闲'}`)
  }
  if (st.url) lines.push(`页面：${st.url}`)
  if (typeof st.score === 'number') lines.push(`分数/状态值：${st.score}`)
  if (st.title) lines.push(`标题：${st.title}`)
  if (st.eval_result !== undefined) {
    const er = String(st.eval_result)
    lines.push(`eval 结果：${er.length > 4000 ? `${er.slice(0, 4000)}…（已截断，原 ${er.length} 字，请缩小查询范围或只返回关键字段）` : er}`)
  }
  if (st.error) lines.push(`动作错误：${st.error}`)
  if (Array.isArray(st.page_errors) && st.page_errors.length) lines.push(`页面运行报错（需修复）：${st.page_errors.slice(0, 8).join(' | ')}`)
  if (Array.isArray(st.log) && st.log.length) lines.push(`运行日志（末 20 条）：\n${st.log.slice(-20).join('\n')}`)
  if (st.text) lines.push(`页面文本：${st.text.slice(0, 800)}`)
  const out: Cfg = {
    summary: `浏览器 ${action}${typeof st.score === 'number' ? ' · 分数 ' + st.score : ''}`,
    for_model: `【自检浏览器】action=${action} ${st.error ? '未完成' : '已执行'}。\n${lines.join('\n')}`,
    ok: !st.error,
    page_errors: st.page_errors || [],
    label: '预览 › ' + action,
  }
  if (expectShot) {
    if (st.screenshot && !st.error) {
      out.ok = true
      out.model_images = [{ url: st.screenshot }]
      out.for_model = `【自检浏览器】已附最新渲染截图（含 Canvas/WebGL 与页面 UI 合成画面，下方附页面文本与报错）。\n${lines.join('\n')}\n请直接对照检查：①主体完整入镜且构图突出（不被边缘切掉或前景遮挡）；②曝光不过曝发白洗平、不死黑；③材质细节清晰有层次；④文字与背景对比度足够且不被裁切。要检查动画其它时刻/机位，下一次直接用 action=screenshot 带 js 参数先改状态再截图（一次调用完成），或用 action=eval 加 screenshot:true。${/正在加载|正在唤醒|加载中/.test(String(st.text || '')) ? '\n注意：页面文本仍含加载中字样，若画面看着像加载层可稍后传 settle_ms=3000 再截一次确认。' : ''}`
    } else {
      out.ok = false
      out.for_model = `预览截图本次未成功（${st.error || '截图通道未返回图像'}）。\n${lines.join('\n')}\n不要连续刷相同失败截图空转；若刚修改了文件（会自动重载最新代码）或刚修复了上方报错，可以再截图复检。不要运行 npm install puppeteer/playwright、探测 Program Files 或自写脚本下载浏览器。若多次尝试仍拿不到截图，直接交付现有文件给用户看右侧预览，并如实说明未拿到自检截图。`
    }
  }
  return out
}

// ask_choice 方案卡（main.py:10089-10163 对齐）
async function handleAskChoice(args: Cfg, convId: string, emit: (ev: any) => void): Promise<Cfg> {
  const rawOpts = Array.isArray(args.options) ? args.options : []
  const opts: any[] = []
  for (let i = 0; i < rawOpts.length && opts.length < 6; i++) {
    const o = rawOpts[i]
    if (!o || typeof o !== 'object') continue
    const title = String(o.title || '').trim()
    if (!title) continue
    opts.push({
      id: String(o.id || String.fromCharCode(97 + i)).slice(0, 24),
      title: title.slice(0, 60),
      detail: String(o.detail || '').slice(0, 300),
      recommended: !!o.recommended,
    })
  }
  if (opts.length && !opts.some((o) => o.recommended)) opts[0]!.recommended = true
  const question = String(args.question || '').trim().slice(0, 300) || '请选择一个方案'
  if (opts.length < 2) {
    return {
      summary: '选项不足',
      for_model: 'ask_choice 至少需要 2 个有效选项。请改为直接问用户想要什么，不要重复调用。',
      ok: false,
    }
  }
  const card: Cfg = {
    conv_id: convId,
    question,
    options: opts,
    context: String(args.context || '').slice(0, 600),
    allow_custom: args.allow_custom !== false,
    ws: '',
  }
  if (args.background === true) {
    // 后台提问：立刻返回，卡片留在界面；用户作答后由 onBgChoiceAnswered 自动续跑送回答案
    const cid = randomBytes(6).toString('hex')
    card.id = cid
    card.background = true
    registerBgChoice({ id: cid, convId, question, options: opts, ts: Date.now() })
    emit({ choice: card })
    return {
      ok: true,
      summary: `后台提问已发出（${cid}）`,
      for_model: `问题已作为后台卡片展示给用户（ID=${cid}）。你可以先继续做别的，不必等待；用户作答后答案会自动送回，届时再据此继续。`,
      label: '后台提问',
      background_choice_id: cid,
    }
  }
  const chosen = await waitChoice(card, emit)
  if (chosen === null) {
    return {
      summary: '用户未选择',
      for_model: '用户超时未选择或取消了选择。不要替他拍板；用一句话问他倾向哪个方案，等他回答。',
      ok: false,
    }
  }
  const custom = String(chosen.custom || '').trim()
  const pickId = String(chosen.option_id || '')
  const picked = opts.find((o) => o.id === pickId)
  let human: string
  if (custom) human = '用户没有选预设方案，而是自定义回答：' + custom.slice(0, 800)
  else if (picked) {
    human = `用户选择了方案「${picked.title}」（id=${picked.id}）。`
    if (picked.detail) human += `方案说明：${picked.detail}`
  } else human = '用户取消了选择，没有给出答案。'
  if (custom || picked) human += ' 这是最终拍板：直接按这个决定继续执行，不要就同一决定再调 ask_choice 追问确认。'
  return { summary: human.slice(0, 120), for_model: human, ok: true, choice: chosen }
}

// —— 路由（main.py:11259-11328 + 13563 + 16535 对齐）——
export function registerChatRoutes(app: Hono, stores: ChatStores): void {
  wireBtaskAutoContinuation(stores)
  onBgChoiceAnswered((c, answer) => {
    const picked = (c.options || []).find((o: any) => o.id === answer.option_id)
    let human = ''
    if (String(answer.custom || '').trim()) human = `用户没有选预设方案，而是自定义回答：${String(answer.custom).slice(0, 800)}`
    else if (picked) human = `用户选择了方案「${picked.title}」${picked.detail ? `（${picked.detail}）` : ''}。`
    else human = '用户取消了选择。'
    startContinuationTurn(c.convId, `【用户对后台提问的回答】问题：${c.question}\n${human}\n这是最终拍板，直接据此继续完成任务。`, stores)
  })
  registerToolRoutes(app)

  app.post('/api/sync', async (c) => {
    let body: Cfg
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: '请求体不是 JSON' }, 400)
    }
    try {
      // 任务还在跑的对话不允许被同步删除：先从 deleted_ids 过滤掉活动对话，其余才落库删除；
      // 被保护的删除不生效（请求方的 deletedIds 随后清空 = 放弃本次删除意图，对话保留、任务不受影响）
      let protectedIds: string[] = []
      if (Array.isArray(body.deleted_ids) && body.deleted_ids.length) {
        const active = activeChatConvIds()
        const raw = body.deleted_ids.map((x: any) => String(x))
        const proceed = raw.filter((id) => !active.has(id))
        protectedIds = raw.filter((id) => active.has(id))
        if (protectedIds.length) body = { ...body, deleted_ids: proceed }
      }
      const result = stores.sessions.sync(body)
      if (Array.isArray(body.convs) && body.convs.length) scheduleMemoryPipeline(stores.cfg, stores.sessions)
      // 边界：删除对话 = 用户明确「这活儿不用干了」——取消该对话所有在跑的服务端任务，
      // 否则对话删了 agent 还在后台空烧 token / 调工具
      const deleted = Array.isArray(body.deleted_ids) ? body.deleted_ids : []
      if (deleted.length) {
        cancelTasksForConvs(deleted.map((x: any) => String(x)))
        stores.sessions.convContextDelete(deleted.map((x: any) => String(x)))
      }
      if (protectedIds.length) return c.json({ ...result, protected_ids: protectedIds })
      return c.json(result)
    } catch (e: any) {
      return c.json({ ok: false, error: String(e?.message || e) }, 500)
    }
  })

  // 手动 /compact 直接走后端压缩：真实五节 LLM 摘要（失败时本地结构化摘要兜底）+ 原文先落 compact_archive，绝不用空占位覆盖历史
  app.post('/api/chat/compact', async (c) => {
    let body: Cfg = {}
    try { body = await c.req.json() } catch { return c.json({ ok: false, error: '请求体不是 JSON' }, 400) }
    const convId = String(body.conv_id || '').trim()
    const msgs: any[] = Array.isArray(body.messages) ? body.messages.filter((m: any) => m?.role === 'user' || m?.role === 'assistant').filter((m: any) => !(typeof m.content === 'string' && m.content.startsWith('【前情提要'))) : []
    const keep = Math.max(2, Math.min(50, Math.trunc(Number(body.keep) || 6)))
    const hint = String(body.hint || '').trim().slice(0, 300)
    const userIdx: number[] = []
    msgs.forEach((m, i) => { if (m?.role === 'user') userIdx.push(i) })
    const cutIdx = userIdx.length > keep ? userIdx[userIdx.length - keep]! : 0
    if (!convId || cutIdx <= 0) {
      return c.json({ ok: false, noop: true, message: `当前对话不足 ${keep + 1} 轮，无需压缩，历史未做任何改动。` })
    }
    const early = msgs.slice(0, cutIdx)
    const cfg = normalizeConfig(loadConfig(stores.cfg))
    const modelName = String(body.model || cfg.model || '').trim()
    const target = pickSummaryTarget(cfg, providerForModel(cfg, modelName) || cfg, modelName)
    let digest = ''
    let usedLlm = false
    const r = await generateSummary(target.cfg, target.model, early, stores.cfg, { goalHint: String(msgs[cutIdx]?.content || '').slice(0, 400) }).catch(() => null)
    // 先确认摘要成功且非额度错误，再写原文存档：失败的压缩绝不往存档里写脏数据
    if (r?.quotaError) return c.json({ ok: false, error: '生成压缩摘要时上游提示额度不足，已停止且未改动任何历史。' }, 402)
    if (r?.text) { digest = r.text; usedLlm = true }
    const ar = archiveAppend(stores.sessions.getDataDir(), convId, early)
    const aFirst = Number(ar.firstAny || ar.first || 0)
    const aLast = Number(ar.lastAny || aFirst || 0)
    if (!digest) {
      const lines = early.slice(-80).map((m) => `${m.role === 'user' ? '用户' : '助手'}：${contentText(m).replace(/\s+/g, ' ').trim().slice(0, 200)}`).filter((s) => s.length > 5).join('\n').slice(0, 3600)
      digest = lines || `早期对话已存档（第 ${aFirst || 1} 行起），可用 ws_recall 取回。`
    }
    const arNote = aFirst > 0
      ? `\n\n【原文存档指针】被压缩的 ${early.length} 条原文已保存在本地存档（第 ${aFirst}~${aLast} 行，累计 ${ar.total} 行），后续缺精确细节可用 ws_recall(index=${aFirst}, count=${Math.min(50, Math.max(1, aLast - aFirst + 1))}) 取回核实。`
      : ''
    const fullDigest = `${digest}${hint ? `\n（压缩侧重：${hint}）` : ''}${arNote}`

    // 同步更新服务端 conv_context：把摘要放进内部上下文块（role:user），保留尾部最近 keep 轮的完整工具调用/结果历史！
    // 否则下一轮 mergePersistedWithClient 因 user 数不一致退回纯文本重建，把刻意保留的最近几轮工具历史也丢掉。
    try {
      const prevCtx = (stores.sessions.convContextGet(convId) || []).filter((m: any) => m?.role !== 'system')
      const firstRetainedText = String(msgs[cutIdx]?.content || '').replace(/\s+/g, ' ').trim().slice(0, 50)
      let matchPos = -1
      for (let i = prevCtx.length - 1; i >= 0; i--) {
        if (prevCtx[i]?.role === 'user' && !isInternalContextUser(prevCtx[i])) {
          const t = textOfAny(prevCtx[i]).replace(/\s+/g, ' ').trim()
          if (firstRetainedText && t.startsWith(firstRetainedText.slice(0, 40))) { matchPos = i; break }
        }
      }
      if (matchPos >= 0) {
        const nextCtx = [{ role: 'user', content: `【前情提要】\n${fullDigest}` }, ...prevCtx.slice(matchPos).map((m: any) => ({ ...m }))]
        stores.sessions.convContextSave(convId, nextCtx)
      } else {
        stores.sessions.convContextDelete([convId]) // 找不到对齐位置则清旧上下文，下轮从客户端保留尾部干净重建
      }
    } catch { /* conv_context 更新失败不阻塞本次返回 */ }

    return c.json({ ok: true, cutCount: cutIdx, keep, digest: fullDigest, llm: usedLlm })
  })

  app.post('/api/chat/start', (c) => {
    noteLocalServerHost(c.req.header('host'))
    return (async () => {
      let body: Cfg
      try {
        body = await c.req.json()
      } catch {
        return c.json({ error: '请求体不是 JSON' }, 400)
      }
      const taskId = randomBytes(16).toString('hex')
      const task = newTask(taskId)
      CHAT_TASKS.set(taskId, task)
      void runChatTask(taskId, body, stores).catch((e) => {
        publish(task, { error: `任务异常：${(e && e.message) || e}`.slice(0, 300) })
        task.done = true
      })
      return stream(c, async (s) => {
        c.header('Content-Type', SSE_HEADERS['Content-Type'])
        c.header('Cache-Control', SSE_HEADERS['Cache-Control'])
        c.header('X-Accel-Buffering', SSE_HEADERS['X-Accel-Buffering'])
        try {
          for await (const frame of taskEventStream(task, { task_id: taskId }, 0)) {
            await s.write(frame)
          }
        } catch {
          /* 客户端断开：任务继续在服务端跑 */
        }
      })
    })()
  })

  app.get('/api/chat/stream/:task_id', (c) => {
    const taskId = c.req.param('task_id')
    let task = CHAT_TASKS.get(taskId)
    if (!task) {
      // 进程重启/窗口重载后内存任务丢失：若 SQLite 里有 1 小时内未正常收尾的断点，从断点重新拉起续跑。
      const cp = stores.sessions.turnCheckpointGet(taskId)
      if (!cp || cp.status !== 'running' || Date.now() / 1000 - cp.updated > 3600) {
        return c.json({ error: '任务不存在或已过期' }, 404)
      }
      task = newTask(taskId)
      CHAT_TASKS.set(taskId, task)
      void runChatTask(taskId, cp.body, stores, cp.state).catch((e) => {
        publish(task!, { error: `任务恢复异常：${(e && e.message) || e}`.slice(0, 300) })
        task!.done = true
      })
    }
    const from = Math.max(0, Math.trunc(Number(c.req.query('from')) || 0))
    return stream(c, async (s) => {
      c.header('Content-Type', SSE_HEADERS['Content-Type'])
      c.header('Cache-Control', SSE_HEADERS['Cache-Control'])
      c.header('X-Accel-Buffering', SSE_HEADERS['X-Accel-Buffering'])
      try {
        for await (const frame of taskEventStream(task, null, from)) {
          await s.write(frame)
        }
      } catch {
        /* 客户端断开 */
      }
    })
  })

  // 流式期间把用户消息注入当前轮：不打断、不排队，模型下一轮立即看到
  app.post('/api/chat/inject', async (c) => {
    let body: Cfg = {}
    try { body = await c.req.json() } catch { /* ignore */ }
    const taskId = String(body.task_id || '').trim()
    const text = String(body.text || '').trim().slice(0, 4000)
    if (!taskId || !text) return c.json({ ok: false, error: '需要 task_id 与 text' }, 400)
    let n = 0
    for (const [tid, task] of CHAT_TASKS) {
      if (tid !== taskId || task.done) continue
      task.injectQueue.push(text)
      n++
    }
    return c.json({ ok: n > 0, injected: n })
  })

  app.post('/api/chat/cancel', async (c) => {
    let body: Cfg = {}
    try {
      body = await c.req.json()
    } catch {
      /* 空体按全不匹配处理 */
    }
    const taskId = String(body.task_id || '').trim()
    const convId = String(body.conv_id || '').trim()
    let n = 0
    for (const [tid, task] of CHAT_TASKS) {
      if (task.done) continue
      const b = task.body || {}
      if ((taskId && tid === taskId) || (convId && String(b.conv_id || '') === convId)) {
        task.cancelled = true
        task.controller?.abort()
        n += 1
      }
    }
    // 停止即不再因后台任务完成自动续跑（进程本身不杀，用户仍可在终端面板查看）
    if (convId) consumeBtasksForConv(convId)
    return c.json({ ok: true, cancelled: n })
  })

  // 兼容接口：不落任务的直接流式（main.py:11310）
  app.post('/api/chat', (c) => {
    return (async () => {
      let body: Cfg
      try {
        body = await c.req.json()
      } catch {
        return c.json({ error: '请求体不是 JSON' }, 400)
      }
      return stream(c, async (s) => {
        c.header('Content-Type', SSE_HEADERS['Content-Type'])
        c.header('Cache-Control', SSE_HEADERS['Cache-Control'])
        c.header('X-Accel-Buffering', 'no')
        // 统一走任务流（runChatTask + taskEventStream）：pushEvent 与 yield 两个来源都汇入 task.events，
        // 不再出现 RT 走 pushEvent 时直连接口拿不到任何正文的问题
        const taskId = randomBytes(16).toString('hex')
        const task = newTask(taskId)
        CHAT_TASKS.set(taskId, task)
        void runChatTask(taskId, { ...body, task_id: taskId }, stores).catch((e) => {
          publish(task, { error: `任务异常：${(e && e.message) || e}`.slice(0, 300) })
          task.done = true
        })
        try {
          for await (const frame of taskEventStream(task, { task_id: taskId }, 0)) {
            await s.write(frame)
          }
        } catch {
          /* ignore */
        }
      })
    })()
  })
}
