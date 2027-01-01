<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted, onBeforeUpdate, onUpdated, nextTick } from 'vue'
import { Teleport } from 'vue'
import { mdToHtml, createStreamMarkdownRenderer, escapeHtml, extractCodeBlocks, type StreamRenderParts } from '../lib/md'
import { snapshotScroll, restoreScroll } from '../lib/codeScroll'
import type { ScrollSnap } from '../lib/codeScroll'
import { fmtTotal, fmtClock, isTrivialText, snapToSentence } from '../lib/msgFormat'
import { speak } from '../lib/tts'
import { toast, activeConv, activeWorkspace, state, ui, type Source, type Usage } from '../lib/state'
import { apiHeaders, withToken, wsFile } from '../lib/api'
import { setPanelTab } from '../lib/shell'
import { humanizeToolNames } from '../lib/toolText'
import { sanitizeReasoning } from '../lib/reasoning'
import { copyText } from '../lib/clipboard'
import { t, lang } from '../lib/i18n'
import { fileBadge } from '../lib/files'
import { parseToolLabel, localizeToolLabel } from '../lib/toolLabel'
import { localizeServerMessage } from '../lib/serverText'
import UiMenu from './ui/UiMenu.vue'
import UiMenuItem from './ui/UiMenuItem.vue'
import ToolDetail from './ToolDetail.vue'
import CommandCard from './CommandCard.vue'
import PrepStreamBody from './PrepStreamBody.vue'
import DiffLines from './DiffLines.vue'
import {
  isCommandFailed,
  commandGroupFailCount,
  cleanCommandText,
  buildOpRowKeys,
  windowToolRows,
} from '../lib/toolGrouping'
import DotMatrix16 from './DotMatrix16.vue'
import FileIcon from './FileIcon.vue'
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
  wsFiles?: { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string; a?: number; b?: number }[]; diffFull?: { t: string; s: string; a?: number; b?: number }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[]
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
  activity?: { kind: string; label: string; ok: boolean; ts?: number; secs?: number; cmd?: string; out?: string; exit?: number; added?: number; removed?: number; tl?: number; images?: string[]; detail?: ToolDetailT | null; diff?: { t: string; s: string; a?: number; b?: number }[]; diffFull?: { t: string; s: string; a?: number; b?: number }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[]
  actions?: boolean
  index?: number
  /** 多版本回答分支：数量/当前指针/各版本预览文本 */
  branchCount?: number
  branchActive?: number
  branchPreviews?: string[]
  /** 是否是最后一条助手消息（面板里才出现“重新生成”） */
  canRegen?: boolean
  /** 本次回答的 token 用量与估算费用 */
  usage?: Usage | null
  /** 本次回答总耗时（毫秒，前端从发送计到落库） */
  elapsed?: number
  /** 首字延迟（毫秒） */
  ttft?: number
  /** 输出速度（tokens/s） */
  tps?: number
  /** 流式进行中的秒数（每秒跳动，回答开始前+输出中显示） */
  liveSec?: number
  /** AI 正在写文件（「编辑中…」行 + 右侧蓝点） */
  editRunning?: boolean
  /** 正在执行中的工具（时间线末尾的蓝点慢闪运行行）；at = 开始时间戳；phase = 命令参数生成中 / 正式执行中 */
  runningTool?: { kind: string; label: string; at?: number; phase?: string } | null
  /** 长文件写入的实时预览（模型正在生成 content，边生成边显示） */
  prep?: { kind?: string; path: string; lines: number; chars: number; tail: string; cps: number; at: number; field?: string; editIndex?: number } | null
  /** 思考分段：两次工具调用之间的思考各一段（操作时间线里的「思考过程 · Ns」行） */
  thinkSegs?: { sec: number; at: number; text?: string; tl?: number; commentary?: boolean }[]
  /** 当前思考段正在实时输出：内嵌在时间线里的「正在思考」行（不占底部固定位） */
  reasoningLive?: boolean
  /** 当前思考段的开始时间、正文位置与 reasoning 字符起点（定位与切段预览用） */
  reasoningSegAt?: number
  reasoningSegTl?: number
  reasoningSegOffset?: number
  /** 可视化卡片（show_widget） */
  widgets?: { title: string; code: string; loading?: string[]; at?: number; tl?: number }[]
}>(), {
  branchCount: 0,
  branchActive: -1,
  branchPreviews: () => [],
  canRegen: false,
  reasoningDur: null,
  reasoningSec: 0,
})

const emit = defineEmits<{
  (e: 'regenerate'): void
  (e: 'continue', index: number): void
  (e: 'rewind', index: number): void
  (e: 'fork'): void
  (e: 'edit', index: number, content: string, images?: string[]): void
  (e: 'switchBranch', idx: number): void
}>()

/* 图片点击放大：用户发的图/AI 生成的图都能点开看大图（独立于 HTML 预览的 previewSrc） */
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
/** 缩略图 ↔ 大图 的 FLIP 关键帧（按当前真实布局算位移/缩放，窗口缩放或图片尺寸不同也准确） */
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
    // Qwen/DSML 管道标记 <|tool_call:start|> / <|tool_arg:value|> / <|tool_arg:end|> 等：
    // 这类是模型输出的工具调用协议，不该以原文漏进正文——工具过程由结构化卡片展示，
    // 正文只留结论。整段吞掉（含流式未闭合的半截尾巴），避免露出 name= 和参数源码。
    .replace(/<\|tool_call:start\|>[\s\S]*?(?:<\|tool_call:end\|>|$)/gi, '')
    .replace(/<\|tool_call:start\|>[\s\S]*$/gi, '')
    .replace(/<\|tool_arg:(?:start|value|end)\|>/gi, '')
    .replace(/name\s*=\s*"[^"]*"\s*string\s*=\s*"true"\s*/gi, '')
    // 兜底：残留的其他 <|...|> 管道标记一律剥掉
    .replace(/<\|[A-Za-z_][\w.:|-]*\|>/g, '')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
    .replace(/(?:[A-Za-z_][\w.]*\s*)?(?:<arg_key>[\s\S]*?<\/arg_key>\s*<arg_value>[\s\S]*?<\/arg_value>\s*)+/g, '')
    .replace(/(?:[A-Za-z_][\w.]*\s*)?<(?:arg_key|arg_value|tool_call)[^>\n]*>[\s\S]*$/g, '')
    .replace(/<\/?(tool_call|arg_key|arg_value)[^>\n]*>/g, '')
}

/** 裸工具名也换成中文：模型正文/思考里写「我调用 ws_read_file」时不该露出英文实现细节 */
function humanize(s: string): string {
  return humanizeToolNames(s)
    .replace(/\b(?:读取文件|写入文件|修改文件|批量替换|查看目录|执行命令)\s*(?:\([^)]{0,200}\)|[<（][^>）]{0,200}[>）])/g, (m) => m.replace(/\s*[\(（<][\s\S]*$/, ''))
}
function formatCitationLinks(text: string): string {
  return text.replace(/^\[\^(\d+)\]:\s*(https?:\/\/\S+)\s*$/gm, (_m, n, url) => {
    const host = String(url).replace(/^https?:\/\//, '').split('/')[0]
    return `[${t('来源 {n}：{host}', { n: String(n), host })}](${url})`
  })
}
/** 正文展示清洗：只做协议残留剥离与工具名中文化，流式与定稿口径完全一致——
 *  已经在屏幕上出现过的正文句子绝不在收流定稿时被 stripNarration / 去重删掉（防闪没）。 */
function cleanBodyForView(text: string): string {
  return formatCitationLinks(humanize(stripFakeToolText(text)))
}
/** 抽样哈希（隔 97 字取一）：给流式期间的高频缓存键用，避免 O(全文) 逐字符哈希/拼接 */
function sampledTextHash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i += 97) h = (h * 31 + s.charCodeAt(i)) | 0
  return h
}
/* 流式期间全文清洗节流（Codex frame queue 同思路：渲染层降频，别把网络节奏 1:1 播放成 CPU 节奏）：
   cleanBodyForView 是 ~20 条正则 O(全文)，正文每个 reveal 帧都在变，原实现每帧对全文跑一遍，
   长回答越吐越卡。流式时同一长度+抽样哈希命中缓存且距上次精算 <250ms 就直接返回缓存串
   （hasText/htmlBlocks 等下游计算连带降频到 4Hz，感知无碍）；收流结束立即精算定稿口径。 */
