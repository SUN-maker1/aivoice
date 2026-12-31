import { reactive, watch } from 'vue'
import { localizeServerMessage } from './serverText'
import { buildSlimConvs } from './sessionSlim'
import { uiSound } from './sound'
import type { ToolDetail } from './toolDetail'

import { shell, palette, closeRemotePage, closePluginsPage } from './shell'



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

  /** 本轮改动后的验证状态：passed / failed / unverified / none */
  verify?: 'passed' | 'failed' | 'unverified' | 'none'

  /** 缓存命中的输入 tokens */

  cached?: number

  /** 末次请求的 prompt / 缓存 tokens（上下文窗口占用口径，非多轮累计） */
  last_prompt?: number
  last_cached?: number
  /** 模型实际生成总耗时（毫秒，剔除工具执行空转） */
  gen_ms?: number

  /** 估算费用（人民币元）；null = 单价表没收录，算不出 */

  cost: number | null

  price_source?: string

  /** 服务端拆分口径：system / history / tools / cached / other（本地估算，prompt 总数以上游为准） */

  breakdown?: { system?: number; history?: number; tools?: number; cached?: number; other?: number }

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

  /** 本条消息引用过的技能名（对话记录里展示用了哪个技能） */
  skill?: string

  /** 思考模型的推理过程（可折叠展示） */

  reasoning?: string

  /** 思考耗时（秒，首个 reasoning 事件到正文开始） */

  reasoningDur?: number

  /** AI 干活时维护的任务清单（todo_write 工具同步） */

  todo?: { text: string; done: boolean }[]

  /** 工具活动历史（聚合摘要用） */

  activity?: { kind: string; label: string; ok: boolean; ts?: number; secs?: number; cmd?: string; out?: string; exit?: number; added?: number; removed?: number; tl?: number; images?: string[]; detail?: ToolDetail | null; diff?: { t: string; s: string; a?: number; b?: number }[]; diffFull?: { t: string; s: string; a?: number; b?: number }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[]

  /** 思考分段（两次工具调用之间的思考各一段） */

  thinkSegs?: { sec: number; at: number; text?: string; tl?: number; commentary?: boolean }[]

  usage?: Usage

  /** 本轮回答总耗时（毫秒，前端从发送计到落库） */

  elapsed?: number

  /** 首字延迟（毫秒，发送到第一个 token 到达） */

  ttft?: number

  /** 输出速度（tokens/s，按 completion tokens / 生成时长） */

  tps?: number

  /** 可视化卡片（show_widget 生成的 SVG/HTML 片段） */

  widgets?: { title: string; code: string; loading?: string[]; at?: number; tl?: number }[]

}



/** 工具活动的分类（聚合摘要「查阅 N 项 · 修改 N 文件 · 工具 N 次」用） */

export type ActivityKind = '查阅' | '修改' | '执行' | '搜索'



export interface ResumeTask {
  taskId: string
  cursor: number
  startedAt: number
  status: 'reconnecting' | 'running' | 'expired' | 'failed'
  error?: string
}

export interface Conv {

  id: string

  title: string

  messages: Msg[]

  ts: number

  /** 服务端仍在运行、但客户端连接中断的任务；按会话持久化，刷新后可继续接回 */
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

  /** 仅允许读取该工作区预览文件的 HMAC 票据（替代把主口令放进预览 URL） */
  preview_ticket?: string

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

  /** 触发确认的工具名，供「本次会话都允许」放行同类操作 */

  tool?: string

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

  /** 上下文窗口（token）；0 = 上游和名称都没给出可信窗口，UI 要显示「未知」 */

  ctx: number

  /** 窗口来源：upstream=/models 返回 · manual=用户手填 · inferred=按名称推断 · unknown=未知
   *  展示上限时必须标出来，不能把推断值伪装成模型真实窗口。 */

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



/* 默认深色：对齐 Kimi Code 的高对比深色风格（用户已存过的偏好照旧尊重） */
export const theme = reactive({ mode: (localStorage.getItem(LS_THEME) || 'dark') as ThemeMode })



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

  /** 多 agent 并行时的模型分配：key 是槽位序号（1~6），value 是模型 ID（空=跟随主模型）。
   *  随请求体 agent_models 发给后端，派子代理时按槽位覆盖，用户配置优先于模型自己填的。 */
  agentModels: JSON.parse(localStorage.getItem('aivoice.agentModels') || '{}') as Record<string, string>,

