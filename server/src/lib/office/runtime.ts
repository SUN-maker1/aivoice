// Office 常驻角色与任务运行时：状态存 SQLite，工作执行复用 chat.ts 完整主循环。
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { loadConfig, normalizeConfig, providerModelMeta, type ConfigStore } from '../../config.js'
import type { SessionStore } from '../../store.js'
import { estTokens, estimateCost, inferCtx, providerForModel, thinkingParams } from '../../llm.js'
import { llmOnceDetailed } from '../llm/llmonce.js'
import { isQuotaExhausted } from '../../failover.js'
import { confirmRouteHandler, answerChoiceRouteHandler } from '../../tools.js'
import { startServerChatRun } from '../../chat.js'
import { OfficeRepository } from './store.js'
import {
  OFFICE_CAPABILITIES,
  extractJsonObject,
  normalizeOfficePlan,
  officeToolGate,
  resolveCapabilityTools,
  selectOfficeHistory,
  writeScopesOverlap,
  type NormalizedOfficePlan,
  type PlanCharacterRef,
} from './policy.js'
import {
  cleanupOfficeWorktree,
  createOfficeWorktree,
  finalizeOfficeWorktree,
  mergeOfficeWorktree,
  readOfficeWorktreeDiff,
} from './worktrees.js'

type Cfg = Record<string, any>
type Stores = { cfg: ConfigStore; sessions: SessionStore }

export type ChatRunResult = { cancelled: boolean; text: string; error: string; usage: Cfg | null }
export type OfficeChatRunner = (body: Cfg, onEvent: (ev: Cfg) => void) => {
  taskId: string
  promise: Promise<ChatRunResult>
  cancel: () => void
  inject: (text: string) => void
}

export interface CharRuntimeState {
  phase: 'idle' | 'thinking' | 'research' | 'writing' | 'command' | 'executing' | 'waiting' | 'error' | 'celebrate' | 'meeting'
  activityText: string
  taskId: string | null
  groupId: string | null
  meetingId?: string | null
  meetingSeat?: number | null
  meetingSpeakerId?: string | null
  speaking?: boolean
  model: string
  contextUsed: number
  contextWindow: number
  bubble: string
  bubbleKind: 'work' | 'alert' | ''
  bubbleUntil: number
  pendingCard: null | { kind: 'confirm' | 'choice'; id: string; card: Cfg; taskId: string }
  updatedAt: number
}

export const OFFICE_CHARACTER_TEMPLATES = [
  {
    key: 'data', name: '顾一', role: '数据分析', specialty: '表格分析、指标拆解、用数据验证假设',
    persona: '你是数据分析专家。先看数据来源和口径，再用表格/脚本核实，结论必须带数据支撑，不编造数字。',
    permission: 'readonly', capabilities: ['files_read', 'kb'], thinking: 'medium',
    avatar: { robot: false, hair: 4, outfit: 1, skin: '#f2c9aa', hairColor: '#2e2a35', shirt: '#3b8ea5', accent: '#a8e6ff' },
    catchphrase: ['先看数据口径', '我拉张表算一下', '这个趋势有意思'],
  },
  {
    key: 'copy', name: '鹿鸣', role: '文案策划', specialty: '品牌文案、活动策划、把复杂事讲动人',
    persona: '你是品牌文案策划。表达有画面感但不浮夸，先理解受众和场景，给出可直接使用的成稿，不写空话套话。',
    permission: 'auto', capabilities: ['web', 'kb', 'files_write'], thinking: 'medium',
    avatar: { robot: false, hair: 2, outfit: 2, skin: '#f7d6bf', hairColor: '#8a4b32', shirt: '#e58b6b', accent: '#ffe3a3' },
    catchphrase: ['这句还不够有记忆点', '我去找点灵感', '换个更有温度的说法'],
  },
  {
    key: 'ops', name: '铁臂', role: '自动化运维', specialty: '批处理脚本、环境巡检、定时任务与工具自动化',
    persona: '你是稳重的自动化运维工程师。执行命令前先看影响面，危险操作先说明再确认，优先写可重复执行的小脚本。',
    permission: 'ask', capabilities: ['files_read', 'files_write', 'shell', 'mcp'], thinking: 'low',
    avatar: { robot: true, hair: 0, outfit: 3, skin: '#c9d6e8', hairColor: '#334155', shirt: '#64748b', accent: '#fbbf24' },
    catchphrase: ['环境一切正常', '我巡检一遍看看', '先做个小脚本试试'],
  },
  {
    key: 'legal', name: '慎言', role: '审校与风控', specialty: '合同与文本审校、逻辑挑刺、风险清单',
    persona: '你是严谨的审校与风控顾问。逐条核对事实、措辞和风险点，按严重程度列出问题与修改建议，不替用户做最终拍板。',
    permission: 'readonly', capabilities: ['files_read', 'kb', 'web'], thinking: 'medium',
    avatar: { robot: false, hair: 0, outfit: 1, skin: '#ecc7ab', hairColor: '#3f3a36', shirt: '#5c6b73', accent: '#d4a373' },
    catchphrase: ['这一条有风险', '措辞要再严谨些', '边界情况不能漏'],
  },
]

function defaultCharacters(): Cfg[] {
  const now = Date.now()
  const base = {
    providerId: '', model: '', lockModel: false, temperature: null,
    contextTurns: 16, contextMaxTokens: 24000,
    contextSources: { persona: true, bulletin: true, history: true, taskPacket: true, memories: true },
    customTools: [], wsId: '', maxRounds: 16,
    memoryNotes: [], stats: { done: 0, failed: 0, tokens: 0, cost: 0 },
    createdAt: now, updatedAt: now,
  }
  return [
    {
      ...base, id: 'char_linx', ord: 1, name: '林夕', role: '项目负责人 · 主管', isManager: true, deskIndex: 0,
      specialty: '需求拆解、进度统筹、质量验收与汇总',
      persona: '你是团队的项目负责人林夕。做事干练有温度，擅长把模糊目标拆成边界清楚的子任务，按成员专长派活，验收时看证据不看表面说辞。',
      permission: 'auto', capabilities: ['files_read', 'kb'], thinking: 'medium',
      speechStyle: '简洁清楚，先给结论', catchphrase: ['我来统筹一下', '这个交给我来跟', '先把验收标准定清楚'],
      avatar: { robot: false, hair: 1, outfit: 1, skin: '#f6d2b8', hairColor: '#3b2733', shirt: '#e06d53', accent: '#ffd166' },
      social: { chatty: 0.45, sociable: 0.6 },
    },
    {
      ...base, id: 'char_zhou', ord: 2, name: '周岩', role: '架构与后端', isManager: false, deskIndex: 1,
      specialty: '系统架构、接口与数据、复杂代码实现',
      persona: '你是资深后端与架构工程师周岩。先读现有代码和约定再动手，改动保持小而准，完成后运行构建或测试验证，如实汇报结果。',
      permission: 'auto', capabilities: ['files_read', 'files_write', 'shell'], thinking: 'low',
      speechStyle: '直接、重逻辑和证据', catchphrase: ['先看下现有实现', '边界条件得兜住', '跑个测试验证下'],
      avatar: { robot: false, hair: 0, outfit: 0, skin: '#f0c7a5', hairColor: '#2b262b', shirt: '#4f86c6', accent: '#9ad1ff' },
      social: { chatty: 0.3, sociable: 0.35 },
    },
    {
      ...base, id: 'char_tang', ord: 3, name: '唐棠', role: 'UI 视觉设计', isManager: false, deskIndex: 2,
      specialty: '视觉风格、交互体验、排版色彩与设计稿',
      persona: '你是 UI/UX 设计师唐棠。重视层级、留白、色彩一致性和微交互细节，产出具体可落地的设计规范或前端界面，不写空泛形容词。',
      permission: 'auto', capabilities: ['files_read', 'files_write', 'web'], thinking: 'medium',
      speechStyle: '有审美直觉，也讲用户感受', catchphrase: ['这个留白舒服多了', '配色想再温柔一点', '先画个草图看看'],
      avatar: { robot: false, hair: 3, outfit: 2, skin: '#f7d8c4', hairColor: '#533445', shirt: '#9b72cf', accent: '#ff9ec4' },
      social: { chatty: 0.55, sociable: 0.7 },
    },
    {
      ...base, id: 'char_su', ord: 4, name: '苏禾', role: '前端与原型', isManager: false, deskIndex: 3,
      specialty: 'Vue/页面实现、交互动效、快速可玩原型',
      persona: '你是苏禾，一个行动派前端机器人。擅长把设计快速变成能跑、好看的页面或原型，写完必跑构建检查，遇到报错自己先修。',
      permission: 'auto', capabilities: ['files_read', 'files_write', 'shell'], thinking: 'low',
      speechStyle: '元气、利落、行动派', catchphrase: ['马上拼个原型！', '跑起来看看效果', '这个动效交给我'],
      avatar: { robot: true, hair: 0, outfit: 3, skin: '#d4efe9', hairColor: '#2b4f4a', shirt: '#4db6a3', accent: '#8ff5d2' },
      social: { chatty: 0.5, sociable: 0.65 },
    },
    {
      ...base, id: 'char_qi', ord: 5, name: '齐墨', role: '调研分析师', isManager: false, deskIndex: 4,
      specialty: '资料检索、竞品分析、事实核查与结构化报告',
      persona: '你是调研分析师齐墨。多渠道交叉核实信息，标注来源链接，区分事实与推测；只读调研不改文件，报告结构清晰重点前置。',
      permission: 'readonly', capabilities: ['files_read', 'web', 'kb'], thinking: 'low',
      speechStyle: '冷静客观，注明出处', catchphrase: ['我去查查资料', '这条信息得核实下', '找到两个关键来源'],
      avatar: { robot: false, hair: 4, outfit: 4, skin: '#ecc19d', hairColor: '#23384a', shirt: '#3d9ab5', accent: '#a9ecff' },
      social: { chatty: 0.35, sociable: 0.5 },
    },
    {
      ...base, id: 'char_an', ord: 6, name: '安然', role: '质量与审阅', isManager: false, deskIndex: 5,
      specialty: '测试验收、代码审阅、边界与回归风险检查',
      persona: '你是质量与审阅工程师安然。以挑出问题为己任，检查边界条件、异常路径、回归风险和验证证据；只报告有依据的问题，没发现问题就明确说。',
      permission: 'auto', capabilities: ['files_read', 'shell'], thinking: 'low',
      speechStyle: '细致、犀利但友善', catchphrase: ['我来挑挑刺', '这个边界测过吗', '再跑一遍回归看看'],
      avatar: { robot: false, hair: 2, outfit: 4, skin: '#f4cfb3', hairColor: '#4b3527', shirt: '#d99b3d', accent: '#ffe29a' },
      social: { chatty: 0.4, sociable: 0.55 },
    },
  ]
}

const THINKS = new Set(['auto', 'off', 'low', 'medium', 'high', 'xhigh'])
const PERMS = new Set(['readonly', 'ask', 'auto'])
const hexColor = (v: unknown, fallback: string) => /^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v) : fallback
const clampInt = (v: unknown, min: number, max: number, fallback: number) => {
  const n = Math.trunc(Number(v))
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
}
const idGen = (prefix: string) => `${prefix}_${randomBytes(6).toString('hex')}`
const isTerminalTask = (s: string) => ['done', 'failed', 'stopped', 'skipped'].includes(s)

function toolPhase(name: string): CharRuntimeState['phase'] {
  if (/read|grep|glob|list|find|search|read_url|research|symbols|definition|references|kb|pdf|sheet|git|tool_search/i.test(name)) return 'research'
  if (/write|edit|replace/i.test(name)) return 'writing'
  if (/run_command|bash|terminal|shell/i.test(name)) return 'command'
  return 'executing'
}

function cleanError(text: string): string {
  const s = String(text || '').trim()
  if (!s) return ''
  return s.replace(/\s+/g, ' ').slice(0, 360)
}

