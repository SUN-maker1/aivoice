<script setup lang="ts">
/** 命令详情卡（Kimi Code 式：顶栏 shell 名/复制、独立命令块、输出分区 + 底部展开栏）。
 *  单条命令行与命令折叠组内的子项共用，预览展开/复制状态各自独立。
 *  大输出：小批首屏即时渲染，其余按 rAF 分批补齐；代码高亮只对已挂载窗口增量计算，
 *  行节点按批次进入 DOM，避免单次挂载几千行卡死主线程。 */
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { buildCommandOutputPreview, termLineSegs } from '../lib/codePreview'
import { highlightLinesStream, createStreamHLCache } from '../lib/codehl'
import { cleanCommandText, shellKindLabel } from '../lib/toolGrouping'
import { t } from '../lib/i18n'
import { toast } from '../lib/state'
import { copyText } from '../lib/clipboard'
import UiSkeleton from './ui/UiSkeleton.vue'

const props = withDefaults(defineProps<{
  cmd?: string
  out?: string
  ok?: boolean
  /** 后端执行 shell 类型（cmd / powershell 等），a.cmd 本身不带 cmd: 前缀时用它识别卡片标题 */
  shell?: string
  /** 运行中骨架模式（X 式预处理）：命令参数生成 / 执行等待输出阶段先出完整卡片框架与骨架占位 */
  running?: boolean
  /** 命令参数仍在流式生成中（命令还没写完：已有部分跟打字光标，无文字时出骨架条） */
  composing?: boolean
}>(), { running: false, composing: false })

const INITIAL_BATCH = 160
const NEXT_BATCH = 400

const info = computed(() => buildCommandOutputPreview(props.cmd || '', props.out || ''))
const lineCount = computed(() => cmdLines(props.out).length)
const cleanCmd = computed(() => cleanCommandText(props.cmd))
const kindLabel = computed(() => {
  const k = String(props.shell || '').trim().toLowerCase()
  if (k === 'cmd') return 'CMD'
  if (k === 'powershell' || k === 'pwsh') return 'PowerShell'
  if (k === 'bash' || k === 'sh' || k === 'zsh') return 'Shell'
  return shellKindLabel(props.cmd, t('act.command'))
})
// 默认自动折行（长路径/长句完整显示）；点「原始对齐」切到 pre 列对齐横向滚动
const wrapLines = ref(true)
const effectivePre = computed(() => !wrapLines.value)
const showOutSkeleton = computed(() => props.running && lineCount.value === 0)
const statusText = computed(() => (props.composing ? t('act.cmdGenerating') : t('act.cmdExecuting')))

const mountedCount = ref(INITIAL_BATCH)
const htmlCacheMap = shallowRef<Record<number, string>>({})
let rafId: number | null = null

function cancelPendingBatch() {
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
}

function scheduleFill() {
  cancelPendingBatch()
  const total = info.value.rawLines.length
  const code = info.value.isCode
  if (!code) {
    mountedCount.value = Math.min(total, INITIAL_BATCH)
    htmlCacheMap.value = {}
    if (mountedCount.value < total) {
      const stepBatch = () => {
        rafId = null
        const next = Math.min(total, mountedCount.value + NEXT_BATCH)
        mountedCount.value = next
        if (next < total) rafId = requestAnimationFrame(stepBatch)
      }
      rafId = requestAnimationFrame(stepBatch)
    }
    return
  }
  // 代码输出：先用纯文本行首屏即出，再增量补高亮与后续行
  const cache = createStreamHLCache()
  const texts = info.value.rawLines
  const lang = info.value.lang
  const firstN = Math.min(total, INITIAL_BATCH)
  mountedCount.value = firstN
  const html = highlightLinesStream(texts.slice(0, firstN).join('\n'), lang, cache)
  const map: Record<number, string> = {}
  for (let i = 0; i < html.length; i++) map[i] = html[i] || ''
  htmlCacheMap.value = map
  if (firstN < total) {
    const stepCode = () => {
      rafId = null
      const next = Math.min(total, mountedCount.value + NEXT_BATCH)
      const batchHtml = highlightLinesStream(texts.slice(0, next).join('\n'), lang, cache)
      const nextMap: Record<number, string> = { ...htmlCacheMap.value }
      for (let i = mountedCount.value; i < batchHtml.length; i++) nextMap[i] = batchHtml[i] || ''
      htmlCacheMap.value = nextMap
      mountedCount.value = next
      if (next < total) rafId = requestAnimationFrame(stepCode)
    }
    rafId = requestAnimationFrame(stepCode)
  }
}

