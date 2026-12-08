<script setup lang="ts">
import { computed, ref, watch, onUnmounted, nextTick } from 'vue'
import { Teleport } from 'vue'
import { mdToHtml, createStreamMarkdownRenderer, escapeHtml, extractCodeBlocks } from '../lib/md'
import { highlightLines, langOf } from '../lib/codehl'
import { speak } from '../lib/tts'
import { toast, activeConv, activeWorkspace, ui, type Source, type Usage } from '../lib/state'
import { apiHeaders, withToken } from '../lib/api'
import { setPanelTab } from '../lib/shell'
import { humanizeToolNames } from '../lib/toolText'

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
  wsFiles?: { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffTruncated?: boolean }[]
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
  activity?: { kind: string; label: string; ok: boolean; ts?: number; secs?: number; cmd?: string; out?: string; exit?: number; added?: number; removed?: number; tl?: number }[]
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
  /** 正在执行中的工具（时间线末尾的蓝点慢闪运行行）；at = 开始时间戳 */
  runningTool?: { kind: string; label: string; at?: number } | null
  /** 长文件写入的实时预览（模型正在生成 content，边生成边显示） */
  prep?: { kind?: string; path: string; lines: number; chars: number; tail: string; cps: number; at: number } | null
  /** 思考分段：两次工具调用之间的思考各一段（操作时间线里的「思考过程 · Ns」行） */
  thinkSegs?: { sec: number; at: number; text?: string; tl?: number }[]
  /** 可视化卡片（show_widget） */
  widgets?: { title: string; code: string; loading?: string[] }[]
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
  (e: 'rewind', index: number): void
  (e: 'fork'): void
  (e: 'edit', index: number, content: string, images?: string[]): void
  (e: 'switchBranch', idx: number): void
}>()

/* 图片点击放大：用户发的图/AI 生成的图都能点开看大图（独立于 HTML 预览的 previewSrc） */
const imgPreview = ref('')
function openImgPreview(src: string) { imgPreview.value = src }
function closeImgPreview() { imgPreview.value = '' }
function onImgPreviewKey(e: KeyboardEvent) { if (e.key === 'Escape') closeImgPreview() }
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
/* 思考过程清洗：工具调用的原始标记、英文的「I'll call the tool」、裸的 <tool_call>
   都不该给用户看——工具调用已经在时间线里展示了，思考区再显示一遍很吵。 */