const cleanCache = { src: '', len: 0, hash: 0, at: 0, val: '' }
const cleanContent = computed(() => {
  const raw = props.content || ''
  const len = raw.length
  const hash = sampledTextHash(raw)
  if (props.streaming && len === cleanCache.len && hash === cleanCache.hash && Date.now() - cleanCache.at < 250) {
    return cleanCache.val
  }
  if (raw === cleanCache.src) return cleanCache.val
  const val = cleanBodyForView(raw)
  cleanCache.src = raw
  cleanCache.len = len
  cleanCache.hash = hash
  cleanCache.at = Date.now()
  cleanCache.val = val
  return val
})
const renderStream = createStreamMarkdownRenderer()
const hasText = computed(() => !!cleanContent.value.trim())
/* 思考过程只保留与任务相关的内容；工具清单、工具名和调用过程不进入展示。 */
const thinkSegCache = new Map<string, { lines: string[]; text: string }>()
function getThinkSeg(row: { segText?: string; kind?: string }): { lines: string[]; text: string } {
  const fullRaw = row.segText != null ? row.segText : props.reasoning || ''
  // 不再对实时思考做 16k 字符滑动截尾：窗口起点前移会把第一行裁半、让已读文字不断上推
  const raw = fullRaw
  // key 不再拼全文：实时思考段每帧都查缓存，O(全文) 字符串拼接本身就是热点；长度+抽样哈希等价替代
  const key = `${row.kind || ''}|${raw.length}|${sampledTextHash(raw)}`
  const hit = thinkSegCache.get(key)
  if (hit) return hit
  let lines = sanitizeReasoning(raw)
    .split('\n')
    .map((x) => x.trim())
    .filter((x) => x && !/^(thinking|thought|思考)$/i.test(x))
    .map((x) => humanizeToolNames(x))
  if (row.kind === '过程') {
    const norm = (x: string) => x.replace(/[*_`~:#·\s]/g, '').toLowerCase()
    const labelNorm = norm(t('act.processNote'))
    lines = lines.filter((x) => {
      const n = norm(x)
      return n !== labelNorm && n !== '过程说明' && n !== 'processnotes' && n.length > 0
    })
  }
  if (!lines.length) lines = [t('（思考过程已省略）')]
  const val = { lines, text: lines.join('\n') }
  if (thinkSegCache.size >= 40) {
    const oldest = thinkSegCache.keys().next().value
    if (oldest !== undefined) thinkSegCache.delete(oldest)
  }
  thinkSegCache.set(key, val)
  return val
}
function thinkSegLines(row: { segText?: string; kind?: string }): string[] {
  return getThinkSeg(row).lines
}
function thinkTextFor(row: { segText?: string; kind?: string }): string {
  return getThinkSeg(row).text
}
/* 超长思考合并段默认只渲染末尾 400 行且不超过 12,000 字符预览（防单节点几万行/几万字常驻 DOM），点按钮可看全文 */
const SEG_PREVIEW_LINES = 400
const SEG_PREVIEW_MAX_CHARS = 12_000
const segFullKeys = ref(new Set<string>())
const segViewCache = new Map<string, { text: string; clipped: boolean; totalLines: number; isFull: boolean; fullRef: string }>()
function segKey(row: { at: number; kind: string; target?: string }): string {
  return `${row.at}|${row.kind}|${row.target || ''}`
}
function segView(row: { at: number; kind: string; target?: string; segText?: string }): { text: string; clipped: boolean; totalLines: number; isFull: boolean } {
  const isFull = segFullKeys.value.has(segKey(row))
  const full = thinkTextFor(row)
  const key = `${segKey(row)}|${isFull ? '1' : '0'}`
  const hit = segViewCache.get(key)
  if (hit && hit.fullRef === full) return hit
  const lines = full.split('\n')
  let preview = lines.length > SEG_PREVIEW_LINES ? lines.slice(-SEG_PREVIEW_LINES).join('\n') : full
  if (!isFull && preview.length > SEG_PREVIEW_MAX_CHARS) {
    const cut = preview.slice(preview.length - SEG_PREVIEW_MAX_CHARS)
    const nl = cut.indexOf('\n')
    preview = nl >= 0 ? cut.slice(nl + 1) : cut
  }
  const clipped = !isFull && preview.length < full.length
  const val = {
    text: isFull ? full : preview,
    clipped: lines.length > SEG_PREVIEW_LINES || clipped,
    totalLines: lines.length,
    isFull,
    fullRef: full,
  }
  if (segViewCache.size > 30) segViewCache.clear()
  segViewCache.set(key, val)
  return val
}
function toggleSegFull(row: { at: number; kind: string; target?: string }) {
  const k = segKey(row)
  const next = new Set(segFullKeys.value)
  if (next.has(k)) next.delete(k)
  else next.add(k)
  segFullKeys.value = next
}
/* 行有没有可展开的内容：没有就只是状态行（不再展开出一句重复的话） */
const assistantEl = ref<HTMLElement | null>(null)
const thinkTimers: number[] = []

/* ===== 代码块滚动位置保持 =====
   v-html 每次重设会把 .md 子树整体重建，代码块 .code-body（限高内部滚动）被换成新节点，
   scrollTop 归零——流式写长代码时用户往下滚看已写出的部分，每来一段 token 就被弹回顶部。
   这里在组件更新前记下每个代码块相对它所在 .md 的位置与 scrollTop，更新后按序还原。
   只对「用户确实滚动过」的块生效，避免干扰默认跟随底部的行为。 */
let codeScrollState: { snaps: Map<string, ScrollSnap>; count: number } | null = null
let lastRenderedContent = props.content
function snapshotCodeScroll() {
  const bodies = assistantEl.value?.querySelectorAll<HTMLElement>('.md .code-body')
  codeScrollState = bodies ? snapshotScroll(Array.from(bodies)) : null
}
function restoreCodeScroll() {
  const bodies = assistantEl.value?.querySelectorAll<HTMLElement>('.md .code-body')
  if (!bodies || !codeScrollState) return
  restoreScroll(Array.from(bodies), codeScrollState)
}
onBeforeUpdate(() => {
  // 只有正文 HTML 会重建（content 变化）才快照代码滚动；展开详情/计时器更新不动 .md，避免每次更新都查 DOM 并重排
  if (lastRenderedContent === props.content) { codeScrollState = null; return }
  lastRenderedContent = props.content
  snapshotCodeScroll()
})
onUpdated(() => {
  if (codeScrollState) restoreCodeScroll()
  if (!props.streaming) mountInlineWidgets()
})
/* 思考详情限高 260px 自动跟随状态机（WorkBuddy 同款）：
   - 默认贴底跟随新输出；
   - 用户往上滚（滚轮上滚 / 拖滚动条 / 键盘上移，scrollTop 变小）→ 立即停止跟随，原地不动给用户看；
   - 用户重新滚回最新部分（距底 ≤16px）→ 恢复自动跟随；
   - 用户再次上滑 → 再次停住；
   - 收起再展开 → 重置为贴底并滚到最新。 */
const thinkStick = new WeakMap<HTMLElement, boolean>()
const thinkLastTop = new WeakMap<HTMLElement, number>()
function onThinkBoxScroll(e: Event) {
  const el = e.currentTarget as HTMLElement
  if (!el) return
  // 非思考类详情（diff/工具明细）不需要贴底跟随逻辑，不读 scrollHeight 避免滚动帧强制重排；实时写入预览 .wp-body 例外
  const parentRow = el.closest('.op-row')
  if (parentRow && !parentRow.classList.contains('think') && !el.classList.contains('wp-body')) return
  const prev = thinkLastTop.get(el) ?? el.scrollTop
  const top = el.scrollTop
  const delta = top - prev
  thinkLastTop.set(el, top)
  const gap = el.scrollHeight - top - el.clientHeight
  // 程序 pinThinkBox 会先写入 thinkLastTop，异步 scroll 事件 delta≈0，不会误开已停掉的跟随；
  // 拖滚动条/触控板的小幅上移（<1px）同样立即停跟随，只有用户主动向下滚到底才恢复。
  if (delta < -0.5) thinkStick.set(el, false)
  else if (gap <= 16 && delta > 0.5) thinkStick.set(el, true)
}
function onThinkBoxWheel(e: WheelEvent) {
  if (e.deltaY >= 0) return
  const el = e.currentTarget as HTMLElement
  if (el) thinkStick.set(el, false)
}
function pinThinkBox(el: HTMLElement | null | undefined, force = false) {
  if (!el) return
  if (!force && thinkStick.get(el) === false) return
  thinkStick.set(el, true)
  el.scrollTop = el.scrollHeight
  thinkLastTop.set(el, el.scrollTop)
}
function pinThinkDetails() {
  const els = assistantEl.value?.querySelectorAll<HTMLElement>('.op-row.think[open] .op-detail')
  els?.forEach((el) => pinThinkBox(el, false))
}
watch(
  // 只读长度信号（O(1)），绝不每次思考 delta 都把几十万字符 thinkSegs map+join 成新字符串做深比较
  [() => (props.reasoning || '').length, () => (props.thinkSegs || []).length, () => { const a = props.thinkSegs || []; return a.length ? (a[a.length - 1]?.text || '').length : 0 }],
  () => { nextTick(pinThinkDetails) },
)
/* 重组件明细（CommandCard / ToolDetail / DiffLines）懒挂载（Kimi Code ToolDisclosure 同款）：
   首次展开才挂载，之后保留实例（收起由原生 <details> 隐藏，不再重算高亮或销毁 diff），未展开行零成本。 */
const activatedOpKeys = ref(new Set<string>())
const activeCgKeys = ref(new Set<string>())
function isHeavyDetailRow(row: OpsRow): boolean {
  if (row.images && row.images.length) return true
  if (row.commandGroup?.length || (row.children && row.children.length)) return false
  if (row.running && row.kind === '命令') return true
  if (row.detail) return true
  if (row.kind === '命令') return !!(row.cmd || row.out)
  if (row.kind === '修改') return !!(row.diff && row.diff.length)
  return false
}
function isDetailActive(row: OpsRow, key: string): boolean {
  return !isHeavyDetailRow(row) || rowOpenAttr(row).open === true || activatedOpKeys.value.has(key)
}
/** 未展开过的 <details> 内部列表（命令组子项、合并行 children）不挂 DOM；打开过一次后保留实例由原生 <details> 隐藏 */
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
const rowKeyMapCache = new WeakMap<OpsRow[], Map<OpsRow, string>>()
function cachedRowKey(rows: OpsRow[], row: OpsRow): string {
  let m = rowKeyMapCache.get(rows)
  if (!m) { m = buildOpRowKeys(rows); rowKeyMapCache.set(rows, m) }
  return m.get(row) || ''
}
function onOpToggle(e: Event, key?: string) {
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
function rowOpenAttr(row: OpsRow): Record<string, boolean> {
  // 运行中/后台命令卡一律默认收起：不自动顶开抢屏，用户点开才挂载 CommandCard，之后手动开合也不再被参数流顶回
  if (row.kind === '命令') return {}
  const prepMatch = props.prep?.kind !== 'cmd'
  if (!(row.running && props.prep && props.prep.tail && prepMatch)) return {}
  return { open: true }
}

function hasDetail(row: OpsRow): boolean {
  if (row.readGroup && (row.count || 1) > 1) return true
  if (row.images && row.images.length) return true
  if (row.commandGroup && row.commandGroup.length) return true
  if (row.children && row.children.length) return true
  // 运行中的命令始终有可展开的骨架/实时详情卡
  if (row.running && row.kind === '命令') return true
  // 正在生成的写入/命令：详情预览只在工具类型与当前 prep 匹配时展示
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
  /** 命令所属 shell（cmd / powershell 等，来自「已执行 cmd：…」标签），供命令卡顶栏识别 */
  shell?: string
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
  /** 当前正在输出的实时思考段占位行：用 .work-live 样式渲染在原思考位置，不参与合并 */
  liveThink?: boolean
  /** 合并了 N 条同类事件（时间线去重：连续思考/同类工具只留一行） */
  count?: number
  /** 同类查阅（读取/搜索）合并组：每个文件一行，展开可见 */
  children?: { target: string; meta: string; dur: number; ok?: boolean; verb?: string }[]
  /** 只读探查分组行（Codex Explored 式：摘要标题 + 收起态最多 3 行子项预览） */
  readGroup?: boolean
  /** 连续 ≥3 条已完成命令的折叠组：每条完整保留 cmd/out/exit，点开组再逐条展开 */
  commandGroup?: OpsRow[]
  /** 服务端实测的工具执行耗时（秒）：有它就不用「距下一事件的间隔」冒充时长 */
  realDur?: number
  /** 结构化明细（Kimi Code 式卡片：grep 分组 / glob 清单 / read 片段 / MCP 请求结果对照） */
  detail?: ToolDetailT | null
}
/* 思考分段全部进时间线（Kimi/WorkBuddy 式：每段一个可折叠「深度思考」行，和工具行交错）。
   旧版把 segs[0] 切掉指望「置顶大块」渲染，但那个大块已不存在 → 第一段思考被吞。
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

/** 列目录（纯探路）：activity.label 存的是工具 summary「已列出 xx（N 项）」而不是「工作区 › 列目录」，
 *  必须按 summary 的开头判定，否则列目录行会漏进「查阅」组（展开里只剩「.. · 8 项」这种没用的东西）。 */
function isListDirActivity(a: { kind?: string; label?: string }): boolean {
  if (a.kind !== '查阅' && a.kind !== '搜索') return false
  const s = a.label || ''
  return /^(?:已列出|Listed)(?:\s|$)/.test(s) || s.includes('列目录')
}

const opsRows = computed<OpsRow[]>(() => {
  // 不订阅秒针 liveSec：工具行只在 activity/thinkSegs/运行态变化时重算，避免每秒整组行对象克隆与 VNode 刷新造成抖动
  const rows: OpsRow[] = []
  for (const a of props.activity || []) {
    if (a.kind === '清单') continue
    const rawLabel = a.label || ''
    // 列目录是纯探路动作，对用户没有信息量，不进时间线（读取/搜索/修改才值得看）
    if (isListDirActivity(a)) continue
    if (EMPTY_RESULT_RE.test(rawLabel)) continue
    // 失败的「命令」不进时间线（红叉失败行只是过程噪音，用户只看最终结果）；
    // 失败的读取/搜索同样没有任何可看信息，一并隐藏（写操作失败仍保留，避免丢关键错误）。
    if (a.kind === '命令' && (a.ok === false || (typeof a.exit === 'number' && a.exit !== 0))) continue
    if ((a.kind === '查阅' || a.kind === '搜索') && a.ok === false) continue
    // 先按原始全角括号拆「动作 / 目标 / 尾部」，再按界面语言本地化（见 lib/toolLabel.ts）
    const p = parseToolLabel(rawLabel)
    // 探索了却拿不到任何信息（无目标、无行数/命中数、无结构化明细）的行不进时间线，免得只剩一个光秃秃的「探索」
    if ((a.kind === '查阅' || a.kind === '搜索') && !p.target.trim() && !p.tail.trim() && !a.detail) continue
    const label = lang.value === 'en' ? localizeToolLabel(rawLabel) : rawLabel
    // +N -N 计数只挂修改行：读取行同路径匹配到写入记录会错挂计数
    const wf =
      a.kind === '修改'
        ? (props.wsFiles || []).find((f) => f.written && p.target && (f.path === p.target || f.path.endsWith('/' + p.target)))
        : undefined
    const warn = a.ok === false && /，但有语法错误$/.test(rawLabel)
    // Kimi Code 式：失败行不展示 +A -R 统计和 diff（只有落盘的语法警告行保留真实改动计数）
    const hardFail = a.ok === false && !warn
    rows.push({
      kind: a.kind,
      verb: p.verb,
      target: p.target || label,
      label,
      meta: /^[+\-\d\s]+$/.test(p.tail) ? '' : p.tail,
      dur: 0,
      realDur: typeof a.secs === 'number' ? Math.max(1, Math.round(a.secs)) : undefined,
      at: a.ts || 0,
      cmd: a.cmd,
      out: a.out,
      exit: a.exit,
      images: Array.isArray(a.images) && a.images.length ? a.images.slice(0, 4) : undefined,
      shell: /^已执行\s*([A-Za-z]+)\s*[：:]/.exec(rawLabel)?.[1]?.toLowerCase(),
      diff: hardFail ? undefined : (a.diff?.length ? a.diff : wf?.diff),
      diffFull: hardFail ? undefined : (a.diff?.length ? (a.diffFull || a.diff) : wf?.diffFull),
      diffTruncated: hardFail ? undefined : (a.diff?.length ? !!a.diffTruncated : wf?.diffTruncated),
      diffFullTruncated: hardFail ? undefined : (a.diff?.length ? !!a.diffFullTruncated : wf?.diffFullTruncated),
      added: hardFail ? undefined : (a.added ?? wf?.added),
      removed: hardFail ? undefined : (a.removed ?? wf?.removed),
      detail: a.detail ?? null,
      segText: a.kind === '进展' ? String(a.out || '') : undefined,
      tl: a.tl ?? 0,
      ok: a.ok !== false,
      warn,
    })
  }
  // 真正的思考链段才叫「深度思考」；模型在工具轮之间的过程旁白（commentary）单列为「过程说明」，
  // 否则用户关了思考（Off）仍看到「Deep thinking」会误以为思考没关。
  for (const sg of rowSegs.value) {
    if (sg.commentary) {
      rows.push({ kind: '过程', verb: '', target: '过程说明', label: t('act.processNote'), meta: '', dur: sg.sec, at: sg.at, segText: sg.text, tl: sg.tl ?? 0, ok: true })
    } else {
      rows.push({ kind: '思考', verb: '', target: t('act.deepThink'), label: t('act.deepThink'), meta: '', dur: sg.sec, at: sg.at, segText: sg.text, tl: sg.tl ?? 0, ok: true })
    }
  }
  rows.sort((x, y) => (x.at || 0) - (y.at || 0))
  // 「正在思考」是此刻正在发生的一行，永远只出现在时间线最尾部（不按 at 排序）：
  // burst 间隙里 liveThinkRow.at 还停在旧 burst 起点，按 at 排会被插进两段已完成「深度思考」中间；
  // at 取不早于其它行的最新值，避免上一行耗时按过期 at 算出负数。
  if (liveThinkRow.value) {
    const maxAt = rows.reduce((m, r) => Math.max(m, r.at || 0), 0)
    rows.push({ ...liveThinkRow.value, at: Math.max(liveThinkRow.value.at || 0, maxAt + 1) })
  }
  // 时长：有服务端实测耗时（realDur）就用实测——「距下一个事件的间隔」会把模型憋大文件的
  // 几分钟记到上一个工具头上（「找到 0 个文件 · 9m」的假象）；没有实测的行才退回间隔估算
  for (let i = 0; i < rows.length; i++) {
    if ((rows[i].kind === '思考' || rows[i].kind === '过程') && rows[i].dur) continue
    if (rows[i].realDur != null) {
      rows[i].dur = rows[i].realDur!
      continue
    }
    const nextAt = i + 1 < rows.length ? rows[i + 1].at : 0
    const endAt = nextAt || (props.streaming ? Date.now() : props.ts || Date.now())
    const base = rows[i].at || props.ts || Date.now()
    // 向下取整：1.6s 显示 1s、2.9s 显示 2s，按 1s 步进而不是四舍五入跳成 2s/3s
    rows[i].dur = Math.max(1, Math.floor(((nextAt ? nextAt : endAt) - base) / 1000))
  }
  return mergeAdjacent(rows)
})

/**
 * 稳定只读探查分组（Codex `Explored` 思路 + 防跳变契约）：
 * - 连续只读调用（查阅/搜索）收进同一个「查阅组」行，从第 1 条起就固定 `kind='查阅'`、`at=首条时间`，
 *   后续第 2/3/N 条加入只改 count/children/摘要文字——行 key 不变、`<details>` DOM 不重建、折叠态行高恒定；
 * - 其它行（思考分段、过程说明、修改、命令、执行）一律独立成行且永不合并/删除（append-only），
 *   杜绝「3 条命令突然折成一组」「两条思考揉成一行」「警告行后来消失」造成的整页高度猛缩弹跳。
 */
function mergeAdjacent(rows: OpsRow[]): OpsRow[] {
  const out: OpsRow[] = []
  let run: OpsRow[] = []
  const flush = () => {
    if (!run.length) return
    const first = run[0]
    out.push({
      ...first,
      readGroup: true,
      kind: '查阅',
      count: run.length,
      detail: run.length === 1 ? (first.detail ?? null) : null,
      children: run.length > 1 ? run.map((r) => ({ target: r.target, meta: r.meta, dur: r.dur, ok: r.ok, verb: r.verb })) : undefined,
      ok: run.every((r) => r.ok !== false),
    })
    run = []
  }
  for (const r of rows) {
    if (!r.liveThink && !r.running && !r.images?.length && (r.kind === '查阅' || r.kind === '搜索')) run.push(r)
    else { flush(); out.push({ ...r }) }
  }
  flush()
  return out
}
/** 总耗时显示：1m46s 格式（只在过程区顶部显示一次，操作行不再各自带耗时） */
/** 一组操作的一行汇总（Kimi 式「已运行了 2 条命令 · 已编辑了 5 处 · 47s」） */
function summarize(rows: OpsRow[]): string {
  const c: Record<string, number> = {}
  let fail = 0
  for (const r of rows) {
    if (r.liveThink) continue
    c[r.kind] = (c[r.kind] || 0) + 1
    if ((r.ok === false && !r.warn) || (r.kind === '命令' && r.exit != null && r.exit !== 0)) fail++
  }
  const parts: string[] = []
  // 极简：做什么就说什么，不写「已处理」这类废话；时长只在末尾带一下。
  // 固定 UI 标签走 i18n（跟随界面语言），正文与思考内容由模型按提问语言生成，不在此翻译。
  if (c['图像']) parts.push(`${t('act.viewed')} ${c['图像']}`)
  if (c['查阅']) parts.push(`${t('act.read')} ${c['查阅']}`)
  if (c['修改']) parts.push(`${t('act.edit')} ${c['修改']}`)
  if (c['命令']) parts.push(`${t('act.cmdN').replace('{n}', String(c['命令']))}${fail ? ` · ${t('act.fail')}` : ''}`)
  if (c['生成']) parts.push(t('act.genN', { n: String(c['生成']) }))
  if (c['执行'] || c['MCP']) parts.push(`${t('act.exec')} ${(c['执行'] || 0) + (c['MCP'] || 0)}`)
  if (c['思考']) parts.push(`${t('act.think')} ${c['思考']}`)
  if (c['过程']) parts.push(`${t('act.processNote')} ${c['过程']}`)
  return parts.join(' · ') || t('act.pending')
}

/* ===== 交错时间线（Kimi 式）：文本段与操作组按发生顺序交替渲染 =====
   事件用 tl（发生时的正文长度）插回当时的文本位置：
   文本块 → 操作组（一行汇总，可展开）→ 文本块 → …… 流式时逐条出现，不再一次性全堆在顶部 */
type WidgetItem = { title: string; code: string; loading?: string[]; at?: number; tl?: number }
type MsgBlock =
  | { kind: 'text'; html: string; raw: string; bid: string; stream?: StreamRenderParts }
  | { kind: 'ops'; rows: OpsRow[]; summary: string; active?: boolean; key: string }
  | { kind: 'widget'; wg: WidgetItem; key: string }
/* show_widget 卡片插入位置（WorkBuddy 式）：
   放在过程/思考步骤（最后一个 ops 块）之后、后续正文之前，与 show_widget 工具调用位置对应；
   流式中与结束后位置一致，卡片 DOM 节点不移动、不重建，iframe 绝不重载刷新。 */
function withWidgetBlocks(base: MsgBlock[]): MsgBlock[] {
  const ws = props.widgets || []
  if (!ws.length) return base
  const wBlocks: MsgBlock[] = ws.map((wg, i) => ({ kind: 'widget', wg, key: `wg-${wg.at ?? 'idx' + i}` }))
  let lastOps = -1
  base.forEach((b, i) => { if (b.kind === 'ops') lastOps = i })
  if (lastOps >= 0) {
    base.splice(lastOps + 1, 0, ...wBlocks)
    return base
  }
  return [...wBlocks, ...base]
}
const chunkCache = new Map<string, string>()
function renderChunk(text: string, key: string, preCleaned?: string): string {
  // 抽样哈希进键：多版本回答切换时同位置不同内容不会串缓存；流式与定稿同一清洗口径，收流命中缓存零 DOM 重写
  const h = sampledTextHash(text)
  const k = `${key}:${text.length}:${h}`
  let html = chunkCache.get(k)
  if (html === undefined) {
    html = mdToHtml(preCleaned ?? cleanBodyForView(text))
    if (chunkCache.size > 400) chunkCache.clear()
    chunkCache.set(k, html)
  }
  return html
}
/* 稳定段清洗缓存：blocks 每帧随正文增长重算，但已切出的 head 段内容不再变化——
   原实现每帧对每个段重跑 cleanBodyForView（~20 条正则），段加起来=全文，长回答每帧都是 O(全文) 正则，
   是「输出越多越卡」的主因之一。按段位置键控 + 长度/抽样哈希校验，命中即零正则。 */
const segCleanCache = new Map<string, { rawLen: number; hash: number; clean: string }>()
function cleanSegCached(segRaw: string, key: string): string {
  const rawLen = segRaw.length
  const hash = sampledTextHash(segRaw)
  const hit = segCleanCache.get(key)
  if (hit && hit.rawLen === rawLen && hit.hash === hash) return hit.clean
  const clean = cleanBodyForView(segRaw)
  if (segCleanCache.size > 300) segCleanCache.clear()
  segCleanCache.set(key, { rawLen, hash, clean })
  return clean
}

/* 命令详情卡抽在 CommandCard.vue；这里只保留命令组/子项展示辅助函数 */
function cmdItemFailed(r: { ok?: boolean; exit?: number }): boolean {
  return isCommandFailed(r)
}
function cmdGroupFails(row: { commandGroup?: OpsRow[] }): number {
  return commandGroupFailCount(row)
}
function cmdSubText(c: OpsRow): string {
  return cleanCommandText(c.cmd || c.target || c.label)
}
function cmdSubExit(c: OpsRow): string {
  if (c.exit != null) return t('act.exitCode', { code: String(c.exit) })
  return c.meta || (c.ok === false ? t('act.fail') : '')
}

const blocks = computed<MsgBlock[]>(() => {
  const rows = opsRows.value
  const raw = props.content || ''
  const out: MsgBlock[] = []
  // 追加一个操作组：上一块也是操作组（中间没有实质文本）就并进去，避免「…」碎文本切出一串小组
  const pushOps = (grp: OpsRow[], active = false) => {
    const last = out[out.length - 1]
    if (last && last.kind === 'ops' && !active) {
      last.rows.push(...grp)
      last.summary = summarize(last.rows)
      return
    }
    out.push({ kind: 'ops', rows: grp, summary: summarize(grp), active, key: `${grp[0]?.at || 0}:${grp[0]?.kind || ''}` })
  }
  let prev = 0
  let i = 0
  while (i < rows.length) {
    const rowTl = rows[i].tl ?? 0
    // tl 超出正文长度的历史脏数据（旧版 reset 没回退锚点）：收口在上一段位置，绝不把它钳到末尾
    // （钳到末尾会把整段正文顶到最上面、所有思考/工具行挤到最下面）
    const rawTl = rowTl > raw.length ? Math.min(prev, raw.length) : Math.min(Math.max(rowTl, prev), raw.length)
    // 把插入点吸附到句子边界，避免正文被工具组从句子中间劈开
    const tl = snapToSentence(raw, prev, rawTl)
    const segRaw = raw.slice(prev, tl)
    const head = cleanSegCached(segRaw, `${prev}:${tl}`)
    if (head.trim()) {
      // 正文段（含工具之间的过渡正文）一律用正常正文样式原样穿插，绝不降格成小字限高块或隐藏
      out.push({ kind: 'text', html: renderChunk(segRaw, `${prev}:${tl}`, head), raw: segRaw, bid: prev === 0 ? 't-main' : `t-seg-${prev}` })
    }
    const grp: OpsRow[] = [rows[i]]
    i++
    // 同一时刻（吸附前的原始位置）的工具事件仍归到同一组
    while (i < rows.length && (rows[i].tl ?? 0) <= rawTl) {
      grp.push(rows[i])
      i++
    }
    pushOps(grp)
    prev = tl
  }
  const tail = raw.slice(prev)
  const tailShow = cleanBodyForView(tail)
  if (tailShow.trim() && !isTrivialText(tailShow)) {
    // 稳定前缀与尾巴分开挂载；非流式也走同一渲染器，纯文本回答收流时 stableHtml/tailHtml 字符串不变 → 0 DOM 重建
    const sp = renderStream.parts(tailShow)
    out.push({ kind: 'text', html: sp.stableHtml + sp.tailHtml, raw: tail, bid: prev === 0 ? 't-main' : `t-seg-${prev}`, stream: sp })
  }
  // 正在执行的工具：追加到末尾操作组（WorkBuddy 式「修改中 main.py +8 -0」「bash 构建中…」）
  // 之前写死 false 把实时过程全藏了；现在始终显示，让逐步干活的过程可见。
  const SHOW_TOOL_STATUS = true
  if (SHOW_TOOL_STATUS && props.streaming && props.runningTool) {
    const runKind = props.runningTool.kind
    const runCmd = runKind === '命令' && props.prep?.kind === 'cmd' ? props.prep.tail : undefined
    // 运行中的命令先做「X 式骨架预处理」：命令文本还没到也先出完整卡片骨架（命令槽 + 输出槽），
    // 半截命令在生成时用光标表达「还在写」，绝不提前摆一个误导性的「无输出」。
    const cmdText = String(runCmd || '').trim()
    const r: OpsRow = {
      kind: runKind,
      verb: '',
      target: runKind === '命令' ? (cmdText || t('act.cmdPreparing')) : props.runningTool.label,
      label: props.runningTool.label,
      cmd: runKind === '命令' ? runCmd : undefined,
      // 写入进行中也用红绿 +A -R 表达进度（WorkBuddy 同款「修改中 main.py +8 -0」），
      // 不再显示「N 行 · M 字」这种字数统计
      meta: '',
      added: props.prep && props.prep.kind === 'file' && props.prep.lines ? props.prep.lines : undefined,
      removed: props.prep && props.prep.kind === 'file' && props.prep.lines ? 0 : undefined,
      dur: 0,
      // 稳定的开始时间：blocks 每秒重算，用 Date.now() 会让运行行永远显示 1s
      at: props.runningTool.at || Date.now(),
      running: true,
    }
    const last = out[out.length - 1]
    if (last && last.kind === 'ops') {
      last.rows.push(r)
      last.summary = summarize(last.rows)
      last.active = true // 这组正在干活 → summary 文字扫光，高亮就落在这条操作上
    } else {
      out.push({ kind: 'ops', rows: [r], summary: summarize([r]), active: true, key: `${r.at}:${r.kind}` })
    }
  }
  // 收流定稿沿用同一套交错 blocks（不合并成 ops-all + 底部单一大正文块）：块 key 与 .md/.op-row DOM 原地复用，零闪动零跳动。
  // 实时思考段（liveThinkRow）已作为当前思考段的一行进 opsRows，自带左滚预览 + 扫光高亮 + 点击下拉；
  // 历史已结束分段仍由 rowSegs 的「思考过程」行承载，不重复渲染。
  return withWidgetBlocks(out)
})

/* ===== 过程折叠（WorkBuddy 式）=====
   一个大折叠行装下所有工具/思考；展开后是扁平小点，不再套 step / ops 两层。
   开合状态只由用户决定（不再随步骤数量/流式状态自动变化），避免内容来回收放。
   正文永远渲染在折叠行外面，绝不因步骤增多或工具执行而消失。 */
const wfAggOpen = ref(false)
/* 大输出窗口化：每个过程块默认只挂载最新 N 行 DOM（再多工具轮也不无限堆节点），更早的按需展开 */
const OPS_ROW_WINDOW = 50
const expandedOpKeys = ref(new Set<string>())
function opWindowKey(rows: OpsRow[]): string { return String(rows[0]?.at || 0) }
function visibleOpRows(rows: OpsRow[]): OpsRow[] {
  return windowToolRows(rows, OPS_ROW_WINDOW, expandedOpKeys.value.has(opWindowKey(rows))).rows as OpsRow[]
}
function hiddenOpCount(rows: OpsRow[]): number {
  return windowToolRows(rows, OPS_ROW_WINDOW, expandedOpKeys.value.has(opWindowKey(rows))).hidden
}
function toggleAllOps(rows: OpsRow[]): void {
  const k = opWindowKey(rows)
  const next = new Set(expandedOpKeys.value)
  if (next.has(k)) next.delete(k)
  else next.add(k)
  expandedOpKeys.value = next
}
/* 工作过程只保留一种展示：WorkBuddy / Kimi 式平铺（正文与每一步动作按时间交错）。
   原来设置里有 4 种风格，用户实际只看这一种，其余三套渲染分支留着兼容旧数据但不可达。 */
const processStyle = computed<'flat' | 'grouped' | 'collapsed' | 'hidden'>(() => (ui.processFull ? 'grouped' : 'flat'))
type OpsBlock = Extract<MsgBlock, { kind: 'ops' }>
type TextBlock = Extract<MsgBlock, { kind: 'text' }>
const opsBlocks = computed<OpsBlock[]>(() => blocks.value.filter((b): b is OpsBlock => b.kind === 'ops'))
const textBlocks = computed<TextBlock[]>(() => blocks.value.filter((b): b is TextBlock => b.kind === 'text'))

/* 工作过程时间线：
   flat（WorkBuddy 式）= 按 blocks 真实顺序把正文和每一步动作交错平铺；
   collapsed（旧版）= 动作全部并进一个「过程」折叠、正文另列。
   两种风格共用同一套 op-row 模板，靠 CSS/折叠状态切换。 */
type TimelineItem =
  | { t: 'text'; html: string; stream?: StreamRenderParts; key: string }
  | { t: 'ops'; rows: OpsRow[]; key: string }
  | { t: 'widget'; wg: WidgetItem; key: string }
const timeline = computed<TimelineItem[]>(() => {
  const wItems = blocks.value.filter((b): b is Extract<MsgBlock, { kind: 'widget' }> => b.kind === 'widget')
  // hidden：只显示正文，工具/思考/过程记录一律不暴露给用户（界面保持干净，像普通对话）
  if (processStyle.value === 'hidden') {
    const tx = textBlocks.value.map((b): TimelineItem => ({ t: 'text', html: b.html, stream: b.stream, key: b.bid }))
    return [...tx, ...wItems.map((b): TimelineItem => ({ t: 'widget', wg: b.wg, key: b.key }))]
  }
  if (processStyle.value === 'flat') {
    // append-only：直接使用 opsRows 已排好序的行，不在渲染层再折叠/合并删除行
    return blocks.value.map((b): TimelineItem => {
      if (b.kind === 'text') return { t: 'text', html: b.html, stream: b.stream, key: b.bid }
      if (b.kind === 'ops') return { t: 'ops', rows: b.rows, key: `o-${b.key}` }
      return { t: 'widget', wg: b.wg, key: b.key }
    })
  }
  if (processStyle.value === 'grouped') {
    const out: TimelineItem[] = []
    let pending: OpsRow[] = []
    const flush = (key: string) => {
      if (pending.length) out.push({ t: 'ops', rows: [...pending], key })
      pending = []
    }
    blocks.value.forEach((b, i) => {
      if (b.kind === 'ops') pending.push(...b.rows)
      else if (b.kind === 'text') {
        flush(`g${i}`)
        out.push({ t: 'text', html: b.html, stream: b.stream, key: b.bid })
      } else {
        flush(`g${i}`)
        out.push({ t: 'widget', wg: b.wg, key: b.key })
      }
    })
    flush('g-end')
    return out
  }
  const out: TimelineItem[] = []
  const rows = opsBlocks.value.flatMap((b) => b.rows)
  if (rows.length) out.push({ t: 'ops', rows, key: 'ops-all' })
  wItems.forEach((b) => out.push({ t: 'widget', wg: b.wg, key: b.key }))
  textBlocks.value.forEach((b) => out.push({ t: 'text', html: b.html, stream: b.stream, key: b.bid }))
  return out
})
/** grouped 卡片的一句话摘要：查了 N 项 → 改了 M 处 → 构建通过/命令 N 次 */
function groupSummary(rows: OpsRow[]): string {
  let read = 0, write = 0, cmd = 0, fail = 0
  for (const r of rows) {
    const n = r.count || 1
    if (r.kind === '查阅' || r.kind === '搜索' || r.kind === '图像') read += n
    else if (r.kind === '修改') write += (r.added != null || r.removed != null) ? n : n
    else if (r.kind === '执行' || r.kind === '命令') cmd += n
    if (r.commandGroup?.length) fail += commandGroupFailCount(r)
    else if ((r.ok === false && !r.warn) || (r.kind === '命令' && r.exit != null && r.exit !== 0)) fail++
  }
  const parts: string[] = []
  if (read) parts.push(t('act.readCount', { n: String(read) }))
  if (write) parts.push(t('act.writeCount', { n: String(write) }))
  if (cmd) parts.push(t('act.cmdCount', { n: String(cmd) }))
  if (!parts.length) parts.push(t('act.steps', { n: String(rows.length) }))
  if (fail) parts.push(t('act.failN', { n: String(fail) }))
  return parts.join(' → ')
}
/* 折叠行摘要：过程行的分类计数 + 总时长 */
const stepAgg = computed(() => {
  const rows = opsBlocks.value.flatMap((b) => b.rows)
  const counts = new Map<string, number>()
  let dur = 0
  let failed = 0
  for (const r of rows) {
    if (r.liveThink) continue
    counts.set(r.kind, (counts.get(r.kind) || 0) + 1)
    dur += r.dur || 0
    if (r.ok === false && !r.warn) failed++
  }
  const parts = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${kindLabel(k)} ${v}`).join(' · ')
  return { parts, dur, failed, active: opsBlocks.value.some((b) => b.active) }
})
const cleanNote = computed(() => (props.note || '').replace(/[…]+$/, '').trim())

/* ===== 实时状态行（AutoClaw 式）：亮字标签 + 输出预览暗字，长文向左滚动、亮带左→右扫过 =====
   「正在思考」作为当前思考段的内嵌行放在时间线原位置（可多段各自出现），工具一旦开始生成参数/执行
   就立即在原位收束、工具行接在后面；非思考类 note（重试/降级/等待批准等）仍走底部状态行。 */
const thinkLive = computed(
  () =>
    props.streaming &&
    !hasText.value &&
    !props.runningTool &&
    !props.editRunning &&
    (props.thinking || cleanNote.value === '正在思考' || cleanNote.value === t('act.thinking') || (!!props.reasoning && !props.reasoningDur)),
)
const isThinkNote = computed(() => cleanNote.value === '正在思考' || cleanNote.value === t('act.thinking'))
/* 正文停顿检测：非工具运行期间超过 4.5s 没有新正文/思考输出时给轻量反馈。 */
const lastTextAt = ref(Date.now())
const nowTick = ref(Date.now())
watch(() => props.content, () => { lastTextAt.value = Date.now() })
let bodyClock: number | undefined
watch(() => props.streaming, (on) => {
  if (on && bodyClock === undefined) bodyClock = window.setInterval(() => { nowTick.value = Date.now() }, 500)
  else if (!on && bodyClock !== undefined) { window.clearInterval(bodyClock); bodyClock = undefined }
}, { immediate: true })
onUnmounted(() => { if (bodyClock !== undefined) window.clearInterval(bodyClock) })
const textPaused = computed(
  () => props.streaming && !props.runningTool && !props.editRunning && nowTick.value - lastTextAt.value > 4500,
)
/** 流式光标：正文正在往外吐时，在最后一段文字末尾跟一个呼吸光标（样式在 motion.css） */
const lastTextItem = computed(() => {
  const t = timeline.value
  for (let i = t.length - 1; i >= 0; i--) {
    const item = t[i]
    if (item.t === 'text') return item
  }
  return null
})
const showCaret = computed(() => props.streaming && hasText.value && !textPaused.value)
/* 「已处理」计时：生成中按从本轮开始应答到现在的墙钟秒数每秒跳动（liveSec = elapsedSec），结束后用定格的 elapsed；旧消息缺 elapsed 才退回行间隔和 */
const processedSec = computed(() => {
  if (props.streaming) return Math.max(0, props.liveSec || 0)
  return props.elapsed ? props.elapsed / 1000 : stepAgg.value.dur
})
const processedText = computed(() => fmtTotal(processedSec.value) || (props.streaming ? '0s' : ''))

const showInlineThink = computed(
  () =>
    props.streaming &&
    !props.runningTool &&
    !props.editRunning &&
    (props.reasoningLive === true || isThinkNote.value || thinkLive.value || textPaused.value),
)
const fallbackThinkAt = ref(0)
/* 非 burst 间隙（工具执行完到下一轮思考开始之间）的「正在思考」行：秒数从进入间隙起算。
   旧版这里回落到 props.reasoningSec（整轮累计思考秒数），间隙里会显示「正在思考 · 118s」这种离谱数字。 */
watch(
  [showInlineThink, () => props.reasoningLive === true],
  ([on, live]) => {
    if (!on || live) fallbackThinkAt.value = 0
    else if (!fallbackThinkAt.value) fallbackThinkAt.value = Date.now()
  },
  { immediate: true },
)
const liveSegReasoning = computed(() => {
  const r = props.reasoning || ''
  const off = props.reasoningSegOffset || 0
  return off > 0 && off <= r.length ? r.slice(off) : r
})
const liveSegSec = computed(() => {
  if (props.reasoningLive && props.reasoningSegAt && props.reasoningSegAt > 0) {
    return Math.max(0, Math.floor((nowTick.value - props.reasoningSegAt) / 1000))
  }
  if (!fallbackThinkAt.value) return 0
  return Math.max(0, Math.floor((nowTick.value - fallbackThinkAt.value) / 1000))
})
const liveThinkRow = computed<OpsRow | null>(() => {
  if (!showInlineThink.value) return null
  const isLiveBurst = props.reasoningLive === true
  const at = (isLiveBurst ? props.reasoningSegAt : 0) || fallbackThinkAt.value || props.ts || 1
  // tl 锚点绝不超出当前可见正文：burst 起点在可见正文之后（收流排水滞后/reset 回退）时，
  // 一律收到正文末尾——「正在思考」是此刻正在发生的事，只能出现在已显示内容的尾部，
  // 绝不允许插到已完成思考链/正文段之上（时间线乱序）。
  const rawLen = (props.content || '').length
  const tl = Math.min(isLiveBurst ? (props.reasoningSegTl ?? 0) : rawLen, rawLen)
  return {
    kind: '思考',
    verb: '',
    target: t('act.thinking'),
    label: t('act.thinking'),
    meta: '',
    dur: 0,
    at,
    tl,
    ok: true,
    running: true,
    liveThink: true,
    segText: liveSegReasoning.value,
  }
})

const bottomNoteLabel = computed(() => (cleanNote.value && !isThinkNote.value ? cleanNote.value : ''))
const wlLabel = computed(() => {
  if (showInlineThink.value) {
    const sec = liveSegSec.value
    return sec > 0 ? t('act.thinkingSec', { n: String(sec) }) : t('act.thinking')
  }
  return bottomNoteLabel.value || t('act.thinking')
})
/** 思考预览：当前思考段尾部一行（跟 AutoClaw 状态行一样滚动着看） */
const wlPreview = computed(() => {
  if (!showInlineThink.value || !liveSegReasoning.value) return ''
  const tail = sanitizeReasoning(liveSegReasoning.value.slice(-260)).slice(-110)
  const nl = tail.indexOf('\n')
  const line = (nl >= 0 ? tail.slice(nl + 1) : tail).replace(/\s+/g, ' ').trim()
  // 模型用英文思考时不把英文过程漏给用户；标签本身已是「Thinking… / 正在思考」
  const latin = (line.match(/[A-Za-z]/g) || []).length
  if (line && latin / line.length > 0.6) return ''
  return line
})
/* 溢出测量：超出多少就左滚多少（写进 --wl-shift，keyframes 首尾停留循环）。
   预览在流式增长，节流重算，动画里的 var() 会实时取新值 */
const wlDetail = ref<HTMLElement | null>(null)
function setWlDetailEl(el: unknown) {
  wlDetail.value = (el as HTMLElement | null) || null
}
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
watch(showInlineThink, () => { nextTick(wlMeasure) })
/* 点开状态行 → 下拉显示完整实时输出（AutoClaw 的思考折叠），流式增长时自动贴底 */
const wlOpen = ref(false)
const wlTailText = computed(() => wlBodyLines.value.slice(-80).join('\n'))
const wlBody = ref<HTMLElement | null>(null)
function setWlBodyEl(el: unknown) {
  wlBody.value = (el as HTMLElement | null) || null
}
/* 先过 sanitizeReasoning（丢掉整行工具清单/工具调用句），再给幸存的行做工具名中文化——
   模型思考里常写「ws_write_file: xxx」，用户不想看到内部工具名 */
const wlBodyLines = computed(() =>
  humanizeToolNames(sanitizeReasoning(liveSegReasoning.value || ''))
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !/^(thinking|thought|思考)$/i.test(s)),
)
function wlScrollBody(force = false) {
  pinThinkBox(wlBody.value, force)
}
function onWlToggle(e: Event) {
  wlOpen.value = (e.target as HTMLDetailsElement).open
  // 展开（含收起后重新打开）→ 贴底看最新；之后用户上滚则停住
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

/* 底部只保留非思考类 note（重试/降级/等待批准等）：思考内嵌在时间线里，工具运行由运行行自己表达 */
const showBottomWorkLive = computed(
  () => props.streaming && !showInlineThink.value && !props.reasoningLive && !!bottomNoteLabel.value && !props.runningTool,
)

/* ===== 长文件写入的实时预览 =====
   模型生成 ws_write_file 的 content 参数时，内容是一段段流过来的，可能持续几十秒。
   旧版这里只有一行「正在写入 xxx」在闪，用户体感就是卡死；现在把已生成的部分
   实时滚出来，文件肉眼可见地长出来（行数/字数/速度同时在跳）。 */




/* 工具种类 → 线性图标（24 viewBox，13px 渲染）；思考用置顶思考块同款灯泡 */
const KIND_ICON: Record<string, string> = {
  思考: 'M12 3a6 6 0 0 0-3.6 10.8c.5.4.8 1 .8 1.6V17h5.6v-1.6c0-.6.3-1.2.8-1.6A6 6 0 0 0 12 3z M10 20h4',
  过程: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  修改: 'M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  命令: 'M4 17l6-5-6-5 M12 19h8',
  查阅: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  搜索: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M21 21l-4.3-4.3',
  图像: 'M3 5h18v14H3z M9 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z M4.5 17l4.5-4 3.5 3 3-2.5 4 3.5',
  生成: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M9 10h.01 M21 15l-5-5-9 9',
  MCP: 'M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z',
  执行: 'M13 2L4 14h6l-1 8 9-12h-6l1-8z',
}
function kindIcon(kind: string) {
  return KIND_ICON[kind] || KIND_ICON['执行']
}
/** 这一行是不是搜索（单行 verb=Searched；合并组看 children 里有没有搜索） */
function isSearchRow(row: { verb?: string; children?: { verb?: string }[] }): boolean {
  const re = /搜索|Searched/i
  if (row.children && row.children.length) return row.children.every((c) => re.test(String(c.verb || '')))
  return re.test(String(row.verb || ''))
}
/** 行首图标：读取（查阅）用眼睛、搜索用放大镜 */
function rowIcon(row: OpsRow): string {
  if (row.kind === '查阅' && isSearchRow(row)) return KIND_ICON['搜索'] || KIND_ICON['查阅']
  return kindIcon(row.kind)
}
/** 内部 kind 是中文标识（逻辑用），展示标签跟随界面语言 */
function kindLabel(kind: string): string {
  const map: Record<string, string> = {
    思考: 'act.think', 修改: 'act.edit', 命令: 'act.command', 查阅: 'act.read',
    搜索: 'act.read', 图像: 'act.viewed', 生成: 'act.exec', 执行: 'act.exec', MCP: 'act.exec',
  }
  const key = map[kind]
  return key ? t(key) : kind
}
/** 只读合并组（≥2 条才成组）：成组时才显示「查阅 N 次 / 搜索 N 次」标题；
 *  单条保持普通工具行（已读取 README.md · 第 1-50 行），不再只剩一个没有任何信息的「探索」 */
function isExploreGroup(row: OpsRow): boolean {
  return !!row.readGroup && (row.count || 1) > 1
}
/** 思考行的固定目标名「深度思考」跟随界面语言；文件名/路径等动态内容原样显示 */
function rowVerbText(row: OpsRow): string {
  if (isExploreGroup(row)) {
    const n = row.count || 1
    return isSearchRow(row) ? t('act.searchTimes', { n: String(n) }) : t('act.readTimes', { n: String(n) })
  }
  return displayVerb(row.kind, row.verb, rowDoing(row), 0, isSearchRow(row))
}

/* ===== 查阅组展开子项（Codex Explored 式）：一行一个动作 = 类型图标 + 动作词 + 目标 + 行数/命中数 ===== */
type ExploreChild = { target: string; meta: string; dur: number; ok?: boolean; verb?: string }
function exploreChildKind(ch: { verb?: string }): 'search' | 'read' | 'other' {
  const v = String(ch.verb || '')
  if (/搜索|Searched|Search|找到|Found|按需查找/.test(v)) return 'search'
  if (/已读取|已查看|Read|Viewed/.test(v)) return 'read'
  return 'other'
}
const FILE_ICON_PATH = 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6'
function exploreChildIcon(ch: { verb?: string }): string {
  const k = exploreChildKind(ch)
  if (k === 'read') return FILE_ICON_PATH
  if (k === 'search') return KIND_ICON['搜索'] || KIND_ICON['查阅']
  return KIND_ICON['查阅']
}
function exploreChildVerb(ch: { verb?: string }): string {
  const v = String(ch.verb || '')
  if (/已读取|已查看|Read|Viewed/.test(v)) return t('act.childRead')
  if (/已搜索|Searched|Search|按需查找/.test(v)) return t('act.childSearch')
  return v ? t(v) : ''
}
function exploreChildPath(ch: ExploreChild): { dir: string; name: string } | null {
  if (exploreChildKind(ch) !== 'read') return null
  const s = ch.target || ''
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  if (i < 0) return null
  return { dir: s.slice(0, i + 1), name: s.slice(i + 1) }
}

function displayTarget(row: { kind: string; target: string; cmd?: string }): string {
  if (row.kind === '思考' && row.target === '深度思考') return t('act.deepThink')
  if (row.kind === '过程' && row.target === '过程说明') return t('act.processNote')
  // 命令行摘要直接用完整 a.cmd 去掉 shell 前缀：不再显示「运行命令 cmd：…」的冗余全角前缀，
  // 也不受后端 label 里 slice(0, 36) 的半截截断影响（超长交给 CSS 省略号 + title 看全文）
  if (row.kind === '命令') return cleanCommandText(row.cmd || row.target) || row.target
  return row.target
}

/** 工具活动拆成「动作 + 目标 + 尾部说明」，目标用链接蓝等宽字，贴近参考图的执行日志 */
/** WorkBuddy 式动作文案：改文件叫「修改」、跑命令叫「运行命令」、列计划叫「整理计划」
 *  foldedCount>0 表示这是合并后的查阅组：用「查阅 N 次」这种自洽口径，
 *  不再说「N 处」——「处」在搜索命中里另有含义（命中 N 处），混用会让人误读。 */
function displayVerb(kind: string, verb: string, doing = false, foldedCount = 0, search = false) {
  if (kind === '图像') return doing ? t('act.viewing') : t('act.viewed')
  if (kind === '清单') return t('act.tidyPlan')
  if (kind === '命令') return t('act.runCommand')
  if (kind === '修改') return t('act.edit')
  if (foldedCount > 1 && kind === '查阅') return t(search ? 'act.searchTimes' : 'act.readTimes', { n: String(foldedCount) })
  // 工具动作词来自后端 label（已读取/已列出/已搜索/已写入…），中文原文作 i18n key：
  // 中文界面原样显示，英文界面查映射。正文与思考内容不在这里翻译。
  return verb ? t(verb) : verb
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
const menuStyle = ref<Record<string, string>>({})
const userEl = ref<HTMLElement | null>(null)
const pressing = ref(false)
let holdTimer: ReturnType<typeof setTimeout> | null = null
let closeHandler: ((e: Event) => void) | null = null
let startX = 0
let startY = 0

function openMenu() {
  // 菜单 Teleport 到 body，避免被消息/滚动容器的 overflow 边界裁切
  const r = (props.role === 'user' ? userEl.value : assistantEl.value)?.getBoundingClientRect()
  if (r) {
    const up = r.bottom + 56 > window.innerHeight - 8 && r.top > 64
    const vert: Record<string, string> = up ? { bottom: `${window.innerHeight - r.top + 6}px` } : { top: `${r.bottom - 10}px` }
    menuStyle.value = props.role === 'user'
      ? { right: `${Math.max(8, window.innerWidth - r.right)}px`, ...vert }
      : { left: `${Math.max(8, Math.min(r.left, window.innerWidth - 360))}px`, ...vert }
  }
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
  thinkTimers.forEach((t) => window.clearTimeout(t))
})

const copied = ref(false)
let copiedTimer: ReturnType<typeof setTimeout> | undefined
async function copy() {
  menu.value = false
  try {
    await copyText(props.content)
    toast(t('act.copied'))
    // 图标原地变成对勾，1.4 秒后换回来
    copied.value = true
    clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => (copied.value = false), 1400)
  } catch {
    toast(t('act.copyFail'))
  }
}

