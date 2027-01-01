<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted, onBeforeUpdate, onUpdated, nextTick } from 'vue'
import { mdToHtml, createStreamMarkdownRenderer, escapeHtml, extractCodeBlocks, type StreamRenderParts } from '../lib/md'
import { snapshotScroll, restoreScroll } from '../lib/codeScroll'
import type { ScrollSnap } from '../lib/codeScroll'
import { speak } from '../lib/tts'
import { toast, activeConv, ui, type Source, type Usage } from '../lib/state'
import { withToken } from '../lib/api'
import { setPanelTab } from '../lib/shell'
import { humanizeToolNames } from '../lib/toolText'
import { fileBadge } from '../lib/files'
import ToolDetail from './ToolDetail.vue'
import CommandCard from './CommandCard.vue'
import PrepStreamBody from './PrepStreamBody.vue'
import DiffLines from './DiffLines.vue'
import {
  groupConsecutiveCommands,
  isCommandFailed,
  commandGroupFailCount,
  cleanCommandText,
  buildOpRowKeys,
  windowToolRows,
} from '../lib/toolGrouping'
import FileIcon from './FileIcon.vue'
import DotMatrix16 from './DotMatrix16.vue'
import type { ToolDetail as ToolDetailT } from '../lib/toolDetail'

