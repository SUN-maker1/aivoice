import { reactive, watch } from 'vue'

import { shell, closeRemotePage } from './shell'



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

  prompt: number

  completion: number

  /** 缓存命中的输入 tokens */

  cached?: number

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

  /** 本轮回答里 AI 读/写过的工作区文件（点开进代码阅读器） */

  wsFiles?: { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffTruncated?: boolean }[]

  /** 本条消息引用过的技能名（对话记录里展示用了哪个技能） */
  skill?: string

  /** 思考模型的推理过程（可折叠展示） */

  reasoning?: string

  /** 思考耗时（秒，首个 reasoning 事件到正文开始） */

  reasoningDur?: number

  /** AI 干活时维护的任务清单（todo_write 工具同步） */

  todo?: { text: string; done: boolean }[]

  /** 工具活动历史（聚合摘要用） */

  activity?: { kind: string; label: string; ok: boolean; ts?: number; secs?: number; cmd?: string; out?: string; exit?: number; added?: number; removed?: number; tl?: number }[]

  /** 思考分段（两次工具调用之间的思考各一段） */

  thinkSegs?: { sec: number; at: number; text?: string; tl?: number }[]

  usage?: Usage

  /** 本轮回答总耗时（毫秒，前端从发送计到落库） */

  elapsed?: number

  /** 首字延迟（毫秒，发送到第一个 token 到达） */

  ttft?: number

  /** 输出速度（tokens/s，按 completion tokens / 生成时长） */

  tps?: number

  /** 可视化卡片（show_widget 生成的 SVG/HTML 片段） */

  widgets?: { title: string; code: string; loading?: string[] }[]

}



/** 工具活动的分类（聚合摘要「查阅 N 项 · 修改 N 文件 · 工具 N 次」用） */

export type ActivityKind = '查阅' | '修改' | '执行' | '搜索'



export interface Conv {

  id: string

  title: string

  messages: Msg[]

  ts: number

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

  /** 批量替换卡（ws_replace_in_files）：preview 是逐文件命中清单 */

  batch?: boolean

  /** 落盘前改动预览（服务端算好的行级 diff，批准前就能看到改了哪几行） */

  diff?: { added: number; removed: number; lines: { t: string; s: string; a?: number; b?: number }[]; truncated?: boolean }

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

  /** 上下文窗口（token） */

  ctx: number

  /** 思考强度：auto / off / low / medium / high */

  thinking: string

  custom?: boolean

}



export interface Provider {

  id: string

  name?: string

  base_url?: string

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



export const theme = reactive({ mode: (localStorage.getItem(LS_THEME) || 'light') as ThemeMode })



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

  /** 正在生成回答的对话 id 列表（并行生成：多个对话可同时工作；侧边栏转圈看它） */

  streamingConvIds: [] as string[],

  speakOn: true,

  // 回答完成的提示音效（气泡音），设置里可关（默认开）

  soundOn: localStorage.getItem('aivoice.sound') !== '0',
  // 吉祥物浮球：默认打开，设置里可关
  mascotOn: localStorage.getItem('aivoice.mascot') !== '0',

  handsFree: false,

  searchMode: (localStorage.getItem('aivoice.search') || 'auto') as 'auto' | 'on' | 'off',

  pendingImages: [] as string[],

  // 插件中心「引用到对话」：下一条消息显式携带的技能（输入框出现引用标识，发送后清空）

  /** 当前会话的自主目标（ws_goal） */
  goal: null as null | { id: string; goal: string; criteria: string; state: string; rounds: number; max: number },

  /** 执行计划（ws_plan）：approved=true 时就地转为可勾选执行清单 */
  plan: null as null | { conv_id: string; goal: string; steps: string[]; risk: string; approved?: boolean },
  pendingSkill: null as null | { name: string; desc?: string; kind?: 'skill' | 'plugin'; icon?: string },

  // 插件中心 MCP 卡「问一问」：预填输入框文本（seq 变化触发 Composer 追加）

  prefill: null as null | { text: string; seq: number },

  providers: [] as Provider[],

  openGroups: new Set<string>(),

  editingProvider: null as string | null,

  resumeTask: null as null | { convId: string; taskId: string },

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

