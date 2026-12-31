// persistent（持续档）非 CU 长任务策略：对齐 Codex/ChatGPT 长任务设计——
// 上下文窗口靠「反复压缩 + Goal/Task Board」滚动，不把「累计输入 token / 工具轮数」当任务终点。
// 任务只在「模型自己完成 / 额度耗尽 / 用户停止 / 全局真打转 / 显式参数或墙钟保险丝」时收口。

export interface PersistentPolicy {
  enabled: boolean
  upstreamTimeoutMs: number
  firstTokenTimeoutMs: number
  maxTokens: number
  /** 初始/每次刷新的时间预算（Codex persistent_turn_budget.budget_seconds=86400 → 默认 24h） */
  wallClockFuseMs: number
  /** deadline 自动续期间隔（Codex refresh_interval_seconds=43200 → 默认 12h；0 = 固定 deadline 不续期） */
  wallClockRefreshMs: number
  /** 累计输入 token 安全上限：默认 0 关闭（思考档只是思考强度，不按累计 token 收口任务）；
   *  显式 persistent_token_hard 可设（显式时按累计总输入计），设 0 关闭。 */
  tokenFuse: number
  tokenFuseExplicit: boolean
  stallRounds: number
  checkpointRounds: number
  checkpointTokenStep: number
  compactMinIntervalRounds: number
  stallRetryMax: number
  reasoningHardCapChars: number
}

const num = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function clampNum(v: unknown, def: number, lo: number, hi: number): number {
  const n = Math.trunc(num(v))
  return n > 0 ? Math.min(hi, Math.max(lo, n)) : def
}

export function resolvePersistentPolicy(enabled: boolean, body: Record<string, any> = {}, cfg: Record<string, any> = {}): PersistentPolicy {
  if (!enabled) {
    return {
      enabled: false,
      upstreamTimeoutMs: 300_000,
      firstTokenTimeoutMs: 45_000,
      maxTokens: 16_384,
      wallClockFuseMs: 0,
      wallClockRefreshMs: 0,
      tokenFuse: 0,
      tokenFuseExplicit: false,
      stallRounds: 5,
      checkpointRounds: 0,
      checkpointTokenStep: 0,
      compactMinIntervalRounds: 0,
      stallRetryMax: 1,
      reasoningHardCapChars: 12_000,
    }
  }
  const wallMsRaw = body.persistent_max_ms != null ? body.persistent_max_ms : body.persistent_max_minutes != null ? Number(body.persistent_max_minutes) * 60_000 : cfg.persistent_max_minutes != null ? Number(cfg.persistent_max_minutes) * 60_000 : undefined
  let wallClockFuseMs = 86_400_000
  if (wallMsRaw != null) {
    const n = Number(wallMsRaw)
    wallClockFuseMs = Number.isFinite(n) && n === 0 ? 0 : Number.isFinite(n) && n > 0 ? Math.min(86_400_000, Math.max(50, n)) : 86_400_000
  }
  // 显式固定 deadline 参数（persistent_max_ms/minutes）时默认不自动续期，除非显式指定 refresh；默认 12h 续期对齐 Codex
  const refreshMsRaw = body.persistent_refresh_ms ?? cfg.persistent_refresh_ms ?? (body.persistent_refresh_hours != null ? Number(body.persistent_refresh_hours) * 3_600_000 : cfg.persistent_refresh_hours != null ? Number(cfg.persistent_refresh_hours) * 3_600_000 : undefined)
  let wallClockRefreshMs = wallMsRaw != null ? 0 : 43_200_000
  if (refreshMsRaw != null) {
    const r = Number(refreshMsRaw)
    wallClockRefreshMs = Number.isFinite(r) && r === 0 ? 0 : Number.isFinite(r) && r > 0 ? Math.min(wallClockFuseMs || 86_400_000, Math.max(1_000, r)) : wallClockRefreshMs
  }
  const timeoutRaw = body.upstream_timeout_ms != null ? body.upstream_timeout_ms : cfg.persistent_upstream_timeout_ms
  const fuseTokRaw = body.persistent_token_hard != null ? body.persistent_token_hard : cfg.persistent_token_hard
  let tokenFuse = 0
  if (fuseTokRaw != null) {
    const n = Number(fuseTokRaw)
    tokenFuse = Number.isFinite(n) && n === 0 ? 0 : Number.isFinite(n) && n > 0 ? Math.min(100_000_000, Math.max(100_000, Math.trunc(n))) : 0
  }
  return {
    enabled: true,
    upstreamTimeoutMs: clampNum(timeoutRaw, 1_800_000, 60_000, 7_200_000),
    firstTokenTimeoutMs: clampNum(body.first_token_timeout_ms ?? cfg.persistent_first_token_timeout_ms, 120_000, 10_000, 600_000),
    maxTokens: clampNum(body.max_tokens, 65_536, 4_096, 128_000),
    wallClockFuseMs,
    wallClockRefreshMs,
    tokenFuse,
    tokenFuseExplicit: fuseTokRaw != null,
    stallRounds: clampNum(body.stall_rounds, 15, 2, 60),
    checkpointRounds: clampNum(body.persistent_checkpoint_rounds ?? cfg.persistent_checkpoint_rounds, 100, 10, 2_000),
    checkpointTokenStep: clampNum(body.persistent_checkpoint_tokens ?? cfg.persistent_checkpoint_tokens, 3_000_000, 100_000, 100_000_000),
    compactMinIntervalRounds: clampNum(body.persistent_compact_interval_rounds ?? cfg.persistent_compact_interval_rounds, 3, 1, 50),
    stallRetryMax: 4,
    reasoningHardCapChars: num(body.reasoning_hard_cap) > 0 ? num(body.reasoning_hard_cap) : Number.POSITIVE_INFINITY,
  }
}