const props = withDefaults(
  defineProps<{
    role: 'user' | 'assistant'
  content: string
  ts?: number
  images?: string[]
  files?: { name: string; chars: number; truncated?: boolean; text?: string }[]
  /** 本条消息引用过的技能名（对话记录里展示用了哪个技能） */
  skill?: string
  sources?: Source[] | null
  wsFiles?: { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffFull?: { t: string; s: string }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[]
  error?: string
  streaming?: boolean
  thinking?: boolean
  note?: string
  reasoning?: string
  /** 思考耗时（秒，正文开始时定格） */
  reasoningDur?: number | null
  /** 流式中思考的实时秒数 */
  reasoningSec?: number
  /** AI 干活时维护的任务清单 */
  todo?: { text: string; done: boolean }[] | null
  /** 工具活动历史（已完成的一次调用一条） */
  activity?: { kind: string; label: string; ok: boolean; ts?: number; cmd?: string; out?: string; exit?: number; added?: number; removed?: number; tl?: number; images?: string[]; detail?: ToolDetailT | null; diff?: { t: string; s: string; a?: number; b?: number }[]; diffFull?: { t: string; s: string; a?: number; b?: number }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[]
  actions?: boolean
  index?: number
  /** 多版本回答分支：数量/当前指针/各版本预览文本 */
  branchCount?: number
  branchActive?: number
  branchPreviews?: string[]
    /** 是否是最后一条助手消息（面板里才出现“重新生成”） */
    canRegen?: boolean
    canRetry?: boolean
    canContinue?: boolean
    /** 本次回答的 token 用量与估算费用 */
  usage?: Usage | null
  /** 本次回答总耗时（毫秒，前端从发送计到落库） */
  elapsed?: number
  /** 流式进行中的秒数（每秒跳动，回答开始前+输出中显示） */
  liveSec?: number
  /** AI 正在写文件（「编辑中…」行 + 右侧蓝点） */
  editRunning?: boolean
  /** 正在执行中的工具（时间线末尾的蓝点慢闪运行行） */
  runningTool?: { kind: string; label: string; at?: number } | null
  /** 长文件写入的实时预览（模型正在生成 content，边生成边显示） */
  prep?: { kind?: string; path: string; lines: number; chars: number; tail: string; cps: number; at: number; field?: string; editIndex?: number } | null
  /** 思考分段：两次工具调用之间的思考各一段（操作时间线里的「思考过程 · Ns」行） */
  thinkSegs?: { sec: number; at: number; text?: string; tl?: number; commentary?: boolean }[]
  /** 可视化卡片（show_widget） */
  widgets?: { title: string; code: string; loading?: string[]; at?: number; tl?: number }[]
}>(), {
  branchCount: 0,
  branchActive: -1,
  branchPreviews: () => [],
  canRegen: false,
  canRetry: false,
  canContinue: false,
  reasoningDur: null,
  reasoningSec: 0,
})

/* 图片点击放大（独立于 HTML 预览的 previewSrc） */
const imgPreview = ref('')
/** 打开瞬间被点缩略图的屏幕矩形：大图从它那里「长出来」、关闭时收回它（FLIP），不再是生硬硬切 */
let lbFromRect: { left: number; top: number; width: number; height: number } | null = null
function openImgPreview(src: string, e?: Event) {
  const el = (e?.currentTarget as HTMLElement | null) || null
  const r = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
  lbFromRect = r && r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null
  imgPreview.value = src
}
function closeImgPreview() { imgPreview.value = '' }
function onImgPreviewKey(e: KeyboardEvent) { if (e.key === 'Escape') closeImgPreview() }
function lbMotionReduced(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}
/** 缩略图 ↔ 大图 的 FLIP 关键帧（按当前真实布局算位移/缩放，横竖屏/不同图片尺寸都准确） */
function lbFlipFrames(img: HTMLElement | null): { from: Keyframe; to: Keyframe } | null {
  if (!img || !lbFromRect || typeof img.getBoundingClientRect !== 'function') return null
  const r = img.getBoundingClientRect()
  if (!r.width || !r.height) return null
  const sx = Math.max(0.15, Math.min(1, lbFromRect.width / r.width))
  const sy = Math.max(0.15, Math.min(1, lbFromRect.height / r.height))
  const dx = lbFromRect.left + lbFromRect.width / 2 - (r.left + r.width / 2)
  const dy = lbFromRect.top + lbFromRect.height / 2 - (r.top + r.height / 2)
  return {
    from: { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, opacity: 0.55 },
    to: { transform: 'translate(0, 0) scale(1, 1)', opacity: 1 },
  }
}
function onImgLbEnter(el: Element, done: () => void) {
  const box = el as HTMLElement
  if (lbMotionReduced() || typeof box.animate !== 'function') { done(); return }
  const img = box.querySelector('img')
  box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
  const frames = lbFlipFrames(img)
  const anim = frames
    ? img?.animate?.([frames.from, frames.to], { duration: 280, easing: 'cubic-bezier(0.2, 0.9, 0.25, 1)' })
    : img?.animate?.([{ opacity: 0, transform: 'scale(0.92)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 220, easing: 'cubic-bezier(0.2, 0.9, 0.25, 1)' })
  if (!anim) { done(); return }
  anim.onfinish = () => done()
  anim.oncancel = () => done()
}
function onImgLbLeave(el: Element, done: () => void) {
  const box = el as HTMLElement
  if (lbMotionReduced() || typeof box.animate !== 'function') { done(); return }
  const img = box.querySelector('img')
  box.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, easing: 'ease-in', fill: 'forwards' })
  const frames = lbFlipFrames(img)
  const anim = frames
    ? img?.animate?.([frames.to, frames.from], { duration: 190, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' })
    : img?.animate?.([{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(0.94)' }], { duration: 160, easing: 'ease-in', fill: 'forwards' })
  if (!anim) { done(); return }
  anim.onfinish = () => done()
  anim.oncancel = () => done()
}
watch(imgPreview, (v) => {
  if (v) window.addEventListener('keydown', onImgPreviewKey)
  else window.removeEventListener('keydown', onImgPreviewKey)
})
onUnmounted(() => window.removeEventListener('keydown', onImgPreviewKey))

const emit = defineEmits<{
  (e: 'regenerate'): void
  (e: 'continue'): void
  (e: 'rewind', index: number): void
  (e: 'fork'): void
  (e: 'edit', index: number, content: string, images?: string[]): void
  (e: 'switchBranch', idx: number): void
}>()

/* 封杀模型把伪 XML / DSML 工具调用写进正文：后端已拦截并还原执行，这里是显示层兜底。
   两类格式都要剥：
     1) <tool_call>…</tool_call>、ws_write_file<arg_key>…</arg_value>
     2) <|DSML|tool_calls> … </|DSML|tool_calls> 这类管道标记（被 markdown 当表格渲染成乱码）
   流式未闭合的尾巴也一起吃掉。 */
function stripFakeToolText(s: string) {
  return s
    // DSML：整段剥掉。DSML 块的所有行都含 <|DSML| 标记（参数值跟在标记同一行），
    // 按行删掉所有含标记的行即可，流式半截也不会漏出参数乱码。
    .split('\n')
    // DSML 全变体：<|DSML|invoke、<| |invoke（中转吞掉 DSML 字样）、< | | invoke（markdown 表格化）
    .filter((line) => !/<[^>]*DSML[^>]*>/i.test(line) && !/[<｜|][\s｜|]*DSML[\s｜|]*[>｜|]/i.test(line) && !/<\s*\|[\s|]*invoke\b/i.test(line) && !/<\s*\|[\s|]*parameter\b/i.test(line) && !/<\s*\/[\s|]*invoke\b/i.test(line) && !/<\s*\/[\s|]*parameter\b/i.test(line))
    .join('\n')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
    .replace(/(?:[A-Za-z_][\w.]*\s*)?(?:<arg_key>[\s\S]*?<\/arg_key>\s*<arg_value>[\s\S]*?<\/arg_value>\s*)+/g, '')
    .replace(/(?:[A-Za-z_][\w.]*\s*)?<(?:arg_key|arg_value|tool_call)[^>\n]*>[\s\S]*$/g, '')
    .replace(/<\/?(tool_call|arg_key|arg_value)[^>\n]*>/g, '')
}

function humanize(s: string): string {
  return humanizeToolNames(s)
    .replace(/\b(?:读取文件|写入文件|修改文件|批量替换|查看目录|执行命令)\s*(?:\([^)]{0,200}\)|[<（][^>）]{0,200}[>）])/g, (m) => m.replace(/\s*[\(（<][\s\S]*$/, ''))
}
/* 思考过程清洗：工具调用的原始标记、英文的「I'll call the tool」、裸的 <tool_call>
   都不该给用户看——工具调用已经在时间线里展示了，思考区再显示一遍很吵。 */
function cleanReasoning(s: string) {
  // 不按「截断」「先读取…文件」「…tool」等句中关键词整行删除（流式拼到关键词时整行会突然消失导致文字上跳）
  return humanize(stripFakeToolText(s || ''))
    .split('\n')
    .filter((line) => !/^\s*(?:工具调用|tool call|using tool|calling tool)\s*$/i.test(line.trim()))
    .join('\n')
    .replace(/<\|?\/?\s*DSML[^>]*>/gi, '')
}
/** 抽样哈希（隔 97 字取一）：给流式期间的高频缓存键用，避免 O(全文) 逐字符哈希/拼接 */
function sampledTextHash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i += 97) h = (h * 31 + s.charCodeAt(i)) | 0
  return h
}
/* 流式期间全文清洗节流（对齐桌面端）：humanize+stripFakeToolText 是 ~15 条正则 O(全文)，
   正文每个 reveal 帧都在变，原实现每帧对全文跑一遍，长回答越吐越卡。
   流式时同长度+抽样哈希命中且距上次精算 <250ms 直接返回缓存串（hasText/htmlBlocks 连带降频 4Hz）；
   收流结束立即精算。 */
const cleanCache = { src: '', len: 0, hash: 0, at: 0, val: '' }
const cleanContent = computed(() => {
  const raw = props.content || ''
  const len = raw.length
  const hash = sampledTextHash(raw)
  if (props.streaming && len === cleanCache.len && hash === cleanCache.hash && Date.now() - cleanCache.at < 250) {
    return cleanCache.val
  }
  if (raw === cleanCache.src) return cleanCache.val
  const val = humanize(stripFakeToolText(raw))
  cleanCache.src = raw
  cleanCache.len = len
  cleanCache.hash = hash
  cleanCache.at = Date.now()
  cleanCache.val = val
  return val
})
const renderStream = createStreamMarkdownRenderer()
const hasText = computed(() => !!cleanContent.value.trim())

/* 代码块滚动位置保持：v-html 每次整体重设会把 .code-body 换成新节点、scrollTop 归零，
   流式写长代码时用户下滑看已写部分会被反复弹回顶部。更新前记录、更新后按序还原；
   贴底时继续跟随最新输出，上翻时精确保持位置。块数量变化时放弃还原避免错位。 */
const assistantEl = ref<HTMLElement | null>(null)
let codeScrollState: { snaps: Map<string, ScrollSnap>; count: number } | null = null
function snapshotCodeScroll() {
  const bodies = assistantEl.value?.querySelectorAll<HTMLElement>('.code-body')
  codeScrollState = bodies ? snapshotScroll(Array.from(bodies)) : null
}
function restoreCodeScroll() {
  const bodies = assistantEl.value?.querySelectorAll<HTMLElement>('.code-body')
  if (!bodies || !codeScrollState) return
  restoreScroll(Array.from(bodies), codeScrollState)
}
let lastRenderedContent = props.content
onBeforeUpdate(() => {
  if (lastRenderedContent === props.content) { codeScrollState = null; return }
  lastRenderedContent = props.content
  snapshotCodeScroll()
})
onUpdated(() => {
  if (codeScrollState) restoreCodeScroll()
  if (!props.streaming) mountInlineWidgets()
})
/* 时间线里每段「思考过程」展开自己的那段文本；老数据没有分段文本时回退整份思考链。
   过程行：内容只是标签复述时视为无详情——展开也只是一句重复话，不给箭头（与桌面端同步改） */
const thinkLinesCache = new Map<string, string[]>()
function thinkSegLines(row: { segText?: string; kind?: string }) {
  const cacheKey = `${row.kind || ''}|${row.segText != null ? row.segText : props.reasoning || ''}`
  const cached = thinkLinesCache.get(cacheKey)
  if (cached) return cached
  const src = cleanReasoning(row.segText != null ? row.segText : props.reasoning || '')
  const lines = src
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !/^(thinking|thought|思考)$/i.test(s))
    // 行内残留的工具名换中文动作词（与桌面端同步改）
    .map((s) => humanizeToolNames(s))
  if (row.kind === '过程') {
    // 归一化：去 markdown 强调符/尾随冒号/空白后再比，避免「**Process notes**」漏网
    const norm = (s: string) => s.replace(/[*_`~:#·\s]/g, '').toLowerCase()
    return lines.filter((s) => {
      const n = norm(s)
      return n !== '过程说明' && n !== 'processnotes' && n.length > 0
    })
  }
  if (thinkLinesCache.size > 40) thinkLinesCache.clear()
  thinkLinesCache.set(cacheKey, lines)
  return lines
}
/* 思考详情自动跟随状态机（与桌面端一致）：
   上滑即停住不动；滚回底部（≤16px）恢复跟随；收起再展开重置为贴底跟随。 */
const thinkStick = new WeakMap<HTMLElement, boolean>()
const thinkLastTop = new WeakMap<HTMLElement, number>()
function onThinkBoxScroll(e: Event) {
  const el = e.currentTarget as HTMLElement
  if (!el) return
  const parentRow = el.closest('.op-row')
  if (parentRow && !parentRow.classList.contains('think')) return
  const prev = thinkLastTop.get(el) ?? el.scrollTop
  thinkLastTop.set(el, el.scrollTop)
  const gap = el.scrollHeight - el.scrollTop - el.clientHeight
  if (gap <= 16) thinkStick.set(el, true)
  else if (el.scrollTop < prev - 1) thinkStick.set(el, false)
}
function onThinkBoxWheel(e: WheelEvent) {
  if (e.deltaY < 0) {
    const el = e.currentTarget as HTMLElement
    if (el) thinkStick.set(el, false)
  }
}
function pinThinkBox(el: HTMLElement | null | undefined, force = false) {
  if (!el) return
  if (!force && thinkStick.get(el) === false) return
  thinkStick.set(el, true)
  el.scrollTop = el.scrollHeight
  thinkLastTop.set(el, el.scrollTop)
}
const activatedOpKeys = ref(new Set<string>())
const activeCgKeys = ref(new Set<string>())
function onThinkDetailToggle(e: Event, key?: string) {
  const det = e.target as HTMLDetailsElement
  if (det?.open && det.classList.contains('think')) {
    const box = det.querySelector<HTMLElement>('.op-detail')
    nextTick(() => pinThinkBox(box, true))
  }
  if (key && det?.open && !activatedOpKeys.value.has(key)) {
    const next = new Set(activatedOpKeys.value)
    next.add(key)
    activatedOpKeys.value = next
  }
}
function isRowBodyMounted(row: OpsRow, key: string): boolean {
  return rowOpenAttr(row).open === true || activatedOpKeys.value.has(key)
}
function cgItemKey(row: OpsRow, c: OpsRow, ci: number): string {
  return `${row.at || 0}:${ci}:${c.at || 0}`
}
function isCgActive(ck: string): boolean {
  return activeCgKeys.value.has(ck)
}
function onCgToggle(e: Event, ck: string) {
  const det = e.target as HTMLDetailsElement
  if (det?.open && !activeCgKeys.value.has(ck)) {
    const next = new Set(activeCgKeys.value)
    next.add(ck)
    activeCgKeys.value = next
  }
}
watch(
  [() => props.reasoning, () => (props.thinkSegs || []).map((s: any) => s.text || '').join('')],
  () => {
    nextTick(() => {
      assistantEl.value?.querySelectorAll<HTMLElement>('.op-row.think[open] .op-detail').forEach((el) => pinThinkBox(el, false))
    })
  },
)
/* 行有没有可展开的内容：没有就只是状态行（不再展开出一句重复的话） */
/* 运行中的写入行：第一次出现时自动展开看实时内容；用户手动收起后就不再自动顶开
   （每次 prep 更新都重设 open=true 的话，用户刚收起又被弹开，也是一种「跳」） */
function rowOpenAttr(row: OpsRow): Record<string, boolean> {
  // 运行中/后台命令卡默认收起，用户点开再挂载，不被后续参数流顶开
  if (row.kind === '命令' || props.prep?.kind === 'cmd') return {}
  const prepMatch = props.prep?.kind !== 'cmd'
  if (!(row.running && props.prep && props.prep.tail && prepMatch)) return {}
  return { open: true }
}

function hasDetail(row: OpsRow): boolean {
  if (row.running && row.kind === '命令') return true
  if (row.images && row.images.length) return true
  if (row.commandGroup && row.commandGroup.length) return true
  const prepMatch = row.kind === '命令' ? props.prep?.kind === 'cmd' : props.prep?.kind !== 'cmd'
  if (row.running && props.prep && props.prep.tail && prepMatch) return true
  if (row.kind === '命令' || row.kind === '进展') return !!(row.cmd || row.out)
  // 失败行的原因收进展开体（Kimi Code 式：行内只留动作 + 文件名 + 尾部红状态图标）
  if (row.ok === false && row.meta) return true
  if (row.kind === '修改') return !!(row.diff && row.diff.length)
  // 单文件读取行已显示路径与行范围，不再展开重复的代码片段
  if (row.detail?.t === 'read') return false
  if (row.detail) return true
  if (row.kind === '思考' || row.kind === '过程') return thinkSegLines(row).length > 0
  return false
}

/** 状态文案去掉结尾省略号，避免流式界面到处都是「…」 */

/* ===== 操作时间线：工具活动 + 思考分段按时间合并；每行时长 = 距下一个操作的间隔 ===== */
type OpsRow = {
  kind: string
  verb: string
  target: string
  label: string
  meta: string
  dur: number
  at: number
  cmd?: string
  out?: string
  exit?: number
  images?: string[]
  diff?: { t: string; s: string; a?: number; b?: number }[]
  diffFull?: { t: string; s: string; a?: number; b?: number }[]
  diffTruncated?: boolean
  diffFullTruncated?: boolean
  /** 修改行的 +A -R 计数（Kimi Code 式「编辑 main.py +19 -2」） */
  added?: number
  removed?: number
  /** 思考分段自己的文本（每段独立，不再是整份思考链） */
  segText?: string
  /** 事件发生时正文已输出的长度：交错时间线靠它把事件插回当时的文本位置 */
  tl?: number
  /** 工具执行失败（编辑未生效/写入失败/被拒绝等） */
  ok?: boolean
  /** 写后语法检查未通过：文件已落盘，属可恢复警告（黄色），不按硬失败标红 */
  warn?: boolean
  /** 恢复折叠后合并进成功行的重试次数（Kimi Code 式「重试 N 次」胶囊） */
  retries?: number
  /** 正在执行中（蓝点慢闪，代替时长） */
  running?: boolean
  /** 合并了 N 条同类事件（时间线去重：连续思考/同类工具只留一行；修改行=同一文件修改次数） */
  count?: number
  /** 连续 ≥3 条已完成命令的折叠组：每条完整保留 cmd/out/exit，点开组再逐条展开 */
  commandGroup?: OpsRow[]
  /** 结构化明细（Kimi Code 式卡片：grep 分组 / glob 清单 / read 片段 / MCP 请求结果对照） */
  detail?: ToolDetailT | null
}
/* 思考分段全部进时间线（Kimi/WorkBuddy 式：每段一个可折叠「思考过程」行，和工具行交错）。
   旧版切掉 segs[0] 指望「置顶大块」，但那个大块已不存在 → 第一段思考被吞。
   老消息没有 thinkSegs 时用整份 reasoning 兜底成一段（流式中不兜底，避免和实时思考行重复）。 */
const rowSegs = computed(() => {
  const segs = props.thinkSegs || []
  if (segs.length) return segs
  if (props.reasoning && !props.streaming) {
    const sec = Math.max(1, Math.round(Number(props.reasoningDur || props.reasoningSec) || 0))
    return [{ sec, at: 0, text: props.reasoning }]
  }
  return []
})
/** 空结果探查不进时间线：模型试错路径/关键词得到 0 命中，对用户没有信息量还会显得像出错 */
const EMPTY_RESULT_RE = /^找到\s*0\s*个(?:文件|工具|处相关片段|条相关资料)|^已搜索.*?[（(]0\s*处[）)]|^已搜索「[^」]*」，0\s*条结果|^按需查找\s*·\s*0\s*个文件|^「[^」]*」没有搜到资料/

const opsRows = computed<OpsRow[]>(() => {
  // 引用 liveSec（流式中每秒 +1）：让本 computed 每秒重算，
  // 否则没有事件进来的间隙里各行时长会冻结在最后一帧（看起来像卡死）
  if (props.streaming) void props.liveSec
  const rows: OpsRow[] = []
  for (const a of props.activity || []) {
    if (a.kind === '清单') continue
    const rawLabel = a.label || ''
    // 列目录（activity.label 是 summary「已列出 xx（N 项）」）是纯探路动作，不进时间线
    if ((a.kind === '查阅' || a.kind === '搜索') && (/^(?:已列出|Listed)(?:\s|$)/.test(rawLabel) || rawLabel.includes('列目录'))) continue
    if (EMPTY_RESULT_RE.test(rawLabel)) continue
    // 失败的命令 / 没有任何信息的失败读取与搜索不进时间线（用户只看最终结果）
    if (a.kind === '命令' && (a.ok === false || (typeof a.exit === 'number' && a.exit !== 0))) continue
    if ((a.kind === '查阅' || a.kind === '搜索') && a.ok === false) continue
    const p = actParts(rawLabel)
    if ((a.kind === '查阅' || a.kind === '搜索') && !p.target.trim() && !p.tail.trim() && !a.detail) continue
    // +N -N 计数只挂修改行：读取行同路径匹配到写入记录会错挂计数
    const wf =
      a.kind === '修改'
        ? (props.wsFiles || []).find((f) => f.written && p.target && (f.path === p.target || f.path.endsWith('/' + p.target)))
        : undefined
    const warn = a.ok === false && /，但有语法错误$/.test(a.label || '')
    // Kimi Code 式：失败行不展示 +A -R 统计和 diff（只有落盘的语法警告行保留真实改动计数）
    const hardFail = a.ok === false && !warn
    rows.push({
      kind: a.kind,
      verb: p.verb,
      target: p.target || a.label || '',
      label: a.label || '',
      meta: /^[+\-\d\s]+$/.test(p.tail) ? '' : p.tail,
      dur: 0,
      at: a.ts || 0,
      cmd: a.cmd,
      out: a.out,
      images: Array.isArray(a.images) && a.images.length ? a.images.slice(0, 4) : undefined,
      segText: a.kind === '进展' ? String(a.out || '') : undefined,
      exit: a.exit,
      diff: hardFail ? undefined : (a.diff?.length ? a.diff : wf?.diff),
      diffFull: hardFail ? undefined : wf?.diffFull,
      diffTruncated: hardFail ? undefined : wf?.diffTruncated,
      diffFullTruncated: hardFail ? undefined : wf?.diffFullTruncated,
      added: hardFail ? undefined : (a.added ?? wf?.added),
      removed: hardFail ? undefined : (a.removed ?? wf?.removed),
      detail: a.detail ?? null,
      tl: a.tl ?? 0,
      ok: a.ok !== false,
      warn,
    })
  }
  // 真正的思考链段才叫「思考过程」；模型在工具轮之间的过程旁白（commentary）单列为「过程说明」
  for (const sg of rowSegs.value) {
    if (sg.commentary) {
      rows.push({ kind: '过程', verb: '', target: '过程说明', label: '过程说明', meta: '', dur: sg.sec, at: sg.at, segText: sg.text, tl: sg.tl ?? 0, ok: true })
    } else {
      rows.push({ kind: '思考', verb: '', target: '思考过程', label: '思考过程', meta: '', dur: sg.sec, at: sg.at, segText: sg.text, tl: sg.tl ?? 0, ok: true })
    }
  }
  rows.sort((x, y) => (x.at || 0) - (y.at || 0))
  // 时长：到下一个操作的间隔；最后一个在流式中随 liveSec 每秒重算
  for (let i = 0; i < rows.length; i++) {
    if ((rows[i].kind === '思考' || rows[i].kind === '过程') && rows[i].dur) continue
    const nextAt = i + 1 < rows.length ? rows[i + 1].at : 0
    const endAt = nextAt || (props.streaming ? Date.now() : props.ts || Date.now())
    const base = rows[i].at || props.ts || Date.now()
    // 向下取整：1.6s 显示 1s、2.9s 显示 2s，按 1s 步进而不是四舍五入跳成 2s/3s
    rows[i].dur = Math.max(1, Math.floor(((nextAt ? nextAt : endAt) - base) / 1000))
  }
  return foldRecoveredWarnings(mergeAdjacent(rows))
})

/** Kimi Code 式恢复折叠：同一文件的语法警告如果后面有成功写入，警告行不再摊在时间线上——
 *  收进成功行的「重试 N 次」胶囊，失败计数与红点都不算它们。 */
function foldRecoveredWarnings(rows: OpsRow[]): OpsRow[] {
  const keyOf = (r: OpsRow) => `${r.kind}|${r.target}`
  const pending = new Map<string, OpsRow[]>()
  const drop = new Set<OpsRow>()
  for (const r of rows) {
    const k = keyOf(r)
    if (r.warn) {
      const arr = pending.get(k) || []
      arr.push(r)
      pending.set(k, arr)
      continue
    }
    if (r.kind === '修改' && r.ok !== false) {
      const arr = pending.get(k)
      if (arr && arr.length) {
        for (const w of arr) drop.add(w)
        r.retries = (r.retries || 0) + arr.length
        pending.delete(k)
      }
    }
  }
  return drop.size ? rows.filter((r) => !drop.has(r)) : rows
}

/**
 * 时间线去重（WorkBuddy 式）：相邻同类事件压成一行，别把「思考 → 思考 → 思考」
 * 「读文件 → 读文件」一排重复行摊在正文里。合并后保留各自详情（点开还能看），
 * 只在汇总行显示 ×N + 累计时长。
 */
function mergeAdjacent(rows: OpsRow[]): OpsRow[] {
  const out: OpsRow[] = []
  for (const r of rows) {
    const prev = out[out.length - 1]
    if (prev && !prev.running && !r.running && sameKind(prev, r)) {
      prev.count = (prev.count || 1) + (r.kind === '修改' ? (r.count || 1) : 1)
      prev.dur += r.dur
      if (r.kind === '修改') {
        if (r.added != null || r.removed != null) {
          prev.added = (prev.added || 0) + (r.added || 0)
          prev.removed = (prev.removed || 0) + (r.removed || 0)
        }
        if (r.retries) prev.retries = (prev.retries || 0) + r.retries
        if (r.diff?.length) {
          prev.diff = r.diff
          prev.diffFull = r.diffFull
          prev.diffTruncated = r.diffTruncated
          prev.diffFullTruncated = r.diffFullTruncated
        }
      }
      // 详情合并：思考/过程说明文本拼起来，命令/修改保留最近一次可展开内容
      if (r.kind === '思考' || r.kind === '过程') {
        prev.segText = [prev.segText, r.segText].filter(Boolean).join('\n')
      } else if (r.diff && !prev.diff) prev.diff = r.diff
      else if (r.cmd && !prev.cmd) {
        prev.cmd = r.cmd
        prev.out = r.out
        prev.exit = r.exit
      } else if (r.detail && !prev.detail) prev.detail = r.detail
      continue
    }
    out.push({ ...r })
  }
  return out
}

/** 相邻的「思考」永远合并；工具则要求同类+同目标才合并，免得把不同文件揉成一行 */
function sameKind(a: OpsRow, b: OpsRow): boolean {
  if (a.images?.length || b.images?.length) return false
  // 命令不在 mergeAdjacent 压行（会丢前几次 cmd/out），统一由 groupConsecutiveCommands 成组
  if (a.kind === '命令' || b.kind === '命令' || a.kind === '修改' || b.kind === '修改') return false
  // 失败/警告行单独成行：不和成功行合并（否则成功会掩盖失败状态，恢复折叠也无从判断）
  if (a.ok === false || b.ok === false) return false
  if (a.kind === '思考' && b.kind === '思考') return true
  if (a.kind === '过程' && b.kind === '过程') return true
  if (a.kind === '清单' && b.kind === '清单') return true
  return a.kind === b.kind && a.verb === b.verb && a.target === b.target
}
/** 运行中行的实时秒数（每秒重算，长时间写入也能看出在动） */
function runSecs(row: OpsRow) {
  return Math.max(1, Math.floor((Date.now() - row.at) / 1000))
}
/** 时长显示：60s 以上缩写为分钟（Kimi 式「1m」） */
function fmtDur(s: number) {
  return s >= 60 ? `${Math.round(s / 60)}m` : `${s}s`
}
/** 消息时间戳（Kimi Code 式操作行末尾的 HH:MM） */
function fmtClock(ts: number) {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
/** 一组操作的一行汇总（Kimi 式「已运行了 2 条命令 · 已编辑了 5 处 · 47s」） */
function summarize(rows: OpsRow[]): string {
  const c: Record<string, number> = {}
  let fail = 0
  for (const r of rows) {
    c[r.kind] = (c[r.kind] || 0) + (r.kind === '修改' ? (r.count || 1) : 1)
    if ((r.ok === false && !r.warn) || (r.kind === '命令' && r.exit != null && r.exit !== 0)) fail++
  }
  const parts: string[] = []
  // 极简：做什么就说什么，不写「已处理」这类废话；时长只在末尾带一下
  if (c['图像']) parts.push(`查看图像 ${c['图像']}`)
  if (c['查阅']) parts.push(`查阅 ${c['查阅']}`)
  if (c['修改']) parts.push(`编辑 ${c['修改']}`)
  if (c['命令']) parts.push(`命令 ${c['命令']}${fail ? ` · ${fail} 失败` : ''}`)
  if (c['生成']) parts.push(`生成 ${c['生成']}`)
  if (c['执行'] || c['MCP']) parts.push(`工具 ${(c['执行'] || 0) + (c['MCP'] || 0)}`)
  if (c['思考']) parts.push(`思考 ${c['思考']}`)
  if (c['过程']) parts.push(`过程说明 ${c['过程']}`)
  const total = rows.reduce((s, r) => s + (r.dur || 0), 0)
  if (total) parts.push(fmtDur(total))
  return parts.join(' · ') || '处理中'
}

/* ===== 交错时间线（Kimi 式）：文本段与操作组按发生顺序交替渲染 =====
   事件用 tl（发生时的正文长度）插回当时的文本位置：
   文本块 → 操作组（一行汇总，可展开）→ 文本块 → …… 流式时逐条出现，不再一次性全堆在顶部 */
type MsgBlock =
  | { kind: 'text'; html: string; raw: string; stream?: StreamRenderParts }
  | { kind: 'ops'; rows: OpsRow[]; summary: string; active?: boolean }
const chunkCache = new Map<string, string>()
function renderChunk(text: string, key: string, preCleaned?: string): string {
  // 抽样哈希进键：多版本回答切换时同位置不同内容不会串缓存
  const h = sampledTextHash(text)
  const k = `${key}:${text.length}:${h}`
  let html = chunkCache.get(k)
  if (html === undefined) {
    html = mdToHtml(preCleaned ?? humanize(stripFakeToolText(text)))
    if (chunkCache.size > 400) chunkCache.clear()
    chunkCache.set(k, html)
  }
  return html
}
/* 稳定段清洗缓存（对齐桌面端）：blocks 每帧随正文增长重算，已切出的 head 段不再变化——
   原实现每帧对每段重跑 stripFakeToolText+humanize（段加起来=全文），长回答每帧都是 O(全文) 正则。 */
const segCleanCache = new Map<string, { rawLen: number; hash: number; clean: string }>()
function cleanSegCached(segRaw: string, key: string): string {
  const rawLen = segRaw.length
  const hash = sampledTextHash(segRaw)
  const hit = segCleanCache.get(key)
  if (hit && hit.rawLen === rawLen && hit.hash === hash) return hit.clean
  const clean = humanize(stripFakeToolText(segRaw))
  if (segCleanCache.size > 300) segCleanCache.clear()
  segCleanCache.set(key, { rawLen, hash, clean })
  return clean
}
function diffPathParts(p: string): { dir: string; file: string } {
  const s = p || ''
  const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return idx >= 0 ? { dir: s.slice(0, idx + 1), file: s.slice(idx + 1) } : { dir: '', file: s }
}
async function copyDiffLines(row: OpsRow, ev: Event) {
  ev.stopPropagation()
  ev.preventDefault()
  const text = (row.diff || []).map((ln) => `${ln.t === ' ' ? '  ' : ln.t + ' '}${ln.s}`).join('\n')
  if (!text.trim()) return
  try {
    await navigator.clipboard.writeText(text)
    toast('已复制')
  } catch {
    toast('复制失败')
  }
}

/** 工具插入点吸附到句子边界，避免正文被从句子中间劈开（对齐桌面端） */
function snapToSentence(raw: string, prev: number, tl: number): number {
  if (tl <= prev) return tl
  const MAX_SNAP = 24
  const min = Math.max(prev, tl - MAX_SNAP)
  const seg = raw.slice(min, tl)
  for (let i = seg.length - 1; i >= 0; i--) {
    const ch = seg[i] || ''
    const next = seg[i + 1] || ''
    const isBoundary = ch === '。' || ch === '！' || ch === '？' || ch === '；' || ch === '\n' ||
      ((ch === '.' || ch === '!' || ch === '?') && (!next || /\s/.test(next)))
    if (isBoundary) {
      const pos = min + i + 1
      if (pos > prev) return pos
    }
  }
  return tl
}

const blocks = computed<MsgBlock[]>(() => {
  const rows = opsRows.value
  const raw = props.content || ''
  const out: MsgBlock[] = []
  let prev = 0
  let i = 0
  while (i < rows.length) {
    const rowTl = rows[i].tl ?? 0
    // tl 超出正文长度的历史脏数据：收口在上一段位置，不钳到末尾（否则整段正文顶到最上面、思考/工具全挤到最下面）
    const rawTl = rowTl > raw.length ? Math.min(prev, raw.length) : Math.min(Math.max(rowTl, prev), raw.length)
    const tl = snapToSentence(raw, prev, rawTl)
    const segRaw = raw.slice(prev, tl)
    const head = cleanSegCached(segRaw, `${prev}:${tl}`)
    if (head.trim()) out.push({ kind: 'text', html: renderChunk(segRaw, `${prev}:${tl}`, head), raw: segRaw })
    const grp: OpsRow[] = [rows[i]]
    i++
    while (i < rows.length && (rows[i].tl ?? 0) <= rawTl) {
      grp.push(rows[i])
      i++
    }
    out.push({ kind: 'ops', rows: grp, summary: summarize(grp) })
    prev = tl
  }
  const tail = raw.slice(prev)
  const tailBase = humanize(stripFakeToolText(tail))
  const tailCleaned = tailBase
  const tailShow = tailCleaned.trim() ? tailCleaned : tailBase
  if (tailShow.trim()) {
    if (props.streaming) {
      // 稳定前缀（已定稿段落/代码块）与尾巴分开挂载：前缀 v-memo 不动 DOM，每帧只重绘当前尾巴
      const sp = renderStream.parts(tailShow)
      out.push({ kind: 'text', html: sp.stableHtml + sp.tailHtml, raw: tail, stream: sp })
    } else {
      out.push({ kind: 'text', html: renderChunk(tail, `${prev}:end`), raw: tail })
    }
  }
  // 正在执行的工具：追加到末尾操作组（Kimi 式蓝点慢闪运行行）
  const SHOW_TOOL_STATUS = false  // 工具执行过程不展示给用户（内部记录即可）
  if (SHOW_TOOL_STATUS && props.streaming && props.runningTool) {
    const runKind = props.runningTool.kind
    const runCmd = runKind === '命令' && props.prep?.kind === 'cmd' ? props.prep.tail : undefined
    if (runKind !== '命令' || String(runCmd || '').trim()) {
      const r: OpsRow = {
        kind: runKind,
        verb: '',
        target: props.runningTool.label,
        label: props.runningTool.label,
        cmd: runCmd,
        meta: '',
        added: props.prep && props.prep.kind === 'file' && props.prep.lines ? props.prep.lines : undefined,
        removed: props.prep && props.prep.kind === 'file' && props.prep.lines ? 0 : undefined,
        dur: 0,
        at: props.runningTool.at || Date.now(),
        running: true,
      }
      const last = out[out.length - 1]
      if (last && last.kind === 'ops') {
        last.rows.push(r)
        last.summary = summarize(last.rows)
        last.active = true
      } else {
        out.push({ kind: 'ops', rows: [r], summary: summarize([r]), active: true })
      }
    }
  } else if (
    props.streaming &&
    !props.runningTool &&
    rowSegs.value.length &&
    !thinkLive.value &&
    (props.thinking || cleanNote.value === '正在思考')
  ) {
    // 工具轮次之间的实时思考（Kimi 式「思考中… Ns」行）：只在置顶块/状态行都没在说的间隙出现。
    // 首轮思考由 AutoClaw 式状态行独占，正文出来后置顶块接管——同一时刻只在一处说「正在想」。
    const r: OpsRow = {
      kind: '思考',
      verb: '',
      target: '思考中',
      label: '思考中',
      meta: '',
      dur: Math.max(1, props.reasoningSec || 1),
      at: Date.now(),
      // 运行中的思考行也可下拉：segText 跟随实时思考链增长，展开就能看到此刻的完整输出
      segText: props.reasoning || '',
      running: true,
    }
    const last = out[out.length - 1]
    if (last && last.kind === 'ops') {
      last.rows.push(r)
      last.summary = summarize(last.rows)
      last.active = true
    } else {
      out.push({ kind: 'ops', rows: [r], summary: summarize([r]), active: true })
    }
  }
  // 结束态：过程记录在上、完整正文作为唯一文本块最后输出（不再被旧 tl 偏移切碎夹进过程行）
  if (!props.streaming && rows.length) {
    const outFinal: MsgBlock[] = [{ kind: 'ops', rows, summary: summarize(rows) }]
    const rawBase = humanize(stripFakeToolText(raw))
    const rawClean = rawBase
    const rawShow = rawClean.trim() ? rawClean : rawBase
    if (rawShow.trim()) outFinal.push({ kind: 'text', html: renderChunk(raw, '0:end'), raw })
    return outFinal
  }
  return out
})

/* ===== 过程折叠（WorkBuddy 式）=====
   一个大折叠行装下所有工具/思考；展开后是扁平小点，不再套 step / ops 两层。
   开合状态只由用户决定，避免内容来回收放；正文永远在折叠行外面。 */
const wfAggOpen = ref(false)
function onWfAggToggle(e: Event) {
  wfAggOpen.value = (e.target as HTMLDetailsElement).open
}
type OpsBlock = Extract<MsgBlock, { kind: 'ops' }>
type TextBlock = Extract<MsgBlock, { kind: 'text' }>
const opsBlocks = computed<OpsBlock[]>(() => blocks.value.filter((b): b is OpsBlock => b.kind === 'ops'))
const textBlocks = computed<TextBlock[]>(() => blocks.value.filter((b): b is TextBlock => b.kind === 'text'))

/* 展开后的扁平小点：同一动作反复出现 ≥3 次（轮询类工具）合并成一行 ×N；
   相邻同动作同目标也合并，避免交替刷屏几十行。 */
const flatRows = computed<OpsRow[]>(() => {
  const all = opsBlocks.value.flatMap((b) => b.rows)
  const keyOf = (r: OpsRow) => `${r.kind}|${r.verb}|${r.target}`
  const freq = new Map<string, number>()
  for (const r of all) freq.set(keyOf(r), (freq.get(keyOf(r)) || 0) + 1)
  const out: OpsRow[] = []
  for (const r of all) {
    // 命令不做同标签合并，保留每条输出；连续命令交给 groupConsecutiveCommands
    if (r.kind === '命令' || r.ok === false) { out.push({ ...r }); continue }
    const k = keyOf(r)
    if ((freq.get(k) || 0) >= 3) {
      const hit = out.find((x) => keyOf(x) === k)
      if (hit) {
        hit.count = (hit.count || 1) + 1
        hit.dur += r.dur || 0
        continue
      }
      out.push({ ...r, count: 1 })
      continue
    }
    const last = out[out.length - 1]
    if (last && !last.running && !r.running && keyOf(last) === k) {
      last.count = (last.count || 1) + 1
      last.dur += r.dur || 0
      continue
    }
    out.push({ ...r })
  }
  return groupConsecutiveCommands(out)
})

const MOBILE_OPS_WINDOW = 50
const expandAllFlatRows = ref(false)
const visibleFlatRows = computed(() => windowToolRows(flatRows.value, MOBILE_OPS_WINDOW, expandAllFlatRows.value).rows)
const hiddenFlatRowCount = computed(() => windowToolRows(flatRows.value, MOBILE_OPS_WINDOW, expandAllFlatRows.value).hidden)
const flatRowKeysCache = new WeakMap<OpsRow[], Map<OpsRow, string>>()
function opRowKey(row: OpsRow): string {
  const list = flatRows.value
  let m = flatRowKeysCache.get(list)
  if (!m) { m = buildOpRowKeys(list); flatRowKeysCache.set(list, m) }
  return m.get(row) || ''
}
function toggleAllFlatRows(): void {
  expandAllFlatRows.value = !expandAllFlatRows.value
}

function cmdItemFailed(r: { ok?: boolean; exit?: number }): boolean {
  return isCommandFailed(r)
}
function cmdSubText(c: OpsRow): string {
  return cleanCommandText(c.cmd || c.target || c.label)
}
function cmdSubExit(c: OpsRow): string {
  if (c.exit != null) return `退出码 ${c.exit}`
  return c.meta || (c.ok === false ? '失败' : '')
}

/* 折叠行摘要：过程行的分类计数 + 总时长 */
const stepAgg = computed(() => {
  const rows = opsBlocks.value.flatMap((b) => b.rows)
  const counts = new Map<string, number>()
  let dur = 0
  let failed = 0
  for (const r of rows) {
    counts.set(r.kind, (counts.get(r.kind) || 0) + 1)
    dur += r.dur || 0
    if (r.ok === false && !r.warn) failed++
  }
  const parts = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k} ${v}`).join(' · ')
  return { parts, dur, failed, active: opsBlocks.value.some((b) => b.active) }
})
const cleanNote = computed(() => (props.note || '').replace(/[…]+$/, '').trim())

/* ===== 实时状态行（AutoClaw 式）：亮字标签 + 输出预览暗字，长文向左滚动、亮带左→右扫过 =====
   思考期间它是唯一的「正在思考」指示：置顶思考块此间隐藏（结束时以「思考过程 · Ns」出现），
   时间线也不再重复亮行——同一时刻只在一处说「正在想」。 */
const thinkLive = computed(
  () =>
    props.streaming &&
    !hasText.value &&
    !props.runningTool &&
    !props.editRunning &&
    (props.thinking || cleanNote.value === '正在思考' || (!!props.reasoning && !props.reasoningDur)),
)
/* 正文停顿检测：工具执行/思考期间没有新字进来时，正文下方出轻量状态行。
   阈值 4.5s：思考型模型正文段落之间会穿插几秒的 reasoning，1.5s 就切状态行
   会让正文看起来「断掉又跑去思考」——短间隙保留呼吸光标即可（与桌面端同步改）。 */
const lastTextAt = ref(Date.now())
const nowTick = ref(Date.now())
watch(() => props.content, () => { lastTextAt.value = Date.now() })
const bodyClock = window.setInterval(() => { nowTick.value = Date.now() }, 500)
onUnmounted(() => window.clearInterval(bodyClock))
const textPaused = computed(
  () => props.streaming && (!!props.runningTool || !!props.editRunning || nowTick.value - lastTextAt.value > 4500),
)
const wlLabel = computed(() => {
  const note = cleanNote.value
  if (note && note !== '正在思考') return note
  if (thinkLive.value || textPaused.value) {
    return props.reasoningSec > 0 ? `正在思考 · ${props.reasoningSec}s` : '正在思考'
  }
  return note || '正在思考'
})
/** 思考预览：思考链尾部一行（跟 AutoClaw 状态行一样滚动着看） */
const wlPreview = computed(() => {
  if (!thinkLive.value || !props.reasoning) return ''
  const tail = props.reasoning.slice(-110)
  const nl = tail.indexOf('\n')
  return (nl >= 0 ? tail.slice(nl + 1) : tail).replace(/\s+/g, ' ').trim()
})
/* 溢出测量：超出多少就左滚多少（写进 --wl-shift，keyframes 首尾停留循环）。
   预览在流式增长，节流重算，动画里的 var() 会实时取新值 */
const wlDetail = ref<HTMLElement | null>(null)
const wlShift = ref(0)
let wlMeasureTimer: ReturnType<typeof setTimeout> | null = null
function wlMeasure() {
  const el = wlDetail.value
  const inner = el?.firstElementChild as HTMLElement | null
  if (!el || !inner) return
  const over = inner.scrollWidth - el.clientWidth
  wlShift.value = over > 6 ? -(over + 14) : 0
}
watch(wlPreview, () => {
  if (wlMeasureTimer) clearTimeout(wlMeasureTimer)
  wlMeasureTimer = setTimeout(wlMeasure, 240)
})
/* 点开状态行 → 下拉显示完整实时输出（AutoClaw 的思考折叠），流式增长时自动贴底 */
const wlOpen = ref(false)
const wlBody = ref<HTMLElement | null>(null)
const wlBodyLines = computed(() =>
  (props.reasoning || '')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !/^(thinking|thought|思考)$/i.test(s)),
)
// 与桌面一致：只取尾部 80 行放进单个 .tt-pre，长思考不堆上千个 div 节点
const wlTailText = computed(() => wlBodyLines.value.slice(-80).join('\n'))
function wlScrollBody(force = false) {
  pinThinkBox(wlBody.value, force)
}
function onWlToggle(e: Event) {
  wlOpen.value = (e.target as HTMLDetailsElement).open
  if (wlOpen.value) nextTick(() => wlScrollBody(true))
}
watch(wlBodyLines, () => {
  if (wlOpen.value) nextTick(() => wlScrollBody(false))
})

/**
 * 这一行是否"正在处理中"。统一驱动高亮 chip + "处理中"跳动点：
 *  - 工具正在执行（runningTool 行带了 running）
 *  - 图片刚发、正文还没出来 → 正在看图；正文一出自动转回"已查看"
 *  - 实时思考行也打了 running 标记，走第一条
 */
function rowDoing(row: OpsRow): boolean {
  if (!props.streaming) return false
  if (row.running) return true
  // 图片刚发、正文还没出来 → 正在看图；正文一出自动转回「已查看」
  if (row.kind === '图像' && !hasText.value) return true
  return false
}

/* 状态行只在「没有其它地方在说同一件事」时出现：
   1) 工具运行行/时间线已经说了 → 不重复；
   2) 置顶思考块已经在说「思考中…」→ 不重复；
   3) 正文已经出来 → 状态行收起，别在正文下面再挂一条。
   WorkBuddy 截图里也只有一条聚合状态，不会每件事都单独说一篇。 */
const showWorkLive = computed(() => {
  // 正文停顿（工具/思考/首字未出）时只显示这行轻量状态，不让半截正文看起来卡死
  if (!(props.streaming && (textPaused.value || !hasText.value))) return false
  return !!(wlLabel.value || wlPreview.value)
})

/* ===== 长文件写入的实时预览 =====
   模型生成 ws_write_file 的 content 参数时，内容一段段流过来，可能持续几十秒。
   把已生成的部分实时滚出来，文件肉眼可见地长出来（行数/字数/速度同时在跳）。 */




/* 工具种类 → 线性图标（24 viewBox，13px 渲染）；思考用置顶思考块同款灯泡 */
const KIND_ICON: Record<string, string> = {
  思考: 'M12 3a6 6 0 0 0-3.6 10.8c.5.4.8 1 .8 1.6V17h5.6v-1.6c0-.6.3-1.2.8-1.6A6 6 0 0 0 12 3z M10 20h4',
  过程: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  修改: 'M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  命令: 'M4 17l6-5-6-5 M12 19h8',
  查阅: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M21 21l-4.3-4.3',
  图像: 'M3 5h18v14H3z M9 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z M4.5 17l4.5-4 3.5 3 3-2.5 4 3.5',
  生成: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M9 10h.01 M21 15l-5-5-9 9',
  MCP: 'M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z',
  执行: 'M13 2L4 14h6l-1 8 9-12h-6l1-8z',
}
function kindIcon(kind: string) {
  return KIND_ICON[kind] || KIND_ICON['执行']
}

/** 工具活动拆成「动作 + 目标 + 尾部说明」，目标用链接蓝等宽字，贴近参考图的执行日志 */
const ACT_PREFIXES = [
  '已查看',
  '已读取网页',
  '已读取图片',
  '已创建提醒',
  '任务清单已更新',
  '已读取',
  '已写入',
  '已修改',
  '已编辑',
  '已列出',
  '已执行',
  '已搜索',
  '已记住',
  '找到',
]
function actParts(label: string) {
  const s = label || ''
  for (const p of ACT_PREFIXES) {
    if (!s.startsWith(p)) continue
    let rest = s.slice(p.length).trim()
    let tail = ''
    const m = /^(.*?)（(.+)）$/.exec(rest)
    if (m) {
      rest = m[1].trim()
      tail = m[2]
    } else {
      // 「已编辑 a.ts，但有语法错误」：把「，但…」拆到尾部说明，不并进文件名
      const b = /^(.*?)，但(.+)$/.exec(rest)
      if (b) {
        rest = b[1].trim()
        tail = b[2]
      }
    }
    return { verb: p, target: rest, tail }
  }
  return { verb: '', target: s, tail: '' }
}

/** WorkBuddy 式动作文案：改文件叫「修改」、跑命令叫「运行命令」、列计划叫「整理计划」 */
function displayVerb(kind: string, verb: string, doing = false) {
  if (kind === '图像') return doing ? '正在查看' : '已查看'
  if (kind === '清单') return '整理计划'
  if (kind === '命令') return '运行命令'
  if (kind === '修改') return '修改'
  return verb
}

/** 文件变更统计（有写入才有）：N 个文件 +A -B */
const wsStats = computed(() => {
  const written = (props.wsFiles || []).filter((f) => f.written)
  if (!written.length) return null
  return {
    n: written.length,
    added: written.reduce((s, f) => s + (f.added || 0), 0),
    removed: written.reduce((s, f) => s + (f.removed || 0), 0),
  }
})
const menu = ref(false)
const pressing = ref(false)
let holdTimer: ReturnType<typeof setTimeout> | null = null
let closeHandler: ((e: Event) => void) | null = null
let startX = 0
let startY = 0

function openMenu() {
  menu.value = true
  pressing.value = false
  closeHandler = (ev: Event) => {
    if (!(ev.target as HTMLElement)?.closest?.('.msg-menu')) {
      menu.value = false
      if (closeHandler) window.removeEventListener('pointerdown', closeHandler)
    }
  }
  setTimeout(() => {
    if (closeHandler) window.addEventListener('pointerdown', closeHandler)
  }, 0)
}

function onDown(e: PointerEvent) {
  startX = e.clientX
  startY = e.clientY
  pressing.value = true
  if (holdTimer) clearTimeout(holdTimer)
  holdTimer = setTimeout(() => {
    // 长按成立：给一下震动反馈（支持的设备）
    navigator.vibrate?.(8)
    openMenu()
  }, 480)
}

/** 手指一移动就取消长按——否则滚屏时会在半路弹出菜单 */
function onMove(e: PointerEvent) {
  if (!pressing.value) return
  if (Math.abs(e.clientX - startX) > 8 || Math.abs(e.clientY - startY) > 8) {
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    pressing.value = false
  }
}

function onUp() {
  if (holdTimer) clearTimeout(holdTimer)
  holdTimer = null
  pressing.value = false
}
onUnmounted(() => {
  if (holdTimer) clearTimeout(holdTimer)
  if (closeHandler) window.removeEventListener('pointerdown', closeHandler)
  document.removeEventListener('pointerdown', onDocDown, true)
  if (wlMeasureTimer) clearTimeout(wlMeasureTimer)
})

async function copy() {
  menu.value = false
  try {
    await navigator.clipboard.writeText(props.content)
    toast('已复制')
  } catch {
    toast('复制失败')
  }
}

async function shareIt() {
  menu.value = false
  try {
    if (navigator.share) {
      await navigator.share({ text: props.content })
    } else {
      await navigator.clipboard.writeText(props.content)
      toast('此设备不支持分享面板，已复制全文')
    }
  } catch {
    /* 用户取消分享不算错误 */
  }
}

function speakIt() {
  menu.value = false
  speak(props.content)
}

function edit() {
  menu.value = false
  if (typeof props.index === 'number') emit('edit', props.index, props.content, props.images)
}

function forkHere() { emit('fork') }
function rewind() {
  if (typeof props.index === 'number') emit('rewind', props.index)
}
function regen() {
  menu.value = false
  emit('regenerate')
}

function continueGen() {
  menu.value = false
  emit('continue')
}

/* 工作区文件条目：点行 → 右面板「本轮改动」diff 视图（Kimi Code 式）；
   行尾小图标 → 全屏代码阅读器看当前完整文件 */
function openWsFile(path: string) {
  const ws = activeConv()?.ws
  if (!ws) {
    toast('这个对话没有绑定工作区')
    return
  }
  const entry = (props.wsFiles || []).find((f) => f.path === path)
  ;(ui as any).changeView = {
    wsId: ws,
    path,
    diff: entry?.diff || [],
    added: entry?.added,
    removed: entry?.removed,
    truncated: entry?.diffTruncated,
  }
  setPanelTab('changes')
}

/* ---------------- Artifacts 预览（HTML 代码块渲染） ---------------- */

/* 可视化卡片清洗：剥掉脚本/事件/外链，只留展示标签与样式属性。 */
function cleanWidget(code: string): string {
  const s = String(code || '')
  const box = document.createElement('div')
  box.innerHTML = s
  const ALLOW = new Set(['SVG','G','RECT','CIRCLE','ELLIPSE','LINE','POLYLINE','POLYGON','PATH','TEXT','TSpan','DEFS','MARKER','TITLE','DESC','BR','STRONG','EM','CODE','PRE','DIV','SPAN','P','UL','OL','LI','TABLE','THEAD','TBODY','TR','TD','TH','H1','H2','H3','H4','B','I','SMALL','SECTION','ARTICLE'])
  const BAD_ATTR = /^(on|href$|xlink:href$|src$|formaction|srcdoc)/i
  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      const tag = child.tagName.toUpperCase()
      if (!ALLOW.has(tag)) { child.remove(); continue }
      for (const a of Array.from(child.attributes)) {
        if (BAD_ATTR.test(a.name) || /javascript:|data:/i.test(a.value)) child.removeAttribute(a.name)
      }
      if (tag === 'STYLE') { child.remove(); continue }
      walk(child)
    }
  }
  walk(box)
  box.querySelectorAll('script,iframe,object,embed,style,link,meta,base,form,input,button,a').forEach((n) => n.remove())
  return box.innerHTML
}

/* 交互卡片判定：含内联 <script>/<style> 或事件属性的 widget 走沙箱 iframe，
   才能点按钮、播动画；纯静态 SVG/HTML 仍走 cleanWidget 跟随宿主主题、文字可选中。 */
function isInteractiveWidget(code: string): boolean {
  return /<script[\s>]|<style[\s>]|\son[a-z]+\s*=/i.test(String(code || ''))
}
/* 沙箱 iframe 文档：sandbox="allow-scripts"（无 allow-same-origin），脚本跑在 opaque origin，
   碰不到宿主 DOM/Cookie；用 postMessage 上报高度贴合内容。 */
function readWidgetTheme() {
  const root = document.documentElement
  const mode: 'light' | 'dark' = root.dataset.theme === 'light' ? 'light' : 'dark'
  const bg = (getComputedStyle(root).getPropertyValue('--bg') || '').trim() || (mode === 'light' ? '#ffffff' : '#181818')
  return { mode, bg }
}
const widgetTheme = ref(readWidgetTheme())
let widgetThemeObs: MutationObserver | null = null
onMounted(() => {
  widgetTheme.value = readWidgetTheme()
  widgetThemeObs = new MutationObserver(() => { widgetTheme.value = readWidgetTheme() })
  widgetThemeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
})
onUnmounted(() => {
  widgetThemeObs?.disconnect()
  widgetThemeObs = null
})
const widgetDocCache = new Map<string, string>()
function widgetSrcDoc(code: string): string {
  const { mode, bg } = widgetTheme.value
  const key = `${mode}|${bg}|${code}`
  const cached = widgetDocCache.get(key)
  if (cached) return cached
  let doc = String(code || '')
  const bridge = `<script>(function(){var last=0,obs=false;function p(){try{var b=document.body;if(!b)return;var rect=b.getBoundingClientRect();var h=Math.ceil(Math.max(b.scrollHeight,rect.height))+4;if(h>0&&Math.abs(h-last)>1){last=h;parent.postMessage({__aivoice_wg_h:h},'*')}}catch(e){}}function r(){if(!obs&&window.ResizeObserver&&document.body){obs=true;new ResizeObserver(p).observe(document.body)}}function start(){r();p()}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);else start();window.addEventListener('load',p);setTimeout(p,80);setTimeout(p,400);setTimeout(p,1000)})();<\/script>`
  const baseCss = `<style>:root{color-scheme:${mode}}html,body{margin:0!important;padding:0!important;background:${bg}!important;background-color:${bg}!important;min-height:0!important;height:auto!important;overflow-x:hidden;color-scheme:${mode}}</style>`
  if (/<\/head>/i.test(doc)) doc = doc.replace(/<\/head>/i, baseCss + '</head>')
  else if (/<body[^>]*>/i.test(doc)) doc = doc.replace(/<body[^>]*>/i, (m) => m + baseCss)
  else doc = baseCss + doc
  const fullDoc = /<\/body>/i.test(doc) ? doc.replace(/<\/body>/i, bridge + '</body>') : doc + bridge
  if (widgetDocCache.size > 40) widgetDocCache.clear()
  widgetDocCache.set(key, fullDoc)
  return fullDoc
}
/* 高度上报直接设 DOM 高度：既能作用于 props.widgets 的 iframe，也能作用于
   从 ```html 代码块挂载的内联卡片，且不触发 Vue 重渲染打断卡片交互。 */
function onWidgetMessage(e: MessageEvent) {
  const d = e.data
  if (!d || typeof d.__aivoice_wg_h !== 'number') return
  const frames = Array.from(document.querySelectorAll<HTMLIFrameElement>('iframe.wd-frame'))
  const idx = frames.findIndex((f) => f.contentWindow === e.source)
  if (idx < 0) return
  frames[idx].style.height = Math.max(80, Math.min(2000, d.__aivoice_wg_h)) + 'px'
}
/* 把 md.ts 预留的 .inline-widget-slot 挂载成 sandbox iframe 交互卡片：
   模型不走 show_widget、直接吐 ```html 代码块时，也能在对话里点着看效果（WorkBuddy 式）。 */
function mountInlineWidgets() {
  if (props.streaming) return
  const slots = assistantEl.value?.querySelectorAll<HTMLElement>('.inline-widget-slot')
  slots?.forEach((slot) => {
    if (slot.dataset.mounted) return
    const code = slot.dataset.widgetCode || ''
    if (!code) return
    slot.dataset.mounted = '1'
    const frame = document.createElement('iframe')
    frame.className = 'wd-frame'
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.srcdoc = widgetSrcDoc(code)
    slot.appendChild(frame)
  })
}
onMounted(() => {
  window.addEventListener('message', onWidgetMessage)
  mountInlineWidgets()
})
onUnmounted(() => window.removeEventListener('message', onWidgetMessage))


const htmlBlocks = computed(() =>
  extractCodeBlocks(cleanContent.value || '').filter(
    (b) => b.lang.toLowerCase() === 'html' || /<html[\s>]|<!doctype/i.test(b.code),
  ),
)
const previewing = ref(false)
const previewIdx = ref(0)
const previewSrc = ref('')
const refreshKey = ref(0)
let previewTimer: ReturnType<typeof setTimeout> | null = null

function openPreview() {
  previewIdx.value = 0
  previewSrc.value = htmlBlocks.value[0]?.code || ''
  refreshKey.value++
  previewing.value = true
}

function switchBlock(i: number) {
  previewIdx.value = i
  previewSrc.value = htmlBlocks.value[i]?.code || ''
  refreshKey.value++
}

function refreshPreview() {
  previewSrc.value = htmlBlocks.value[previewIdx.value]?.code || ''
  refreshKey.value++
}

function closePreview() {
  previewing.value = false
}

watch(
  () => props.content,
  () => {
    if (!previewing.value) return
    if (previewTimer) clearTimeout(previewTimer)
    // 生成中节流刷新，避免 iframe 每帧重载闪烁
    previewTimer = setTimeout(() => {
      previewSrc.value = htmlBlocks.value[previewIdx.value]?.code || ''
    }, 900)
  },
)

/* ---------------- 版本切换器（多版本回答，回答下方 ‹ n/m ›，GPT 式） ---------------- */
/* 文件变更卡：超过 3 个折叠 */
const showAllFiles = ref(false)
/* 汇总计数：优先用写入统计；没有（纯读取）就显示读取数、隐藏计数区 */
const writtenCount = computed(() => (props.wsFiles || []).filter((f) => f.written).length)
const anyCounts = computed(() =>
  (props.wsFiles || []).some((f) => f.written && (f.added != null || f.removed != null)),
)
/* 汇总小条：绿(增)/红(删)占比 */
const barAddPct = computed(() => {
  const t = (wsStats.value?.added || 0) + (wsStats.value?.removed || 0)
  return t ? Math.round(((wsStats.value?.added || 0) / t) * 100) : 0
})
const barRemPct = computed(() => 100 - barAddPct.value)
function baseName(p: string) {
  const parts = (p || '').split(/[\/]/)
  return parts[parts.length - 1] || p
}
function dirName(p: string) {
  const parts = (p || '').split(/[\/]/)
  return parts.slice(0, -1).join('/')
}
const railExpanded = ref(false)

function toggleRail() {
  railExpanded.value = !railExpanded.value
  if (railExpanded.value) navigator.vibrate?.(8)
}

function pickBranch(idx: number) {
  railExpanded.value = false
  navigator.vibrate?.(8)
  emit('switchBranch', idx)
}

function onDocDown(e: PointerEvent) {
  if (!(e.target as HTMLElement | null)?.closest?.('.ver-wrap')) railExpanded.value = false
}

watch(railExpanded, (v) => {
  if (v) document.addEventListener('pointerdown', onDocDown, true)
  else document.removeEventListener('pointerdown', onDocDown, true)
})

const sourcesHtml = computed(() => {
  if (props.streaming) return ''
  const list = props.sources || []
  if (!list.length) return ''
  const items = list
    .map(
      (s) =>
        `<li><b>[${s.index}]</b><span><a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(
          s.title,
        )}</a><span class="meta">${escapeHtml([s.site, s.date].filter(Boolean).join(' · '))}</span></span></li>`,
    )
    .join('')
  return `<details class="sources"><summary>引用 ${list.length} 篇资料</summary><ol>${items}</ol></details>`
})

/* ---------------- 用量与费用（回答下方的小字） ---------------- */
function fmtTok(n?: number) {
  const v = Number(n || 0)
  return v >= 1000 ? (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(v)
}
function fmtCost(c: number) {
  return c >= 1 ? c.toFixed(2) : c >= 0.01 ? c.toFixed(3) : c.toFixed(4)
}
const usageTitle = computed(() => {
  const u = props.usage
  if (!u) return ''
  const parts = [u.model ? `模型 ${u.model}` : '', u.cached ? `缓存命中 ${u.cached} tokens` : '', u.price_source ? `单价来源：${u.price_source}` : '']
  return parts.filter(Boolean).join(' · ')
})
</script>

<template>
  <div
    v-if="role === 'user'"
    class="msg user"
    :class="{ pressing }"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @pointerleave="onUp"
    @contextmenu.prevent="openMenu"
  >
    <div class="bubble">
      <div v-if="skill" class="skill-ref">📘 使用了技能：{{ skill }}</div>
      <div v-if="files && files.length" class="file-chips">
        <span v-for="(f, i) in files" :key="i" class="file-chip">
          <span class="fb" :style="{ color: fileBadge(f.name).c, background: `color-mix(in srgb, ${fileBadge(f.name).c} 18%, transparent)` }">{{ fileBadge(f.name).t }}</span>
          {{ f.name }}
        </span>
      </div>
      <div v-if="images && images.length" class="ub-imgs">
        <img v-for="(u, i) in images" :key="i" :src="u" alt="点击放大" class="zoomable" @click="openImgPreview(u, $event)" />
      </div>
      <template v-if="content">{{ content }}</template>
    </div>
    <div v-if="menu" class="msg-menu user-menu">
      <button @click="edit">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
        编辑并重发
      </button>
      <button @click="copy">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
        复制
      </button>
    </div>
  </div>

  <div
    v-else
    class="msg assistant"
    :class="{ pressing }"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @pointerleave="onUp"
    @contextmenu.prevent="openMenu"
  >
    <div class="assistant-body" ref="assistantEl">
      <!-- 交错时间线：文本段与操作流水按发生顺序交替；操作逐行展示，可展开看详情 -->
      <!-- 过程：一个大折叠行（默认收起），点开是扁平小点；正文在折叠行外面，永远可见 -->
      <details v-if="opsBlocks.length" class="wf-agg" :open="wfAggOpen" @toggle="onWfAggToggle">
        <summary class="wf-agg-sum">
          <span>过程</span>
          <span v-if="stepAgg.parts" class="wf-agg-parts">· {{ stepAgg.parts }}</span>
          <span v-if="stepAgg.failed" class="wf-agg-fail">· {{ stepAgg.failed }} 项失败</span>
          <span v-if="stepAgg.dur" class="wf-agg-dur">· {{ fmtDur(stepAgg.dur) }}</span>
          <span v-if="streaming && stepAgg.active" class="wf-agg-live">进行中</span>
          <svg class="wf-agg-chev" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
        </summary>
        <div v-if="wfAggOpen" class="wf-agg-body">
          <button
            v-if="flatRows.length > MOBILE_OPS_WINDOW"
            type="button"
            class="op-earlier-btn"
            @click="toggleAllFlatRows"
          >{{ hiddenFlatRowCount > 0 ? `显示更早 ${hiddenFlatRowCount} 条操作（已折叠）` : '收起较早的操作' }}</button>
          <details
            v-for="row in visibleFlatRows"
            :key="opRowKey(row)"
            v-bind="rowOpenAttr(row)"
            class="op-row"
            :class="[
              `k-${row.kind}`,
              {
                think: row.kind === '思考',
                fail: row.ok === false && !row.warn && !row.commandGroup?.length,
                warn: row.warn === true,
                'cmd-group-row': !!row.commandGroup?.length,
                'no-detail': !hasDetail(row),
                live: streaming && row === flatRows[flatRows.length - 1],
                doing: rowDoing(row),
              },
            ]"
            @toggle="onThinkDetailToggle($event, opRowKey(row))"
          >
              <summary @click="!hasDetail(row) && $event.preventDefault()">
                <span class="act-ico" aria-hidden="true">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path :d="kindIcon(row.kind)" /></svg>
                </span>
                <span v-if="row.commandGroup?.length" class="op-verb">运行了 {{ row.commandGroup.length }} 条命令</span>
                <span v-else-if="displayVerb(row.kind, row.verb, rowDoing(row))" class="op-verb">{{ displayVerb(row.kind, row.verb, rowDoing(row)) }}</span>
                <span v-if="!row.commandGroup?.length" class="op-target" :class="{ 'st-shimmer': rowDoing(row) }" :title="row.target">{{ row.target }}</span>
                <span v-if="!row.commandGroup?.length && row.kind !== '修改' && row.count && row.count > 1" class="op-count">×{{ row.count }}</span>
                <span v-if="row.running ? (row.added != null || row.removed != null) : (!!row.added || !!row.removed)" class="op-diff"><i v-if="row.running || row.added" class="d-add">+{{ row.added || 0 }}</i><i v-if="row.running || row.removed" class="d-rem">-{{ row.removed || 0 }}</i></span>
                <span v-if="row.meta && !row.warn && !(row.ok === false && row.kind === '修改')" class="op-meta">· {{ row.meta }}</span>
                <span v-if="row.commandGroup?.length && commandGroupFailCount(row)" class="op-meta cg-fail-meta">· {{ commandGroupFailCount(row) }} 条失败</span>
                <span v-if="rowDoing(row)" class="op-doing" aria-hidden="true"><i></i></span>
                <span v-if="rowDoing(row)" class="op-dur">· {{ fmtDur(runSecs(row)) }}</span>
                <span v-else-if="row.kind !== '图像'" class="op-dur">· {{ fmtDur(row.dur) }}</span>
                <span v-if="row.retries" class="op-retry-chip" title="语法检查未通过，后续写入已修复">重试 {{ row.retries }} 次</span>
                <svg v-if="hasDetail(row)" class="op-chev" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
                <span v-if="row.ok === false && !row.warn && !row.commandGroup?.length" class="op-status err" :title="row.meta || '失败'" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></span>
                <span v-else-if="row.warn" class="op-status warn" :title="row.meta" aria-hidden="true"><i></i></span>
              </summary>
              <!-- 命令组：点开先出 N 条命令清单（各自默认收起），再点某一条才展开它的命令/输出卡 -->
              <div v-if="row.commandGroup && row.commandGroup.length && isRowBodyMounted(row, opRowKey(row))" class="cg-group-detail">
                <details
                  v-for="(c, ci) in row.commandGroup"
                  :key="(c.at || 0) + ':' + ci"
                  class="cg-item"
                  :class="{ fail: cmdItemFailed(c) }"
                  @toggle="onCgToggle($event, cgItemKey(row, c, ci))"
                >
                  <summary class="cg-item-sum">
                    <span class="cg-item-prompt" aria-hidden="true">›</span>
                    <span class="cg-item-cmd" :title="cmdSubText(c)">{{ cmdSubText(c) }}</span>
                    <span v-if="cmdSubExit(c)" class="cg-item-exit">{{ cmdSubExit(c) }}</span>
                    <span v-if="cmdItemFailed(c)" class="op-status err" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></span>
                    <svg class="cg-item-chev" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
                  </summary>
                  <div class="cg-item-body">
                    <CommandCard v-if="isCgActive(cgItemKey(row, c, ci))" :cmd="c.cmd || c.target" :out="c.out" :ok="!cmdItemFailed(c)" />
                  </div>
                </details>
              </div>
              <div v-else-if="hasDetail(row) && isRowBodyMounted(row, opRowKey(row))" class="op-detail" @scroll.passive="onThinkBoxScroll" @wheel.passive="onThinkBoxWheel">
                <template v-if="row.images && row.images.length">
                  <div class="od-imgs">
                    <img v-for="(u, ii) in row.images" :key="ii" :src="withToken(u)" :alt="row.target || '工具图片'" title="点击放大" @click.stop="openImgPreview(withToken(u), $event)" />
                  </div>
                </template>
                <template v-else-if="row.kind === '进展'">
                  <div v-for="(ln, li) in thinkSegLines(row)" :key="li" class="progress-line">{{ ln }}</div>
                </template>
                <template v-else-if="row.running && prep && prep.tail && prep.kind === 'cmd'">
                  <div class="ac-diff">
                    <div class="ac-diff-head">
                      <span class="ac-path">命令</span>
                    </div>
                    <PrepStreamBody :tail="prep.tail" :chars="prep.chars" field-key="cmd" :max-lines="14" />
                  </div>
                </template>
                <template v-else-if="row.kind === '命令'">
                  <CommandCard :cmd="row.cmd || row.target" :out="row.out" :ok="!cmdItemFailed(row)" />
                </template>
                <template v-else-if="row.detail">
                  <ToolDetail :detail="row.detail" />
                </template>
                <template v-else-if="row.ok === false && row.meta">
                  <div class="od-err">{{ row.meta }}</div>
                </template>
                <template v-else-if="row.running && prep && prep.tail && prep.kind !== 'cmd'">
                  <div class="ac-diff">
                    <div class="ac-diff-head">
                      <span class="ac-path" :title="prep.path || '新文件'">{{ prep.path || '新文件' }}</span>
                      <span v-if="prep.editIndex && prep.editIndex > 1" class="op-meta">· 第 {{ prep.editIndex }} 处</span>
                      <span v-if="prep.field === 'old'" class="op-meta">· 正在读取原文</span>
                      <span v-else class="op-diff"><i class="d-add">+{{ prep.lines || 0 }}</i><i class="d-rem">-0</i></span>
                    </div>
                    <PrepStreamBody :tail="prep.tail" :chars="prep.chars" :field-key="`${prep.path || ''}|${prep.field || ''}|${prep.editIndex || 0}`" :max-lines="14" />
                  </div>
                </template>
                <template v-else-if="row.kind === '修改' && row.diff && row.diff.length">
                  <div class="ac-diff">
                    <div class="ac-diff-head">
                      <span class="ac-path" :title="row.target"><span v-if="diffPathParts(row.target).dir" class="ac-dir">{{ diffPathParts(row.target).dir }}</span><span class="ac-file">{{ diffPathParts(row.target).file }}</span></span>
                      <span class="op-diff"><i v-if="row.added" class="d-add">+{{ row.added }}</i><i v-if="row.removed" class="d-rem">−{{ row.removed }}</i></span>
                      <button type="button" class="ac-copy" title="复制" @click.stop.prevent="copyDiffLines(row, $event)">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
                      </button>
                    </div>
                    <DiffLines
                      :lines="row.diff"
                      :full-lines="row.diffFull"
                      :truncated="row.diffTruncated"
                      :full-truncated="row.diffFullTruncated"
                      :target="row.target"
                    />
                  </div>
                </template>
                <template v-else-if="row.kind === '思考' || row.kind === '过程'">
                  <div v-for="(ln, li) in thinkSegLines(row)" :key="li" class="tt-line">{{ ln }}</div>
                </template>
                <div v-else class="od-cap">{{ row.label }}</div>
              </div>
            </details>
        </div>
      </details>

      <!-- 可视化卡片（show_widget）：放在过程步骤之后、正文之前，WorkBuddy 式位置；
           独立于正文 v-html 且 key 稳定，正文流式增长不会重建/刷新 iframe -->
      <div v-for="(wg, wi) in (props.widgets || [])" :key="'wg-' + (wg.at || wi)" class="wd-card">
        <div class="wd-head"><span class="wd-dot"></span><span class="wd-title">{{ wg.title }}</span></div>
        <iframe
          v-if="isInteractiveWidget(wg.code)"
          class="wd-frame"
          :srcdoc="widgetSrcDoc(wg.code)"
          sandbox="allow-scripts"
          referrerpolicy="no-referrer"
          scrolling="no"
        ></iframe>
        <div v-else class="wd-body" v-html="cleanWidget(wg.code)"></div>
      </div>

      <!-- 正文：始终可见（不因步骤数量、工具执行或流式暂停而折叠/消失） -->
      <template v-for="(blk, i) in textBlocks" :key="'tx' + i">
        <div v-if="blk.stream" class="md" :class="{ 'md-no-tail': !blk.stream.tailHtml }">
          <div class="md-stable" v-memo="[blk.stream.stableHtml]" v-html="blk.stream.stableHtml"></div>
          <div class="md-tail" v-html="blk.stream.tailHtml"></div>
        </div>
        <div v-else class="md" v-html="blk.html"></div>
      </template>

      <!-- AutoClaw 式实时状态行：收起 = 亮字标签 + 预览滚动扫光；点开下拉看完整实时输出 -->
      <details v-if="showWorkLive" class="work-live" @toggle="onWlToggle">
        <summary>
          <span class="act-ico wl-ico" aria-hidden="true"><DotMatrix16 :size="14" class="wl-dots" /></span>
          <span class="wl-line">
            <span class="wl-label st-shimmer">{{ wlLabel }}</span>
            <span v-if="wlPreview" ref="wlDetail" class="wl-detail" :style="{ '--wl-shift': wlShift + 'px' }">
              <span class="wl-inner st-shimmer" :class="{ 'is-scroll': wlShift < 0 }">{{ wlPreview }}</span>
            </span>
          </span>
          <svg class="wl-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
        </summary>
        <div v-if="wlOpen" ref="wlBody" class="wl-body" @scroll.passive="onThinkBoxScroll" @wheel.passive="onThinkBoxWheel">
          <div class="tt-pre">{{ wlTailText }}</div>
        </div>
      </details>

      <div v-if="images && images.length" class="ub-imgs ai-imgs">
        <img v-for="(u, i) in images" :key="i" :src="u" alt="生成的图片，点击放大" class="zoomable" @click="openImgPreview(u, $event)" />
      </div>

      <!-- AI 读/写过的工作区文件：Kimi Code 式汇总卡——点文件行在右侧面板看改动 -->
      <details v-if="wsFiles && wsFiles.length" class="ws-card" open>
        <summary>
          <span class="wc-ico" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
          </span>
          <span class="wc-t">{{ writtenCount ? `更新文件 ${writtenCount} 项改动` : `${wsFiles.length} 个文件已读取` }}</span>
          <span v-if="wsStats && anyCounts" class="wc-diff"><i v-if="wsStats.added" class="d-add">+{{ wsStats.added }}</i><i v-if="wsStats.removed" class="d-rem">-{{ wsStats.removed }}</i></span>
          <span v-if="wsStats && anyCounts" class="wc-bar" :title="`+${wsStats.added} -${wsStats.removed}`"><i class="b-add" :style="{ width: barAddPct + '%' }"></i><i class="b-rem" :style="{ width: barRemPct + '%' }"></i></span>
          <svg class="wc-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
        </summary>
        <div class="wc-body">
          <template v-for="(f, fi) in wsFiles" :key="f.path">
            <button v-if="fi < 3 || showAllFiles" class="ws-file" :title="f.path" @click="openWsFile(f.path)">
              <FileIcon :name="baseName(f.path)" :size="15" />
              <span class="wf-name">{{ baseName(f.path) }}</span>
              <span v-if="dirName(f.path)" class="wf-dir">{{ dirName(f.path) }}</span>
              <span v-if="f.written && (f.added != null || f.removed != null)" class="wf-diff">
                <i v-if="f.added" class="d-add">+{{ f.added }}</i><i v-if="f.removed" class="d-rem">-{{ f.removed }}</i>
              </span>
            </button>
          </template>
          <button v-if="wsFiles.length > 3" class="wc-more" @click="showAllFiles = !showAllFiles">{{ showAllFiles ? '收起' : `还有 ${wsFiles.length - 3} 个文件` }}</button>
        </div>
      </details>

      <div v-if="actions && hasText" class="msg-actions">
        <button v-if="htmlBlocks.length" class="pv-open" aria-label="预览" @click="openPreview">▶ 预览</button>
        <button class="speak" aria-label="朗读" @click="speakIt">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /></svg>
        </button>
        <button class="copy" aria-label="复制" @click="copy">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
        </button>
        <button class="fork" aria-label="从这条分叉" title="从当前对话分叉出新会话" @click="forkHere">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="2"/><circle cx="18" cy="12" r="2"/><circle cx="6" cy="19" r="2"/><path d="M6 7v10M8 6c6 0 8 6 8 6"/></svg>
        </button>
        <button class="rewind" aria-label="回退到这里" title="删除这条之后的消息并重新生成" @click="rewind">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /></svg>
        </button>
        <button class="regen" aria-label="重新生成" @click="regen">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 5v5h-5" /></svg>
        </button>
        <span v-if="ts" class="msg-time">{{ fmtClock(ts) }}</span>
      </div>

      <div v-if="usage && !streaming" class="usage-line" :title="usageTitle">
        <span>↑{{ fmtTok(usage.prompt) }} ↓{{ fmtTok(usage.completion) }}</span>
        <span v-if="usage.cost != null">¥{{ fmtCost(usage.cost) }}</span>
        <span v-else>未计价</span>
        <span v-if="elapsed">耗时 {{ (elapsed / 1000).toFixed(1) }}s</span>
      </div>

      <div v-if="sourcesHtml" class="src-holder" v-html="sourcesHtml"></div>

      <div v-if="error" class="err-note">
        <div>{{ error }}</div>
        <div v-if="canRetry" class="err-actions">
          <button @click.stop="regen">重试</button>
          <button v-if="canContinue" @click.stop="continueGen">继续生成</button>
        </div>
      </div>

      <div v-if="branchCount > 1" class="ver-wrap">
        <div class="ver-nav">
          <button class="ver-btn" :disabled="branchActive <= 0" aria-label="上一版本" @click.stop="pickBranch(branchActive - 1)">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
          </button>
          <button class="ver-count" aria-label="版本列表" @click.stop="toggleRail">{{ branchActive + 1 }} / {{ branchCount }}</button>
          <button class="ver-btn" :disabled="branchActive >= branchCount - 1" aria-label="下一版本" @click.stop="pickBranch(branchActive + 1)">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
          </button>
        </div>
        <Transition name="bp">
          <div v-if="railExpanded" class="branch-panel" @pointerdown.stop>
            <div class="bp-list">
              <button
                v-for="n in branchCount"
                :key="n"
                class="bp-row"
                :class="{ on: n - 1 === branchActive }"
                @click.stop="pickBranch(n - 1)"
              >
                <span class="bp-txt">{{ branchPreviews[n - 1] || '（空）' }}</span>
                <svg class="bp-arrow" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
              </button>
              <button v-if="canRegen" class="bp-row bp-regen" @click.stop="emit('regenerate'); railExpanded = false">
                <svg class="bp-arrow" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 5v5h-5" /></svg>
                <span class="bp-txt">重新生成回答</span>
              </button>
            </div>
                      </div>
        </Transition>
      </div>

    <div v-if="menu" class="msg-menu">
      <button v-if="htmlBlocks.length" @click="openPreview">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3" /><path d="M10 9l5 3-5 3z" /></svg>
        预览
      </button>
      <button @click="speakIt">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /></svg>
        朗读
      </button>
      <button @click="copy">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
        复制
      </button>
      <button @click="shareIt">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V4M8 7l4-4 4 4" /><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" /></svg>
        分享
      </button>
      <button @click="regen">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 5v5h-5" /></svg>
        重新生成
      </button>
    </div>
  </div>

  <Teleport to="body">
    <Transition name="pv">
      <div v-if="previewing" class="pv-overlay" @click.self="closePreview">
        <div class="pv-sheet">
          <div class="pv-handle"></div>
          <div class="pv-head">
            <span class="pv-t">HTML 预览</span>
            <span v-if="htmlBlocks.length > 1" class="pv-tabs">
              <button v-for="(_, i) in htmlBlocks" :key="i" :class="{ on: previewIdx === i }" @click="switchBlock(i)">{{ i + 1 }}</button>
            </span>
            <button class="pv-btn" @click="refreshPreview">刷新</button>
            <button class="pv-btn close" @click="closePreview">关闭</button>
          </div>
          <iframe v-if="previewSrc" :key="refreshKey" class="pv-frame" :srcdoc="previewSrc" sandbox="allow-scripts allow-modals allow-forms allow-popups"></iframe>
        </div>
      </div>
    </Transition>
  </Teleport>

  <Teleport to="body">
    <Transition name="img-lb" @enter="onImgLbEnter" @leave="onImgLbLeave">
      <div v-if="imgPreview" class="img-lb" @click.self="closeImgPreview">
        <img :src="imgPreview" alt="图片预览" @click.self="closeImgPreview" />
        <button class="img-lb-close" @click="closeImgPreview" title="关闭（Esc）">×</button>
      </div>
    </Transition>
  </Teleport>
  </div>
</template>

<style scoped>
/* ===== 思考过程（置顶，Kimi 式静态时长） ===== */
.think-top {
  margin: 0 0 10px;
}
.think-top summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 2px 0;
  font-size: 12px;
  color: var(--txt-faint);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.think-top summary::-webkit-details-marker {
  display: none;
}
.think-top summary:hover {
  color: var(--txt);
}
.think-top .tt-ico {
  flex: none;
  color: var(--txt-faint);
  display: inline-flex;
}
.think-top .tt-chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.15s var(--ease);
}
.think-top[open] .tt-chev {
  transform: rotate(90deg);
}
.think-top .tt-body {
  margin: 6px 0 2px;
  padding: 4px 0 4px 12px;
  border-left: 2px solid var(--line-strong);
  max-height: 260px;
  overflow-y: auto;
}
/* 思考内容：统一浅灰（置顶思考块与操作时间线里的思考行共用），不抢正文 */
.tt-line {
  font-size: 12px;
  line-height: 1.65;
  color: var(--txt-dim);
  content-visibility: auto;
  contain-intrinsic-block-size: auto 20px;
}
.tt-pre {
  margin: 0;
  font-size: 12px;
  line-height: 1.65;
  color: var(--txt-dim);
  white-space: pre-wrap;
  word-break: break-word;
}
.tt-line + .tt-line {
  margin-top: 3px;
}

/* ===== 过程汇总（WorkBuddy 式）：多步只给一行平铺文字，不用胶囊框、不逐条铺开 ===== */
.wf-agg {
  margin: 7px 0;
}
.wf-agg > summary.wf-agg-sum {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--txt-dim);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.wf-agg > summary.wf-agg-sum::-webkit-details-marker {
  display: none;
}
.wf-agg > summary.wf-agg-sum:hover {
  color: var(--txt);
}
.wf-agg-parts,
.wf-agg-dur {
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.wf-agg-fail {
  /* Kimi Code 式：失败数只是普通摘要文字，不标红 */
  color: var(--txt-dim);
}
.wf-agg-live {
  flex: none;
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 6px;
  border-radius: 8px;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.14);
}
.wf-agg-chev {
  flex: none;
  transition: transform 0.15s var(--ease);
}
.wf-agg[open] > summary.wf-agg-sum .wf-agg-chev {
  transform: rotate(180deg);
}
.wf-agg-body {
  margin: 4px 0 2px 2px;
  padding-left: 10px;
  border-left: 1px solid var(--line);
}
.wf-agg.single > summary.wf-agg-sum {
  display: none;
}
.wf-agg.single .wf-agg-body {
  margin-left: 0;
  padding-left: 0;
  border-left: 0;
}
.step {
  margin: 3px 0;
}
.step > summary.step-sum {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--txt-faint);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.step > summary.step-sum::-webkit-details-marker {
  display: none;
}
.step > summary.step-sum:hover,
.step.active > summary.step-sum {
  color: var(--txt-dim);
}
.step.answer > summary.step-sum {
  display: none;
}
.step-txt {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.step-dur {
  flex: none;
  font-variant-numeric: tabular-nums;
}
.step-chev {
  flex: none;
  transition: transform 0.15s var(--ease);
}
.step[open] > summary.step-sum .step-chev {
  transform: rotate(180deg);
}
.step-body {
  margin: 2px 0 2px 2px;
  padding-left: 8px;
  border-left: 1px solid var(--line);
}
.step.answer .step-body {
  margin-left: 0;
  padding-left: 0;
  border-left: 0;
}

/* ===== 操作流水（WorkBuddy 式：扁平一行，线性图标 + 文字 + ⌄展开箭头） =====
   不要方框/胶囊：就是一行文字，可点开看详情，正在干活的那行高亮。 */
.ops {
  margin: 7px 0 8px;
}
.ops-body {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
}
.op-row {
  border-radius: 6px;
  /* 无常态背景/边框：扁平贴在正文里 */
}
.op-row[open] {
  /* 展开后也不给整行加框，只有详情区自带底色 */
}
.op-row > summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 1px 0;
  font-size: 13px;
  letter-spacing: 0;
  font-variant-ligatures: none;
  color: var(--txt-dim);
  cursor: pointer;
  list-style: none;
  user-select: none;
  border-radius: 6px;
}
.op-row > summary::-webkit-details-marker {
  display: none;
}
.op-row > summary:hover {
  background: transparent;
  color: var(--txt);
}
.op-row .op-verb {
  flex: none;
  color: var(--txt-dim);
  font-weight: 500;
}
/* 失败/警告不改文字颜色（Kimi Code 式：整行文字保持中性，只有尾部状态图标带颜色） */
.op-row .op-status {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.op-row .op-status.err {
  color: var(--danger);
}
.op-row .op-status.warn {
  color: var(--warn, #e5c07b);
}
.op-row .op-status.warn i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
/* 恢复折叠后的重试胶囊（Kimi Code 式「重试 N 次」） */
.op-row .op-retry-chip {
  flex: none;
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  color: var(--txt-faint);
  background: rgba(var(--w-rgb), 0.06);
  white-space: nowrap;
}
/* ===== 进行中高亮：不加方框，靠「文字变蓝 + 扫光」表达在干活 =====
   覆盖：正在看图（正文未出）/ 工具执行中 / 实时思考。 */
/* ===== 运行态指示（AutoClaw 式）：行尾一枚 4px 蓝色脉冲小圆点，
   目标文字用白色系扫光（.st-shimmer），不再有蓝色 tint /「处理中」文字 / 三点跳动 */
/* ===== 运行态指示（AutoClaw 式）：行尾一枚 4px 蓝色脉冲小圆点 + 目标文字扫光，
   不再写「处理中」三个字，也不再三点跳动/行尾大脉冲 */
.op-doing {
  flex: none;
  display: inline-flex;
  align-items: center;
}
.op-doing i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: #6abcff;
  animation: doingPulse 1.6s ease-in-out infinite;
}
@keyframes doingPulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.25;
  }
}
@media (prefers-reduced-motion: reduce) {
  .op-doing i {
    animation: none;
  }
}
/* 目标文字：跟正文同一套系统字体（不用等宽），规整、清晰 */
.op-row .op-target {
  flex: none;
  max-width: 62%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: inherit;
  letter-spacing: 0;
  font-variant-ligatures: none;
  font-size: 13px;
  color: var(--txt);
  font-weight: 400;
}
/* 合并计数：同类操作压成一行的「×N」，灰底小徽章 */
.op-row .op-count {
  flex: none;
  min-width: 17px;
  padding: 0 4px;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 700;
  line-height: 15px;
  text-align: center;
  color: var(--txt-faint);
  background: rgba(var(--w-rgb), 0.07);
}
.op-row .op-meta {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
/* 修改行的 +A -R 计数（Kimi Code 式，绿/红） */
.op-row .op-diff {
  flex: none;
  display: inline-flex;
  gap: 5px;
  font-family: var(--font-mono);
  font-size: 11px;
}
.op-row .op-dur {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.op-row .op-chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.15s var(--ease);
}
.op-row[open] > summary .op-chev {
  transform: rotate(180deg);
}
.op-row .op-detail {
  position: relative;
  margin: 2px 0 6px 6px;
  padding: 6px 0 6px 22px;
}
/* Kimi Code 式竖向虚线引导线：从行首图标列下方垂下来，把展开体和对应操作行绑在一起 */
.op-row .op-detail::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 1px;
  background-image: repeating-linear-gradient(to bottom, var(--line) 0 2px, transparent 2px 4px);
}
/* 失败行展开后的原因文本（填充块、无边框） */
.od-imgs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 4px 0 8px;
}
.od-imgs img {
  display: block;
  max-width: min(100%, 560px);
  max-height: 320px;
  width: auto;
  height: auto;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: #111;
  cursor: zoom-in;
  object-fit: contain;
}
.op-row .od-err {
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(var(--w-rgb), 0.05);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--txt-dim);
  user-select: text;
  cursor: text;
}
/* 思考行的下拉详情限高滚动，长思考流不会把消息撑开 */
.op-row.think .op-detail {
  max-height: 260px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
/* 无内容的行：纯状态行，不可展开（不再展开出一句重复的话） */
.op-row.no-detail > summary {
  cursor: default;
}
.op-row.no-detail > summary:hover {
  background: transparent;
  color: var(--txt-dim);
}
/* 修改行展开的 diff 头：路径 + 计数（Kimi Code 式） */
.op-row .od-diffhead {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 5px;
  font-size: 11px;
}
.op-row .od-diffhead .od-path {
  font-family: var(--font-mono);
  color: var(--txt-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.op-row .od-cap {
  font-size: 10.5px;
  color: var(--txt-faint);
  margin-bottom: 4px;
}
/* 连续命令折叠组（手机端触控行高 ≥34px；全部默认收起，用户逐层点开） */
.op-row > summary .cg-fail-meta {
  color: var(--txt-faint);
}
.cg-group-detail {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 3px 0 8px 16px;
  padding: 3px 0 3px 10px;
  border-left: 1px solid var(--line);
  min-width: 0;
}
.cg-item {
  border-radius: 6px;
  min-width: 0;
}
.cg-item > summary.cg-item-sum {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  min-height: 34px;
  padding: 4px 4px;
  font-size: 12px;
  color: var(--txt-dim);
  cursor: pointer;
  list-style: none;
  user-select: none;
  border-radius: 6px;
}
.cg-item > summary.cg-item-sum::-webkit-details-marker {
  display: none;
}
.cg-item > summary.cg-item-sum:active {
  background: rgba(var(--w-rgb), 0.05);
}
.cg-item-prompt {
  flex: none;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--txt-faint);
}
.cg-item-cmd {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--txt);
}
.cg-item-exit {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.cg-item-chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.15s var(--ease);
}
.cg-item[open] > summary .cg-item-chev {
  transform: rotate(180deg);
}
/* Kimi Code 式：命令子项失败不改文字颜色，只尾部状态图标标红（上方 .op-status.err） */
.cg-item-body {
  margin: 2px 0 8px 4px;
  min-width: 0;
}
.op-row .progress-line {
  padding: 2px 0;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--accent);
}
.op-row .od-pre {
  margin: 0 0 6px;
  padding: 7px 10px;
  border-radius: 7px;
  background: var(--code-bg);
  border: 1px solid var(--line);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 260px;
  overflow: auto;
  color: var(--code-text);
  user-select: text;
  cursor: auto;
}
.op-row .od-diff {
  max-height: 260px;
  border: 1px solid var(--line);
  border-radius: 7px;
}

