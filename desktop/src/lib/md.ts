/** Markdown 渲染：marked（GFM 完整语法）+ DOMPurify 消毒，代码块/公式走自定义扩展 */
import { t } from './i18n'

import katex from 'katex'
import { Marked } from 'marked'
import DOMPurify from 'dompurify'
import { highlightLines, highlightLinesStream, createStreamHLCache, langOf, type StreamHLCache } from './codehl'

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

/** 代码块是否可预览：语言/内容是 html|svg，且源码已闭合。
 *  流式写码时刚吐出 <!doctype> 就给按钮会显示半成品，所以要求出现闭合标签。
 *  导出以便测试与右键菜单共用同一判断。 */
export function canPreviewCode(code: string, lang: string): boolean {
  const word = (lang || 'text').toLowerCase()
  const src = String(code || '')
  const looksHtml = /^(html?|svg)$/i.test(word) || /<html[\s>]|<!doctype|<svg[\s>]/i.test(src)
  const isClosed = /<\/html\s*>|<\/svg\s*>/i.test(src)
  return looksHtml && isClosed
}

function preHtml(rawCode: string, lang: string, hlCache?: StreamHLCache): string {
  rawCode = rawCode.replace(/\n$/, '')
  const word = (lang || 'text').toLowerCase()
  const dot = FENCE_DOT[word] || '#6e7681'
  const hlLang = langOf('a.' + word)
  // 流式渲染传入增量缓存：开放代码块逐帧重扫全部行是滚动卡顿主源，只重扫变化的行
  const rows = hlCache ? highlightLinesStream(rawCode, hlLang, hlCache) : highlightLines(rawCode, hlLang)
  const total = rows.length
  // 代码块完整渲染，不省略行；长块靠 .code-body 滚动查看
  const body = rows
    .map((h, i) => `<div class="code-row"><span class="code-ln">${i + 1}</span><span class="code-lc">${h || ' '}</span></div>`)
    .join('')
  const more = ''
  const label = hlLang === 'txt' ? 'TEXT' : hlLang.toUpperCase()
  // html / svg 成品且源码闭合才给「预览」按钮（流式半成品不该能预览）
  const canPreview = canPreviewCode(rawCode, lang)
  const previewBtn = canPreview ? `<button class="code-preview" type="button" title="${escapeHtml(t('在右侧预览'))}">${escapeHtml(t('act.previewBtn'))}</button>` : ''
  // 已闭合的 html/svg 成品：在源码块上方留一个占位，MessageRow 挂载成 sandbox iframe 交互卡片
  // （WorkBuddy 式「直接能点着看效果」），源码块默认折叠保留查看/复制入口。不碰 DOMPurify 白名单。
  const widgetSlot = canPreview
    ? `<div class="inline-widget-slot" data-widget-code="${escapeHtml(rawCode)}"></div>`
    : ''
  if (canPreview && total > 20) {
    return (
      widgetSlot +
      `<details class="code-block code-collapsible"><summary class="code-head">` +
      `<span class="ch-dot" style="background:${dot}"></span><b class="ch-name">${escapeHtml(lang || 'text')}</b>` +
      `<span class="ch-meta">${label} · ${escapeHtml(t('{n} 行', { n: String(total) }))} · ${escapeHtml(t('点击展开'))}</span>${previewBtn}<button class="code-copy" type="button">${escapeHtml(t('复制'))}</button></summary>` +
      `<div class="code-body">${body}${more}</div></details>`
    )
  }
  return (
    widgetSlot +
    `<div class="code-block"><div class="code-head">` +
    `<span class="ch-dot" style="background:${dot}"></span><b class="ch-name">${escapeHtml(lang || 'text')}</b>` +
    `<span class="ch-meta">${label} · ${escapeHtml(t('{n} 行', { n: String(total) }))}</span>${previewBtn}<button class="code-copy" type="button">${escapeHtml(t('复制'))}</button></div>` +
    `<div class="code-body">${body}${more}</div></div>`
  )
}

/* 代码块 HTML 由本文件自己生成（代码内容全部 escapeHtml），不经过 DOMPurify：
   流式正文里一个开放代码块每帧都重新 sanitize 整段 HTML 是卡顿主源。
   解析前把代码块换成占位 token，sanitize 后再回填（与数学公式占位同一套机制）。 */