async function shareIt() {
  menu.value = false
  try {
    if (navigator.share) {
      await navigator.share({ text: props.content })
    } else {
      await copyText(props.content)
      toast(t('act.shareNoPanel'))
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

/* 工作区文件条目：点行 → 右面板「本轮改动」diff 视图（Kimi Code 式）；
   行尾小图标 → 全屏代码阅读器看当前完整文件 */
function openWsFile(path: string) {
  const ws = activeConv()?.ws
  if (!ws) {
    toast(t('act.noWorkspace'))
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

/* 可视化卡片清洗：只允许 SVG/HTML 的展示标签与样式属性，剥掉脚本/事件/外链。
   服务端已过滤一次，这里是前端第二层，保证模型输出再怪也伤不到页面。 */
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
   碰不到宿主 DOM/Cookie/Electron API；用 postMessage 上报高度贴合内容。 */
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
  // 高度桥：只量 body 自然内容高度（body 已被下方 CSS 压成 height:auto/min-height:0，
  // 不受 100vh 视口高度影响，彻底避免「iframe 越高→100vh 又变大→无限变高/抖动」循环）；
  // 高度没变不发消息，CSS 动画过程不刷屏。
  const bridge = `<script>(function(){var last=0,obs=false;function p(){try{var b=document.body;if(!b)return;var rect=b.getBoundingClientRect();var h=Math.ceil(Math.max(b.scrollHeight,rect.height))+4;if(h>0&&Math.abs(h-last)>1){last=h;parent.postMessage({__aivoice_wg_h:h},'*')}}catch(e){}}function r(){if(!obs&&window.ResizeObserver&&document.body){obs=true;new ResizeObserver(p).observe(document.body)}}function start(){r();p()}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);else start();window.addEventListener('load',p);setTimeout(p,80);setTimeout(p,400);setTimeout(p,1000)})();<\/script>`
  // 主题融合：画布底色直接用宿主聊天背景实色（防 iframe 默认白画布露白边），
  // 去掉 body margin/padding/100vh，color-scheme 跟随宿主深浅色（iframe 内 prefers-color-scheme 媒体查询随之生效）。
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
  // 流式输出期间 .md 每次 delta 都会重建，挂载会反复销毁 iframe、重置卡片点击状态；
  // 只在回答结束后挂载一次，卡片稳定可交互（历史消息首次渲染也走这里）。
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


const htmlBlocks = computed(() =>
  extractCodeBlocks(cleanContent.value || '').filter(
    (b) => b.lang.toLowerCase() === 'html' || /<html[\s>]|<!doctype/i.test(b.code),
  ),
)
/** 把一段 html/svg 推到右侧预览面板（PanelPreview 走 srcdoc，不依赖工作区） */
function previewCode(code: string) {
  const src = String(code || '').trim()
  if (!src) return
  window.dispatchEvent(
    new CustomEvent('aivoice-preview', {
      detail: { url: '', content: src, convId: activeConv()?.id || '' },
    }),
  )
}

function previewHtmlBlock(i = 0) {
  previewCode(htmlBlocks.value[i]?.code || '')
}

/* 代码块头部的「▶ 预览」按钮是 v-html 里的原生按钮，事件委托到 .md 上处理 */
/* 选中文本就近工具条（Gemini/Codex 式）：选中正文后浮出「复制 / 解释 / 改这里」，
 * 操作贴着内容，不用滚到消息底部找按钮。 */
const selBar = ref<{ x: number; y: number; text: string } | null>(null)
function onSelectText() {
  const sel = window.getSelection()
  const text = sel?.toString().trim() || ''
  if (!text || text.length < 2) { selBar.value = null; return }
  const range = sel?.rangeCount ? sel.getRangeAt(0) : null
  if (!range) return
  const rect = range.getBoundingClientRect()
  selBar.value = { x: Math.max(8, Math.min(rect.left + rect.width / 2, window.innerWidth - 160)), y: Math.max(8, rect.top - 40), text: text.slice(0, 1200) }
}
function askAboutSelection(kind: 'explain' | 'fix') {
  const s = selBar.value
  selBar.value = null
  window.getSelection()?.removeAllRanges()
  if (!s) return
  const label = kind === 'explain' ? t('act.explain') : t('act.fixHere')
  const instruction = kind === 'explain'
    ? t('act.explainInstruction')
    : t('act.fixInstruction')
  state.prefill = {
    text: t('act.askAboutTpl', { label, text: s.text, instruction }),
    seq: Date.now(),
  }
}
function copySelection() {
  const s = selBar.value
  selBar.value = null
  if (s) void copyText(s.text)
}
function clearSelBar(e: MouseEvent) {
  if (!(e.target as HTMLElement | null)?.closest?.('.sel-bar')) selBar.value = null
}
onMounted(() => {
  document.addEventListener('mousedown', clearSelBar)
  window.addEventListener('message', onWidgetMessage)
  mountInlineWidgets()
})
onUnmounted(() => {
  document.removeEventListener('mousedown', clearSelBar)
  window.removeEventListener('message', onWidgetMessage)
})

function onMdClick(e: MouseEvent) {
  const btn = (e.target as HTMLElement | null)?.closest?.('.code-preview')
  if (!btn) return
  e.preventDefault()
  e.stopPropagation()
  const block = btn.closest('.code-block') as HTMLElement | null
  const md = block?.closest('.md') as HTMLElement | null
  if (!block || !md) return
  const idx = Array.from(md.querySelectorAll('.code-block')).indexOf(block)
  const b = extractCodeBlocks(cleanContent.value || '')[idx]
  if (b) previewCode(b.code)
}

/* 代码块右键菜单：在右侧预览 / 复制代码（对话里的 html/svg 成品也能直接看效果） */
const codeMenu = ref<{ x: number; y: number; code: string } | null>(null)
function isPreviewableBlock(b: { lang: string; code: string }) {
  return /^(html?|svg)$/i.test(b.lang || '') || /<html[\s>]|<!doctype|<svg[\s>]/i.test(b.code || '')
}
function onMdMenu(e: MouseEvent) {
  const block = (e.target as HTMLElement | null)?.closest?.('.code-block') as HTMLElement | null
  const md = block?.closest('.md') as HTMLElement | null
  if (!block || !md) return
  const idx = Array.from(md.querySelectorAll('.code-block')).indexOf(block)
  const b = extractCodeBlocks(cleanContent.value || '')[idx]
  if (!b || !isPreviewableBlock(b)) return
  e.preventDefault()
  // 放不下时 UiMenu 会自己翻面 / 夹进视口，这里只记光标位置
  codeMenu.value = { x: e.clientX, y: e.clientY, code: b.code }
}
function closeCodeMenu() {
  codeMenu.value = null
}
function previewFromCodeMenu() {
  const m = codeMenu.value
  closeCodeMenu()
  if (m) previewCode(m.code)
}
async function copyCodeMenu() {
  const m = codeMenu.value
  closeCodeMenu()
  if (!m) return
  try {
    await copyText(m.code)
    toast(t('act.codeCopied'))
  } catch {
    toast(t('act.copyFail'))
  }
}

/* ---------------- 版本切换器（多版本回答，回答下方 ‹ n/m ›，GPT 式） ---------------- */
/* 文件变更卡：超过 3 个折叠 */
const showAllFiles = ref(false)
/* 汇总计数：优先用写入统计；没有（纯读取）就显示读取数、隐藏计数区 */
const writtenCount = computed(() => (props.wsFiles || []).filter((f) => f.written).length)
const writtenFiles = computed(() => (props.wsFiles || []).filter((f) => f.written))

/* 文件行右键菜单：在文件夹中显示 / 复制路径（Kimi Code 同款） */
const fileMenu = ref<{ x: number; y: number; path: string } | null>(null)
function onFileMenu(e: MouseEvent, f: { path: string }) {
  e.preventDefault()
  fileMenu.value = { x: e.clientX, y: e.clientY, path: f.path }
}
function closeFileMenu() {
  fileMenu.value = null
}
async function revealFile() {
  const m = fileMenu.value
  closeFileMenu()
  const ws = activeWorkspace()
  if (!m || !ws) return
  try {
    const r = await fetch(withToken('/api/ws/reveal'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ ws_id: ws.id, path: m.path }),
    })
    const j = await r.json()
    if (!j?.ok) toast(j?.error || t('act.openFail'))
  } catch {
    toast(t('act.openFail'))
  }
}
async function copyFilePath() {
  const m = fileMenu.value
  closeFileMenu()
  if (!m) return
  const ws = activeWorkspace()
  const full = ws ? ws.path.replace(/[\\/]+$/, '') + '\\' + m.path.replace(/\//g, '\\') : m.path
  try {
    await copyText(full)
    toast(t('act.pathCopied'))
  } catch {
    toast(full, 4000)
  }
}
/* 消息里的文件行也能直接送右视图预览（和文件树一致的入口） */
const PREVIEW_EXT = /\.(html?|svg|md|markdown|png|jpe?g|gif|webp|bmp|pdf)$/i
function previewable(path: string) {
  return PREVIEW_EXT.test((path || '').split(/[\\/]/).pop() || '')
}
async function previewMessageFile() {
  const m = fileMenu.value
  closeFileMenu()
  const ws = activeWorkspace()
  if (!m || !ws) return
  const name = (m.path || '').split(/[\\/]/).pop() || m.path
  const staticUrl = `/api/preview/${ws.id}/${m.path.split('/').map(encodeURIComponent).join('/')}`
  // HTML/SVG/图片/PDF 都走服务端静态资源 URL：相对 CSS/JS 才能加载（srcdoc 会变白底纯文字）。
  // 只有 MD 读文本传 content 让 PanelPreview 转 HTML。
  const isMd = /\.(md|markdown)$/i.test(name)
  let content = ''
  if (isMd) {
    try {
      const f = await wsFile(ws.id, m.path)
      content = f.text || ''
      if (f.truncated) toast(t('act.previewTruncated'))
    } catch (e: any) {
      toast(e?.message || t('act.openFail'))
      return
    }
  }
  window.dispatchEvent(new CustomEvent('aivoice-preview', {
    detail: { url: staticUrl, content, convId: activeConv()?.id || '' },
  }))
}
const anyCounts = computed(() =>
  (props.wsFiles || []).some((f) => f.written && (f.added != null || f.removed != null)),
)
/* 汇总小条：绿(增)/红(删)占比 */
const barAddPct = computed(() => {
  const t = (wsStats.value?.added || 0) + (wsStats.value?.removed || 0)
  return t ? Math.round(((wsStats.value?.added || 0) / t) * 100) : 0
})
const barRemPct = computed(() => 100 - barAddPct.value)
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
    await copyText(text)
    toast(t('act.copied'))
  } catch {
    toast(t('act.copyFail'))
  }
}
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
  // 引用资料只在最终答案输出完成后出现，过程里不常驻占位置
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
  return `<details class="sources"><summary>${t('act.citeCount', { n: String(list.length) })}</summary><ol>${items}</ol></details>`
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
  const parts = [u.model ? t('act.modelLabel', { name: String(u.model) }) : '', u.cached ? t('act.cacheHitTokens', { n: String(u.cached) }) : '',
    props.tps ? t('act.throughputTip', { n: String(props.tps) }) : '',
    u.price_source ? t('act.priceSource', { src: String(u.price_source) }) : '']
  return parts.filter(Boolean).join(' · ')
})
</script>

