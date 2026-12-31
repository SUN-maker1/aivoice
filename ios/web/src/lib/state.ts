import { reactive, watch } from 'vue'
import type { ToolDetail } from './toolDetail'

export interface Source {
  index: number
  title: string
  url: string
  site?: string
  date?: string
}

/** 一次回答的 token 用量与估算费用（服务端在回答结束时下发，挂在回答下方） */
export interface Usage {
  model: string
  /** 实际模型的运营商名（降级后是备用那家） */
  provider?: string
  /** 路由原因：selected/default/coding/vision/failover */
  reason?: string
  /** 用户原本选的模型；与实际不同时可提示「已路由/降级」 */
  requested?: string
  prompt: number
  completion: number
  /** 缓存命中的输入 tokens */
  cached?: number
  /** 末次请求的 prompt / 缓存 tokens（上下文窗口占用口径，非多轮累计） */
  last_prompt?: number
  last_cached?: number
  verify?: 'passed' | 'failed' | 'unverified' | 'none'
  /** 估算费用（人民币元）；null = 单价表没收录，算不出 */
  cost: number | null
  price_source?: string
}

export interface Msg {
  role: 'user' | 'assistant'
  content: string
  ts: number
  images?: string[]
  /** 附件文件（已解析为文本，随消息进入上下文） */
  files?: { name: string; chars: number; truncated?: boolean; text: string }[]
  /** 用户消息：重新生成/编辑产生的多个回答分支（activeBranch 指向当前显示的） */
  branches?: Msg[]
  activeBranch?: number
  sources?: Source[]
  error?: string
  /** 本轮非正常结束：用户手动停止 / 出错中断（下一轮发「1/继续」时注入断点上下文） */
  interrupted?: 'stopped' | 'error'
  /** 本轮回答里 AI 读/写过的工作区文件（点开进代码阅读器） */
  wsFiles?: { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffFull?: { t: string; s: string }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[]
  /** 本条消息引用过的技能名（插件中心引用后随消息落库，用于对话记录里展示） */
  skill?: string
  /** 思考模型的推理过程（可折叠展示） */
  reasoning?: string
  /** 思考耗时（秒，首个 reasoning 事件到正文开始） */
  reasoningDur?: number
  /** AI 干活时维护的任务清单（todo_write 工具同步） */
  todo?: { text: string; done: boolean }[]
  /** 工具活动历史（聚合摘要用） */
  activity?: { kind: string; label: string; ok: boolean; ts?: number; cmd?: string; out?: string; exit?: number; added?: number; removed?: number; tl?: number; images?: string[]; detail?: ToolDetail | null; diff?: { t: string; s: string; a?: number; b?: number }[]; diffFull?: { t: string; s: string; a?: number; b?: number }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[]
  /** 思考分段（两次工具调用之间的思考各一段） */
  thinkSegs?: { sec: number; at: number; text?: string; tl?: number; commentary?: boolean }[]
  usage?: Usage
  /** 本轮回答总耗时（毫秒，前端从发送计到落库） */
  elapsed?: number
  /** 可视化卡片（show_widget 生成的 SVG/HTML 片段） */
  widgets?: { title: string; code: string; loading?: string[]; at?: number; tl?: number }[]
}

/** 工具活动的分类（聚合摘要「查阅 N 项 · 修改 N 文件 · 工具 N 次」用） */
export type ActivityKind = '查阅' | '修改' | '执行' | '搜索'

export interface ResumeTask {
  taskId: string
  cursor: number
  startedAt: number
  status: 'pending' | 'expired'
}

export interface Conv {
  id: string
  title: string
  messages: Msg[]
  ts: number
  resumeTasks?: ResumeTask[]
  starred?: boolean
  /** 会话所属文件夹（自由命名标签，空 = 未分组） */
  folder?: string
  /** 会话绑定的工作区 id（空 = 普通对话，AI 不能碰电脑文件） */
  ws?: string
  /** 工作区显示名（冗余存一份，工作区列表没加载时输入栏也能显示） */
  wsName?: string
  /** 分叉来源会话 id（分支树可视化：谁分叉出了这条会话） */
  parentId?: string
}

/** 电脑上登记的工作区（AI 可读写的文件夹边界） */
export interface Workspace {
  id: string
  name: string
  path: string
  ts: number
  /** 该工作区下的会话数（服务端统计） */
  n: number
  /** 文件夹在磁盘上是否还存在 */
  exists?: boolean
  /** 写入权限档位（服务端持久化，跟随工作区对所有对话生效） */
  perm?: WsPerm
  /** 分组名（空 = 未分组） */
  grp?: string
  /** 权限规则（allow/ask/deny，按工具+路径/命令通配，首条命中生效） */
  rules?: { tool: string; pattern: string; action: 'allow' | 'ask' | 'deny' }[]
}

/** 工作区写入权限：ask=默认（每次弹卡确认）/ auto=自动审核（新建直写、覆盖仍确认）/ full=完全访问（不再弹卡） */
export type WsPerm = 'ask' | 'auto' | 'full'

export const WS_PERM_OPTS: { v: WsPerm; n: string; s: string; d: string }[] = [
  { v: 'ask', n: '默认权限', s: '默认', d: '每次写入都弹确认卡，你批准了才落盘' },
  { v: 'auto', n: '自动审核', s: '自动', d: '新建文件直接写入；覆盖已有文件前仍会问你' },
  { v: 'full', n: '完全访问', s: '完全', d: '全部直接写入，不再弹卡（仍限工作区范围内）' },
]

export function wsPermLabel(p?: WsPerm): string {
  return (WS_PERM_OPTS.find((o) => o.v === (p || 'ask')) || WS_PERM_OPTS[0]).s
}

/** AI 请求写文件时弹的确认卡（人在环：批准了才真正落盘） */
export interface ConfirmCard {
  id: string
  /** 发起这个确认卡的对话 id：切到别的对话时不能显示这张卡 */
  convId?: string
  ws: string
  /** 命令确认卡（ws_run_command）：cmd 非空 = 执行命令而非写文件 */
  cmd?: string
  path?: string
  exists?: boolean
  old_size?: number
  chars?: number
  preview: string
}

/** 方案选择卡里的一个候选方案 */
export interface ChoiceOption {
  id: string
  title: string
  detail?: string
  recommended?: boolean
}

/** 服务端下发、等用户拍板的选择题（输入窗上方弹卡，选完继续跑） */
export interface ChoiceCardData {
  id: string
  /** 发起这个选择卡的对话 id：切到别的对话时不能显示这张卡 */
  convId?: string
  question: string
  options: ChoiceOption[]
  context?: string
  allow_custom?: boolean
  ws?: string
}

export interface ModelMeta {
  /** vision 看图 · image 生图 · audio 语音 · video 视频 · reasoning 推理 · realtime 实时 */
  caps: string[]
  /** 上下文窗口（token）；0 = 未知，不要冒充 128k */
  ctx: number
  /** 上限来源：upstream / manual / inferred / unknown */
  ctx_source?: 'upstream' | 'manual' | 'inferred' | 'unknown'
  /** 思考强度：auto / off / low / medium / high */
  thinking: string
  custom?: boolean
}

export interface Provider {
  id: string
  name?: string
  base_url?: string
  protocol?: 'openai' | 'anthropic'
  has_key?: boolean
  models?: string[]
  model_meta?: Record<string, ModelMeta>
}

const LS_CONV = 'aivoice.convs.v1'
const LS_ACTIVE = 'aivoice.active.v1'

/* ---------------- 主题：跟随系统 / 浅色 / 深色 ---------------- */
export type ThemeMode = 'system' | 'light' | 'dark'
const LS_THEME = 'aivoice.theme'
const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: light)') : null

export const theme = reactive({ mode: (localStorage.getItem(LS_THEME) || 'system') as ThemeMode })

export function applyTheme() {
  const light =
    theme.mode === 'light' || (theme.mode === 'system' && !!media && media.matches)
  document.documentElement.dataset.theme = light ? 'light' : 'dark'
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', light ? '#ffffff' : '#212121')
  syncNativeTheme(light)
}

/** 原生壳标题栏跟随主题：pywebview 走 DWM（desktop.py 的 js_api），Electron 走 nativeTheme */
function syncNativeTheme(light: boolean) {
  try {
    const shell = window as any
    shell.pywebview?.api?.set_titlebar?.(!light)
    shell.aivoiceShell?.setTheme?.(light ? 'light' : 'dark')
  } catch {
    /* 普通浏览器无壳能力 */
  }
}

export function setTheme(mode: ThemeMode) {
  theme.mode = mode
  localStorage.setItem(LS_THEME, mode)
  applyTheme()
}

applyTheme()
// pywebview 的 js_api 就绪晚于首次 applyTheme，补发一次当前主题（Electron 无此事件，preload 直发）
window.addEventListener('pywebviewready', () => {
  syncNativeTheme(document.documentElement.dataset.theme === 'light')
})
media?.addEventListener?.('change', () => {
  if (theme.mode === 'system') applyTheme()
})

export const isTouch = typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches
export const reduceMotion =
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/** 全局业务状态，对应原版 static/index.html 里的 state */
export const state = reactive({
  cfg: {} as Record<string, any>,
  convs: [] as Conv[],
  activeId: '' as string,
  streaming: false,
  /** 正在生成回答的对话 id（侧边栏对该对话显示「工作中」转圈；切走对话也不丢） */
  streamingConvId: '' as string,
  speakOn: true,
  // 回答完成的提示音效（气泡音），设置里可关（默认开）
  soundOn: localStorage.getItem('aivoice.sound') !== '0',
  /** 多 agent 槽位模型（1~6 → 模型 ID），随请求体 agent_models 发给后端 */
  agentModels: JSON.parse(localStorage.getItem('aivoice.agentModels') || '{}') as Record<string, string>,
  handsFree: false,

  pendingImages: [] as string[],
  // 插件中心「引用到对话」：下一条消息显式携带的技能（输入框出现引用标识，发送后清空）
  goal: null as null | { id: string; goal: string; criteria: string; state: string; rounds: number; max: number },
  /** 待批准的执行计划（ws_plan） */
  plan: null as null | { conv_id: string; goal: string; steps: string[]; risk: string },
  pendingSkill: null as null | { name: string; desc?: string; kind?: 'skill' | 'plugin'; icon?: string },
  // 插件中心 MCP 卡「问一问」：预填输入框文本（seq 变化触发 Composer 追加）
  prefill: null as null | { text: string; seq: number },
  providers: [] as Provider[],
  openGroups: new Set<string>(),
  editingProvider: null as string | null,
  activeTask: null as string | null,
  abort: null as AbortController | null,
  models: [] as string[],
  // 下一条消息临时使用的模型（长按发送/模型 chip 选择），不改动默认模型
  nextModel: null as null | { provider: string; model: string },
  // 访问口令：所有 /api 请求都要带（服务端鉴权，防公网白嫖）
  accessToken: localStorage.getItem('aivoice.token') || '',
  // 下一条消息直接生图（工具面板开关）
  imageGen: false,
  // 工具调用模式：模型自动决定联网搜索 / 生图（默认开：开了才是 agent，关掉就退化成聊天）
  toolsMode: localStorage.getItem('aivoice.tools') !== '0',
  // 实时语音（全双工、服务端 VAD、可打断）
  realtimeMode: localStorage.getItem('aivoice.rt') === '1',
  // 待发送的文件附件（解析后的文本）
  pendingFiles: [] as { name: string; chars: number; truncated?: boolean; text: string; file_id?: string; kb_id?: number }[],
  // 流式识别：按住说话边说边出字（用上游 step-asr-*-stream）
  streamAsr: localStorage.getItem('aivoice.sasr') === '1',
  // 语音回答长度档位：short=简短（≤120字），detail=详细（≤400字）
  voiceLen: (localStorage.getItem('aivoice.voicelen') || 'short') as 'short' | 'detail',
  // 本设备删除的会话 id（同步到服务端作墓碑，防止其它设备复活）
  deletedIds: JSON.parse(localStorage.getItem('aivoice.deleted') || '[]') as string[],
  // 侧栏当前选中的文件夹（'' = 全部，'__ungrouped__' = 未分组）
  folderFilter: '' as string,
  // 每个会话各自的草稿，切走再回来不丢
  drafts: {} as Record<
    string,
    { text: string; images: string[]; files?: { name: string; chars: number; truncated?: boolean; text: string; file_id?: string; kb_id?: number }[] }
  >,
  // 电脑上登记的工作区列表（打开工作区面板时从服务端拉）
  workspaces: [] as Workspace[],
  // AI 写文件确认卡（流式回答中途弹出，批准后对话继续）
  pendingConfirm: null as ConfirmCard | null,
  // AI 的方案选择题（多方案取舍 / 问答式选择），输入窗上方弹卡
  pendingChoice: null as ChoiceCardData | null,
})

/** 界面状态：抽屉/弹层/语音层/提示，对应原版直接改 DOM class 的那些地方 */
export const ui = reactive({
  drawer: false,
  settings: false,
  modelSheet: false,
  toolSheet: false,
  kbSheet: false,
  fsSheet: false,
  wsSheet: false,
  // 手机连接（配对二维码 + 在线设备）
  pair: false,
  scrim: false,
  voiceOpen: false,
  // 服务端开启访问口令后，首次进入要填一次
  tokenPrompt: false,
  phase: 'idle' as 'idle' | 'listening' | 'thinking' | 'speaking',
  voiceText: '',
  voiceDraft: '',
  voiceConvId: null as string | null,
  voiceMuted: false,
  voiceDim: true,
  level: 0,
  holding: false,
  recording: false,
  topbarScrolled: false,
  stick: true,
  /** 最近一次「用户主动往上滚」的时间戳：贴底跟随的暂停依据（程序滚动不更新） */
  lastUserScrollAt: 0,
  /** 侧栏「＋」入口：打开工作区面板时直接进新建表单 */
  wsQuickAdd: false,
  /** 右面板「本轮改动」查看器：点文件卡行后展示对应 diff */
  changeView: null as null | { wsId: string; path: string; diff: { t: string; s: string }[]; added?: number; removed?: number; truncated?: boolean },
  /** 右视图「终端」：本轮执行过的命令及输出（后台 Bash 芯片点击可查看） */
  bashLogs: [] as { label: string; cmd?: string; out?: string; exit?: number; ts: number }[],
  jumpLatest: false,
  toastMsg: '',
  toastShow: false,
  toastTop: false,
  // 编辑消息弹层
  editIndex: -1,
  editText: '',
  editImages: [] as string[],
  // 模型快切弹层
  modelPick: false,
  // 插件 & Skill 中心
  skills: false,
  // 打开设置页时指定的初始页签（如 'mcp'），用一次就清
  settingsTab: '' as string,
})

/** 界面互斥中枢：任何弹层打开，其余弹层一律自动关闭；scrim（遮罩）由这里统一结算。
 * 以前每个 open/close 函数各自手工维护「还有谁开着」清单，互相漏补——表现为「A 开着又叠上 B」
 * 「关掉 A 后遮罩没了、B 还挂着」。现在互斥与遮罩收敛到这一个观察点，谁打开、谁关闭都生效。
 * 配合 CSS 把顶栏提到 scrim 之上：任何界面下点其他入口都能直接切过去，而不是被遮罩吞掉只关不切。 */
export const SHEET_KEYS = ['drawer', 'settings', 'modelSheet', 'toolSheet', 'kbSheet', 'fsSheet', 'wsSheet', 'pair', 'modelPick', 'skills'] as const
let _viewMutex = false
watch(
  () => [...SHEET_KEYS.map((k) => ui[k]), ui.editIndex >= 0],
  (now, prev) => {
    if (!prev || _viewMutex) return
    const opened = now.findIndex((v, i) => v && !prev[i])
    if (opened >= 0) {
      _viewMutex = true
      SHEET_KEYS.forEach((k, i) => {
        if (i !== opened && ui[k]) ui[k] = false
      })
      if (opened < SHEET_KEYS.length && ui.editIndex >= 0) ui.editIndex = -1
      _viewMutex = false
      now = [...SHEET_KEYS.map((k) => ui[k]), ui.editIndex >= 0]
    }
    ui.scrim = now.some(Boolean)
  },
)

/** 正在流式输出的那条回答（还没落库） */
export const live = reactive({
  active: false,
  text: '',
  reasoning: '',
  sources: null as Source[] | null,
  error: '',
  note: '',
  thinking: false,
  streaming: false,
  usage: null as Usage | null,
  /** 用户所选 / 本轮实际调用的模型（服务端首帧与 failover 时下发） */
  requestedModel: '',
  runtimeModel: null as null | {
    model: string
    provider: string
    reason: string
    requested?: string
    detail?: string
    thinking?: string
  },
  /** 流式进行中的秒数（每秒跳动，回答结束后归零） */
  elapsedSec: 0,
  /** 思考开始的时间戳（首个 reasoning 事件）；null = 还没开始思考 */
  reasoningStart: null as number | null,
  /** 思考耗时秒数（正文开始时定格） */
  reasoningDur: null as number | null,
  /** 流式中思考的实时秒数（每秒跳动） */
  reasoningSec: 0,
  /** AI 干活时维护的任务清单 */
  todo: null as { text: string; done: boolean }[] | null,
  /** 工具活动历史（不覆盖，逐条追加；ts=发生时间，命令类带 cmd/out/exit 供时间线展开） */
  activity: [] as { kind: string; label: string; ok: boolean; ts?: number; cmd?: string; out?: string; exit?: number; added?: number; removed?: number; tl?: number; images?: string[]; detail?: ToolDetail | null; diff?: { t: string; s: string; a?: number; b?: number }[]; diffFull?: { t: string; s: string; a?: number; b?: number }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[],
  /** 思考分段：两次工具调用之间的思考各算一段（时间线里的「思考过程 · Ns」行） */
  thinkSegs: [] as { sec: number; at: number; text?: string; tl?: number; commentary?: boolean }[],
  /** 当前请求的完整上下文输入 tokens（服务端 context_usage / round_usage 下发） */
  ctxPrompt: 0,
  ctxBreakdown: null as { system?: number; history?: number; tools?: number; cached?: number; other?: number } | null,
  /** 本轮已读/写的工作区文件（含 diff 行级数据，时间线里的修改行靠它下拉展开） */
  wsFiles: null as { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffFull?: { t: string; s: string }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[] | null,
  /** 有 bash 命令正在执行（后台 Bash 芯片的「运行中」态） */
  bashRunning: false,
  /** 有文件正在被 AI 编辑（消息区「编辑中…」行 + 蓝点） */
  editRunning: false,
  /** 正在执行中的工具（时间线末尾的「蓝点慢闪」运行行） */
  runningTool: null as { kind: string; label: string; at?: number } | null,
  /** 长文件写入的实时预览：模型正在生成 content 参数，边生成边显示（path/lines/chars/tail/cps） */
  prep: null as { kind?: string; path: string; lines: number; chars: number; tail: string; cps: number; at: number; field?: string; editIndex?: number } | null,
  widgets: null as { title: string; code: string; loading?: string[]; at?: number; tl?: number }[] | null,
})

/** 流式中的排队消息：答完当前回答后自动逐条发出（ZCode 式插队队列） */
export const sendQueue = reactive<
  { text: string; images?: string[]; files?: { name: string; chars: number; truncated?: boolean; text: string }[] }[]
>([])

/** 跨模块回调，避免循环依赖 */
export const hooks = {
  startVoiceTurn: () => {},
}

/** 代码阅读器（IDE 风格只读查看工作区文件） */
export const codeView = reactive({
  open: false,
  wsId: '',
  /** 文件树侧栏是否展开 */
  tree: false,
  path: '',
  name: '',
  text: '',
  loading: false,
  error: '',
  truncated: false,
})

let toastTimer: ReturnType<typeof setTimeout> | undefined
export function toast(msg: string, ms = 2200) {
  ui.toastMsg = msg
  ui.toastShow = true
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (ui.toastShow = false), ms)
}

export function activeConv(): Conv | null {
  return state.convs.find((c) => c.id === state.activeId) || null
}

export function loadStore() {
  try {
    const convs = JSON.parse(localStorage.getItem(LS_CONV) || '[]')
    state.convs = Array.isArray(convs)
      ? convs.map((c) => ({
          ...c,
          resumeTasks: Array.isArray(c.resumeTasks)
            ? c.resumeTasks.filter((t: Partial<ResumeTask> | null) => t && typeof t.taskId === 'string' && t.taskId)
            : [],
        }))
      : []
  } catch {
    state.convs = []
  }
  try {
    state.deletedIds = JSON.parse(localStorage.getItem('aivoice.deleted') || '[]')
  } catch {
    state.deletedIds = []
  }
  if (!Array.isArray(state.deletedIds)) state.deletedIds = []
  state.activeId = localStorage.getItem(LS_ACTIVE) || ''
  if (!state.convs.some((c) => c.id === state.activeId)) state.activeId = state.convs[0]?.id || ''
}

/* 会话级 undo：发送前压快照，/undo 恢复上一份（不回滚代码） */
interface UndoSnap { messages: Msg[]; ts: number }
const UNDO_STACK = new Map<string, UndoSnap[]>()
export function pushUndoSnapshot(convId: string): void {
  if (!convId) return
  const conv = state.convs.find((c) => c.id === convId)
  if (!conv) return
  const list = UNDO_STACK.get(convId) || []
  list.push({ messages: JSON.parse(JSON.stringify(conv.messages || [])), ts: Date.now() })
  if (list.length > 10) list.shift()
  UNDO_STACK.set(convId, list)
}
export function undoLastPrompt(convId: string): boolean {
  const list = UNDO_STACK.get(convId)
  if (!list || !list.length) return false
  const conv = state.convs.find((c) => c.id === convId)
  if (!conv) return false
  conv.messages = list.pop()!.messages
  conv.ts = Date.now()
  saveStore(true)
  return true
}

let saveTimer: ReturnType<typeof setTimeout> | undefined

function storedConvs(): Conv[] {
  const stored = state.convs.slice(0, 80)
  for (const conv of state.convs.slice(80)) {
    if (conv.resumeTasks?.length) stored.push(conv)
  }
  // 单次编辑 diff 不落 localStorage（重开历史回退到 wsFiles 最新 diff），避免大 diff 撑爆序列化耗时与配额
  return stored.map((c) => ({
    ...c,
    messages: (c.messages || []).map((m) => {
      if (!m.activity?.length) return m
      return {
        ...m,
        activity: m.activity.map((a) => {
          const { diff, diffFull, ...rest } = a
          void diff; void diffFull
          if (Array.isArray(rest.images)) {
            const imgs = rest.images.filter((u) => typeof u === 'string' && u.length <= 4096).slice(0, 4)
            return { ...rest, images: imgs }
          }
          return rest
        }),
      }
    }),
  }))
}

export function saveStore(immediate = false) {
  const write = () => {
    saveTimer = undefined
    localStorage.setItem(LS_CONV, JSON.stringify(storedConvs()))
    if (state.activeId) localStorage.setItem(LS_ACTIVE, state.activeId)
    else localStorage.removeItem(LS_ACTIVE)
    localStorage.setItem('aivoice.deleted', JSON.stringify(state.deletedIds.slice(-100)))
    localStorage.setItem('aivoice.agentModels', JSON.stringify(state.agentModels))
  }
  if (immediate) {
    clearTimeout(saveTimer)
  } else {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => saveStore(true), 250)
    return
  }
  try {
    write()
  } catch {
    // 图片占满存储：只保留最近两条带图消息
    try {
      let kept = 0
      for (const c of state.convs) {
        for (let i = c.messages.length - 1; i >= 0; i--) {
          const m = c.messages[i]
          if (m.images && m.images.length) {
            kept++
            if (kept > 2) m.images = undefined
          }
          // 文件正文太占空间：只留前 2000 字
          if (m.files?.length) {
            m.files = m.files.slice(0, 1).map((f) => ({ ...f, text: (f.text || '').slice(0, 2000) }))
          }
        }
      }
      write()
    } catch {
      /* 仍旧失败就放弃本次保存 */
    }
  }
  // 服务端同步：本地写完排一次（防抖），保证多设备/换机不丢
  if (syncTimer) clearTimeout(syncTimer)
  syncTimer = setTimeout(() => void syncToServer(), immediate ? 800 : 3000)
}

/* ---------------- 服务端会话同步（SQLite） ---------------- */
let syncTimer: ReturnType<typeof setTimeout> | undefined
let syncing = false
let pendingSync = false

export async function syncToServer() {
  if (!state.accessToken || (typeof navigator !== 'undefined' && !navigator.onLine)) return
  if (syncing) {
    pendingSync = true // 当前一轮在跑，跑完自动补一轮，不丢更新
    return
  }
  syncing = true
  try {
    const res = await fetch('/api/sync?token=' + encodeURIComponent(state.accessToken), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Access-Token': state.accessToken },
      body: JSON.stringify({
        convs: state.convs,
        deleted_ids: state.deletedIds,
        since: Number(localStorage.getItem('aivoice.sync.ts') || 0),
        // 增量同步：老客户端不带 rev 时服务端回退全量
        rev: Number(localStorage.getItem('aivoice.sync.rev') || 0),
      }),
    })
    const j = await res.json()
    if (!j?.ok || !Array.isArray(j.convs)) return
    // 其它设备的删除：本地同步移除。
    // 生成中整体延后（游标不推进，删除会随下次同步重发）——否则任务还在跑，
    // 对话框却被同步隔空抹掉，且 activeId 被切走。
    const gone: string[] = j.deleted_ids || []
    if (gone.length && !state.streaming) {
      const set = new Set(gone)
      state.convs = state.convs.filter((c) => !set.has(c.id))
    }
    // 按更新时间合并：服务端版本只有比本地新（或本地没有）才采纳。
    // 否则"发送后 3s 的旧快照"的慢响应会在回答刚生成完时把它冲掉。
    const canMerge = !state.streaming
    if (canMerge) {
      const local = new Map(state.convs.map((c) => [c.id, c]))
      for (const sc of j.convs) {
        const lc = local.get(sc.id)
        if (!lc || (sc.ts || 0) > (lc.ts || 0)) {
          const merged: Conv = { ...sc }
          if (lc?.resumeTasks?.length) merged.resumeTasks = lc.resumeTasks
          local.set(sc.id, merged)
        }
      }
      state.convs = [...local.values()].sort((a, b) => (b.ts || 0) - (a.ts || 0))
      if (state.activeId && !state.convs.some((c) => c.id === state.activeId)) {
        state.activeId = state.convs[0]?.id || ''
      }
    }
    // 生成中跳过合并时不能推进游标，否则其它设备的会话会被永久漏掉
    if (canMerge) {
      localStorage.setItem('aivoice.sync.ts', String(j.now || Date.now()))
      if (Number.isFinite(Number(j.rev))) localStorage.setItem('aivoice.sync.rev', String(j.rev))
    }
    localStorage.setItem(LS_CONV, JSON.stringify(storedConvs()))
    state.deletedIds = []
    localStorage.setItem('aivoice.deleted', '[]')
  } catch {
    /* 静默：下次保存再试 */
  } finally {
    syncing = false
    if (pendingSync) {
      pendingSync = false
      setTimeout(() => void syncToServer(), 300)
    }
  }
}

export function newConv(folder?: string, ws?: Workspace | string): Conv {
  const conv: Conv = { id: 'c' + Date.now().toString(36), title: '新对话', messages: [], ts: Date.now() }
  if (folder && folder !== '__ungrouped__') conv.folder = folder.trim().slice(0, 40)
  // 新对话一律是普通对话；要工作区对话走左视图工作区条目的 ＋（那里显式传 ws）。
  // 之前默认继承「上一次用过的工作区」，普通对话删光后就再也建不出普通对话了。
  if (ws) {
    const w = typeof ws === 'string' ? state.workspaces.find((x) => x.id === ws) : ws
    conv.ws = typeof ws === 'string' ? ws : ws.id
    conv.wsName = w?.name || ''
  }
  state.convs.unshift(conv)
  state.activeId = conv.id
  saveStore()
  // 返回数组里的响应式代理，否则后续 push 消息不会触发渲染
  return state.convs[0]
}

/** 当前会话绑定的工作区（没有绑定返回 null） */
export function activeWorkspace(): Workspace | null {
  const conv = activeConv()
  if (!conv?.ws) return null
  return state.workspaces.find((w) => w.id === conv.ws) || null
}
