<script setup lang="ts">
/** 手机端命令详情卡：与单条命令行、命令折叠组子项共用，底色走纯中性灰变量。 */
import { computed, nextTick, onMounted, ref } from 'vue'
import { buildCommandOutputPreview, termLineSegs } from '../lib/codePreview'

function escText(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

const props = defineProps<{ cmd?: string; out?: string; ok?: boolean }>()

const info = computed(() => buildCommandOutputPreview(props.cmd || '', props.out || ''))
const plainSegs = computed(() => info.value.displayLines.map((ln) => termLineSegs(ln || ' ')))
const outEl = ref<HTMLElement | null>(null)
const termWch = ref(2)
function measureTermWch() {
  const el = outEl.value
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
</script>

<template>
  <div class="cmd-card" :class="{ fail: ok === false }">
    <div class="cmd-head"><span class="cmd-title">命令</span></div>
    <div v-if="cmd" class="cmd-strip">{{ cmd }}</div>
    <div class="cmd-sec">输出</div>
    <div ref="outEl" class="cmd-pre-body code-surface" :class="{ 'is-code': info.isCode }" :style="{ '--term-wch': termWch }">
      <template v-if="info.isCode">
        <div v-for="(ln, li) in info.rawLines" :key="li" class="cmd-m-ln has-no"><span class="cmd-m-no">{{ info.nos[li] ?? li + 1 }}</span><span class="cmd-m-code" v-html="info.htmlLines[li] || escText(ln || ' ')"></span></div>
      </template>
      <template v-else>
        <div v-if="!info.rawLines.length" class="cmd-m-plain">{{ out || '（无输出）' }}</div>
        <div v-else v-for="(segs, li) in plainSegs" :key="li" class="cmd-m-plain" :class="{ 'has-no': info.gutter }">
          <template v-if="info.gutter"><span class="cmd-m-no">{{ info.nos[li] || '' }}</span><span><span v-for="(s, si) in segs" :key="si" :class="{ wch: s.wide }">{{ s.t }}</span></span></template>
          <template v-else><span v-for="(s, si) in segs" :key="si" :class="{ wch: s.wide }">{{ s.t }}</span></template>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.cmd-card {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  border: 1px solid var(--code-border);
  border-radius: 10px;
  background: var(--code-bg-card, var(--panel));
  overflow: hidden;
}
.cmd-card.fail {
  border-color: rgba(var(--danger-rgb, 255, 107, 107), 0.4);
}
.cmd-head {
  padding: 7px 11px;
  background: var(--code-bg-head);
  border-bottom: 1px solid var(--code-border);
}
.cmd-title { font-size: 12px; font-weight: 600; color: var(--txt); }
.cmd-strip {
  margin: 9px 11px 0;
  padding: 8px 10px;
  border: 1px solid var(--code-border);
  border-radius: 7px;
  background: var(--code-bg-head);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.55;
  color: var(--code-text);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.cmd-sec { padding: 10px 12px 4px; font-size: 12px; font-weight: 600; color: var(--txt-dim); }
.cmd-pre-body {
  tab-size: 4;
  margin: 0 12px 11px;
  padding: 6px 0 8px;
  border: 1px solid var(--code-border);
  border-radius: 8px;
  background: var(--code-bg);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 20px;
  color: var(--code-text);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-kerning: none;
  font-variant-ligatures: none;
  font-feature-settings: "liga" 0, "calt" 0;
  max-height: 300px;
  overflow-y: auto;
  overflow-x: hidden;
}
.cmd-pre-body.is-code { white-space: pre; overflow-wrap: normal; overflow-x: auto; }
.cmd-m-ln.has-no { display: flex; width: max-content; min-width: 100%; min-height: 20px; white-space: pre; }
.cmd-m-no {
  position: sticky; left: 0; z-index: 1; flex: none; width: 44px; padding-right: 10px;
  text-align: right; font-size: 11px; line-height: 20px; color: var(--code-no);
  background: var(--code-bg); user-select: none; font-variant-numeric: tabular-nums;
}
.cmd-m-code { flex: none; padding-right: 16px; font: inherit; line-height: inherit; color: var(--code-text); white-space: pre; }
.cmd-m-plain { box-sizing: border-box; min-height: 20px; padding: 0 12px; width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; }
.cmd-m-plain .wch { display: inline-block; width: calc(var(--term-wch, 2) * 1ch); text-align: center; }
.cmd-m-plain.has-no { display: flex; padding: 0; align-items: flex-start; }
.cmd-m-ln.has-no { }
.cmd-pre-body.is-code .cmd-m-plain { width: max-content; min-width: 100%; white-space: pre; }
</style>
