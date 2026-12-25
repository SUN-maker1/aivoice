<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed } from 'vue'
import { highlightLines, langOf } from '../lib/codehl'

/* 迷你代码预览块（Dark Modern 风格）：文件头 + 行号 + 语法高亮，用于确认卡等小场景 */

const props = withDefaults(
  defineProps<{
    text: string
    path?: string
    maxH?: number
    maxLines?: number
  }>(),
  { maxH: 220, maxLines: 200 },
)

const lang = computed(() => langOf(props.path || ''))
const langLabel = computed(() => (lang.value === 'txt' ? t('纯文本') : lang.value.toUpperCase()))
const baseName = computed(() => (props.path || '').split('/').pop() || props.path || t('预览'))

const CAP = props.maxLines
const all = computed(() => highlightLines(props.text, lang.value))
const rows = computed(() => (all.value.length > CAP ? all.value.slice(0, CAP) : all.value))
const cut = computed(() => all.value.length > CAP)
const total = computed(() => all.value.length)

const EXT_COLOR: Record<string, string> = {
  ts: '#519aba', tsx: '#519aba', js: '#cbcb41', jsx: '#cbcb41', mjs: '#cbcb41', cjs: '#cbcb41',
  json: '#cbcb41', vue: '#41b883', html: '#e37933', htm: '#e37933', xml: '#e37933', svg: '#a074c4',
  css: '#519aba', scss: '#c6538c', less: '#519aba', py: '#3572a5', md: '#519aba', sh: '#89e051',
  bat: '#89e051', c: '#8c8c8c', h: '#8c8c8c', cpp: '#f34b7d', java: '#b07219', go: '#00add8',
  rs: '#dea584', swift: '#f05138', yml: '#cb171e', yaml: '#cb171e', sql: '#e38c00', txt: '#6e7681',
}
const dotColor = computed(() => EXT_COLOR[(baseName.value.split('.').pop() || '').toLowerCase()] || '#6e7681')
</script>

<template>
  <div class="cb-root" :style="{ '--cb-maxh': maxH + 'px' }">
    <div class="cb-head">
      <span class="cb-dot" :style="{ background: dotColor }"></span>
      <b>{{ baseName }}</b>
      <span class="cb-meta">{{ langLabel }} · {{ t('{n} 行', { n: String(total) }) }}</span>
    </div>
    <div class="cb-body">
      <div v-for="(h, i) in rows" :key="i" class="cb-line">
        <span class="cb-ln">{{ i + 1 }}</span>
        <span class="cb-lc" v-html="h || ' '"></span>
      </div>
      <div v-if="cut" class="cb-cut">{{ t('…只预览前 {n} 行，完整内容以实际写入为准', { n: String(rows.length) }) }}</div>
    </div>
  </div>
</template>

<style scoped>
/* Dark Modern：编辑区 #1F1F1F · 头部 #181818 · 边框 #2B2B2B（官方 dark_modern.json） */
.cb-root {
  margin: 10px 0 0;
  border-radius: 10px;
  border: 1px solid #2b2b2b;
  background: #1f1f1f;
  overflow: hidden;
  color: #cccccc;
  font-family: var(--font-mono);
}
.cb-head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 10px;
  background: #181818;
  border-bottom: 1px solid #2b2b2b;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cb-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 3px;
}
.cb-head b {
  flex: none;
  max-width: 46%;
  font-size: 11.5px;
  font-weight: 600;
  color: #ffffff;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
}
.cb-meta {
  flex: 1;
  min-width: 0;
  text-align: right;
  font-size: 10.5px;
  color: #9d9d9d;
}
.cb-body {
  max-height: var(--cb-maxh);
  overflow: auto;
  -webkit-overflow-scrolling: touch;
  padding: 6px 0 8px;
  font-size: 12px;
  line-height: 20px;
  font-feature-settings: "liga" 1, "calt" 1;
}
.cb-line {
  display: flex;
  min-width: 100%;
  width: max-content;
  height: 20px;
}
.cb-ln {
  position: sticky;
  left: 0;
  flex: none;
  width: 40px;
  padding-right: 10px;
  text-align: right;
  color: #6e7681;
  background: #1f1f1f;
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.cb-lc {
  white-space: pre;
  padding-right: 14px;
}
.cb-cut {
  padding: 6px 12px;
  font-size: 10.5px;
  color: #9d9d9d;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
</style>