function cleanReasoning(s: string) {
  return humanize(stripFakeToolText(s || ''))
    .split('\n')
    .filter((line) => !/^\s*(?:工具调用|tool call|using tool|calling tool)\s*$/i.test(line.trim()))
    .filter((line) => !/^\s*(?:I'll|I will|Let me) (?:call|use) (?:the )?\w+ tool/i.test(line.trim()))
    // 工具截断/反复读文件这类过程抱怨，不是给用户的结论，不进思考区
    .filter((line) => !/(?:工具|读取|输出|文件).{0,12}截断/.test(line))
    .filter((line) => !/^\s*(?:先|现在|继续)?(?:并行|分段)?(?:读取|读一下|抓|定位|确认).{0,40}(?:文件|代码|函数|行)/.test(line.trim()))
    // 英文思考行不展示（模型偶尔用英文推理，用户看不懂也没必要看）
    .filter((line) => {
      const t = line.trim()
      if (!t) return true
      const latin = (t.match(/[A-Za-z]/g) || []).length
      return latin / t.length < 0.55
    })
    .join('\n')
    .replace(/<\|?\/?\s*DSML[^>]*>/gi, '')
    .replace(/\b(?:ws_\w+|show_widget|todo_write)\s*[<(]/g, '')
}
const cleanContent = computed(() => humanize(stripFakeToolText(props.content || '')))
const renderStream = createStreamMarkdownRenderer()
const hasText = computed(() => !!cleanContent.value.trim())
/* 时间线里每段「思考过程」展开自己的那段文本；老数据没有分段文本时回退整份思考链 */
function thinkSegLines(row: { segText?: string }) {
  const src = cleanReasoning(row.segText != null ? row.segText : props.reasoning || '')
  return src
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !/^(thinking|thought|思考)$/i.test(s))
}
/* 行有没有可展开的内容：没有就只是状态行（不再展开出一句重复的话） */
/* 运行中的写入行：第一次出现时自动展开看实时内容；用户手动收起后就不再自动顶开
   （每次 prep 更新都重设 open=true 的话，用户刚收起又被弹开，也是一种「跳」） */
const autoOpenedRows = ref(new Set<number>())
function rowOpenAttr(row: OpsRow): Record<string, boolean> {
  if (!(row.running && props.prep && props.prep.tail)) return {}
  if (autoOpenedRows.value.has(row.at)) return {}
  autoOpenedRows.value.add(row.at)
  return { open: true }
}

function hasDetail(row: OpsRow): boolean {
  if (row.children && row.children.length) return true
  // 正在生成的写入：详情就是实时内容预览（跟着长），写完自动换成红绿 diff
  if (row.running && props.prep && props.prep.tail) return true
  if (row.kind === '命令') return !!(row.cmd || row.out)
  if (row.kind === '修改') return !!(row.diff && row.diff.length)
  if (row.kind === '思考') return thinkSegLines(row).length > 0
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
  diff?: { t: string; s: string; a?: number; b?: number }[]
  diffTruncated?: boolean
  /** 修改行的 +A -R 计数（Kimi Code 式「编辑 main.py +19 -2」） */
  added?: number
  removed?: number
  /** 思考分段自己的文本（每段独立，不再是整份思考链） */
  segText?: string
  /** 事件发生时正文已输出的长度：交错时间线靠它把事件插回当时的文本位置 */
  tl?: number
  /** 工具执行失败（编辑未生效/写入失败/被拒绝等） */
  ok?: boolean
  /** 正在执行中（蓝点慢闪，代替时长） */
  running?: boolean
  /** 合并了 N 条同类事件（时间线去重：连续思考/同类工具只留一行） */
  count?: number
  /** 同类查阅（读取/搜索）合并组：每个文件一行，展开可见 */
  children?: { target: string; meta: string; dur: number; ok?: boolean }[]
  /** 服务端实测的工具执行耗时（秒）：有它就不用「距下一事件的间隔」冒充时长 */
  realDur?: number
}
/* 第一段思考在置顶大块里，时间线从第二段开始（Kimi 式） */
const rowSegs = computed(() => {
  const segs = props.thinkSegs || []
  if (props.reasoning && segs.length && segs[0].text != null) return segs.slice(1)
  return segs
})
const opsRows = computed<OpsRow[]>(() => {
  // 引用 liveSec（流式中每秒 +1）：让本 computed 每秒重算，
  // 否则没有事件进来的间隙里各行时长会冻结在最后一帧（看起来像卡死）
  void props.liveSec
  const rows: OpsRow[] = []
  for (const a of props.activity || []) {
    if (a.kind === '清单') continue
    // 列目录是纯探路动作，对用户没有信息量，不进时间线（读取/搜索/修改才值得看）
    if ((a.label || '').includes('列目录')) continue
    const p = actParts(a.label || '')
    // +N -N 计数只挂修改行：读取行同路径匹配到写入记录会错挂计数
    const wf =
      a.kind === '修改'
        ? (props.wsFiles || []).find((f) => f.written && p.target && (f.path === p.target || f.path.endsWith('/' + p.target)))
        : undefined
    rows.push({
      kind: a.kind,
      verb: p.verb,
      target: p.target || a.label || '',
      label: a.label || '',
      meta: /^[+\-\d\s]+$/.test(p.tail) ? '' : p.tail,
      dur: 0,
      realDur: typeof a.secs === 'number' ? Math.max(1, Math.round(a.secs)) : undefined,
      at: a.ts || 0,
      cmd: a.cmd,
      out: a.out,
      exit: a.exit,
      diff: wf?.diff,
      diffTruncated: wf?.diffTruncated,
      added: a.added ?? wf?.added,
      removed: a.removed ?? wf?.removed,
      tl: a.tl ?? 0,
      ok: a.ok !== false,
    })
  }
  for (const sg of rowSegs.value) {
    rows.push({ kind: '思考', verb: '', target: '思考过程', label: '思考过程', meta: '', dur: sg.sec, at: sg.at, segText: sg.text, tl: sg.tl ?? 0, ok: true })
  }
  rows.sort((x, y) => (x.at || 0) - (y.at || 0))
  // 时长：有服务端实测耗时（realDur）就用实测——「距下一个事件的间隔」会把模型憋大文件的
  // 几分钟记到上一个工具头上（「找到 0 个文件 · 9m」的假象）；没有实测的行才退回间隔估算
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].kind === '思考' && rows[i].dur) continue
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
 * 时间线去重（WorkBuddy 式）：相邻同类事件压成一行，别把「思考 → 思考 → 思考」
 * 「读文件 → 读文件」一排重复行摊在正文里。合并后保留各自详情（点开还能看），
 * 只在汇总行显示 ×N + 累计时长。
 */
function mergeAdjacent(rows: OpsRow[]): OpsRow[] {
  const out: OpsRow[] = []
  for (const r of rows) {
    const prev = out[out.length - 1]
    if (prev && !prev.running && !r.running && sameKind(prev, r)) {
      prev.count = (prev.count || 1) + 1
      prev.dur += r.dur
      // 详情合并：思考文本拼起来，命令/修改保留最近一次可展开内容
      if (r.kind === '思考') {
        prev.segText = [prev.segText, r.segText].filter(Boolean).join('\n')
      } else if (r.diff && !prev.diff) prev.diff = r.diff
      else if (r.cmd && !prev.cmd) {
        prev.cmd = r.cmd
        prev.out = r.out
        prev.exit = r.exit
      }
      continue
    }
    // 连续的同类查阅（读不同文件/多处搜索）归成一组：一行汇总「读取 4 个文件」，展开看每个文件
    if (
      prev &&
      !prev.running &&
      !r.running &&
      prev.kind === '查阅' &&
      r.kind === '查阅' &&
      prev.verb === r.verb
    ) {
      if (!prev.children) prev.children = [{ target: prev.target, meta: prev.meta, dur: prev.dur, ok: prev.ok }]
      prev.children.push({ target: r.target, meta: r.meta, dur: r.dur, ok: r.ok })
      prev.count = prev.children.length
      prev.dur += r.dur
      prev.target = prev.verb === '已读取' ? `${prev.count} 个文件` : `${prev.count} 处`
      if (r.ok === false) prev.ok = false
      continue
    }
    out.push({ ...r })
  }
  return out
}

/** 相邻的「思考」永远合并；工具则要求同类+同目标才合并，免得把不同文件揉成一行 */
function sameKind(a: OpsRow, b: OpsRow): boolean {
  if (a.kind === '思考' && b.kind === '思考') return true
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
    c[r.kind] = (c[r.kind] || 0) + 1
    if (r.ok === false || (r.kind === '命令' && r.exit != null && r.exit !== 0)) fail++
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
  const total = rows.reduce((s, r) => s + (r.dur || 0), 0)
  if (total) parts.push(fmtDur(total))
  return parts.join(' · ') || '处理中'
}

/* ===== 交错时间线（Kimi 式）：文本段与操作组按发生顺序交替渲染 =====
   事件用 tl（发生时的正文长度）插回当时的文本位置：
   文本块 → 操作组（一行汇总，可展开）→ 文本块 → …… 流式时逐条出现，不再一次性全堆在顶部 */
type MsgBlock =
  | { kind: 'text'; html: string; raw: string }
  | { kind: 'ops'; rows: OpsRow[]; summary: string; active?: boolean; key: string }
const chunkCache = new Map<string, string>()
function renderChunk(text: string, key: string): string {
  // 抽样哈希进键：多版本回答切换时同位置不同内容不会串缓存
  let h = 0
  for (let i = 0; i < text.length; i += 97) h = (h * 31 + text.charCodeAt(i)) | 0
  const k = `${key}:${text.length}:${h}`
  let html = chunkCache.get(k)
  if (html === undefined) {
    html = mdToHtml(humanize(stripFakeToolText(text)))
    chunkCache.set(k, html)
  }
  return html
}
/* 模型在两次工具调用之间常输出「…」「。」「...」这类碎文本：它们不该把时间线切成碎片组 */
function isTrivialText(s: string): boolean {
  return s.replace(/[\s.…。·、，,！!？?：:;；-]/g, '') === ''
}
/* AutoClaw 式修改卡：整段一次高亮（保住跨行注释/字符串状态），按内容缓存避免每秒重算 */
const hlCache = new Map<string, string[]>()
function diffHl(row: OpsRow): string[] {
  const diff = row.diff || []
  const key = `${langOf(row.target || '')}|${row.target}|${diff.length}|${diff[0]?.s || ''}|${diff[diff.length - 1]?.s || ''}`
  const hit = hlCache.get(key)
  if (hit) return hit
  const html = highlightLines(diff.map((d) => d.s || ' ').join('\n'), langOf(row.target || ''))
  if (hlCache.size > 60) hlCache.clear()
  hlCache.set(key, html)
  return html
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
    const tl = Math.min(Math.max(rows[i].tl ?? 0, prev), raw.length)
    const head = stripFakeToolText(raw.slice(prev, tl))
    if (head.trim() && !isTrivialText(head)) {
      out.push({ kind: 'text', html: renderChunk(raw.slice(prev, tl), `${prev}:${tl}`), raw: raw.slice(prev, tl) })
    }
    const grp: OpsRow[] = [rows[i]]
    i++
    while (i < rows.length && (rows[i].tl ?? 0) <= tl) {
      grp.push(rows[i])
      i++
    }
    pushOps(grp)
    prev = tl
  }
  const tail = raw.slice(prev)
  const tailClean = humanize(stripFakeToolText(tail))
  if (tailClean.trim() && !isTrivialText(tailClean)) {
    out.push({ kind: 'text', html: props.streaming ? renderStream(tailClean) : renderChunk(tail, `${prev}:end`), raw: tail })
  }
  // 正在执行的工具：追加到末尾操作组（Kimi 式蓝点慢闪运行行）
  const SHOW_TOOL_STATUS = false  // 工具执行过程不展示给用户（内部记录即可）
  if (SHOW_TOOL_STATUS && props.streaming && props.runningTool) {  // 工具执行过程不展示给用户（内部记录即可）
    const r: OpsRow = {
      kind: props.runningTool.kind,
      verb: '',
      target: props.runningTool.label,
      label: props.runningTool.label,
      // 写入进行中也用红绿 +A -R 表达进度（WorkBuddy 同款「修改中 main.py +8 -0」），
      // 不再显示「N 行 · M 字」这种字数统计
      meta: '',
      added: props.prep && props.prep.kind !== 'cmd' && props.prep.lines ? props.prep.lines : undefined,
      removed: props.prep && props.prep.kind !== 'cmd' && props.prep.lines ? 0 : undefined,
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
      out.push({ kind: 'ops', rows: [r], summary: summarize([r]), active: true, key: `${r.at}:${r.kind}` })
    }
  }
  return out
})