/* ===== 修改行的下拉 diff（AutoClaw 式）：卡片头 + 双行号栏 + 语法高亮，无 +/- 符号列 ===== */
.ac-diff {
  border: 1px solid var(--code-border, var(--line));
  border-radius: 10px;
  overflow: hidden;
  background: var(--code-bg-card, var(--code-bg));
}
.ac-diff-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid rgba(var(--w-rgb), 0.08);
  background: var(--code-bg-card, var(--code-bg));
  font-family: var(--font-ui);
  font-size: 13px;
  line-height: 1.5;
}
.ac-path {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-ui);
  font-size: 13px;
  font-weight: 400;
}
.ac-dir { color: var(--txt-faint); }
.ac-file { color: var(--txt); }
.ac-diff-head .op-diff {
  flex: none;
  font-family: var(--font-ui);
  font-size: 12.5px;
}
.ac-copy {
  flex: none;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  margin-top: -2px;
  margin-bottom: -2px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--txt-faint);
  cursor: pointer;
}
.ac-copy:active {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
.ac-lines {
  max-height: 320px;
  overflow: auto;
  padding: 4px 0 8px;
  /* 对齐 Kimi Code 官方 --font-mono-system：ui-monospace 优先，不强制 JetBrains Mono */
  font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, "Cascadia Mono", Consolas, monospace;
  font-size: 13px;
  font-weight: 400;
  line-height: 21px;
  letter-spacing: 0;
  font-feature-settings: "liga" 0, "calt" 0;
  font-variant-ligatures: none;
  background: var(--code-bg-card, var(--code-bg));
}
.ac-lines .dl {
  display: flex;
  align-items: stretch;
  width: max-content;
  min-width: 100%;
  min-height: 21px;
  line-height: 21px;
  white-space: pre;
}
.ac-lines .dl-sign {
  flex: none;
  width: 16px;
  margin-left: 6px;
  text-align: center;
  user-select: none;
}
.ac-lines .dl-code {
  flex: 1;
  min-width: 0;
  padding: 0 12px 0 0;
  color: var(--code-text);
}
.ac-lines .dl.add {
  background: var(--code-add-bg);
}
.ac-lines .dl.del {
  background: var(--code-del-bg);
}
.ac-lines .dl.add .dl-sign { color: var(--diff-add); }
.ac-lines .dl.del .dl-sign { color: var(--diff-del); }
.ac-lines .dl.more {
  padding: 5px 12px;
  color: var(--txt-faint);
  white-space: normal;
}
.ac-lines .dl-expand {
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--accent);
  font-size: 11.5px;
  cursor: pointer;
  transition: background-color 0.16s var(--ease-out), border-color 0.16s var(--ease-out), transform 0.12s var(--ease-out);
}
.ac-lines .dl-expand:hover { border-color: var(--accent); }
.ac-lines .dl-expand:active { transform: scale(0.97); }