<template>
  <div
    v-if="role === 'user'"
    ref="userEl"
    class="msg user"
    :class="{ pressing }"
    :data-midx="index"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @pointerleave="onUp"
    @contextmenu.prevent="openMenu"
  >
    <div class="bubble">
      <div v-if="skill" class="skill-ref">📘 {{ t('act.usedSkill', { name: skill }) }}</div>
      <div v-if="files && files.length" class="file-chips">
        <span v-for="(f, i) in files" :key="i" class="file-chip">
          <span class="fb" :style="{ color: fileBadge(f.name).c, background: `color-mix(in srgb, ${fileBadge(f.name).c} 18%, transparent)` }">{{ fileBadge(f.name).t }}</span>
          {{ f.name }}
        </span>
      </div>
      <div v-if="images && images.length" class="ub-imgs">
        <img v-for="(u, i) in images" :key="i" :src="u" :alt="t('act.clickZoom')" class="zoomable" @click="openImgPreview(u, $event)" />
      </div>
      <template v-if="content">{{ content }}</template>
    </div>
    <Teleport to="body">
      <div v-if="menu" class="msg-menu user-menu" :style="menuStyle">
        <button @click="edit">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
          {{ t('act.editResend') }}
        </button>
        <button @click="copy">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
          {{ t('act.copy') }}
        </button>
      </div>
    </Teleport>
  </div>

  <div
    v-else
    ref="assistantEl"
    class="msg assistant"
    :class="{ pressing }"
    :data-midx="index"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @pointerleave="onUp"
    @contextmenu.prevent="openMenu"
  >
    <div class="assistant-body">
      <!-- 交错时间线：文本段与操作流水按发生顺序交替。
           Kimi Code 式分组：正在干活的组展开逐行显示；做完的组收成一行汇总（点开可回看） -->
      <!-- 工作过程时间线：flat=WorkBuddy 式（正文与动作交错平铺）；collapsed=旧版过程折叠 -->
      <!-- 总耗时只在顶部显示一次（WorkBuddy 式「已处理 1m46s」），各操作行不再重复带耗时 -->
      <div v-if="processedText" class="ops-total-dur">{{ t('act.processed', { t: processedText }) }}</div>
      <template v-for="item in timeline" :key="item.key">
        <div v-if="item.t === 'text'" class="md" :class="{ 'ui-stream-tail': showCaret && item === lastTextItem, 'md-no-tail': !(item.stream && item.stream.tailHtml) }" @click="onMdClick" @contextmenu="onMdMenu" @mouseup="onSelectText">
          <div class="md-stable" v-memo="[item.stream ? item.stream.stableHtml : item.html]" v-html="item.stream ? item.stream.stableHtml : item.html"></div>
          <div class="md-tail" v-html="item.stream ? item.stream.tailHtml : ''"></div>
        </div>
        <div v-else-if="item.t === 'widget'" class="wd-card">
          <div class="wd-head"><span class="wd-dot"></span><span class="wd-title">{{ item.wg.title }}</span></div>
          <iframe
            v-if="isInteractiveWidget(item.wg.code)"
            class="wd-frame"
            :srcdoc="widgetSrcDoc(item.wg.code)"
            sandbox="allow-scripts"
            referrerpolicy="no-referrer"
            scrolling="no"
          ></iframe>
          <div v-else class="wd-body" v-html="cleanWidget(item.wg.code)"></div>
        </div>
        <div v-else class="op-group" :class="{ 'op-group-flat': processStyle === 'flat', 'op-group-grouped': processStyle === 'grouped', 'op-group-collapsed': processStyle === 'collapsed' }">
          <!-- collapsed/grouped 风格显示汇总标题；flat 风格直接进入动作行 -->
          <button
            v-if="processStyle !== 'flat'"
            class="wf-agg-sum"
            @click="wfAggOpen = !wfAggOpen"
          >
            <!-- 组状态点（Claude Code 式）：进行中蓝色脉冲 / 有失败红点 / 已完成淡绿点。
                 汇总行是折叠态唯一可见的一行，状态必须在这一行上就能读出来 -->
            <span
              class="wf-agg-dot"
              :class="{ live: item.rows.some((r) => rowDoing(r)), fail: item.rows.some((r) => r.ok === false && !r.warn) }"
              aria-hidden="true"
            ></span>
            <span>{{ processStyle === 'grouped' ? groupSummary(item.rows) : t('act.process') }}</span>
            <span v-if="processStyle === 'collapsed' && stepAgg.parts" class="wf-agg-parts">· {{ stepAgg.parts }}</span>
            <span v-if="processStyle === 'collapsed' && stepAgg.failed" class="wf-agg-fail">· {{ t('act.failN', { n: String(stepAgg.failed) }) }}</span>
            <span v-if="streaming && stepAgg.active" class="wf-agg-live">{{ t('act.running') }}</span>
            <svg class="wf-agg-chev" :class="{ open: wfAggOpen }" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
          </button>
          <div v-if="processStyle === 'flat' || wfAggOpen" class="wf-agg-body">
          <button
            v-if="item.rows.length > OPS_ROW_WINDOW"
            type="button"
            class="op-earlier-btn"
            @click="toggleAllOps(item.rows)"
          >{{ hiddenOpCount(item.rows) > 0 ? `显示更早 ${hiddenOpCount(item.rows)} 条操作（已折叠）` : '收起较早的操作' }}</button>
          <template v-for="row in visibleOpRows(item.rows)" :key="cachedRowKey(item.rows, row)">
          <details
            v-if="row.liveThink"
            class="work-live"
            @toggle="onWlToggle"
          >
            <summary>
              <span class="act-ico wl-ico" aria-hidden="true"><DotMatrix16 :size="14" class="wl-dots" /></span>
              <span class="wl-line">
                <span class="wl-label st-shimmer">{{ wlLabel }}</span>
                <span v-if="wlPreview" :ref="setWlDetailEl" class="wl-detail" :style="{ '--wl-shift': wlShift + 'px' }">
                  <span class="wl-inner st-shimmer" :class="{ 'is-scroll': wlShift < 0 }">{{ wlPreview }}</span>
                </span>
              </span>
              <svg class="wl-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
            </summary>
            <div v-if="wlOpen" :ref="setWlBodyEl" class="wl-body" @scroll.passive="onThinkBoxScroll" @wheel.passive="onThinkBoxWheel">
              <div class="tt-pre">{{ wlTailText }}</div>
            </div>
          </details>
          <div v-else class="op-item-wrap">
          <details
            v-bind="rowOpenAttr(row)"
            :data-op-at="row.at"
            class="op-row"
            @toggle="onOpToggle($event, cachedRowKey(item.rows, row))"
            :class="[
              `k-${row.kind}`,
              {
                think: row.kind === '思考',
                fail: row.ok === false && !row.warn && !row.commandGroup?.length,
                warn: row.warn === true,
                'cmd-group-row': !!row.commandGroup?.length,
                'no-detail': !hasDetail(row),
                'fast-open': isHeavyDetailRow(row),
                live: streaming && row === item.rows[item.rows.length - 1],
                doing: rowDoing(row),
              },
            ]"
          >
              <summary @click="!hasDetail(row) && $event.preventDefault()">
                <span class="act-ico" aria-hidden="true">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path :d="rowIcon(row)" /></svg>
                </span>
                <span v-if="row.commandGroup?.length" class="op-verb">{{ t('act.ranCommands', { n: String(row.commandGroup.length) }) }}</span>
                <span v-else-if="rowVerbText(row)" class="op-verb">{{ rowVerbText(row) }}</span>
                <span v-if="!row.commandGroup?.length && !isExploreGroup(row)" class="op-target" :class="{ 'st-shimmer': rowDoing(row), 'op-as-verb': row.kind === '过程' || row.kind === '思考' }" :title="displayTarget(row)">{{ displayTarget(row) }}</span>
                <span v-if="row.running ? (row.added != null || row.removed != null) : (!!row.added || !!row.removed)" class="op-diff"><i v-if="row.running || row.added" class="d-add">+{{ row.added || 0 }}</i><i v-if="row.running || row.removed" class="d-rem">-{{ row.removed || 0 }}</i></span>
                <span v-if="row.meta && !row.warn && !isExploreGroup(row) && !(row.ok === false && row.kind === '修改')" class="op-meta">· {{ row.meta }}</span>
                <span v-if="row.commandGroup?.length && cmdGroupFails(row)" class="op-meta cg-fail-meta">· {{ t('act.cmdFailN', { n: String(cmdGroupFails(row)) }) }}</span>
                <span v-if="rowDoing(row)" class="op-doing" aria-hidden="true"><i></i></span>
                <span v-if="row.retries" class="op-retry-chip" :title="t('act.retryTip')">{{ t('act.retryN', { n: String(row.retries) }) }}</span>
                <svg v-if="hasDetail(row)" class="op-chev" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
                <span v-if="row.ok === false && !row.warn && !row.commandGroup?.length" class="op-status err" :title="row.meta || t('act.fail')" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></span>
                <span v-else-if="row.warn" class="op-status warn" :title="row.meta" aria-hidden="true"><i></i></span>
              </summary>
              <!-- 命令组：点开先出 N 条命令清单（各自默认收起），再点某一条才展开它的命令/输出卡 -->
              <div v-if="row.commandGroup && row.commandGroup.length && isRowBodyMounted(row, cachedRowKey(item.rows, row))" class="cg-group-detail">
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
                    <CommandCard v-if="isCgActive(cgItemKey(row, c, ci))" :cmd="c.cmd || c.target" :out="c.out" :ok="!cmdItemFailed(c)" :shell="c.shell || row.shell" />
                  </div>
                </details>
              </div>
              <div v-else-if="hasDetail(row) && (row.kind === '思考' || row.kind === '过程' || isRowBodyMounted(row, cachedRowKey(item.rows, row)))" class="op-detail" @scroll.passive="onThinkBoxScroll" @wheel.passive="onThinkBoxWheel">
                <template v-if="row.images && row.images.length">
                  <div class="od-imgs">
                    <img v-for="(u, ii) in row.images" :key="ii" :src="withToken(u)" :alt="row.target || t('act.imgPreviewAlt')" :title="t('act.clickZoom')" @click.stop="openImgPreview(withToken(u), $event)" />
                  </div>
                </template>
                <template v-else-if="row.children && row.children.length && !row.detail">
                  <div class="od-explore">
                    <div v-for="(ch, j) in row.children" :key="j" class="od-x-row" :class="{ fail: ch.ok === false }">
                      <span class="od-x-ico" aria-hidden="true">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path :d="exploreChildIcon(ch)" /></svg>
                      </span>
                      <span v-if="exploreChildVerb(ch)" class="od-x-verb">{{ exploreChildVerb(ch) }}</span>
                      <span class="od-x-target" :title="ch.target">
                        <template v-if="exploreChildPath(ch)"><span class="od-x-dir">{{ exploreChildPath(ch)?.dir }}</span><span class="od-x-name">{{ exploreChildPath(ch)?.name }}</span></template>
                        <template v-else>{{ ch.target }}</template>
                      </span>
                      <span v-if="ch.meta" class="od-x-meta">{{ ch.meta }}</span>
                    </div>
                  </div>
                </template>
                <template v-else-if="row.detail">
                  <ToolDetail v-if="isDetailActive(row, cachedRowKey(item.rows, row))" :detail="row.detail" />
                </template>
                <template v-else-if="row.kind === '进展'">
                  <div class="progress-card">
                    <div class="progress-pre">{{ thinkTextFor(row) }}</div>
                  </div>
                </template>
                <template v-else-if="row.running && row.kind === '命令'">
                  <CommandCard
                    v-if="isDetailActive(row, cachedRowKey(item.rows, row))"
                    :cmd="row.cmd || ''"
                    :out="row.out || ''"
                    :ok="true"
                    :shell="row.shell"
                    :running="true"
                    :composing="runningTool?.phase === 'composing'"
                  />
                </template>
                <template v-else-if="row.kind === '命令'">
                  <CommandCard v-if="isDetailActive(row, cachedRowKey(item.rows, row))" :cmd="row.cmd" :out="row.out" :ok="!cmdItemFailed(row)" :shell="row.shell" />
                </template>
                <template v-else-if="row.ok === false && row.meta">
                  <div class="od-err">{{ row.meta }}</div>
                </template>
                <template v-else-if="row.running && prep && prep.tail && prep.kind !== 'cmd'">
                  <div class="ac-diff">
                    <div class="ac-diff-head">
                      <template v-if="prep.kind === 'cmd'">
                        <span class="ac-path">{{ t('act.command') }}</span>
                      </template>
                      <template v-else>
                        <span class="ac-path" :title="prep.path || t('act.newFile')">{{ prep.path || t('act.newFile') }}</span>
                        <span v-if="prep.editIndex && prep.editIndex > 1" class="op-meta">· {{ t('act.editNth', { n: String(prep.editIndex) }) }}</span>
                        <span v-if="prep.field === 'old'" class="op-meta">· {{ t('act.oldSnippet') }}</span>
                        <span v-else class="op-diff"><i class="d-add">+{{ prep.lines || 0 }}</i><i class="d-rem">-0</i></span>
                      </template>
                    </div>
                    <PrepStreamBody :tail="prep.tail" :chars="prep.chars" :field-key="`${prep.path || ''}|${prep.field || ''}|${prep.editIndex || 0}`" :max-lines="80" />
                  </div>
                </template>
                <template v-else-if="row.kind === '修改' && row.diff && row.diff.length">
                  <div class="ac-diff">
                    <div class="ac-diff-head">
                      <span class="ac-path" :title="row.target"><span v-if="diffPathParts(row.target).dir" class="ac-dir">{{ diffPathParts(row.target).dir }}</span><span class="ac-file">{{ diffPathParts(row.target).file }}</span></span>
                      <span class="op-diff"><i v-if="row.added" class="d-add">+{{ row.added }}</i><i v-if="row.removed" class="d-rem">−{{ row.removed }}</i></span>
                      <button type="button" class="ac-copy" :title="t('act.copy')" @click.stop.prevent="copyDiffLines(row, $event)">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
                      </button>
                    </div>
                    <DiffLines
                      v-if="isDetailActive(row, cachedRowKey(item.rows, row))"
                      :lines="row.diff"
                      :full-lines="row.diffFull"
                      :truncated="row.diffTruncated"
                      :full-truncated="row.diffFullTruncated"
                      :target="row.target"
                    />
                  </div>
                </template>
                <template v-else-if="row.kind === '思考' || row.kind === '过程'">
                  <div class="tt-pre" v-memo="[segView(row).text]">{{ segView(row).text }}</div>
                  <button v-if="segView(row).clipped" type="button" class="dl-expand seg-more-btn" @click.stop.prevent="toggleSegFull(row)">
                    {{ segView(row).isFull ? t('act.diffCollapse') : t('act.diffExpand', { n: String(segView(row).totalLines) }) }}
                  </button>
                </template>
                <div v-else class="od-cap">{{ row.label ? t(row.label) : row.label }}</div>
              </div>
            </details>
          </div>
          </template>
          </div>
        </div>
      </template>

      <!-- 非思考类实时状态提示（重试/降级/等待批准等）：思考本身已内嵌到时间线原位置 -->
      <details v-if="showBottomWorkLive" class="work-live" @toggle="onWlToggle">
        <summary>
          <span class="act-ico wl-ico" aria-hidden="true"><DotMatrix16 :size="14" class="wl-dots" /></span>
          <span class="wl-line">
            <span class="wl-label st-shimmer">{{ wlLabel }}</span>
          </span>
          <svg class="wl-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
        </summary>
        <div v-if="wlOpen" :ref="setWlBodyEl" class="wl-body" @scroll.passive="onThinkBoxScroll" @wheel.passive="onThinkBoxWheel">
          <div class="tt-pre">{{ wlTailText }}</div>
        </div>
      </details>

      <div v-if="images && images.length" class="ub-imgs ai-imgs">
        <img v-for="(u, i) in images" :key="i" :src="u" :alt="t('act.genImgZoom')" class="zoomable" @click="openImgPreview(u, $event)" />
      </div>

      <!-- AI 修改过的工作区文件：最终交付才展示（流式过程中不挂卡，时间线里已有逐条记录） -->
      <details v-if="wsFiles && wsFiles.length && writtenCount && !streaming" class="ws-card" open>
        <summary>
          <span class="wc-ico" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
          </span>
          <span class="wc-t">{{ writtenCount ? t('act.updatedChanges', { n: String(writtenCount) }) : t('act.filesRead', { n: String(wsFiles.length) }) }}</span>
          <span v-if="wsStats && anyCounts" class="wc-diff"><i v-if="wsStats.added" class="d-add">+{{ wsStats.added }}</i><i v-if="wsStats.removed" class="d-rem">-{{ wsStats.removed }}</i></span>
          <span v-if="wsStats && anyCounts" class="wc-bar" :title="`+${wsStats.added} -${wsStats.removed}`"><i class="b-add" :style="{ width: barAddPct + '%' }"></i><i class="b-rem" :style="{ width: barRemPct + '%' }"></i></span>
          <svg class="wc-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
        </summary>
        <div class="wc-body">
          <template v-for="(f, fi) in writtenFiles" :key="f.path">
            <button
              v-if="fi < 3 || showAllFiles"
              type="button"
              class="ws-file"
              :title="f.path + ' · ' + t('在右侧打开')"
              @click="openWsFile(f.path)"
              @contextmenu.prevent="onFileMenu($event, f)"
            >
              <FileIcon :name="baseName(f.path)" :size="15" />
              <span class="wf-name">{{ baseName(f.path) }}</span>
              <span v-if="dirName(f.path)" class="wf-dir">{{ dirName(f.path) }}</span>
              <span v-if="f.written && (f.added != null || f.removed != null)" class="wf-diff">
                <i v-if="f.added" class="d-add">+{{ f.added }}</i><i v-if="f.removed" class="d-rem">-{{ f.removed }}</i>
              </span>
              <svg class="wf-open-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6" /><path d="M20 4l-9 9" /><path d="M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6" /></svg>
            </button>
          </template>
          <button v-if="writtenCount > 3" class="wc-more" @click="showAllFiles = !showAllFiles">{{ showAllFiles ? t('收起') : t('还有 {n} 个文件', { n: String(writtenCount - 3) }) }}</button>
        </div>
      </details>

      <!-- 文件行右键菜单 -->
      <UiMenu :open="!!fileMenu" :point="fileMenu" :label="t('文件操作')" @close="closeFileMenu">
        <UiMenuItem v-if="fileMenu && previewable(fileMenu.path)" @click="previewMessageFile">{{ t('act.previewRight') }}</UiMenuItem>
        <UiMenuItem @click="revealFile">{{ t('act.revealFile') }}</UiMenuItem>
        <UiMenuItem @click="copyFilePath">{{ t('act.copyPath') }}</UiMenuItem>
      </UiMenu>

      <!-- 代码块右键菜单：对话里的 html/svg 成品也能直接推右侧预览 -->
      <UiMenu :open="!!codeMenu" :point="codeMenu" :label="t('代码操作')" @close="closeCodeMenu">
        <UiMenuItem @click="previewFromCodeMenu">{{ t('act.previewSide') }}</UiMenuItem>
        <UiMenuItem @click="copyCodeMenu">{{ t('act.copyCode') }}</UiMenuItem>
      </UiMenu>

      <div v-if="sourcesHtml" class="src-holder" v-html="sourcesHtml"></div>

      <div v-if="actions && hasText" class="msg-actions">
        <!-- 消息级 Preview 按钮已移除：HTML/SVG 代码块头部自带「▶ 预览」（md.ts 注入），
             两个入口指向同一个右侧预览面板，并排出现显得重复（对齐 Codex：一个动作一个入口） -->
        <button class="speak" :aria-label="t('朗读')" @click="speakIt">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /></svg>
        </button>
        <button class="copy" :class="{ done: copied }" :aria-label="t('复制')" @click="copy">
          <svg v-if="!copied" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
          <svg v-else class="copy-ok" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
        </button>
        <button class="fork" :aria-label="t('从这条分叉')" :title="t('从当前对话分叉出新会话')" @click="forkHere">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="2"/><circle cx="18" cy="12" r="2"/><circle cx="6" cy="19" r="2"/><path d="M6 7v10M8 6c6 0 8 6 8 6"/></svg>
        </button>
        <button class="rewind" :aria-label="t('回退到这里')" :title="t('删除这条之后的消息并重新生成')" @click="rewind">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /></svg>
        </button>
        <button class="regen" :aria-label="t('重新生成')" @click="regen">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 5v5h-5" /></svg>
        </button>
        <span v-if="ts" class="msg-time">{{ fmtClock(ts) }}</span>
      </div>

      <div v-if="usage && !streaming" class="usage-line" :title="usageTitle">
        <span v-if="usage.model" class="usage-model">{{ usage.model }}</span>
        <span>↑{{ fmtTok(usage.prompt) }} ↓{{ fmtTok(usage.completion) }}</span>
        <span v-if="usage.cost != null">¥{{ fmtCost(usage.cost) }}</span>
        <span v-else>{{ t('act.noPrice') }}</span>
        <span v-if="ttft">{{ t('首字 {n}s', { n: (ttft / 1000).toFixed(1) }) }}</span>
        <span v-if="tps">{{ tps }} tok/s</span>
        <span v-if="elapsed">{{ t('耗时 {n}s', { n: (elapsed / 1000).toFixed(1) }) }}</span>
      </div>

      <div v-if="error" class="err-note">
        <div>{{ localizeServerMessage(error) }}</div>
        <div v-if="canRegen" class="err-actions">
          <button @click="regen">{{ t('act.retry') }}</button>
          <button v-if="content.trim()" @click="emit('continue', index || 0)">{{ t('act.continueGen') }}</button>
        </div>
      </div>

      <div v-if="branchCount > 1" class="ver-wrap">
        <div class="ver-nav">
          <button class="ver-btn" :disabled="branchActive <= 0" :aria-label="t('上一版本')" @click.stop="pickBranch(branchActive - 1)">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
          </button>
          <button class="ver-count" :aria-label="t('版本列表')" @click.stop="toggleRail">{{ branchActive + 1 }} / {{ branchCount }}</button>
          <button class="ver-btn" :disabled="branchActive >= branchCount - 1" :aria-label="t('下一版本')" @click.stop="pickBranch(branchActive + 1)">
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
                <span class="bp-txt">{{ branchPreviews[n - 1] || t('（空）') }}</span>
                <svg class="bp-arrow" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
              </button>
              <button v-if="canRegen" class="bp-row bp-regen" @click.stop="emit('regenerate'); railExpanded = false">
                <svg class="bp-arrow" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 5v5h-5" /></svg>
                <span class="bp-txt">{{ t('act.regenAnswer') }}</span>
              </button>
            </div>
                      </div>
        </Transition>
      </div>

  </div>


  <Teleport to="body">
    <div v-if="menu" class="msg-menu" :style="menuStyle">
      <button v-if="htmlBlocks.length" @click="previewHtmlBlock(0)">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3" /><path d="M10 9l5 3-5 3z" /></svg>
        {{ t('在右侧预览') }}
      </button>
      <button @click="speakIt">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /></svg>
        {{ t('朗读') }}
      </button>
      <button @click="copy">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
        {{ t('act.copy') }}
      </button>
      <button @click="shareIt">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V4M8 7l4-4 4 4" /><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" /></svg>
        {{ t('分享') }}
      </button>
      <button @click="regen">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 5v5h-5" /></svg>
        {{ t('重新生成') }}
      </button>
    </div>
    <div v-if="selBar" class="sel-bar" :style="{ left: selBar.x + 'px', top: selBar.y + 'px' }" @mousedown.prevent>
      <button :title="t('act.copySelection')" @click="copySelection">{{ t('act.copy') }}</button>
      <button :title="t('act.explainTip')" @click="askAboutSelection('explain')">{{ t('act.explain') }}</button>
      <button :title="t('act.fixTip')" @click="askAboutSelection('fix')">{{ t('act.fixHere') }}</button>
    </div>
    <Transition name="img-lb" @enter="onImgLbEnter" @leave="onImgLbLeave">
      <div v-if="imgPreview" class="img-lb" @click.self="closeImgPreview">
        <img :src="imgPreview" :alt="t('act.imgPreviewAlt')" @click.self="closeImgPreview" />
        <button class="img-lb-close" @click="closeImgPreview" :title="t('关闭（Esc）')">×</button>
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
.sel-bar {
  position: fixed; z-index: 250; transform: translateX(-50%);
  display: flex; gap: 2px; padding: 3px;
  border: 1px solid var(--line); border-radius: 8px; background: var(--sheet); box-shadow: var(--shadow-pop);
}
.sel-bar button {
  padding: 4px 9px; border-radius: 5px; color: var(--txt-dim); font-size: 11.5px; background: transparent;
}
.sel-bar button:hover { background: rgba(var(--accent-rgb), 0.14); color: var(--accent-text); }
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
/* 思考内容：柔和次级灰（比正文弱一档但清晰可读），置顶思考块与时间线思考行共用 */
.tt-line {
  font-size: 12px;
  line-height: 1.65;
  color: var(--txt-dim);
}
.tt-line + .tt-line {
  margin-top: 3px;
}
.tt-pre {
  margin: 0;
  font-size: 12px;
  line-height: 1.65;
  color: var(--txt-dim);
  white-space: pre-wrap;
  word-break: break-word;
}
.seg-more-btn { margin-top: 6px; }

