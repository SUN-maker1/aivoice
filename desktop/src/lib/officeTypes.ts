export type OfficeSpecies = 'human' | 'robot' | 'cat' | 'dog' | 'penguin' | 'fox'

export interface OfficeAvatar {
  robot: boolean
  species?: OfficeSpecies
  /** 五官/发型序号版本：2 为精选自然人类部件库序号；无此字段视为旧版序号自动迁移 */
  avVer?: number
  /** 精选 3D 发型序号（0..19） */
  hair: number
  /** 服装 0..7（0..4 保留原有含义） */
  outfit: number
  /** 体型基底：0 直筒裤装体 / 1 柔美裙裤体（缺省按 outfit=7 推断） */
  bodyType?: number
  skin: string
  hairColor: string
  shirt: string
  accent: string
  /** 头饰/耳饰：0 无 / 2 耳机 / 3 蝴蝶发夹 / 7 发箍 / 8 星发夹（兼容旧值 1/4/5/6 为眼镜时由 glasses 归一处理） */
  accessory?: number
  /** 独立眼镜：0 无 / 1 圆框 / 2 方框 / 3 半框 / 4 墨镜 / 5 金丝细框 / 6 多边形框（缺省从旧 accessory 迁移） */
  glasses?: number
  /** 脸型预设标签 0..15 */
  face?: number
  /** 眼型 0..11（v2 精选自然人类眼型） */
  eyes?: number
  /** 眉形 0..9（v2 精选自然眉） */
  brows?: number
  /** 嘴型 0..11（v2 精选自然人类嘴型） */
  mouth?: number
  /** 腮红样式：0 无 / 1 椭圆淡腮红 / 2 明显腮红 / 3 圆团粉扑 */
  blush?: number
  eyeColor?: string
  /** 鼻型 0..7（v2 精选自然鼻型，7 为无鼻） */
  nose?: number
  /** 胡子 0..5（5 绅士络腮八字胡） */
  beard?: number
  /** 痣开关/位置预设 0..3（实际位置受 moleX/moleY 微调） */
  mole?: number

  // —— 以下细调参数统一为 0..100 整数（50 为标准居中），旧存档缺省自动取默认 ——
  headW?: number
  headH?: number
  chinSharp?: number
  jawW?: number
  cheekFull?: number
  foreheadH?: number
  headSize?: number
  eyeSize?: number
  eyeAspect?: number
  eyeGap?: number
  eyeY?: number
  eyeTilt?: number
  pupilSize?: number
  browThick?: number
  browLen?: number
  browGap?: number
  browY?: number
  browTilt?: number
  noseSize?: number
  noseY?: number
  noseTone?: number
  mouthW?: number
  mouthH?: number
  mouthY?: number
  blushSize?: number
  blushAmt?: number
  beardSize?: number
  moleX?: number
  moleY?: number
  glassesSize?: number
  bangLen?: number
  hairVol?: number
  bodyH?: number
  bodyW?: number
  shoulderW?: number

  // —— 颜色扩展（字符串十六进制色，部分留空表示跟随发色） ——
  pantsColor?: string
  browColor?: string
  beardColor?: string
  blushColor?: string
  mouthColor?: string
  glassesColor?: string
}

export type OfficePhase = 'idle' | 'thinking' | 'research' | 'writing' | 'command' | 'executing' | 'waiting' | 'error' | 'celebrate' | 'meeting'

export interface PendingOfficeCard {
  kind: 'confirm' | 'choice'
  id: string
  card: Record<string, any>
  taskId: string
}

export interface CharRuntime {
  phase: OfficePhase
  activityText: string
  taskId: string | null
  groupId: string | null
  model: string
  contextUsed: number
  contextWindow: number
  bubble: string
  bubbleKind: 'work' | 'alert' | ''
  bubbleUntil: number
  pendingCard: PendingOfficeCard | null
  meetingId?: string | null
  meetingSeat?: number | null
  meetingSpeakerId?: string | null
  speaking?: boolean
  updatedAt: number
}

export interface OfficeAchievementTrophy {
  id: string
  label: string
  desc: string
  color: string
  icon: string
}

export interface OfficeCharAchievements {
  level: number
  title: string
  color: string
  nextTitle: string | null
  nextAt: number | null
  prevMin: number
  trophies: OfficeAchievementTrophy[]
}