/* ===== 文件变更汇总卡（Kimi Code 式）：细标题条 + 扁平文件行，点行内联展开 diff ===== */
.ws-card {
  margin: 10px 0 4px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
}
.ws-card > summary {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 12px;
  font-size: 12px;
  color: var(--txt-dim);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.ws-card > summary::-webkit-details-marker {
  display: none;
}
.ws-card > summary:hover {
  color: var(--txt);
}
.ws-card .wc-ico {
  flex: none;
  display: inline-flex;
  align-items: center;
  color: var(--txt-faint);
}
.ws-card .wc-t {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--txt);
}
.ws-card .wc-diff {
  flex: none;
  display: inline-flex;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
}
/* 增删占比小条（绿/红），跟在计数后面 */
.ws-card .wc-bar {
  flex: none;
  width: 40px;
  height: 4px;
  border-radius: 2px;
  overflow: hidden;
  display: inline-flex;
  background: rgba(var(--w-rgb), 0.08);
}
.ws-card .wc-bar i {
  display: block;
  height: 100%;
}
.ws-card .wc-bar .b-add {
  background: var(--diff-add);
}
.ws-card .wc-bar .b-rem {
  background: var(--diff-del);
}
.ws-card .wc-chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.16s var(--ease);
}
.ws-card[open] .wc-chev {
  transform: rotate(180deg);
}
.ws-card .wc-body {
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--line);
}
/* 文件行：一行一条，点击在右侧面板看改动（Kimi Code 式） */
.ws-file {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  box-sizing: border-box;
  padding: 7px 12px;
  background: transparent;
  border: none;
  text-align: left;
  font-size: 12px;
  cursor: pointer;
}
.ws-file:hover {
  background: rgba(var(--w-rgb), 0.04);
}
.ws-file + .ws-file {
  border-top: 1px solid rgba(var(--w-rgb), 0.1);
}
.wf-name {
  flex: none;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--txt);
}
/* 计数永远靠右（无目录名时也不会贴着文件名） */
.ws-file .wf-diff {
  margin-left: auto;
}
.wf-dir {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt-faint);
  font-size: 10.5px;
  direction: rtl;
  text-align: left;
}
.wc-body .wc-more {
  align-self: flex-start;
  margin: 2px 0 2px 6px;
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 11px;
  color: var(--txt-faint);
  background: transparent;
  border: none;
  cursor: pointer;
}
.wc-body .wc-more:hover {
  color: var(--txt);
  background: rgba(var(--w-rgb), 0.06);
}