export function planPersistentCompaction(args: {
  enabled: boolean
  inTurnCompactCount: number
  toolRounds: number
  lastCompactToolRound: number
  minIntervalRounds: number
  nearHardOverflow?: boolean
}): { tryLlm: boolean; allowFallback: boolean } {
  if (!args.enabled) {
    return { tryLlm: args.inTurnCompactCount < 3, allowFallback: true }
  }
  const intervalOk = args.inTurnCompactCount === 0 || (args.toolRounds - args.lastCompactToolRound) >= Math.max(1, args.minIntervalRounds)
  return { tryLlm: intervalOk, allowFallback: intervalOk || !!args.nearHardOverflow }
}

export type PersistentBoundary =
  | { action: 'continue' }
  | { action: 'forced_final'; reason: string; hardToken?: boolean }
  | { action: 'checkpoint'; kind: 'rounds' | 'tokens' | 'both'; nextRoundThreshold: number; nextPromptThreshold: number }

export function evaluatePersistentBoundary(args: {
  toolRounds: number
  maxRounds: number
  maxRoundsExplicit: boolean
  /** 默认硬步数保险丝（不阻塞正常长任务节奏，但防换名/换路径死循环一路烧到千万 token）；0/缺省不启用 */
  defaultMaxRounds?: number
  usagePrompt: number
  tokenHard: number
  tokenHardExplicit: boolean
  /** persistent 默认累计 token 安全上限（0=关闭）；显式 token_hard 优先于它 */
  tokenFuse?: number
  /** 是否来自显式 persistent_token_hard（true 时按累计总输入判；false/缺省默认保险丝优先按 weightedBudgetTokens 加权口径判） */
  tokenFuseExplicit?: boolean
  /** 加权预算 tokens（未缓存全计 + 缓存×权重 + 输出，与 budgetTokensNow 同口径）；缺省退回 usagePrompt */
  weightedBudgetTokens?: number
  noProgressRounds: number
  stallRounds: number
  wallClockFuseMs: number
  wallElapsedMs: number
  /** 主循环滚动续期后的当前 deadline 剩余毫秒：提供时优先按它判定墙钟到期（Codex 滚动 deadline 模式） */
  remainingWallMs?: number
  nextCheckpointRound: number
  nextCheckpointPrompt: number
  checkpointRounds: number
  checkpointTokenStep: number
}): PersistentBoundary {
  if (args.tokenHardExplicit && args.usagePrompt >= args.tokenHard) {
    return { action: 'forced_final', hardToken: true, reason: `本轮累计输入 ${Math.round(args.usagePrompt / 10000)} 万 tokens，已达显式硬上限` }
  }
  if (args.maxRoundsExplicit && args.toolRounds >= args.maxRounds) {
    return { action: 'forced_final', reason: `工具轮数达到显式上限 ${args.maxRounds}` }
  }
  const defMax = Number(args.defaultMaxRounds) || 0
  if (!args.maxRoundsExplicit && defMax > 0 && args.toolRounds >= defMax) {
    return { action: 'forced_final', reason: `工具轮数达到长任务默认步数保险丝 ${defMax} 轮（如需继续更长任务可显式传 max_rounds）` }
  }
  const fuseTok = Number(args.tokenFuse || 0)
  if (fuseTok > 0) {
    const useWeighted = !args.tokenFuseExplicit && args.weightedBudgetTokens != null
    const cur = useWeighted ? Math.max(0, Number(args.weightedBudgetTokens) || 0) : args.usagePrompt
    if (cur >= fuseTok) {
      const reason = useWeighted
        ? `本轮加权累计预算 ${Math.round(cur / 10000)} 万 tokens（含缓存账面累计输入 ${Math.round(args.usagePrompt / 10000)} 万），已达 persistent 默认安全上限（默认 ${Math.round(fuseTok / 10000)} 万加权预算，可用 persistent_token_hard 调整，0 关闭）`
        : `本轮累计输入 ${Math.round(args.usagePrompt / 10000)} 万 tokens，已达 persistent 安全上限（${args.tokenFuseExplicit ? '显式' : '默认'}上限 ${Math.round(fuseTok / 10000)} 万，可用 persistent_token_hard 调整，0 关闭）`
      return { action: 'forced_final', hardToken: true, reason }
    }
  }
  if (args.remainingWallMs != null && args.wallClockFuseMs > 0 && args.remainingWallMs <= 0) {
    const mins = args.wallClockFuseMs / 60000
    const fuseTxt = mins >= 1 ? `${Math.round(mins)} 分钟` : `${Math.max(1, Math.round(args.wallClockFuseMs / 1000))} 秒`
    return { action: 'forced_final', reason: `连续运行已达墙钟保险丝 ${fuseTxt}（当前预算窗口到期且未再续期）` }
  }
  if (args.wallClockFuseMs > 0 && args.wallElapsedMs >= args.wallClockFuseMs) {
    const mins = args.wallClockFuseMs / 60000
    const fuseTxt = mins >= 1 ? `${Math.round(mins)} 分钟` : `${Math.max(1, Math.round(args.wallClockFuseMs / 1000))} 秒`
    return { action: 'forced_final', reason: `连续运行已达墙钟保险丝 ${fuseTxt}` }
  }
  if (args.noProgressRounds >= args.stallRounds) {
    return { action: 'forced_final', reason: `连续 ${args.noProgressRounds} 轮没有产生新的文件改动、新命令输出或新探索结果，判定在原地打转` }
  }
  const roundHit = args.toolRounds >= args.nextCheckpointRound
  const tokenHit = args.usagePrompt >= args.nextCheckpointPrompt
  if (roundHit || tokenHit) {
    const nextRoundThreshold = roundHit
      ? (Math.floor(args.toolRounds / args.checkpointRounds) + 1) * args.checkpointRounds
      : args.nextCheckpointRound
    const nextPromptThreshold = tokenHit
      ? (Math.floor(args.usagePrompt / args.checkpointTokenStep) + 1) * args.checkpointTokenStep
      : args.nextCheckpointPrompt
    return {
      action: 'checkpoint',
      kind: roundHit && tokenHit ? 'both' : roundHit ? 'rounds' : 'tokens',
      nextRoundThreshold,
      nextPromptThreshold,
    }
  }
  return { action: 'continue' }
}

