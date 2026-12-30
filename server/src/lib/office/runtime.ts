// Office 常驻角色与任务运行时：状态存 SQLite，工作执行复用 chat.ts 完整主循环。
import { randomBytes } from 'node:crypto'
import { readdirSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, basename, join, resolve, sep } from 'node:path'
import { loadConfig, normalizeConfig, providerModelMeta, type ConfigStore } from '../../config.js'
import type { SessionStore } from '../../store.js'
import { estTokens, estimateCost, inferCtx, providerForModel, thinkingParams } from '../../llm.js'
import { llmOnceDetailed } from '../llm/llmonce.js'
import { isQuotaExhausted } from '../../failover.js'
import { confirmRouteHandler, answerChoiceRouteHandler, isPendingCardOpen, onPendingCardResolved } from '../../tools.js'
import { startServerChatRun } from '../../chat.js'
import { OfficeRepository } from './store.js'
import { extractPromptWantsFileWrite, listRecentWorkspaceFiles, verifyWorkTaskWrites } from './deliverables.js'
import {
  OFFICE_CAPABILITIES,
  extractJsonObject,
  normalizeOfficePlan,
  officeToolGate,
  resolveCapabilityTools,
  selectOfficeHistory, foldStaleOfficeHistory, salvagePartialPlan, routeAutoDecision,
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
import {
  buildDailyBriefingData,
  computeRoutineNextRun,
  computeCharAchievements,
  defaultDepartmentFor,
  renderBriefingHtml,
  renderBriefingMarkdown,
  sanitizeDepartment,
  sanitizeRecipeList,
  sanitizeRoutineInput,
} from './phase3.js'
import {
  buildBoardPromptRules,
  buildReviewPrompt,
  extractBlackboardLines, extractPeerAssistRequests, buildPeerAssistPromptRule,
  formatBlackboardBrief,
  OFFICE_SOP_PRESETS,
  parseReviewVerdict,
  sanitizeBoardInput,
} from './brain.js'

type Cfg = Record<string, any>
type Stores = { cfg: ConfigStore; sessions: SessionStore }

export type ChatRunResult = { cancelled: boolean; text: string; error: string; usage: Cfg | null; turnStatus?: string; forcedFinal?: boolean }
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
    avatar: { avVer: 2,  robot: false, species: 'cat', hair: 4, outfit: 1, skin: '#f2b36d', hairColor: '#2e2a35', shirt: '#3b8ea5', accent: '#a8e6ff' },
    catchphrase: ['先看数据口径', '我拉张表算一下', '这个趋势有意思'],
  },
  {
    key: 'copy', name: '鹿鸣', role: '文案策划', specialty: '品牌文案、活动策划、把复杂事讲动人',
    persona: '你是品牌文案策划。表达有画面感但不浮夸，先理解受众和场景，给出可直接使用的成稿，不写空话套话。',
    permission: 'auto', capabilities: ['web', 'kb', 'files_write'], thinking: 'medium',
    avatar: { avVer: 2, robot: false, hair: 9, outfit: 2, skin: '#f7d6bf', hairColor: '#8a4b32', shirt: '#e58b6b', accent: '#ffe3a3' },
    catchphrase: ['这句还不够有记忆点', '我去找点灵感', '换个更有温度的说法'],
  },
  {
    key: 'ops', name: '铁臂', role: '自动化运维', specialty: '批处理脚本、环境巡检、定时任务与工具自动化',
    persona: '你是稳重的自动化运维工程师。执行命令前先看影响面，危险操作先说明再确认，优先写可重复执行的小脚本。',
    permission: 'ask', capabilities: ['files_read', 'files_write', 'shell', 'mcp'], thinking: 'low',
    avatar: { avVer: 2,  robot: true, hair: 0, outfit: 3, skin: '#c9d6e8', hairColor: '#334155', shirt: '#64748b', accent: '#fbbf24' },
    catchphrase: ['环境一切正常', '我巡检一遍看看', '先做个小脚本试试'],
  },
  {
    key: 'legal', name: '慎言', role: '审校与风控', specialty: '合同与文本审校、逻辑挑刺、风险清单',
    persona: '你是严谨的审校与风控顾问。逐条核对事实、措辞和风险点，按严重程度列出问题与修改建议，不替用户做最终拍板。',
    permission: 'readonly', capabilities: ['files_read', 'kb', 'web'], thinking: 'medium',
    avatar: { avVer: 2,  robot: false, species: 'penguin', hair: 0, outfit: 1, skin: '#263248', hairColor: '#3f3a36', shirt: '#5c6b73', accent: '#d4a373' },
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
      avatar: { avVer: 2, robot: false, hair: 14, outfit: 1, skin: '#f6d2b8', hairColor: '#3b2733', shirt: '#e06d53', accent: '#ffd166' },
      social: { chatty: 0.45, sociable: 0.6 },
    },
    {
      ...base, id: 'char_zhou', ord: 2, name: '周岩', role: '架构与后端', isManager: false, deskIndex: 1,
      specialty: '系统架构、接口与数据、复杂代码实现',
      persona: '你是资深后端与架构工程师周岩。先读现有代码和约定再动手，改动保持小而准，完成后运行构建或测试验证，如实汇报结果。',
      permission: 'auto', capabilities: ['files_read', 'files_write', 'shell'], thinking: 'low',
      speechStyle: '直接、重逻辑和证据', catchphrase: ['先看下现有实现', '边界条件得兜住', '跑个测试验证下'],
      avatar: { avVer: 2, robot: false, hair: 2, outfit: 0, skin: '#f0c7a5', hairColor: '#2b262b', shirt: '#4f86c6', accent: '#9ad1ff' },
      social: { chatty: 0.3, sociable: 0.35 },
    },
    {
      ...base, id: 'char_tang', ord: 3, name: '唐棠', role: 'UI 视觉设计', isManager: false, deskIndex: 2,
      specialty: '视觉风格、交互体验、排版色彩与设计稿',
      persona: '你是 UI/UX 设计师唐棠。重视层级、留白、色彩一致性和微交互细节，产出具体可落地的设计规范或前端界面，不写空泛形容词。',
      permission: 'auto', capabilities: ['files_read', 'files_write', 'web'], thinking: 'medium',
      speechStyle: '有审美直觉，也讲用户感受', catchphrase: ['这个留白舒服多了', '配色想再温柔一点', '先画个草图看看'],
      avatar: { avVer: 2,  robot: false, species: 'fox', hair: 3, outfit: 2, skin: '#e8793f', hairColor: '#533445', shirt: '#9b72cf', accent: '#ff9ec4' },
      social: { chatty: 0.55, sociable: 0.7 },
    },
    {
      ...base, id: 'char_su', ord: 4, name: '苏禾', role: '前端与原型', isManager: false, deskIndex: 3,
      specialty: 'Vue/页面实现、交互动效、快速可玩原型',
      persona: '你是苏禾，一个行动派前端机器人。擅长把设计快速变成能跑、好看的页面或原型，写完必跑构建检查，遇到报错自己先修。',
      permission: 'auto', capabilities: ['files_read', 'files_write', 'shell'], thinking: 'low',
      speechStyle: '元气、利落、行动派', catchphrase: ['马上拼个原型！', '跑起来看看效果', '这个动效交给我'],
      avatar: { avVer: 2,  robot: true, species: 'robot', hair: 0, outfit: 3, skin: '#d4efe9', hairColor: '#2b4f4a', shirt: '#4db6a3', accent: '#8ff5d2' },
      social: { chatty: 0.5, sociable: 0.65 },
    },
    {
      ...base, id: 'char_qi', ord: 5, name: '齐墨', role: '调研分析师', isManager: false, deskIndex: 4,
      specialty: '资料检索、竞品分析、事实核查与结构化报告',
      persona: '你是调研分析师齐墨。多渠道交叉核实信息，标注来源链接，区分事实与推测；只读调研不改文件，报告结构清晰重点前置。',
      permission: 'readonly', capabilities: ['files_read', 'web', 'kb'], thinking: 'low',
      speechStyle: '冷静客观，注明出处', catchphrase: ['我去查查资料', '这条信息得核实下', '找到两个关键来源'],
      avatar: { avVer: 2,  robot: false, species: 'cat', hair: 4, outfit: 4, skin: '#f2b36d', hairColor: '#23384a', shirt: '#3d9ab5', accent: '#a9ecff' },
      social: { chatty: 0.35, sociable: 0.5 },
    },
    {
      ...base, id: 'char_an', ord: 6, name: '安然', role: '质量与审阅', isManager: false, deskIndex: 5,
      specialty: '测试验收、代码审阅、边界与回归风险检查',
      persona: '你是质量与审阅工程师安然。以挑出问题为己任，检查边界条件、异常路径、回归风险和验证证据；只报告有依据的问题，没发现问题就明确说。',
      permission: 'auto', capabilities: ['files_read', 'shell'], thinking: 'low',
      speechStyle: '细致、犀利但友善', catchphrase: ['我来挑挑刺', '这个边界测过吗', '再跑一遍回归看看'],
      avatar: { avVer: 2,  robot: false, species: 'dog', hair: 2, outfit: 4, skin: '#d99a4e', hairColor: '#4b3527', shirt: '#d99b3d', accent: '#ffe29a' },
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

// 人森深度捏脸整型字段范围表：[min, max, 默认值]（v2 精选自然人类部件库，与前端 officeAvatarParts.ts 保持一致）
const AVATAR_INT_RANGES: Record<string, [number, number, number]> = {
  hair: [0, 19, 0], outfit: [0, 7, 0], bodyType: [0, 1, 0], face: [0, 15, 1], eyes: [0, 11, 0], brows: [0, 9, 0], mouth: [0, 11, 0],
  blush: [0, 3, 1], nose: [0, 7, 0], beard: [0, 5, 0], mole: [0, 3, 0],
  headW: [0, 100, 50], headH: [0, 100, 50], chinSharp: [0, 100, 35], jawW: [0, 100, 45],
  cheekFull: [0, 100, 55], foreheadH: [0, 100, 50], headSize: [0, 100, 50],
  eyeSize: [0, 100, 50], eyeAspect: [0, 100, 50], eyeGap: [0, 100, 50], eyeY: [0, 100, 50], eyeTilt: [0, 100, 50], pupilSize: [0, 100, 50],
  browThick: [0, 100, 50], browLen: [0, 100, 50], browGap: [0, 100, 50], browY: [0, 100, 50], browTilt: [0, 100, 50],
  noseSize: [0, 100, 50], noseY: [0, 100, 50], noseTone: [0, 100, 50],
  mouthW: [0, 100, 50], mouthH: [0, 100, 50], mouthY: [0, 100, 50],
  blushSize: [0, 100, 50], blushAmt: [0, 100, 55], beardSize: [0, 100, 50],
  moleX: [0, 100, 50], moleY: [0, 100, 50], glassesSize: [0, 100, 50],
  bangLen: [0, 100, 50], hairVol: [0, 100, 50], bodyH: [0, 100, 50], bodyW: [0, 100, 50], shoulderW: [0, 100, 50],
}
// 旧版（无 avVer）五官/发型序号 → v2 精选自然部件序号映射表（与前端 LEGACY_AVATAR_PART_MAP 完全一致）
const AVATAR_PART_LEGACY_MAP: Record<string, number[]> = {
  hair: [8, 8, 9, 14, 15, 5, 10, 9, 3, 18, 7, 9, 0, 16, 1, 1, 12, 18, 13, 8, 0, 17, 12, 9, 3, 7, 4, 0, 10, 9, 8, 6],
  eyes: [0, 1, 2, 0, 10, 6, 1, 11, 3, 10, 5, 6, 0, 8, 4, 1, 3, 10, 7, 9, 2, 8, 10, 0],
  brows: [0, 1, 2, 3, 1, 8, 4, 5, 6, 3, 1, 7, 8, 3, 9, 0],
  nose: [0, 1, 2, 0, 4, 3, 2, 1, 4, 3, 6, 7],
  mouth: [0, 2, 4, 0, 5, 7, 8, 3, 11, 4, 0, 1, 6, 10, 0, 11, 8, 1, 8, 4],
}

function remapLegacyPartIndices(src: Cfg, dst: Cfg): void {
  for (const [k, table] of Object.entries(AVATAR_PART_LEGACY_MAP)) {
    if (typeof dst[k] === 'number' && Number.isFinite(dst[k])) {
      const idx = Math.max(0, Math.min(table.length - 1, Math.round(dst[k] as number)))
      dst[k] = table[idx]!
    }
  }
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
    department: sanitizeDepartment(body.department ?? prev.department, { role: String(body.role ?? prev.role ?? ''), isManager: !!(body.isManager ?? prev.isManager) }),
    specialty: String(body.specialty ?? prev.specialty ?? '').trim().slice(0, 200),
    persona: String(body.persona ?? prev.persona ?? '').trim().slice(0, 5000),
    speechStyle: String(body.speechStyle ?? prev.speechStyle ?? '').trim().slice(0, 120),
    catchphrase: Array.isArray(body.catchphrase) ? body.catchphrase.map((s: unknown) => String(s).slice(0, 30)).filter(Boolean).slice(0, 8) : (prev.catchphrase || []),
    avatar: (() => {
      const prevAv: Cfg = prev.avatar || {}
      const spSet = new Set(['human', 'robot', 'cat', 'dog', 'penguin', 'fox'])
      const rawSp = String(av.species || (av.robot ?? prevAv.robot ? 'robot' : 'human'))
      const species = spSet.has(rawSp) ? rawSp : 'human'
      // 旧眼镜 accessory（1/4/5/6）迁移到独立 glasses，使眼镜与耳机/发饰可同时佩戴
      let glassesRaw: unknown = av.glasses ?? prevAv.glasses
      let accessoryRaw: unknown = av.accessory ?? prevAv.accessory ?? 0
      if (glassesRaw === undefined || glassesRaw === null || glassesRaw === '') {
        const a = Number(accessoryRaw)
        glassesRaw = a === 1 ? 1 : a === 4 ? 2 : a === 5 ? 3 : a === 6 ? 4 : 0
        if ([1, 4, 5, 6].includes(a)) accessoryRaw = 0
      } else if ([1, 4, 5, 6].includes(Number(accessoryRaw))) {
        accessoryRaw = 0
      }
      const out: Cfg = { robot: species === 'robot', species, avVer: 2 }
      const mergedInts: Cfg = {}
      for (const k of Object.keys(AVATAR_INT_RANGES)) mergedInts[k] = av[k] ?? prevAv[k]
      const srcVer = av.avVer !== undefined ? Number(av.avVer) : Number(prevAv.avVer || 0)
      if (srcVer < 2) remapLegacyPartIndices({ avVer: 0 }, mergedInts)
      for (const [k, [min, max, def]] of Object.entries(AVATAR_INT_RANGES)) {
        out[k] = clampInt(mergedInts[k], min, max, def)
      }
      if (av.bodyType === undefined && prevAv.bodyType === undefined) out.bodyType = out.outfit === 7 ? 1 : 0
      out.accessory = clampInt(accessoryRaw, 0, 8, 0)
      out.glasses = clampInt(glassesRaw, 0, 11, 0)
      out.skin = hexColor(av.skin ?? prevAv.skin, '#f3cdb0')
      out.hairColor = hexColor(av.hairColor ?? prevAv.hairColor, '#3b2f35')
      out.shirt = hexColor(av.shirt ?? prevAv.shirt, '#5b8def')
      out.accent = hexColor(av.accent ?? prevAv.accent, '#ffd166')
      out.eyeColor = hexColor(av.eyeColor ?? prevAv.eyeColor, '#2e2636')
      out.pantsColor = hexColor(av.pantsColor ?? prevAv.pantsColor, '#46506b')
      out.blushColor = hexColor(av.blushColor ?? prevAv.blushColor, '#f47c8a')
      out.mouthColor = hexColor(av.mouthColor ?? prevAv.mouthColor, '#a85258')
      out.glassesColor = hexColor(av.glassesColor ?? prevAv.glassesColor, '#3a3544')
      for (const k of ['browColor', 'beardColor']) {
        const v = av[k] ?? prevAv[k] ?? ''
        out[k] = v === '' ? '' : hexColor(v, '')
      }
      return out
    })(),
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
  private toolPathById = new Map<string, Map<string, string>>()
  private planTokens = new Map<string, { cancelled: boolean }>()
  private summaryInFlight = new Set<string>()
  private subs = new Set<(ev: Cfg) => void>()
  private flushTimers = new Map<string, NodeJS.Timeout>()
  private kicking = false
  private routines = new Map<string, Cfg>()
  private routineTimer: NodeJS.Timeout | null = null
  private kickTimer: NodeJS.Timeout | null = null
  private unsubPendingCardResolved: (() => void) | null = null
  private runTokens = new Map<string, symbol>()
  private routineInFlight = new Set<string>()
  private routineTaskLinks = new Map<string, string>()
  private routineGroupLinks = new Map<string, string>()
  private disposed = false
  private blackboard = new Map<string, Cfg>()
  private boardInjectedAt = new Map<string, number>()
  private reviewInFlight = new Set<string>()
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
      concurrency: 6, peerAssist: true,
      routinesEnabled: true,
      autoReview: false,
      floorTheme: 'cream',
    })
    if (this.settings.routinesEnabled === undefined) this.settings.routinesEnabled = true
    if (this.settings.autoReview === undefined) this.settings.autoReview = false
    if (!this.settings.floorTheme) this.settings.floorTheme = 'cream'
    if (this.settings.peerAssist === undefined) this.settings.peerAssist = true
    if (!this.settings.concurrencyCustom && Number(this.settings.concurrency) === 3) this.settings.concurrency = 6
    if (!this.chars.size) {
      for (const c of this.repo.loadCharacters()) {
        if (c.avatar && typeof c.avatar === 'object') {
          const needVer = Number(c.avatar.avVer || 0) < 2
          if (needVer) remapLegacyPartIndices(c.avatar, c.avatar)
          for (const [k, [min, max, def]] of Object.entries(AVATAR_INT_RANGES)) {
            if (c.avatar[k] !== undefined || AVATAR_PART_LEGACY_MAP[k]) c.avatar[k] = clampInt(c.avatar[k], min, max, def)
          }
          if (needVer || c.avatar.avVer !== 2) {
            c.avatar.avVer = 2
            this.repo.saveCharacter(c)
          }
        }
        this.chars.set(c.id, c)
      }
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
      } else if (g.status === 'running') {
        g.status = 'stopped'; g.error = g.error || '服务重启，协同已暂停，可在协同单中补跑或重新交办'; g.phaseText = '服务重启后已暂停'; g.finishedAt = now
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
      if (!c.department) c.department = defaultDepartmentFor(c)
      this.charRt.set(c.id, this.newCharRt(c))
      this.repo.saveCharacter(c)
    }
    const bootNow = Date.now()
    for (const r of this.repo.loadRoutines()) {
      // 服务重启不补跑早已错过的排班，直接顺延到下一个未来时间点，避免启动瞬间集中扣费
      if (r.enabled && (!Number(r.nextRunAt) || Number(r.nextRunAt) < bootNow - 60_000)) r.nextRunAt = computeRoutineNextRun(r, bootNow)
      if (r.lastStatus === 'running') { r.lastStatus = ''; r.lastMessage = '服务重启，上次执行记录已重置'; r.activeTaskIds = []; r.activeGroupId = '' }
      this.routines.set(r.id, r)
    }
    for (const e of this.repo.loadBlackboard(80)) this.blackboard.set(e.id, e)
    // 定时检查是否有「所有上游已完成但尚无新事件触发」的任务需要解锁，并清理已在别处处理的确认卡
    this.kickTimer = setInterval(() => { this.pruneStalePendingCards(); this.kick() }, 4000)
    this.kickTimer.unref?.()
    this.unsubPendingCardResolved = onPendingCardResolved((cardId) => {
      for (const [charId, rt] of this.charRt.entries()) {
        if (rt.pendingCard?.id === cardId) { this.clearCharPendingCard(charId); break }
      }
    })
    this.routineTimer = setInterval(() => this.tickRoutines(), 10_000)
    this.routineTimer.unref?.()
  }

  dispose(): void {
    this.disposed = true
    this.unsubPendingCardResolved?.()
    this.unsubPendingCardResolved = null
    this.runTokens.clear()
    if (this.routineTimer) clearInterval(this.routineTimer)
    if (this.kickTimer) clearInterval(this.kickTimer)
    this.routineTimer = null
    this.kickTimer = null
    for (const timer of this.flushTimers.values()) clearTimeout(timer)
    this.flushTimers.clear()
    for (const stop of this.meetingStops.values()) stop.stopped = true
    for (const run of this.activeRuns.values()) { try { run.cancel() } catch {} }
    this.activeRuns.clear()
    this.runningByChar.clear()
  }

  private charView(c: Cfg): Cfg {
    return { ...c, department: c.department || defaultDepartmentFor(c), achievements: computeCharAchievements(c), runtime: this.charRt.get(c.id) }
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
    this.checkRoutineLinksForTask(t.id)
  }

  private emitGroup(g: Cfg): void {
    this.groups.set(g.id, g)
    g.updatedAt = Date.now()
    this.repo.saveGroup(g)
    this.emit({ type: 'group', group: g })
    this.checkRoutineLinksForGroup(g.id)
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
      .map((t) => ({ ...t, report: String(t.report || '').slice(0, 800), liveText: '', steps: (t.steps || []).slice(-6), runLogs: (t.runLogs || []).slice(-2).map((r: Cfg) => ({ ...r, output: String(r.output || '').slice(-800) })) }))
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
    const chars = this.listCharactersOrdered().map((c) => this.charView(c))
    const meetings = [...this.meetings.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 20)
    return {
      ok: true, settings: this.settings, characters: chars, groups, tasks, deliverables, meetings, routines: this.listRoutines(), blackboard: this.listBlackboard(),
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
    this.emit({ type: 'character_full', character: this.charView(c) })
    return this.charView(c)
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
        this.emit({ type: 'character_full', character: this.charView(occupant) })
      }
    }
    if (c.isManager && !prev.isManager) {
      for (const other of this.chars.values()) {
        if (other.id !== id && other.isManager) { other.isManager = false; this.repo.saveCharacter(other); this.emit({ type: 'character_full', character: this.charView(other) }) }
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
    const view = this.charView(c)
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
    if (typeof body.routinesEnabled === 'boolean') this.settings.routinesEnabled = body.routinesEnabled
    if (typeof body.autoReview === 'boolean') this.settings.autoReview = body.autoReview
    if (typeof body.floorTheme === 'string' && ['cream', 'mint', 'cafe', 'cyber'].includes(body.floorTheme)) this.settings.floorTheme = body.floorTheme
    if (typeof body.peerAssist === 'boolean') this.settings.peerAssist = body.peerAssist
    if (typeof body.lighting === 'string' && ['day', 'sunset', 'night'].includes(body.lighting)) this.settings.lighting = body.lighting
    if (Number.isFinite(Number(body.concurrency))) { this.settings.concurrency = clampInt(body.concurrency, 1, 8, 6); this.settings.concurrencyCustom = true }
    if (typeof body.managerId === 'string' && this.chars.has(body.managerId)) {
      this.settings.managerId = body.managerId
      for (const c of this.chars.values()) {
        const want = c.id === body.managerId
        if (!!c.isManager !== want) { c.isManager = want; this.repo.saveCharacter(c); this.emit({ type: 'character_full', character: this.charView(c) }) }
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
    this.emit({ type: 'character_full', character: this.charView(c) })
    return c
  }

  removeMemoryNote(characterId: string, noteId: string): void {
    const c = this.chars.get(characterId)
    if (!c) throw new Error('角色不存在')
    c.memoryNotes = (c.memoryNotes || []).filter((n: Cfg) => n.id !== noteId)
    this.repo.saveCharacter(c)
    this.emit({ type: 'character_full', character: this.charView(c) })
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
    const { selected: selRaw, dropped } = selectOfficeHistory(history, c.contextTurns, c.contextMaxTokens, estTokens)
    const selected = foldStaleOfficeHistory(selRaw)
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
        const wantPlan = /(拆解|分工规划|主管拆单|主管统筹|先规划再|多阶段依赖)/.test(prompt)
        resolvedMode = wantPlan ? 'manager' : 'parallel'
        resolvedTargets = targetIds
      } else {
        const decision = routeAutoDecision(prompt, chars, { runningIds: new Set(this.runningByChar.keys()), managerId: this.getManagerId() })
        if (decision?.mode === 'manager') {
          resolvedMode = 'manager'; resolvedTargets = decision.targetIds
        } else if (decision?.mode === 'direct') {
          resolvedMode = 'direct'; resolvedTargets = decision.targetIds
        } else {
          resolvedMode = 'direct'
          resolvedTargets = [this.getManagerId()]
        }
      }
    }
    // 写文件/生成网页代码意图若自动落到无 files_write 权限的角色（如只读主管兜底），自动改派给可写成员防权限拒绝与返工空转。
    // 只有用户显式勾选成员或 @名字 才视为指定对象；自动路由未选到人时 targetIds 为空，同样允许改派。
    const wantsFileWrite = extractPromptWantsFileWrite(prompt)
    const isExplicitTarget = (Array.isArray(input.targetIds) && input.targetIds.length > 0) || targetIds.length > 0
    const canWriteFile = (c: Cfg) => Array.isArray(c.capabilities) && c.capabilities.includes('files_write') && c.permission !== 'readonly'
    if (wantsFileWrite && !isExplicitTarget && (resolvedMode === 'direct' || resolvedMode === 'parallel')) {
      const cur = resolvedTargets.map((id) => this.chars.get(id)).filter((c): c is Cfg => !!c)
      if (cur.length && !cur.some(canWriteFile)) {
        const writer = chars.find((c) => canWriteFile(c) && /前端|后端|开发|工程|全栈|自动化|运维/.test(c.role || '')) || chars.find(canWriteFile)
        if (writer) { resolvedMode = 'direct'; resolvedTargets = [writer.id] }
      }
    }
    const poolIds = resolvedMode === 'manager' ? (targetIds.length ? targetIds : resolvedTargets.length ? resolvedTargets : chars.map((c) => c.id)) : resolvedTargets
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
      autoReview: input.autoReview !== undefined ? input.autoReview === true : this.settings.autoReview === true,
      reviewerId: String(input.reviewerId || ''), maxReviewRounds: Math.max(1, Math.min(2, Number(input.maxReviewRounds) || 1)),
      reviewRound: 0, reviewCount: 0, autoReworkCount: 0, reviewSummary: '', reviewPassed: false, reviewTaskId: '',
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
      attempt: 1, reworkCount: 0, lastFeedback: '', lastReportSnapshot: '', reviews: [], reviewStatus: '',
      createdAt: now, startedAt: null, finishedAt: null, updatedAt: now,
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
    } finally {
      this.planTokens.delete(groupId)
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
        model, provider: prov || undefined, maxTokens: 4096, timeoutMs: 90_000,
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
        // 输出超长被 max_tokens 截断时，抢救其中已完整闭合的子任务，避免整组失败或额外重试一次拆单
        try {
          const salvaged = salvagePartialPlan(res.text)
          if (salvaged) return normalizeOfficePlan(salvaged, { pool, all: pool, maxTasks: 6, fallbackSummary: g.prompt.slice(0, 120) })
        } catch { /* 抢救失败走下一次严格重试 */ }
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
    g.reviewCount = 0; g.autoReworkCount = 0; g.reviewRound = 0; g.reviewPassed = false; g.reviewSummary = ''; g.reviewTaskId = ''
    g.status = 'running'
    this.emitGroup(g)
    for (const t of created) this.emitTask(t)
    const mgr = this.chars.get(g.managerId)
    if (mgr) this.patchCharRt(mgr.id, { phase: 'idle', activityText: '统筹跟进中' }, '任务已分派，大家开工吧')
    this.kick()
  }

  private kick(): void {
    if (this.kicking) return
    this.kicking = true
    const skippedNow: Cfg[] = []
    try {
      const maxC = clampInt(this.settings.concurrency, 1, 8, 6)
      while (this.activeRuns.size < maxC) {
        const queued = [...this.tasks.values()].filter((t) => t.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)
        let started = false
        for (const t of queued) {
          const g = t.groupId ? this.groups.get(t.groupId) : null
          if (g && (g.status === 'stopped' || g.status === 'failed' || g.status === 'awaiting_plan' || g.status === 'planning')) continue
          const deps = (t.dependsOn || []).map((id: string) => this.tasks.get(id)).filter(Boolean)
          if (deps.some((d: Cfg) => ['failed', 'stopped', 'skipped'].includes(d.status))) {
            t.status = 'skipped'; t.phase = 'skipped'; t.finishedAt = Date.now(); t.waitingReason = ''
            t.activityText = '上游未完成，已跳过'
            t.error = '上游任务未成功完成，本步骤已自动跳过'
            const curRtSkip = this.charRt.get(t.characterId)
            if (curRtSkip && curRtSkip.taskId === t.id) this.patchCharRt(t.characterId, { phase: 'idle', activityText: '待命中', taskId: null, groupId: null, pendingCard: null }, '')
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

  private launchChatForTask(t: Cfg, c: Cfg, execWsId: string, continuation?: { supplements: string[]; prevReport: string }): void {
    const isReview = t.kind === 'review'
    const isSummary = t.kind === 'summary'
    const isMetaTask = isReview || isSummary
    const isAssist = t.isAssist === true
    const noHistory = isMetaTask || isAssist
    const upstream = (t.dependsOn || []).map((id: string) => this.tasks.get(id)).filter((x: Cfg | undefined): x is Cfg => !!x)
    const upstreamText = upstream.length
      ? upstream.map((u: Cfg) => `### 来自 ${this.chars.get(u.characterId)?.name || '同事'} 的「${u.title}」\n${(u.report || u.error || '（无正文）').slice(0, 4000)}`).join('\n\n')
      : ''
    // 只把普通工作对话（非审阅/汇总元任务）喂给后续任务模型，避免巨型审阅清单与 JSON 污染角色日常历史
    const rawHistory = c.contextSources?.history === false ? [] : this.repo.loadMessages(c.id, 300)
    const workHistory = rawHistory.filter((m) => (m.kind || this.tasks.get(m.taskId)?.kind || 'work') === 'work')
    const { selected: selRaw } = noHistory || c.contextSources?.history === false ? { selected: [] as Cfg[] } : selectOfficeHistory(workHistory, c.contextTurns, c.contextMaxTokens, estTokens)
    const selected = foldStaleOfficeHistory(selRaw)
    const prevReportInHistory = !isMetaTask && (t.reworkCount || 0) > 0 && selected.some((m: Cfg) => m.role === 'assistant' && m.taskId === t.id)

    const promptParts: string[] = []
    if (!isMetaTask && (t.reworkCount || 0) > 0 && t.lastFeedback) {
      // 返工历史里已有首轮任务指令和上一版报告时，本轮只发修改意见与简短原目标提醒，不再重复塞全文快照
      promptParts.push(`【第 ${t.reworkCount} 次返工修改要求】以下是本轮退回的修改意见，请在上一版基础上逐条解决并给出完整的修订版交付（不要只复述修改说明）：\n${t.lastFeedback}`)
      promptParts.push(`【原任务要求回顾】\n${String(t.prompt || '').slice(0, 1200)}`)
      if (!prevReportInHistory && t.lastReportSnapshot) promptParts.push(`【上一版交付内容（供对照修改）】\n${t.lastReportSnapshot}`)
    } else {
      promptParts.push(`【本次任务】\n${t.prompt}`)
      if (t.expected) promptParts.push(`【验收标准 / 期望产出】\n${t.expected}`)
    }
    if (upstreamText) promptParts.push(`【上游同事交接给你的成果】\n${upstreamText}`)
    if (t.groupId && this.groups.get(t.groupId) && !isMetaTask) promptParts.push(`【协同总目标】\n${this.groups.get(t.groupId)!.prompt}`)
    let userContent = promptParts.join('\n\n')

    const baseCapTools = resolveCapabilityTools(c.capabilities, c.customTools)
    // 用户显式点名某角色（非只读权限）直接做工作但角色缺 files_write（如主管默认只读能力包）时，仅在本次任务 payload 临时补写文件工具，不回写角色存档
    const grantWriteForTask = !isMetaTask && t.kind === 'work' && t.mode === 'direct' && c.permission !== 'readonly' && !(Array.isArray(c.capabilities) && c.capabilities.includes('files_write'))
    const mergedTools = grantWriteForTask ? [...new Set([...baseCapTools, 'ws_write_file', 'ws_edit_file', 'ws_replace_in_files'])] : baseCapTools
    const allTools = mergedTools
    const toolsAllow = isMetaTask ? allTools.filter((t) => t !== 'ask_choice') : allTools
    const hasBrowserTool = toolsAllow.includes('ws_browser') || toolsAllow.includes('ws_preview')
    const capLine = `【本工位工具权限底线】本次允许：文件写入=${toolsAllow.includes('ws_write_file') ? '是' : '否'}${grantWriteForTask ? '（本任务临时授予）' : ''}、运行命令/脚本测试=${toolsAllow.includes('ws_run_command') ? '是' : '否'}、浏览器预览截图=${hasBrowserTool ? '是' : '否'}。只能通过实际工具调用完成任务：未调用写文件工具（或命令脚本已真实落盘）并成功写入磁盘，严禁声称文件已写入/已生成；没有命令或浏览器权限时，严禁声称跑过 Node 测试、自动对局或浏览器截图验证。${!hasBrowserTool ? '本工位未授予浏览器预览截图权限，不要调用 ws_tool_search 找预览工具，也不要在命令行启动浏览器截图绕过权限限制。' : ''}若缺必要工具，如实说明缺什么并给出可执行代码或建议，绝不可编造已完成事实。`
    promptParts.push(capLine)
    userContent = promptParts.join('\n\n')

    let messages: any[] = selected.map((m: Cfg) => ({ role: 'user' === m.role ? 'user' : 'assistant', content: m.content }))
    if (continuation) {
      messages = [{ role: 'user', content: t.prompt }, { role: 'assistant', content: continuation.prevReport.slice(0, 5000) }]
      userContent = `【老板迟到送达的现场补充 · 请合并进最终交付】你刚才已交付一版（见上方 assistant 内容），但以下补充在那次输出前没来得及进入模型上下文。请结合你的上一版与这些补充直接输出修订后的最终完整交付：\n${continuation.supplements.join('\n').slice(0, 4000)}\n\n${capLine}`
    }
    messages.push({ role: 'user', content: userContent })

    const briefParts: string[] = []
    if (c.contextSources?.bulletin !== false && this.settings.bulletin) briefParts.push(`【团队项目简报】\n${this.settings.bulletin}`)
    const memText = noHistory ? '' : this.memoryTextFor(c, t.prompt)
    if (memText) briefParts.push(memText)
    if (Array.isArray(t.writeScopes) && t.writeScopes.length) {
      briefParts.push(`【本任务文件写入范围】你只能新建或修改以下范围内的文件：${t.writeScopes.join('、')}。超出范围的内容请写进汇报交给负责该部分的同学，不要硬改。`)
    }
    if (t.worktree) {
      briefParts.push(`【独立工作树环境】你当前工作目录是一个隔离的 git worktree（分支 ${t.worktree.branch}）。直接在里面正常读写和运行命令即可，完成后系统会自动在该分支提交；请勿执行 git checkout/git switch 切换分支，也严禁 git push。`)
    }
    if (!isReview) {
      const bbBrief = formatBlackboardBrief([...this.blackboard.values()], this.chars)
      if (bbBrief) briefParts.push(`【团队共享大脑 · 共享黑板】以下是你与同事共享的工作记忆与最新约定/发现，请遵循以保持一致：\n${bbBrief}`)
      briefParts.push(buildBoardPromptRules())
      if (t.kind === 'work' && !isAssist && !isSummary && this.settings.peerAssist !== false) {
        const roster = [...this.chars.values()].filter((x) => x.id !== c.id).slice(0, 7).map((x) => `${x.name}(${x.role})`).join('、')
        if (roster) briefParts.push(buildPeerAssistPromptRule(roster))
      }
    }

    const body: Cfg = {
      conv_id: `office_${c.id}`,
      messages,
      model: c.model || undefined,
      model_locked: !!(c.model && c.lockModel),
      thinking: c.thinking || undefined,
      temperature: c.temperature ?? undefined,
      ws_id: isSummary ? undefined : (execWsId || undefined),
      tools: isSummary ? false : toolsAllow.length > 0,
      tool_allow: toolsAllow,
      office_meta_task: isMetaTask,
      office_perm_mode: isReview ? 'readonly' : c.permission,
      office_task_id: t.id,
      office_owner_name: c.name,
      write_scopes: Array.isArray(t.writeScopes) ? t.writeScopes : [],
      office_ws_base: this.workspacePathOf(execWsId),
      office_persona: isMetaTask || c.contextSources?.persona === false ? '' : this.personaTextFor(c),
      context_brief: briefParts.join('\n\n'),
      max_rounds: isReview ? 3 : (isSummary || isAssist) ? 4 : (c.maxRounds || 16),
      max_tokens: isReview ? 2048 : isSummary ? 4096 : 16384,
      token_soft: isReview || isSummary ? 100_000 : 400_000,
      token_hard: isReview || isSummary ? 150_000 : 600_000,
      token_budget_cached_weight: 0.1, // token_soft/hard 按加权预算计（缓存命中不按 100% 新输入算），避免高缓存命中正常任务被 40 万账面量掐停
    }

    const userLogContent = (!isMetaTask && (t.reworkCount || 0) > 0) ? `【第 ${t.reworkCount} 次返工意见】${t.lastFeedback}`.slice(0, 4000) : String(t.prompt || '').slice(0, 8000)
    if (!continuation) this.repo.addMessage({ id: idGen('msg'), characterId: c.id, taskId: t.id, role: 'user', content: userLogContent, meta: { kind: t.kind || 'work' } })
    this.toolPathQueues.set(t.id, new Map())
    const runToken = Symbol(t.id)
    this.runTokens.set(t.id, runToken)
    const run = this.chatRunner(body, (ev) => this.handleChatEvent(t.id, c.id, ev))
    this.runningByChar.set(c.id, t.id)
    this.activeRuns.set(t.id, { cancel: run.cancel, inject: run.inject })

    void run.promise.then(async (res) => {
      if (this.runTokens.get(t.id) !== runToken) return
      this.runTokens.delete(t.id)
      const latest = this.tasks.get(t.id)
      if (!latest) {
        this.activeRuns.delete(t.id)
        if (this.runningByChar.get(c.id) === t.id) this.runningByChar.delete(c.id)
        return
      }
      latest.liveText = res.text || latest.liveText || ''
      latest.report = (res.text || '').trim() || (latest.report || '')
      let attemptTok = 0
      let attemptCost = 0
      if (res.usage) {
        const curU: Cfg = {
          prompt: Number(res.usage.prompt) || 0, completion: Number(res.usage.completion) || 0,
          cached: Number(res.usage.cached) || 0, cost: res.usage.cost != null ? Number(res.usage.cost) : null,
          model: res.usage.model || latest.model, provider: res.usage.provider_label || res.usage.provider || '',
          thinking: res.usage.thinking_applied || latest.thinking,
        }
        attemptTok = curU.prompt + curU.completion
        attemptCost = Number(curU.cost || 0)
        const p = latest.usagePrior
        latest.usage = p
          ? { ...curU, prompt: (Number(p.prompt) || 0) + curU.prompt, completion: (Number(p.completion) || 0) + curU.completion, cached: (Number(p.cached) || 0) + curU.cached, cost: p.cost != null || curU.cost != null ? (Number(p.cost) || 0) + (Number(curU.cost) || 0) : null }
          : curU
      }
      if (res.cancelled || latest.status === 'stopped') {
        latest.status = 'stopped'
        if (!latest.error) latest.error = '已手动停止'
      } else if (res.error || latest.error) {
        latest.status = 'failed'
        latest.error = cleanError(res.error || latest.error) || '执行失败'
      } else {
        latest.status = 'done'
        if (latest.kind === 'work' && !latest.isAssist) {
          try {
            const wsId0 = latest.execWsId || latest.wsId || c.wsId || ''
            const baseRaw = latest.worktree && !latest.worktree.cleaned && latest.worktree.path ? latest.worktree.path : this.workspacePathOf(String(wsId0))
            const chk = verifyWorkTaskWrites({
              baseDir: baseRaw ? resolve(String(baseRaw)) : '',
              files: latest.files || [],
              startedAt: Number(latest.startedAt || latest.createdAt || 0),
              report: latest.report || '',
            })
            if (!chk.ok) { latest.status = 'failed'; latest.error = chk.reason }
          } catch { /* 落盘核验异常不阻塞 */ }
        }
      }
      // 轮数/token 保险丝触发的收尾（limit）不再静默洗成普通 done：打上 budgetStopped 标记并在汇报末尾写明
      const stoppedByBudget = res.turnStatus === 'limit' || res.forcedFinal === true || (res.usage && res.usage.forced_final === true)
      if (latest.status === 'done' && stoppedByBudget) {
        latest.budgetStopped = true
        const limitNote = '（系统状态说明：本轮因触发工具轮数或加权预算保险丝提前进入收尾，以上为截至收尾时的交付说明，可能仍有未完成项，请对照实际文件与验证结果核对。）'
        if (!String(latest.report || '').includes('（系统状态说明：本轮因触发工具轮数')) {
          latest.report = `${latest.report || ''}\n\n---\n${limitNote}`
          latest.liveText = latest.report
        }
      }
      let boardPosted = 0
      let pendingPeerRequests: Array<{ targetCharId: string; targetName: string; request: string }> = []
      if (latest.status === 'done' && latest.kind === 'work' && !latest.isAssist) {
        const ex = extractPeerAssistRequests(latest.report, [...this.chars.values()], c.id)
        latest.report = ex.cleanedReport
        pendingPeerRequests = ex.requests
      }
      if (latest.status === 'done' && latest.kind !== 'review') {
        const { cleanedReport, items } = extractBlackboardLines(latest.report)
        if (items.length) {
          latest.report = cleanedReport
          for (const it of items) {
            try { const pr = this.postBlackboard({ kind: it.kind, text: it.text, pinned: false }, { fromAgent: true, characterId: latest.characterId, taskId: latest.id }); if (!pr.deduped) boardPosted++ } catch { /* 单条忽略 */ }
          }
        }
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

      // 老板手动现场补充若因模型已写最终答案而未被消费，最多自动补续答一次把补充真正落实（防「显示已送达实际没读」）
      if (attemptTok || attemptCost) {
        c.stats = c.stats || { done: 0, failed: 0, tokens: 0, cost: 0 }
        c.stats.tokens += attemptTok
        c.stats.cost = Number((Number(c.stats.cost || 0) + attemptCost).toFixed(4))
      }
      const leftoverSupp = Array.isArray(latest.pendingUserSupplements) ? latest.pendingUserSupplements.filter(Boolean) : []
      latest.pendingUserSupplements = []
      if (latest.status !== 'stopped' && !res.cancelled && leftoverSupp.length && !latest.injectContinued && latest.kind !== 'review' && !latest.isAssist) {
        latest.injectContinued = true
        latest.status = 'running'
        latest.phase = 'thinking'
        if (latest.usage) latest.usagePrior = { prompt: latest.usage.prompt || 0, completion: latest.usage.completion || 0, cached: latest.usage.cached || 0, cost: latest.usage.cost ?? null }
        this.repo.saveCharacter(c)
        this.repo.saveTask(latest)
        this.emitTask(latest)
        this.launchChatForTask(latest, c, latest.execWsId || execWsId, { supplements: leftoverSupp, prevReport: latest.report || t.liveText || '已完成初版' })
        return
      }
      this.activeRuns.delete(t.id)
      this.toolPathById.delete(t.id)
      if (this.runningByChar.get(c.id) === t.id) this.runningByChar.delete(c.id)

      if (latest.status === 'done') {
        this.writeOutbox(latest)
        let doneBubble = boardPosted > 0 ? `已把 ${boardPosted} 条新发现贴上团队黑板` : (latest.report.split('\n')[0] || '任务完成啦').slice(0, 36)
        if (latest.kind === 'review') {
          const rv = parseReviewVerdict(latest.report || '', 99)
          doneBubble = rv
            ? (rv.pass ? `审阅通过：${(rv.summary || '质量达标').slice(0, 24)}` : `审阅意见：${(rv.summary || '有修改项需返工').slice(0, 22)}`)
            : '审阅完成，已进入主管汇总'
        }
        this.patchCharRt(c.id, { phase: 'celebrate', activityText: latest.kind === 'review' ? '质量审阅完成' : (latest.worktree ? '工作树成果待合并' : '刚完成一单'), taskId: null, groupId: null, pendingCard: null }, doneBubble)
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
        this.repo.addMessage({ id: idGen('msg'), characterId: c.id, taskId: latest.id, role: 'assistant', content: latest.report.slice(0, 4000), meta: { kind: latest.kind || 'work' } })
      }
      c.stats = c.stats || { done: 0, failed: 0, tokens: 0, cost: 0 }
      if (latest.status === 'done') c.stats.done++
      else if (latest.status === 'failed') c.stats.failed++
      this.repo.saveCharacter(c)
      this.emitTask(latest)
      this.emit({ type: 'task_done', taskId: latest.id, characterId: c.id, groupId: latest.groupId, status: latest.status })
      this.afterTaskSettled(latest)
      try { this.handlePeerAssistCompletion(latest, pendingPeerRequests) } catch { /* 协作派生失败不影响原任务交付 */ }
    }).catch((e: any) => {
      if (this.runTokens.get(t.id) !== runToken) return
      this.runTokens.delete(t.id)
      this.activeRuns.delete(t.id)
      this.toolPathById.delete(t.id)
      if (this.runningByChar.get(c.id) === t.id) this.runningByChar.delete(c.id)
      if (!this.runningByChar.has(c.id)) this.patchCharRt(c.id, { phase: 'idle', activityText: '待命中', taskId: null, groupId: null, pendingCard: null }, '')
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
    if (ev.status === 'injected' && Array.isArray(t.pendingUserSupplements)) {
      const tx = String(ev.text || '')
      const idx = tx ? t.pendingUserSupplements.indexOf(tx) : 0
      if (idx >= 0 && idx < t.pendingUserSupplements.length) t.pendingUserSupplements.splice(idx, 1)
      else if (t.pendingUserSupplements.length && !tx) t.pendingUserSupplements.shift()
    }
    if (ev.status === 'llm_first_token') {
      if (t.phase !== 'thinking') { t.phase = 'thinking'; this.patchCharRt(charId, { phase: 'thinking', activityText: '模型正在思考…' }) }
      return
    }
    if (typeof ev.delta === 'string' && ev.status !== 'commentary') {
      t.liveText = (t.liveText || '').concat(ev.delta).slice(-10000)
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
        const idMap = this.toolPathById.get(taskId) || new Map<string, string>()
        if (ts.id) idMap.set(String(ts.id), String(ts.path))
        this.toolPathById.set(taskId, idMap)
      }
      this.patchCharRt(charId, { phase: t.phase, activityText: String(t.activityText).slice(0, 40), pendingCard: null }, undefined)
      this.emitTask(t)
      return
    }
    if (ev.tool && typeof ev.tool === 'object') {
      const tool = ev.tool
      if (tool.status === 'running') return
      const steps: Cfg[] = t.steps || []
      let matchedStep = false
      for (let i = steps.length - 1; i >= 0; i--) {
        const st = steps[i]!
        if (!st.done && st.name === String(tool.name || '')) {
          st.done = true; st.ok = tool.ok !== false
          if (tool.summary) st.text = String(tool.summary).slice(0, 90)
          matchedStep = true
          break
        }
      }
      const tName = String(tool.name || '')
      if (['ws_write_file', 'ws_edit_file', 'ws_replace_in_files'].includes(tName)) {
        let p = String(tool.path || '') || ''
        if (!p && tool.id) p = this.toolPathById.get(taskId)?.get(String(tool.id)) || ''
        if (!p) { const q = this.toolPathQueues.get(taskId)?.get(tName); p = q?.shift() || '' }
        // 即便工具因写后检查提示 ok:false，文件只要已落盘（summary 以「已写入/已编辑」开头）也属于真实产出
        const writtenOnDisk = tool.ok !== false || /^(已写入|已编辑)/.test(String(tool.summary || ''))
        if (p && writtenOnDisk && !t.files.includes(p)) t.files.push(p)
      }
      if (tName === 'ws_run_command' && Array.isArray(tool.changedFiles) && !tool.scope_rolled_back) {
        for (const cf of tool.changedFiles) {
          const p = String(cf || '').trim()
          if (p && !t.files.includes(p)) t.files.push(p)
        }
      }
      if (tName === 'ws_run_command' && !tool.quiet && (tool.output !== undefined || tool.cmd !== undefined)) {
        t.runLogs = [...(Array.isArray(t.runLogs) ? t.runLogs : []), {
          cmd: String(tool.cmd || '').slice(0, 200),
          output: String(tool.output || '').slice(-3000),
          exit: tool.exit != null && Number.isFinite(Number(tool.exit)) ? Number(tool.exit) : (tool.ok === false ? 1 : 0),
          ts: Date.now(),
        }].slice(-5)
      }
      // 只有没找到对应工具步时才补记失败行，避免同一次失败出现两条红叉
      if (!tool.ok && tool.summary && !matchedStep) {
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
      const pc = this.charRt.get(charId)?.pendingCard
      if (pc && !isPendingCardOpen(pc.id)) this.clearCharPendingCard(charId)
      this.emit({ type: 'task_stream', taskId, characterId: charId, liveText: (t.liveText || '').slice(-4000), phase: t.phase })
    }, 180)
    timer.unref?.()
    this.flushTimers.set(taskId, timer)
  }

  private spawnPeerAssists(parent: Cfg, reqs: Array<{ targetCharId: string; targetName: string; request: string }>): void {
    if (this.disposed || this.settings.peerAssist === false || !reqs.length) return
    const existingChildren = [...this.tasks.values()].filter((t) => t.assistParentId === parent.id)
    if (existingChildren.length >= 2) return
    let groupCount = parent.groupId ? [...this.tasks.values()].filter((t) => t.assistGroupId === parent.groupId).length : 0
    const parentChar = this.chars.get(parent.characterId)
    for (const r of reqs.slice(0, 2)) {
      if (existingChildren.length >= 2) break
      if (parent.groupId && groupCount >= 4) break
      if (!this.chars.has(r.targetCharId) || r.targetCharId === parent.characterId) continue
      const dup = existingChildren.some((x) => x.assistTargetId === r.targetCharId && String(x.assistRequest || '').slice(0, 30) === r.request.slice(0, 30))
      if (dup) continue
      const helper = this.chars.get(r.targetCharId)!
      const prompt = `【同事协作求助】你的同事 ${parentChar?.name || '同事'}（${parentChar?.role || ''}）在执行任务「${parent.title}」时向你发出具体求助，请用你自己的专长与工具帮他完成这一项支持：\n${r.request}\n\n【背景：原任务要求】\n${String(parent.prompt || '').slice(0, 800)}\n\n【对方当前阶段成果参考】\n${String(parent.report || '').slice(0, 1500)}\n\n请直接给出可直接整合使用的明确产出（不要再次发起求助，不要替对方修改未授权文件范围外的内容）。`
      const st = this.newTask({
        characterId: r.targetCharId, title: `协作帮办·${parentChar?.name || '同事'}求助`, prompt, expected: '给同事可直接采用的协作成果', mode: 'direct',
        groupId: '', wsId: parent.wsId || helper.wsId || '',
      })
      st.isAssist = true
      st.assistParentId = parent.id
      st.assistGroupId = parent.groupId || ''
      st.assistTargetId = r.targetCharId
      st.assistRequest = r.request
      this.emitTask(st)
      existingChildren.push(st)
      groupCount++
      this.emit({ type: 'peer_assist', phase: 'start', taskId: st.id, helperId: r.targetCharId, helperName: helper.name, requesterId: parent.characterId, requesterName: parentChar?.name || '同事', request: r.request.slice(0, 80) })
    }
    if (existingChildren.length) this.kick()
  }

  private handlePeerAssistCompletion(t: Cfg, pendingPeerReqs: Array<{ targetCharId: string; targetName: string; request: string }>): void {
    if (this.disposed) return
    if (t.isAssist) {
      const parent = t.assistParentId ? this.tasks.get(t.assistParentId) : null
      const requesterName = parent ? (this.chars.get(parent.characterId)?.name || '同事') : '同事'
      if (t.status === 'done' && t.report.trim()) {
        const oneLine = t.report.replace(/\s+/g, ' ').slice(0, 150)
        try { this.postBlackboard({ kind: '发现', text: `${requesterName} 的求助（${(t.assistRequest || '').slice(0, 40)}）→ ${this.chars.get(t.characterId)?.name || '同事'}：${oneLine}` }, { fromAgent: true, characterId: t.characterId, taskId: t.id }) } catch {}
        this.emit({ type: 'peer_assist', phase: 'done', taskId: t.id, helperId: t.characterId, helperName: this.chars.get(t.characterId)?.name || '同事', requesterId: parent?.characterId || '', requesterName, request: String(t.assistRequest || '').slice(0, 80) })
      } else if (t.status === 'failed') {
        this.emit({ type: 'peer_assist', phase: 'failed', taskId: t.id, helperId: t.characterId, helperName: this.chars.get(t.characterId)?.name || '同事', requesterId: parent?.characterId || '', requesterName, request: String(t.assistRequest || '').slice(0, 80) })
      }
      return
    }
    if (t.kind === 'work' && !t.isAssist && t.status === 'done' && pendingPeerReqs?.length) this.spawnPeerAssists(t, pendingPeerReqs)
  }

  private openSummaryTask(g: Cfg): Cfg | null {
    for (const t of this.tasks.values()) {
      if (t.kind === 'summary' && t.groupId === g.id && !isTerminalTask(t.status)) return t
    }
    return null
  }

  private settleGroupStatus(g: Cfg, subs: Cfg[]): void {
    const okCount = subs.filter((s: Cfg) => s.status === 'done').length
    const allOk = subs.length > 0 && okCount === subs.length
    g.status = allOk ? 'done' : 'failed'
    g.phaseText = allOk
      ? (g.autoReview !== false && g.reviewPassed === false && !!g.reviewSummary ? '已完成（有未达标项，见审阅说明）' : '已完成')
      : (okCount > 0 ? `部分完成 ${okCount}/${subs.length} · 可补跑未完成任务` : '未完成')
    if (!allOk) g.error = g.error || `${subs.length - okCount} 个子任务未成功交付（失败 / 停止 / 跳过）`
    g.finishedAt = Date.now()
  }

  private afterTaskSettled(t: Cfg): void {
    if (t.kind === 'summary') {
      this.summaryInFlight.delete(t.groupId || '')
      const g = t.groupId ? this.groups.get(t.groupId) : null
      if (g && g.status !== 'stopped' && !g.finishedAt && t.id === g.summaryTaskId) {
        const subs: Cfg[] = (g.taskIds || []).map((id: string) => this.tasks.get(id)).filter(Boolean)
        // 若还有子任务或审阅在跑（例如新一轮返工已开始），旧汇总不得覆盖当前协同状态
        if (!this.reviewInFlight.has(g.id) && subs.every((s: Cfg) => isTerminalTask(s.status))) {
          g.finalReport = t.report || (t.error ? `汇总未完成：${t.error}\n\n` : '') + subs.filter((s: Cfg) => s.report).map((s: Cfg) => `【${s.title}】\n${s.report}`).join('\n\n---\n\n')
          this.settleGroupStatus(g, subs)
          this.emitGroup(g)
          this.emit({ type: 'group_done', groupId: g.id, characterId: g.managerId, status: g.status })
        }
      }
      this.kick()
      return
    }
    if (t.kind === 'review') {
      const g = t.groupId ? this.groups.get(t.groupId) : null
      if (g) this.reviewInFlight.delete(g.id)
      if (g) this.finishAutoReview(g, t)
      return
    }
    const groupIds = new Set<string>()
    for (const g of this.groups.values()) {
      if ((g.taskIds || []).includes(t.id)) groupIds.add(g.id)
    }
    for (const gid of groupIds) { const g = this.groups.get(gid); if (g) g.subRev = (Number(g.subRev) || 0) + 1; this.evaluateGroupCompletion(gid) }
    this.kick()
  }

  private taskWorkspaceBase(t: Cfg): string {
    const wsId = t.execWsId || t.wsId || this.chars.get(t.characterId)?.wsId || ''
    const baseRaw = t.worktree && !t.worktree.cleaned && t.worktree.path ? t.worktree.path : this.workspacePathOf(String(wsId))
    return baseRaw ? resolve(baseRaw) : ''
  }

  private resultKindOf(name: string, isReport = false): 'html' | 'md' | 'csv' | 'code' | 'report' {
    if (isReport) return 'report'
    const low = String(name || '').toLowerCase()
    if (low.endsWith('.html') || low.endsWith('.htm')) return 'html'
    if (low.endsWith('.csv') || low.endsWith('.tsv')) return 'csv'
    if (low.endsWith('.md') || low.endsWith('.markdown')) return 'md'
    return 'code'
  }

  /** 给成果速览窗与旧任务补全文件用的统一成果清单：网页 > 结果报告 > CSV 表格 > 代码 > 汇报文档。 */
  getTaskResult(taskId: string): Cfg | null {
    const t = this.tasks.get(taskId)
    if (!t) return null
    const items: Cfg[] = []
    const seenNames = new Set<string>()
    const seenRel = new Set<string>()
    const push = (it: Cfg) => {
      const relKey = String(it.relPath || '').replace(/\\/g, '/').toLowerCase()
      if (relKey && seenRel.has(relKey)) return
      const key = `${it.source}:${it.source === 'deliverable' ? it.index : encodeURIComponent(it.relPath || it.name)}`
      items.push({ ...it, key })
      seenNames.add(String(it.name).toLowerCase())
      if (relKey) seenRel.add(relKey)
    }
    for (const d of (t.deliverables || [])) {
      push({ key: '', name: d.name, kind: d.kind === 'html' ? 'html' : d.kind === 'report' ? 'report' : this.resultKindOf(d.name), source: 'deliverable', index: d.index, relPath: d.path || '', size: d.size })
    }
    const base = this.taskWorkspaceBase(t)
    const wsId = t.execWsId || t.wsId || this.chars.get(t.characterId)?.wsId || ''
    if (base && existsSync(base)) {
      try {
        // 只补「本任务时间窗内新增/修改」或 t.files 真实记录过的文件；递归到 3 层子目录，绝不把根目录旧项目 index.html 混进当前任务
        const startMs = Number(t.startedAt || t.createdAt || 0) - 5000
        const extras = listRecentWorkspaceFiles({ baseDir: base, startMs, maxDepth: 3, maxFiles: 24, includePaths: t.files || [] })
        for (const f of extras) {
          if (!f.relPath.includes('/') && seenNames.has(f.name.toLowerCase())) continue
          push({
            name: f.relPath.includes('/') ? f.relPath : f.name,
            kind: this.resultKindOf(f.name),
            source: 'workspace',
            relPath: f.relPath,
            size: f.size,
          })
        }
      } catch { /* ignore */ }
    }
    const order: Record<string, number> = { html: 0, md: 1, csv: 2, code: 3, report: 4 }
    const sorted = [...items].sort((a, b) => (order[a.kind] ?? 5) - (order[b.kind] ?? 5) || String(a.name).localeCompare(String(b.name)))
    sorted.forEach((it, i) => { it.key = `r${i}` })
    return {
      ok: true, taskId: t.id, title: t.title, status: t.status, report: t.report || '', runLogs: t.runLogs || [],
      wsId: String(wsId || ''), items: sorted,
    }
  }

  getTaskResultContent(taskId: string, key: string): Cfg | null {
    const res = this.getTaskResult(taskId)
    const item = res?.items?.find((x: Cfg) => x.key === key)
    if (!res || !item) return { ok: false, error: '成果文件不存在' }
    if (item.source === 'deliverable') {
      const d = this.getDeliverableContent(taskId, Number(item.index) || 0)
      if (!d || d.ok === false) return d
      const kind = item.kind === 'report' ? 'report' : this.resultKindOf(d.name || item.name)
      return { ...d, kind }
    }
    const t = this.tasks.get(taskId)!
    const base = this.taskWorkspaceBase(t)
    const rel = String(item.relPath || item.name)
    const p = resolve(base, rel)
    if (!base || !(p.startsWith(base + sep)) || !existsSync(p)) return { ok: false, error: '文件不在工作目录或已被移动' }
    const st = statSync(p)
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return { ok: false, error: '文件过大或不是普通文件' }
    return { ok: true, name: item.name, kind: item.kind, content: readFileSync(p, 'utf8'), path: rel, wsId: res.wsId, relPath: rel, taskTitle: res.title }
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
      const seenRel = new Set<string>()
      for (const p of (t.files || []).slice(0, 20)) {
        const normP = String(p).replace(/\\/g, '/')
        if (seenRel.has(normP)) continue
        seenRel.add(normP)
        items.push({ name: basename(normP), kind: /\.html?$/i.test(normP) ? 'html' : 'file', index: items.length, path: normP })
      }
      // 补收任务执行时间窗内落盘的文件（含 games/tetris/index.html 这类子目录产物）
      try {
        const wsId = t.execWsId || t.wsId || this.chars.get(t.characterId)?.wsId || ''
        const baseRaw = t.worktree && !t.worktree.cleaned && t.worktree.path ? t.worktree.path : this.workspacePathOf(String(wsId))
        const base = baseRaw ? resolve(baseRaw) : ''
        const startMs = Number(t.startedAt || t.createdAt || 0) - 5000
        if (base && existsSync(base)) {
          const found = listRecentWorkspaceFiles({ baseDir: base, startMs, maxDepth: 3, maxFiles: 14 })
          for (const f of found) {
            if (items.length >= 14 || seenRel.has(f.relPath)) continue
            seenRel.add(f.relPath)
            items.push({ name: f.relPath.includes('/') ? f.relPath : f.name, kind: /\.html?$/i.test(f.name) ? 'html' : 'file', index: items.length, path: f.relPath })
          }
        }
      } catch { /* 目录扫描失败不影响已有交付 */ }
      items.forEach((it, i) => { it.index = i })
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
    } else if ((item.kind === 'file' || item.kind === 'html') && item.path) {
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
    const wsId = t.execWsId || t.wsId || this.chars.get(t.characterId)?.wsId || ''
    return { ok: true, name: item.name, kind: item.kind === 'html' ? 'html' : item.kind, content, path: item.path || filePath, taskTitle: t.title, wsId: item.storedPath ? '' : String(wsId), relPath: item.storedPath ? '' : String(item.path || '') }
  }

  deleteTask(taskId: string): void {
    const t = this.tasks.get(taskId)
    if (!t) return
    if (t.status === 'running' || this.activeRuns.has(taskId)) throw new Error('任务正在执行中，请先停止再删除')
    if (t.status === 'queued') { t.status = 'stopped'; t.phase = 'stopped'; t.finishedAt = Date.now(); this.repo.saveTask(t) }
    this.tasks.delete(taskId)
    this.repo.deleteTasks([taskId])
    for (const g of this.groups.values()) {
      const idx = (g.taskIds || []).indexOf(taskId)
      if (idx >= 0) {
        g.taskIds = g.taskIds.filter((id: string) => id !== taskId)
        if (g.summaryTaskId === taskId) g.summaryTaskId = ''
        this.emitGroup(g)
      }
    }
    this.emit({ type: 'task_deleted', taskId, groupId: t.groupId || '' })
    this.kick()
  }

  clearTasks(mode = 'finished'): Cfg {
    const ids: string[] = []
    for (const t of [...this.tasks.values()]) {
      if (t.status === 'running' || this.activeRuns.has(t.id)) continue
      if (mode === 'done' ? t.status === 'done' : isTerminalTask(t.status)) { ids.push(t.id); this.tasks.delete(t.id) }
    }
    if (ids.length) {
      const set = new Set(ids)
      this.repo.deleteTasks(ids)
      for (const g of this.groups.values()) {
        const before = (g.taskIds || []).length
        g.taskIds = (g.taskIds || []).filter((id: string) => !set.has(id))
        if (g.taskIds.length !== before) {
          if (g.summaryTaskId && set.has(g.summaryTaskId)) g.summaryTaskId = ''
          this.emitGroup(g)
        }
      }
      for (const id of ids) {
        const timer = this.flushTimers.get(id)
        if (timer) { clearTimeout(timer); this.flushTimers.delete(id) }
      }
      this.emit({ type: 'tasks_cleared', taskIds: ids, count: ids.length })
      this.kick()
    }
    return { ok: true, removed: ids.length }
  }

  cancelTask(taskId: string): boolean {
    const t = this.tasks.get(taskId)
    if (!t || isTerminalTask(t.status)) return false
    if (t.status === 'queued') {
      t.status = 'stopped'; t.phase = 'stopped'; t.finishedAt = Date.now(); t.error = '已取消排队'; t.activityText = '已取消排队'
      const curRt = this.charRt.get(t.characterId)
      if (curRt && curRt.taskId === t.id) this.patchCharRt(t.characterId, { phase: 'idle', activityText: '待命中', taskId: null, groupId: null, pendingCard: null }, '')
      this.emitTask(t)
      this.afterTaskSettled(t)
      return true
    }
    // 先作废本次运行代号并立即释放角色/并发槽，不等底层流慢吞吞收尾；晚到的旧回调会被 runTokens 拦截
    this.runTokens.delete(taskId)
    const r = this.activeRuns.get(taskId)
    this.activeRuns.delete(taskId)
    if (this.runningByChar.get(t.characterId) === taskId) this.runningByChar.delete(t.characterId)
    t.status = 'stopped'; t.phase = 'stopped'; t.error = '已手动停止'; t.finishedAt = t.finishedAt || Date.now(); t.activityText = '已手动停止'
    const rt = this.charRt.get(t.characterId)
    if (rt?.pendingCard) {
      const pc = rt.pendingCard
      rt.pendingCard = null
      try {
        if (pc.kind === 'confirm') confirmRouteHandler({ id: pc.id, ok: false })
        else answerChoiceRouteHandler({ id: pc.id, custom: '任务已被用户停止' })
      } catch { /* ignore */ }
    }
    try { r?.cancel() } catch { /* cancel 异常不影响槽位释放 */ }
    const curRt = this.charRt.get(t.characterId)
    if (curRt && (curRt.taskId === t.id || curRt.phase !== 'meeting')) {
      this.patchCharRt(t.characterId, { phase: 'idle', activityText: '已停止', taskId: null, groupId: null, pendingCard: null }, '')
    }
    this.emitTask(t)
    this.afterTaskSettled(t)
    return true
  }

  cancelGroup(groupId: string): Cfg {
    const g = this.groups.get(groupId)
    if (!g) throw new Error('协同单不存在')
    const tok = this.planTokens.get(groupId)
    if (tok) tok.cancelled = true
    for (const t of [...this.tasks.values()]) if (t.groupId === groupId) this.cancelTask(t.id)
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
      t.pendingUserSupplements = [...(Array.isArray(t.pendingUserSupplements) ? t.pendingUserSupplements : []), msg].slice(-10)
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
    t.steps = []; t.files = []; t.deliverables = []; t.waitingReason = ''; t.worktree = null; t.execWsId = ''; t.startedAt = null; t.finishedAt = null; t.attempt = (t.attempt || 1) + 1
    if (t.groupId) {
      const g = this.groups.get(t.groupId)
      if (g) {
        const isSummaryRetry = t.kind === 'summary'
        const openSum = this.openSummaryTask(g)
        if (openSum && openSum.id !== t.id) this.cancelTask(openSum.id)
        this.summaryInFlight.delete(g.id)
        g.status = 'running'; g.finishedAt = null; g.error = ''; g.summaryTaskId = isSummaryRetry ? t.id : ''
        g.reviewPassed = false; g.phaseText = isSummaryRetry ? '主管正在汇总验收…' : '补跑未完成任务中…'
        if (isSummaryRetry) this.summaryInFlight.add(g.id)
        for (const sid of (g.taskIds || [])) {
          const s = this.tasks.get(sid)
          if (s && s.status === 'skipped') {
            s.status = 'queued'; s.phase = 'queued'; s.error = ''; s.finishedAt = null; s.waitingReason = ''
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
    this.clearCharPendingCard(charId)
  }

  private clearCharPendingCard(charId: string): void {
    const rt = this.charRt.get(charId)
    if (!rt?.pendingCard) return
    rt.pendingCard = null
    rt.phase = rt.taskId ? 'thinking' : 'idle'
    rt.activityText = rt.taskId ? '继续执行中…' : '待命中'
    const tid = rt.taskId
    const t = tid ? this.tasks.get(tid) : null
    if (t && !isTerminalTask(t.status) && t.phase === 'waiting_human') {
      t.phase = 'thinking'
      t.activityText = rt.activityText
      this.emitTask(t)
    }
    this.emitChar(charId)
  }

  private pruneStalePendingCards(): void {
    for (const [charId, rt] of this.charRt.entries()) {
      if (rt.pendingCard && !isPendingCardOpen(rt.pendingCard.id)) this.clearCharPendingCard(charId)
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
    const openSum = this.openSummaryTask(g)
    if (openSum) this.cancelTask(openSum.id)
    for (const t of badTasks) {
      t.status = 'queued'; t.phase = 'queued'; t.error = ''; t.report = ''; t.liveText = ''
      t.steps = []; t.deliverables = []; t.waitingReason = ''; t.worktree = null; t.execWsId = ''
      t.startedAt = null; t.finishedAt = null; t.attempt = (t.attempt || 1) + 1
      this.emitTask(t)
    }
    g.status = 'running'; g.finishedAt = null; g.error = ''; g.summaryTaskId = ''; g.finalReport = ''
    g.reviewPassed = false; g.reviewCount = 0; g.autoReworkCount = 0; g.reviewRound = 0; g.reviewSummary = ''
    g.phaseText = '补跑未完成任务中…'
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

  // —— Phase 3：定时排班值班 ——
  listRoutines(): Cfg[] {
    return [...this.routines.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map((r) => ({ ...r }))
  }

  private saveAndEmitRoutine(r: Cfg): void {
    r.updatedAt = Date.now()
    this.routines.set(r.id, r)
    this.repo.saveRoutine(r)
    this.emit({ type: 'routine', routine: { ...r } })
  }

  createRoutine(body: Cfg): Cfg {
    const r = sanitizeRoutineInput(body, this.chars, null)
    this.saveAndEmitRoutine(r)
    return { ...r }
  }

  updateRoutine(id: string, body: Cfg): Cfg {
    const prev = this.routines.get(id)
    if (!prev) throw new Error('排班不存在')
    const next = sanitizeRoutineInput({ ...prev, ...body, id }, this.chars, prev)
    if (next.enabled && !prev.enabled) {
      next.consecutiveErrors = 0
      if (next.lastStatus === 'circuit_paused' || next.lastStatus === 'quota_paused') next.lastStatus = ''
    }
    this.saveAndEmitRoutine(next)
    return { ...next }
  }

  deleteRoutine(id: string): void {
    if (!this.routines.has(id)) throw new Error('排班不存在')
    this.routines.delete(id)
    this.repo.deleteRoutine(id)
    this.emit({ type: 'routine_deleted', routineId: id })
  }

  tickRoutines(nowMs = Date.now()): void {
    if (this.disposed || this.settings.routinesEnabled === false) return
    const maxC = clampInt(this.settings.concurrency, 1, 8, 6)
    for (const r of this.routines.values()) {
      if (!r.enabled || !Number(r.nextRunAt) || Number(r.nextRunAt) > nowMs) continue
      if (this.routineInFlight.has(r.id)) continue
      r.nextRunAt = computeRoutineNextRun(r, nowMs)
      if (this.activeRuns.size >= maxC) {
        r.nextRunAt = nowMs + 60_000
        r.lastMessage = '办公室并发槽已满，本轮自动顺延 1 分钟'
        this.saveAndEmitRoutine(r)
        continue
      }
      this.saveAndEmitRoutine(r)
      void this.executeRoutine(r.id, 'auto').catch(() => {})
    }
  }

  async runRoutineNow(id: string): Promise<Cfg> {
    return this.executeRoutine(id, 'manual')
  }

  private async executeRoutine(id: string, trigger: 'auto' | 'manual'): Promise<Cfg> {
    const r = this.routines.get(id)
    if (!r) throw new Error('排班不存在')
    if (trigger === 'auto' && (this.settings.routinesEnabled === false || !r.enabled)) return { ...r }
    const stillRunning = r.lastStatus === 'running' && (r.activeTaskIds || []).some((tid: string) => {
      const t = this.tasks.get(tid)
      return t && !isTerminalTask(t.status)
    }) || (r.activeGroupId && this.groups.get(r.activeGroupId) && !this.groups.get(r.activeGroupId)!.finishedAt)
    if (this.routineInFlight.has(id) || stillRunning) {
      if (trigger === 'auto') { r.nextRunAt = computeRoutineNextRun(r, Date.now()); this.saveAndEmitRoutine(r); return { ...r } }
      throw new Error('该排班上一轮任务还在执行中，请等本轮完成后再手动触发')
    }

    this.routineInFlight.add(id)
    r.lastRunAt = Date.now()
    r.runCount = Number(r.runCount || 0) + 1
    r.lastStatus = 'running'
    r.lastMessage = trigger === 'manual' ? '手动触发，正在下发…' : '排班到点自动下发…'
    r.lastTaskId = ''
    r.lastGroupId = ''
    r.activeTaskIds = []
    r.activeGroupId = ''
    this.saveAndEmitRoutine(r)

    const dispatchMode = r.mode === 'direct' ? 'direct' : r.mode
    try {
      const res = await this.dispatch({
        mode: dispatchMode, targetIds: r.targetIds, prompt: r.prompt, wsId: r.wsId,
        useWorktree: r.useWorktree === true, confirmPlan: r.confirmPlan === true,
      })
      const cur = this.routines.get(id)
      if (!cur) return { ok: false }
      if (res.groupId) {
        cur.lastGroupId = res.groupId
        cur.activeGroupId = res.groupId
        this.routineGroupLinks.set(res.groupId, id)
        cur.lastMessage = r.confirmPlan ? '正在拆单（已开启先审协同单，拆好后等你确认）' : '已自动下发协同任务，正在执行…'
        this.saveAndEmitRoutine(cur)
        this.checkRoutineLinksForGroup(res.groupId)
        const g = this.groups.get(res.groupId)
        if (g?.mode !== 'manager' && Array.isArray(g?.taskIds)) cur.activeTaskIds = [...g.taskIds]
        this.saveAndEmitRoutine(cur)
      } else if (res.taskId) {
        cur.lastTaskId = res.taskId
        cur.activeTaskIds = [res.taskId]
        this.routineTaskLinks.set(res.taskId, id)
        this.saveAndEmitRoutine(cur)
        this.checkRoutineLinksForTask(res.taskId)
      } else {
        this.settleRoutineOutcome(cur, false, '下发接口未返回有效任务标识', 'failed')
      }
      return { ...this.routines.get(id)! }
    } catch (e: any) {
      const cur = this.routines.get(id)
      this.routineInFlight.delete(id)
      if (cur) this.settleRoutineOutcome(cur, false, cleanError(e?.message || String(e)), 'failed')
      return cur ? { ...cur } : { ok: false }
    }
  }

  private checkRoutineLinksForTask(taskId: string): void {
    const rid = this.routineTaskLinks.get(taskId)
    if (!rid) return
    const t = this.tasks.get(taskId)
    if (!t || !isTerminalTask(t.status)) return
    this.routineTaskLinks.delete(taskId)
    const r = this.routines.get(rid)
    if (!r) return
    r.lastTaskId = taskId
    r.activeTaskIds = (r.activeTaskIds || []).filter((id: string) => id !== taskId)
    const remaining = (r.activeTaskIds || []).some((id: string) => {
      const x = this.tasks.get(id)
      return x && !isTerminalTask(x.status)
    })
    if (remaining || r.lastStatus !== 'running') { this.saveAndEmitRoutine(r); return }
    this.routineInFlight.delete(rid)
    const ok = t.status === 'done'
    this.settleRoutineOutcome(r, ok, ok ? (t.report || '本轮排班完成').split('\n')[0]!.slice(0, 120) : (t.error || `本轮排班状态：${t.status}`), t.status === 'done' ? 'done' : t.status)
  }

  private checkRoutineLinksForGroup(groupId: string): void {
    const rid = this.routineGroupLinks.get(groupId)
    if (!rid) return
    const g = this.groups.get(groupId)
    if (!g) return
    const r = this.routines.get(rid)
    if (!r) { this.routineGroupLinks.delete(groupId); return }
    if (g.status === 'awaiting_plan') {
      this.routineGroupLinks.delete(groupId)
      this.routineInFlight.delete(rid)
      r.lastStatus = 'awaiting_plan'
      r.lastMessage = '已自动拆好协同单，等你确认后开工（本轮不计成败）'
      r.consecutiveErrors = 0
      this.saveAndEmitRoutine(r)
      return
    }
    if (!g.finishedAt || !['done', 'failed', 'stopped'].includes(g.status)) return
    this.routineGroupLinks.delete(groupId)
    this.routineInFlight.delete(rid)
    r.lastGroupId = groupId
    const subs: Cfg[] = (g.taskIds || []).map((id: string) => this.tasks.get(id)).filter(Boolean)
    const okCount = subs.filter((s) => s.status === 'done').length
    const ok = g.status === 'done' && (subs.length === 0 || okCount > 0)
    this.settleRoutineOutcome(r, ok, ok ? `本轮协同完成 ${okCount}/${subs.length} 项` : (g.error || '本轮协同未成功完成'), ok ? 'done' : 'failed')
  }

  private settleRoutineOutcome(r: Cfg, ok: boolean, message: string, status: string): void {
    r.lastStatus = status
    r.lastMessage = String(message || '').slice(0, 300)
    this.routineInFlight.delete(r.id)
    if (ok) {
      r.successCount = Number(r.successCount || 0) + 1
      r.consecutiveErrors = 0
    } else {
      r.failCount = Number(r.failCount || 0) + 1
      r.consecutiveErrors = Number(r.consecutiveErrors || 0) + 1
      if (isQuotaError(r.lastMessage)) {
        r.enabled = false
        r.lastStatus = 'quota_paused'
        r.lastMessage = `遇到模型额度不足，已自动暂停该排班防扣费空转：${r.lastMessage.slice(0, 120)}`
      } else if (r.consecutiveErrors >= 3) {
        r.enabled = false
        r.lastStatus = 'circuit_paused'
        r.lastMessage = `连续 ${r.consecutiveErrors} 次执行未成功，已自动暂停排班。排查原因后重新开启即可恢复。`
      }
    }
    this.saveAndEmitRoutine(r)
  }

  // —— Phase 3：验收通过 / 退回返工闭环 ——
  private requeueTaskForRework(t: Cfg, feedback: string): void {
    const u0 = t.usage
    if (u0 && (u0.prompt || u0.completion)) {
      const p = t.usagePrior || { prompt: 0, completion: 0, cached: 0, cost: null }
      t.usagePrior = {
        prompt: (Number(p.prompt) || 0) + (Number(u0.prompt) || 0),
        completion: (Number(p.completion) || 0) + (Number(u0.completion) || 0),
        cached: (Number(p.cached) || 0) + (Number(u0.cached) || 0),
        cost: p.cost != null || u0.cost != null ? (Number(p.cost) || 0) + (Number(u0.cost) || 0) : null,
      }
    }
    t.lastReportSnapshot = String(t.report || '').slice(0, 3000)
    t.lastFeedback = feedback
    t.reworkCount = Number(t.reworkCount || 0) + 1
    t.attempt = Number(t.attempt || 1) + 1
    t.reviewStatus = 'rejected'
    t.status = 'queued'; t.phase = 'queued'; t.error = ''; t.report = ''; t.liveText = ''
    t.steps = []; t.files = []; t.deliverables = []; t.waitingReason = ''; t.worktree = null; t.execWsId = ''
    t.startedAt = null; t.finishedAt = null
    this.patchCharRt(t.characterId, { phase: 'research', activityText: '收到修改意见，排队等返工…', taskId: null, groupId: t.groupId || null, pendingCard: null }, `收到修改意见：${feedback}`.slice(0, 48), 'alert')
    this.emitTask(t)
  }

  reviewTask(taskId: string, body: Cfg): Cfg {
    const t = this.tasks.get(taskId)
    if (!t) throw new Error('任务不存在')
    if (!isTerminalTask(t.status) || this.activeRuns.has(taskId)) throw new Error('任务还在执行或排队中，请等交付后再验收')
    const approved = body.approved === true
    const feedback = String(body.feedback || '').trim().slice(0, 4000) || (approved ? '验收通过，符合预期。' : '未达预期：请对照验收标准核查完整性、准确性后重点改进再提交。')
    const reviewer = String(body.reviewer || '用户拍板').slice(0, 30)
    t.reviews = [...(t.reviews || []), { ts: Date.now(), reviewer, approved, feedback }].slice(-10)
    t.reviewStatus = approved ? 'approved' : 'rejected'
    if (approved) {
      this.emitTask(t)
      this.patchCharRt(t.characterId, { activityText: '成果已验收通过' }, '验收通过啦，谢谢认可！')
      this.emit({ type: 'review', taskId, characterId: t.characterId, approved: true, feedback })
      return t
    }

    this.requeueTaskForRework(t, feedback)
    if (t.groupId) {
      const g = this.groups.get(t.groupId)
      if (g) {
        const openSum = this.openSummaryTask(g)
        if (openSum) this.cancelTask(openSum.id)
        this.summaryInFlight.delete(g.id)
        g.status = 'running'; g.finishedAt = null; g.error = ''; g.summaryTaskId = ''
        g.reviewPassed = false; g.reviewCount = 0; g.autoReworkCount = 0; g.reviewRound = 0; g.reviewTaskId = ''
        g.phaseText = '人工退回返工中…'
        for (const sid of (g.taskIds || [])) {
          const s = this.tasks.get(sid)
          if (s && s.status === 'skipped') {
            s.status = 'queued'; s.phase = 'queued'; s.error = ''; s.finishedAt = null; s.waitingReason = ''
            this.emitTask(s)
          }
        }
        this.emitGroup(g)
      }
    }
    this.emit({ type: 'rework', taskId, characterId: t.characterId, feedback })
    this.kick()
    return t
  }

  reviewGroup(groupId: string, body: Cfg): Cfg {
    const g = this.groups.get(groupId)
    if (!g) throw new Error('协同单不存在')
    const approved = body.approved === true
    const feedback = String(body.feedback || '').trim().slice(0, 4000)
    const subs: Cfg[] = (g.taskIds || []).map((id: string) => this.tasks.get(id)).filter(Boolean)
    if (approved) {
      g.reviewStatus = 'approved'
      g.reviewFeedback = feedback || '整单验收通过'
      for (const s of subs) if (s.status === 'done') { s.reviewStatus = 'approved'; this.emitTask(s) }
      this.emitGroup(g)
      return this.getGroupDetail(groupId)!
    }

    let targets: Cfg[] = Array.isArray(body.taskIds) && body.taskIds.length
      ? subs.filter((s) => body.taskIds.includes(s.id))
      : subs.filter((s) => ['done', 'failed', 'stopped', 'skipped'].includes(s.status))
    targets = targets.filter((s) => isTerminalTask(s.status) && !this.activeRuns.has(s.id))
    if (!targets.length) throw new Error('没有处于已完成/已结束状态的可返工子任务')
    const fb = feedback || '整单审阅未通过，请结合验收标准与本任务职责重点改进后重新提交。'
    g.reviewStatus = 'rejected'
    g.reviewFeedback = fb
    for (const t of targets) this.requeueTaskForRework(t, fb)
    const openSum = this.openSummaryTask(g)
    if (openSum) this.cancelTask(openSum.id)
    this.summaryInFlight.delete(groupId)
    g.status = 'running'; g.finishedAt = null; g.error = ''; g.summaryTaskId = ''
    g.reviewPassed = false; g.reviewCount = 0; g.autoReworkCount = 0; g.reviewRound = 0; g.reviewTaskId = ''
    g.phaseText = '人工退回返工中…'
    // 被跳过且未被选中的下游一并重新排队
    for (const s of subs) {
      if (s.status === 'skipped' && !targets.some((x) => x.id === s.id)) {
        s.status = 'queued'; s.phase = 'queued'; s.error = ''; s.finishedAt = null; s.waitingReason = ''
        this.emitTask(s)
      }
    }
    this.emitGroup(g)
    this.kick()
    return this.getGroupDetail(groupId)!
  }

  // —— Phase 3：角色/团队配方导入 ——
  importRecipes(raw: unknown): Cfg[] {
    const freeCount = 8 - this.chars.size
    if (freeCount <= 0) throw new Error('8 个工位都已满员，请先移除一位成员再导入配方')
    const recipes = sanitizeRecipeList(raw, freeCount)
    const wsExists = (id: string) => {
      if (!id) return false
      try { return !!this.stores.sessions.open().prepare('SELECT id FROM workspaces WHERE id=?').get(id) } catch { return false }
    }
    const names = new Set([...this.chars.values()].map((c) => c.name))
    const created: Cfg[] = []
    for (const item of recipes) {
      const baseName = String(item.name).slice(0, 20)
      let nm = baseName
      for (let n = 2; names.has(nm); n++) nm = `${baseName}·${n}`.slice(0, 24)
      names.add(nm)
      const wsId = wsExists(String(item.wsId || '')) ? String(item.wsId) : ''
      created.push(this.createCharacter({ ...item, id: '', name: nm, wsId, deskIndex: null, isManager: false }))
    }
    return created
  }

  // —— Phase 3：今日站报（本地 0 token 汇总 + 可选 1 次模型润色 + HTML 海报入成果台） ——
  async generateBriefing(opts: Cfg = {}): Promise<Cfg> {
    const mgr = (opts.characterId && this.chars.get(String(opts.characterId))) || this.managerChar()
    if (!mgr) throw new Error('办公室还没有成员，请先招募成员')
    const st = this.getState()
    const data = buildDailyBriefingData({
      teamName: this.settings.teamName,
      now: Date.now(),
      characters: st.characters, tasks: [...this.tasks.values()],
      groups: [...this.groups.values()], meetings: [...this.meetings.values()],
      usageToday: st.usageToday,
    })
    let md = renderBriefingMarkdown(data)
    let polished = false
    if (opts.polish === true) {
      const cfg = loadConfig(this.stores.cfg)
      const model = mgr.model || cfg.model || ''
      const prov = providerForModel(cfg, model, mgr.providerId || undefined)
      const usageList: Cfg[] = []
      const res = await llmOnceDetailed(this.stores.cfg, cfg, [
        { role: 'system', content: '你是团队主管，请把下面这份办公室站报原始数据润色成一份结构清晰、有重点、有行动指向的团队日报（Markdown 格式，保留全部关键数字、成员战况表和交付清单，不要编造数据，不要写客套废话）。' },
        { role: 'user', content: md },
      ], {
        model, provider: prov || undefined, maxTokens: 2200, timeoutMs: 90_000,
        extraBody: { temperature: 0.4, ...thinkingParams(model, 'low') },
        onUsage: (u) => { usageList.push(u as unknown as Cfg) },
      })
      if (!res.error && res.text && res.text.trim().length >= 20) {
        md = `${res.text.trim()}\n\n---\n*由 ${mgr.name} 在本地真实统计基础上润色生成（${data.dateStr}）。*`
        polished = true
        try {
          const lastU = usageList.length ? usageList[usageList.length - 1]! : (res.usage as Cfg || {})
          const p = Number(lastU.prompt || 0)
          const c = Number(lastU.completion || 0)
          this.stores.sessions.logUsage({
            ts: Date.now() / 1000, provider: String(prov?.name || prov?.id || ''), model,
            prompt: p, completion: c, cached: Number(lastU.cached || 0), cost: 0, rounds: 1, conv_id: `office_briefing_${Date.now()}`, kind: 'office_briefing',
          })
        } catch { /* 记账失败不影响报告 */ }
      } else {
        md += `\n\n> 注：主管模型润色未完成（${cleanError(res.error || '模型返回为空').slice(0, 80)}），以上为实时统计原文。`
      }
    }

    const t = this.newTask({
      characterId: mgr.id, title: `今日团队站报 · ${data.dateStr}`,
      prompt: '一键汇总今日办公室任务、交付成果、花费开销与风险卡点生成站报',
      expected: 'Markdown 站报与 HTML 站报海报', mode: 'briefing', wsId: '',
    })
    t.status = 'done'; t.phase = 'done'; t.report = md; t.startedAt = Date.now(); t.finishedAt = Date.now()
    this.tasks.set(t.id, t)
    this.repo.saveTask(t)
    this.writeOutbox(t)
    const html = renderBriefingHtml({ ...data, now: Date.now() })
    const outDir = join(this.stores.sessions.getDataDir(), 'office_outbox')
    mkdirSync(outDir, { recursive: true })
    const htmlFile = join(outDir, `${t.id}-briefing.html`)
    writeFileSync(htmlFile, html, 'utf8')
    const items: Cfg[] = Array.isArray(t.deliverables) ? t.deliverables : []
    if (items[0]) items[0] = { ...items[0], name: '站报全文.md' }
    items.push({ name: '站报海报.html', kind: 'html', index: items.length, size: Buffer.byteLength(html), storedPath: htmlFile })
    t.deliverables = items
    this.repo.saveTask(t)
    this.emitTask(t)
    this.patchCharRt(mgr.id, { phase: 'celebrate', activityText: '今日站报已出', taskId: null, groupId: null }, '今日团队站报整理好啦，快看成果台！')
    return { ok: true, taskId: t.id, htmlIndex: items.length - 1, report: md, polished, deliverables: t.deliverables, briefing: data }
  }

  // —— 共享大脑黑板 ——
  listBlackboard(): Cfg[] {
    return [...this.blackboard.values()].sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.ts - a.ts)).map((e) => ({ ...e }))
  }

  postBlackboard(body: Cfg, opts: Cfg = {}): Cfg {
    const clean = sanitizeBoardInput(body)
    const fromAgent = !!opts.fromAgent
    const cid = fromAgent ? String(opts.characterId || '') : ''
    const authorName = fromAgent ? (this.chars.get(cid)?.name || '同事') : String(body.authorName || '你（老板）').slice(0, 24)
    if (fromAgent) {
      const norm = (v: unknown) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase()
      const dup = [...this.blackboard.values()].find((e) => norm(e.text) === norm(clean.text))
      if (dup) {
        dup.ts = Date.now()
        if (cid) { dup.authorCharId = cid; dup.authorName = authorName }
        this.repo.saveBlackboardEntry(dup)
        this.emit({ type: 'blackboard', entry: { ...dup } })
        return { ...dup, deliveredTo: 0, deduped: true }
      }
    }
    const entry: Cfg = {
      id: idGen('bd'), kind: clean.kind, text: clean.text, pinned: clean.pinned,
      authorCharId: cid, authorName, taskId: String(opts.taskId || ''), sopKey: String(body.sopKey || ''), ts: Date.now(),
    }
    this.blackboard.set(entry.id, entry)
    this.repo.saveBlackboardEntry(entry)
    this.repo.pruneBlackboard(50)
    const keepIds = new Set([...this.blackboard.values()].sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.ts - a.ts)).slice(0, 60).map((x) => x.id))
    for (const id of [...this.blackboard.keys()]) if (!keepIds.has(id)) this.blackboard.delete(id)
    this.emit({ type: 'blackboard', entry: { ...entry } })
    const deliveredTo = this.broadcastBoardToRunning(entry)
    return { ...entry, deliveredTo }
  }

  toggleBlackboardPin(id: string, pinned?: boolean): Cfg {
    const e = this.blackboard.get(id)
    if (!e) throw new Error('黑板条目不存在')
    e.pinned = pinned === undefined ? !e.pinned : !!pinned
    this.repo.saveBlackboardEntry(e)
    this.emit({ type: 'blackboard', entry: { ...e } })
    return { ...e }
  }

  deleteBlackboard(id: string): void {
    if (!this.blackboard.has(id)) throw new Error('黑板条目不存在')
    this.blackboard.delete(id)
    this.repo.deleteBlackboardEntry(id)
    this.emit({ type: 'blackboard_deleted', boardId: id })
  }

  private broadcastBoardToRunning(entry: Cfg): number {
    if (this.disposed) return 0
    let delivered = 0
    const now = Date.now()
    const tip = `【团队黑板实时同步 · ${entry.kind}】${entry.authorName} 刚更新：「${entry.text}」。与你当前任务相关请参考遵循，无关可忽略继续干活。`.slice(0, 260)
    for (const [taskId, run] of this.activeRuns.entries()) {
      const t = this.tasks.get(taskId)
      if (!t || t.status !== 'running' || t.kind === 'review') continue
      if (entry.taskId && entry.taskId === taskId) continue // 自己刚产出的条目不给自己发
      const last = this.boardInjectedAt.get(taskId) || 0
      if (now - last < 20_000) continue // 每个运行中任务最多每 20 秒插播一次黑板，防刷屏
      try { run.inject(tip); this.boardInjectedAt.set(taskId, now); delivered++ } catch { /* 注入失败不影响 */ }
    }
    return delivered
  }

  // —— 自动质检回环（质量审阅 → 退回返工 → 复审/主管汇总） ——
  updateGroupReviewConfig(groupId: string, body: Cfg): Cfg {
    const g = this.groups.get(groupId)
    if (!g) throw new Error('协同单不存在')
    if (typeof body.autoReview === 'boolean') g.autoReview = body.autoReview
    if (typeof body.reviewerId === 'string') g.reviewerId = this.chars.has(body.reviewerId) ? body.reviewerId : ''
    if (Number.isFinite(Number(body.maxReviewRounds))) g.maxReviewRounds = Math.max(1, Math.min(2, Math.trunc(Number(body.maxReviewRounds))))
    this.emitGroup(g)
    return this.getGroupDetail(groupId)!
  }

  private pickAutoReviewer(g: Cfg): Cfg | null {
    if (g.reviewerId && this.chars.has(g.reviewerId) && !this.runningByChar.has(g.reviewerId)) return this.chars.get(g.reviewerId)!
    const candidates = [...this.chars.values()].filter((c) => !this.runningByChar.has(c.id))
    const qa = candidates.find((c) => c.department === '质量部' || /质量|审阅|测试|核查/.test(c.role || ''))
    return qa || this.managerChar() || candidates[0] || null
  }

  private startAutoReview(g: Cfg): void {
    const reviewer = this.pickAutoReviewer(g)
    if (!reviewer) { g.reviewPassed = true; this.evaluateGroupCompletion(g.id); return }
    this.reviewInFlight.add(g.id)
    g.status = 'running'
    g.phaseText = `${reviewer.name} 正在进行质量审阅…`
    this.emitGroup(g)
    const subs: Cfg[] = (g.taskIds || []).map((id: string) => this.tasks.get(id)).filter(Boolean)
    const prompt = buildReviewPrompt(g, subs, reviewer.name, (id) => this.chars.get(id)?.name || '成员')
    const st = this.newTask({
      characterId: reviewer.id, groupId: g.id, kind: 'review', mode: 'review',
      title: `质量审阅第 ${(g.reviewCount || 0) + 1} 轮：${g.title.slice(0, 30)}`,
      prompt, expected: '严格 JSON 审阅结论', wsId: g.wsId || reviewer.wsId || '',
    })
    g.reviewCount = (g.reviewCount || 0) + 1
    g.reviewRound = g.reviewCount
    g.reviewTaskId = st.id
    this.emitTask(st)
    this.emitGroup(g)
    this.kick()
  }

  private finishAutoReview(g: Cfg, reviewTask: Cfg): void {
    this.reviewInFlight.delete(g.id)
    g.reviewedSubRev = Number(g.subRev || 0)
    if (g.status === 'stopped' || g.finishedAt) return
    const subs: Cfg[] = (g.taskIds || []).map((id: string) => this.tasks.get(id)).filter(Boolean)
    const verdict = reviewTask.status === 'done' ? parseReviewVerdict(reviewTask.report || reviewTask.liveText || '', subs.length) : null
    if (!verdict) {
      g.reviewSummary = reviewTask.status !== 'done'
        ? `质量审阅未完成（${reviewTask.error || '已停止'}），已直接转主管汇总，未强制拦截`
        : '审阅结论格式未按 JSON 返回，为防误伤已直接转主管汇总'
      g.reviewPassed = true
      this.emitGroup(g)
      this.evaluateGroupCompletion(g.id)
      return
    }
    if (verdict.pass) {
      g.reviewPassed = true
      g.reviewSummary = verdict.summary || '质量审阅通过'
      this.emitGroup(g)
      this.emit({ type: 'auto_review', groupId: g.id, pass: true, round: g.reviewCount || 1, summary: g.reviewSummary })
      this.evaluateGroupCompletion(g.id)
      return
    }

    const maxRework = g.maxReviewRounds || 1
    const doneReworks = Number(g.autoReworkCount || 0)
    const targets: Cfg[] = []
    for (const f of verdict.fixes) {
      const sub = subs[f.index]
      if (sub && !targets.some((x) => x.id === sub.id)) targets.push(sub)
    }
    for (const s of subs) {
      if (s.status !== 'done' && !targets.some((x) => x.id === s.id)) targets.push(s)
    }
    if (doneReworks >= maxRework) {
      // 自动返工已达上限：不再做一轮无人复检的额外重做，带未达标风险说明直接转主管汇总
      g.reviewPassed = false
      g.reviewSummary = `${verdict.summary}（自动返工 ${doneReworks} 轮已达上限仍未完全达标，转主管汇总）`
      g.status = 'running'; g.finishedAt = null
      this.emitGroup(g)
      this.emit({ type: 'auto_review', groupId: g.id, pass: false, round: g.reviewCount || 1, count: 0, summary: verdict.summary, exhausted: true })
      this.evaluateGroupCompletion(g.id)
      return
    }

    const openSum = this.openSummaryTask(g)
    if (openSum) this.cancelTask(openSum.id)
    this.summaryInFlight.delete(g.id)
    g.autoReworkCount = doneReworks + 1
    g.reviewPassed = false
    g.reviewSummary = `${verdict.summary}（退回 ${targets.length} 项第 ${g.autoReworkCount}/${maxRework} 轮自动返工中…）`
    for (const sub of targets) {
      if (!isTerminalTask(sub.status)) continue
      const fix = verdict.fixes.find((f) => subs[f.index]?.id === sub.id)
      this.requeueTaskForRework(sub, fix?.feedback || '上一轮交付未达标，请补齐关键内容后重新交付')
    }
    for (const s of subs) {
      if (s.status === 'skipped' && !targets.some((x) => x.id === s.id)) {
        s.status = 'queued'; s.phase = 'queued'; s.error = ''; s.finishedAt = null; s.waitingReason = ''
        this.emitTask(s)
      }
    }
    g.status = 'running'; g.finishedAt = null; g.summaryTaskId = ''
    g.phaseText = '正在按审阅意见返工…'
    this.emitGroup(g)
    this.emit({ type: 'auto_review', groupId: g.id, pass: false, round: g.reviewCount || 1, count: targets.length, summary: verdict.summary })
    this.kick()
  }

  private evaluateGroupCompletion(gid: string): void {
    const g = this.groups.get(gid)
    if (!g || g.status === 'stopped' || g.finishedAt) return
    if (this.reviewInFlight.has(g.id)) return
    const subs: Cfg[] = (g.taskIds || []).map((id: string) => this.tasks.get(id)).filter(Boolean)
    if (!subs.length || !subs.every((s: Cfg) => isTerminalTask(s.status))) return
    if (this.openSummaryTask(g)) return
    const okCount = subs.filter((s: Cfg) => s.status === 'done').length
    const maxRework = g.maxReviewRounds || 1
    const subsChangedSinceReview = (g.reviewCount || 0) === 0 || (g.reviewedSubRev || 0) !== (g.subRev || 0)
    if (g.mode === 'manager' && okCount > 0 && g.autoReview === true && !g.reviewPassed && !this.summaryInFlight.has(g.id) && subsChangedSinceReview && (g.reviewCount || 0) <= maxRework) {
      this.startAutoReview(g)
      return
    }
    if (g.mode === 'manager' && okCount > 0 && !this.summaryInFlight.has(g.id)) {
      this.summaryInFlight.add(g.id)
      const mgr = this.chars.get(g.managerId) || this.managerChar()
      if (mgr) {
        g.status = 'running'; g.finishedAt = null
        if (g.reviewSummary) g.reviewSummary = g.reviewPassed
          ? g.reviewSummary.replace('自动返工中…', '自动返工与复检已通过')
          : g.reviewSummary.replace('自动返工中…', '自动返工结束（未复检通过）')
        g.phaseText = '主管正在汇总验收…'
        this.emitGroup(g)
        const digest = subs.map((s: Cfg) => `### ${s.title}（${this.chars.get(s.characterId)?.name || ''} · ${s.status}）\n${(s.report || s.error || '无产出').slice(0, 3500)}`).join('\n\n').slice(0, 24000)
        const st = this.newTask({
          characterId: mgr.id, groupId: g.id, kind: 'summary', mode: 'manager',
          title: `汇总验收：${g.title}`,
          prompt: `【用户原始目标】\n${g.prompt}\n\n你刚才安排团队并行/协同完成了下面的子任务，现在请作为负责人做最终汇总验收：整合可交付成果、指出仍存在的风险或未通过项、给用户一份精炼清楚的总汇报。如果子任务已经产出完整可用的文档/代码，直接整合引用，不要无意义重写。请直接给出最终汇总，严禁调用 ask_choice 或向用户追问，遗留问题直接写进「风险与待确认」小节即可。\n\n${digest}`,
          expected: '面向用户的最终交付汇报',
          wsId: g.wsId || '',
        })
        g.summaryTaskId = st.id
        this.emitTask(st)
        this.emitGroup(g)
        this.kick()
        return
      }
      this.summaryInFlight.delete(g.id)
    }
    g.finalReport = subs.filter((s: Cfg) => s.report).map((s: Cfg) => `【${s.title}】\n${s.report}`).join('\n\n---\n\n')
    this.settleGroupStatus(g, subs)
    this.emitGroup(g)
    this.emit({ type: 'group_done', groupId: g.id, characterId: g.managerId, status: g.status })
    this.kick()
  }

  // —— SOP 专业团队模板一键成团 ——
  applyTeamPreset(key: string): Cfg {
    const preset = OFFICE_SOP_PRESETS.find((p) => p.key === key)
    if (!preset) throw new Error('找不到该团队 SOP 模板')
    const hasManagerBefore = !!this.getManagerId()
    const names = new Set([...this.chars.values()].map((c) => c.name))
    const created: Cfg[] = []
    const reused: Cfg[] = []
    const skipped: string[] = []
    for (const m of preset.members as Cfg[]) {
      if (names.has(m.name)) {
        reused.push([...this.chars.values()].find((c) => c.name === m.name)!)
        continue
      }
      if (this.chars.size >= 8) { skipped.push(m.name); continue }
      const c = this.createCharacter({ ...m, id: '', deskIndex: null, isManager: !!m.isManager && !hasManagerBefore })
      created.push(c)
      names.add(c.name)
    }
    for (const e of this.blackboard.values()) {
      if (e.sopKey) { e.sopKey = ''; e.pinned = false; this.repo.saveBlackboardEntry(e); this.emit({ type: 'blackboard', entry: { ...e } }) }
    }
    this.postBlackboard({ kind: '约定', text: preset.charter, pinned: true, authorName: `${preset.name} · SOP`, sopKey: preset.key }, {})
    if (preset.autoReview) this.updateSettings({ autoReview: true })
    return {
      ok: true,
      preset: { key: preset.key, name: preset.name, autoReview: preset.autoReview },
      created: created.map((c) => c.name), reused: reused.map((c) => c.name), skipped,
      totalCharacters: this.chars.size,
    }
  }
}

function isQuotaError(s: string): boolean {
  return /402|额度不足|余额不足|insufficient_quota|isQuotaExhausted/i.test(String(s || ''))
}