/* 行级 diff（红绿对照） */
.wf-diff-lines {
  max-height: 300px;
  overflow: auto;
  padding: 6px 0;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
}
.wf-diff-lines .dl {
  display: flex;
  padding: 0 10px;
  white-space: pre;
}
.wf-diff-lines .dl-sign {
  flex: none;
  width: 14px;
  opacity: 0.7;
  user-select: none;
}
.wf-diff-lines .dl-txt {
  min-width: 0;
}
.wf-diff-lines .dl.add {
  background: rgba(63, 185, 80, 0.13);
  color: var(--diff-add-txt);
}
.wf-diff-lines .dl.add .dl-sign {
  color: var(--diff-add);
}
.wf-diff-lines .dl.del {
  background: rgba(248, 81, 73, 0.12);
  color: var(--diff-del-txt);
}
.wf-diff-lines .dl.del .dl-sign {
  color: var(--diff-del);
}
.wf-diff-lines .dl.ctx {
  color: var(--txt-faint);
}
.wf-diff-lines .dl.more {
  color: var(--txt-faint);
  padding-top: 5px;
}

/* 长按按压反馈：仅触屏（鼠标拖选文字时不能缩放正文） */
@media (pointer: coarse) {
  .msg.pressing :deep(.bubble) {
    transform: scale(0.975);
    filter: brightness(1.12);
  }
  .msg.pressing :deep(.md) {
    opacity: 0.86;
  }
}
/* 用量与费用：回答下方的一行小字（↑输入 ↓输出 · 费用 · 耗时），与参考图同款排布 */
.usage-line {
  display: flex;
  gap: 14px;
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.01em;
}
.msg :deep(.bubble),
.msg :deep(.md) {
  transition: transform 0.16s cubic-bezier(0.2, 0.8, 0.2, 1), filter 0.16s, opacity 0.16s;
}
.skill-ref {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  margin-bottom: 8px;
  border-radius: 10px;
  background: rgba(94, 129, 244, 0.14);
  border: 1px solid rgba(94, 129, 244, 0.28);
  font-size: 12.5px;
  color: #9db4ff;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}
.file-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
  border-radius: 10px;
  background: rgba(var(--w-rgb), 0.08);
  font-size: 12.5px;
  color: var(--txt-dim);
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
}
.file-chip .fb {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 17px;
  padding: 0 3px;
  border-radius: 4px;
  font-size: 9px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.3px;
}
.msg-menu {
  position: absolute;
  z-index: 25;
  top: 100%;
  left: 0;
  margin-top: -12px;
  display: flex;
  gap: 2px;
  padding: 5px;
  border-radius: 14px;
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.3);
}
.msg.user .msg-menu {
  left: auto;
  right: 0;
}
.msg-menu button {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 7px 10px;
  border-radius: 9px;
  font-size: 13px;
  color: var(--txt-dim);
  white-space: nowrap;
}
.msg-menu button:active {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}

