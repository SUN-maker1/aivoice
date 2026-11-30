<script setup lang="ts">
import { computed, ref, watch, onUnmounted } from 'vue'
import { mdToHtml, createStreamMarkdownRenderer, escapeHtml, extractCodeBlocks } from '../lib/md'
import { speak } from '../lib/tts'
import { toast, activeConv, ui, type Source, type Usage } from '../lib/state'
import { setPanelTab } from '../lib/shell'

const props = withDefaults(
  defineProps<{
    role: 'user' | 'assistant'
  content: string
  ts?: number
  images?: string[]
  files?: { name: string; chars: number; truncated?: boolean; text?: string }[]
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
  activity?: { kind: string; label: string; ok: boolean; ts?: number; cmd?: string; out?: string; exit?: number }[]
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
  /** 流式进行中的秒数（每秒跳动，回答开始前+输出中显示） */
  liveSec?: number
  /** AI 正在写文件（「编辑中…」行 + 右侧蓝点） */
  editRunning?: boolean
  /** 思考分段：两次工具调用之间的思考各一段（操作时间线里的「思考过程 · Ns」行） */
  thinkSegs?: { sec: number; at: number }[]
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
  (e: 'edit', index: number, content: string, images?: string[]): void
  (e: 'switchBranch', idx: number): void
}>()

/* 封杀模型把伪 XML 工具调用写进正文（<tool_call>…</tool_call>）：渲染前整段剥掉，
   坚决不允许这种乱输出出现在界面上（后端 system prompt 也加了同等禁令） */
const TOOLCALL_RE = /<tool_call>[\s\S]*?<\/tool_call>/g
const cleanContent = computed(() => (props.content || '').replace(TOOLCALL_RE, '').replace(/<\/?tool_call>/g, ''))
const renderStream = createStreamMarkdownRenderer()
const html = computed(() =>
  cleanContent.value ? (props.streaming ? renderStream(cleanContent.value) : mdToHtml(cleanContent.value)) : '',
)
const hasText = computed(() => !!cleanContent.value.trim())
/** 思考块默认收起：输出阶段只留一行状态，避免原始思考文本把正文布局挤乱。
 *  想看细节再点开，展开后过滤掉模型输出里反复出现的 Thinking 占位行。 */
const reasoningLines = computed(() =>
  (props.reasoning || '')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !/^(thinking|thought|思考)$/i.test(s)),
)

/** 状态文案去掉结尾省略号，避免流式界面到处都是「…」 */
/* 工具执行中（有状态文案/编辑中/纯思考未出字）→ 摘要条左侧亮脉冲点，表明没有卡死 */
const workingNow = computed(
  () =>
    !!props.streaming &&
    (!!cleanNote.value || !!props.editRunning || !!props.thinking || (props.liveSec ?? 0) > 0),
)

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
  diff?: { t: string; s: string }[]
}
const opsRows = computed<OpsRow[]>(() => {
  const rows: OpsRow[] = []
  for (const a of props.activity || []) {
    if (a.kind === '清单') continue
    const p = actParts(a.label || '')
    rows.push({
      kind: a.kind,
      verb: p.verb,
      target: p.target || a.label || '',
      label: a.label || '',
      meta: p.tail,
      dur: 0,
      at: a.ts || 0,
      cmd: a.cmd,
      out: a.out,
      exit: a.exit,
      diff: (props.wsFiles || []).find((f) => f.written && p.target && (f.path === p.target || f.path.endsWith('/' + p.target)))?.diff,
    })
  }
  for (const sg of props.thinkSegs || []) {
    rows.push({ kind: '思考', verb: '', target: '思考过程', label: '思考过程', meta: '', dur: sg.sec, at: sg.at })
  }
  rows.sort((x, y) => (x.at || 0) - (y.at || 0))
  // 时长：到下一个操作的间隔；最后一个在流式中随 liveSec 每秒重算
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].kind === '思考' && rows[i].dur) continue
    const nextAt = i + 1 < rows.length ? rows[i + 1].at : 0
    const endAt = nextAt || (props.streaming ? Date.now() - (props.liveSec ? 0 : 0) : props.ts || Date.now())
    const base = rows[i].at || props.ts || Date.now()
    rows[i].dur = Math.max(1, Math.round(((nextAt ? nextAt : endAt) - base) / 1000))
  }
  return rows
})
const opsSummary = computed(() => {
  const c: Record<string, number> = {}
  let fail = 0
  for (const r of opsRows.value) {
    c[r.kind] = (c[r.kind] || 0) + 1
    if (r.kind === '命令' && r.exit != null && r.exit !== 0) fail++
  }
  const parts: string[] = []
  if (c['修改']) parts.push(`已写入 ${c['修改']} 个文件`)
  if (c['命令']) parts.push(`已运行 ${c['命令']} 条命令${fail ? `（${fail} 失败）` : ''}`)
  if (c['查阅']) parts.push(`查阅 ${c['查阅']} 次`)
  if (c['思考']) parts.push(`思考 ${c['思考']} 段`)
  const total = props.streaming
    ? (props.liveSec ?? 0)
    : props.elapsed
    ? Math.round(props.elapsed / 1000)
    : 0
  if (total) parts.push(`${total}s`)
  return parts.join(' · ') || '操作过程'
})
const cleanNote = computed(() => (props.note || '').replace(/[…]+$/, '').trim())

