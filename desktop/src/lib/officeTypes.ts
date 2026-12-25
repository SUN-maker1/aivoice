export interface OfficeAvatar {
  robot: boolean
  hair: number
  outfit: number
  skin: string
  hairColor: string
  shirt: string
  accent: string
  accessory?: number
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

export interface OfficeCharacter {
  id: string
  ord?: number
  name: string
  role: string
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
  kind: 'work' | 'summary'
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
  usage: null | { prompt: number; completion: number; cached: number; cost: number | null; model: string; provider: string; thinking: string }
  model: string
  thinking: string
  wsId: string
  writeScopes?: string[]
  useWorktree?: boolean
  waitingReason?: string
  execWsId?: string
  worktree?: OfficeWorktreeInfo | null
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