  pendingFiles: [] as { name: string; chars: number; truncated?: boolean; text: string }[],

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

    { text: string; images: string[]; files?: { name: string; chars: number; truncated?: boolean; text: string }[] }

  >,

  // 电脑上登记的工作区列表（打开工作区面板时从服务端拉）

  workspaces: [] as Workspace[],

  // AI 写文件确认卡（流式回答中途弹出，批准后对话继续）

  pendingConfirm: null as ConfirmCard | null,

  // AI 的方案选择题（多方案取舍 / 问答式选择），输入窗上方弹卡

  pendingChoice: null as ChoiceCardData | null,

  // 最近结束的任务（完成 / 失败 / 手动停止）：侧栏「进行中」下方保留，不会一结束就消失

  recentJobs: [] as JobRecord[],
  /** 技能自动沉淀：服务端检测到的重复工作流建议（用户可在插件中心采纳） */
  skillSuggests: [] as { name: string; desc: string; content: string; pattern: string[]; count: number }[],

})


/** 一条已结束的任务记录（侧栏任务面板的历史区） */
export interface JobRecord {
  convId: string
  title: string
  status: 'done' | 'error' | 'stopped'
  ts: number
  secs: number
  todoDone: number
  todoAll: number
  files: number
  note?: string
}


/** 记一条已结束的任务；同对话只留最近一条，全局最多 30 条 */
export function recordJob(r: JobRecord) {
  const i = state.recentJobs.findIndex((j) => j.convId === r.convId)
  if (i >= 0) state.recentJobs.splice(i, 1)
  state.recentJobs.unshift(r)
  if (state.recentJobs.length > 30) state.recentJobs.length = 30
  try {
    localStorage.setItem('aivoice.jobs', JSON.stringify(state.recentJobs.slice(0, 30)))
  } catch { /* 存不下就算了，不影响主流程 */ }
}


export function clearJobs() {
  state.recentJobs = []
  try { localStorage.removeItem('aivoice.jobs') } catch { /* ignore */ }
}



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

  // 洞察中心：成本仪表盘 / 任务中心（中视图，as-page）

  insight: false,

  /** 洞察中心打开时落在哪个页签 */
  insightTab: 'cost' as 'cost' | 'jobs',

  // 打开设置页时指定的初始页签（如 'mcp'），用一次就清

  settingsTab: '' as string,

  // Ctrl+F 对话内搜索条

  findOpen: false,

})



/** 界面互斥中枢：把所有「顶层界面」收进一个观察点——弹层 + 编辑弹层 + 中视图（插件中心 / 远程页）。

 * 谁打开，其余一律自动关闭；scrim（遮罩）也由这里统一结算，不再靠每个 open/close 手工维护清单。

 * 配合 CSS 把侧栏/顶栏提到 scrim 之上：任何界面下点其他入口都能直接切过去，而不是被遮罩吞掉只关不切。

 * 注意：skills（插件中心）与远程页都是中视图（as-page），不压全窗 scrim。 */

export const SHEET_KEYS = ['drawer', 'settings', 'modelSheet', 'toolSheet', 'kbSheet', 'fsSheet', 'wsSheet', 'pair', 'modelPick', 'skills', 'insight'] as const

let _viewMutex = false

watch(

  () => [...SHEET_KEYS.map((k) => ui[k]), ui.editIndex >= 0, shell.page === 'remote'],

  (now, prev) => {

    if (!prev || _viewMutex) return

    const opened = now.findIndex((v, i) => v && !prev[i])

    if (opened >= 0) {

      _viewMutex = true

      if (opened === SHEET_KEYS.length + 1) {

        // 打开远程页整页：收掉所有弹层与编辑弹层

        SHEET_KEYS.forEach((k) => (ui[k] = false))

        ui.editIndex = -1

      } else {

        // 打开任意弹层/编辑：其余弹层全收，并退回对话页（避免远程页与弹层叠在一起）

        SHEET_KEYS.forEach((k, i) => {

          if (i !== opened && ui[k]) ui[k] = false

        })

        if (opened !== SHEET_KEYS.length && ui.editIndex >= 0) ui.editIndex = -1

        if (shell.page !== 'chat') closeRemotePage()

      }

      _viewMutex = false

      now = [...SHEET_KEYS.map((k) => ui[k]), ui.editIndex >= 0, shell.page === 'remote']

    }

    ui.scrim = SHEET_KEYS.filter((k) => k !== 'skills' && k !== 'insight').some((k) => ui[k]) || ui.editIndex >= 0

  },

)



