<script setup lang="ts">
/**
 * 工具调用结构化明细卡片（Kimi Code 式布局）：
 *  - grep：按文件分组，文件头 + 行号 + 命中行高亮（截图 1 样式）
 *  - glob：文件清单
 *  - read：路径 + 行范围 + 代码片段（带复制）
 *  - reqres：请求 / 结果 两个对照块（带复制，截图 3 样式）
 * 数据源：后端 tool 事件的 detail 字段（server/src/tools.ts / chat.ts）。
 */
import { computed } from 'vue'
import type { ToolDetail } from '../lib/toolDetail'
import { t } from '../lib/i18n'
import { toast } from '../lib/state'
import { copyText } from '../lib/clipboard'
import { langOf, highlightLines } from '../lib/codehl'
import { parseNumberedSnippet } from '../lib/codePreview'

const props = defineProps<{ detail: ToolDetail }>()
const d = computed(() => props.detail)
const readSnippet = computed(() => (
  d.value.t === 'read' && d.value.snippet
    ? parseNumberedSnippet(d.value.snippet, d.value.path, d.value.from)
    : null
))
/** grep 扁平命中行（Kimi Code GrepTool 式）：path:n + 单行文本，不按文件分组、不加分割线 */
const grepRows = computed(() => {
  if (d.value.t !== 'grep') return [] as { path: string; n: number; text: string }[]
  const out: { path: string; n: number; text: string }[] = []
  for (const f of d.value.files) for (const ln of f.lines) out.push({ path: f.path, n: ln.n, text: ln.text })
  return out
})

/* reqres 的请求是 JSON.stringify(args) 的字符串，其中 content/code 这类长文本字段
   含转义的 \n，原样塞进 <pre> 就是一坨「\n<html…」没法读。
   这里把它解析回对象：短字段照常键值展示，长文本字段反转义后按文件类型做语法高亮，
   渲染成可读的代码块。解析失败就退回原始 req，绝不丢信息。 */
const LONG_KEYS = /^(content|code|text|source|script|body|html|css|js)$/i

/** 后端把 req 截到 3000 字符，超长 content 会被从字符串中间切断 → JSON.parse 失败。
 *  容错解析：逐个扫描 "key": "value"，value 累积到结尾或下一个键；只反转义完整的
 *  \n \t \r \" \\ \/ \uXXXX，切了一半的反斜杠直接丢弃，保证不丢已收到的内容。 */
function looseParseArgs(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /"((?:[^"\\]|\\.)*)"\s*:\s*"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw))) {
    const key = m[1].replace(/\\(["\\/])/g, '$1')
    let i = re.lastIndex
    let val = ''
    let closed = false
    while (i < raw.length) {
      const ch = raw[i]
      if (ch === '\\') {
        const nx = raw[i + 1]
        if (nx === 'n') { val += '\n'; i += 2; continue }
        if (nx === 't') { val += '\t'; i += 2; continue }
        if (nx === 'r') { val += '\r'; i += 2; continue }
        if (nx === '"' || nx === '\\' || nx === '/') { val += nx; i += 2; continue }
        if (nx === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
          val += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16)); i += 6; continue
        }
        i += 1 // 半截反斜杠（截断点），丢弃
        continue
      }
      if (ch === '"') { closed = true; i += 1; break }
      val += ch; i += 1
    }
    out[key] = val
    if (!closed) break // 最后这个字段被截断，后面没了
    re.lastIndex = i
  }
  return out
}