/* 工具种类 → Kimi Code 式线性图标（path 数据，12px 渲染） */
const KIND_ICON: Record<string, string> = {
  修改: 'M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  命令: 'M5 8l5 4-5 4 M12 16h7',
  查阅: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M21 21l-4.3-4.3',
  生成: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M9 10h.01 M21 15l-5-5-9 9',
  MCP: 'M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z',
  执行: 'M13 2L4 14h6l-1 8 9-12h-6l1-8z',
}
function kindIcon(kind: string) {
  return KIND_ICON[kind] || KIND_ICON['执行']
}

/** 工具活动拆成「动作 + 目标 + 尾部说明」，目标用链接蓝等宽字，贴近参考图的执行日志 */
const ACT_PREFIXES = [
  '已读取网页',
  '已创建提醒',
  '任务清单已更新',
  '已读取',
  '已写入',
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
/* 文件变更卡：超过 3 个折叠；汇总小条占比 */
const showAllFiles = ref(false)
/* 汇总计数：优先用写入统计；没有（纯读取）就显示读取数、隐藏计数区 */
const writtenCount = computed(() => (props.wsFiles || []).filter((f) => f.written).length)
const anyCounts = computed(() =>
  (props.wsFiles || []).some((f) => f.written && (f.added != null || f.removed != null)),
)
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
  return parts.slice(0, -1).join('/') || '.'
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
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @pointerleave="onUp"
    @contextmenu.prevent="openMenu"
  >
    <div class="bubble">
      <div v-if="files && files.length" class="file-chips">
        <span v-for="(f, i) in files" :key="i" class="file-chip">📄 {{ f.name }} · {{ f.chars }} 字</span>
      </div>
      <div v-if="images && images.length" class="ub-imgs">
        <img v-for="(u, i) in images" :key="i" :src="u" alt="" />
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
    <div class="assistant-body">
      <!-- 思考过程（置顶，Kimi 式）：静态时长、可展开思考链，不再跳秒 -->
      <details v-if="reasoning" class="think-top">
        <summary>
          <span class="tt-ico" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0-3.6 10.8c.5.4.8 1 .8 1.6V17h5.6v-1.6c0-.6.3-1.2.8-1.6A6 6 0 0 0 12 3z" /><path d="M10 20h4" /></svg>
          </span>
          <span v-if="streaming && !reasoningDur && !hasText">思考中…</span>
          <span v-else>思考过程{{ reasoningDur ? ` · ${reasoningDur}s` : ' ' }}</span>
          <svg class="tt-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
        </summary>
        <div class="tt-body">
          <div v-for="(line, i) in reasoningLines" :key="i" class="tt-line">{{ line }}</div>
        </div>
      </details>

      <!-- 操作时间线：收起 = 一行汇总；展开 = 每个操作一行（可再展开看内容） -->
      <details v-if="opsRows.length" class="ops" :open="streaming">
        <summary>
          <i v-if="workingNow" class="ws-pulse"></i>
          <span class="ops-sum">{{ opsSummary }}</span>
          <svg class="wc-chev2" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
        </summary>
        <div class="ops-body">
          <details v-for="(row, i) in opsRows" :key="i" class="op-row">
            <summary>
              <span class="act-ico" aria-hidden="true">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path :d="kindIcon(row.kind)" /></svg>
              </span>
              <span v-if="row.verb" class="op-verb">{{ row.verb }}</span>
              <span class="op-target" :title="row.target">{{ row.target }}</span>
              <span class="op-meta">{{ row.meta }}</span>
              <span class="op-dur">{{ row.dur }}s</span>
              <svg class="op-chev" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
            </summary>
            <div class="op-detail">
              <template v-if="row.kind === '命令'">
                <div class="od-cap">命令{{ row.exit != null ? ` · 退出码 ${row.exit}` : '' }}</div>
                <pre v-if="row.cmd" class="od-pre">{{ row.cmd }}</pre>
                <pre class="od-pre">{{ row.out || '（无输出）' }}</pre>
              </template>
              <template v-else-if="row.kind === '修改' && row.diff && row.diff.length">
                <div class="wf-diff-lines od-diff">
                  <div v-for="(ln, j) in row.diff" :key="j" class="dl" :class="{ add: ln.t === '+', del: ln.t === '-', ctx: ln.t === ' ' }">
                    <span class="dl-sign">{{ ln.t }}</span><span class="dl-txt">{{ ln.s || ' ' }}</span>
                  </div>
                </div>
              </template>
              <template v-else-if="row.kind === '思考'">
                <div class="tt-line" v-for="(line, j) in reasoningLines" :key="j">{{ line }}</div>
              </template>
              <div v-else class="od-cap">{{ row.label }}</div>
            </div>
          </details>
        </div>
      </details>

      <div v-if="streaming && cleanNote && !hasText" class="work-live">
        <span class="wl-avatar" aria-hidden="true"><i></i></span>
        <span class="wl-txt">{{ cleanNote }}</span>
      </div>

      <div v-if="html" class="md" v-html="html"></div>
      <span v-if="streaming && hasText" class="caret"></span>

      <div v-if="images && images.length" class="ub-imgs ai-imgs">
        <img v-for="(u, i) in images" :key="i" :src="u" alt="生成的图片" />
      </div>

      <!-- AI 读/写过的工作区文件：Kimi Code 式汇总卡（✏ N 个文件已修改 +A -R，点开看明细） -->
      <details v-if="wsFiles && wsFiles.length" class="ws-card" open>
  <summary>
    <span class="wc-ico" aria-hidden="true">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
    </span>
    <span class="wc-t">{{ writtenCount ? `${writtenCount} 个文件已修改` : `${wsFiles.length} 个文件已读取` }}</span>
    <span v-if="wsStats && anyCounts" class="wc-bar" :title="`+${wsStats.added} -${wsStats.removed}`"><i class="b-add" :style="{ width: barAddPct + '%' }"></i><i class="b-rem" :style="{ width: barRemPct + '%' }"></i></span>
    <span v-if="wsStats && anyCounts" class="wc-diff"><i v-if="wsStats.added" class="d-add">+{{ wsStats.added }}</i><i v-if="wsStats.removed" class="d-rem">-{{ wsStats.removed }}</i></span>
    <svg class="wc-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
  </summary>
  <div class="wc-body">
    <template v-for="(f, fi) in wsFiles" :key="f.path">
      <div v-if="fi < 3 || showAllFiles" class="wc-file">
        <button class="ws-file" @click="openWsFile(f.path)">
          <span class="wf-name">{{ baseName(f.path) }}</span>
          <span v-if="dirName(f.path)" class="wf-dir">{{ dirName(f.path) }}</span>
          <span v-if="f.written && (f.added != null || f.removed != null)" class="wf-diff">
            <i v-if="f.added" class="d-add">+{{ f.added }}</i><i v-if="f.removed" class="d-rem">-{{ f.removed }}</i>
          </span>
        </button>
        <!-- 行级 diff：红绿对照（Kimi Code 式），点行尾展开 -->
        <details v-if="f.diff && f.diff.length" class="wf-diff-box">
          <summary><span class="db-t">改动明细</span></summary>
          <div class="wf-diff-lines">
            <div v-for="(ln, i) in f.diff" :key="i" class="dl" :class="{ add: ln.t === '+', del: ln.t === '-', ctx: ln.t === ' ' }">
              <span class="dl-sign">{{ ln.t }}</span><span class="dl-txt">{{ ln.s || ' ' }}</span>
            </div>
            <div v-if="f.diffTruncated" class="dl more">… 改动超过 240 行已截断，点上方文件名打开完整文件</div>
          </div>
        </details>
      </div>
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
        <button class="regen" aria-label="重新生成" @click="regen">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 5v5h-5" /></svg>
        </button>
      </div>

      <div v-if="usage && !streaming" class="usage-line" :title="usageTitle">
        <span>↑{{ fmtTok(usage.prompt) }} ↓{{ fmtTok(usage.completion) }}</span>
        <span v-if="usage.cost != null">¥{{ fmtCost(usage.cost) }}</span>
        <span v-else>未计价</span>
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
  color: var(--accent);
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
.think-top .tt-line {
  font-size: 12px;
  line-height: 1.65;
  color: var(--txt-faint);
}
.think-top .tt-line + .tt-line {
  margin-top: 3px;
}

/* ===== 操作时间线（收起一行汇总；展开每操作一行，可再展开） ===== */
.ops {
  margin: 10px 0 6px;
}
.ops > summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 2px 0;
  font-size: 11.5px;
  color: var(--txt-faint);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.ops > summary::-webkit-details-marker {
  display: none;
}
.ops .ops-sum {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ops-body {
  margin-top: 6px;
  border-left: 2px solid var(--line-strong);
  padding: 2px 0 2px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.op-row {
  border-radius: 7px;
}
.op-row > summary {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 8px;
  font-size: 12px;
  color: var(--txt-dim);
  cursor: pointer;
  list-style: none;
  user-select: none;
  border-radius: 7px;
}
.op-row > summary::-webkit-details-marker {
  display: none;
}
.op-row > summary:hover {
  background: rgba(var(--w-rgb), 0.05);
  color: var(--txt);
}
.op-row .op-verb {
  flex: none;
  color: var(--txt);
  font-weight: 500;
}
.op-row .op-target {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--link);
}
.op-row .op-meta {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.op-row .op-dur {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.op-row .op-chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.15s var(--ease);
}
.op-row[open] .op-chev {
  transform: rotate(90deg);
}
.op-row .op-detail {
  margin: 2px 0 6px 30px;
  padding: 6px 0;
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

/* ===== 文件卡 v3：棱角分明（图3 规格） ===== */
.ws-card {
  margin: 8px 0 4px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  overflow: hidden;
}
.ws-card summary {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 10px;
  font-size: 11.5px;
  color: var(--txt-dim);
  cursor: pointer;
  list-style: none;
  user-select: none;
  border-bottom: 1px solid var(--line);
}
.ws-card .wc-ico {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
  background: transparent;
  border: none;
}
.ws-card .wc-t {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--txt);
}
.ws-card .wc-bar {
  flex: none;
  width: 36px;
  height: 3px;
  border-radius: 2px;
  overflow: hidden;
  display: inline-flex;
  background: rgba(var(--w-rgb), 0.08);
}
.ws-card .wc-bar .b-add {
  background: #7ec699;
}
.ws-card .wc-bar .b-rem {
  background: #e06c75;
}
.ws-card .wc-diff {
  display: inline-flex;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
}
.ws-card .wc-diff .d-add {
  color: #7ec699;
  font-style: normal;
}
.ws-card .wc-diff .d-rem {
  color: #e06c75;
  font-style: normal;
}
.ws-card .wc-body {
  display: flex;
  flex-direction: column;
}
.ws-card .wc-file + .wc-file .ws-file {
  border-top: 1px solid rgba(var(--w-rgb), 0.05);
}
.ws-file {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 6px 10px;
  background: transparent;
  border: none;
  border-radius: 0;
  text-align: left;
  font-size: 12px;
  cursor: pointer;
}
.ws-file:hover {
  background: rgba(var(--w-rgb), 0.04);
}
.ws-file .wf-name {
  flex: none;
  font-size: 12px;
  font-weight: 500;
  color: var(--txt);
}
.ws-file .wf-dir {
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
.ws-file .wf-diff {
  flex: none;
  display: inline-flex;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
}
.ws-file .wf-diff .d-add {
  color: #7ec699;
  font-style: normal;
}
.ws-file .wf-diff .d-rem {
  color: #e06c75;
  font-style: normal;
}
.wc-body .wc-more {
  align-self: flex-start;
  margin: 2px 0 2px 6px;
  padding: 3px 8px;
  border-radius: 4px;
  font-size: 10.5px;
  color: var(--txt-faint);
  background: transparent;
  border: none;
  cursor: pointer;
}
.wc-body .wc-more:hover {
  color: var(--txt);
  background: rgba(var(--w-rgb), 0.06);
}

/* ===== 文件卡 · 紧凑版（图4 规格） ===== */
.ws-card {
  margin: 8px 0 4px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
}
.ws-card summary {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 10px;
  font-size: 12px;
  color: var(--txt-dim);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.ws-card summary::-webkit-details-marker {
  display: none;
}
.ws-card summary:hover {
  color: var(--txt);
}
.ws-card .wc-ico {
  flex: none;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(var(--w-rgb), 0.07);
  border: 1px solid rgba(var(--w-rgb), 0.05);
  color: var(--txt-dim);
}
.ws-card .wc-t {
  font-size: 12px;
  font-weight: 600;
  color: var(--txt);
}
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
  background: #7ec699;
}
.ws-card .wc-bar .b-rem {
  background: #e06c75;
}
.ws-card .wc-diff {
  display: inline-flex;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
}
.ws-card .wc-diff .d-add {
  color: #7ec699;
  font-style: normal;
}
.ws-card .wc-diff .d-rem {
  color: #e06c75;
  font-style: normal;
}
.ws-card .wc-chev {
  margin-left: auto;
  color: var(--txt-faint);
  transition: transform 0.16s var(--ease);
}
.ws-card[open] .wc-chev {
  transform: rotate(180deg);
}
.ws-card .wc-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 2px 6px 6px;
}
.ws-file {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  border-radius: 7px;
  background: transparent;
  border: none;
  text-align: left;
  font-size: 12px;
  cursor: pointer;
}
.ws-file:hover {
  background: rgba(var(--w-rgb), 0.05);
}
.ws-file .wf-name {
  flex: none;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--txt);
}
.ws-file .wf-dir {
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
.ws-file .wf-diff {
  flex: none;
  display: inline-flex;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
}
.ws-file .wf-diff .d-add {
  color: #7ec699;
  font-style: normal;
}
.ws-file .wf-diff .d-rem {
  color: #e06c75;
  font-style: normal;
}
.wc-body .wc-more {
  align-self: flex-start;
  margin-top: 2px;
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

/* ===== 流式摘要行：无框纯文字（Kimi Code 式），左侧脉冲点表示执行中 ===== */
.work-sum {
  margin: 0 0 8px;
}
.work-sum summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 2px 0;
  font-size: 11.5px;
  color: var(--txt-faint);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.work-sum summary::-webkit-details-marker {
  display: none;
}
.work-sum .ws-txt {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.work-sum .wc-chev2 {
  margin-left: auto;
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.16s var(--ease);
}
.work-sum[open] .wc-chev2 {
  transform: rotate(180deg);
}
.work-sum-body {
  margin-top: 4px;
  padding: 6px 10px 8px;
  border-left: 2px solid var(--line-strong);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ws-pulse {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: wsum-pulse 1.1s ease-in-out infinite;
}
@keyframes wsum-pulse {
  0%,
  100% {
    opacity: 1;
    box-shadow: 0 0 0 0 rgba(var(--accent-rgb), 0.4);
  }
  50% {
    opacity: 0.5;
    box-shadow: 0 0 0 4px rgba(var(--accent-rgb), 0);
  }
}
.work-sum-body .wsum-r {
  font-size: 11.5px;
  color: var(--txt-faint);
  padding-bottom: 2px;
}

/* 编辑中：一行状态 + 右侧蓝色呼吸点 */
.edit-live {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 2px 0 8px;
  font-size: 12.5px;
  color: var(--txt-dim);
}
.edit-live .el-ico {
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(var(--w-rgb), 0.07);
  border: 1px solid rgba(var(--w-rgb), 0.05);
  color: var(--txt-dim);
}
.edit-live .el-dot {
  margin-left: auto;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  animation: editpulse 1.1s ease-in-out infinite;
}
@keyframes editpulse {
  0%,
  100% {
    opacity: 1;
    box-shadow: 0 0 0 0 rgba(var(--accent-rgb), 0.4);
  }
  50% {
    opacity: 0.5;
    box-shadow: 0 0 0 4px rgba(var(--accent-rgb), 0);
  }
}
.ws-file .wf-ro {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
.ws-file .wf-full {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
}
.ws-file .wf-full:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}

/* 汇总小条（+绿/-红 占比） */
.ws-card .wc-bar {
  flex: none;
  width: 44px;
  height: 5px;
  border-radius: 3px;
  overflow: hidden;
  display: inline-flex;
  background: rgba(var(--w-rgb), 0.08);
}
.ws-card .wc-bar i {
  display: block;
  height: 100%;
}
.ws-card .wc-bar .b-add {
  background: #7ec699;
}
.ws-card .wc-bar .b-rem {
  background: #e06c75;
}
.wc-body .wc-more {
  align-self: flex-start;
  margin-top: 2px;
  padding: 4px 10px;
  border-radius: 8px;
  font-size: 11.5px;
  color: var(--txt-faint);
  background: transparent;
  border: none;
}
.wc-body .wc-more:hover {
  color: var(--txt);
  background: rgba(var(--w-rgb), 0.06);
}
.ws-file .wf-name {
  flex: none;
  font-weight: 500;
  color: var(--txt);
}
.ws-file .wf-dir {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt-faint);
  font-size: 11px;
  direction: rtl;
  text-align: left;
}
.ws-card .wc-file {
  display: flex;
  flex-direction: column;
}

/* 行级 diff（红绿视图，Kimi Code 式） */
.wf-diff-box {
  margin: 2px 0 4px 26px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--panel);
  overflow: hidden;
}
.wf-diff-box summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  font-size: 11.5px;
  cursor: pointer;
  list-style: none;
  user-select: none;
  color: var(--txt-faint);
}
.wf-diff-box summary::-webkit-details-marker {
  display: none;
}
.wf-diff-box .db-stat {
  display: inline-flex;
  gap: 6px;
  font-family: var(--font-mono);
}
.wf-diff-box .db-t {
  margin-left: auto;
}
.wf-diff-box[open] summary {
  border-bottom: 1px solid var(--line);
}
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
  background: rgba(126, 198, 153, 0.13);
  color: #a7d8bc;
}
.wf-diff-lines .dl.add .dl-sign {
  color: #7ec699;
}
.wf-diff-lines .dl.del {
  background: rgba(224, 108, 117, 0.12);
  color: #e5a9ae;
}
.wf-diff-lines .dl.del .dl-sign {
  color: #e06c75;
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

/* 文件变更汇总卡（Kimi Code 式）：✏ N 个文件已修改 +A -R，点开明细 */
.ws-card {
  margin: 10px 0 4px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
  overflow: hidden;
}
.ws-card summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  font-size: 12.5px;
  color: var(--txt-dim);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.ws-card summary::-webkit-details-marker {
  display: none;
}
.ws-card summary:hover {
  color: var(--txt);
}
.ws-card .wc-ico {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(var(--w-rgb), 0.07);
  border: 1px solid rgba(var(--w-rgb), 0.05);
  color: var(--txt-dim);
}
.ws-card .wc-t {
  font-weight: 500;
  color: var(--txt);
}
.ws-card .wc-diff {
  display: inline-flex;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 11.5px;
}
.ws-card .wc-chev {
  margin-left: auto;
  color: var(--txt-faint);
  transition: transform 0.16s var(--ease);
}
.ws-card[open] .wc-chev {
  transform: rotate(180deg);
}
.ws-card .wc-body {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 0 10px 10px;
}

/* 文件明细行：一行一条，点击进代码阅读器 */
.ws-file {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 11px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  text-align: left;
  font-size: 12px;
}
.ws-file:active {
  background: rgba(var(--w-rgb), 0.08);
}
.wf-badge {
  flex: none;
  width: 17px;
  height: 17px;
  border-radius: 6px;
  font-size: 10.5px;
  line-height: 17px;
  text-align: center;
  background: rgba(var(--accent-rgb), 0.16);
  color: var(--accent);
}
.wf-badge.w {
  background: rgba(209, 154, 102, 0.22);
  color: #d19a66;
}
.wf-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, Consolas, monospace;
  color: var(--txt);
}
.wf-go {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}

/* 行数统计徽章：+新增（绿） / -删除（红） */
.wf-diff {
  flex: none;
  display: inline-flex;
  gap: 4px;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
}
.wf-diff .d-add,
.wc-diff .d-add,
.d-add {
  color: #7ec699;
  font-style: normal;
}
.wf-diff .d-rem,
.wc-diff .d-rem,
.d-rem {
  color: #e06c75;
  font-style: normal;
}

.work-live {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 22px;
  margin: 0 0 8px;
  font-size: 13px;
  letter-spacing: 0.01em;
}
.wl-status {
  color: var(--txt-faint);
  background: linear-gradient(
    100deg,
    var(--txt-faint) 25%,
    var(--txt) 45%,
    var(--txt) 52%,
    var(--txt-faint) 75%
  );
  background-size: 260% 100%;
  background-position: 120% 0;
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: wlshimmer 2.2s linear infinite;
}
.wl-time {
  flex: none;
  color: var(--txt-faint);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
@keyframes wlshimmer {
  from {
    background-position: 120% 0;
  }
  to {
    background-position: -120% 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .wl-status {
    animation: none;
    background: none;
    -webkit-text-fill-color: var(--txt-dim);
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
/* 工具图标（Kimi Code 式）：圆角小方块里放线性图标，单色不抢戏 */
.act-ico {
  flex: none;
  width: 21px;
  height: 21px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(var(--w-rgb), 0.07);
  border: 1px solid rgba(var(--w-rgb), 0.05);
  color: var(--txt-dim);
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
</style>