  handsFree: false,

  // 运行模式胶囊：normal=代码（自主做完，多方案才问）/ plan=规划（先规划→批准→执行→验证）/ fast=极速（少思考、快出结果）
  // 运行模式胶囊已移除：不再让用户手动选代码/规划/极速，固定 normal，
  // 由后端按工程规模与任务复杂度自动选择精简工具链和读取窗口。
  runMode: 'normal' as 'normal' | 'plan' | 'fast',

  pendingImages: [] as string[],

  // 插件中心「引用到对话」：下一条消息显式携带的技能（输入框出现引用标识，发送后清空）

  /** 当前会话的自主目标（ws_goal） */
  goal: null as null | {
    id: string; goal: string; criteria: string; state: string; rounds: number; max: number
    budget_sec?: number; budget_tokens?: number; elapsed_sec?: number; used_tokens?: number
    remain_sec?: number; remain_tokens?: number; block_reason?: string
  },

  /** 执行计划（ws_plan）：approved=true 时就地转为可勾选执行清单 */
  plan: null as null | { conv_id: string; goal: string; steps: string[]; risk: string; approved?: boolean },
  pendingSkill: null as null | { name: string; desc?: string; kind?: 'skill' | 'plugin'; icon?: string },

  // 插件中心 MCP 卡「问一问」：预填输入框文本（seq 变化触发 Composer 追加）