let activeCodeStore: string[] | null = null

function makeMdParser(hlCache?: StreamHLCache) {
  const p = new Marked<string>({ gfm: true, breaks: false })
  p.use({
    renderer: {
      heading({ tokens, depth }) {
        return `<div class="h${depth}">${this.parser.parseInline(tokens)}</div>\n`
      },
      code({ text, lang }) {
        const html = preHtml(text, lang || '', hlCache)
        if (activeCodeStore) {
          const idx = activeCodeStore.push(html) - 1
          return `\u0001C${idx}\u0001`
        }
        return html
      },
      codespan({ text }) {
        return `<code class="inline">${escapeHtml(text)}</code>`
      },
      link({ href, tokens }) {
        return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">${this.parser.parseInline(tokens)}</a>`
      },
      table({ header, rows }) {
        const head = header.map((c) => `<th>${this.parser.parseInline(c.tokens)}</th>`).join('')
        const body = rows
          .map((r) => '<tr>' + r.map((c) => `<td>${this.parser.parseInline(c.tokens)}</td>`).join('') + '</tr>')
          .join('')
        return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>\n`
      },
    },
  })
  return p
}
// 一次性渲染共用的无缓存解析器（稳定前缀/最终全文：整段只扫一次，缓存没有意义）
const mdParser = makeMdParser()

// 增量缓存 → 解析器一一对应（每个流式渲染器一个），避免每帧重建 Marked 实例
const hlCacheParsers = new WeakMap<StreamHLCache, Marked<string>>()
export function mdToHtml(src: string, hlCache?: StreamHLCache): string {
  if (!src) return ''
  const store: string[] = []
  const mathSrc = extractMathLines(src.split('\n'), store).join('\n')
  let parser = mdParser
  if (hlCache) {
    let p = hlCacheParsers.get(hlCache)
    if (!p) { p = makeMdParser(hlCache); hlCacheParsers.set(hlCache, p) }
    parser = p
  }
  const codeStore: string[] = []
  const prevStore = activeCodeStore
  activeCodeStore = codeStore
  let parsed: string
  try {
    parsed = parser.parse(mathSrc) as string
  } finally {
    activeCodeStore = prevStore
  }
  const clean = DOMPurify.sanitize(parsed, {
    ADD_TAGS: ['details', 'summary'],
    ADD_ATTR: ['open', 'target'],
  })
  let out = subMath(clean, store)
  if (codeStore.length) {
    out = out.replace(/<p>\s*\u0001C(\d+)\u0001\s*<\/p>/g, (_m, i: string) => codeStore[Number(i)] ?? '')
    out = out.replace(/\u0001C(\d+)\u0001/g, (_m, i: string) => codeStore[Number(i)] ?? '')
  }
  return out
}

function riskyBoundary(line: string) {
  return /^\s*(?:[-*+]|\d+[.)])\s/.test(line) || /^\s*\|/.test(line) || /^\s{2,}\S/.test(line)
}

/** Codex v0.145 增量 segment 提交：只扫上次以来的新完整行，稳定前缀每帧 O(新增行) 而非 O(全文)。
 *  逐行判定与原全量扫描一致；未写完的尾行留待下一帧，避免固化到半截内容。 */
function createIncrementalSplitter() {
  let offset = 0
  let stableEnd = 0
  let fenced = false
  let prevLine = ''
  const reset = () => { offset = 0; stableEnd = 0; fenced = false; prevLine = '' }
  return {
    reset,
    scan(src: string): { stable: string; tail: string } {
      if (src.length < offset) reset()
      let i = offset
      while (i < src.length) {
        const nl = src.indexOf('\n', i)
        if (nl < 0) break
        const line = src.slice(i, nl)
        const next = ''
        if (/^```/.test(line.trim())) {
          fenced = !fenced
          const after = nl + 1
          if (!fenced && !riskyBoundary(next)) stableEnd = Math.min(src.length, after)
          prevLine = line
          i = after
          continue
        }
        if (!fenced && /^#{1,6}\s/.test(line) && !riskyBoundary(next)) stableEnd = Math.min(src.length, nl + 1)
        if (!fenced && !line.trim() && !riskyBoundary(prevLine) && !riskyBoundary(next)) stableEnd = Math.min(src.length, nl + 1)
        prevLine = line
        i = nl + 1
      }
      offset = i
      return { stable: src.slice(0, stableEnd), tail: src.slice(stableEnd) }
    },
  }
}

/** 模型在熔断/强制收尾后常把同一段「已知信息 / 实现计划」再吐一遍。
 *  按空行切段，内容完全一致（忽略空白差异）且长度足够时只保留第一次，
 *  避免最终正文出现整段复制粘贴的复读。短段（标题、编号行）不动，防误伤。 */
export function dedupeRepeatedParagraphs(src: string): string {
  if (!src) return ''
  const parts = src.split(/\n{2,}/)
  const seen = new Map<string, number>()
  const kept: string[] = []
  for (const part of parts) {
    const t = part.trim()
    const norm = t.replace(/\s+/g, '')
    if (norm.length >= 30 && seen.has(norm)) continue
    if (norm.length >= 30) seen.set(norm, 1)
    kept.push(part)
  }
  return kept.join('\n\n').trim()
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

export type StreamRenderParts = { stableHtml: string; tailHtml: string }
export type StreamMarkdownRenderer = ((src: string) => string) & { parts: (src: string) => StreamRenderParts }

export function createStreamMarkdownRenderer(): StreamMarkdownRenderer {
  let cachedSource = ''
  let cachedHtml = ''
  const splitter = createIncrementalSplitter()
  // 尾巴（正在生长的正文/开放代码块）走增量高亮：每帧只重扫变化的行，不再整段重扫
  const tailHL = createStreamHLCache()
  const fenceHL = createStreamHLCache()

  /** 尾巴渲染：若尾巴里存在未闭合代码围栏，围栏前走 markdown、开放代码块直接走 preHtml，
   *  避免每帧对越来越长的代码块跑 marked + DOMPurify（长代码答案卡顿/突然吐完的主因）。 */
  const renderTail = (tail: string): string => {
    if (!tail) return ''
    // Codex TUI issue #44956 同类防护：无换行超长流（原始 JSON/长数字串）跳过 marked + DOMPurify，
    // 纯文本 escapeHtml 保真直出，杜绝每帧 O(tail²) 的卡顿/假死
    if (tail.length > 2000 && !tail.includes('\n')) return `<p>${escapeHtml(tail)}</p>`
    const lines = tail.split('\n')
    let openFence = -1
    let lang = ''
    let inFence = false
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i]!.trim().match(/^```\s*(\S*)/)
      if (!m) continue
      if (!inFence) {
        openFence = i
        lang = m[1] || ''
        inFence = true
      } else {
        openFence = -1
        inFence = false
      }
    }
    if (inFence && openFence >= 0) {
      const before = lines.slice(0, openFence).join('\n')
      const code = lines.slice(openFence + 1).join('\n')
      const head = before.trim() ? mdToHtml(before, tailHL) : ''
      return head + preHtml(code, lang, fenceHL)
    }
    return mdToHtml(tail, tailHL)
  }

  const parts = (src: string): StreamRenderParts => {
    if (!src) {
      cachedSource = ''
      cachedHtml = ''
      splitter.reset()
      return { stableHtml: '', tailHtml: '' }
    }
    if (cachedSource && !src.startsWith(cachedSource)) {
      cachedSource = ''
      cachedHtml = ''
      splitter.reset()
    }
    const { stable, tail } = splitter.scan(src)
    let html = ''
    if (stable) {
      if (stable === cachedSource) html = cachedHtml
      else if (cachedSource && stable.startsWith(cachedSource)) {
        html = cachedHtml + mdToHtml(stable.slice(cachedSource.length))
      } else html = mdToHtml(stable)
      cachedSource = stable
      cachedHtml = html
    }
    return { stableHtml: html, tailHtml: renderTail(tail) }
  }

  const render = ((src: string) => {
    const p = parts(src)
    return p.stableHtml + p.tailHtml
  }) as StreamMarkdownRenderer
  render.parts = parts
  return render
}