/* 过程区顶部总耗时（WorkBuddy 式「已处理 1m46s」）：灰字，不抢正文 */
.ops-total-dur {
  margin: 2px 0 4px;
  font-size: 11.5px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
/* ===== 工作过程时间线容器 =====
   flat（WorkBuddy 式）：正文与动作交错平铺，无左边框、无汇总标题、无上下外边距
   （正文段后距已清零，工具行 summary 自身 24px 行高居中留白，再叠外边距会显得正文和命令隔太远）；
   collapsed（旧版）：动作并进一个「过程」折叠，带左边框。 */
.op-group-flat {
  margin: 0;
}
.op-group-flat .wf-agg-body {
  margin: 0 0 0 1px;
  padding-left: 0;
  border-left: 0;
}
/* grouped：每张任务卡带淡边框 + 汇总标题，点开才看逐行 */
.op-group-grouped {
  margin: 4px 0;
  padding: 4px 0 4px 8px;
  border-left: 2px solid rgba(var(--accent-rgb), 0.22);
  border-radius: 0 8px 8px 0;
  background: rgba(var(--w-rgb), 0.02);
  transition: border-color var(--dur-3) var(--ease-out);
}
/* 竖线跟着组状态走：正在干活时亮起来（这组是「活的」），
   失败时转红，做完回落成淡色——不用读文字也知道这组结束了没有 */
.op-group-grouped:has(.wf-agg-dot.live) {
  border-left-color: rgba(var(--accent-rgb), 0.6);
}
.op-group-grouped:has(.wf-agg-dot.fail) {
  border-left-color: rgba(var(--danger-rgb), 0.5);
}
.op-group-grouped .wf-agg-body {
  margin: 4px 0 0 0;
  padding-left: 0;
  border-left: 0;
}
.wf-agg-sum {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 0;
  font: inherit;
  font-size: 12px;
  color: var(--txt-dim);
  background: none;
  border: 0;
  cursor: pointer;
  list-style: none;
  user-select: none;
  text-align: left;
}
.wf-agg-sum::-webkit-details-marker {
  display: none;
}
.wf-agg-sum:hover {
  color: var(--txt);
}
/* 组状态点：5px，只有三种含义，不做第四种。
   已完成用极淡的绿（正向信号但绝不抢戏），进行中蓝色脉冲，失败红点。 */
.wf-agg-dot {
  flex: none;
  align-self: center;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--read-tint, #4ade80);
  opacity: 0.45;
  transition: background var(--dur-2) var(--ease-out);
}
.wf-agg-dot.live {
  background: #6abcff;
  opacity: 1;
  animation: doingPulse 1.6s ease-in-out infinite;
}
.wf-agg-dot.fail {
  background: var(--danger);
  opacity: 0.85;
  animation: none;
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
.wf-agg-sum .wf-agg-chev.open {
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
/* 组汇总行（Kimi Code 式「读取了 2 个文件 · 编辑了 5 处 · 23s」）：做完的组只显示这一行 */
.ops > summary.ops-sum {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 6px 3px 0;
  font-size: 12px;
  color: var(--txt-faint);
  cursor: pointer;
  list-style: none;
  user-select: none;
  border-radius: 6px;
}
.ops > summary.ops-sum::-webkit-details-marker {
  display: none;
}
.ops > summary.ops-sum:hover {
  color: var(--txt-dim);
}
.ops-sum-chev {
  flex: none;
  transition: transform 0.15s var(--ease);
}
.ops[open] > summary.ops-sum .ops-sum-chev {
  transform: rotate(180deg);
}
.ops.active > summary.ops-sum {
  color: var(--txt-dim);
}
.ops-body {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  margin-top: 2px;
}
.op-row {
  border-radius: 6px;
  /* 无常态背景/边框：扁平贴在正文里；入场不做上下位移（避免文字块 key 变化重挂载时整段「往下飘一下」） */
}
.op-row[open] {
  /* 展开后也不给整行加框，只有详情区自带底色 */
}
.op-row > summary {
  display: flex;
  /* 固定 24px 单行高度：不管目标/参数文字长短、行号说明多少都占同一行高，绝不折行撑高 */
  align-items: center;
  box-sizing: border-box;
  height: 24px;
  white-space: nowrap;
  overflow: hidden;
  gap: 8px;
  padding: 0;
  font-size: 13px;
  font-family: var(--font-ui, inherit);
  letter-spacing: 0;
  font-variant-ligatures: none;
  line-height: 1.5;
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
  white-space: nowrap;
  color: var(--txt-dim);
  font-weight: 500;
  font-family: var(--font-ui, inherit);
  letter-spacing: 0;
  font-variant-ligatures: none;
}
/* 失败/警告不改文字颜色（Kimi Code 式：整行文字保持中性，只有尾部状态图标带颜色） */
.op-row .op-status {
  flex: none;
  align-self: center;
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
/* 目标文字：正规无衬线 UI 字体 + 关闭连字，亮度提到主文字级，清晰可读 */
.op-row .op-target {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 62%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-ui, inherit);
  letter-spacing: 0;
  font-variant-ligatures: none;
  font-size: 13px;
  color: var(--txt);
  font-weight: 400;
}
/* 运行中的目标允许高亮扫光（st-shimmer 自带亮色），覆盖上面的灰 */
.op-row .op-target.st-shimmer {
  color: var(--txt);
}
/* 过程说明 / 深度思考没有独立动作词，文字放在 target 槽里：
   颜色与字重对齐左侧动作词（op-verb），不与下一行「已列出 / 运行命令」一暗一亮 */
.op-row .op-target.op-as-verb {
  color: var(--txt-dim);
  font-weight: 500;
}
.op-row .op-meta {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 42%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
.od-imgs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 4px 0 8px;
}
.od-imgs img {
  display: block;
  max-width: min(100%, 560px);
  max-height: 360px;
  width: auto;
  height: auto;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: #111;
  cursor: zoom-in;
  object-fit: contain;
}
.od-imgs img:hover {
  border-color: var(--accent);
}
/* 查阅/探索合并组的展开明细（Codex Explored 式）：一张浅底列表卡，一行 = 类型图标 + 动作词 + 目标 + 行数/命中数 */
.op-row .op-detail:has(> .od-explore) {
  /* 列表卡自带底色分层，不再挂左侧竖向虚线；起点与动作行文字对齐（21px = 图标 13 + gap 8） */
  margin: 2px 0 8px 0;
  padding: 0 0 0 21px;
  max-height: 240px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.op-row .op-detail:has(> .od-explore)::before {
  display: none;
}
.od-explore {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 4px;
  border-radius: 10px;
  background: rgba(var(--w-rgb), 0.045);
}
.od-x-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  height: 26px;
  padding: 0 7px;
  border-radius: 6px;
  transition: background 0.12s ease;
}
.od-x-row:hover {
  background: rgba(var(--w-rgb), 0.055);
}
.od-x-ico {
  flex: none;
  display: inline-flex;
  align-items: center;
  color: var(--txt-faint);
}
.od-x-verb {
  flex: none;
  font-size: 11.5px;
  color: var(--txt-faint);
  white-space: nowrap;
}
.od-x-target {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--txt);
}
.od-x-dir {
  color: var(--txt-faint);
}
.od-x-meta {
  flex: none;
  margin-left: auto;
  padding-left: 12px;
  font-size: 11px;
  color: var(--txt-faint);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.od-x-row.fail .od-x-ico,
.od-x-row.fail .od-x-target {
  color: var(--danger-soft);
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
/* 连续命令折叠组（Kimi Code 式：一行摘要 → 命令清单 → 单条 CommandCard）：全部默认收起，用户逐层点开 */
.op-row > summary .cg-fail-meta {
  color: var(--txt-faint);
}
.cg-group-detail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 6px 0 8px 20px;
  padding: 0;
  min-width: 0;
}
.cg-item {
  border: 1px solid var(--code-border, var(--line));
  border-radius: 10px;
  background: var(--code-bg-card, var(--panel));
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
  overflow: hidden;
  min-width: 0;
}
.cg-item.fail {
  border-color: rgba(var(--danger-rgb, 255, 107, 107), 0.4);
}
.cg-item > summary.cg-item-sum {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 6px 10px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--txt-dim);
  cursor: pointer;
  list-style: none;
  user-select: none;
  border-radius: 10px;
}
.cg-item[open] > summary.cg-item-sum {
  border-bottom: 1px solid var(--line);
  border-radius: 10px 10px 0 0;
}
.cg-item > summary.cg-item-sum::-webkit-details-marker {
  display: none;
}
.cg-item > summary.cg-item-sum:hover {
  background: rgba(var(--w-rgb), 0.04);
  color: var(--txt);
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
  font-size: 11px;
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
  margin: 6px;
  min-width: 0;
}
.op-row .progress-card {
  border: 1px solid rgba(var(--w-rgb), 0.3);
  border-radius: 7px;
  background: rgba(var(--w-rgb), 0.05);
  color: var(--txt);
  padding: 7px 10px;
  max-height: 260px;
  overflow: auto;
}
.op-row .progress-pre {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--txt-dim);
}
.op-earlier-btn {
  display: block;
  margin: 4px 0 4px 18px;
  padding: 3px 8px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: transparent;
  color: var(--txt-dim);
  font-size: 11.5px;
  cursor: pointer;
}
.op-earlier-btn:hover {
  background: var(--surface);
  color: var(--txt);
}
.op-row .progress-line {
  padding: 2px 0;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.op-row .od-diff {
  max-height: 260px;
  border: 1px solid var(--line);
  border-radius: 7px;
}

/* ===== 修改行的下拉 diff（Kimi Code 参考式）：路径 + 计数 + 复制，窄 +/- 符号列 + JetBrains Mono 22px 行距 ===== */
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
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--txt-faint);
  cursor: pointer;
}
.ac-copy:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.ac-lines {
  max-height: 320px;
  overflow: auto;
  padding: 4px 0 8px;
  /* 对齐 Kimi Code 官方 --font-mono-system：ui-monospace 优先（Windows 上落 Cascadia Mono），不强制 JetBrains Mono */
  font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, "Cascadia Mono", Consolas, monospace;
  font-size: 13px;
  font-weight: 400;
  line-height: 22px;
  letter-spacing: 0;
  font-feature-settings: "liga" 0, "calt" 0;
  font-variant-ligatures: none;
  background: var(--code-bg-card, var(--code-bg));
  scrollbar-width: thin;
  scrollbar-color: rgba(128, 128, 128, 0.32) transparent;
}
.ac-lines .dl {
  display: flex;
  align-items: stretch;
  width: max-content;
  min-width: 100%;
  min-height: 22px;
  line-height: 22px;
  white-space: pre;
  /* 行数窗口已由 DiffLines 虚拟滚动 + 占位条控制，不再叠 content-visibility（避免已挂载行空白不绘制） */
}
.ac-lines .dl-sign {
  flex: none;
  width: 16px;
  margin-left: 8px;
  text-align: center;
  user-select: none;
  font-weight: 400;
}
.ac-lines .dl-code {
  flex: 1;
  min-width: 0;
  padding: 0 14px 0 0;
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
  padding: 5px 14px;
  color: var(--txt-faint);
  white-space: normal;
}
.ac-lines .dl-expand {
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--accent);
  font-size: 11.5px;
  cursor: pointer;
  transition: background-color 0.16s var(--ease-out), border-color 0.16s var(--ease-out), transform 0.12s var(--ease-out);
}
.ac-lines .dl-expand:hover {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, var(--surface));
}
.ac-lines .dl-expand:active {
  transform: scale(0.97);
}