  prefill: null as null | { text: string; seq: number; images?: string[]; files?: { name: string; chars: number; truncated?: boolean; text: string }[] },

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

/** 删除对话时清掉它关联的最近任务（否则对话没了、任务还挂在侧栏，点进去是空的） */
export function removeJobsByConv(convId: string) {
  if (!convId) return
  const before = state.recentJobs.length
  state.recentJobs = state.recentJobs.filter((j) => j.convId !== convId)
  if (state.recentJobs.length === before) return
  try {
    localStorage.setItem('aivoice.jobs', JSON.stringify(state.recentJobs.slice(0, 30)))
  } catch { /* 存不下就算了 */ }
}



/** 界面状态：抽屉/弹层/语音层/提示，对应原版直接改 DOM class 的那些地方 */

export const ui = reactive({
  /** Ctrl+O：展开完整过程记录（工具调用流水按条列出，不折叠） */
  processFull: false,

  drawer: false,

  settings: false,

  modelSheet: false,

  /** 打开模型面板时是否直达「添加运营商」表单（从模型浮层的添加入口进来时置 true） */
  modelSheetAddForm: false,

  toolSheet: false,

  kbSheet: false,

  fsSheet: false,

  wsSheet: false,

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

  /** 右视图「终端」：后台任务列表（服务端推送 + 打开面板时拉取，运行中 2s 轮询） */

  btasks: [] as { id: string; cmd: string; done: boolean; exit: number | null; ts: number; secs: number | null; conv_id: string; out_tail: string }[],

  /** 「当前进度」页：最近一份 todo_write 清单（会话级，跨轮保留直到下一轮更新） */

  todoCur: null as null | { text: string; done: boolean }[],

  jumpLatest: false,

  /** 语音浮层打开时把 toast 挪到顶部 */
  toastTop: false,

  // 编辑消息弹层

  editIndex: -1,

  editText: '',

  editImages: [] as string[],

  // 模型快切弹层

  modelPick: false,

  // 插件 & Skill 中心

  skills: false,

  // 收件箱：跨对话通知（待审批 / 后台任务 / 失败 / 最近产物）+ 任务中心 + 成本仪表盘
  inbox: false,

  /** 收件箱打开时落在哪个页签 */
  inboxTab: 'todo' as 'todo' | 'jobs' | 'cost',

  // 打开设置页时指定的初始页签（如 'mcp'），用一次就清

  settingsTab: '' as string,

  // Ctrl+F 对话内搜索条

  findOpen: false,

  /** 当前独占焦点的浮层 key；设置时其余浮层自动收起。取值见 layerOn() 的键名。
   *  这是跨层互斥的中枢：命令面板/搜索/语音/代码阅读器/确认卡也纳入。 */
  focus: '' as string,

})



/** 界面互斥中枢：把所有「顶层界面」收进一个观察点——弹层 + 编辑弹层 + 中视图（插件中心 / 远程页）。

 * 谁打开，其余一律自动关闭；scrim（遮罩）也由这里统一结算，不再靠每个 open/close 手工维护清单。

 * 配合 CSS 把侧栏/顶栏提到 scrim 之上：任何界面下点其他入口都能直接切过去，而不是被遮罩吞掉只关不切。

 * 注意：skills（插件中心）与远程页都是中视图（as-page），不压全窗 scrim。 */

export const SHEET_KEYS = ['drawer', 'settings', 'modelSheet', 'toolSheet', 'kbSheet', 'fsSheet', 'wsSheet', 'modelPick', 'skills', 'inbox'] as const

/** 统一焦点键：sheet:<SHEET_KEYS 之一> / edit / remote / palette / find / voice / codeView /
 *  confirm / choice / pill:<changes|plan|bash|task|agent> / pop:<ctx|perm|model|mode>；'' = 无焦点。 */
export type FocusKey = string

let _viewMutex = false

/** 代码阅读器（IDE 风格只读查看工作区文件）。
 *  必须定义在 globalLayerStates() 之前：那个 watch 用 flush:'sync' 在模块初始化时立即求值，
 *  放在后面会在 TDZ 里读 codeView.open，启动就抛 Cannot read properties of undefined。 */
export const codeView = reactive({
  open: false,
  wsId: '',
  /** 文件树侧栏是否展开 */
  tree: false,
  path: '',
  name: '',
  text: '',
  image: '',
  mtime: 0,
  loading: false,
  error: '',
  truncated: false,
})

/** IDE 编辑器光标/选区上下文桥：CodeViewer 同步选区，Composer 以 chip 展示，chat.ts 随消息附带 */
export const editorCtx = reactive({
  enabled: true,
  wsId: '',
  path: '',
  cursorLine: 1,
  startLine: 0,
  endLine: 0,
  text: '',
  updatedAt: 0,
})

/** 全局浮层（能被中枢直接观测状态、自动推断打开的那一层）。
 *  输入栏胶囊/工具弹层是 Composer 内本地 ref，不在此列——它们打开时由 Composer 调 setFocus 登记。 */
const GLOBAL_LAYER_KEYS = [
  ...SHEET_KEYS.map((k) => `sheet:${k}`),
  'edit',
  'remote',
  'palette',
  'find',
  'codeView',
  'confirm',
  'choice',
] as const

/** 与各层一一对应的开合状态快照（顺序必须与 GLOBAL_LAYER_KEYS 完全一致） */
function globalLayerStates(): boolean[] {
  return [
    ...SHEET_KEYS.map((k) => !!ui[k]),
    ui.editIndex >= 0,
    shell.page === 'remote',
    palette.open,
    ui.findOpen,
    codeView.open,
    !!state.pendingConfirm,
    !!state.pendingChoice,
  ]
}

/** 关掉除 keep 外的所有全局浮层。confirm/choice 是服务端挂起的阻塞卡，
 *  不被其它层打开时误清（只能由用户拍板关闭），故 keep 为其它值时跳过它们。 */
function closeGlobalLayers(keep: string) {
  if (_viewMutex) return
  _viewMutex = true

  SHEET_KEYS.forEach((k) => {
    if (`sheet:${k}` !== keep) ui[k] = false
  })
  if (keep !== 'edit') ui.editIndex = -1
  if (keep !== 'remote' && shell.page !== 'chat') closeRemotePage()
  if (keep !== 'palette') palette.open = false
  if (keep !== 'find') ui.findOpen = false
  if (keep !== 'codeView') codeView.open = false

  ui.scrim = SHEET_KEYS.filter((k) => k !== 'skills').some((k) => ui[k]) || ui.editIndex >= 0

  _viewMutex = false
}

/** 打开某浮层并独占焦点：全局层全收、输入栏层由 Composer watch(focus) 同步收起。
 *  key 传 '' 可关闭全部全局浮层。Composer 的胶囊/弹层打开时调它登记 pill:/pop: 键。 */
export function setFocus(key: FocusKey) {
  ui.focus = key
  closeGlobalLayers(key)
}

/** 当前焦点是否等于 key */
export function hasFocus(key: FocusKey): boolean {
  return ui.focus === key
}

/** Escape 逐层退出：关掉当前焦点那层（没有焦点时按优先级兜底关掉任意开着的一层）。
 *  返回 true 表示确实关掉了一层。确认卡/方案卡通过事件让组件走正常拒绝流程（服务端在等应答）。 */
export function closeTopLayer(): boolean {
  const key = ui.focus

  // 阻塞卡：交给各自组件发拒绝应答，服务端挂起才能及时释放
  if (key === 'confirm' && state.pendingConfirm) {
    window.dispatchEvent(new CustomEvent('aivoice-decline-confirm', { detail: { id: state.pendingConfirm.id } }))
    ui.focus = ''
    return true
  }
  if (key === 'choice' && state.pendingChoice) {
    window.dispatchEvent(new CustomEvent('aivoice-decline-choice', { detail: { id: state.pendingChoice.id } }))
    ui.focus = ''
    return true
  }

  // 输入栏胶囊/弹层：清焦点即可，Composer watch(focus) 会收起本地 ref
  if (key.startsWith('pill:') || key.startsWith('pop:')) {
    ui.focus = ''
    return true
  }

  // 全局浮层：按焦点关掉对应那一层
  if (key === 'palette' && palette.open) { palette.open = false; ui.focus = ''; return true }
  if (key === 'find' && ui.findOpen) { ui.findOpen = false; ui.focus = ''; return true }
  if (key === 'codeView' && codeView.open) { codeView.open = false; ui.focus = ''; return true }
  if (key === 'voice' && ui.voiceOpen) { window.dispatchEvent(new CustomEvent('aivoice-close-voice')); ui.focus = ''; return true }
  if (key === 'edit' && ui.editIndex >= 0) { ui.editIndex = -1; ui.focus = ''; return true }
  if (key.startsWith('sheet:')) {
    const k = key.slice(6) as (typeof SHEET_KEYS)[number]
    if ((ui[k] as boolean)) {
      ui[k] = false
      ui.scrim = SHEET_KEYS.filter((s) => s !== 'skills').some((s) => ui[s]) || ui.editIndex >= 0
      ui.focus = ''
      return true
    }
  }
  if (key === 'remote' && shell.page === 'remote') { closeRemotePage(); ui.focus = ''; return true }

  // 兜底：焦点没跟上时，按「输入栏 → 全局浮层 → Sheet」优先级关掉任一开着的层
  if (state.pendingConfirm) { window.dispatchEvent(new CustomEvent('aivoice-decline-confirm', { detail: { id: state.pendingConfirm.id } })); return true }
  if (state.pendingChoice) { window.dispatchEvent(new CustomEvent('aivoice-decline-choice', { detail: { id: state.pendingChoice.id } })); return true }
  if (palette.open) { palette.open = false; return true }
  if (ui.findOpen) { ui.findOpen = false; return true }
  if (codeView.open) { codeView.open = false; return true }
  if (ui.voiceOpen) { window.dispatchEvent(new CustomEvent('aivoice-close-voice')); return true }
  const openSheet = SHEET_KEYS.find((k) => ui[k])
  if (openSheet) {
    ui[openSheet] = false
    ui.scrim = SHEET_KEYS.filter((s) => s !== 'skills').some((s) => ui[s]) || ui.editIndex >= 0
    return true
  }
  if (shell.page === 'remote') { closeRemotePage(); return true }
  return false
}

/** 统一互斥中枢：监听所有全局浮层的开合状态，谁新打开就以它为焦点，
 *  其余全局层 + 输入栏胶囊/弹层（经 focus）全部收起。这样既兼容已有的
 *  ui.xxx=true / openXxx() 调用，也覆盖 palette/find/voice/codeView/confirm/choice。 */
watch(
  globalLayerStates,
  (now, prev) => {
    if (!prev || _viewMutex) return
    const opened = now.findIndex((v, i) => v && !prev[i])
    if (opened >= 0) {
      const key = GLOBAL_LAYER_KEYS[opened]
      // 直接赋值 focus（不调 setFocus，避免与本次 watcher 递归），由同一个中枢收起其余层
      ui.focus = key
      closeGlobalLayers(key)
    }
    // 已关闭的全局 sheet 不留残留 focus 键：否则下次重开同名 sheet 时 ui.focus 值不变，Composer 本地弹层 watch 收不到通知
    if (ui.focus.startsWith('sheet:')) {
      const k = ui.focus.slice(6) as (typeof SHEET_KEYS)[number]
      if ((SHEET_KEYS as readonly string[]).includes(k) && !ui[k]) ui.focus = ''
    }
    ui.scrim = SHEET_KEYS.filter((k) => k !== 'skills').some((k) => ui[k]) || ui.editIndex >= 0
  },
  { flush: 'sync' },
)



/** 本轮真正发请求的模型（服务端首帧 + failover 时下发），界面显示以此为准 */
export interface RuntimeModel {