watch(() => [props.cmd, props.out, info.value.lang, info.value.isCode] as const, scheduleFill, { immediate: true })

/* 运行中输出固定在 120px 终端窗口内滚动：不随输出行数把外层卡片从骨架一路撑到 440px，跑完也不瞬间塌高；
   窗口内自动贴底看最新输出（用户上滚则停跟，滚回底部恢复）。 */
const outScrollEl = ref<HTMLElement | null>(null)
const outStick = ref(true)
function onOutScroll() {
  const el = outScrollEl.value
  if (!el) return
  outStick.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 16
}
const outBoxStyle = computed(() => props.running
  ? { height: '120px', maxHeight: '120px' }
  : { maxHeight: lineCount.value ? '440px' : 'none' })

/* 中文列宽精确测量：2ch 是「半角字符宽的 2 倍」，但 JetBrains Mono 的 1ch≈0.6em，
   中文回退字体常为 1em（≈1.67ch），写死 2ch 会让每个汉字多占约 0.33ch，
   dir 输出里「个文件 / 字节」之后的列整体右偏。这里按当前实际字体测出中文/半角宽度比，
   让 .wch 严格占满中文自身宽，后续列重新落回等宽网格。 */
const termWch = ref(2)
function measureTermWch() {
  const el = outScrollEl.value
  if (!el) return
  const cs = getComputedStyle(el)
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return
  ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
  const half = ctx.measureText('0').width
  const full = ctx.measureText('中').width
  if (half > 0 && full > 0) termWch.value = Math.max(1, full / half)
}
onMounted(() => {
  nextTick(measureTermWch)
  document.fonts?.ready.then(measureTermWch).catch(() => {})
})
onUnmounted(cancelPendingBatch)

const viewRows = computed(() => {
  const n = Math.min(info.value.rawLines.length, Math.max(INITIAL_BATCH, mountedCount.value))
  const out: { idx: number; no: number | string; text: string; html: string | null; segs: { t: string; wide: boolean }[] | null }[] = []
  for (let i = 0; i < n; i++) {
    const text = info.value.isCode ? (info.value.rawLines[i] || ' ') : (info.value.displayLines[i] || ' ')
    out.push({
      idx: i,
      no: info.value.nos[i] ?? i + 1,
      text,
      html: info.value.isCode ? (htmlCacheMap.value[i] ?? null) : null,
      segs: info.value.isCode ? null : termLineSegs(text),
    })
  }
  return out
})
watch([() => props.out, viewRows], () => {
  if (!props.running || !outStick.value) return
  nextTick(() => { const el = outScrollEl.value; if (el && props.running && outStick.value) el.scrollTop = el.scrollHeight })
})

function cmdLines(out?: string): string[] {
  return String(out || '').replace(/\r\n/g, '\n').split('\n').filter((l, i, a) => !(i === a.length - 1 && l === ''))
}

const copiedKey = ref('')
let copyTimer: number | null = null
onUnmounted(() => {
  if (copyTimer != null) window.clearTimeout(copyTimer)
})