/* 生成的图片：和用户图片同一套圆角，但靠左摆 */
.ai-imgs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0 4px;
}
.ai-imgs img {
  max-width: 200px;
  max-height: 200px;
  border-radius: 12px;
  object-fit: cover;
  display: block;
}

/* 行数统计徽章：+新增（绿） / -删除（红） */
.wf-diff {
  flex: none;
  display: inline-flex;
  gap: 4px;
  font-family: var(--font-mono);
  font-size: 11px;
}
.wf-diff .d-add,
.wc-diff .d-add,
.d-add {
  color: var(--diff-add);
  font-style: normal;
}
.wf-diff .d-rem,
.wc-diff .d-rem,
.d-rem {
  color: var(--diff-del);
  font-style: normal;
}

.work-live {
  margin: 1px 0 6px;
  font-size: 13px;
  line-height: 1.5;
  letter-spacing: 0;
}
.work-live > summary {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 1px 0;
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.work-live > summary::-webkit-details-marker {
  display: none;
}
/* 图标槽与 .op-row .act-ico 同为 13px：「正在思考」文字起点与工具行文字严格对齐（13+8=21px） */
.work-live .wl-ico {
  width: 13px;
  height: 14px;
}
.work-live .wl-dots {
  margin-right: 0;
}
.work-live .wl-inner {
  opacity: 0.55;
}
/* 与 .op-row 一致：chevron 紧跟标签/预览内联排列，不甩到行最右 */
.work-live .wl-line {
  flex: 0 1 auto;
  max-width: calc(100% - 20px);
  align-items: baseline;
}
.wl-chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.15s var(--ease);
}
.work-live[open] .wl-chev {
  transform: rotate(180deg);
}
/* 点开后的完整实时输出：跟随流式增长，自动贴底 */
.wl-body {
  margin: 6px 0 2px;
  padding: 4px 0 4px 12px;
  border-left: 2px solid var(--line-strong);
  max-height: 260px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
/* 运行中的写入行：详情里直接滚出正在生成的内容（不再单独占一张卡，避免上下跳）。
   高度随内容自适应（最多 220px 再内部滚动）：短编辑不再显示一个大空框，也不做顶部渐隐遮罩。 */
.wp-body {
  margin: 0;
  padding: 8px 10px;
  max-height: 220px;
  overflow: auto;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.62;
  color: var(--txt-dim);
  white-space: pre;
  tab-size: 2;
  scrollbar-width: thin;
  scrollbar-color: rgba(128, 128, 128, 0.32) transparent;
}
.wp-body code {
  font-family: inherit;
}
/* ===== 实时状态行（AutoClaw 式）：文字上滚动亮带（左→右）+ 长预览向左跑马灯 =====
   亮带靠 @property 注册的变量插值，2.2s 一轮：前半程从左扫到右，后半程歇一拍再循环。 */
@property --st-start {
  syntax: '<percentage>';
  inherits: false;
  initial-value: 100%;
}
@property --st-peak-pos {
  syntax: '<percentage>';
  inherits: false;
  initial-value: 125%;
}
@property --st-end {
  syntax: '<percentage>';
  inherits: false;
  initial-value: 145%;
}
@property --st-peak-o {
  syntax: '<number>';
  inherits: false;
  initial-value: 1;
}
.st-shimmer {
  --st-base: rgba(255, 255, 255, 0.4);
  --st-peak: rgba(255, 255, 255, var(--st-peak-o));
  background-image: linear-gradient(
    277deg,
    var(--st-base) var(--st-start),
    var(--st-peak) var(--st-peak-pos),
    var(--st-base) var(--st-end)
  );
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: st-sweep 2.2s linear infinite;
}
[data-theme='light'] .st-shimmer {
  --st-base: rgba(0, 0, 0, 0.45);
  --st-peak: rgba(0, 0, 0, var(--st-peak-o));
}
@keyframes st-sweep {
  0% {
    --st-start: 100%;
    --st-peak-pos: 125%;
    --st-end: 145%;
    --st-peak-o: 1;
  }
  15.909% {
    --st-start: 42.77%;
    --st-peak-pos: 58.73%;
    --st-end: 73.21%;
    --st-peak-o: 1;
  }
  31.818% {
    --st-start: 19.67%;
    --st-peak-pos: 38.94%;
    --st-end: 58.33%;
    --st-peak-o: 1;
  }
  47.727% {
    --st-start: -20%;
    --st-peak-pos: 0%;
    --st-end: 39.82%;
    --st-peak-o: 1;
  }
  63.636%,
  100% {
    --st-start: -20%;
    --st-peak-pos: 0%;
    --st-end: 39.82%;
    --st-peak-o: 0.4;
  }
}
.wl-line {
  display: flex;
  align-items: baseline;
  gap: 7px;
  min-width: 0;
  overflow: hidden;
}
.wl-label {
  flex: none;
  white-space: nowrap;
  font-weight: 500;
}
/* 预览暗字：超出即向左滚动（首尾各歇一拍），文字仍在流式增长，shift 跟着重算 */
.wl-detail {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
.wl-inner {
  display: inline-block;
  white-space: nowrap;
  will-change: transform;
}
.wl-inner.is-scroll {
  animation: wl-marquee 9s linear infinite;
}
@keyframes wl-marquee {
  0%,
  12% {
    transform: translateX(0);
  }
  88%,
  100% {
    transform: translateX(var(--wl-shift, 0px));
  }
}
.wl-time {
  flex: none;
  color: var(--txt-faint);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
@media (prefers-reduced-motion: reduce) {
  .st-shimmer {
    animation: none;
    background: none;
    -webkit-text-fill-color: currentColor;
  }
  .wl-inner.is-scroll {
    animation: none;
  }
}
/* 工具活动列表：流式中显示最近几步，最终折叠成聚合摘要 */
.act-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 6px 0;
}

.act-row {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--txt-dim);
}
/* 工具图标：与置顶「思考过程」同款——无底色小线图标，单色不抢戏 */
.act-ico {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
}
.act-ok {
  flex: none;
  color: var(--accent);
  font-size: 11px;
}
.act-verb {
  flex: none;
  color: var(--txt);
  font-weight: 500;
}
.act-target {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 0.94em;
  color: var(--link);
}
.act-tail {
  flex: none;
  color: var(--txt-faint);
}
.act-txt {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.act-box {
  margin: 8px 0 4px;
}
.act-box summary {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--txt-faint);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.act-box summary::-webkit-details-marker {
  display: none;
}
.act-box .act-sum {
  color: var(--accent);
}
.act-box .act-detail {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.pv-open {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 10px;
  border-radius: 14px;
  font-size: 12px;
  font-weight: 600;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.14);
  margin-right: 2px;
  flex: none;
  white-space: nowrap;
}
.pv-open:active {
  background: rgba(var(--accent-rgb), 0.26);
}
.pv-overlay {
  position: fixed;
  inset: 0;
  z-index: 150;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: flex-end;
  justify-content: center;
}
.pv-sheet {
  width: 100%;
  max-width: 860px;
  height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border-radius: 18px 18px 0 0;
  overflow: hidden;
  box-shadow: 0 -12px 40px rgba(0, 0, 0, 0.4);
}
.pv-handle {
  flex: none;
  width: 42px;
  height: 4px;
  border-radius: 2px;
  background: rgba(var(--w-rgb), 0.28);
  /* 顶部让出 iPhone 刘海/灵动岛（加到主屏幕后内容会延伸到刘海下） */
  margin: calc(10px + env(safe-area-inset-top, 0px)) auto 6px;
}
.pv-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  /* 左右同样让出圆角/横屏刘海，按钮不再贴死屏幕边缘 */
  padding: 4px calc(12px + env(safe-area-inset-right, 0px)) 10px calc(12px + env(safe-area-inset-left, 0px));
  border-bottom: 1px solid var(--line);
}
.pv-t {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 14px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pv-tabs {
  flex: none;
  display: flex;
  gap: 4px;
  max-width: 45%;
  overflow-x: auto;
  scrollbar-width: none;
}
.pv-tabs::-webkit-scrollbar {
  display: none;
}
.pv-tabs button {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 13px;
  font-size: 12px;
  color: var(--txt-dim);
  background: var(--surface);
  border: 1px solid var(--line);
}
.pv-tabs button.on {
  background: var(--accent);
  color: #fff;
  border-color: transparent;
}
.pv-btn {
  flex: none;
  /* 34px 高 + 更大内边距：手指热点区变大，不再难点 */
  height: 34px;
  padding: 0 14px;
  border-radius: 17px;
  font-size: 13px;
  color: var(--txt-dim);
  background: var(--surface);
  border: 1px solid var(--line);
}
.pv-btn.close {
  color: var(--danger);
}
.pv-frame {
  flex: 1 1 auto;
  width: 100%;
  border: 0;
  background: #fff;
}

/* ---------------- 版本切换器：回答下方 ‹ n/m ›（GPT 式） + 版本列表面板 ---------------- */
.ver-wrap {
  position: relative;
  margin-top: 4px;
}
.ver-nav {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ver-btn {
  width: 28px;
  height: 28px;
  border-radius: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-dim);
  background: var(--surface);
  border: 1px solid var(--line);
}
.ver-btn:disabled {
  opacity: 0.35;
}
.ver-btn:active:not(:disabled) {
  background: var(--surface-2);
  color: var(--txt);
}
.ver-count {
  height: 28px;
  padding: 0 10px;
  border-radius: 14px;
  font-size: 11.5px;
  color: var(--txt-dim);
  background: var(--surface);
  border: 1px solid var(--line);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.ver-count:active {
  background: var(--surface-2);
  color: var(--txt);
}
.branch-panel {
  position: absolute;
  left: 0;
  bottom: calc(100% + 8px);
  z-index: 8;
  width: min(74vw, 320px);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.4);
  overflow: hidden;
}
.bp-list {
  max-height: 246px;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding: 6px;
}
.bp-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  text-align: left;
  padding: 9px 10px;
  border-radius: 10px;
  color: var(--txt-dim);
  font-size: 13px;
}
.bp-row.on {
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--txt);
}
.bp-row.on .bp-txt {
  font-weight: 600;
}
.bp-txt {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bp-arrow {
  flex: none;
  color: var(--txt-faint);
}
.bp-row.on .bp-arrow {
  color: var(--accent);
}
.bp-regen {
  color: var(--accent-text);
}
.bp-hint {
  padding: 2px 10px 8px;
  font-size: 10.5px;
  color: var(--txt-faint);
  text-align: center;
}
.bp-enter-active {
  transition: opacity 0.2s ease, transform 0.22s cubic-bezier(0.2, 0.9, 0.3, 1);
}
.bp-leave-active {
  transition: opacity 0.15s ease, transform 0.15s ease;
}
.bp-enter-from,
.bp-leave-to {
  opacity: 0;
  transform: translateY(6px) scale(0.96);
}
.pv-enter-active,
.pv-leave-active {
  transition: opacity 0.2s ease;
}
.pv-enter-active .pv-sheet,
.pv-leave-active .pv-sheet {
  transition: transform 0.28s cubic-bezier(0.2, 0.9, 0.3, 1);
}
.pv-enter-from,
.pv-leave-to {
  opacity: 0;
}
.pv-enter-from .pv-sheet,
.pv-leave-to .pv-sheet {
  transform: translateY(40px);
}

/* 思考过程：默认折叠成一行，展开后是一段灰字，不抢正文的视觉重心 */
.reasoning {
  margin: 2px 0 9px;
  border-left: 2px solid var(--line-strong);
  padding-left: 11px;
}
.reasoning summary {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 22px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--txt-dim);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.reasoning summary:hover {
  color: var(--txt);
}
.reasoning summary::-webkit-details-marker {
  display: none;
}
.reasoning .r-count {
  margin-left: auto;
  font-size: 10.5px;
  opacity: 0.7;
}
.reasoning .r-body {
  margin-top: 6px;
  max-height: 260px;
  overflow-y: auto;
  overflow-anchor: none;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--txt-dim);
}
.reasoning .r-line + .r-line {
  margin-top: 4px;
}
.reasoning .r-line::before {
  content: '·';
  margin-right: 7px;
  color: var(--accent);
  font-weight: 700;
}
.zoomable { cursor: zoom-in; }
.img-lb {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.86);
  padding: 5vmin;
}
.img-lb img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: 8px;
  box-shadow: 0 12px 48px rgba(0, 0, 0, 0.6);
  transform-origin: center center;
  will-change: transform, opacity;
  cursor: zoom-out;
}
.img-lb-close {
  position: absolute;
  top: 18px;
  right: 22px;
  width: 38px;
  height: 38px;
  border: none;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  font-size: 26px;
  line-height: 1;
  cursor: pointer;
  transition: background 0.15s ease, transform 0.15s ease;
}
.img-lb-close:hover { background: rgba(255, 255, 255, 0.22); transform: scale(1.06); }