/** 单个对话的流式状态（正在生成的那条回答，还没落库）。每个对话一份，多对话可并行生成。 */

export interface LiveState {

  active: boolean

  text: string

  reasoning: string

  sources: Source[] | null

  error: string

  note: string

  thinking: boolean

  streaming: boolean

  usage: Usage | null

  /** 流式进行中的秒数（每秒跳动，回答结束后归零） */

  elapsedSec: number

  /** 首字延迟（毫秒）：第一个 token（思考或正文）到达时定格；null = 还没出字 */

  ttftMs: number | null

  /** 输出速度估算（tokens/s，流式中每秒刷新） */

  tps: number

  /** 思考开始的时间戳（首个 reasoning 事件）；null = 还没开始思考 */

  reasoningStart: number | null

  /** 思考耗时秒数（正文开始时定格） */

  reasoningDur: number | null

  /** 流式中思考的实时秒数（每秒跳动） */

  reasoningSec: number

  /** AI 干活时维护的任务清单 */

  todo: { text: string; done: boolean }[] | null

  /** 工具活动历史（不覆盖，逐条追加；ts=发生时间，secs=真实执行耗时，命令类带 cmd/out/exit 供时间线展开） */

  activity: { kind: string; label: string; ok: boolean; ts?: number; secs?: number; cmd?: string; out?: string; exit?: number; added?: number; removed?: number; tl?: number }[]

  /** 思考分段：两次工具调用之间的思考各算一段（时间线里的「思考过程 · Ns」行） */

  thinkSegs: { sec: number; at: number; text?: string; tl?: number }[]

  /** 本轮已读/写的工作区文件（含 diff 行级数据，时间线里的修改行靠它下拉展开） */

  wsFiles: { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffTruncated?: boolean }[] | null

  /** 有 bash 命令正在执行（后台 Bash 芯片的「运行中」态） */

  bashRunning: boolean

  /** 有文件正在被 AI 编辑（消息区「编辑中…」行 + 蓝点） */

  editRunning: boolean

  /** 正在执行中的工具（时间线末尾的「蓝点慢闪」运行行）；at = 开始时间（tool_prep 刷新 label 时保持不动） */

  runningTool: { kind: string; label: string; at?: number } | null

  /** 长文件写入的实时预览：模型正在生成 content 参数，边生成边显示（path/lines/chars/tail/cps） */

  prep: { kind?: string; path: string; lines: number; chars: number; tail: string; cps: number; at: number } | null

  /** 本轮产生的可视化卡片 */

  widgets: { title: string; code: string; loading?: string[] }[] | null

}



function makeLive(): LiveState {

  return {

    active: false,

    text: '',

    reasoning: '',

    sources: null,

    error: '',

    note: '',

    thinking: false,

    streaming: false,

    usage: null,

    elapsedSec: 0,

    ttftMs: null,

    tps: 0,

    reasoningStart: null,

    reasoningDur: null,

    reasoningSec: 0,

    todo: null,

    activity: [],

    thinkSegs: [],

    wsFiles: null,

    bashRunning: false,

    editRunning: false,

    runningTool: null,

    prep: null,

    widgets: null,

  }

}



/** 每个对话各自的流式状态（并行生成的关键：A 对话在输出，B 对话可以同时发消息） */

export const lives = reactive<Record<string, LiveState>>({})

const EMPTY_LIVE: LiveState = makeLive()



export function liveFor(convId: string): LiveState {

  if (!convId) return EMPTY_LIVE

  let lv = lives[convId]

  if (!lv) {

    lv = reactive(makeLive()) as LiveState

    lives[convId] = lv

  }

  return lv

}



/** 每个对话各自的停止控制器（state.abort 始终指向「当前对话」的那个，供停止按钮用） */

export const aborts: Record<string, AbortController> = {}



