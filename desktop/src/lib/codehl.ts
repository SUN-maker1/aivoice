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

/** 逐行高亮：返回每行 HTML（不含行号）。跨行注释/三引号由内部状态延续。 */
export function highlightLines(text: string, lang: string): string[] {
  const lines = text.split('\n')
  const st: ScanSt = { block: false }
  const pst = { trip: '' }
  return lines.map((line, idx) => {
    switch (lang) {
      case 'clike':
        return toksHtml(scanGeneric(line, st, { line: true, pre: true }), COMB_C)
      case 'js':
        return toksHtml(scanGeneric(line, st, { line: true, tpl: true }), COMB_JS)
      case 'py':
        return toksHtml(scanPy(line, pst), COMB_PY)
      case 'json':
        return paintJson(line)
      case 'css':
        return paintCss(line, st)
      case 'html':
        return toksHtmlPlain(scanHtml(line, st))
      case 'sh':
        return paintSh(line)
      case 'md':
        return paintMd(line)
      default:
        return paintTxt(line, idx === 0)
    }
  })
}