export interface OfficeCharacter {
  id: string
  ord?: number
  name: string
  role: string
  department?: string
  achievements?: OfficeCharAchievements
  specialty: string
  persona: string
  speechStyle?: string
  catchphrase?: string[]
  avatar: OfficeAvatar
  deskIndex: number | null
  isManager: boolean
  model: string
  providerId: string
  thinking: string
  lockModel: boolean
  temperature: number | null
  contextTurns: number
  contextMaxTokens: number
  contextSources: { persona: boolean; bulletin: boolean; history: boolean; taskPacket: boolean; memories: boolean }
  permission: 'readonly' | 'ask' | 'auto'
  capabilities: string[]
  customTools: string[]
  wsId: string
  writeScopes?: string[]
  maxRounds: number
  memoryNotes: Array<{ id: string; text: string; ts: number }>
  stats: { done: number; failed: number; tokens: number; cost: number }
  social?: { chatty: number; sociable: number }
  createdAt?: number
  updatedAt?: number
  runtime?: CharRuntime
}

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'stopped' | 'skipped'

export interface OfficeTask {
  id: string
  groupId: string
  kind: 'work' | 'summary' | 'review'
  isAssist?: boolean
  assistParentId?: string
  characterId: string
  title: string
  prompt: string
  expected?: string
  mode: string
  dependsOn: string[]
  status: TaskStatus
  phase: string
  steps: Array<{ ts: number; name: string; text: string; ok?: boolean; done: boolean }>
  report: string
  liveText?: string
  error: string
  files: string[]
  deliverables: Array<{ name: string; kind: 'report' | 'html' | 'file'; index: number; path?: string; size?: number }>
  runLogs?: Array<{ cmd: string; output: string; exit?: number | null; ts: number }>
  usage: null | { prompt: number; completion: number; cached: number; cost: number | null; model: string; provider: string; thinking: string }
  model: string
  thinking: string
  wsId: string
  writeScopes?: string[]
  useWorktree?: boolean
  waitingReason?: string
  execWsId?: string
  worktree?: OfficeWorktreeInfo | null
  reworkCount?: number
  lastFeedback?: string
  lastReportSnapshot?: string
  reviewStatus?: '' | 'approved' | 'rejected'
  reviews?: Array<{ ts: number; reviewer: string; approved: boolean; feedback: string }>
  attempt: number
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  updatedAt: number
}

export interface OfficeWorktreeInfo {
  wsId: string
  mainWsId?: string
  mainPath?: string
  path: string
  branch: string
  baseCommit: string
  headCommit?: string
  hasChanges?: boolean
  filesChanged?: string[]
  stat?: string
  diffPreview?: string
  patchFile?: string
  merged?: boolean
  mergedAt?: number
  mergeCommit?: string
  cleaned?: boolean
  cleanedAt?: number
  createdAt?: number
}

export interface PlanDraftItem {
  title: string
  prompt: string
  expected?: string
  assigneeId: string
  dependsOn: number[]
  writeScopes?: string[]
}

export interface OfficeGroup {
  id: string
  mode: 'manager' | 'parallel' | 'broadcast'
  prompt: string
  title: string
  summary: string
  status: 'planning' | 'awaiting_plan' | 'running' | 'done' | 'failed' | 'stopped'
  confirmPlan: boolean
  candidateIds: string[]
  managerId: string
  taskIds: string[]
  summaryTaskId: string
  finalReport: string
  error: string
  planDraft: PlanDraftItem[]
  wsId?: string
  useWorktree?: boolean
  sourceMeetingId?: string
  phaseText?: string
  createdAt: number
  updatedAt: number
  finishedAt?: number | null
  subtasks?: OfficeTask[]
  summaryTask?: OfficeTask | null
  reviewStatus?: string
  reviewFeedback?: string
  autoReview?: boolean
  reviewerId?: string
  maxReviewRounds?: number
  reviewRound?: number
  reviewCount?: number
  autoReworkCount?: number
  reviewSummary?: string
  reviewTaskId?: string
  reviewPassed?: boolean
}

export interface OfficeBlackboardEntry {
  id: string
  kind: string
  text: string
  pinned: boolean
  authorCharId: string
  authorName: string
  taskId: string
  sopKey?: string
  ts: number
}

export interface OfficeRoutine {
  id: string
  name: string
  prompt: string
  mode: 'direct' | 'manager' | 'broadcast' | 'auto'
  targetIds: string[]
  wsId: string
  scheduleType: 'interval' | 'daily'
  intervalMinutes: number
  dailyTime: string
  enabled: boolean
  useWorktree: boolean
  confirmPlan: boolean
  lastRunAt: number | null
  nextRunAt: number
  runCount: number
  successCount: number
  failCount: number
  consecutiveErrors: number
  lastStatus: string
  lastMessage: string
  lastTaskId: string
  lastGroupId: string
  activeTaskIds?: string[]
  activeGroupId?: string
  createdAt: number
  updatedAt: number
}