  model: string

  provider: string

  /** selected=用户快切 / default=配置默认 / coding=工作区编码模型 / vision=视觉兜底 / failover=自动降级 */

  reason: string

  /** 用户原本选的模型（用于提示「实际与所选不同」） */

  requested?: string

  /** failover 的具体原因：quota / error / empty / stall */

  detail?: string

  thinking?: string

}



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

  activity: { kind: string; label: string; ok: boolean; ts?: number; secs?: number; cmd?: string; out?: string; exit?: number; added?: number; removed?: number; tl?: number; images?: string[]; detail?: ToolDetail | null; diff?: { t: string; s: string; a?: number; b?: number }[]; diffFull?: { t: string; s: string; a?: number; b?: number }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[]

  /** 思考分段：两次工具调用之间的思考各算一段（时间线里的「思考过程 · Ns」行） */

  thinkSegs: { sec: number; at: number; text?: string; tl?: number; commentary?: boolean }[]

  /** 当前思考段正在实时输出思考链（工具参数生成/执行期间为 false） */

  reasoningLive: boolean

  /** 当前思考段的开始时间戳、在 reasoning 中的字符起点、开始时的正文长度（时间线内嵌定位用） */

  reasoningSegAt: number
  reasoningSegOffset: number
  reasoningSegTl: number

  /** 当前会话最近一次请求的上下文窗口输入 tokens（服务端 context_usage / round_usage 实时下发） */

  ctxPrompt: number
  ctxPromptExact: boolean
  ctxBreakdown: { system?: number; history?: number; tools?: number; cached?: number; other?: number } | null

  /** 本轮已读/写的工作区文件（含 diff 行级数据，时间线里的修改行靠它下拉展开） */

  wsFiles: { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffFull?: { t: string; s: string }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[] | null

  /** 有 bash 命令正在执行（后台 Bash 芯片的「运行中」态） */

  bashRunning: boolean

  /** 有文件正在被 AI 编辑（消息区「编辑中…」行 + 蓝点） */

  editRunning: boolean

  /** 正在执行中的工具（时间线末尾的「蓝点慢闪」运行行）；at = 开始时间（tool_prep 刷新 label 时保持不动） */

  runningTool: { kind: string; label: string; at?: number; phase?: string } | null

  /** 长文件写入的实时预览：模型正在生成 content 参数，边生成边显示（path/lines/chars/tail/cps） */

  prep: { kind?: string; path: string; lines: number; chars: number; tail: string; cps: number; at: number; field?: string; editIndex?: number } | null

  /** 模型正在生成 ws_plan 参数（计划骨架屏：卡片框架先出，内容好了瞬间替换） */

  planPrep: boolean

  /** 模型正在生成 ask_choice 参数（选项骨架屏） */

  choicePrep: boolean

  /** 本轮产生的可视化卡片 */

  widgets: { title: string; code: string; loading?: string[]; at?: number; tl?: number }[] | null

  /** 本轮用户/配置所选模型（发请求前记录，用来和实际模型对账） */

  requestedModel: string

  /** 本轮流式消息的稳定渲染 key：结束时与落库消息共用，让 Vue 原地复用同一个 MessageRow 实例与 DOM */
  turnKey: string

  /** 本轮实际调用的模型；首帧 runtime_model 事件到达后写入，failover 时更新 */

  runtimeModel: RuntimeModel | null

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

    reasoningLive: false,
    reasoningSegAt: 0,
    reasoningSegOffset: 0,
    reasoningSegTl: 0,
    ctxPrompt: 0,
    ctxPromptExact: false,
    ctxBreakdown: null,

    wsFiles: null,

    bashRunning: false,

    editRunning: false,

    runningTool: null,

    prep: null,

    planPrep: false,

    choicePrep: false,

    widgets: null,

    requestedModel: '',

    turnKey: '',

    runtimeModel: null,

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



/* ---------------- toast：可叠加、带类型、可带一个操作按钮 ---------------- */
export type ToastKind = 'info' | 'success' | 'warn' | 'error'

export interface ToastItem {
  id: number
  msg: string
  kind: ToastKind
  ms: number
  action?: { label: string; run: () => void }
}

export interface ToastOpts {
  kind?: ToastKind
  ms?: number
  action?: ToastItem['action']
}

/** 当前显示的 toast 栈（ToastHost 渲染，新的在最后） */
export const toasts = reactive<ToastItem[]>([])

let toastSeq = 0

export function dismissToast(id: number) {
  const i = toasts.findIndex((t) => t.id === id)
  if (i >= 0) toasts.splice(i, 1)
}

/** toast('已保存') · toast('失败', 3200) · toast('已删除', { kind: 'success', action: { label: '撤销', run } }) */
export function toast(msg: string, msOrOpts?: number | ToastOpts) {
  msg = localizeServerMessage(msg)
  const o: ToastOpts = typeof msOrOpts === 'number' ? { ms: msOrOpts } : msOrOpts || {}
  const kind = o.kind || 'info'
  // 同样的话不叠两条：旧的收掉，重新弹一条
  const dup = toasts.findIndex((t) => t.msg === msg && t.kind === kind)
  if (dup >= 0) toasts.splice(dup, 1)
  const item: ToastItem = { id: ++toastSeq, msg, kind, ms: o.ms ?? (kind === 'error' ? 4200 : 2400), action: o.action }
  uiSound(kind === 'error' ? 'error' : kind === 'success' ? 'success' : 'toast')
  toasts.push(item)
  // 最多叠 4 条，多的从最旧的开始收
  if (toasts.length > 4) toasts.splice(0, toasts.length - 4)
  setTimeout(() => dismissToast(item.id), item.ms)
}



export function activeConv(): Conv | null {

  return state.convs.find((c) => c.id === state.activeId) || null

}

export function upsertResumeTask(convId: string, task: ResumeTask) {
  const conv = state.convs.find((c) => c.id === convId)
  if (!conv || !task.taskId) return
  const list = conv.resumeTasks || (conv.resumeTasks = [])
  const i = list.findIndex((t) => t.taskId === task.taskId)
  if (i >= 0) list[i] = { ...list[i], ...task }
  else list.push(task)
  conv.ts = Date.now()
}

export function removeResumeTask(convId: string, taskId?: string) {
  const conv = state.convs.find((c) => c.id === convId)
  if (!conv?.resumeTasks) return
  conv.resumeTasks = taskId
    ? conv.resumeTasks.filter((t) => t.taskId !== taskId)
    : []
}

export function hasResumeTask(convId: string, taskId?: string) {
  const conv = state.convs.find((c) => c.id === convId)
  return !!conv?.resumeTasks?.some((t) =>
    (t.status === 'reconnecting' || t.status === 'running') && (!taskId || t.taskId === taskId),
  )
}

export function resumableTasks() {
  return state.convs.flatMap((conv) => (conv.resumeTasks || []).map((task) => ({ conv, task })))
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



/* 会话级 undo：每次发送消息前压一份消息/计划/待办快照，/undo 恢复上一份（不回滚代码改动） */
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
  const snap = list.pop()!
  conv.messages = snap.messages
  conv.ts = Date.now()
  // 计划/待办随提示词一起回滚：只清前端状态，服务端快照由下一轮 sync 自然覆盖
  state.plan = null
  saveStore(true)
  return true
}

let saveTimer: ReturnType<typeof setTimeout> | undefined



export function saveStore(immediate = false) {

  const write = () => {

    saveTimer = undefined

    // 统一瘦身契约（sessionSlim）：剔除 activity.out/diff/diffFull、detail 超大行预算封顶、wsFiles.diffFull 不落盘且 diff 限 200 行。
    // 内存数据不动；上传/回写共用同一函数，杜绝某处又把未瘦身数据写回 localStorage。
    localStorage.setItem(LS_CONV, JSON.stringify(buildSlimConvs(state.convs)))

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

/** 记录上次成功推给服务端的各会话 ts：本地未再变化的会话不再每次全量上传几 MB messages。 */
const lastSentTsById = new Map<string, number>()

export async function syncToServer() {

  if (!state.accessToken || (typeof navigator !== 'undefined' && !navigator.onLine)) return

  if (syncing) {

    pendingSync = true // 当前一轮在跑，跑完自动补一轮，不丢更新

    return

  }

  syncing = true

  try {

    const toUpload = state.convs.filter((c) => lastSentTsById.get(c.id) !== c.ts)
    const sentTs = new Map(toUpload.map((c) => [c.id, c.ts] as const))
    const uploadConvs = buildSlimConvs(toUpload, { forUpload: true }).map(({ resumeTasks: _resumeTasks, ...conv }) => {
      void _resumeTasks
      return conv
    })

    const res = await fetch('/api/sync?token=' + encodeURIComponent(state.accessToken), {

      method: 'POST',

      headers: { 'Content-Type': 'application/json', 'X-Access-Token': state.accessToken },

      body: JSON.stringify({

        convs: uploadConvs,

        deleted_ids: state.deletedIds,

        since: Number(localStorage.getItem('aivoice.sync.ts') || 0),

        // 增量同步：只回这个 rev 之后真正变过的会话；老客户端不带此字段时服务端回全量
        rev: Number(localStorage.getItem('aivoice.sync.rev') || 0),

      }),

    })

    const j = await res.json()

    if (!j?.ok || !Array.isArray(j.convs)) return

    for (const [id, ts] of sentTs) lastSentTsById.set(id, ts)
    let convsChanged = false

    // 其它设备的删除：本地同步移除。
    // 生成中的会话延后处理（服务端保护 + 游标不推进，删除会随下次同步重发）——
    // 否则任务还在跑，对话框却被同步隔空抹掉，且 activeId 被切走。
    const gone: string[] = j.deleted_ids || []

    if (gone.length) {

      const streaming = new Set(state.streamingConvIds)

      const set = new Set(gone.filter((id) => !streaming.has(id)))

      const nextConvs = state.convs.filter((c) => !set.has(c.id))
      if (nextConvs.length !== state.convs.length) convsChanged = true
      state.convs = nextConvs

    }

    // 按更新时间合并：服务端版本只有比本地新（或本地没有）才采纳。

    // 否则"发送后 3s 的旧快照"的慢响应会在回答刚生成完时把它冲掉。

    // 任何一个对话在生成中都不合并（并行生成时防止旧快照冲掉正在写的对话）

    const canMerge = !state.streamingConvIds.length

    if (canMerge) {

      const local = new Map(state.convs.map((c) => [c.id, c]))

      for (const sc of j.convs) {

        const lc = local.get(sc.id)

        if (!lc || (sc.ts || 0) > (lc.ts || 0)) {
          // resumeTasks 是客户端恢复状态，不随服务端快照覆盖或上传。
          local.set(sc.id, lc?.resumeTasks?.length ? { ...sc, resumeTasks: lc.resumeTasks } : sc)
          convsChanged = true
        }

      }

      const mergedArr = [...local.values()].sort((a, b) => (b.ts || 0) - (a.ts || 0))
      // Codex 式引用稳定：元素引用与顺序都没变就不换 state.convs 数组引用，避免无意义触发整批列表更新
      if (mergedArr.length !== state.convs.length || mergedArr.some((c, i) => c !== state.convs[i])) {
        state.convs = mergedArr
        convsChanged = true
      }

      if (state.activeId && !state.convs.some((c) => c.id === state.activeId)) {

        state.activeId = state.convs[0]?.id || ''

      }

    }

    // 只在真正合并成功时推进游标：生成中跳过了合并，若此时把 rev 推到最新，
    // 流式中其它设备推来的会话会被永久漏掉，下次同步再也拿不回来。
    if (canMerge) {

      localStorage.setItem('aivoice.sync.ts', String(j.now || Date.now()))

      if (Number.isFinite(Number(j.rev))) localStorage.setItem('aivoice.sync.rev', String(j.rev))

    }

    if (convsChanged) {
      try { localStorage.setItem(LS_CONV, JSON.stringify(buildSlimConvs(state.convs))) } catch { /* 缓存写失败不影响同步 */ }
    }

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

  ui.inbox = false

  closeRemotePage()
  closePluginsPage()

  newConv(folder && folder !== '__ungrouped__' ? folder : undefined)

}



/** 当前会话绑定的工作区（没有绑定返回 null） */

export function activeWorkspace(): Workspace | null {

  const conv = activeConv()

  if (!conv?.ws) return null

  return state.workspaces.find((w) => w.id === conv.ws) || null

}