const HANDOFF_CONTINUE_RE = /(?:回|回复|发)\s*[「『"']?继续|继续的话我会|请(?:你|您)继续|再(?:发|说)一次?「?继续/
const CLAIMED_LIMIT_RE = /工具轮数(?:到|已达|达到)上限|轮数(?:已)?到上限|工具轮.{0,4}(?:耗尽|用完)|已达.{0,6}轮.{0,4}上限/
const SELF_UNFINISHED_RE = /(?:遗留|未完成|尚未|还没|未复检|没复检|没来得及|未截图(?:确认|复检)|没重新截图确认|下一步(?:计划|动作|我会|先)|我会(?:复检|继续|再))/

/** Codex `PersistentTurnBudgetState` 式 deadline 滚动续期：距上次刷新达到 refreshMs 就把 deadline 顺延到 now + budgetMs，并生成 Codex 同款文案。 */
export function refreshPersistentDeadlineIfDue(args: {
  nowMs: number
  lastRefreshMs: number
  budgetMs: number
  refreshMs: number
}): { refreshed: boolean; lastRefreshMs: number; deadlineMs: number; message: string } {
  if (args.budgetMs <= 0 || args.refreshMs <= 0 || args.nowMs - args.lastRefreshMs < args.refreshMs) {
    return { refreshed: false, lastRefreshMs: args.lastRefreshMs, deadlineMs: 0, message: '' }
  }
  const deadlineMs = args.nowMs + args.budgetMs
  return {
    refreshed: true,
    lastRefreshMs: args.nowMs,
    deadlineMs,
    message: `The task deadline is ${new Date(deadlineMs).toISOString()}.`,
  }
}

/** persistent 模型在工具仍可用、未达保险丝时用「回继续」或虚假的「轮数到上限」提前交棒时，拦回继续执行（有连续上限防死循环）。 */
export function evaluatePersistentEarlyStop(input: {
  enabled: boolean
  forcedFinal: boolean
  cancelled: boolean
  toolRounds: number
  defaultMaxRounds: number
  text: string
  pendingTodos?: string[]
  consecutiveNudges: number
  maxConsecutiveNudges?: number
}): { nudge: boolean; reason: string; tip: string } {
  const none = { nudge: false, reason: '', tip: '' }
  if (!input.enabled || input.forcedFinal || input.cancelled) return none
  const maxN = input.maxConsecutiveNudges ?? 3
  if (input.consecutiveNudges >= maxN) return none
  const text = String(input.text || '').trim()
  if (!text) return none
  const handoff = HANDOFF_CONTINUE_RE.test(text)
  const falseLimit = CLAIMED_LIMIT_RE.test(text) && (SELF_UNFINISHED_RE.test(text) || handoff)
  const todoLeft = (input.pendingTodos || []).filter(Boolean).slice(0, 5)
  const todoUnfinished = todoLeft.length > 0 && (handoff || SELF_UNFINISHED_RE.test(text))
  if (!handoff && !falseLimit && !todoUnfinished) return none
  const capText = input.defaultMaxRounds > 0 ? `显式保险丝 ${input.defaultMaxRounds} 轮` : '思考档不设工具轮数上限'
  const todoPart = todoLeft.length ? `当前未完成 Todo：${todoLeft.join('；')}。` : ''
  return {
    nudge: true,
    reason: falseLimit ? 'persistent_false_limit_claim' : 'persistent_handoff_text',
    tip: `（系统拦截提前收尾）当前工具仍然可用、并未到达任何轮数或 token 上限（你已执行 ${input.toolRounds} 个工具轮，${capText}；思考档只代表思考深度，上下文接近安全线会自动压缩滚动）。${falseLimit ? '你正文中关于「工具轮数到上限」的判断不成立。' : ''}${todoPart}你上面列出的「遗留 / 下一步」里属于当前就能执行的工作，请现在直接继续调用工具逐项完成并做真实复检（视觉改动必须重新 ws_browser screenshot 看图确认），正文不要再写「回继续」让用户手动续跑。只有当你确实已全部完成用户目标、或遇到必须用户本人介入的外部条件（如人工登录/需要用户拍板的方向分歧）时，才可再次交付正文。`,
  }
}

export interface PersistentTaskBoardInfo {
  goal: string
  toolRounds: number
  modifiedFiles: string[]
  lastWriteRound: number
  lastVerifyRound: number
  lastVerifyOk: boolean | null
  verifyKinds: string[]
  pendingTodo: string[]
  compactCount: number
  recentFailures?: string[]
}

export function buildPersistentTaskBoard(info: PersistentTaskBoardInfo): string {
  const goal = String(info.goal || '').trim().replace(/\s+/g, ' ').slice(0, 400)
  const files = info.modifiedFiles.slice(-12).map((s) => String(s).slice(0, 100)).join('、') || '暂无'
  const verifyState = info.lastVerifyRound < 0
    ? '本轮尚未运行验证命令'
    : info.lastVerifyOk === false
      ? `最近一次验证未通过（第 ${info.lastVerifyRound} 工具轮，类型 ${info.verifyKinds.join('/') || '未知'}），需先修复`
      : `最近一次验证通过（第 ${info.lastVerifyRound} 工具轮，类型 ${info.verifyKinds.join('/') || '未知'}）`
  const todos = info.pendingTodo.filter(Boolean).slice(0, 8).map((t) => `- ${String(t).slice(0, 80)}`).join('\n') || '- （未显式维护 Todo；根据目标自行核对剩余步骤）'
  const fails = (info.recentFailures || []).slice(-4).map((f) => `- ${String(f).slice(0, 120)}`).join('\n')
  return [
    '【Task Board · 长任务结构化状态板（代码维护，压缩后以此为准）】',
    `原始目标：${goal || '继续完成用户当前任务'}`,
    `进度计数：已执行工具轮 ${info.toolRounds}（最后写文件第 ${info.lastWriteRound} 轮），轮内上下文压缩第 ${info.compactCount} 次`,
    `已改动文件：${files}`,
    `验证状态：${verifyState}`,
    `未完成待办：\n${todos}`,
    ...(fails ? [`最近失败教训（避免原样重试）：\n${fails}`] : []),
    '执行纪律：精确数值累加/统计优先写入本地进度文件并用工具或脚本分段验算，不靠纯心算跨轮累加；收尾汇报前必须核对用户指定的交付文件与产物已真实写入落盘。',
  ].join('\n')
}

export function buildPersistentCheckpointMessage(board: string, kind: 'rounds' | 'tokens' | 'both'): string {
  return `（系统长任务节奏盘点：${kind === 'tokens' ? '累计处理量跨过一个检查点' : kind === 'rounds' ? '工具轮数到达阶段检查点' : '阶段检查点'}。长任务不会因为轮数或累计 token 被强制终止，请勿急着收尾。这是附在工具结果后的系统提醒，不是新的用户提问；请继续调用工具推进任务，不要只用文字回复就结束任务。请花很短的时间核对下面的状态板：确认当前方向仍对齐原始目标、Todo 是否已同步最新进度（可用 todo_write 更新）；若有刚做完的小阶段请跑一次最小验证，随后直接继续推进剩余未完成事项。）\n\n${board}`
}
