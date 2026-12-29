// persistent（持续档）非 CU 长任务策略：对齐 Codex/ChatGPT 长任务设计——
// 上下文窗口靠「反复压缩 + Goal/Task Board」滚动，不把「累计输入 token / 工具轮数」当任务终点。
// 任务只在「模型自己完成 / 额度耗尽 / 用户停止 / 全局真打转 / 显式参数或墙钟保险丝」时收口。

export interface PersistentPolicy {
  enabled: boolean
  upstreamTimeoutMs: number
  firstTokenTimeoutMs: number
  maxTokens: number
  wallClockFuseMs: number
  /** 累计输入 token 安全上限：persistent 不按软闸停任务，但必须有兜底天花板，防卡在「每轮换个新路径」的死循环里无限烧。
   *  默认 1000 万，可用 body/cfg 的 persistent_token_hard 调整，设 0 关闭。 */
  tokenFuse: number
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
      tokenFuse: 0,
      stallRounds: 5,
      checkpointRounds: 0,
      checkpointTokenStep: 0,
      compactMinIntervalRounds: 0,
      stallRetryMax: 1,
      reasoningHardCapChars: 12_000,
    }
  }
  const wallMsRaw = body.persistent_max_ms != null ? body.persistent_max_ms : body.persistent_max_minutes != null ? Number(body.persistent_max_minutes) * 60_000 : cfg.persistent_max_minutes != null ? Number(cfg.persistent_max_minutes) * 60_000 : undefined
  let wallClockFuseMs = 28_800_000
  if (wallMsRaw != null) {
    const n = Number(wallMsRaw)
    wallClockFuseMs = Number.isFinite(n) && n === 0 ? 0 : Number.isFinite(n) && n > 0 ? Math.min(86_400_000, Math.max(50, n)) : 28_800_000
  }
  const timeoutRaw = body.upstream_timeout_ms != null ? body.upstream_timeout_ms : cfg.persistent_upstream_timeout_ms
  const fuseTokRaw = body.persistent_token_hard != null ? body.persistent_token_hard : cfg.persistent_token_hard
  let tokenFuse = 10_000_000
  if (fuseTokRaw != null) {
    const n = Number(fuseTokRaw)
    tokenFuse = Number.isFinite(n) && n === 0 ? 0 : Number.isFinite(n) && n > 0 ? Math.min(100_000_000, Math.max(100_000, Math.trunc(n))) : 10_000_000
  }
  return {
    enabled: true,
    upstreamTimeoutMs: clampNum(timeoutRaw, 1_800_000, 60_000, 7_200_000),
    firstTokenTimeoutMs: clampNum(body.first_token_timeout_ms ?? cfg.persistent_first_token_timeout_ms, 120_000, 10_000, 600_000),
    maxTokens: clampNum(body.max_tokens, 65_536, 4_096, 128_000),
    wallClockFuseMs,
    tokenFuse,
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
  noProgressRounds: number
  stallRounds: number
  wallClockFuseMs: number
  wallElapsedMs: number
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
  if (fuseTok > 0 && args.usagePrompt >= fuseTok) {
    return { action: 'forced_final', hardToken: true, reason: `本轮累计输入 ${Math.round(args.usagePrompt / 10000)} 万 tokens，已达 persistent 安全上限（默认 ${Math.round(fuseTok / 10000)} 万，可用 persistent_token_hard 调整，0 关闭）` }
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
