// 集中式任务执行策略表（借鉴 Codex TurnContext / ExecCapturePolicy / MultiAgentMode 的「按任务类型一次解析出策略对象，循环只消费策略」思路）。
// 红线遵守：
// - 不改写用户选定的 thinkLevel / config.json；这里只放非思考档的执行预算与行为策略。
// - 非 CU 累计输入 token 软/硬预算闸默认保持关闭（0），只有显式 body.token_soft / body.token_hard 才生效。
// - CU 轮继续走现有 CU 专属规则，本表只提供统一标识，不覆盖 CU 的档位路由。

import { classifyTaskRhythm, wantsExplicitFullFile, type TaskRhythmKind } from './taskRhythm.js'

export type TurnPolicyKind =
  | 'chat'
  | 'single_shot'
  | 'quick_edit'
  | 'visual'
  | 'engineering'
  | 'reasoning'
  | 'plan'
  | 'persistent'
  | 'cu'

export interface TurnPolicy {
  kind: TurnPolicyKind
  maxRoundsDefault: number
  stallRoundsDefault: number
  tokenSoftDefault: number
  tokenHardDefault: number
  compact: { triggerRatio: number; maxTriggerTokens: number }
  fold: {
    intervalRounds: number
    pressure: number
    urgentPressure: number
    keepTools: number
    keepChars: number
    keepArgs: number
    keepArgChars: number
  }
  progressNudges: number[]
  rewriteGuard: { enabled: boolean; minChars: number }
  delegation: { enabled: boolean; proactiveHint: boolean }
}

const FOLD_DEFAULT = { intervalRounds: 8, pressure: 0.65, urgentPressure: 0.95, keepTools: 16, keepChars: 8000, keepArgs: 20, keepArgChars: 16000 }
const COMPACT_DEFAULT = { triggerRatio: 0.82, maxTriggerTokens: 240_000 }

// 思考档只是思考强度，不设默认工具轮数上限（maxRoundsDefault=0，仅显式 max_rounds 才限轮）；plan 模式单独保留 80 轮只读探索默认上限。
export const POLICY_TABLE: Record<'chat' | 'single_shot' | 'quick_edit' | 'visual' | 'engineering' | 'reasoning' | 'plan', TurnPolicy> = {
  chat: {
    kind: 'chat',
    maxRoundsDefault: 0,
    stallRoundsDefault: 5,
    tokenSoftDefault: 0,
    tokenHardDefault: 0,
    compact: { ...COMPACT_DEFAULT },
    fold: { ...FOLD_DEFAULT },
    progressNudges: [],
    rewriteGuard: { enabled: false, minChars: 16_000 },
    delegation: { enabled: false, proactiveHint: false },
  },
  single_shot: {
    kind: 'single_shot',
    maxRoundsDefault: 0,
    stallRoundsDefault: 5,
    tokenSoftDefault: 0,
    tokenHardDefault: 0,
    compact: { ...COMPACT_DEFAULT },
    fold: { ...FOLD_DEFAULT },
    progressNudges: [],
    // 用户明确要求一次性完整文件时，绝不用大文件重写保护去拦他
    rewriteGuard: { enabled: false, minChars: 16_000 },
    delegation: { enabled: true, proactiveHint: false },
  },
  quick_edit: {
    kind: 'quick_edit',
    maxRoundsDefault: 0,
    stallRoundsDefault: 5,
    tokenSoftDefault: 0,
    tokenHardDefault: 0,
    compact: { ...COMPACT_DEFAULT },
    fold: { ...FOLD_DEFAULT },
    progressNudges: [],
    rewriteGuard: { enabled: true, minChars: 16_000 },
    delegation: { enabled: true, proactiveHint: false },
  },
  visual: {
    kind: 'visual',
    maxRoundsDefault: 0,
    stallRoundsDefault: 5,
    tokenSoftDefault: 0,
    tokenHardDefault: 0,
    compact: { ...COMPACT_DEFAULT },
    fold: { ...FOLD_DEFAULT },
    progressNudges: [],
    rewriteGuard: { enabled: true, minChars: 16_000 },
    delegation: { enabled: true, proactiveHint: false },
  },
  engineering: {
    kind: 'engineering',
    maxRoundsDefault: 0,
    stallRoundsDefault: 5,
    tokenSoftDefault: 0,
    tokenHardDefault: 0,
    compact: { ...COMPACT_DEFAULT },
    fold: { ...FOLD_DEFAULT },
    progressNudges: [],
    rewriteGuard: { enabled: true, minChars: 16_000 },
    delegation: { enabled: true, proactiveHint: true },
  },
  reasoning: {
    kind: 'reasoning',
    maxRoundsDefault: 0,
    stallRoundsDefault: 5,
    tokenSoftDefault: 0,
    tokenHardDefault: 0,
    compact: { ...COMPACT_DEFAULT },
    fold: { ...FOLD_DEFAULT },
    progressNudges: [],
    rewriteGuard: { enabled: false, minChars: 16_000 },
    delegation: { enabled: true, proactiveHint: false },
  },
  plan: {
    kind: 'plan',
    maxRoundsDefault: 80,
    stallRoundsDefault: 8,
    tokenSoftDefault: 0,
    tokenHardDefault: 0,
    compact: { ...COMPACT_DEFAULT },
    fold: { ...FOLD_DEFAULT },
    progressNudges: [15, 30],
    rewriteGuard: { enabled: false, minChars: 16_000 },
    delegation: { enabled: true, proactiveHint: true },
  },
}