async function copyCmdText(text: string, key: string, ev?: Event) {
  ev?.stopPropagation?.()
  if (!text) return
  try {
    await copyText(text)
    copiedKey.value = key
    if (copyTimer != null) window.clearTimeout(copyTimer)
    copyTimer = window.setTimeout(() => { copiedKey.value = '' }, 1400)
  } catch {
    toast(t('act.copyFail'))
  }
}
</script>

<template>
  <div class="cmd-card" :class="{ fail: ok === false, running }">
    <div class="cmd-head">
      <div class="cmd-head-left">
        <span class="cmd-title">{{ kindLabel }}</span>
        <span v-if="running" class="cmd-live-pill" :class="{ composing }"><i class="cmd-live-dot" aria-hidden="true"></i>{{ statusText }}</span>
      </div>
      <div class="cmd-head-right">
        <button type="button" class="cmd-tool" :title="t('复制命令')" :disabled="!cleanCmd" @click.stop="copyCmdText(cleanCmd, 'c', $event)">
          <svg v-if="copiedKey !== 'c'" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
          <svg v-else width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="color:#4ade80"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
        </button>
        <button type="button" class="cmd-tool" :title="t('复制输出')" :disabled="!lineCount" @click.stop="copyCmdText(out || '', 'o', $event)">
          <svg v-if="copiedKey !== 'o'" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
          <svg v-else width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="color:#4ade80"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
        </button>
      </div>
    </div>
    <div v-if="cleanCmd || running" class="cmd-strip">
      <span class="cmd-prompt">›</span>
      <span v-if="cleanCmd" class="cmd-text">{{ cleanCmd }}<i v-if="composing" class="cmd-caret" aria-hidden="true"></i></span>
      <div v-else class="cmd-skel-slot"><UiSkeleton :lines="2" :widths="[86, 58]" :h="11" :gap="9" /></div>
    </div>
    <div class="cmd-out-sec">
      <span class="cmd-sec-label">{{ t('输出') }}</span>
      <span class="cmd-out-meta">
        <span v-if="info.isCode && !showOutSkeleton" class="cmd-lang-pill">{{ info.label }}</span>
        <span v-if="lineCount" class="cmd-line-count">{{ t('{n} 行', { n: String(lineCount) }) }}</span>
        <span v-else-if="showOutSkeleton" class="cmd-line-count">{{ composing ? t('act.cmdAwaitRun') : t('act.cmdAwaitOut') }}</span>
        <button
          v-if="lineCount"
          type="button"
          class="cmd-wrap-btn"
          :class="{ raw: !wrapLines }"
          :title="wrapLines ? t('act.wrapAuto') + '（点击切换原始列对齐）' : t('act.wrapRaw') + '（点击切换自动折行）'"
          @click.stop="wrapLines = !wrapLines"
        >{{ wrapLines ? t('act.wrapAuto') : t('act.wrapRaw') }}</button>
      </span>
    </div>
    <div class="cmd-out-box">
      <div ref="outScrollEl" class="cmd-out-scroll code-surface" :class="{ 'is-code': info.isCode, nowrap: effectivePre }" :style="{ ...outBoxStyle, '--term-wch': termWch }" @scroll.passive="onOutScroll" @wheel.passive="(e) => { if (e.deltaY < 0) outStick = false }">
        <template v-if="lineCount">
          <template v-if="info.isCode">
            <div v-for="r in viewRows" :key="r.idx" class="cmd-out-ln has-no"><span class="cmd-out-no">{{ r.no }}</span><span class="cmd-out-code" v-html="r.html ?? ''" v-if="r.html !== null"></span><span class="cmd-out-code" v-else>{{ r.text }}</span></div>
          </template>
          <template v-else>
            <div v-for="r in viewRows" :key="r.idx" class="cmd-out-ln" :class="{ 'has-no': info.gutter }">
              <template v-if="info.gutter"><span class="cmd-out-no">{{ r.no }}</span><span class="cmd-out-code"><span v-for="(s, si) in r.segs || []" :key="si" :class="{ wch: s.wide }">{{ s.t }}</span></span></template>
              <template v-else><span v-for="(s, si) in r.segs || []" :key="si" :class="{ wch: s.wide }">{{ s.t }}</span></template>
            </div>
          </template>
        </template>
        <div v-else-if="showOutSkeleton" class="cmd-out-skel">
          <UiSkeleton :lines="3" :widths="[64, 92, 40]" :h="11" :gap="11" />
        </div>
        <div v-else class="cmd-out-empty">{{ t('act.noOutput') }}</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 中性灰三档分层（R=G=B，无蓝味）：外卡 --code-bg-card、卡头与命令条 --code-bg-head、输出槽 --code-bg */