/* 可视化卡片 */
.wd-card{border:1px solid var(--line);border-radius:12px;background:var(--bg);margin:10px 0;overflow:hidden}
.wd-head{display:flex;align-items:center;gap:7px;padding:8px 12px;font-size:12px;color:var(--txt-dim);border-bottom:1px solid var(--line);background:transparent}
.wd-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wd-dot{width:6px;height:6px;border-radius:50%;background:var(--accent);flex:none}
.wd-body{padding:12px 13px;overflow-x:auto;font-size:13px;color:var(--txt);user-select:text;-webkit-user-select:text;cursor:text}
.wd-body svg text{user-select:text;-webkit-user-select:text}
.wd-body code,.wd-body pre{font-family:var(--font-mono,monospace);white-space:pre-wrap;word-break:break-word}
.wd-body div{overflow-wrap:anywhere}
.wd-body svg{width:100%;height:auto;display:block}
.wd-body svg text{font-family:var(--font-sans)}
.wd-frame{display:block;width:100%;height:320px;border:0;background:var(--bg)}
.inline-widget-slot{border:1px solid var(--line);border-radius:12px;background:var(--bg);margin:10px 0;overflow:hidden}

/* ===== 操作明细展开/收起：平滑过渡（与桌面端一致） ===== */
@supports selector(::details-content) {
  .msg.assistant {
    interpolate-size: allow-keywords;
  }
  .wf-agg::details-content,
  .op-row::details-content,
  .cg-item::details-content,
  .ws-card::details-content,
  .work-live::details-content {
    block-size: 0;
    opacity: 0;
    overflow: clip;
    transition:
      block-size 280ms cubic-bezier(0.16, 1, 0.3, 1),
      opacity 180ms cubic-bezier(0.16, 1, 0.3, 1),
      content-visibility 280ms allow-discrete;
  }
  .wf-agg[open]::details-content,
  .op-row[open]::details-content,
  .cg-item[open]::details-content,
  .ws-card[open]::details-content,
  .work-live[open]::details-content {
    block-size: auto;
    opacity: 1;
  }
}
.op-row .op-chev,
.cg-item-chev,
.wf-agg-chev,
.ws-card .wc-chev,
.wl-chev {
  transition: transform 280ms cubic-bezier(0.16, 1, 0.3, 1);
}
.op-row > summary {
  transition: background-color 180ms cubic-bezier(0.16, 1, 0.3, 1), color 180ms cubic-bezier(0.16, 1, 0.3, 1);
}
@media (prefers-reduced-motion: reduce) {
  .wf-agg::details-content,
  .op-row::details-content,
  .cg-item::details-content,
  .ws-card::details-content,
  .work-live::details-content,
  .op-row .op-chev,
  .cg-item-chev,
  .wf-agg-chev,
  .ws-card .wc-chev,
  .wl-chev,
  .op-row > summary {
    transition: none;
  }
}
</style>
