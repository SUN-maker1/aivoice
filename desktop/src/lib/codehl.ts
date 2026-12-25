/* 轻量语法高亮：VS Code「Dark+」同款配色。
 * 逐行扫描器处理注释/字符串（跨行的块注释用状态延续），关键字/数字/函数名用组合正则，
 * 不引入第三方库（highlight.js 太重且要联网装包）。 */

export type TokCls = 'c' | 's' | 'n' | 'k' | 't' | 'y' | 'f' | 'p' | 'v'
interface Tok {
  t: string
  c?: TokCls
}

/** 按文件名推断语言族 */
export function langOf(name: string): string {
  const ext = (name.split('.').pop() || '').toLowerCase()
  const map: Record<string, string> = {
    c: 'clike', h: 'clike', cpp: 'clike', cc: 'clike', cxx: 'clike', hpp: 'clike', hh: 'clike',
    cs: 'clike', java: 'clike', go: 'clike', rs: 'clike', swift: 'clike', kt: 'clike', scala: 'clike', php: 'clike',ino:'clike',
    js: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js', jsx: 'js', vue: 'js',
    json: 'json', py: 'py', python: 'py',
    css: 'css', scss: 'css', less: 'css',
    html: 'html', htm: 'html', xml: 'html', svg: 'html', webmanifest: 'html',
    sh: 'sh', bash: 'sh', zsh: 'sh', shell: 'sh', bat: 'sh', cmd: 'sh', ps1: 'sh',
    yml: 'sh', yaml: 'sh',
    mk: 'make', make: 'make', makefile: 'make', dockerfile: 'sh',
    ini: 'ini', toml: 'ini', cfg: 'ini', conf: 'ini', env: 'ini', properties: 'ini',
    md: 'md', markdown: 'md',
  }
  return map[ext] || 'txt'
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/* ---------------- 组合正则：关键字 / 数字 / 函数名 / 类型名 ---------------- */
interface Comb {
  re: RegExp
  cls: TokCls[]
}

function comb(rules: [string, TokCls][]): Comb {
  return { re: new RegExp(rules.map(([src]) => `(${src})`).join('|'), 'g'), cls: rules.map(([, c]) => c) }
}

const NUM = String.raw`\b(?:0[xXbBoO][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[uUlLfFdDmM]*\b`
const FUNC = String.raw`\b[A-Za-z_]\w*(?=\s*\()`
const TYPE = String.raw`\b[A-Z][A-Za-z0-9_]*\b`

// C 系（C/C++/C#/Java/Go/Rust/Swift/Kotlin）
const KW_C_CONTROL =
  'if|else|for|while|do|switch|case|default|break|continue|return|goto|try|catch|finally|throw|throws'
const KW_C_DECL =
  'void|int|char|short|long|float|double|unsigned|signed|bool|struct|union|enum|typedef|const|static|extern|volatile|register|inline|sizeof|class|namespace|template|typename|using|new|delete|this|public|private|protected|virtual|override|final|abstract|interface|implements|extends|import|package|true|false|NULL|nullptr|byte|sbyte|uint|ulong|ushort|string|var|func|let|fn|val|impl|mut|pub|match|Self'
const COMB_C = comb([
  [NUM, 'n'],
  [`\\b(?:${KW_C_CONTROL})\\b`, 'k'],
  [`\\b(?:${KW_C_DECL})\\b`, 't'],
  [FUNC, 'f'],
  [TYPE, 'y'],
])

// JS/TS
const KW_JS_CONTROL =
  'if|else|for|while|do|switch|case|default|break|continue|return|try|catch|finally|throw|await|yield|async|of|in|from'
const KW_JS_DECL =
  'const|let|var|function|class|new|delete|typeof|instanceof|void|this|super|extends|import|export|default|null|undefined|true|false|static|get|set|interface|type|enum|implements|readonly|declare|namespace'
const COMB_JS = comb([
  [NUM, 'n'],
  [`\\b(?:${KW_JS_CONTROL})\\b`, 'k'],
  [`\\b(?:${KW_JS_DECL})\\b`, 't'],
  [String.raw`\b(?:string|number|boolean|any|unknown|never)\b`, 'v'],
  [FUNC, 'f'],
  [TYPE, 'y'],
])

// Python
const COMB_PY = comb([
  [NUM, 'n'],
  [String.raw`\b(?:if|elif|else|for|while|break|continue|return|try|except|finally|raise|with|as|assert|match|case|pass|and|or|not|in|is)`, 'k'],
  [String.raw`\b(?:def|class|lambda|import|from|global|nonlocal|del|async|await|yield|None|True|False|self|cls)`, 't'],
  [FUNC, 'f'],
  [TYPE, 'y'],
])

// Shell
const COMB_SH = comb([
  [NUM, 'n'],
  [String.raw`\b(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|function|return|exit|break|continue|local|export|set|source|echo|cd|sudo)`, 't'],
  [String.raw`\$\{?\w+\}?`, 'v'], // 变量按浅蓝（Dark+ 的变量色）
  [FUNC, 'f'],
])

/* ---------------- 逐行扫描器：注释 / 字符串 / 预处理 ---------------- */
interface ScanSt {
  block: boolean // 是否处于 /* */ 块注释中
}

/** C 系 / JS / CSS / Go 通用扫描：// 行注释、/​* 块注释、引号字符串、可选模板字符串与 # 预处理 */
function scanGeneric(line: string, st: ScanSt, opts: { line?: boolean; tpl?: boolean; pre?: boolean }): Tok[] {
  const out: Tok[] = []
  let buf = ''
  let i = 0
  const flush = () => {
    if (buf) {
      out.push({ t: buf })
      buf = ''
    }
  }
  const push = (t: string, c?: TokCls) => out.push({ t, c })
  while (i < line.length) {
    if (st.block) {
      const j = line.indexOf('*/', i)
      if (j < 0) {
        push(line.slice(i), 'c')
        i = line.length
      } else {
        push(line.slice(i, j + 2), 'c')
        i = j + 2
        st.block = false
      }
      continue
    }
    const two = line.slice(i, i + 2)
    if (opts.line && two === '//') {
      flush()
      push(line.slice(i), 'c')
      break
    }
    if (two === '/*') {
      flush()
      st.block = true
      i += 2
      continue
    }
    const ch = line[i]
    if (ch === '"' || ch === "'" || (opts.tpl && ch === '`')) {
      flush()
      let j = i + 1
      while (j < line.length && line[j] !== ch) {
        if (line[j] === '\\') j++
        j++
      }
      j = Math.min(j, line.length - 1)
      push(line.slice(i, j + 1), 's')
      i = j + 1
      continue
    }
    if (opts.pre && ch === '#' && !buf.trim()) {
      flush()
      push(line.slice(i), 'p')
      break
    }
    buf += ch
    i++
  }
  flush()
  return out
}

/** Python 扫描：# 注释、三引号跨行字符串（状态延续）、普通引号 */
function scanPy(line: string, st: { trip: string }): Tok[] {
  const out: Tok[] = []
  let buf = ''
  let i = 0
  const flush = () => {
    if (buf) {
      out.push({ t: buf })
      buf = ''
    }
  }
  const push = (t: string, c?: TokCls) => out.push({ t, c })
  while (i < line.length) {
    if (st.trip) {
      const j = line.indexOf(st.trip, i)
      if (j < 0) {
        push(line.slice(i), 's')
        i = line.length
      } else {
        push(line.slice(i, j + 3), 's')
        i = j + 3
        st.trip = ''
      }
      continue
    }
    const ch = line[i]
    const three = line.slice(i, i + 3)
    if (three === '"""' || three === "'''") {
      flush()
      const close = line.indexOf(three, i + 3)
      if (close < 0) {
        st.trip = three
        push(line.slice(i), 's')
        i = line.length
      } else {
        push(line.slice(i, close + 3), 's')
        i = close + 3
      }
      continue
    }
    if (ch === '#') {
      flush()
      push(line.slice(i), 'c')
      break
    }
    if (ch === '"' || ch === "'") {
      flush()
      let j = i + 1
      while (j < line.length && line[j] !== ch) {
        if (line[j] === '\\') j++
        j++
      }
      j = Math.min(j, line.length - 1)
      push(line.slice(i, j + 1), 's')
      i = j + 1
      continue
    }
    buf += ch
    i++
  }
  flush()
  return out
}

/** 把普通文本段按组合正则上色（先 HTML 转义再匹配，避免注入） */
function paint(text: string, c: Comb): string {
  return esc(text).replace(c.re, (...args) => {
    const m = args[0] as string
    const groups = args.slice(1, args.length - 2) as (string | undefined)[]
    const idx = groups.findIndex((g) => g !== undefined)
    return idx >= 0 ? `<span class="tk-${c.cls[idx]}">${m}</span>` : m
  })
}

function toksHtml(toks: Tok[], c: Comb): string {
  return toks.map((t) => (t.c ? `<span class="tk-${t.c}">${esc(t.t)}</span>` : paint(t.t, c))).join('')
}

/* ---------------- Markdown / HTML 用扫描器/正则直接上色 ---------------- */
function paintMd(line: string): string {
  let s = esc(line)
  if (/^#{1,6}\s/.test(line)) return `<span class="tk-t">${s}</span>`
  s = s.replace(/(`[^`]+`)/g, '<span class="tk-s">$1</span>')
  s = s.replace(/(\*\*[^*]+\*\*)/g, '<span class="tk-f">$1</span>')
  s = s.replace(/^(\s*[-*+]\s|^\s*\d+\.\s)/, '<span class="tk-k">$1</span>')
  return s
}

/** HTML/XML 行扫描器：注释（可跨行，状态延续）、标签名、属性名、属性值字符串。
 *  以前的正则链会在已插入的 <span class=…> 标记上再匹配一轮，把标记自身吃进正文，
 *  渲染出来就是「<class="tk-t">」这种乱套文本 —— 所以改成逐字符扫描原始行。 */
function scanHtml(line: string, st: ScanSt): Tok[] {
  const out: Tok[] = []
  const push = (t: string, c?: TokCls) => out.push({ t, c })
  let i = 0

  // 上一行开着的 <!-- 注释延续到本行
  if (st.block) {
    const j = line.indexOf('-->', i)
    if (j < 0) {
      push(line, 'c')
      return out
    }
    push(line.slice(0, j + 3), 'c')
    i = j + 3
    st.block = false
  }

  let buf = ''
  const flush = () => {
    if (buf) {
      push(buf)
      buf = ''
    }
  }

  while (i < line.length) {
    if (line.startsWith('<!--', i)) {
      flush()
      const j = line.indexOf('-->', i + 4)
      if (j < 0) {
        push(line.slice(i), 'c')
        st.block = true
        i = line.length
      } else {
        push(line.slice(i, j + 3), 'c')
        i = j + 3
      }
      continue
    }
    const ch = line[i]
    if (ch === '<' && /^[\/?]?[\w-]/.test(line.slice(i + 1))) {
      // 标签开始
      flush()
      const close = line[i + 1] === '/'
      push(close ? '</' : '<')
      let j = i + 1 + (close ? 1 : 0)
      const nameM = /^[\w-]+/.exec(line.slice(j))
      if (nameM) {
        push(nameM[0], 't')
        j += nameM[0].length
      }
      // 属性区：标识符一律按属性名上色（VS Code 同款），引号段按字符串
      while (j < line.length) {
        const ws = /^\s+/.exec(line.slice(j))
        if (ws) {
          push(ws[0])
          j += ws[0].length
          continue
        }
        if (line.startsWith('/>', j)) {
          push('/>')
          j += 2
          break
        }
        if (line[j] === '>') {
          push('>')
          j++
          break
        }
        const attr = /^[\w-]+/.exec(line.slice(j))
        if (attr) {
          push(attr[0], 'v')
          j += attr[0].length
          continue
        }
        const q = line[j]
        if (q === '"' || q === "'") {
          let k = j + 1
          while (k < line.length && line[k] !== q) k++
          k = Math.min(k, line.length - 1)
          push(line.slice(j, k + 1), 's')
          j = k + 1
          continue
        }
        push(line[j])
        j++
      }
      i = j
      continue
    }
    buf += ch
    i++
  }
  flush()
  return out
}

/** 只按 Tok 上色，普通文本不再过关键字正则（HTML 正文里出现 if/class 不该变蓝） */
function toksHtmlPlain(toks: Tok[]): string {
  return toks.map((t) => (t.c ? `<span class="tk-${t.c}">${esc(t.t)}</span>` : esc(t.t))).join('')
}

function paintCss(line: string, st: ScanSt): string {
  const toks = scanGeneric(line, st, { tpl: false })
  return toksHtml(toks, COMB_C).replace(/(@[\w-]+)/g, '<span class="tk-k">$1</span>')
}

function paintJson(line: string): string {
  let s = esc(line)
  s = s.replace(/("(?:\\.|[^"\\])*")(\s*:)/g, '<span class="tk-v">$1</span>$2')
  s = s.replace(/("(?:\\.|[^"\\])*")/g, '<span class="tk-s">$1</span>')
  s = s.replace(/\b(true|false|null)\b/g, '<span class="tk-t">$1</span>')
  s = s.replace(/\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g, '<span class="tk-n">$1</span>')
  return s
}

// Makefile：注释 / 赋值 / 目标 / 自动变量
function paintMake(line: string): string {
  let s = esc(line)
  if (/^\s*#/.test(line)) return `<span class="tk-c">${s}</span>`
  // 变量赋值：NAME := / ?= / =（+= 也归这类）——先判，免得目标规则把 ':=' 的冒号吞了
  s = s.replace(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*)(\+=|:=|\?=|=)/, '$1<span class="tk-v">$2</span>$3<span class="tk-k">$4</span>')
  // 目标规则：行首 word ... :（不吞行尾依赖，只标目标名与冒号）
  s = s.replace(/^(\s*)([A-Za-z0-9_.%/-]+)(\s*:)/, '$1<span class="tk-f">$2</span><span class="tk-p">$3</span>')
  // 内置指令（.PHONY 等）
  s = s.replace(/(\s|^)(\.[A-Z_]+)/g, '$1<span class="tk-k">$2</span>')
  // 函数调用 $(shell ...) 与自动变量 $@ $< $^ 等
  s = s.replace(/\$\((?:[^()]|\([^()]*\))*\)/g, (m) => `<span class="tk-f">${m}</span>`)
  s = s.replace(/\$[@%<^?+*]/g, (m) => `<span class="tk-n">${m}</span>`)
  return s
}

// INI/TOML：节名 / 键 / 注释
function paintIni(line: string): string {
  let s = esc(line)
  if (/^\s*[;#]/.test(line)) return `<span class="tk-c">${s}</span>`
  if (/^\s*\[/.test(line)) return s.replace(/\[([^\]]*)\]/, '<span class="tk-k">[$1]</span>')
  s = s.replace(/^(\s*)([A-Za-z0-9_.-]+)(\s*)(=)/, '$1<span class="tk-v">$2</span>$3<span class="tk-p">$4</span>')
  return s
}

function paintSh(line: string): string {
  let s = esc(line)
  if (/^\s*#/.test(line)) return `<span class="tk-c">${s}</span>`
  s = s.replace(/("[^"]*"|'[^']*')/g, '<span class="tk-s">$1</span>')
  s = s.replace(COMB_SH.re, (...args) => {
    const m = args[0] as string
    const groups = args.slice(1, args.length - 2) as (string | undefined)[]
    const idx = groups.findIndex((g) => g !== undefined)
    return idx >= 0 ? `<span class="tk-${COMB_SH.cls[idx]}">${m}</span>` : m
  })
  return s
}

/** 纯文本（目录树 / 规划草稿）：树形结构符压暗、← 注释斜体、首行路径提亮。
 *  不走组合正则，只做这三层视觉分层，让 text 块在深色卡里也有层次。 */
function paintTxt(line: string, first = false): string {
  let s = esc(line)
  let comment = ''
  const arrow = s.indexOf('←')
  if (arrow >= 0) {
    comment = `<span class="tk-c">${s.slice(arrow)}</span>`
    s = s.slice(0, arrow)
  }
  s = s.replace(/[\u2500-\u257F]+/g, (m) => `<span class="tk-x">${m}</span>`)
  if (first && /^[A-Za-z]:[\\\/]/.test(line.trim())) s = `<span class="tk-y">${s}</span>`
  return s + comment
}

/** HTML 单行高亮（状态装在 bag 里：标签/属性/字符串用 scanHtml；<script>/<style> 内嵌区块
 *  切换成 JS/CSS 扫描，否则整段脚本会当纯文本显示（VS Code 同款：内嵌 JS/CSS 必须有自己的配色））。
 *  从 highlightHtmlLines 拆出：流式增量缓存需要逐行快照状态，不能再一梭子扫完全部行。 */
interface HtmlBag {
  stHtml: ScanSt
  stJs: ScanSt
  stCss: ScanSt
  embed: 'none' | 'js' | 'css'
}
function highlightHtmlLine(line: string, bag: HtmlBag): string {
  const { stHtml, stJs, stCss } = bag
  let embed = bag.embed
  let out: string
  if (embed === 'js' || embed === 'css') {
    const wasJs = embed === 'js'
    const closeRe = wasJs ? /<\/script\s*>/i : /<\/style\s*>/i
    const cm = closeRe.exec(line)
    if (cm) {
      // 闭合标签之前的脚本/CSS 照常上色，</script> 本身按 HTML 标签上色
      const before = line.slice(0, cm.index)
      const tag = line.slice(cm.index)
      embed = 'none'
      const beforeHtml = wasJs
        ? toksHtml(scanGeneric(before, stJs, { line: true, tpl: true }), COMB_JS)
        : paintCss(before, stCss)
      out = beforeHtml + toksHtmlPlain(scanHtml(tag, stHtml))
    } else {
      out = wasJs
        ? toksHtml(scanGeneric(line, stJs, { line: true, tpl: true }), COMB_JS)
        : paintCss(line, stCss)
    }
  } else {
    // 同一行里 <script>…</script> 全闭合：把标签前后按 HTML、内部按 JS 分段上色
    const scriptOpen = /<script\b/i.exec(line)
    const styleOpen = /<style\b/i.exec(line)
    if (scriptOpen || styleOpen) {
      const m = (scriptOpen || styleOpen)!
      const kind = scriptOpen ? 'js' : 'css'
      const before = line.slice(0, m.index)
      const tagEnd = line.toLowerCase().indexOf('>', m.index)
      if (tagEnd < 0) {
        embed = kind
        out = toksHtmlPlain(scanHtml(line, stHtml))
      } else {
        const tag = line.slice(m.index, tagEnd + 1)
        const after = line.slice(tagEnd + 1)
        const closeRe = kind === 'js' ? /<\/script\s*>/i : /<\/style\s*>/i
        const cm = closeRe.exec(after)
        const inner = cm ? after.slice(0, cm.index) : after
        const rest = cm ? after.slice(cm.index) : ''
        const innerHtml = kind === 'js'
          ? toksHtml(scanGeneric(inner, { block: false }, { line: true, tpl: true }), COMB_JS)
          : paintCss(inner, { block: false })
        // 本行没有闭合标签 → 后续行进入内嵌语言状态，直到 </script>/</style>
        if (!cm) embed = kind
        out = toksHtmlPlain(scanHtml(before, stHtml)) + toksHtmlPlain(scanHtml(tag, stHtml)) + innerHtml + toksHtmlPlain(scanHtml(rest, stHtml))
      }
    } else {
      out = toksHtmlPlain(scanHtml(line, stHtml))
    }
  }
  bag.embed = embed
  return out
}

/** 单行高亮：lang 决定扫描器，st 是可变状态包（块注释/三引号/内嵌 script 跨行延续）。
 *  无跨行状态的语言（json/sh/md/txt）忽略 st。 */
type LineBag = ScanSt | { trip: string } | HtmlBag | Record<string, never>
function initLineBag(lang: string): LineBag {
  switch (lang) {
    case 'html':
      return { stHtml: { block: false }, stJs: { block: false }, stCss: { block: false }, embed: 'none' }
    case 'py':
      return { trip: '' }
    case 'clike':
    case 'js':
    case 'css':
      return { block: false }
    default:
      return {}
  }
}
function highlightLineAt(line: string, lang: string, bag: LineBag, idx: number): string {
  switch (lang) {
    case 'clike':
      return toksHtml(scanGeneric(line, bag as ScanSt, { line: true, pre: true }), COMB_C)
    case 'js':
      return toksHtml(scanGeneric(line, bag as ScanSt, { line: true, tpl: true }), COMB_JS)
    case 'py':
      return toksHtml(scanPy(line, bag as { trip: string }), COMB_PY)
    case 'json':
      return paintJson(line)
    case 'css':
      return paintCss(line, bag as ScanSt)
    case 'html':
      return highlightHtmlLine(line, bag as HtmlBag)
    case 'sh':
      return paintSh(line)
    case 'make':
      return paintMake(line)
    case 'ini':
      return paintIni(line)
    case 'md':
      return paintMd(line)
    default:
      return paintTxt(line, idx === 0)
  }
}
/** 状态包快照/还原：包内只有纯对象与字符串，深拷贝足够小（每行一份，≤几十字节） */
function snapBag(bag: LineBag): LineBag {
  return JSON.parse(JSON.stringify(bag))
}

export function highlightLines(text: string, lang: string): string[] {
  const lines = text.split('\n')
  const bag = initLineBag(lang)
  return lines.map((line, idx) => highlightLineAt(line, lang, bag, idx))
}

/** 流式增量高亮缓存。
 *  流式写码时开放的围栏代码块整段属于渲染「尾巴」，每个刷新帧都对全部行重扫一遍
 *  是滚动卡顿的主源（O(总行数)×每帧，几百行时单帧可上百 ms）。Codex/Claude 的做法是
 *  增量高亮：行内容不变且其之前的内容不变 → 行首状态就不变 → 整行结果可直接复用，
 *  每帧只重扫变化的行（通常只有正在生长的最后一行）和新增行。 */
export interface StreamHLCache {
  lang: string
  src: string[]
  rows: string[]
  snaps: LineBag[]
}
export function createStreamHLCache(): StreamHLCache {
  return { lang: '', src: [], rows: [], snaps: [] }
}
export function highlightLinesStream(text: string, lang: string, cache: StreamHLCache): string[] {
  // 语言切换 / 超大块：不走缓存（超大块一次性渲染，缓存反而占内存）
  if (lang !== cache.lang || cache.src.length > 3000) {
    cache.lang = lang
    cache.src = []
    cache.rows = []
    cache.snaps = []
  }
  const lines = text.split('\n')
  // 公共前缀：已缓存且内容未变的行直接复用
  let k = 0
  const n = Math.min(lines.length, cache.src.length)
  while (k < n && cache.src[k] === lines[k]) k++
  if (k === lines.length && k === cache.src.length) return cache.rows
  let bag: LineBag = k > 0 && cache.snaps[k - 1] ? snapBag(cache.snaps[k - 1]) : initLineBag(lang)
  const rows = cache.rows.slice(0, k)
  const snaps = cache.snaps.slice(0, k)
  for (let i = k; i < lines.length; i++) {
    rows.push(highlightLineAt(lines[i]!, lang, bag, i))
    snaps.push(snapBag(bag))
  }
  cache.src = lines
  cache.rows = rows
  cache.snaps = snaps
  return rows
}
