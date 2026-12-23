<script setup lang="ts">
/**
 * 工具调用结构化明细卡片（Kimi Code 式布局，与桌面端 desktop/src/components/ToolDetail.vue 同步改）：
 *  - grep：按文件分组，文件头 + 行号 + 命中行高亮
 *  - glob：文件清单
 *  - read：路径 + 行范围 + 代码片段（带复制）
 *  - reqres：请求 / 结果 两个对照块（带复制）
 * 数据源：后端 tool 事件的 detail 字段（server/src/tools.ts / chat.ts）。
 */
import { computed } from 'vue'
import type { ToolDetail } from '../lib/toolDetail'
import { toast } from '../lib/state'
import { langOf, highlightLines } from '../lib/codehl'

const props = defineProps<{ detail: ToolDetail }>()
const d = computed(() => props.detail)

const LONG_KEYS = /^(content|code|text|source|script|body|html|css|js)$/i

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
        i += 1
        continue
      }
      if (ch === '"') { closed = true; i += 1; break }
      val += ch; i += 1
    }
    out[key] = val
    if (!closed) break
    re.lastIndex = i
  }
  return out
}

const parsedReq = computed(() => {
  if (d.value.t !== 'reqres' || !d.value.req) return null
  let obj: any = null
  try { obj = JSON.parse(d.value.req) } catch { /* 截断 JSON 走容错解析 */ }
  const src: Record<string, any> = obj && typeof obj === 'object' && !Array.isArray(obj)
    ? obj : looseParseArgs(d.value.req)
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
    await navigator.clipboard.writeText(s)
    toast('已复制')
  } catch {
    toast('复制失败')
  }
}
</script>

<template>
  <div class="td-card" :class="[d.t, { fail: d.t === 'reqres' && d.ok === false }]">
    <!-- grep：按文件分组（Kimi Code「Read 5 files」式卡片） -->
    <template v-if="d.t === 'grep'">
      <div class="td-head">
        <span class="td-title">{{ d.files.length }} 个文件 · {{ d.matches }} 处匹配</span>
        <span class="td-sub">/{{ d.pattern }}/</span>
      </div>
      <div v-for="(f, i) in d.files" :key="i" class="td-file">
        <div class="td-file-head">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></svg>
          <span class="td-path" :title="f.path">{{ f.path }}</span>
          <span v-if="f.count" class="td-file-meta">· {{ f.count }}</span>
        </div>
        <div class="td-lines">
          <div v-for="ln in f.lines" :key="ln.n" class="td-line">
            <span class="td-no">{{ ln.n }}</span>
            <span class="td-code" v-html="hlLine(ln.text, d.pattern)"></span>
          </div>
          <div v-if="f.more" class="td-more">还有 {{ f.more }} 处</div>
        </div>
      </div>
      <div v-if="d.moreFiles" class="td-more">其余 {{ d.moreFiles }} 个文件未展开</div>
      <div v-if="d.truncated" class="td-more">结果过多已截断</div>
    </template>

    <!-- glob：匹配文件清单 -->
    <template v-else-if="d.t === 'glob'">
      <div class="td-head">
        <span class="td-title">{{ d.files.length }} 个文件</span>
        <span class="td-sub">{{ d.pattern }}</span>
      </div>
      <div v-if="d.files.length" class="td-lines">
        <div v-for="p in d.files" :key="p" class="td-line td-path-line">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></svg>
          <span class="td-path" :title="p">{{ p }}</span>
        </div>
      </div>
      <div v-if="d.truncated" class="td-more">结果过多已截断</div>
    </template>

    <!-- read：路径 + 行范围 + 片段 -->
    <template v-else-if="d.t === 'read'">
      <div class="td-head">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></svg>
        <span class="td-path" :title="d.path">{{ d.path }}</span>
        <span class="td-file-meta">第 {{ d.from }}-{{ d.to }} 行，共 {{ d.total }} 行</span>
        <button v-if="d.snippet" type="button" class="td-copy" title="复制" @click="copy(d.snippet || '', $event)">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
        </button>
      </div>
      <pre v-if="d.snippet" class="td-pre">{{ d.snippet }}</pre>
    </template>

    <!-- reqres：请求 / 结果对照块 -->
    <template v-else-if="d.t === 'reqres'">
      <div v-if="d.title" class="td-head"><span class="td-title">{{ d.title }}</span></div>
      <div class="td-block">
        <div class="td-block-head">
          <span>请求</span>
          <button v-if="d.req" type="button" class="td-copy" title="复制" @click="copy(d.req || '', $event)">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
          </button>
        </div>
        <template v-if="parsedReq">
          <div v-for="s in parsedReq.scalars" :key="s.k" class="td-kv"><span class="td-k">{{ s.k }}</span><span class="td-v">{{ s.v }}</span></div>
          <details v-for="b in parsedReq.blocks" :key="b.k" class="td-codeblk" :open="b.lines.length <= 12">
            <summary class="td-codeblk-head">{{ b.k }} <em>· {{ b.lang }} · {{ b.raw.split('\n').length }} 行 · {{ b.lines.length > 12 ? '点击展开' : '已展开' }}{{ b.truncated ? ' · 内容已截断' : '' }}</em></summary>
            <pre class="td-pre td-code"><code><span v-for="(ln, i) in b.lines" :key="i" class="td-cl" v-html="ln || ' '"></span></code></pre>
          </details>
        </template>
        <pre v-else-if="d.req" class="td-pre">{{ d.req }}</pre>
      </div>
      <div class="td-block" :class="{ fail: d.ok === false }">
        <div class="td-block-head">
          <span>结果</span>
          <button v-if="d.res" type="button" class="td-copy" title="复制" @click="copy(d.res || '', $event)">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
          </button>
        </div>
        <pre v-if="d.res" class="td-pre">{{ d.res }}</pre>
      </div>
    </template>
  </div>
</template>

<style scoped>
/* Kimi Code 式明细卡：暗色圆角框 + 细分隔线，行内文字用灰阶，命中/路径用等宽 */
.td-card {
  border: 1px solid var(--line);
  background: rgba(var(--w-rgb), 0.035);
  border-radius: 7px;
  padding: 7px 10px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--txt-dim);
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
}
.td-card.reqres.fail {
  border-color: rgba(var(--danger-rgb), 0.4);
}
.td-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding-bottom: 6px;
  margin-bottom: 6px;
  border-bottom: 1px solid rgba(var(--w-rgb), 0.06);
}
.td-title {
  font-weight: 600;
  color: var(--txt);
}
.td-sub {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--txt-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.td-file + .td-file {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid rgba(var(--w-rgb), 0.06);
}
.td-file-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  color: var(--txt-faint);
  margin-bottom: 3px;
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
  color: #cdd6e4;
  white-space: pre-wrap;
  word-break: break-all;
  min-width: 0;
}
.td-code mark {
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
  border: 1px solid rgba(var(--w-rgb), 0.07);
  border-radius: 8px;
  background: rgba(var(--w-rgb), 0.02);
  overflow: hidden;
}
.td-block + .td-block {
  margin-top: 8px;
}
.td-block.fail {
  border-color: rgba(var(--danger-rgb), 0.35);
}
.td-block-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  font-size: 11px;
  font-weight: 600;
  color: var(--txt);
  border-bottom: 1px solid rgba(var(--w-rgb), 0.06);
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
  -webkit-user-select: text;
  user-select: text;
  cursor: text;
  -webkit-touch-callout: default;
}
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