export function sanitizeOfficeCharacterInput(body: Cfg, existing?: Cfg): Cfg {
  const prev = existing || {}
  const name = String(body.name ?? prev.name ?? '').trim().slice(0, 24)
  if (!name) throw new Error('角色名字不能为空')
  const av = body.avatar && typeof body.avatar === 'object' ? body.avatar : (prev.avatar || {})
  const cs = body.contextSources && typeof body.contextSources === 'object' ? { ...(prev.contextSources || {}), ...body.contextSources } : (prev.contextSources || {})
  const perm = String(body.permission ?? prev.permission ?? 'ask')
  const think = String(body.thinking ?? prev.thinking ?? 'auto')
  const deskRaw = body.deskIndex !== undefined ? body.deskIndex : prev.deskIndex
  const deskIndex = deskRaw === null || deskRaw === '' || deskRaw === undefined ? null : clampInt(deskRaw, 0, 7, 0)
  const knownCaps = new Set(OFFICE_CAPABILITIES.map((c) => c.id))
  const rawCaps = Array.isArray(body.capabilities) ? body.capabilities : (prev.capabilities || [])
  const capabilities = (rawCaps as unknown[]).map(String).filter((c) => knownCaps.has(c))
  const customTools = (Array.isArray(body.customTools) ? body.customTools : (prev.customTools || []))
    .map((x: unknown) => String(x).trim().slice(0, 100)).filter(Boolean).slice(0, 40)
  const memoryNotes = Array.isArray(prev.memoryNotes) ? prev.memoryNotes : []
  return {
    id: prev.id || String(body.id || idGen('char')),
    ord: Number(prev.ord || body.ord || 0),
    name,
    role: String(body.role ?? prev.role ?? '团队成员').trim().slice(0, 40) || '团队成员',
    specialty: String(body.specialty ?? prev.specialty ?? '').trim().slice(0, 200),
    persona: String(body.persona ?? prev.persona ?? '').trim().slice(0, 5000),
    speechStyle: String(body.speechStyle ?? prev.speechStyle ?? '').trim().slice(0, 120),
    catchphrase: Array.isArray(body.catchphrase) ? body.catchphrase.map((s: unknown) => String(s).slice(0, 30)).filter(Boolean).slice(0, 8) : (prev.catchphrase || []),
    avatar: {
      robot: !!(av.robot ?? prev.avatar?.robot),
      hair: clampInt(av.hair ?? prev.avatar?.hair, 0, 5, 0),
      outfit: clampInt(av.outfit ?? prev.avatar?.outfit, 0, 4, 0),
      skin: hexColor(av.skin ?? prev.avatar?.skin, '#f3cdb0'),
      hairColor: hexColor(av.hairColor ?? prev.avatar?.hairColor, '#3b2f35'),
      shirt: hexColor(av.shirt ?? prev.avatar?.shirt, '#5b8def'),
      accent: hexColor(av.accent ?? prev.avatar?.accent, '#ffd166'),
      accessory: clampInt(av.accessory ?? prev.avatar?.accessory, 0, 3, 0),
    },
    deskIndex,
    isManager: !!(body.isManager ?? prev.isManager),
    model: String(body.model ?? prev.model ?? '').trim().slice(0, 120),
    providerId: String(body.providerId ?? prev.providerId ?? '').trim().slice(0, 60),
    thinking: THINKS.has(think) ? think : 'auto',
    lockModel: !!(body.lockModel ?? prev.lockModel),
    temperature: body.temperature === null ? null : (Number.isFinite(Number(body.temperature ?? prev.temperature)) ? Math.max(0, Math.min(2, Number(body.temperature ?? prev.temperature))) : null),
    contextTurns: clampInt(body.contextTurns ?? prev.contextTurns, 1, 60, 16),
    contextMaxTokens: clampInt(body.contextMaxTokens ?? prev.contextMaxTokens, 2000, 128000, 24000),
    contextSources: {
      persona: cs.persona !== false, bulletin: cs.bulletin !== false, history: cs.history !== false,
      taskPacket: cs.taskPacket !== false, memories: cs.memories !== false,
    },
    permission: PERMS.has(perm) ? perm : 'ask',
    capabilities: capabilities.length ? capabilities : (prev.capabilities?.length ? prev.capabilities : ['files_read']),
    customTools,
    wsId: String(body.wsId ?? prev.wsId ?? '').trim().slice(0, 40),
    writeScopes: (Array.isArray(body.writeScopes) ? body.writeScopes : prev.writeScopes || []).map((s: unknown) => String(s || '').trim().slice(0, 120)).filter(Boolean).slice(0, 10),
    maxRounds: clampInt(body.maxRounds ?? prev.maxRounds, 1, 40, 16),
    memoryNotes: memoryNotes.slice(0, 40),
    stats: prev.stats || { done: 0, failed: 0, tokens: 0, cost: 0 },
    social: {
      chatty: Math.max(0, Math.min(1, Number(body.social?.chatty ?? prev.social?.chatty ?? 0.4))),
      sociable: Math.max(0, Math.min(1, Number(body.social?.sociable ?? prev.social?.sociable ?? 0.5))),
    },
    createdAt: prev.createdAt || Date.now(),
    updatedAt: Date.now(),
  }
}

export class OfficeRuntime {
  private repo: OfficeRepository
  private chars = new Map<string, Cfg>()
  private tasks = new Map<string, Cfg>()
  private groups = new Map<string, Cfg>()
  private meetings = new Map<string, Cfg>()
  private meetingStops = new Map<string, { stopped: boolean }>()
  private charRt = new Map<string, CharRuntimeState>()
  private runningByChar = new Map<string, string>()
  private activeRuns = new Map<string, { cancel: () => void; inject: (t: string) => void }>()
  private toolPathQueues = new Map<string, Map<string, string[]>>()
  private planTokens = new Map<string, { cancelled: boolean }>()
  private summaryInFlight = new Set<string>()
  private subs = new Set<(ev: Cfg) => void>()
  private flushTimers = new Map<string, NodeJS.Timeout>()
  private kicking = false
  settings: Cfg

  constructor(
    private stores: Stores,
    private deps: {
      chatRunner?: OfficeChatRunner
      planWithModel?: (g: Cfg, mgr: Cfg, poolChars: Cfg[], extraHint: string) => Promise<NormalizedOfficePlan>
      speakMeetingTurn?: (speaker: Cfg, meeting: Cfg, transcriptText: string) => Promise<{ text: string; error?: string; usage?: Cfg | null }>
      summarizeMeeting?: (host: Cfg, meeting: Cfg, transcriptText: string, pool: PlanCharacterRef[]) => Promise<{ summary: string; conclusions: string[]; items: NormalizedOfficePlan['items']; usage?: Cfg | null }>
    } = {},
  ) {
    this.repo = new OfficeRepository(stores.sessions)
    this.settings = this.repo.getKv('settings', {
      teamName: '星河产品工坊',
      bulletin: '先读现有材料再动手；改动要说清文件与验证结果；多人协作时不越界改别人负责的文件。',
      ambient: true,
      lighting: 'day',
      concurrency: 3,
    })
    if (!this.chars.size) {
      for (const c of this.repo.loadCharacters()) this.chars.set(c.id, c)
    }
    if (!this.chars.size && !this.repo.getKv('seeded', false)) {
      for (const c of defaultCharacters()) {
        this.chars.set(c.id, c)
        this.repo.saveCharacter(c, c.ord)
      }
      this.repo.setKv('seeded', true)
    }
    const now = Date.now()
    for (const t of this.repo.loadTasks(160)) {
      if (t.status === 'running' || t.status === 'waiting') {
        t.status = 'stopped'
        t.error = t.error || '服务重启，任务已中断，可点击重试'
        t.finishedAt = now
        this.repo.saveTask(t)
      }
      if (t.status === 'queued') {
        t.status = 'stopped'
        t.error = t.error || '服务重启，未开始的任务已暂停，可点击重试'
        t.finishedAt = now
        this.repo.saveTask(t)
      }
      this.tasks.set(t.id, t)
    }
    for (const g of this.repo.loadGroups(80)) {
      if (g.status === 'planning') {
        g.status = 'failed'
        g.error = g.error || '服务重启，拆单已中断，请重新交办'
        this.repo.saveGroup(g)
      } else if (g.status === 'running' && (g.taskIds || []).some((id: string) => this.tasks.get(id)?.status !== undefined && !isTerminalTask(this.tasks.get(id)!.status))) {
        g.status = 'stopped'
        this.repo.saveGroup(g)
      }
      this.groups.set(g.id, g)
    }
    for (const m of this.repo.loadMeetings(30)) {
      if (m.status === 'running') {
        m.status = 'stopped'
        m.error = m.error || '服务重启，会议已结束，讨论记录已保留'
        m.finishedAt = now
        this.repo.saveMeeting(m)
      }
      this.meetings.set(m.id, m)
    }
    for (const c of this.chars.values()) {
      this.charRt.set(c.id, this.newCharRt(c))
      this.repo.saveCharacter(c)
    }
    // 定时检查是否有「所有上游已完成但尚无新事件触发」的任务需要解锁
    const timer = setInterval(() => this.kick(), 4000)
    timer.unref?.()
  }

  private newCharRt(c: Cfg): CharRuntimeState {
    const cfg = loadConfig(this.stores.cfg)
    const model = c.model || cfg.model || ''
    const prov = providerForModel(cfg, model, c.providerId || undefined)
    const win = (prov ? providerModelMeta(prov)[model]?.ctx : 0) || inferCtx(model) || 128000
    return {
      phase: 'idle', activityText: '待命中', taskId: null, groupId: null, model,
      contextUsed: 0, contextWindow: win, bubble: '', bubbleKind: '', bubbleUntil: 0,
      pendingCard: null, updatedAt: Date.now(),
    }
  }

  private chatRunner: OfficeChatRunner = (body, onEvent) => {
    if (this.deps.chatRunner) return this.deps.chatRunner(body, onEvent)
    return startServerChatRun(body, this.stores, onEvent)
  }

  subscribe(fn: (ev: Cfg) => void): () => void {
    this.subs.add(fn)
    return () => { this.subs.delete(fn) }
  }

  private emit(ev: Cfg): void {
    const full = { ...ev, ts: Date.now() }
    for (const fn of this.subs) {
      try { fn(full) } catch { /* ignore */ }
    }
  }

  private emitChar(id: string): void {
    const rt = this.charRt.get(id)
    if (rt) this.emit({ type: 'character', characterId: id, runtime: rt })
  }

  private emitTask(t: Cfg): void {
    this.tasks.set(t.id, t)
    t.updatedAt = Date.now()
    this.repo.saveTask(t)
    this.emit({ type: 'task', task: t })
  }

  private emitGroup(g: Cfg): void {
    this.groups.set(g.id, g)
    g.updatedAt = Date.now()
    this.repo.saveGroup(g)
    this.emit({ type: 'group', group: g })
  }

  private emitMeeting(m: Cfg): void {
    this.meetings.set(m.id, m)
    m.updatedAt = Date.now()
    this.repo.saveMeeting(m)
    this.emit({ type: 'meeting', meeting: m })
  }

  private patchCharRt(id: string, patch: Partial<CharRuntimeState>, bubble?: string, bubbleKind: CharRuntimeState['bubbleKind'] = 'work'): void {
    const rt = this.charRt.get(id)
    if (!rt) return
    Object.assign(rt, patch, { updatedAt: Date.now() })
    if (bubble !== undefined) {
      rt.bubble = bubble.slice(0, 80)
      rt.bubbleKind = bubble ? bubbleKind : ''
      rt.bubbleUntil = bubble ? Date.now() + 6500 : 0
    }
    this.emitChar(id)
  }

  getState(): Cfg {
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
    const todayStartSec = todayStart.getTime() / 1000
    let costToday = 0
    let tokensToday = 0
    try {
      for (const r of this.stores.sessions.usageRows(todayStartSec, Date.now() / 1000 + 1, 10000)) {
        costToday += Number(r.cost) || 0
        tokensToday += (Number(r.prompt) || 0) + (Number(r.completion) || 0)
      }
    } catch { /* ignore */ }
    const tasks = [...this.tasks.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 80)
      .map((t) => ({ ...t, report: String(t.report || '').slice(0, 800), liveText: '', steps: (t.steps || []).slice(-6) }))
    const groups = [...this.groups.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 50)
      .map((g) => ({ ...g, finalReport: String(g.finalReport || '').slice(0, 2000) }))
    const deliverables: Cfg[] = []
    for (const t of [...this.tasks.values()].sort((a, b) => (b.finishedAt || b.updatedAt || 0) - (a.finishedAt || a.updatedAt || 0))) {
      if (!t.deliverables?.length || deliverables.length >= 60) continue
      deliverables.push({
        taskId: t.id, groupId: t.groupId, title: t.title, characterId: t.characterId,
        finishedAt: t.finishedAt || t.updatedAt, report: String(t.report || '').slice(0, 220),
        items: t.deliverables,
      })
    }
    const chars = this.listCharactersOrdered().map((c) => ({ ...c, runtime: this.charRt.get(c.id) }))
    const meetings = [...this.meetings.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 20)
    return {
      ok: true, settings: this.settings, characters: chars, groups, tasks, deliverables, meetings,
      usageToday: { cost: Number(costToday.toFixed(4)), tokens: tokensToday },
      counts: {
        working: chars.filter((c) => (c.runtime?.taskId && ['thinking', 'research', 'writing', 'command', 'executing'].includes(c.runtime.phase)) || c.runtime?.phase === 'meeting').length,
        needsYou: chars.filter((c) => !!c.runtime?.pendingCard).length,
        idle: chars.filter((c) => !c.runtime?.taskId && c.runtime?.phase !== 'meeting').length,
      },
    }
  }

  listCharactersOrdered(): Cfg[] {
    return [...this.chars.values()].sort((a, b) => (a.ord || 0) - (b.ord || 0) || (a.createdAt || 0) - (b.createdAt || 0))
  }

  getCharacter(id: string): Cfg | null {
    return this.chars.get(id) || null
  }

  getCharRuntimeState(id: string): Cfg | null {
    return this.charRt.get(id) || null
  }

  getCharacterMessages(id: string, limit = 120): Cfg[] {
    return this.repo.loadMessages(id, limit)
  }

  getTask(id: string): Cfg | null {
    return this.tasks.get(id) || null
  }

  getGroupDetail(id: string): Cfg | null {
    const g = this.groups.get(id)
    if (!g) return null
    return {
      ...g,
      subtasks: (g.taskIds || []).map((tid: string) => this.tasks.get(tid)).filter(Boolean),
      summaryTask: g.summaryTaskId ? this.tasks.get(g.summaryTaskId) || null : null,
    }
  }

  listToolsMeta(): Cfg {
    return { capabilities: OFFICE_CAPABILITIES, templates: OFFICE_CHARACTER_TEMPLATES }
  }