.cmd-card {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  border: 1px solid var(--code-border, var(--line));
  border-radius: 10px;
  background: var(--code-bg-card, var(--panel));
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
  overflow: hidden;
}
.cmd-card.fail {
  border-color: rgba(var(--danger-rgb, 255, 107, 107), 0.4);
}
.cmd-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px 6px 12px;
  background: var(--code-bg-head);
  border-bottom: 1px solid var(--code-border);
}
.cmd-head-left {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}
.cmd-card.running {
  border-color: rgba(var(--accent-rgb, 96, 165, 250), 0.28);
}
.cmd-live-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border-radius: 999px;
  background: rgba(var(--accent-rgb, 96, 165, 250), 0.12);
  color: var(--accent-text, var(--accent, #60a5fa));
  font-size: 11px;
  font-weight: 500;
  line-height: 1.6;
  white-space: nowrap;
}
.cmd-live-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  animation: cmd-live-pulse 1.4s ease-in-out infinite;
}
@keyframes cmd-live-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}
.cmd-caret {
  display: inline-block;
  width: 7px;
  height: 14px;
  margin-left: 2px;
  vertical-align: -2px;
  border-radius: 1px;
  background: var(--accent, #60a5fa);
  animation: cmd-caret-blink 1s steps(2, start) infinite;
}
@keyframes cmd-caret-blink {
  to { visibility: hidden; }
}
.cmd-skel-slot {
  flex: 1;
  min-width: 0;
  padding: 2px 0;
}
.cmd-out-skel {
  padding: 8px 12px 6px;
}
@media (prefers-reduced-motion: reduce) {
  .cmd-live-dot, .cmd-caret { animation: none; }
}
.cmd-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--txt);
  letter-spacing: 0.01em;
}
.cmd-head-right {
  display: flex;
  align-items: center;
  gap: 3px;
}
.cmd-tool {
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--txt-faint);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.cmd-tool:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.cmd-tool:disabled {
  opacity: 0.35;
  cursor: default;
}
.cmd-tool:disabled:hover {
  background: transparent;
  color: var(--txt-faint);
}
.cmd-strip {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 9px 11px 0;
  padding: 8px 11px;
  border: 1px solid var(--code-border, rgba(var(--w-rgb), 0.07));
  border-radius: 8px;
  background: var(--code-bg-head);
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 20px;
  letter-spacing: 0;
  font-feature-settings: "liga" 1, "calt" 1;
  color: var(--code-text, var(--txt));
  user-select: text;
}
.cmd-prompt {
  flex: none;
  color: var(--code-dim);
  font-weight: 600;
  line-height: 20px;
  user-select: none;
}
.cmd-text {
  flex: 1;
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.cmd-out-sec {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px 6px;
}
.cmd-sec-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--txt-dim);
}
.cmd-out-meta {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}
.cmd-lang-pill {
  padding: 1px 6px;
  border: 1px solid var(--code-border);
  border-radius: 4px;
  background: var(--code-bg-head);
  color: var(--code-dim);
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 500;
  line-height: 1.4;
  letter-spacing: 0.02em;
}
.cmd-line-count {
  font-size: 11px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.cmd-wrap-btn {
  border: 1px solid var(--code-border);
  background: var(--code-bg-head);
  color: var(--txt-faint);
  font-size: 10.5px;
  line-height: 1.4;
  padding: 1px 7px;
  border-radius: 5px;
  cursor: pointer;
}
.cmd-wrap-btn:hover {
  color: var(--txt);
  background: rgba(var(--w-rgb), 0.07);
}
.cmd-wrap-btn.raw {
  color: var(--accent-text, var(--accent, #60a5fa));
  border-color: rgba(var(--accent-rgb, 96, 165, 250), 0.35);
}
.cmd-out-box {
  margin: 0 11px 11px;
  border: 1px solid var(--code-border);
  border-radius: 8px;
  background: var(--code-bg);
  overflow: hidden;
}
.cmd-out-scroll {
  overflow-y: auto;
  overflow-x: hidden;
  padding: 6px 0 8px;
  tab-size: 4;
  scrollbar-width: thin;
  scrollbar-color: rgba(128, 128, 128, 0.34) transparent;
  /* 终端输出关掉连字与字距微调：避免 -> / => 连字变宽破坏列对齐 */
  font-kerning: none;
  font-variant-ligatures: none;
  font-feature-settings: "liga" 0, "calt" 0;
}
.cmd-out-scroll.nowrap {
  overflow-x: auto;
}
.cmd-out-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
.cmd-out-scroll::-webkit-scrollbar-track { background: transparent; }
.cmd-out-scroll::-webkit-scrollbar-thumb {
  background: rgba(128, 128, 128, 0.28);
  border: 2px solid transparent;
  border-radius: 6px;
  background-clip: content-box;
}
.cmd-out-scroll::-webkit-scrollbar-thumb:hover { background: rgba(128, 128, 128, 0.48); border: 2px solid transparent; background-clip: content-box; }
.cmd-out-ln {
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  padding: 0 12px;
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 20px;
  letter-spacing: 0;
  color: var(--code-text);
  /* 默认保留缩进但允许长行折行：长路径/可用字节等完整可读，不把右侧内容裁出视口 */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  user-select: text;
}
/* 原始对齐模式：保持不换行 + 横向滚动 */
.cmd-out-scroll.nowrap .cmd-out-ln {
  width: max-content;
  min-width: 100%;
  white-space: pre;
  overflow-wrap: normal;
  word-break: normal;
}
.cmd-out-scroll.is-code .cmd-out-ln {
  font-size: 12px;
  line-height: 20px;
}
.cmd-out-ln.has-no {
  display: flex;
  padding: 0;
  align-items: flex-start;
  width: 100%;
  min-width: 100%;
  min-height: 20px;
}
.cmd-out-scroll.nowrap .cmd-out-ln.has-no {
  width: max-content;
  white-space: pre;
}
.cmd-out-no {
  position: sticky;
  left: 0;
  z-index: 1;
  flex: none;
  min-width: 46px;
  width: max-content;
  max-width: 84px;
  padding: 0 12px 0 10px;
  text-align: right;
  font-size: 11px;
  line-height: 20px;
  color: var(--code-no);
  background: var(--code-bg);
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.cmd-out-code {
  flex: 1;
  min-width: 0;
  padding-right: 16px;
  font: inherit;
  line-height: inherit;
  color: var(--code-text);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.cmd-out-scroll.nowrap .cmd-out-code {
  flex: none;
  white-space: pre;
  overflow-wrap: normal;
  word-break: normal;
}
/* 全角字符按实测中文/半角宽度比定宽居中：--term-wch 由 measureTermWch 在当前字体下测得，
   替代写死的 2ch，使「个文件 / 字节」等汉字后面的列与纯半角行严格对齐 */
.cmd-out-ln .wch {
  display: inline-block;
  width: calc(var(--term-wch, 2) * 1ch);
  text-align: center;
}
.cmd-out-empty {
  font-size: 11.5px;
  color: var(--code-dim);
  padding: 3px 12px 4px;
}
</style>
