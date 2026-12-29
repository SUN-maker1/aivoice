<script setup lang="ts">
/** 命令详情卡（Kimi Code 式：顶栏 shell 名/复制、独立命令块、输出分区 + 底部展开栏）。
 *  单条命令行与命令折叠组内的子项共用，预览展开/复制状态各自独立。 */
import { computed, onUnmounted, ref } from 'vue'
import { buildCommandOutputPreview } from '../lib/codePreview'
import { cleanCommandText, shellKindLabel } from '../lib/toolGrouping'
import { t } from '../lib/i18n'
import { toast } from '../lib/state'
import { copyText } from '../lib/clipboard'
import UiSkeleton from './ui/UiSkeleton.vue'

const props = withDefaults(defineProps<{
  cmd?: string
  out?: string
  ok?: boolean
  /** 运行中骨架模式（X 式预处理）：命令参数生成 / 执行等待输出阶段先出完整卡片框架与骨架占位 */
  running?: boolean
  /** 命令参数仍在流式生成中（命令还没写完：已有部分跟打字光标，无文字时出骨架条） */
  composing?: boolean
}>(), { running: false, composing: false })

const info = computed(() => buildCommandOutputPreview(props.cmd || '', props.out || ''))
const lineCount = computed(() => cmdLines(props.out).length)
const cleanCmd = computed(() => cleanCommandText(props.cmd))
const kindLabel = computed(() => shellKindLabel(props.cmd, t('act.command')))
// 普通终端日志默认自动折行（长路径/长句完整显示，不被横向裁掉）；需要原始列对齐时手动切「原始对齐」
const wrapLines = ref(true)
const effectivePre = computed(() => info.value.isCode || !wrapLines.value)
const showOutSkeleton = computed(() => props.running && lineCount.value === 0)
const statusText = computed(() => (props.composing ? t('act.cmdGenerating') : t('act.cmdExecuting')))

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
          v-if="lineCount && !info.isCode"
          type="button"
          class="cmd-wrap-btn"
          :class="{ raw: !wrapLines }"
          :title="wrapLines ? t('act.wrapAuto') + '（点击切换原始列对齐）' : t('act.wrapRaw') + '（点击切换自动折行）'"
          @click.stop="wrapLines = !wrapLines"
        >{{ wrapLines ? t('act.wrapAuto') : t('act.wrapRaw') }}</button>
      </span>
    </div>
    <div class="cmd-out-box">
      <div class="cmd-out-scroll code-surface" :class="{ 'is-code': info.isCode, nowrap: effectivePre }" :style="{ maxHeight: lineCount ? '440px' : 'none' }">
        <template v-if="lineCount">
          <template v-if="info.isCode">
            <div v-for="(h, li) in info.htmlLines" :key="li" class="cmd-out-ln has-no"><span class="cmd-out-no">{{ li + 1 }}</span><span class="cmd-out-code" v-html="h || ' '"></span></div>
          </template>
          <template v-else>
            <div v-for="(ln, li) in info.rawLines" :key="li" class="cmd-out-ln">{{ ln || ' ' }}</div>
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
/* 原始对齐模式（或代码高亮）：保持不换行 + 横向滚动 */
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
  align-items: stretch;
  width: max-content;
  min-width: 100%;
  min-height: 20px;
  white-space: pre;
}
.cmd-out-no {
  position: sticky;
  left: 0;
  z-index: 1;
  flex: none;
  width: 48px;
  padding-right: 12px;
  text-align: right;
  font-size: 11px;
  line-height: 20px;
  color: var(--code-no);
  background: var(--code-bg);
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.cmd-out-code {
  flex: none;
  padding-right: 20px;
  font: inherit;
  line-height: inherit;
  color: var(--code-text);
  white-space: pre;
}
.cmd-out-empty {
  font-size: 11.5px;
  color: var(--code-dim);
  padding: 3px 12px 4px;
}
</style>
