/** 原版 static/index.html 里的轻量 Markdown 渲染，逐行照搬，保证输出一致 */

import katex from 'katex'
import { highlightLines, langOf } from './codehl'

export function escapeHtml(s: any): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
}

/* ---------------- LaTeX 公式（KaTeX） ----------------
   在转义与解析前把 $...$ / $$...$$ 换成占位符，渲染完再回填；
   跳过代码围栏内的内容；行内公式要求"长得像数学"，避免把价格 $100 误判。 */
function renderMath(tex: string, display: boolean): string {
  try {
    return katex.renderToString(tex, { throwOnError: false, displayMode: display })
  } catch {
    return escapeHtml(tex)
  }
}

function looksLikeMath(s: string): boolean {
  return /[\\^_{}]/.test(s) || /[a-zA-Z]\s*[=<>±]/.test(s)
}

function extractMathLines(lines: string[], store: string[]): string[] {
  let fenced = false
  return lines.map((line) => {
    if (/^```/.test(line.trim())) {
      fenced = !fenced
      return line
    }
    if (fenced) return line
    let out = line.replace(/\$\$([^$]+?)\$\$/g, (_m, tex: string) => {
      store.push(renderMath(tex, true))
      return `\u0001M${store.length - 1}\u0001`
    })
    out = out.replace(/\$([^\s$][^$\n]{0,300}?)\$/g, (m, tex: string) => {
      if (!looksLikeMath(tex)) return m
      store.push(renderMath(tex, false))
      return `\u0001M${store.length - 1}\u0001`
    })
    return out
  })
}

function subMath(html: string, store: string[]): string {
  if (!store.length) return html
  return html.replace(/\u0001M(\d+)\u0001/g, (_m, i: string) => store[Number(i)] ?? '')
}

/* ---------------- 代码块（Dark Modern 编辑器卡） ----------------
   文件头（三点 + 语言色点 + 语言名 + 行数 + 复制）+ 行号槽 + 逐行语法高亮；
   高亮走 codehl.ts（与确认卡 CodeBlock.vue / 右面板 CodeViewer 同一套 token 色板），
   亮暗主题下卡片都是深色编辑器质感。 */
const FENCE_DOT: Record<string, string> = {
  js: '#cbcb41', mjs: '#cbcb41', cjs: '#cbcb41', ts: '#519aba', tsx: '#519aba', vue: '#41b883',
  html: '#e37933', htm: '#e37933', xml: '#e37933', svg: '#a074c4', css: '#519aba', scss: '#c6538c',
  less: '#519aba', json: '#cbcb41', py: '#3572a5', python: '#3572a5', md: '#519aba', markdown: '#519aba',
  sh: '#89e051', bash: '#89e051', shell: '#89e051', zsh: '#89e051', bat: '#89e051', cmd: '#89e051',
  ps1: '#89e051', c: '#8c8c8c', h: '#8c8c8c', cpp: '#f34b7d', java: '#b07219', go: '#00add8',
  rs: '#dea584', swift: '#f05138', sql: '#e38c00', yml: '#cb171e', yaml: '#cb171e', text: '#6e7681', txt: '#6e7681',
}
const CODE_MAX_ROWS = 400

function preHtml(rawCode: string, lang: string): string {
  const word = (lang || 'text').toLowerCase()
  const dot = FENCE_DOT[word] || '#6e7681'
  const hlLang = langOf('a.' + word)
  const rows = highlightLines(rawCode, hlLang)
  const total = rows.length
  const shown = rows.slice(0, CODE_MAX_ROWS)
  const body = shown
    .map((h, i) => `<div class="code-row"><span class="code-ln">${i + 1}</span><span class="code-lc">${h || ' '}</span></div>`)
    .join('')
  const more =
    total > shown.length
      ? `<div class="code-more">…还有 ${total - shown.length} 行未显示（完整内容看文件或点复制）</div>`
      : ''
  const label = hlLang === 'txt' ? 'TEXT' : hlLang.toUpperCase()
  return (
    `<div class="code-block"><div class="code-head"><span class="ch-dots"><i></i><i></i><i></i></span>` +
    `<span class="ch-dot" style="background:${dot}"></span><b class="ch-name">${escapeHtml(lang || 'text')}</b>` +
    `<span class="ch-meta">${label} · ${total} 行</span><button class="code-copy" type="button">复制</button></div>` +
    `<div class="code-body">${body}${more}</div></div>`
  )
}

function inline(s: string): string {
  return s
    .replace(/`([^`]+)`/g, '<code class="inline">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>')
}

export function mdToHtml(src: string): string {
  const store: string[] = []
  const mathSrc = extractMathLines((src || '').split('\n'), store).join('\n')
  const raw = escapeHtml(mathSrc)
  const rawLines = mathSrc.split('\n')
  const lines = raw.split('\n')
  const out: string[] = []
  let code: string[] | null = null
  let codeLang = ''
  let list: 'ul' | 'ol' | null = null

  const closeList = () => {
    if (list) {
      out.push(`</${list}>`)
      list = null
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    const fence = line.trim().match(/^```(\w+)?/)
    if (fence) {
      if (code === null) {
        closeList()
        code = []
        codeLang = fence[1] || ''
      } else {
        out.push(preHtml(code.join('\n'), codeLang))
        code = null
        codeLang = ''
      }
      continue
    }
    if (code !== null) {
      code.push(rawLines[i] ?? '')
      continue
    }

    if (!line.trim()) {
      closeList()
      continue
    }

    const h = line.match(/^(#{1,3})\s+(.*)$/)
    if (h) {
      closeList()
      out.push(`<div class="h${h[1].length}">${inline(h[2])}</div>`)
      continue
    }
    if (/^>\s?/.test(line)) {
      closeList()
      out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`)
      continue
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      closeList()
      out.push('<hr>')
      continue
    }

    // 表格：| a | b | 紧跟 | --- | --- |
    const isRow = /^\s*\|.*\|\s*$/.test(line)
    const sep = lines[i + 1] || ''
    if (isRow && /^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/.test(sep)) {
      closeList()
      const cells = (ln: string) =>
        ln
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim())
      const head = cells(line)
      const rows: string[][] = []
      i++ // 跳过分隔行
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) {
        i++
        rows.push(cells(lines[i]))
      }
      let html =
        '<div class="table-wrap"><table><thead><tr>' +
        head.map((c) => `<th>${inline(c)}</th>`).join('') +
        '</tr></thead><tbody>'
      for (const r of rows) {
        html += '<tr>' + head.map((_, k) => `<td>${inline(r[k] || '')}</td>`).join('') + '</tr>'
      }
      out.push(html + '</tbody></table></div>')
      continue
    }

    const ul = line.match(/^\s*[-*+]\s+(.*)$/)
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (ul || ol) {
      const type: 'ul' | 'ol' = ul ? 'ul' : 'ol'
      if (list !== type) {
        closeList()
        out.push(`<${type}>`)
        list = type
      }
      out.push(`<li>${inline((ul || ol)![1])}</li>`)
      continue
    }
    closeList()
    out.push(`<p>${inline(line)}</p>`)
  }
  if (code !== null) out.push(preHtml(code.join('\n'), codeLang))
  closeList()
  return subMath(out.join(''), store)
}

function riskyBoundary(line: string) {
  return /^\s*(?:[-*+]|\d+[.)])\s/.test(line) || /^\s*\|/.test(line) || /^\s{2,}\S/.test(line)
}

function stableMarkdownSplit(src: string) {
  const lines = src.split('\n')
  let offset = 0
  let fenced = false
  let stableEnd = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^```/.test(line.trim())) fenced = !fenced
    if (!fenced && !line.trim()) {
      const prev = lines[i - 1] || ''
      const next = lines[i + 1] || ''
      // 只在不会切开列表、表格、代码块或段落延续的位置缓存。
      if (!riskyBoundary(prev) && !riskyBoundary(next)) {
        stableEnd = Math.min(src.length, offset + line.length + 1)
      }
    }
    offset += line.length + 1
  }
  return { stable: src.slice(0, stableEnd), tail: src.slice(stableEnd) }
}

/** 从原始 Markdown 里提取所有围栏代码块（未转义原文），供 Artifacts 预览等使用 */
export function extractCodeBlocks(src: string): { lang: string; code: string }[] {
  const blocks: { lang: string; code: string }[] = []
  let cur: string[] | null = null
  let lang = ''
  for (const line of (src || '').split('\n')) {
    const m = line.trim().match(/^```(\w+)?/)
    if (m) {
      if (cur === null) {
        cur = []
        lang = m[1] || ''
      } else {
        blocks.push({ lang, code: cur.join('\n') })
        cur = null
      }
      continue
    }
    if (cur !== null) cur.push(line)
  }
  if (cur !== null) blocks.push({ lang, code: cur.join('\n') })
  return blocks
}

export function createStreamMarkdownRenderer() {
  let cachedSource = ''
  let cachedHtml = ''
  return (src: string) => {
    if (!src) {
      cachedSource = ''
      cachedHtml = ''
      return ''
    }
    if (cachedSource && !src.startsWith(cachedSource)) {
      cachedSource = ''
      cachedHtml = ''
    }
    const { stable, tail } = stableMarkdownSplit(src)
    let html = ''
    if (stable) {
      if (stable === cachedSource) html = cachedHtml
      else if (cachedSource && stable.startsWith(cachedSource)) {
        html = cachedHtml + mdToHtml(stable.slice(cachedSource.length))
      } else html = mdToHtml(stable)
      cachedSource = stable
      cachedHtml = html
    }
    return html + (tail ? mdToHtml(tail) : '')
  }
}