/** 把 state.streaming / state.abort 同步成「当前对话」的流式状态：

 *  UI 语义 = 当前对话在不在生成；别的对话在后台生成不影响这里。 */

export function refreshStreamFlags() {

  const id = state.activeId

  state.streaming = !!(id && lives[id] && lives[id].streaming)

  state.abort = (id && aborts[id]) || null

}

watch(

  () => state.activeId,

  () => refreshStreamFlags(),

)



/** 流式中的排队消息：答完当前回答后自动逐条发出（ZCode 式插队队列）；convId 归属对话，并行生成时各排各的 */

export const sendQueue = reactive<

  { text: string; images?: string[]; files?: { name: string; chars: number; truncated?: boolean; text: string }[]; convId?: string }[]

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

    state.convs = JSON.parse(localStorage.getItem(LS_CONV) || '[]')

  } catch {

    state.convs = []

  }

  if (!Array.isArray(state.convs)) state.convs = []

  try {

    state.deletedIds = JSON.parse(localStorage.getItem('aivoice.deleted') || '[]')

  } catch {

    state.deletedIds = []

  }

  if (!Array.isArray(state.deletedIds)) state.deletedIds = []

  try {

    state.recentJobs = JSON.parse(localStorage.getItem('aivoice.jobs') || '[]')

  } catch {

    state.recentJobs = []

  }

  if (!Array.isArray(state.recentJobs)) state.recentJobs = []

  state.activeId = localStorage.getItem(LS_ACTIVE) || ''

  if (!state.convs.some((c) => c.id === state.activeId)) state.activeId = state.convs[0]?.id || ''

}



let saveTimer: ReturnType<typeof setTimeout> | undefined



export function saveStore(immediate = false) {

  const write = () => {

    saveTimer = undefined

    localStorage.setItem(LS_CONV, JSON.stringify(state.convs.slice(0, 80)))

    if (state.activeId) localStorage.setItem(LS_ACTIVE, state.activeId)

    else localStorage.removeItem(LS_ACTIVE)

    localStorage.setItem('aivoice.deleted', JSON.stringify(state.deletedIds.slice(-100)))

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

      }),

    })

    const j = await res.json()

    if (!j?.ok || !Array.isArray(j.convs)) return

    // 其它设备的删除：本地同步移除

    const gone: string[] = j.deleted_ids || []

    if (gone.length) {

      const set = new Set(gone)

      state.convs = state.convs.filter((c) => !set.has(c.id))

    }

    // 按更新时间合并：服务端版本只有比本地新（或本地没有）才采纳。

    // 否则"发送后 3s 的旧快照"的慢响应会在回答刚生成完时把它冲掉。

    // 任何一个对话在生成中都不合并（并行生成时防止旧快照冲掉正在写的对话）

    if (!state.streamingConvIds.length) {

      const local = new Map(state.convs.map((c) => [c.id, c]))

      for (const sc of j.convs) {

        const lc = local.get(sc.id)

        if (!lc || (sc.ts || 0) >= (lc.ts || 0)) local.set(sc.id, sc)

      }

      state.convs = [...local.values()].sort((a, b) => (b.ts || 0) - (a.ts || 0))

      if (state.activeId && !state.convs.some((c) => c.id === state.activeId)) {

        state.activeId = state.convs[0]?.id || ''

      }

    }

    localStorage.setItem('aivoice.sync.ts', String(j.now || Date.now()))

    localStorage.setItem(LS_CONV, JSON.stringify(state.convs.slice(0, 80)))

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


/** 新建对话统一入口：先退回对话页（关插件中心 / 远程页），再建空对话。
 *  侧栏、标题栏菜单、对话头、快捷键都走这里，避免新对话被中视图盖住。 */
export function startNewChat(folder?: string) {

  ui.skills = false

  ui.insight = false

  closeRemotePage()

  newConv(folder && folder !== '__ungrouped__' ? folder : undefined)

}



/** 当前会话绑定的工作区（没有绑定返回 null） */

export function activeWorkspace(): Workspace | null {

  const conv = activeConv()

  if (!conv?.ws) return null

  return state.workspaces.find((w) => w.id === conv.ws) || null

}