const parsedReq = computed(() => {
  if (d.value.t !== 'reqres' || !d.value.req) return null
  let obj: any = null
  try { obj = JSON.parse(d.value.req) } catch { /* 截断的 JSON，走容错解析 */ }
  const src: Record<string, any> = obj && typeof obj === 'object' && !Array.isArray(obj)
    ? obj
    : looseParseArgs(d.value.req)
  const keys = Object.keys(src)
  if (!keys.length) return null
  const scalars: { k: string; v: string }[] = []
  const blocks: { k: string; raw: string; lang: string; lines: string[]; truncated: boolean }[] = []
  const filePath = typeof src.path === 'string' ? src.path : ''
  for (const k of keys) {
    const v = src[k]
    const sv = typeof v === 'string' ? v : JSON.stringify(v)
    if (LONG_KEYS.test(k) && typeof v === 'string' && (sv.includes('\n') || sv.length > 240)) {
      const lang = langOf(filePath || k)
      blocks.push({ k, raw: sv, lang, lines: highlightLines(sv, lang), truncated: !obj })
    } else {
      scalars.push({ k, v: sv })
    }
  }
  return blocks.length ? { scalars, blocks } : null
})

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 命中行高亮：pattern 是合法正则直接用；否则退化成字面量匹配 */
function hlLine(text: string, pattern: string): string {
  const e = esc(text)
  if (!pattern) return e
  try {
    return e.replace(new RegExp(pattern, 'gi'), (m) => `<mark>${m}</mark>`)
  } catch {
    try {
      const lit = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return e.replace(new RegExp(lit, 'gi'), (m) => `<mark>${m}</mark>`)
    } catch {
      return e
    }
  }
}

async function copy(s: string, ev: MouseEvent) {
  ev.preventDefault()
  ev.stopPropagation()
  try {
    await copyText(s)
    toast(t('act.copied'))
  } catch {
    toast(t('act.copyFail'))
  }
}
</script>

<template>
  <div class="td-card" :class="[d.t, { fail: d.t === 'reqres' && d.ok === false }]">
    <!-- grep：扁平行列表（Kimi Code GrepTool 式：path:line 淡灰 + 单行文本，hover 强调） -->
    <template v-if="d.t === 'grep'">
      <div class="td-head">
        <span class="td-title">{{ t('td.filesMatches', { f: String(d.files.length), m: String(d.matches) }) }}</span>
        <span class="td-sub">/{{ d.pattern }}/</span>
      </div>
      <div v-if="grepRows.length" class="td-matches">
        <div v-for="(m, i) in grepRows" :key="i" class="td-match">
          <span class="td-mref" :title="m.path">{{ m.path }}:{{ m.n }}</span>
          <span class="td-mtext" v-html="hlLine(m.text, d.pattern)"></span>
        </div>
      </div>
      <div v-if="d.files.some((f) => f.more)" class="td-more">{{ t('td.moreInFile', { n: String(d.files.reduce((s, f) => s + (f.more || 0), 0)) }) }}</div>
      <div v-if="d.moreFiles" class="td-more">{{ t('td.moreFiles', { n: String(d.moreFiles) }) }}</div>
      <div v-if="d.truncated" class="td-more">{{ t('td.truncated') }}</div>
    </template>

    <!-- glob：匹配文件清单 -->
    <template v-else-if="d.t === 'glob'">
      <div class="td-head">
        <span class="td-title">{{ t('td.foundFiles', { n: String(d.files.length) }) }}</span>
        <span class="td-sub">{{ d.pattern }}</span>
      </div>
      <div v-if="d.files.length" class="td-lines">
        <div v-for="p in d.files" :key="p" class="td-line td-path-line">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></svg>
          <span class="td-path" :title="p">{{ p }}</span>
        </div>
      </div>
      <div v-if="d.truncated" class="td-more">{{ t('td.truncated') }}</div>
    </template>

    <!-- read：路径 + 行范围 + 片段 -->
    <template v-else-if="d.t === 'read'">
      <div class="td-head">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></svg>
        <span class="td-path" :title="d.path">{{ d.path }}</span>
        <span class="td-file-meta">{{ t('td.lineRange', { a: String(d.from), b: String(d.to), t: String(d.total) }) }}</span>
        <button v-if="d.snippet" type="button" class="td-copy" :title="t('act.copy')" @click="copy(readSnippet?.raw || d.snippet || '', $event)">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
        </button>
      </div>
      <div v-if="readSnippet" class="td-read-code code-surface">
        <div v-for="(r, i) in readSnippet.rows" :key="i" class="td-rc-row">
          <span class="td-rc-no">{{ r.no }}</span>
          <code class="td-rc-code" v-html="r.html"></code>
        </div>
      </div>
    </template>

    <!-- reqres：请求 / 结果对照块（截图 3 样式） -->
    <template v-else-if="d.t === 'reqres'">
      <div v-if="d.title" class="td-head"><span class="td-title">{{ d.title }}</span></div>
      <div class="td-block">
        <div class="td-block-head">
          <span>{{ t('td.request') }}</span>
          <button v-if="d.req" type="button" class="td-copy" :title="t('act.copy')" @click="copy(d.req || '', $event)">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
          </button>
        </div>
        <template v-if="parsedReq">
          <div v-for="s in parsedReq.scalars" :key="s.k" class="td-kv"><span class="td-k">{{ s.k }}</span><span class="td-v">{{ s.v }}</span></div>
          <details v-for="b in parsedReq.blocks" :key="b.k" class="td-codeblk" :open="b.lines.length <= 12">
            <summary class="td-codeblk-head">{{ b.k }} <em>· {{ b.lang }} · {{ t('{n} 行', { n: String(b.raw.split('\n').length) }) }} · {{ b.lines.length > 12 ? t('点击展开') : t('已展开') }}{{ b.truncated ? ' · ' + t('内容已截断') : '' }}</em></summary>
            <pre class="td-pre td-code code-surface"><code><span v-for="(ln, i) in b.lines" :key="i" class="td-cl" v-html="ln || ' '"></span></code></pre>
          </details>
        </template>
        <pre v-else-if="d.req" class="td-pre">{{ d.req }}</pre>
      </div>
      <div class="td-block" :class="{ fail: d.ok === false }">
        <div class="td-block-head">
          <span>{{ t('td.result') }}</span>
          <button v-if="d.res" type="button" class="td-copy" :title="t('act.copy')" @click="copy(d.res || '', $event)">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
          </button>
        </div>
        <pre v-if="d.res" class="td-pre">{{ d.res }}</pre>
      </div>
    </template>
  </div>