export interface OfficeMeetingTurn {
  characterId: string
  round: number
  text: string
  error?: string
  ts: number
}

export interface OfficeMeeting {
  id: string
  topic: string
  hostId: string
  participantIds: string[]
  rounds: number
  maxCalls: number
  callsUsed: number
  status: 'running' | 'done' | 'stopped' | 'failed'
  currentRound: number
  currentSpeakerId?: string
  opening: string
  turns: OfficeMeetingTurn[]
  summary: string
  conclusions: string[]
  actionItems: PlanDraftItem[]
  error?: string
  usageTotal: { prompt: number; completion: number; cost: number }
  convertedGroupId?: string
  createdAt: number
  updatedAt: number
  finishedAt?: number | null
}

export interface OfficeSettings {
  teamName: string
  bulletin: string
  ambient: boolean
  lighting: 'day' | 'sunset' | 'night'
  concurrency: number
  managerId?: string
  routinesEnabled?: boolean
  autoReview?: boolean
  peerAssist?: boolean
  floorTheme?: 'cream' | 'mint' | 'cafe' | 'cyber'
}

export interface OfficeResultItem {
  key: string
  name: string
  kind: 'html' | 'md' | 'csv' | 'code' | 'report'
  source: 'deliverable' | 'workspace'
  index?: number
  relPath?: string
  size?: number
}

export interface DeliverableCard {
  taskId: string
  groupId: string
  title: string
  characterId: string
  finishedAt: number
  report: string
  items: OfficeTask['deliverables']
}

export interface OfficeState {
  ok: boolean
  settings: OfficeSettings
  characters: OfficeCharacter[]
  groups: OfficeGroup[]
  tasks: OfficeTask[]
  deliverables: DeliverableCard[]
  meetings?: OfficeMeeting[]
  routines?: OfficeRoutine[]
  blackboard?: OfficeBlackboardEntry[]
  usageToday: { cost: number; tokens: number }
  counts: { working: number; needsYou: number; idle: number }
}

export interface CapabilitySpec {
  id: string
  label: string
  desc: string
  icon: string
  tools: string[]
}

export interface OfficeMeta {
  ok: boolean
  capabilities: CapabilitySpec[]
  templates: Array<Partial<OfficeCharacter> & { key: string; name: string; role: string }>
  tools: Array<{ name: string; description: string; source: string; core: boolean }>
  providers: Array<{ id: string; name: string; models: string[] }>
  models: Array<{ model: string; providerId: string; providerName: string; label: string }>
  defaultModel: string
  workspaces: Array<{ id: string; name: string; path: string; perm?: string }>
}

export interface ContextPreviewData {
  ok: boolean
  characterId: string
  model: string
  providerLabel: string
  thinking: string
  permission: string
  wsId: string
  wsName: string
  toolCount: number
  contextTokens: number
  contextWindow: number
  segments: Array<{ key: string; label: string; tokens: number; chars: number; content: string; enabled: boolean; messageCount?: number; droppedCount?: number }>
}

export const OFFICE_PHASE_META: Record<OfficePhase, { label: string; color: string }> = {
  idle: { label: '空闲', color: '#8d99ae' },
  thinking: { label: '思考中', color: '#8b7cf6' },
  research: { label: '查资料', color: '#3fa7d6' },
  writing: { label: '写代码/文档', color: '#4db6a3' },
  command: { label: '跑命令', color: '#e09f3e' },
  executing: { label: '执行工具', color: '#5b8def' },
  waiting: { label: '等你处理', color: '#f4a261' },
  error: { label: '异常', color: '#e76f51' },
  celebrate: { label: '刚完成', color: '#6bcb77' },
  meeting: { label: '开会中', color: '#e09f3e' },
}

export function taskStatusMeta(s: string): { label: string; tone: string } {
  switch (s) {
    case 'queued': return { label: '排队中', tone: 'muted' }
    case 'running': return { label: '进行中', tone: 'run' }
    case 'done': return { label: '已完成', tone: 'ok' }
    case 'failed': return { label: '失败', tone: 'bad' }
    case 'stopped': return { label: '已停止', tone: 'muted' }
    case 'skipped': return { label: '已跳过', tone: 'muted' }
    default: return { label: s || '未知', tone: 'muted' }
  }
}

export function shortModelName(m: string): string {
  const s = String(m || '')
  if (!s) return '跟随主模型'
  return s.split('/').pop() || s
}