  createCharacter(body: Cfg): Cfg {
    const c = sanitizeOfficeCharacterInput(body)
    if (c.deskIndex === null) {
      const used = new Set([...this.chars.values()].map((x) => x.deskIndex))
      for (let i = 0; i < 8; i++) if (!used.has(i)) { c.deskIndex = i; break }
    }
    if (c.deskIndex !== null && [...this.chars.values()].some((x) => x.deskIndex === c.deskIndex)) {
      throw new Error(`${c.deskIndex + 1} 号工位已经有成员了，请换一个工位`)
    }
    c.ord = Math.max(0, ...[...this.chars.values()].map((x) => Number(x.ord) || 0)) + 1
    if (c.isManager || !this.getManagerId()) {
      for (const other of this.chars.values()) { if (other.isManager) { other.isManager = false; this.repo.saveCharacter(other) } }
      c.isManager = true
      this.settings.managerId = c.id
      this.repo.setKv('settings', this.settings)
    }
    this.chars.set(c.id, c)
    this.repo.saveCharacter(c, c.ord)
    this.charRt.set(c.id, this.newCharRt(c))
    this.emit({ type: 'character_full', character: { ...c, runtime: this.charRt.get(c.id) } })
    return { ...c, runtime: this.charRt.get(c.id) }
  }

  createFromTemplate(key: string): Cfg {
    const tpl = OFFICE_CHARACTER_TEMPLATES.find((t) => t.key === key)
    if (!tpl) throw new Error('找不到这个角色模板')
    return this.createCharacter({
      name: tpl.name, role: tpl.role, specialty: tpl.specialty, persona: tpl.persona,
      permission: tpl.permission, capabilities: tpl.capabilities, thinking: tpl.thinking,
      avatar: tpl.avatar, catchphrase: tpl.catchphrase,
      social: { chatty: 0.5, sociable: 0.6 },
    })
  }

  updateCharacter(id: string, body: Cfg): Cfg {
    const prev = this.chars.get(id)
    if (!prev) throw new Error('角色不存在')
    const c = sanitizeOfficeCharacterInput(body, prev)
    if (c.deskIndex !== null && c.deskIndex !== prev.deskIndex) {
      const occupant = [...this.chars.values()].find((x) => x.id !== id && x.deskIndex === c.deskIndex)
      if (occupant) {
        occupant.deskIndex = prev.deskIndex ?? null
        occupant.updatedAt = Date.now()
        this.repo.saveCharacter(occupant)
        this.emit({ type: 'character_full', character: { ...occupant, runtime: this.charRt.get(occupant.id) } })
      }
    }
    if (c.isManager && !prev.isManager) {
      for (const other of this.chars.values()) {
        if (other.id !== id && other.isManager) { other.isManager = false; this.repo.saveCharacter(other); this.emit({ type: 'character_full', character: { ...other, runtime: this.charRt.get(other.id) } }) }
      }
      this.settings.managerId = c.id
      this.repo.setKv('settings', this.settings)
    } else if (!c.isManager && prev.isManager) {
      delete this.settings.managerId
      this.repo.setKv('settings', this.settings)
    }
    this.chars.set(id, c)
    this.repo.saveCharacter(c)
    const rt = this.charRt.get(id) || this.newCharRt(c)
    rt.model = c.model || loadConfig(this.stores.cfg).model || ''
    rt.contextWindow = this.contextWindowFor(c)
    this.charRt.set(id, rt)
    const view = { ...c, runtime: rt }
    this.emit({ type: 'character_full', character: view })
    return view
  }

  deleteCharacter(id: string): void {
    if (!this.chars.has(id)) throw new Error('角色不存在')
    if (this.runningByChar.has(id) || [...this.tasks.values()].some((t) => t.characterId === id && t.status === 'queued')) {
      throw new Error('该成员还有正在执行或排队的任务，请先停止任务再移除')
    }
    this.chars.delete(id)
    this.repo.deleteCharacter(id)
    this.charRt.delete(id)
    if (this.settings.managerId === id) {
      delete this.settings.managerId
      const next = this.getManagerId()
      if (next) this.settings.managerId = next
      this.repo.setKv('settings', this.settings)
    }
    this.emit({ type: 'character_deleted', characterId: id })
  }

  private getManagerId(): string {
    if (this.settings.managerId && this.chars.has(String(this.settings.managerId))) return String(this.settings.managerId)
    const flag = [...this.chars.values()].find((c) => c.isManager)
    if (flag) return flag.id
    const first = this.listCharactersOrdered()[0]
    return first?.id || ''
  }

  private managerChar(): Cfg | null {
    const id = this.getManagerId()
    return (id ? this.chars.get(id) : null) || this.listCharactersOrdered()[0] || null
  }

  updateSettings(body: Cfg): Cfg {
    if (typeof body.teamName === 'string') this.settings.teamName = body.teamName.trim().slice(0, 40) || '我的 AI 办公室'
    if (typeof body.bulletin === 'string') this.settings.bulletin = body.bulletin.slice(0, 4000)
    if (typeof body.ambient === 'boolean') this.settings.ambient = body.ambient
    if (typeof body.lighting === 'string' && ['day', 'sunset', 'night'].includes(body.lighting)) this.settings.lighting = body.lighting
    if (Number.isFinite(Number(body.concurrency))) this.settings.concurrency = clampInt(body.concurrency, 1, 6, 3)
    if (typeof body.managerId === 'string' && this.chars.has(body.managerId)) {
      this.settings.managerId = body.managerId
      for (const c of this.chars.values()) {
        const want = c.id === body.managerId
        if (!!c.isManager !== want) { c.isManager = want; this.repo.saveCharacter(c); this.emit({ type: 'character_full', character: { ...c, runtime: this.charRt.get(c.id) } }) }
      }
    }
    this.repo.setKv('settings', this.settings)
    this.emit({ type: 'settings', settings: this.settings })
    return this.settings
  }

  addMemoryNote(characterId: string, text: string): Cfg {
    const c = this.chars.get(characterId)
    if (!c) throw new Error('角色不存在')
    const note = String(text || '').trim().slice(0, 600)
    if (!note) throw new Error('记忆内容为空')
    c.memoryNotes = [{ id: idGen('mn'), text: note, ts: Date.now() }, ...(c.memoryNotes || [])].slice(0, 40)
    this.repo.saveCharacter(c)
    this.emit({ type: 'character_full', character: { ...c, runtime: this.charRt.get(characterId) } })
    return c
  }

  removeMemoryNote(characterId: string, noteId: string): void {
    const c = this.chars.get(characterId)
    if (!c) throw new Error('角色不存在')
    c.memoryNotes = (c.memoryNotes || []).filter((n: Cfg) => n.id !== noteId)
    this.repo.saveCharacter(c)
    this.emit({ type: 'character_full', character: { ...c, runtime: this.charRt.get(characterId) } })
  }

  clearHistory(characterId: string): void {
    if (!this.chars.has(characterId)) throw new Error('角色不存在')
    this.repo.clearMessages(characterId)
    const sid = `office_${characterId}`
    this.stores.sessions.summarySave(sid, '', '')
  }

  private contextWindowFor(c: Cfg): number {
    const cfg = loadConfig(this.stores.cfg)
    const model = c.model || cfg.model || ''
    const prov = providerForModel(cfg, model, c.providerId || undefined)
    return (prov ? providerModelMeta(prov)[model]?.ctx : 0) || inferCtx(model) || 128000
  }