</template>

<style scoped>
/* Kimi Code 式明细卡：暗色圆角框 + 细分隔线，行内文字用灰阶，命中/路径用等宽。
   圆角/内边距与同列的命令底框（.cmd-card）对齐——相邻两个带框卡片尺寸不一致会显得「没对齐」 */
.td-card {
  /* Kimi Code ToolPanel 式：无边框填充块，靠底色和间距分层 */
  border: 0;
  background: rgba(var(--w-rgb), 0.05);
  border-radius: 10px;
  padding: 8px 11px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--txt-dim);
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
}
/* read 片段：卡片头与代码阅读面分离，行号独立 gutter、JetBrains Mono 等高行距 */
.td-card.read {
  padding: 0;
  background: var(--code-bg);
  border-radius: 10px;
}
.td-card.read .td-head {
  align-items: center;
  gap: 8px;
  margin: 0;
  padding: 8px 11px;
  background: var(--code-bg-head);
}
.td-card.read .td-head > svg {
  flex: none;
  color: var(--code-dim);
}
.td-card.read .td-path {
  font-size: 12px;
  font-weight: 500;
  color: var(--code-text);
}
.td-card.read .td-file-meta {
  font-size: 11px;
  color: var(--code-dim);
  opacity: 0.85;
  white-space: nowrap;
}
.td-card.read .td-head .td-copy {
  background: transparent;
  color: var(--code-dim);
}
.td-read-code {
  max-height: 360px;
  overflow: auto;
  padding: 6px 0 8px;
  font-size: 12px;
  line-height: 20px;
  white-space: pre;
  scrollbar-width: thin;
  scrollbar-color: rgba(128, 136, 150, 0.35) transparent;
}
.td-read-code::-webkit-scrollbar { width: 8px; height: 8px; }
.td-read-code::-webkit-scrollbar-track { background: transparent; }
.td-read-code::-webkit-scrollbar-thumb {
  background: rgba(128, 136, 150, 0.3);
  border: 2px solid transparent;
  border-radius: 6px;
  background-clip: content-box;
}
.td-read-code::-webkit-scrollbar-thumb:hover { background: rgba(128, 136, 150, 0.5); border: 2px solid transparent; background-clip: content-box; }
.td-rc-row {
  display: flex;
  align-items: stretch;
  width: max-content;
  min-width: 100%;
  height: 20px;
  transition: background 0.12s ease;
}
.td-rc-row:hover { background: rgba(128, 136, 150, 0.06); }
.td-rc-no {
  position: sticky;
  left: 0;
  z-index: 1;
  flex: none;
  width: 50px;
  padding-right: 14px;
  text-align: right;
  font-size: 11px;
  line-height: 20px;
  color: var(--code-no);
  background: var(--code-bg);
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.td-rc-code {
  flex: none;
  padding-right: 20px;
  font: inherit;
  line-height: inherit;
  color: var(--code-text);
  white-space: pre;
  user-select: text;
}
.td-code.code-surface {
  color: var(--code-text);
  font-size: 12px;
  line-height: 1.65;
}
.td-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding-bottom: 4px;
  margin-bottom: 2px;
}
.td-title {
  font-weight: 600;
  color: var(--txt);
}
.td-sub {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--code-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
/* grep 扁平行列表（Kimi Code GrepTool 式）：path:line 淡灰 + 文本单行省略，无横向分割线 */
.td-matches {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.td-match {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.571;
  font-variant-ligatures: none;
}
.td-mref {
  flex: none;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt-faint);
}
.td-mtext {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--code-text);
}
.td-match:hover .td-mref,
.td-match:hover .td-mtext {
  color: var(--accent-text);
}
.td-path {
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.td-file-meta {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
.td-lines {
  display: flex;
  flex-direction: column;
}
.td-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  padding: 0.5px 0;
}
.td-path-line {
  gap: 6px;
  color: var(--txt-faint);
}
.td-no {
  flex: none;
  width: 34px;
  text-align: right;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--txt-faint);
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.td-code {
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--code-text);
  white-space: pre-wrap;
  word-break: break-all;
  min-width: 0;
}
.td-code mark,
.td-mtext mark {
  /* 命中高亮：柔和的主题强调色下划线 + 极淡底色，取代刺眼的黄光 */
  background: rgba(var(--accent-rgb), 0.14);
  color: var(--accent-text);
  border-bottom: 1px solid rgba(var(--accent-rgb), 0.55);
  border-radius: 2px;
  padding: 0 1px;
}
.td-more {
  padding: 2px 0 0 42px;
  font-size: 11px;
  color: var(--txt-faint);
}
.td-copy {
  flex: none;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--txt-faint);
  cursor: pointer;
}
.td-copy:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.td-block {
  border: 0;
  border-radius: 8px;
  background: rgba(var(--w-rgb), 0.035);
  overflow: hidden;
}
.td-block + .td-block {
  margin-top: 8px;
}
.td-block-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  font-size: 11px;
  font-weight: 600;
  color: var(--txt);
  border-bottom: 0;
}
.td-block-head .td-copy {
  margin-left: auto;
}
.td-pre {
  margin: 0;
  padding: 7px 9px;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.55;
  color: var(--txt-dim);
  white-space: pre-wrap;
  /* 长路径/长 URL 必须折行：break-word 在老内核里对超长词不生效，anywhere 兜底 */
  overflow-wrap: anywhere;
  word-break: break-all;
  min-width: 0;
  max-height: 320px;
  overflow: auto;
  /* 详情里的请求/结果/片段要能选中一段自己复制，不能继承消息容器的 user-select:none */
  -webkit-user-select: text;
  user-select: text;
  cursor: text;
  -webkit-touch-callout: default;
}
/* reqres 请求解析后的键值行 + 语法高亮代码块 */
.td-kv { display: flex; gap: 8px; padding: 4px 9px; font-family: var(--font-mono); font-size: 11px; line-height: 1.5; border-bottom: 1px solid rgba(var(--w-rgb), 0.05); }
.td-kv .td-k { flex: none; color: var(--link); }
.td-kv .td-v { color: var(--txt-dim); word-break: break-all; -webkit-user-select: text; user-select: text; }
.td-codeblk { border-top: 1px solid rgba(var(--w-rgb), 0.06); }
.td-codeblk-head { padding: 5px 9px; font-size: 11px; color: var(--txt-dim); cursor: pointer; list-style: none; user-select: none; }
.td-codeblk-head::-webkit-details-marker { display: none; }
.td-codeblk-head em { font-style: normal; color: var(--txt-faint); font-family: var(--font-mono); }
.td-codeblk .td-code { max-height: 340px; padding: 8px 9px; }
.td-codeblk .td-code code { display: block; }
.td-codeblk .td-cl { display: block; white-space: pre; }
</style>