/* ===== 文件变更汇总卡（Kimi Code 式）：细标题条 + 扁平文件行，点行内联展开 diff ===== */
.ws-card {
  margin: 10px 0 4px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
}
/* 文件行右键菜单（在文件夹中显示 / 复制路径） */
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

/* ===== 文件变更卡：点文件行在右侧打开，不内联展开 ===== */
.wf-open-ico {
  flex: none;
  margin-left: auto;
  color: var(--txt-faint);
  transition: color 0.15s var(--ease);
}
.ws-file:hover .wf-open-ico {
  color: var(--txt-dim);
}
.ws-file .wf-diff + .wf-open-ico {
  margin-left: 8px;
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
  flex-wrap: wrap;
  gap: 4px 14px;
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.01em;
}
.usage-model {
  color: var(--txt-dim);
}
.msg :deep(.bubble),
.msg :deep(.md) {
  transition: transform 0.16s var(--ease-press), filter 0.16s, opacity 0.16s;
}
.skill-ref {
  display: flex;
  width: fit-content;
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
  position: fixed;
  z-index: var(--z-menu, 300);
  display: flex;
  gap: 2px;
  padding: 5px;
  border-radius: 14px;
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.3);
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
.op-group-flat .work-live {
  margin: 0;
}
.op-group-flat .work-live > summary {
  box-sizing: border-box;
  height: 24px;
  align-items: center;
  padding: 0;
}
/* 新行轻量透明淡入（纯 opacity 不改布局/scrollHeight，不引起底部滚动位移，避免横向位移回跳） */
@keyframes op-row-soft-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.op-group-flat .op-item-wrap,
.op-group-flat .work-live {
  animation: op-row-soft-in 160ms ease-out;
}
@media (prefers-reduced-motion: reduce) {
  .op-group-flat .op-item-wrap,
  .op-group-flat .work-live { animation: none; }
}
/* Codex 式收起态紧凑预览（仅 Explored 读取子项 ≤3 行；命令行严格单行不挂预览行）：单行 20px 固定高，展开 details 时隐藏 */
.op-item-wrap { min-width: 0; }
.op-col-pv {
  display: flex;
  flex-direction: column;
  padding: 0 0 2px 21px;
}
.op-item-wrap:has(> .op-row[open]) > .op-col-pv {
  display: none;
}
.op-pv-ln {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 20px;
  line-height: 20px;
  font-size: 12px;
  color: var(--txt-dim);
  white-space: nowrap;
  overflow: hidden;
}
.op-pv-tag {
  flex: none;
  font-weight: 500;
  color: var(--txt-dim);
}
.op-pv-body {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.op-col-pv.read-pv { cursor: pointer; }
.op-col-pv.read-pv:hover .op-pv-ln { color: var(--txt); }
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
   高度随内容自适应（最多 220px 再内部滚动）：短编辑只有一两行时不再显示一个 172px 的大空框，
   顶部也不再做渐隐遮罩（否则只有一行时整行会被遮掉）。 */
.wp-body {
  margin: 0;
  padding: 8px 10px;
  max-height: 220px;
  overflow: auto;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.62;
  color: #cdd6e4;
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
  width: 13px;
  height: 13px;
  align-self: center; /* 文字走基线，图标单独居中 */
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
  transition: opacity 0.2s ease, transform 0.22s var(--ease-out);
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
  transition: transform 0.28s var(--ease-out);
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
/* 图片点击放大 */
.zoomable { cursor: zoom-in; }
.img-lb {
  position: fixed;
  inset: 0;
  z-index: var(--z-lightbox);
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.86);
  padding: 5vmin;
  outline: none;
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

/* 复制成功：图标原地变成对勾，弹一下 */
.msg-actions button.copy.done{color:var(--accent)}
.msg-actions .copy-ok{animation:copyok var(--dur-2) var(--ease-spring) backwards}
@keyframes copyok{from{transform:scale(0.4);opacity:0}}

/* ===== 操作明细展开/收起：平滑展开，不再「直接弹出来」 =====
   Electron 35 / Chromium 134 支持 ::details-content + interpolate-size：
   block-size 在 0 ↔ auto 之间连续插值，配合淡入与 content-visibility 的离散过渡，
   收起时内容全程可见直到动画结束；不支持的浏览器自动退回原生瞬时展开。 */
@supports selector(::details-content) {
  .msg.assistant {
    interpolate-size: allow-keywords;
  }
  .op-row::details-content,
  .cg-item::details-content,
  .ops::details-content,
  .step::details-content,
  .think-top::details-content,
  .ws-card::details-content,
  .work-live::details-content {
    block-size: 0;
    opacity: 0;
    overflow: clip;
    transition:
      block-size var(--dur-3) var(--ease-out),
      opacity var(--dur-2) var(--ease-out),
      content-visibility var(--dur-3) allow-discrete;
  }
  .op-row[open]::details-content,
  .cg-item[open]::details-content,
  .ops[open]::details-content,
  .step[open]::details-content,
  .think-top[open]::details-content,
  .ws-card[open]::details-content,
  .work-live[open]::details-content {
    block-size: auto;
    opacity: 1;
  }
}
/* 代码 / diff / 命令输出卡：去掉 block-size 逐帧插值（长代码每次动画帧都整段重排 + ResizeObserver 风暴），直接瞬时开合。
   视角由 disclosureScroll 预计算目标后做短时纯 scrollTop 插值平滑跟过去（循环内不逐帧量 DOM）。 */
@supports selector(::details-content) {
  .op-row.fast-open::details-content,
  .cg-item::details-content {
    transition: none;
  }
}
/* 箭头旋转与展开体同步（原 0.15s 太快，看起来像瞬间跳变） */
.op-row .op-chev,
.cg-item-chev,
.ops-sum-chev,
.step-chev,
.think-top .tt-chev,
.ws-card .wc-chev,
.wl-chev,
.wf-agg-chev {
  transition: transform var(--dur-3) var(--ease-out);
}
.op-row > summary {
  transition: background-color var(--dur-2) var(--ease-out), color var(--dur-2) var(--ease-out);
}
@media (prefers-reduced-motion: reduce) {
  .op-row::details-content,
  .cg-item::details-content,
  .ops::details-content,
  .step::details-content,
  .think-top::details-content,
  .ws-card::details-content,
  .work-live::details-content,
  .op-row .op-chev,
  .cg-item-chev,
  .ops-sum-chev,
  .step-chev,
  .think-top .tt-chev,
  .ws-card .wc-chev,
  .wl-chev,
  .wf-agg-chev,
  .op-row > summary {
    transition: none;
  }
}
</style>