export interface ResolveTurnPolicyInput {
  userText: string
  hasWorkspace: boolean
  cuRequested: boolean
  planActive: boolean
  persistentLongTask: boolean
  persistentStallRounds: number
  baseMaxToolRounds: number
  rhythmKindOverride?: TaskRhythmKind
}

export function resolveTurnPolicy(inp: ResolveTurnPolicyInput): TurnPolicy {
  if (inp.cuRequested) {
    return {
      ...structuredClone(POLICY_TABLE.engineering),
      kind: 'cu',
      rewriteGuard: { enabled: false, minChars: 16_000 },
      delegation: { enabled: false, proactiveHint: false },
    }
  }
  if (inp.persistentLongTask) {
    return {
      ...structuredClone(POLICY_TABLE.engineering),
      kind: 'persistent',
      stallRoundsDefault: inp.persistentStallRounds,
      rewriteGuard: { enabled: !!inp.hasWorkspace, minChars: 16_000 },
    }
  }
  if (inp.planActive) return structuredClone(POLICY_TABLE.plan)
  const rhythm = inp.rhythmKindOverride !== undefined ? inp.rhythmKindOverride : classifyTaskRhythm(inp.userText, inp.hasWorkspace)
  let base: TurnPolicy
  switch (rhythm) {
    case 'single-shot': base = POLICY_TABLE.single_shot; break
    case 'quick-edit': base = POLICY_TABLE.quick_edit; break
    case 'visual': base = POLICY_TABLE.visual; break
    case 'engineering': base = POLICY_TABLE.engineering; break
    case 'reasoning': base = POLICY_TABLE.reasoning; break
    default: base = inp.hasWorkspace ? POLICY_TABLE.engineering : POLICY_TABLE.chat; break
  }
  const out = structuredClone(base)
  if (!inp.hasWorkspace || wantsExplicitFullFile(inp.userText)) out.rewriteGuard.enabled = false
  if (!inp.hasWorkspace) { out.delegation.enabled = false; out.delegation.proactiveHint = false }
  return out
}

// —— 子代理策略（Codex spawn_agent 契约对齐：默认思考按角色而不是继承主档 high、每次模型调用有独立瞬时重试上限）——
export const SUBAGENT_POLICY = {
  defaultThinkByRole: { explore: 'off', review: 'low', plan: 'low', coder: 'low' } as Record<string, string>,
  maxRoundsSingle: 8,
  maxRoundsSwarm: 6,
  maxAttemptsPerLlmCall: 3,
  backoffBaseMs: 1500,
  backoffMaxMs: 20_000,
  reportMaxChars: 6000,
  parentReportMaxChars: 3000,
  parallelReadOnlyMax: 6,
}