/* ===== 过程折叠（WorkBuddy 式）=====
   一个大折叠行装下所有工具/思考；展开后是扁平小点，不再套 step / ops 两层。
   开合状态只由用户决定（不再随步骤数量/流式状态自动变化），避免内容来回收放。
   正文永远渲染在折叠行外面，绝不因步骤增多或工具执行而消失。 */
const wfAggOpen = ref(false)
function onWfAggToggle(e: Event) {
  wfAggOpen.value = (e.target as HTMLDetailsElement).open
}
type OpsBlock = Extract<MsgBlock, { kind: 'ops' }>
type TextBlock = Extract<MsgBlock, { kind: 'text' }>
const opsBlocks = computed<OpsBlock[]>(() => blocks.value.filter((b): b is OpsBlock => b.kind === 'ops'))
const textBlocks = computed<TextBlock[]>(() => blocks.value.filter((b): b is TextBlock => b.kind === 'text'))

/* 展开后的扁平小点：同一动作反复出现 ≥3 次（轮询类工具）合并成一行 ×N；
   相邻同动作同目标也合并。避免「执行已下发 / 预览状态」交替刷屏几十行。 */
const flatRows = computed<OpsRow[]>(() => {
  const all = opsBlocks.value.flatMap((b) => b.rows)
  const keyOf = (r: OpsRow) => `${r.kind}|${r.verb}|${r.target}`
  const freq = new Map<string, number>()
  for (const r of all) freq.set(keyOf(r), (freq.get(keyOf(r)) || 0) + 1)
  const out: OpsRow[] = []
  for (const r of all) {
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
  return out
})

/* 折叠行摘要：过程行的分类计数 + 总时长 */
const stepAgg = computed(() => {
  const rows = opsBlocks.value.flatMap((b) => b.rows)
  const counts = new Map<string, number>()
  let dur = 0
  let failed = 0
  for (const r of rows) {
    counts.set(r.kind, (counts.get(r.kind) || 0) + 1)
    dur += r.dur || 0
    if (r.ok === false) failed++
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
/* 正文停顿检测：工具执行/思考期间没有新字进来时，正文不显示半截内容，
   只留一行「正在思考」状态（用户明确要求：正文卡住绝对不允许）。 */
const lastTextAt = ref(Date.now())
const nowTick = ref(Date.now())
watch(() => props.content, () => { lastTextAt.value = Date.now() })
const bodyClock = window.setInterval(() => { nowTick.value = Date.now() }, 500)
onUnmounted(() => window.clearInterval(bodyClock))
const textPaused = computed(
  () => props.streaming && (!!props.runningTool || !!props.editRunning || nowTick.value - lastTextAt.value > 1500),
)
const wlLabel = computed(() => (thinkLive.value || textPaused.value ? '正在思考' : cleanNote.value))
/** 思考预览：思考链尾部一行（跟 AutoClaw 状态行一样滚动着看） */
const wlPreview = computed(() => {
  if (!thinkLive.value || !props.reasoning) return ''
  const tail = cleanReasoning(props.reasoning.slice(-260)).slice(-110)
  const nl = tail.indexOf('\n')
  const line = (nl >= 0 ? tail.slice(nl + 1) : tail).replace(/\s+/g, ' ').trim()
  // 模型用英文思考时不要把英文过程漏给用户：整行英文就退回中文状态词
  const latin = (line.match(/[A-Za-z]/g) || []).length
  if (line && latin / line.length > 0.6) return '正在处理…'
  return line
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
function wlScrollBody() {
  const el = wlBody.value
  if (el) el.scrollTop = el.scrollHeight
}
function onWlToggle(e: Event) {
  wlOpen.value = (e.target as HTMLDetailsElement).open
  if (wlOpen.value) nextTick(() => wlScrollBody())
}
watch(wlBodyLines, () => {
  if (wlOpen.value) nextTick(() => wlScrollBody())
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
   模型生成 ws_write_file 的 content 参数时，内容是一段段流过来的，可能持续几十秒。
   旧版这里只有一行「正在写入 xxx」在闪，用户体感就是卡死；现在把已生成的部分
   实时滚出来，文件肉眼可见地长出来（行数/字数/速度同时在跳）。 */
const prepBody = ref<HTMLElement | null>(null)
const PREP_LINES = 14
const prepTail = computed(() => {
  const raw = (props.prep?.tail || '').replace(/\r\n/g, '\n')
  if (!raw) return ''
  const lines = raw.split('\n')
  return lines.slice(-PREP_LINES).join('\n')
})
watch(
  () => props.prep?.chars,
  () => {
    const el = prepBody.value
    if (el) el.scrollTop = el.scrollHeight
  },
)



/* 工具种类 → 线性图标（24 viewBox，13px 渲染）；思考用置顶思考块同款灯泡 */
const KIND_ICON: Record<string, string> = {
  思考: 'M12 3a6 6 0 0 0-3.6 10.8c.5.4.8 1 .8 1.6V17h5.6v-1.6c0-.6.3-1.2.8-1.6A6 6 0 0 0 12 3z M10 20h4',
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
  '已创建提醒',
  '任务清单已更新',
  '已读取',
  '已写入',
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
    if (!j?.ok) toast(j?.error || '打开失败')
  } catch {
    toast('打开失败')
  }
}
async function copyFilePath() {
  const m = fileMenu.value
  closeFileMenu()
  if (!m) return
  const ws = activeWorkspace()
  const full = ws ? ws.path.replace(/[\\/]+$/, '') + '\\' + m.path.replace(/\//g, '\\') : m.path
  try {
    await navigator.clipboard.writeText(full)
    toast('已复制路径')
  } catch {
    toast(full, 4000)
  }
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
    :data-midx="index"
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
        <span v-for="(f, i) in files" :key="i" class="file-chip">📄 {{ f.name }} · {{ f.chars }} 字</span>
      </div>
      <div v-if="images && images.length" class="ub-imgs">
        <img v-for="(u, i) in images" :key="i" :src="u" alt="点击放大" class="zoomable" @click="openImgPreview(u)" />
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
      <div v-for="(wg, wi) in (props.widgets || [])" :key="'wg' + wi" class="wd-card">
        <div class="wd-head"><span class="wd-dot"></span>{{ wg.title }}</div>
        <div class="wd-body" v-html="cleanWidget(wg.code)"></div>
      </div>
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
        <div class="wf-agg-body">
          <details
            v-for="(row, i) in flatRows"
            :key="i"
            v-bind="rowOpenAttr(row)"
            class="op-row"
            :class="[
              `k-${row.kind}`,
              {
                think: row.kind === '思考',
                fail: row.ok === false,
                'no-detail': !hasDetail(row),
                live: streaming && i === flatRows.length - 1,
                doing: rowDoing(row),
              },
            ]"
          >
              <summary @click="!hasDetail(row) && $event.preventDefault()">
                <span class="act-ico" aria-hidden="true">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path :d="kindIcon(row.kind)" /></svg>
                </span>
                <span v-if="displayVerb(row.kind, row.verb, rowDoing(row))" class="op-verb">{{ displayVerb(row.kind, row.verb, rowDoing(row)) }}</span>
                <span class="op-target" :class="{ 'st-shimmer': rowDoing(row) }" :title="row.target">{{ row.target }}</span>
                <span v-if="row.count && row.count > 1 && !row.children" class="op-count">×{{ row.count }}</span>
                <span v-if="row.added != null || row.removed != null" class="op-diff"><i class="d-add">+{{ row.added || 0 }}</i><i class="d-rem">-{{ row.removed || 0 }}</i></span>
                <span v-if="row.meta" class="op-meta">· {{ row.meta }}</span>
                <span v-if="rowDoing(row)" class="op-doing" aria-hidden="true"><i></i></span>
                <span v-if="rowDoing(row)" class="op-dur">· {{ fmtDur(runSecs(row)) }}</span>
                <span v-else-if="row.kind !== '图像'" class="op-dur">· {{ fmtDur(row.dur) }}</span>
                <svg v-if="row.ok === false" class="op-fail-x" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
                <svg v-if="hasDetail(row)" class="op-chev" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
              </summary>
              <div v-if="hasDetail(row)" class="op-detail">
                <template v-if="row.children && row.children.length">
                  <div v-for="(ch, j) in row.children" :key="j" class="od-child" :class="{ fail: ch.ok === false }">
                    <span class="od-child-t" :title="ch.target">{{ ch.target }}</span>
                    <span v-if="ch.meta" class="od-child-m">· {{ ch.meta }}</span>
                    <span class="od-child-d">· {{ fmtDur(ch.dur) }}</span>
                  </div>
                </template>
                <template v-else-if="row.kind === '命令'">
                  <div class="od-cap">命令{{ row.exit != null ? ` · 退出码 ${row.exit}` : '' }}</div>
                  <pre v-if="row.cmd" class="od-pre">{{ row.cmd }}</pre>
                  <pre class="od-pre">{{ row.out || '（无输出）' }}</pre>
                </template>
                <template v-else-if="row.running && prep && prep.tail">
                  <div class="ac-diff">
                    <div class="ac-diff-head">
                      <template v-if="prep.kind === 'cmd'">
                        <span class="ac-path">命令</span>
                      </template>
                      <template v-else>
                        <span class="ac-path" :title="prep.path || '新文件'">{{ prep.path || '新文件' }}</span>
                        <span class="op-diff"><i class="d-add">+{{ prep.lines || 0 }}</i><i class="d-rem">-0</i></span>
                      </template>
                    </div>
                    <pre ref="prepBody" class="wp-body"><code>{{ prepTail }}</code></pre>
                  </div>
                </template>
                <template v-else-if="row.kind === '修改' && row.diff && row.diff.length">
                  <div class="ac-diff">
                    <div class="ac-diff-head">
                      <span class="ac-path" :title="row.target">{{ row.target }}</span>
                      <span class="op-diff"><i v-if="row.added" class="d-add">+{{ row.added }}</i><i v-if="row.removed" class="d-rem">-{{ row.removed }}</i></span>
                    </div>
                    <div class="ac-lines">
                      <div v-for="(ln, j) in row.diff" :key="j" class="dl" :class="{ add: ln.t === '+', del: ln.t === '-', ctx: ln.t === ' ' }">
                        <span class="dl-no">{{ ln.a || '' }}</span>
                        <span class="dl-no">{{ ln.b || '' }}</span>
                        <span class="dl-code" v-html="diffHl(row)[j]"></span>
                      </div>
                      <div v-if="row.diffTruncated" class="dl more">… 改动超过 240 行已截断，点文件条目看完整文件</div>
                    </div>
                  </div>
                </template>
                <template v-else-if="row.kind === '思考'">
                  <div class="tt-line" v-for="(line, j) in thinkSegLines(row)" :key="j">{{ line }}</div>
                </template>
                <div v-else class="od-cap">{{ row.label }}</div>
              </div>
            </details>
        </div>
      </details>

      <!-- 正文：始终可见（不因步骤数量、工具执行或流式暂停而折叠/消失） -->
      <div v-for="(blk, i) in textBlocks" :key="'tx' + i" class="md" v-html="blk.html"></div>

      <!-- AutoClaw 式实时状态行：收起 = 亮字标签 + 预览滚动扫光；点开下拉看完整实时输出 -->
      <details v-if="showWorkLive" class="work-live" @toggle="onWlToggle">
        <summary>
          <span class="wl-line">
            <span class="wl-label st-shimmer">{{ wlLabel }}</span>
            <span v-if="wlPreview" ref="wlDetail" class="wl-detail" :style="{ '--wl-shift': wlShift + 'px' }">
              <span class="wl-inner st-shimmer" :class="{ 'is-scroll': wlShift < 0 }">{{ wlPreview }}</span>
            </span>
          </span>
          <svg class="wl-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
        </summary>
        <div v-if="wlOpen" ref="wlBody" class="wl-body">
          <div v-for="(line, i) in wlBodyLines" :key="i" class="tt-line">{{ line }}</div>
        </div>
      </details>

      <div v-if="images && images.length" class="ub-imgs ai-imgs">
        <img v-for="(u, i) in images" :key="i" :src="u" alt="生成的图片，点击放大" class="zoomable" @click="openImgPreview(u)" />
      </div>

      <!-- AI 修改过的工作区文件：最终交付才展示（流式过程中不挂卡，时间线里已有逐条记录） -->
      <details v-if="wsFiles && wsFiles.length && writtenCount && !streaming" class="ws-card" open>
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
          <template v-for="(f, fi) in writtenFiles" :key="f.path">
            <button
              v-if="fi < 3 || showAllFiles"
              class="ws-file"
              :title="f.path + '（右键：在文件夹中显示）'"
              @click="openWsFile(f.path)"
              @contextmenu="onFileMenu($event, f)"
            >
              <span class="wf-name">{{ baseName(f.path) }}</span>
              <span v-if="dirName(f.path)" class="wf-dir">{{ dirName(f.path) }}</span>
              <span v-if="f.written && (f.added != null || f.removed != null)" class="wf-diff">
                <i v-if="f.added" class="d-add">+{{ f.added }}</i><i v-if="f.removed" class="d-rem">-{{ f.removed }}</i>
              </span>
            </button>
          </template>
          <button v-if="writtenCount > 3" class="wc-more" @click="showAllFiles = !showAllFiles">{{ showAllFiles ? '收起' : `还有 ${writtenCount - 3} 个文件` }}</button>
        </div>
      </details>

      <!-- 文件行右键菜单 -->
      <Teleport to="body">
        <div v-if="fileMenu" class="wf-menu-bd" @pointerdown="closeFileMenu" @contextmenu.prevent="closeFileMenu">
          <div class="wf-menu" :style="{ left: fileMenu.x + 'px', top: fileMenu.y + 'px' }" @pointerdown.stop>
            <button @click="revealFile">在文件夹中显示</button>
            <button @click="copyFilePath">复制路径</button>
          </div>
        </div>
      </Teleport>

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
        <span v-if="ttft">首字 {{ (ttft / 1000).toFixed(1) }}s</span>
        <span v-if="tps">{{ tps }} tok/s</span>
        <span v-if="elapsed">耗时 {{ (elapsed / 1000).toFixed(1) }}s</span>
      </div>

      <div v-if="sourcesHtml" class="src-holder" v-html="sourcesHtml"></div>

      <div v-if="error" class="err-note">{{ error }}</div>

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
    <Transition name="pv">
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
  color: var(--txt-faint);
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
  color: var(--danger, #d9534f);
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
  color: var(--txt-faint);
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
  color: var(--txt-faint);
  font-weight: 400;
}
/* 失败的工具调用（编辑未生效/被拒绝等）：动词和目标标红 + 行尾红 ✕ */
.op-row.fail .op-verb,
.op-row.fail .op-target {
  color: var(--danger);
}
.op-row .op-fail-x {
  flex: none;
  color: var(--danger);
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
.op-row[open] .op-chev {
  transform: rotate(180deg);
}
.op-row .op-detail {
  margin: 2px 0 6px 20px;
  padding: 6px 0;
}
/* 查阅合并组的展开明细：一行一个文件 */
.od-child {
  display: flex;
  align-items: baseline;
  gap: 5px;
  padding: 2px 0;
  font-size: 12px;
  color: var(--txt-dim);
  min-width: 0;
}
.od-child-t {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  color: var(--accent-text);
}
.od-child-m,
.od-child-d {
  flex: none;
  color: var(--txt-faint);
  font-size: 11px;
}
.od-child.fail .od-child-t {
  color: var(--danger);
}
/* 思考行的下拉详情限高滚动，长思考流不会把消息撑开 */
.op-row.think .op-detail {
  max-height: 260px;
  overflow-y: auto;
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
  background: #0b0b0d;
  border: 1px solid var(--line);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 260px;
  overflow: auto;
  color: #c9d1d9;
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
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  background: #0b0b0d;
}
.ac-diff-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--line);
  background: rgba(var(--w-rgb), 0.04);
}
.ac-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--txt);
}
.ac-lines {
  max-height: 320px;
  overflow: auto;
  padding: 5px 0;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
}
.ac-lines .dl {
  display: flex;
  align-items: baseline;
  white-space: pre;
}
.ac-lines .dl-no {
  flex: none;
  width: 30px;
  padding-right: 6px;
  text-align: right;
  color: var(--txt-faint);
  opacity: 0.7;
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.ac-lines .dl-code {
  flex: 1;
  min-width: 0;
  padding: 0 10px 0 6px;
}
.ac-lines .dl.add {
  background: rgba(63, 185, 80, 0.13);
}
.ac-lines .dl.del {
  background: rgba(248, 81, 73, 0.12);
}
.ac-lines .dl.add .dl-code {
  color: var(--diff-add-txt);
}
.ac-lines .dl.del .dl-code {
  color: var(--diff-del-txt);
}
.ac-lines .dl.ctx .dl-code {
  color: var(--txt-dim);
}
.ac-lines .dl.more {
  padding: 5px 10px;
  color: var(--txt-faint);
  white-space: normal;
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
.wf-menu-bd {
  position: fixed;
  inset: 0;
  z-index: 300;
}
.wf-menu {
  position: fixed;
  min-width: 150px;
  padding: 5px;
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: var(--shadow-pop);
  display: flex;
  flex-direction: column;
}
.wf-menu button {
  text-align: left;
  padding: 7px 12px;
  border-radius: 7px;
  font-size: 12.5px;
  color: var(--txt-dim);
}
.wf-menu button:hover {
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--txt);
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
  border-top: 1px solid rgba(var(--w-rgb), 0.05);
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
  gap: 4px;
  padding: 5px 10px;
  border-radius: 10px;
  background: rgba(var(--w-rgb), 0.08);
  font-size: 12.5px;
  color: var(--txt-dim);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  min-height: 22px;
  margin: 0 0 8px;
  font-size: 13px;
  letter-spacing: 0.01em;
}
.work-live > summary {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.work-live > summary::-webkit-details-marker {
  display: none;
}
.work-live .wl-line {
  flex: 1 1 auto;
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
}
/* 运行中的写入行：详情里直接滚出正在生成的内容（不再单独占一张卡，避免上下跳） */
.wp-body {
  margin: 0;
  padding: 8px 10px;
  height: 172px;
  overflow: hidden;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.62;
  color: var(--txt-dim);
  white-space: pre;
  tab-size: 2;
  -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 30px);
  mask-image: linear-gradient(to bottom, transparent 0, #000 30px);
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
  flex: 1 1 auto;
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
  color: var(--txt-faint);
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
  z-index: 9999;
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
}
.img-lb-close:hover { background: rgba(255, 255, 255, 0.22); }

/* 可视化卡片 */
.wd-card{border:1px solid var(--line);border-radius:12px;background:var(--bg-soft);margin:10px 0;overflow:hidden}
.wd-head{display:flex;align-items:center;gap:8px;padding:9px 13px;font-size:12.5px;color:var(--txt-dim);border-bottom:1px solid var(--line);background:var(--surface-2)}
.wd-dot{width:6px;height:6px;border-radius:50%;background:var(--accent);flex:none}
.wd-body{padding:12px 13px;overflow-x:auto;font-size:13px;color:var(--txt);user-select:text;-webkit-user-select:text;cursor:text}
.wd-body svg text{user-select:text;-webkit-user-select:text}
.wd-body code,.wd-body pre{font-family:var(--font-mono,monospace);white-space:pre-wrap;word-break:break-word}
.wd-body div{overflow-wrap:anywhere}
.wd-body svg{width:100%;height:auto;display:block}
.wd-body svg text{font-family:var(--font-sans)}
</style>