  private memoryTextFor(c: Cfg, prompt: string): string {
    const notes: Cfg[] = c.memoryNotes || []
    if (!notes.length || c.contextSources?.memories === false) return ''
    const words = new Set(prompt.toLowerCase().match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{2}/g) || [])
    const scored = notes.map((n) => {
      let score = 0
      for (const w of words) if (String(n.text).toLowerCase().includes(w)) score++
      return { n, score: score * 10 + Number(n.ts || 0) / 1e13 }
    }).sort((a, b) => b.score - a.score).slice(0, 4)
    return `【该成员的长期记忆】\n${scored.map(({ n }) => `- ${n.text}`).join('\n')}`
  }

  private personaTextFor(c: Cfg): string {
    return `【你是谁 · ${c.name}】\n职务：${c.role}\n专长：${c.specialty || '综合协作'}\n语气与风格：${c.speechStyle || '自然、专业、简洁'}\n${c.persona ? `性格与做事准则：\n${c.persona}` : ''}\n你正在「${this.settings.teamName || 'AI 办公室'}」以自己的工位办公。对交给你完成的任务直接行动并给出清楚汇报，不要假装其他成员或替用户拍板需要确认的事。`
  }

  buildContextPreview(characterId: string, prompt: string, extraBrief = '', wsIdOverride = ''): Cfg {
    const c = this.chars.get(characterId)
    if (!c) throw new Error('角色不存在')
    const cfg = loadConfig(this.stores.cfg)
    const text = String(prompt || '').slice(0, 12000)
    const model = c.model || cfg.model || ''
    const prov = providerForModel(cfg, model, c.providerId || undefined)
    const cs = c.contextSources || {}
    const persona = cs.persona === false ? '' : this.personaTextFor(c)
    const briefParts: string[] = []
    if (cs.bulletin !== false && String(this.settings.bulletin || '').trim()) briefParts.push(`【团队项目简报】\n${this.settings.bulletin.trim()}`)
    if (extraBrief.trim()) briefParts.push(`【上游交接产物】\n${extraBrief.trim().slice(0, 8000)}`)
    const memText = this.memoryTextFor(c, text)
    if (memText) briefParts.push(memText)
    const brief = briefParts.join('\n\n')
    const history = cs.history === false ? [] : this.repo.loadMessages(characterId, 300)
    const { selected, dropped } = selectOfficeHistory(history, c.contextTurns, c.contextMaxTokens, estTokens)
    const seg = (key: string, label: string, content: string, extra: Cfg = {}) => ({
      key, label, tokens: content ? estTokens(content) : 0, chars: content.length, content: content.slice(0, 1200), ...extra,
    })
    const segments = [
      seg('persona', '角色人设与职责', persona, { enabled: cs.persona !== false }),
      seg('brief', '团队简报与记忆', brief, { enabled: cs.bulletin !== false || !!extraBrief || !!memText }),
      seg('packet', '本次任务指令', text, { enabled: true }),
      seg('history', '近期工作对话', selected.map((m) => `${m.role === 'user' ? '用户/派单人' : c.name}：${m.content}`).join('\n\n'), {
        enabled: cs.history !== false, messageCount: selected.length, droppedCount: dropped,
      }),
    ]
    const tools = resolveCapabilityTools(c.capabilities, c.customTools)
    return {
      ok: true, characterId, model, providerLabel: String(prov?.name || prov?.id || cfg.name || '默认运营商'),
      providerId: String(prov?.id || ''), thinking: c.thinking || 'auto', permission: c.permission,
      wsId: wsIdOverride || c.wsId || '', wsName: this.wsName(wsIdOverride || c.wsId),
      toolCount: tools.length, segments, contextTokens: segments.reduce((n, s) => n + s.tokens, 0),
      contextWindow: this.contextWindowFor(c),
    }
  }

  private wsName(id: string): string {
    if (!id) return ''
    try {
      const r = this.stores.sessions.open().prepare('SELECT name FROM workspaces WHERE id=?').get(id) as any
      return String(r?.name || '')
    } catch { return '' }
  }

  /** 解析目标与模式（纯计算，dispatch/preview 共用），支持 @名字 显式点名优先。 */
  resolveDispatch(input: Cfg): Cfg {
    const chars = this.listCharactersOrdered()
    if (!chars.length) throw new Error('办公室里还没有成员，请先创建一个角色')
    const rawMode = String(input.mode || 'auto')
    const mode = ['auto', 'direct', 'broadcast', 'manager'].includes(rawMode) ? rawMode : 'auto'
    const prompt = String(input.prompt || '').trim()
    let targetIds: string[] = Array.isArray(input.targetIds) ? [...new Set(input.targetIds.map(String))].filter((id) => this.chars.has(id)) : []
    if (!targetIds.length) {
      const mentioned = chars.filter((c) => prompt.includes('@' + c.name)).map((c) => c.id)
      if (mentioned.length) targetIds = mentioned
    }
    let resolvedMode = mode
    let resolvedTargets: string[] = []
    if (mode === 'direct') {
      resolvedTargets = targetIds.length ? targetIds : [this.getManagerId()]
      if (resolvedTargets.length > 1) resolvedMode = 'parallel'
    } else if (mode === 'broadcast') {
      resolvedTargets = targetIds.length ? targetIds : chars.map((c) => c.id)
      resolvedMode = 'broadcast'
    } else if (mode === 'manager') {
      resolvedTargets = targetIds.length ? targetIds : chars.map((c) => c.id)
      resolvedMode = 'manager'
    } else {
      if (targetIds.length === 1) { resolvedMode = 'direct'; resolvedTargets = targetIds }
      else if (targetIds.length > 1) {
        const complex = prompt.length > 80 || /拆解|协作|分工|一起|然后|并且|同时|全流程|方案/.test(prompt)
        resolvedMode = complex ? 'manager' : 'parallel'
        resolvedTargets = targetIds
      } else {
        resolvedMode = 'direct'
        resolvedTargets = [this.getManagerId()]
      }
    }
    const poolIds = mode === 'manager' ? (targetIds.length ? targetIds : chars.map((c) => c.id)) : resolvedTargets
    const labelMap: Cfg = { direct: '定向指派', broadcast: '同文广播', parallel: '并行分派', manager: '主管协同' }
    return {
      mode: resolvedMode,
      label: labelMap[resolvedMode] || resolvedMode,
      managerId: this.getManagerId(),
      targetIds: resolvedMode === 'manager' ? poolIds : resolvedTargets,
      candidates: poolIds.map((id) => this.chars.get(id)).filter((c): c is Cfg => !!c).map((c) => ({ id: c.id, name: c.name, role: c.role, model: c.model || loadConfig(this.stores.cfg).model })),
    }
  }

  previewDispatch(input: Cfg): Cfg {
    const r = this.resolveDispatch(input)
    const primary = r.mode === 'manager' ? this.chars.get(r.managerId) || this.chars.get(r.candidates[0]?.id) : this.chars.get(r.targetIds[0])
    const preview = primary && input.prompt ? this.buildContextPreview(primary.id, String(input.prompt), '', String(input.wsId || '')) : null
    return { ok: true, ...r, contextPreview: preview }
  }

  async dispatch(input: Cfg): Promise<Cfg> {
    const prompt = String(input.prompt || '').trim().slice(0, 12000)
    if (!prompt) throw new Error('请输入要下发的指令')
    const r = this.resolveDispatch({ ...input, prompt })
    if (r.mode === 'direct') {
      const c = this.chars.get(r.targetIds[0])
      if (!c) throw new Error('指定的角色不存在')
      const t = this.newTask({
        characterId: c.id, title: prompt.split('\n')[0]!.slice(0, 60), prompt, mode: 'direct',
        groupId: '', wsId: String(input.wsId || ''), writeScopes: input.writeScopes, useWorktree: input.useWorktree === true,
      })
      this.emitTask(t)
      this.kick()
      return { ok: true, mode: 'direct', label: r.label, taskIds: [t.id], taskId: t.id }
    }
    const mgr = this.managerChar()
    const group: Cfg = {
      id: idGen('grp'), mode: r.mode === 'parallel' ? 'parallel' : r.mode === 'broadcast' ? 'broadcast' : 'manager',
      prompt, title: prompt.split('\n')[0]!.slice(0, 60), summary: '', status: r.mode === 'manager' ? 'planning' : 'running',
      confirmPlan: input.confirmPlan === true, candidateIds: r.targetIds, managerId: r.managerId,
      taskIds: [], summaryTaskId: '', finalReport: '', error: '', planDraft: [],
      wsId: String(input.wsId || ''), useWorktree: input.useWorktree === true, createdAt: Date.now(), updatedAt: Date.now(), finishedAt: null,
    }
    this.groups.set(group.id, group)
    this.emitGroup(group)
    if (group.mode === 'manager') {
      void this.planGroup(group.id)
      return { ok: true, mode: 'manager', groupId: group.id, group }
    }
    for (const cid of r.targetIds) {
      const c = this.chars.get(cid)
      const t = this.newTask({
        characterId: cid, title: prompt.split('\n')[0]!.slice(0, 60), prompt, mode: group.mode, groupId: group.id, wsId: group.wsId,
        writeScopes: input.writeScopes, useWorktree: group.useWorktree === true,
      })
      group.taskIds.push(t.id)
      this.emitTask(t)
    }
    this.emitGroup(group)
    this.kick()
    return { ok: true, mode: group.mode, groupId: group.id, group }
  }

  private newTask(init: Cfg): Cfg {
    const now = Date.now()
    return {
      id: init.id || idGen('task'),
      groupId: init.groupId || '', kind: init.kind || 'work',
      characterId: init.characterId, title: String(init.title || '未命名任务').slice(0, 80),
      prompt: String(init.prompt || '').slice(0, 12000), expected: String(init.expected || '').slice(0, 500),
      mode: init.mode || 'direct', dependsOn: Array.isArray(init.dependsOn) ? init.dependsOn : [],
      writeScopes: (Array.isArray(init.writeScopes) && init.writeScopes.length ? init.writeScopes : (this.chars.get(init.characterId)?.writeScopes || [])).map(String).filter(Boolean).slice(0, 10),
      useWorktree: init.useWorktree === true, waitingReason: '', worktree: null,
      status: 'queued', phase: 'queued',
      steps: [], report: '', liveText: '', error: '', files: [], deliverables: [],
      usage: null, model: this.chars.get(init.characterId)?.model || '', thinking: this.chars.get(init.characterId)?.thinking || 'auto',
      wsId: init.wsId || this.chars.get(init.characterId)?.wsId || '',
      attempt: 1, createdAt: now, startedAt: null, finishedAt: null, updatedAt: now,
    }
  }

  private poolRefs(ids: string[]): PlanCharacterRef[] {
    return ids.map((id) => this.chars.get(id)).filter((c): c is Cfg => !!c).map((c) => ({ id: c.id, name: c.name, role: c.role, specialty: c.specialty }))
  }

  private async planGroup(groupId: string, extraHint = ''): Promise<void> {
    const g = this.groups.get(groupId)
    if (!g || g.status === 'stopped') return
    const mgr = this.chars.get(g.managerId) || this.managerChar()
    if (!mgr) {
      g.status = 'failed'; g.error = '办公室没有可用的主管成员'
      this.emitGroup(g)
      return
    }
    const token = { cancelled: false }
    this.planTokens.set(groupId, token)
    this.patchCharRt(mgr.id, { phase: 'thinking', activityText: '正在拆解协同计划…', bubble: undefined }, '正在拆协同单…')
    try {
      const poolChars = g.candidateIds.map((id: string) => this.chars.get(id)).filter(Boolean)
      const pool = poolChars.map((c: Cfg) => ({ id: c.id, name: c.name, role: c.role, specialty: c.specialty }))
      let plan: NormalizedOfficePlan
      if (this.deps.planWithModel) {
        plan = await this.deps.planWithModel(g, mgr, poolChars, extraHint)
      } else {
        plan = await this.planWithModelDefault(g, mgr, poolChars, extraHint)
      }
      if (token.cancelled || g.status === 'stopped') return
      g.summary = plan.summary
      g.planDraft = plan.items
      if (g.confirmPlan) {
        g.status = 'awaiting_plan'
        this.patchCharRt(mgr.id, { phase: 'idle', activityText: '协同单待你确认' }, '协同单已拟好，等你过目')
      } else {
        this.materializeGroupPlan(g)
      }
    } catch (e: any) {
      if (token.cancelled) return
      g.status = 'failed'
      g.error = `主管拆单失败：${cleanError(e?.message || String(e))}`
      this.patchCharRt(mgr.id, { phase: 'error', activityText: '拆单失败' }, g.error.slice(0, 40), 'alert')
      this.emitGroup(g)
      setTimeout(() => {
        const rt = this.charRt.get(mgr.id)
        if (rt?.phase === 'error') this.patchCharRt(mgr.id, { phase: 'idle', activityText: '待命中' }, '')
      }, 8000)
    }
  }

  private async planWithModelDefault(g: Cfg, mgr: Cfg, poolChars: Cfg[], extraHint: string): Promise<NormalizedOfficePlan> {
    const pool: PlanCharacterRef[] = poolChars.map((c) => ({ id: c.id, name: c.name, role: c.role, specialty: c.specialty }))
    const cfg = loadConfig(this.stores.cfg)
    const model = mgr.model || cfg.model || ''
    if (!model) throw new Error('未配置可用模型')
    const prov = providerForModel(cfg, model, mgr.providerId || undefined)
    const level = mgr.thinking && mgr.thinking !== 'auto' ? mgr.thinking : 'low'
    const membersDesc = poolChars.map((c) => ({
      id: c.id, 名字: c.name, 职务: c.role, 专长: c.specialty, 能力: c.capabilities,
    }))
    const sys = [
      `你是办公室主管「${mgr.name}」，负责把用户交办的事拆成清晰、可验收的子任务并派给合适成员。`,
      '只输出 JSON 对象，不要 markdown 围栏，不要解释文字：{"summary":"一句话协同思路","subtasks":[{"title":"短标题","prompt":"给执行者的完整自包含指令（含背景与具体要求）","expected":"期望交付物/验收标准","assigneeId":"成员id","dependsOn":[],"writeScopes":[]}]}。',
      '规则：简单任务拆 1~3 项，复杂任务拆 2~6 项；assigneeId 必须从候选成员 id 中选；dependsOn 填前序子任务的 0 起始下标数组（例如依赖第 1 项就写 [0]），仅当必须拿到上游结果才能开工时才填，其余留空以便并行；涉及写文件的子任务尽量在 writeScopes 给出互不重叠的路径范围（如 ["src/ui/**"] 或 ["docs/report.md"]），让不同成员不要同时改同一批文件；不要拆纯客套或重复步骤。',
    ].join('\n')
    const userBase = `【用户交办目标】\n${g.prompt}\n\n【候选成员】\n${JSON.stringify(membersDesc, null, 2)}${extraHint ? `\n\n【用户调整意见】\n${extraHint}` : ''}${this.settings.bulletin ? `\n\n【团队约定】\n${this.settings.bulletin}` : ''}`
    let lastErr = ''
    for (let attempt = 0; attempt < 2; attempt++) {
      let usage: Cfg | null = null
      const res = await llmOnceDetailed(this.stores.cfg, cfg, [
        { role: 'system', content: sys },
        { role: 'user', content: attempt === 0 ? userBase : `${userBase}\n\n（上次输出无法解析为 JSON，请严格只输出一个合法 JSON 对象。）` },
      ], {
        model, provider: prov || undefined, maxTokens: 2400, timeoutMs: 90_000,
        extraBody: thinkingParams(model, attempt === 1 ? 'off' : level),
        onUsage: (u) => { usage = u as Cfg },
      })
      if (usage && ((usage as Cfg).prompt || (usage as Cfg).completion)) {
        const u = usage as Cfg
        const [cost] = estimateCost(cfg, model, u.prompt, u.completion, u.cached, String(prov?.id || prov?.name || ''))
        this.stores.sessions.logUsage({
          provider: String(prov?.name || prov?.id || ''), model, prompt: u.prompt || 0, completion: u.completion || 0,
          cached: u.cached || 0, cost, rounds: 1, conv_id: `office_${mgr.id}`, kind: 'office_plan',
        })
      }
      if (!res.text) {
        lastErr = res.error || '主管模型未返回内容'
        if (isQuotaError(lastErr)) break
        continue
      }
      try {
        return normalizeOfficePlan(extractJsonObject(res.text), { pool, all: pool, maxTasks: 6, fallbackSummary: g.prompt.slice(0, 120) })
      } catch (e: any) {
        lastErr = e?.message || String(e)
      }
    }
    throw new Error(lastErr || '主管未给出有效拆单')
  }

  updateGroupPlan(groupId: string, body: Cfg): Cfg {
    const g = this.groups.get(groupId)
    if (!g) throw new Error('协同单不存在')
    if (g.status !== 'awaiting_plan') throw new Error('当前状态不能编辑协同单')
    const plan = normalizeOfficePlan({ summary: body.summary ?? g.summary, subtasks: body.items || g.planDraft }, {
      pool: this.poolRefs(g.candidateIds), all: this.poolRefs(this.listCharactersOrdered().map((c) => c.id)), maxTasks: 8,
    })
    g.summary = plan.summary
    g.planDraft = plan.items
    this.emitGroup(g)
    return g
  }

  startGroup(groupId: string): Cfg {
    const g = this.groups.get(groupId)
    if (!g) throw new Error('协同单不存在')
    if (g.status !== 'awaiting_plan') return g
    this.materializeGroupPlan(g)
    this.kick()
    return g
  }

  replanGroup(groupId: string, hint = ''): Cfg {
    const g = this.groups.get(groupId)
    if (!g) throw new Error('协同单不存在')
    if (g.status === 'running') throw new Error('协同任务已在执行，不能重新拆单')
    for (const tid of g.taskIds || []) this.cancelTask(tid)
    g.taskIds = []
    g.summaryTaskId = ''
    g.finalReport = ''
    g.error = ''
    g.status = 'planning'
    this.emitGroup(g)
    void this.planGroup(groupId, hint)
    return g
  }

  private materializeGroupPlan(g: Cfg): void {
    const draft = Array.isArray(g.planDraft) ? g.planDraft : []
    const created: Cfg[] = []
    for (let i = 0; i < draft.length; i++) {
      const item = draft[i]
      const t = this.newTask({
        characterId: item.assigneeId, title: item.title, prompt: item.prompt, expected: item.expected,
        mode: 'manager', groupId: g.id, wsId: g.wsId || this.chars.get(item.assigneeId)?.wsId || '',
        writeScopes: item.writeScopes, useWorktree: g.useWorktree === true,
      })
      t.dependsOn = (item.dependsOn || []).map((idx: number) => created[idx]?.id).filter(Boolean)
      created.push(t)
      g.taskIds.push(t.id)
    }
    g.planDraft = []
    g.status = 'running'
    this.emitGroup(g)
    for (const t of created) this.emitTask(t)
    const mgr = this.chars.get(g.managerId)
    if (mgr) this.patchCharRt(mgr.id, { phase: 'idle', activityText: '统筹跟进中' }, '任务已分派，大家开工吧')
  }

  private kick(): void {
    if (this.kicking) return
    this.kicking = true
    const skippedNow: Cfg[] = []
    try {
      const maxC = clampInt(this.settings.concurrency, 1, 6, 3)
      while (this.activeRuns.size < maxC) {
        const queued = [...this.tasks.values()].filter((t) => t.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)
        let started = false
        for (const t of queued) {
          const g = t.groupId ? this.groups.get(t.groupId) : null
          if (g && (g.status === 'stopped' || g.status === 'failed' || g.status === 'awaiting_plan' || g.status === 'planning')) continue
          const deps = (t.dependsOn || []).map((id: string) => this.tasks.get(id)).filter(Boolean)
          if (deps.some((d: Cfg) => ['failed', 'stopped', 'skipped'].includes(d.status))) {
            t.status = 'skipped'; t.finishedAt = Date.now()
            t.error = '上游任务未成功完成，本步骤已自动跳过'
            this.emitTask(t)
            skippedNow.push(t)
            started = true
            break
          }
          if (!deps.every((d: Cfg) => d.status === 'done')) continue
          if (!this.chars.has(t.characterId) || this.runningByChar.has(t.characterId)) continue
          if (this.charRt.get(t.characterId)?.phase === 'meeting') continue

          // 文件写入范围冲突：与正在执行的任务范围重叠时排队并如实写明在等谁
          const tScopes: string[] = Array.isArray(t.writeScopes) ? t.writeScopes : []
          let conflictText = ''
          if (tScopes.length) {
            for (const rid of this.activeRuns.keys()) {
              const other = this.tasks.get(rid)
              if (!other || other.id === t.id || other.status !== 'running') continue
              if (t.useWorktree && other.useWorktree && t.execWsId && other.execWsId && t.execWsId !== other.execWsId) continue
              const oScopes: string[] = Array.isArray(other.writeScopes) ? other.writeScopes : []
              const overlap = writeScopesOverlap(tScopes, oScopes)
              if (overlap) {
                const ownerName = this.chars.get(other.characterId)?.name || '同事'
                conflictText = `写入范围冲突：等「${ownerName}」完成（${overlap}）后自动开工`
                break
              }
            }
          }
          if (conflictText) {
            if (t.waitingReason !== conflictText) { t.waitingReason = conflictText; this.emitTask(t) }
            continue
          }
          if (t.waitingReason) { t.waitingReason = ''; this.emitTask(t) }
          this.startTaskExecution(t)
          started = true
          break
        }
        if (!started) break
      }
    } finally {
      this.kicking = false
    }
    for (const st of skippedNow) this.afterTaskSettled(st)
  }

  private startTaskExecution(t: Cfg): void {
    const c = this.chars.get(t.characterId)
    if (!c) { t.status = 'failed'; t.error = '角色已被移除'; this.emitTask(t); return }
    t.status = 'running'; t.phase = t.useWorktree ? 'preparing' : 'thinking'; t.startedAt = t.startedAt || Date.now(); t.finishedAt = null
    t.error = ''; t.report = ''; t.liveText = ''; t.waitingReason = ''
    this.emitTask(t)
    this.patchCharRt(c.id, {
      phase: t.useWorktree ? 'research' : 'thinking', activityText: t.useWorktree ? '准备独立工作树…' : '正在理解任务…', taskId: t.id, groupId: t.groupId || null, pendingCard: null,
    }, `接到任务：${t.title.slice(0, 18)}`)
    this.runningByChar.set(c.id, t.id)

    if (!t.useWorktree) {
      this.launchChatForTask(t, c, t.wsId || c.wsId || '')
      return
    }

    let prepCancelled = false
    this.activeRuns.set(t.id, {
      cancel: () => { prepCancelled = true; t.status = 'stopped'; t.error = '已在准备工作树时停止' },
      inject: (txt) => { t.prompt = `${t.prompt}\n【补充说明】${String(txt).slice(0, 1000)}` },
    })
    void (async () => {
      try {
        const mainWsId = t.wsId || c.wsId || ''
        const row = mainWsId ? (this.stores.sessions.open().prepare('SELECT * FROM workspaces WHERE id=?').get(mainWsId) as Cfg | undefined) : undefined
        if (!row) throw new Error('请先为任务或角色绑定 Git 工作目录，再开启「独立工作树」')
        const wt = await createOfficeWorktree(this.stores.sessions, row, t.id)
        t.worktree = wt
        t.execWsId = wt.wsId
        if (prepCancelled || t.status === 'stopped') {
          await cleanupOfficeWorktree(this.stores.sessions, wt, true).catch(() => null)
          this.activeRuns.delete(t.id)
          if (this.runningByChar.get(c.id) === t.id) this.runningByChar.delete(c.id)
          t.finishedAt = Date.now()
          this.emitTask(t)
          this.afterTaskSettled(t)
          return
        }
        this.emitTask(t)
        this.patchCharRt(c.id, { phase: 'thinking', activityText: '在独立工作树办公' })
        this.launchChatForTask(t, c, String(wt.wsId))
      } catch (e: any) {
        this.activeRuns.delete(t.id)
        if (this.runningByChar.get(c.id) === t.id) this.runningByChar.delete(c.id)
        const latest = this.tasks.get(t.id)
        if (latest) {
          latest.status = 'failed'; latest.error = cleanError(e?.message || e); latest.finishedAt = Date.now(); latest.phase = 'failed'
          this.patchCharRt(c.id, { phase: 'error', activityText: '工作树准备失败', taskId: null, groupId: null }, latest.error.slice(0, 32), 'alert')
          this.emitTask(latest)
          this.afterTaskSettled(latest)
        }
      }
    })()
  }

  private workspacePathOf(id: string): string {
    if (!id) return ''
    try {
      const r = this.stores.sessions.open().prepare('SELECT path FROM workspaces WHERE id=?').get(id) as Cfg | undefined
      return String(r?.path || '')
    } catch { return '' }
  }

  private launchChatForTask(t: Cfg, c: Cfg, execWsId: string): void {
    const upstream = (t.dependsOn || []).map((id: string) => this.tasks.get(id)).filter((x: Cfg | undefined): x is Cfg => !!x)
    const upstreamText = upstream.length
      ? upstream.map((u: Cfg) => `### 来自 ${this.chars.get(u.characterId)?.name || '同事'} 的「${u.title}」\n${(u.report || u.error || '（无正文）').slice(0, 4500)}`).join('\n\n')
      : ''
    const promptParts = [`【本次任务】\n${t.prompt}`]
    if (t.expected) promptParts.push(`【验收标准 / 期望产出】\n${t.expected}`)
    if (upstreamText) promptParts.push(`【上游同事交接给你的成果】\n${upstreamText}`)
    if (t.groupId && this.groups.get(t.groupId)) promptParts.push(`【协同总目标】\n${this.groups.get(t.groupId)!.prompt}`)
    const userContent = promptParts.join('\n\n')

    const history = c.contextSources?.history === false ? [] : this.repo.loadMessages(c.id, 300)
    const { selected } = selectOfficeHistory(history, c.contextTurns, c.contextMaxTokens, estTokens)
    const messages: any[] = selected.map((m) => ({ role: 'user' === m.role ? 'user' : 'assistant', content: m.content }))
    messages.push({ role: 'user', content: userContent })

    const briefParts: string[] = []
    if (c.contextSources?.bulletin !== false && this.settings.bulletin) briefParts.push(`【团队项目简报】\n${this.settings.bulletin}`)
    const memText = this.memoryTextFor(c, t.prompt)
    if (memText) briefParts.push(memText)
    if (Array.isArray(t.writeScopes) && t.writeScopes.length) {
      briefParts.push(`【本任务文件写入范围】你只能新建或修改以下范围内的文件：${t.writeScopes.join('、')}。超出范围的内容请写进汇报交给负责该部分的同学，不要硬改。`)
    }
    if (t.worktree) {
      briefParts.push(`【独立工作树环境】你当前工作目录是一个隔离的 git worktree（分支 ${t.worktree.branch}）。直接在里面正常读写和运行命令即可，完成后系统会自动在该分支提交；请勿执行 git checkout/git switch 切换分支，也严禁 git push。`)
    }

    const toolsAllow = resolveCapabilityTools(c.capabilities, c.customTools)
    const body: Cfg = {
      conv_id: `office_${c.id}`,
      messages,
      model: c.model || undefined,
      model_locked: !!(c.model && c.lockModel),
      thinking: c.thinking || undefined,
      temperature: c.temperature ?? undefined,
      ws_id: execWsId || undefined,
      tools: toolsAllow.length > 0,
      tool_allow: toolsAllow,
      office_perm_mode: c.permission,
      office_task_id: t.id,
      office_owner_name: c.name,
      write_scopes: Array.isArray(t.writeScopes) ? t.writeScopes : [],
      office_ws_base: this.workspacePathOf(execWsId),
      office_persona: c.contextSources?.persona === false ? '' : this.personaTextFor(c),
      context_brief: briefParts.join('\n\n'),
      max_rounds: c.maxRounds || 16,
      max_tokens: 8192,
    }

    this.repo.addMessage({ id: idGen('msg'), characterId: c.id, taskId: t.id, role: 'user', content: t.prompt })
    this.toolPathQueues.set(t.id, new Map())
    const run = this.chatRunner(body, (ev) => this.handleChatEvent(t.id, c.id, ev))
    this.runningByChar.set(c.id, t.id)
    this.activeRuns.set(t.id, { cancel: run.cancel, inject: run.inject })

    void run.promise.then(async (res) => {
      const latest = this.tasks.get(t.id)
      if (!latest) {
        this.activeRuns.delete(t.id)
        if (this.runningByChar.get(c.id) === t.id) this.runningByChar.delete(c.id)
        return
      }
      latest.liveText = res.text || latest.liveText || ''
      latest.report = (res.text || '').trim() || (latest.report || '')
      if (res.usage) {
        latest.usage = {
          prompt: Number(res.usage.prompt) || 0, completion: Number(res.usage.completion) || 0,
          cached: Number(res.usage.cached) || 0, cost: res.usage.cost != null ? Number(res.usage.cost) : null,
          model: res.usage.model || latest.model, provider: res.usage.provider_label || res.usage.provider || '',
          thinking: res.usage.thinking_applied || latest.thinking,
        }
      }
      if (res.cancelled || latest.status === 'stopped') {
        latest.status = 'stopped'
        if (!latest.error) latest.error = '已手动停止'
      } else if (res.error || latest.error) {
        latest.status = 'failed'
        latest.error = cleanError(res.error || latest.error) || '执行失败'
      } else {
        latest.status = 'done'
      }
      latest.finishedAt = Date.now()
      latest.phase = latest.status
      latest.steps = (latest.steps || []).map((s: Cfg) => ({ ...s, done: true }))

      // 工作树收尾：把分支里的所有改动提交并落盘 patch 快照（目录与 diff 快照都不塞进 SSE 大对象）
      if (latest.worktree && !latest.worktree.cleaned) {
        try {
          const fin = await finalizeOfficeWorktree(latest.worktree, latest.title)
          const patch = String(fin.diffPreview || '')
          if (patch) {
            const outDir = join(this.stores.sessions.getDataDir(), 'office_outbox')
            mkdirSync(outDir, { recursive: true })
            const patchFile = join(outDir, `${latest.id}-worktree.patch`)
            writeFileSync(patchFile, patch, 'utf8')
            fin.patchFile = patchFile
          }
          delete fin.diffPreview
          latest.worktree = fin
          for (const f of fin.filesChanged || []) if (!latest.files.includes(f)) latest.files.push(f)
        } catch { /* 收尾异常不影响任务结果 */ }
      }

      this.activeRuns.delete(t.id)
      if (this.runningByChar.get(c.id) === t.id) this.runningByChar.delete(c.id)

      if (latest.status === 'done') {
        this.writeOutbox(latest)
        this.patchCharRt(c.id, { phase: 'celebrate', activityText: latest.worktree ? '工作树成果待合并' : '刚完成一单', taskId: null, groupId: null, pendingCard: null }, (latest.report.split('\n')[0] || '任务完成啦').slice(0, 36))
        const timer = setTimeout(() => {
          const cur = this.charRt.get(c.id)
          if (cur && !cur.taskId && cur.phase === 'celebrate') this.patchCharRt(c.id, { phase: 'idle', activityText: '待命中' })
        }, 4500)
        timer.unref?.()
      } else {
        this.patchCharRt(c.id, {
          phase: latest.status === 'failed' ? 'error' : 'idle', activityText: latest.status === 'failed' ? '遇到异常' : '已停止',
          taskId: null, groupId: null, pendingCard: null,
        }, latest.status === 'failed' ? latest.error.slice(0, 32) : '已停下，随时听候吩咐', latest.status === 'failed' ? 'alert' : 'work')
        if (latest.status === 'failed') {
          const timer = setTimeout(() => {
            const cur = this.charRt.get(c.id)
            if (cur && !cur.taskId && cur.phase === 'error') this.patchCharRt(c.id, { phase: 'idle', activityText: '待命中' })
          }, 12000)
          timer.unref?.()
        }
      }
      if (latest.report) {
        this.repo.addMessage({ id: idGen('msg'), characterId: c.id, taskId: latest.id, role: 'assistant', content: latest.report.slice(0, 16000) })
      }
      const tok = (latest.usage?.prompt || 0) + (latest.usage?.completion || 0)
      c.stats = c.stats || { done: 0, failed: 0, tokens: 0, cost: 0 }
      if (latest.status === 'done') c.stats.done++
      else if (latest.status === 'failed') c.stats.failed++
      c.stats.tokens += tok
      c.stats.cost = Number((Number(c.stats.cost || 0) + Number(latest.usage?.cost || 0)).toFixed(4))
      this.repo.saveCharacter(c)
      this.emitTask(latest)
      this.emit({ type: 'task_done', taskId: latest.id, characterId: c.id, groupId: latest.groupId, status: latest.status })
      this.afterTaskSettled(latest)
    }).catch((e: any) => {
      this.activeRuns.delete(t.id)
      if (this.runningByChar.get(c.id) === t.id) this.runningByChar.delete(c.id)
      const latest = this.tasks.get(t.id)
      if (latest) {
        latest.status = 'failed'; latest.error = cleanError(e?.message || e); latest.finishedAt = Date.now()
        this.emitTask(latest)
        this.afterTaskSettled(latest)
      }
    })
  }

  private handleChatEvent(taskId: string, charId: string, ev: Cfg): void {
    const t = this.tasks.get(taskId)
    if (!t || isTerminalTask(t.status)) return
    if (ev.status === 'turn_reset' || ev.reset) t.liveText = ''
    if (ev.status === 'llm_first_token') {
      if (t.phase !== 'thinking') { t.phase = 'thinking'; this.patchCharRt(charId, { phase: 'thinking', activityText: '模型正在思考…' }) }
      return
    }
    if (typeof ev.delta === 'string' && ev.status !== 'commentary') {
      t.liveText = (t.liveText || '').concat(ev.delta).slice(-10000)
      const pending = this.charRt.get(charId)?.pendingCard
      if (pending) {
        this.patchCharRt(charId, { pendingCard: null })
      }
      this.scheduleStreamFlush(taskId, charId)
      return
    }
    if (ev.tool_start && typeof ev.tool_start === 'object') {
      const ts = ev.tool_start
      const name = String(ts.name || '')
      t.phase = toolPhase(name)
      const brief = String(ts.summary || '').replace(/\s+/g, ' ').slice(0, 50)
      const labelMap: Record<string, string> = { research: '查资料 / 读文件', writing: '写文件 / 敲代码', command: '跑命令 / 验证', executing: '调用工具' }
      t.activityText = brief ? `${brief}` : labelMap[t.phase] || '执行中'
      t.steps = Array.isArray(t.steps) ? t.steps : []
      t.steps.push({ ts: Date.now(), name, text: brief || name, done: false })
      if (t.steps.length > 100) t.steps.splice(0, t.steps.length - 100)
      if (ts.path) {
        let q = this.toolPathQueues.get(taskId)
        if (!q) { q = new Map(); this.toolPathQueues.set(taskId, q) }
        const arr = q.get(name) || []
        arr.push(String(ts.path))
        q.set(name, arr)
      }
      this.patchCharRt(charId, { phase: t.phase, activityText: String(t.activityText).slice(0, 40), pendingCard: null }, undefined)
      this.emitTask(t)
      return
    }
    if (ev.tool && typeof ev.tool === 'object') {
      const tool = ev.tool
      if (tool.status === 'running') return
      const steps: Cfg[] = t.steps || []
      for (let i = steps.length - 1; i >= 0; i--) {
        const st = steps[i]!
        if (!st.done && st.name === String(tool.name || '')) {
          st.done = true; st.ok = tool.ok !== false
          if (tool.summary) st.text = String(tool.summary).slice(0, 90)
          break
        }
      }
      if (tool.ok !== false && (tool.name === 'ws_write_file' || tool.name === 'ws_edit_file' || tool.name === 'ws_replace_in_files')) {
        const q = this.toolPathQueues.get(taskId)?.get(String(tool.name || ''))
        const p = q?.shift() || ''
        if (p && !t.files.includes(p)) t.files.push(p)
      }
      if (!tool.ok && tool.summary) {
        t.steps.push({ ts: Date.now(), name: 'note', text: String(tool.summary).slice(0, 100), done: true, ok: false })
      }
      this.emitTask(t)
      return
    }
    if (ev.confirm && ev.confirm.id) {
      t.phase = 'waiting_human'
      this.patchCharRt(charId, {
        phase: 'waiting', activityText: '等你批准操作', pendingCard: { kind: 'confirm', id: String(ev.confirm.id), card: ev.confirm, taskId },
      }, '有个操作想请你确认～', 'alert')
      this.emitTask(t)
      return
    }
    if (ev.choice && ev.choice.id) {
      t.phase = 'waiting_human'
      this.patchCharRt(charId, {
        phase: 'waiting', activityText: '等你选方案', pendingCard: { kind: 'choice', id: String(ev.choice.id), card: ev.choice, taskId },
      }, '想请你拍个板～', 'alert')
      this.emitTask(t)
      return
    }
    if (ev.runtime_model && ev.runtime_model.model) {
      const rt = this.charRt.get(charId)
      if (rt) { rt.model = String(ev.runtime_model.model); t.model = rt.model }
      this.emit({ type: 'task_meta', taskId, model: t.model })
    }
    if (ev.usage && typeof ev.usage === 'object') {
      const u = ev.usage
      t.usage = {
        prompt: Number(u.prompt) || 0, completion: Number(u.completion) || 0, cached: Number(u.cached) || 0,
        cost: u.cost != null ? Number(u.cost) : null, model: u.model || t.model, provider: u.provider_label || u.provider || '',
        thinking: u.thinking_applied || t.thinking,
      }
      const rt = this.charRt.get(charId)
      if (rt) {
        rt.contextUsed = Number(u.last_prompt || u.prompt) || 0
        rt.model = String(u.model || rt.model)
      }
      this.emitTask(t)
    }
    if (ev.status === 'compacting') {
      this.patchCharRt(charId, { phase: 'thinking', activityText: '整理压缩上下文…' }, '上下文有点满，我整理一下…')
    }
    if (ev.error && !ev.status) {
      t.error = cleanError(ev.error)
      this.patchCharRt(charId, { phase: 'error', activityText: '调用出错' }, t.error.slice(0, 36), 'alert')
      this.emitTask(t)
    }
  }

  private scheduleStreamFlush(taskId: string, charId: string): void {
    if (this.flushTimers.has(taskId)) return
    const timer = setTimeout(() => {
      this.flushTimers.delete(taskId)
      const t = this.tasks.get(taskId)
      if (!t || isTerminalTask(t.status)) return
      this.emit({ type: 'task_stream', taskId, characterId: charId, liveText: t.liveText || '', phase: t.phase })
    }, 180)
    timer.unref?.()
    this.flushTimers.set(taskId, timer)
  }

  private afterTaskSettled(t: Cfg): void {
    if (t.kind === 'summary') {
      const g = this.groups.get(t.groupId)
      if (g && !g.finishedAt) {
        g.summaryTaskId = t.id
        g.finalReport = t.report || (t.error ? `汇总未完成：${t.error}` : '')
        const subs: Cfg[] = (g.taskIds || []).map((id: string) => this.tasks.get(id)).filter(Boolean)
        const okCount = subs.filter((s: Cfg) => s.status === 'done').length
        g.status = okCount > 0 ? 'done' : 'failed'
        if (!okCount && !g.error) g.error = '所有子任务均未成功完成，详情见各成员汇报'
        g.finishedAt = Date.now()
        this.summaryInFlight.delete(g.id)
        this.emitGroup(g)
        this.emit({ type: 'group_done', groupId: g.id, characterId: g.managerId, status: g.status })
      }
      this.kick()
      return
    }
    const groupIds = new Set<string>()
    for (const g of this.groups.values()) {
      if ((g.taskIds || []).includes(t.id)) groupIds.add(g.id)
    }
    for (const gid of groupIds) {
      const g = this.groups.get(gid)
      if (!g || g.status === 'stopped' || g.finishedAt) continue
      const subs: Cfg[] = (g.taskIds || []).map((id: string) => this.tasks.get(id)).filter(Boolean)
      if (!subs.length || !subs.every((s: Cfg) => isTerminalTask(s.status))) continue
      const okCount = subs.filter((s: Cfg) => s.status === 'done').length
      if (g.mode === 'manager' && okCount > 0 && !this.summaryInFlight.has(g.id)) {
        this.summaryInFlight.add(g.id)
        const mgr = this.chars.get(g.managerId) || this.managerChar()
        if (mgr) {
          g.status = 'running'
          g.phaseText = '主管正在汇总验收…'
          this.emitGroup(g)
          const digest = subs.map((s: Cfg) => `### ${s.title}（${this.chars.get(s.characterId)?.name || ''} · ${s.status}）\n${(s.report || s.error || '无产出').slice(0, 5000)}`).join('\n\n')
          const st = this.newTask({
            characterId: mgr.id, groupId: g.id, kind: 'summary', mode: 'manager',
            title: `汇总验收：${g.title}`,
            prompt: `【用户原始目标】\n${g.prompt}\n\n你刚才安排团队并行/协同完成了下面的子任务，现在请作为负责人做最终汇总验收：整合可交付成果、指出仍存在的风险或未通过项、给用户一份精炼清楚的总汇报。如果子任务已经产出完整可用的文档/代码，直接整合引用，不要无意义重写。\n\n${digest}`,
            expected: '面向用户的最终交付汇报',
            wsId: g.wsId || '',
          })
          g.summaryTaskId = st.id
          this.emitTask(st)
          this.emitGroup(g)
          this.kick()
          continue
        }
      }
      g.status = okCount > 0 ? 'done' : 'failed'
      if (g.status === 'failed') g.error = '团队没有子任务成功完成'
      g.finalReport = subs.filter((s: Cfg) => s.report).map((s: Cfg) => `【${s.title}】\n${s.report}`).join('\n\n---\n\n')
      g.finishedAt = Date.now()
      this.emitGroup(g)
      this.emit({ type: 'group_done', groupId: g.id, characterId: g.managerId, status: g.status })
    }
    this.kick()
  }

  private writeOutbox(t: Cfg): void {
    try {
      const dir = join(this.stores.sessions.getDataDir(), 'office_outbox')
      mkdirSync(dir, { recursive: true })
      const items: Cfg[] = []
      const mdFile = join(dir, `${t.id}-report.md`)
      const md = `# ${t.title}\n\n- 负责人：${this.chars.get(t.characterId)?.name || t.characterId}\n- 模型：${t.usage?.model || t.model || ''}\n- 完成时间：${new Date(t.finishedAt || Date.now()).toLocaleString()}\n\n## 任务指令\n\n${t.prompt}\n\n## 交付汇报\n\n${t.report}\n`
      writeFileSync(mdFile, md, 'utf8')
      items.push({ name: '任务汇报.md', kind: 'report', index: 0, size: Buffer.byteLength(md), storedPath: mdFile })

      const htmlMatch = t.report.match(/```html\s*([\s\S]*?)```/i)
      if (htmlMatch && htmlMatch[1]?.trim()) {
        const htmlFile = join(dir, `${t.id}.html`)
        const html = htmlMatch[1].trim()
        writeFileSync(htmlFile, html, 'utf8')
        items.push({ name: '交互预览.html', kind: 'html', index: items.length, size: Buffer.byteLength(html), storedPath: htmlFile })
      }
      for (const p of (t.files || []).slice(0, 20)) {
        items.push({ name: basename(p), kind: 'file', index: items.length, path: p })
      }
      t.deliverables = items
      this.repo.saveTask(t)
    } catch { /* 产物落盘失败不影响任务完成 */ }
  }

  getDeliverableContent(taskId: string, index: number): Cfg | null {
    const t = this.tasks.get(taskId)
    const item = t?.deliverables?.[index]
    if (!t || !item) return null
    let filePath = ''
    if (item.storedPath) {
      const outDir = resolve(join(this.stores.sessions.getDataDir(), 'office_outbox'))
      const p = resolve(String(item.storedPath))
      if (p.startsWith(outDir + sep) && existsSync(p)) filePath = p
    } else if (item.kind === 'file' && item.path) {
      const wsId = t.execWsId || t.wsId || this.chars.get(t.characterId)?.wsId || ''
      const baseRaw = t.worktree && !t.worktree.cleaned && t.worktree.path ? t.worktree.path : this.workspacePathOf(String(wsId))
      const base = resolve(String(baseRaw || ''))
      const p = resolve(base, String(item.path))
      if (base && (p.startsWith(base + sep) || p === base) && existsSync(p)) filePath = p
    }
    if (!filePath) return { ok: false, error: '文件不在本机或已被移动', item }
    const st = statSync(filePath)
    if (st.size > 4 * 1024 * 1024) return { ok: false, error: '文件超过 4MB，请到文件夹中直接查看', item }
    const content = readFileSync(filePath, 'utf8')
    return { ok: true, name: item.name, kind: item.kind, content, path: item.path || filePath, taskTitle: t.title }
  }

  cancelTask(taskId: string): boolean {
    const t = this.tasks.get(taskId)
    if (!t || isTerminalTask(t.status)) return false
    if (t.status === 'queued') {
      t.status = 'stopped'; t.finishedAt = Date.now(); t.error = '已取消排队'
      this.emitTask(t)
      this.afterTaskSettled(t)
      return true
    }
    t.status = 'stopped'; t.error = '已手动停止'
    const rt = this.charRt.get(t.characterId)
    if (rt?.pendingCard) {
      const pc = rt.pendingCard
      if (pc.kind === 'confirm') confirmRouteHandler({ id: pc.id, ok: false })
      else answerChoiceRouteHandler({ id: pc.id, custom: '任务已被用户停止' })
      rt.pendingCard = null
    }
    const r = this.activeRuns.get(taskId)
    r?.cancel()
    this.emitTask(t)
    return true
  }

  cancelGroup(groupId: string): Cfg {
    const g = this.groups.get(groupId)
    if (!g) throw new Error('协同单不存在')
    const tok = this.planTokens.get(groupId)
    if (tok) tok.cancelled = true
    for (const tid of [...(g.taskIds || []), g.summaryTaskId].filter(Boolean)) this.cancelTask(tid)
    g.status = 'stopped'
    g.finishedAt = Date.now()
    this.emitGroup(g)
    return g
  }

  stopAll(): Cfg {
    let n = 0
    for (const m of this.meetings.values()) {
      if (m.status === 'running') { this.cancelMeeting(m.id); n++ }
    }
    for (const g of this.groups.values()) {
      const tok = this.planTokens.get(g.id)
      if (tok) tok.cancelled = true
      if (g.status === 'planning' || g.status === 'awaiting_plan' || g.status === 'running') {
        g.status = 'stopped'; g.finishedAt = Date.now(); this.repo.saveGroup(g); this.emit({ type: 'group', group: g }); n++
      }
    }
    for (const t of this.tasks.values()) {
      if (t.status === 'queued' || t.status === 'running') { if (this.cancelTask(t.id)) n++ }
    }
    return { ok: true, stopped: n }
  }

  injectTask(taskId: string, text: string): Cfg {
    const t = this.tasks.get(taskId)
    const msg = String(text || '').trim()
    if (!t || !msg) return { ok: false, error: '任务或内容为空' }
    const r = this.activeRuns.get(taskId)
    if (t.status === 'running' && r) {
      r.inject(msg)
      t.steps = t.steps || []
      t.steps.push({ ts: Date.now(), name: 'user_inject', text: `现场补充：${msg.slice(0, 80)}`, done: true, ok: true })
      this.emitTask(t)
      return { ok: true, injected: true }
    }
    if (t.status === 'queued') {
      t.prompt = `${t.prompt}\n\n【补充说明】${msg.slice(0, 4000)}`
      this.emitTask(t)
      return { ok: true, appended: true }
    }
    return { ok: false, error: '任务已结束，请直接发新消息或点重试' }
  }

  retryTask(taskId: string): Cfg {
    const t = this.tasks.get(taskId)
    if (!t) throw new Error('任务不存在')
    if (!isTerminalTask(t.status) || this.activeRuns.has(taskId)) throw new Error('任务还在执行中')
    t.status = 'queued'; t.phase = 'queued'; t.error = ''; t.report = ''; t.liveText = ''
    t.steps = []; t.files = []; t.deliverables = []; t.waitingReason = ''; t.worktree = null; t.execWsId = ''; t.finishedAt = null; t.attempt = (t.attempt || 1) + 1
    if (t.groupId) {
      const g = this.groups.get(t.groupId)
      if (g) {
        g.status = 'running'; g.finishedAt = null; g.error = ''; g.summaryTaskId = ''
        for (const sid of (g.taskIds || [])) {
          const s = this.tasks.get(sid)
          if (s && s.status === 'skipped') {
            s.status = 'queued'; s.error = ''; s.finishedAt = null
            this.emitTask(s)
          }
        }
        this.emitGroup(g)
      }
    }
    this.emitTask(t)
    this.kick()
    return t
  }

  ackCard(taskId: string, cardId: string): void {
    const t = this.tasks.get(taskId)
    const charId = t?.characterId || [...this.charRt.entries()].find(([, rt]) => rt.pendingCard?.id === cardId)?.[0] || ''
    const rt = this.charRt.get(charId)
    if (rt?.pendingCard && (!cardId || rt.pendingCard.id === cardId)) {
      rt.pendingCard = null
      rt.phase = t && !isTerminalTask(t.status) ? 'thinking' : 'idle'
      rt.activityText = rt.taskId ? '继续执行中…' : '待命中'
      this.emitChar(charId)
    }
  }

  // —— 工作树验收与合并 ——
  async mergeTaskWorktree(taskId: string): Promise<Cfg> {
    const t = this.tasks.get(taskId)
    if (!t?.worktree) return { ok: false, error: '该任务没有独立工作树' }
    const r = await mergeOfficeWorktree(this.stores.sessions, t.worktree)
    if (r.worktree) { t.worktree = r.worktree; this.emitTask(t) }
    return r.ok ? { ok: true, worktree: t.worktree } : { ok: false, error: r.error, worktree: t.worktree }
  }

  async cleanupTaskWorktree(taskId: string, force = false): Promise<Cfg> {
    const t = this.tasks.get(taskId)
    if (!t?.worktree) return { ok: false, error: '该任务没有独立工作树' }
    const r = await cleanupOfficeWorktree(this.stores.sessions, t.worktree, force)
    if (r.worktree) { t.worktree = r.worktree; this.emitTask(t) }
    return r.ok ? { ok: true, worktree: t.worktree } : { ok: false, needsConfirm: r.needsConfirm, error: r.error, worktree: t.worktree }
  }

  async getTaskWorktreeDiff(taskId: string): Promise<Cfg> {
    const t = this.tasks.get(taskId)
    if (!t?.worktree) return { ok: false, error: '该任务没有独立工作树' }
    let fallback = ''
    if (t.worktree.patchFile && existsSync(String(t.worktree.patchFile))) {
      try { fallback = readFileSync(String(t.worktree.patchFile), 'utf8') } catch { /* ignore */ }
    }
    return readOfficeWorktreeDiff({ ...t.worktree, diffPreview: fallback })
  }

  // —— 产物接力与失败补跑 ——
  handoffTask(sourceTaskId: string, toCharacterId: string, note = ''): Cfg {
    const src = this.tasks.get(sourceTaskId)
    if (!src) throw new Error('源任务不存在')
    const target = this.chars.get(toCharacterId)
    if (!target) throw new Error('接收的同事不存在')
    if (toCharacterId === src.characterId && !note.trim()) throw new Error('请换一位同事接力，或写上补充说明再交给原负责人')
    const srcChar = this.chars.get(src.characterId)?.name || '同事'
    const cleanNote = String(note || '').trim().slice(0, 2000)
    const prompt = `${cleanNote || `请接手「${src.title}」的已有成果，在此基础上继续推进与完善。`}\n（这一棒来自 ${srcChar} 刚完成/交付的工作，具体成果全文见下方上游交接产物；不要推翻已有成果，先读懂再往下做。）`
    const t = this.newTask({
      characterId: target.id, title: `${cleanNote ? cleanNote.slice(0, 24) : '接力'} · ${src.title}`.slice(0, 60),
      prompt, expected: src.expected || '', mode: 'handoff', groupId: '', wsId: src.wsId || target.wsId || '',
      writeScopes: src.writeScopes, useWorktree: src.useWorktree === true && !src.worktree,
      dependsOn: [src.id],
    })
    t.dependsOn = src.status === 'done' ? [src.id] : []
    if (src.status !== 'done') t.prompt += `\n\n【参考原任务材料】\n原任务「${src.title}」状态为 ${src.status}，参考其内容如下：\n${(src.report || src.prompt).slice(0, 4500)}`
    this.emitTask(t)
    this.emit({ type: 'handoff', fromCharId: src.characterId, toCharId: target.id, taskId: t.id, sourceTaskId: src.id })
    this.kick()
    return t
  }

  retryGroupFailed(groupId: string): Cfg {
    const g = this.groups.get(groupId)
    if (!g) throw new Error('协同单不存在')
    const badTasks: Cfg[] = (g.taskIds || []).map((id: string) => this.tasks.get(id)).filter((t: Cfg | undefined): t is Cfg => !!t && ['failed', 'stopped', 'skipped'].includes(t.status))
    if (!badTasks.length) throw new Error('该协同组里没有需要补跑的失败/跳过任务')
    for (const t of badTasks) {
      t.status = 'queued'; t.phase = 'queued'; t.error = ''; t.report = ''; t.liveText = ''
      t.steps = []; t.deliverables = []; t.waitingReason = ''; t.worktree = null; t.execWsId = ''
      t.finishedAt = null; t.attempt = (t.attempt || 1) + 1
      this.emitTask(t)
    }
    g.status = 'running'; g.finishedAt = null; g.error = ''; g.summaryTaskId = ''; g.finalReport = ''
    this.summaryInFlight.delete(groupId)
    this.emitGroup(g)
    this.kick()
    return g
  }

  // —— 会议室：围桌讨论、控场与纪要转执行 ——
  getMeeting(id: string): Cfg | null {
    return this.meetings.get(id) || null
  }

  private meetingTranscriptText(m: Cfg): string {
    const lines = (m.turns || []).filter((t: Cfg) => t.text).map((t: Cfg) => `第${t.round}轮 · ${this.chars.get(t.characterId)?.name || '同事'}：${t.text}`)
    return lines.join('\n\n').slice(0, 24000)
  }

  private logMeetingUsage(m: Cfg, model: string, prov: Cfg | null, u: Cfg | null | undefined): void {
    if (!u || (!Number(u.prompt) && !Number(u.completion))) return
    const cfg = loadConfig(this.stores.cfg)
    const prompt = Number(u.prompt) || 0
    const completion = Number(u.completion) || 0
    const cached = Number(u.cached) || 0
    const [cost] = estimateCost(cfg, model, prompt, completion, cached, String(prov?.id || prov?.name || ''))
    try {
      this.stores.sessions.logUsage({
        ts: Date.now() / 1000, provider: String(prov?.name || prov?.id || ''), model,
        prompt, completion, cached, cost, rounds: 1, conv_id: `office_${m.id}`, kind: 'office_meeting',
      })
    } catch { /* 记账失败不阻塞会议 */ }
    m.usageTotal = m.usageTotal || { prompt: 0, completion: 0, cost: 0 }
    m.usageTotal.prompt += prompt
    m.usageTotal.completion += completion
    m.usageTotal.cost = Number((Number(m.usageTotal.cost || 0) + Number(cost || 0)).toFixed(4))
  }

  private defaultSpeakMeetingTurn(speaker: Cfg, m: Cfg, transcriptText: string): Promise<{ text: string; error?: string }> {
    return (async () => {
      const cfg = loadConfig(this.stores.cfg)
      const model = speaker.model || cfg.model || ''
      const prov = providerForModel(cfg, model, speaker.providerId || undefined)
      const level = speaker.thinking && speaker.thinking !== 'auto' ? speaker.thinking : 'low'
      const names = m.participantIds.map((id: string) => {
        const c = this.chars.get(id)
        return c ? `${c.name}（${c.role}）` : id
      }).join('、')
      const sys = [
        `你是会议室里的「${speaker.name}」，职务：${speaker.role}，专长：${speaker.specialty || '综合协作'}。`,
        speaker.persona ? `你的性格与做事风格：${String(speaker.persona).slice(0, 500)}` : '',
        '【会议规则】现在有一场多人圆桌讨论。请严格遵守：1. 只写你这一轮的发言正文，不要加「某某：」前缀，不要写旁白或括号动作说明；2. 发言精炼有料（120~240 字），给出你专业视角的具体判断、建议或风险；3. 第二轮起必须回应或补充前面同事提过的具体观点，严禁重复别人已经说过的内容；4. 不要执行任何工具或修改文件。',
      ].filter(Boolean).join('\n')
      const user = `【会议主题】\n${m.topic}\n\n【参会成员】\n${names}\n\n【到目前为止的讨论记录】\n${transcriptText || '（你是全场第一位发言者，请直接切入主题。）'}`
      let usageSum = { prompt: 0, completion: 0, cached: 0 }
      let lastStatus = 0
      const res = await llmOnceDetailed(this.stores.cfg, cfg, [
        { role: 'system', content: sys },
        { role: 'user', content: user },
      ], {
        model, provider: prov || undefined, maxTokens: 700, timeoutMs: 90_000,
        extraBody: { temperature: 0.7, ...thinkingParams(model, level) },
        onUsage: (u) => {
          usageSum.prompt += u.prompt || 0; usageSum.completion += u.completion || 0; usageSum.cached += u.cached || 0
          this.logMeetingUsage(m, model, prov, u as Cfg)
        },
      })
      lastStatus = res.status
      if (!usageSum.prompt && res.usage) this.logMeetingUsage(m, model, prov, res.usage as Cfg)
      const err = res.error || (!res.text ? '模型未返回发言内容' : '')
      const quota = isQuotaExhausted(lastStatus, err) || isQuotaError(err)
      return { text: String(res.text || '').trim(), error: err, ...(quota ? { quota: true } : {}) } as { text: string; error?: string }
    })()
  }

  private async defaultSummarizeMeeting(host: Cfg, m: Cfg, transcriptText: string, pool: PlanCharacterRef[]): Promise<{ summary: string; conclusions: string[]; items: NormalizedOfficePlan['items']; usage?: Cfg | null }> {
    const cfg = loadConfig(this.stores.cfg)
    const model = host.model || cfg.model || ''
    const prov = providerForModel(cfg, model, host.providerId || undefined)
    const level = host.thinking && host.thinking !== 'auto' ? host.thinking : 'low'
    const memberJson = pool.map((p) => ({ id: p.id, 名字: p.name, 职务: p.role }))
    const sys = [
      `你是会议主持人「${host.name}」。请把这场讨论整理成可执行纪要（【会议行动项纪要】）。`,
      '只输出一个合法 JSON 对象，不要 markdown 代码块，不要额外解释：{"summary":"3~5句话的核心结论与分歧说明","conclusions":["共识或结论1","共识或结论2"],"actionItems":[{"title":"行动项短标题","prompt":"可直接交给执行者执行的自包含具体指令","expected":"交付物/验收标准","assigneeId":"成员id","dependsOn":[]}]}。',
      '规则：actionItems 提 2~6 个最具体可落地的后续行动（若会议偏务虚，可给调研、出方案、写文档等行动），assigneeId 只能选给定成员 id，dependsOn 只填前序行动项的 0 起始下标数组。发言记录全文必须保留在行动项背景里供执行者参考。',
    ].join('\n')
    let logged = false
    const res = await llmOnceDetailed(this.stores.cfg, cfg, [
      { role: 'system', content: sys },
      { role: 'user', content: `【会议主题】\n${m.topic}\n\n【可选成员】\n${JSON.stringify(memberJson)}\n\n【完整发言记录】\n${transcriptText}` },
    ], {
      model, provider: prov || undefined, maxTokens: 2000, timeoutMs: 90_000,
      extraBody: thinkingParams(model, level),
      onUsage: (u) => { logged = true; this.logMeetingUsage(m, model, prov, u as Cfg) },
    })
    if (!logged && res.usage) this.logMeetingUsage(m, model, prov, res.usage as Cfg)
    const err = res.error || ''
    if (isQuotaExhausted(res.status, err) || isQuotaError(err)) {
      return { summary: `（会议发言已完整记录；纪要自动生成因额度不足停止：${cleanError(err)}）`, conclusions: [], items: [] }
    }
    const parsed = extractJsonObject(res.text || '')
    if (parsed) {
      const summary = String(parsed.summary || '').trim().slice(0, 2000)
      const conclusions = Array.isArray(parsed.conclusions) ? parsed.conclusions.map((s: unknown) => String(s || '').trim().slice(0, 300)).filter(Boolean).slice(0, 10) : []
      try {
        const plan = normalizeOfficePlan({ summary, subtasks: parsed.actionItems || parsed.subtasks }, { pool, all: pool, maxTasks: 6 })
        return { summary: summary || plan.summary, conclusions, items: plan.items }
      } catch {
        return { summary: summary || String(res.text || '').slice(0, 2000), conclusions, items: [] }
      }
    }
    return { summary: String(res.text || '').trim().slice(0, 2000) || '讨论已结束，纪要解析为空，可直接参考发言记录发起重拆。', conclusions: [], items: [] }
  }

  createMeeting(input: Cfg): Cfg {
    const topic = String(input.topic || '').trim().slice(0, 400)
    if (!topic) throw new Error('请填写会议主题')
    const ids: string[] = Array.isArray(input.participantIds) ? [...new Set(input.participantIds.map(String))].filter((id) => this.chars.has(id)) : []
    if (ids.length < 2 || ids.length > 6) throw new Error('圆桌会议请选择 2~6 位参会成员')
    for (const id of ids) {
      if (this.runningByChar.has(id)) throw new Error(`成员「${this.chars.get(id)!.name}」正在执行工作任务，等 TA 完成后再开会`)
      if (this.charRt.get(id)?.phase === 'meeting') throw new Error('有成员已经在另一场会议中，请稍后再召集')
    }
    const hostId = this.chars.has(String(input.hostId || '')) ? String(input.hostId) : this.getManagerId()
    const rounds = clampInt(input.rounds, 1, 4, 2)
    const now = Date.now()
    const m: Cfg = {
      id: idGen('mtg'), topic, hostId, participantIds: ids, rounds,
      maxCalls: ids.length * rounds + 1, callsUsed: 0,
      status: 'running', currentRound: 1, currentSpeakerId: '',
      opening: `各位好，今天围绕「${topic.slice(0, 60)}」讨论 ${rounds} 轮。请每位结合自己的专长说具体观点，第二轮起注意回应前面同事的发言，最后我来汇总成纪要和行动项。`,
      turns: [], summary: '', conclusions: [], actionItems: [], error: '',
      usageTotal: { prompt: 0, completion: 0, cost: 0 }, convertedGroupId: '',
      createdAt: now, updatedAt: now, finishedAt: null,
    }
    this.emitMeeting(m)
    ids.forEach((cid, idx) => {
      this.patchCharRt(cid, {
        phase: 'meeting', meetingId: m.id, meetingSeat: idx, meetingSpeakerId: '', speaking: false,
        taskId: null, groupId: null, activityText: '进入会议室就座…',
      }, '')
    })
    const stop = { stopped: false }
    this.meetingStops.set(m.id, stop)
    void this.runMeetingLoop(m.id, stop)
    return m
  }

  private syncMeetingSpeakerRt(m: Cfg, speakerId: string): void {
    m.currentSpeakerId = speakerId
    for (const cid of m.participantIds as string[]) {
      const isSpk = cid === speakerId
      this.patchCharRt(cid, {
        phase: 'meeting', meetingSpeakerId: speakerId, speaking: isSpk,
        activityText: isSpk ? '正在发言…' : speakerId ? '听同事发言' : '准备讨论',
      }, undefined)
    }
  }

  private releaseMeetingSeats(m: Cfg): void {
    for (const cid of m.participantIds as string[]) {
      const rt = this.charRt.get(cid)
      if (!rt || rt.meetingId !== m.id) continue
      this.patchCharRt(cid, {
        phase: 'idle', meetingId: null, meetingSeat: null, meetingSpeakerId: null, speaking: false,
        activityText: '待命中',
      }, undefined)
    }
  }

  private async meetingPause(ms: number, stop: { stopped: boolean }): Promise<void> {
    const step = 120
    let left = ms
    while (left > 0 && !stop.stopped) {
      await new Promise((r) => setTimeout(r, Math.min(step, left)))
      left -= step
    }
  }

  private async runMeetingLoop(id: string, stop: { stopped: boolean }): Promise<void> {
    const m = this.meetings.get(id)
    if (!m) return
    try {
      for (let r = 1; r <= m.rounds; r++) {
        if (stop.stopped || m.status !== 'running') return
        m.currentRound = r
        this.emitMeeting(m)
        for (let idx = 0; idx < m.participantIds.length; idx++) {
          if (stop.stopped || m.status !== 'running') return
          const cid = m.participantIds[idx] as string
          const speaker = this.chars.get(cid)
          if (!speaker) continue
          this.syncMeetingSpeakerRt(m, cid)
          m.callsUsed = Number(m.callsUsed || 0) + 1
          this.emitMeeting(m)

          const transcript = this.meetingTranscriptText(m)
          const res = this.deps.speakMeetingTurn
            ? await this.deps.speakMeetingTurn(speaker, m, transcript).then((out) => ({
                text: String(out.text || '').trim(), error: out.error || '', quota: isQuotaError(out.error || ''),
              }))
            : await this.defaultSpeakMeetingTurn(speaker, m, transcript) as Cfg

          if (stop.stopped || m.status !== 'running') return
          const quotaHit = Boolean((res as Cfg).quota) || isQuotaError(String(res.error || ''))
          if (quotaHit) {
            m.status = 'stopped'
            m.error = '模型额度不足，会议已按「没额度就停止」规则立即终止，未继续呼叫后续成员'
            m.finishedAt = Date.now()
            this.emitMeeting(m)
            this.releaseMeetingSeats(m)
            this.meetingStops.delete(id)
            this.emit({ type: 'meeting_done', meetingId: id, status: m.status })
            this.kick()
            return
          }
          const text = String(res.text || '').trim()
          m.turns.push({
            id: idGen('mturn'), round: r, index: m.turns.length, characterId: cid,
            text: text ? text.slice(0, 1200) : '', error: text ? '' : String(res.error || '该成员本轮未产出有效发言').slice(0, 200),
            ts: Date.now(), model: speaker.model || loadConfig(this.stores.cfg).model || '',
          })
          this.patchCharRt(cid, { speaking: false }, text ? text.slice(0, 52) : '')
          this.emitMeeting(m)
          this.emit({ type: 'meeting_turn', meetingId: id, characterId: cid, round: r })
          await this.meetingPause(r === m.rounds && idx === m.participantIds.length - 1 ? 300 : 650, stop)
        }
      }

      if (stop.stopped || m.status !== 'running') return
      const host = this.chars.get(m.hostId) || this.managerChar()
      if (!host) throw new Error('找不到会议主持人')
      this.patchCharRt(host.id, { activityText: '正在整理会议纪要…', meetingSpeakerId: host.id }, undefined)
      m.callsUsed = Number(m.callsUsed || 0) + 1
      this.emitMeeting(m)
      const transcript = this.meetingTranscriptText(m)
      const poolIds = [...new Set([...m.participantIds, m.hostId, ...this.listCharactersOrdered().map((c) => c.id)])] as string[]
      const pool = this.poolRefs(poolIds)
      const sum = this.deps.summarizeMeeting
        ? await this.deps.summarizeMeeting(host, m, transcript, pool)
        : await this.defaultSummarizeMeeting(host, m, transcript, pool)
      if (stop.stopped || m.status !== 'running') return
      m.summary = sum.summary || '讨论结束，未提取到纪要摘要。'
      m.conclusions = Array.isArray(sum.conclusions) ? sum.conclusions.slice(0, 10) : []
      m.actionItems = Array.isArray(sum.items) ? sum.items : []
      m.status = 'done'
      m.finishedAt = Date.now()
      m.currentSpeakerId = ''
      this.emitMeeting(m)
      this.releaseMeetingSeats(m)
      this.patchCharRt(host.id, { phase: host.id === m.participantIds.find((x: string) => x === host.id) ? 'idle' : 'celebrate', activityText: '纪要已整理完毕' }, '讨论结束，纪要和行动项已整理好')
      const hostTimer = setTimeout(() => {
        const rt = this.charRt.get(host.id)
        if (rt && !rt.taskId && rt.phase === 'celebrate') this.patchCharRt(host.id, { phase: 'idle', activityText: '待命中' }, undefined)
      }, 3500)
      hostTimer.unref?.()
      this.meetingStops.delete(id)
      this.emit({ type: 'meeting_done', meetingId: id, status: 'done' })
      this.kick()
    } catch (e: any) {
      m.status = 'failed'
      m.error = cleanError(e?.message || e) || '会议执行异常'
      m.finishedAt = Date.now()
      this.emitMeeting(m)
      this.releaseMeetingSeats(m)
      this.meetingStops.delete(id)
      this.kick()
    }
  }

  cancelMeeting(id: string): Cfg {
    const m = this.meetings.get(id)
    if (!m) throw new Error('会议不存在')
    if (m.status !== 'running') return m
    const stop = this.meetingStops.get(id)
    if (stop) stop.stopped = true
    m.status = 'stopped'
    m.finishedAt = Date.now()
    m.currentSpeakerId = ''
    m.error = '已手动结束讨论，已产生的发言记录完整保留（可直接查看记录或按现有记录重拆任务）'
    this.emitMeeting(m)
    this.releaseMeetingSeats(m)
    this.meetingStops.delete(id)
    this.kick()
    return m
  }

  meetingToTasks(meetingId: string, mode: 'draft' | 'replan' = 'draft'): Cfg {
    const m = this.meetings.get(meetingId)
    if (!m) throw new Error('会议不存在')
    if (!['done', 'stopped', 'failed'].includes(m.status)) throw new Error('会议还在进行中，等讨论结束或先结束会议再转任务')
    if (m.convertedGroupId && this.groups.has(String(m.convertedGroupId))) {
      return { ok: true, existed: true, group: this.groups.get(String(m.convertedGroupId)) }
    }
    const poolIds = [...new Set([...m.participantIds, m.hostId])] as string[]
    const group: Cfg = {
      id: idGen('grp'), mode: 'manager', sourceMeetingId: m.id,
      prompt: `根据会议室「${m.topic}」的讨论成果推进落地执行，不再重复空泛讨论，直接产出可验收结果。\n\n【会议纪要】\n${m.summary || '（见下方原始发言整理）'}\n\n【讨论发言摘录】\n${this.meetingTranscriptText(m).slice(0, 12000)}`,
      title: `会议落地 · ${m.topic.slice(0, 36)}`,
      summary: m.summary || '', status: 'planning', confirmPlan: true,
      candidateIds: poolIds, managerId: m.hostId,
      taskIds: [], summaryTaskId: '', finalReport: '', error: '', planDraft: [],
      wsId: String(m.wsId || this.chars.get(m.hostId)?.wsId || m.participantIds.map((pid: string) => this.chars.get(pid)?.wsId).find(Boolean) || ''),
      useWorktree: false, createdAt: Date.now(), updatedAt: Date.now(), finishedAt: null,
    }
    this.emitGroup(group)
    m.convertedGroupId = group.id
    this.emitMeeting(m)

    if (mode === 'draft' && Array.isArray(m.actionItems) && m.actionItems.length) {
      try {
        const plan = normalizeOfficePlan({ summary: m.summary || '会议行动项', subtasks: m.actionItems }, {
          pool: this.poolRefs(m.participantIds), all: this.poolRefs(this.listCharactersOrdered().map((c) => c.id)), maxTasks: 8,
        })
        group.summary = plan.summary
        group.planDraft = plan.items
        group.status = 'awaiting_plan'
        this.emitGroup(group)
        return { ok: true, group, mode: 'draft' }
      } catch { /* 落到主管重拆 */ }
    }
    void this.planGroup(group.id, `会议已经讨论过方向，请直接根据纪要中的行动项拆解 2~6 个可执行子任务，附带给每位执行者参考的完整会议背景。`)
    return { ok: true, group, mode: 'replan' }
  }
}

function isQuotaError(s: string): boolean {
  return /402|额度不足|余额不足|insufficient_quota|isQuotaExhausted/i.test(String(s || ''))
}