export function subagentThinkLevel(role: string, explicit?: string): string {
  const raw = String(explicit || '').trim()
  if (raw === 'persistent') return 'high'
  if (['off', 'low', 'medium', 'high', 'xhigh'].includes(raw)) return raw
  return SUBAGENT_POLICY.defaultThinkByRole[role] || 'low'
}

// —— 主动委派提示（借鉴 Codex MultiAgentMode::Proactive 的短提示：只在明确适合委派的任务注入一次，普通小改不打扰）——
const BROAD_EXPLORE_RE = /全仓|整个项目|整个工程|全局梳理|架构梳理|所有调用|哪些地方用|哪里用到|跨模块|摸清.*结构|全面排查|调研.*(?:代码|模块|工程)/i
const PARALLEL_SPLIT_RE = /(?:同时|并行|一起)(?:改|做|处理|实现|调研)|分别(?:改|做|实现|调研|分析)|(?:拆成|分成)\s*\d+\s*(?:个|块|部分)/i

export function delegationHintText(userText: string, policy: TurnPolicy): string {
  if (!policy.delegation.enabled || !policy.delegation.proactiveHint) return ''
  const t = String(userText || '')
  if (PARALLEL_SPLIT_RE.test(t)) {
    return '【子代理委派提示】用户目标含多个可并行的独立部分：只读调研可在同一轮并行发多个 ws_agent(kind="explore") 调用（服务端并行执行）；若涉及并行写文件，先 ws_tool_search 激活 ws_agents 并给每个 coder 互不重叠的 paths。各子代理在独立上下文里干活，你只汇总汇报。'
  }
  if (BROAD_EXPLORE_RE.test(t)) {
    return '【子代理委派提示】本轮涉及大范围代码探索：优先用 ws_agent（kind=explore，task 里写清要查的问题与希望返回的文件:行号清单）派只读子代理在独立上下文里检索，避免把十几个文件全文塞进主上下文；拿到结论后再由你定点读写。'
  }
  return ''
}

/** 单轮联网检索上限：深度研究/持续任务给 8 次额度避免搜到一半断粮；普通问答/工程小改仍保持 4 次防换词重搜烧轮次。 */
export function searchCallsLimitForPolicy(policy: Pick<TurnPolicy, 'kind'>): number {
  return policy.kind === 'persistent' || policy.kind === 'reasoning' ? 8 : 4
}

// —— 大 HTML / 大文件整文件重写保护（纯函数，供 chat 主循环调用与单测）——
export interface LargeRewriteCheckInput {
  policy: TurnPolicy
  contentChars: number
  existedCharsBeforeTurn: number
  alreadyFullWrittenThisTurn: boolean
  alreadyNudgedThisTurn: boolean
  userWantsFullFile: boolean
}

export function checkLargeFullRewrite(inp: LargeRewriteCheckInput): { block: boolean; reason: string } {
  const g = inp.policy.rewriteGuard
  if (!g.enabled || inp.userWantsFullFile) return { block: false, reason: '' }
  if (inp.contentChars < g.minChars) return { block: false, reason: '' }
  if (inp.alreadyNudgedThisTurn) return { block: false, reason: '' }
  if (!inp.alreadyFullWrittenThisTurn && inp.existedCharsBeforeTurn < g.minChars) return { block: false, reason: '' }
  const scene = inp.alreadyFullWrittenThisTurn ? '本轮已经对同一文件做过整文件覆盖' : '这是磁盘上已存在的大文件'
  return {
    block: true,
    reason:
      `【已拦截整文件重写以保护上下文与防误删】目标${scene}（新内容约 ${Math.round(inp.contentChars / 1000)}k 字符）。整文件重发会重复输出上万 token、容易撞 max_tokens 截断并覆盖无关代码。` +
      `请改用 ws_edit_file：把本次所有要改的地方合并进一个 edits=[{old,new}] 数组一次提交（old 取自最新文件原文、唯一；可先用 ws_read_file 按行段精确读取待改处）。` +
      `若用户明确要求整体重写、或确实无法局部表达，可在下次 ws_write_file 加 full_rewrite=true 放行一次。`,
  }
}
