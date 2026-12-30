/* 聊天代码片段 / 命令代码输出的展示辅助（纯函数，桌面与手机端共用同一逻辑）。 */
import { highlightLines, langOf } from './codehl'

export interface NumberedSnippetRow {
  no: number
  html: string
}

/** HTML 代码片段若开头已在 <script> 内（没有开标签、JS 代码行占多数），借虚拟 script 上下文高亮内嵌 JS。 */
function highlightCodeText(raw: string, lang: string): string[] {
  const lines = raw.split('\n')
  const codeLines = lines.filter((code) => /\b(?:var|let|const|function|return|if|window|document)\b/.test(code)).length
  const htmlOpenTags = lines.filter((code) => /<(?!\/)(?:div|span|html|head|body|section|p|button|input)\b/i.test(code)).length
  const jsSignal = codeLines >= 2 || (codeLines >= 1 && htmlOpenTags === 0 && /[{};]/.test(raw))
  if (lang === 'html' && !/<script\b/i.test(raw) && jsSignal && codeLines > htmlOpenTags) {
    return highlightLines('<script>\n' + raw + '\n</script>', 'html').slice(1, -1)
  }
  return highlightLines(raw, lang)
}

/** 后端 read detail.snippet 的格式是 `行号\t代码`。把行号拆到独立 gutter，代码交给语法高亮。
 *  兼容旧数据里未带行号或最后一行被 2500 字截断的情况；copyText 用 raw 不会带走行号。 */
export function parseNumberedSnippet(snippet: string, path = '', fallbackStart = 1): { lang: string; rows: NumberedSnippetRow[]; raw: string } {
  const lines = String(snippet || '').replace(/\r\n?/g, '\n').split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  let nextNo = Math.max(1, Math.trunc(Number(fallbackStart)) || 1)
  const parsed = lines.map((line) => {
    const m = /^\s*(\d+)\t([\s\S]*)$/.exec(line)
    if (m) {
      const no = Number(m[1])
      nextNo = no + 1
      return { no, code: m[2] }
    }
    return { no: nextNo++, code: line }
  })
  const lang = langOf(path)
  const raw = parsed.map((r) => r.code).join('\n')
  const html = highlightCodeText(raw, lang)
  return {
    lang,
    raw,
    rows: parsed.map((r, i) => ({ no: r.no, html: html[i] || ' ' })),
  }
}

const READ_CMD_RE = /(?:^|[\s;|&(])(?:Get-Content|gc|cat|type|less|more|head|tail|bat)\b/i
const CODE_FILE_RE = /[\w./\\~-]+\.(?:html?|xml|svg|vue|tsx?|jsx?|mjs|cjs|json|py|css|scss|less|ya?ml|toml|ini|cfg|sh|bash|zsh|ps1|bat|cmd|go|rs|java|cs|cpp|cc|cxx|c|h|hpp|md)\b/gi

/** 只有「读取文件类」命令才把目标文件后缀当代码语言；运行 `node a.js` 的输出是程序日志，不能误染。 */
export function inferCommandCodeLang(command: string, output: string): string | null {
  const cleanCmd = String(command || '').replace(/^(?:powershell|pwsh|cmd|bash|sh|zsh)\s*:\s*/i, '')
  if (READ_CMD_RE.test(cleanCmd)) {
    const files = cleanCmd.match(CODE_FILE_RE) || []
    for (const f of files) {
      const lang = langOf(f)
      if (lang !== 'txt') return lang
    }
  }

  // 兜底内容识别（保守）：足够多的代码特征才启用，避免 git 状态、路径列表、普通日志被染色
  const cleanOut = stripAnsi(output).replace(/\r\n?/g, '\n')
  const nonEmpty = cleanOut.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 60)
  if (!nonEmpty.length) return null
  const scores: [string, RegExp][] = [
    ['html', /(?:<!doctype\s+html|<\/?(?:html|head|body|script|style|div|span|template)\b[^>]*>)/i],
    ['js', /^(?:import|export)\s+.+from\s+['"]|^(?:const|let|var|function|class)\s+[A-Za-z_$][\w$]*/],
    ['py', /^(?:def|class)\s+[A-Za-z_]\w*\s*\(|^from\s+\w+\s+import\s+\w+|^if\s+__name__\s*==/],
    ['css', /^[.#]?[A-Za-z_-][\w-]*(?:\s*[:,]\s*[\w-]+)*\s*\{\s*$/],
  ]
  for (const [lang, re] of scores) {
    const hits = nonEmpty.filter((line) => re.test(line)).length
    if (hits >= 2 || (hits >= 1 && nonEmpty.length <= 4 && new RegExp(re.source, re.flags.includes('i') ? 'i' : '').test(cleanOut))) {
      if (lang === 'css' && !/\{[\s\S]*\}/.test(cleanOut)) continue
      return lang
    }
  }
  return null
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
}

export interface CommandOutputPreview {
  isCode: boolean
  label: string
  lang: string
  rawLines: string[]
  htmlLines: string[]
  /** 每行左侧 gutter 显示的真实行号（grep/findstr `行号:代码` 输出时取原文件行号，否则为 1..N） */
  nos: (number | string)[]
  /** 非代码文本的显示行：非表格对齐的普通句子里折叠连续空格/制表符（复制仍用原文） */
  displayLines: string[]
  /** 非代码 grep 输出是否也显示真实行号 gutter */
  gutter?: boolean
}

/** 把 \t 按代码自身列位置展开为固定 tab 宽度空格，避免 `28645:` 等前缀把 tab 停靠点整体推偏 */
export function expandTabs(line: string, tabSize = 4): string {
  if (!line.includes('\t')) return line
  let out = ''
  let col = 0
  for (const ch of line) {
    if (ch === '\t') {
      const n = tabSize - (col % tabSize)
      out += ' '.repeat(n)
      col += n
    } else {
      out += ch
      col++
    }
  }
  return out
}

const GREP_CMD_RE = /\b(?:findstr|grep|rg|ag|ack|Select-String)\b/i
const BARE_NO_RE = /^(\d{1,7}):(.*)$/
const FILE_NO_RE = /^((?:[A-Za-z]:)?[^:\s][^:]{0,200}?):(\d{1,7}):(.*)$/
const CLOCK_TIME_RE = /^\d{1,2}:\d{2}:\d{2}/

/** 识别 findstr / rg / grep `行号:代码` 或 `文件:行号:代码` 输出：剥离前缀让 gutter 显示真实文件行号。 */
function parseGrepLines(lines: string[], command: string): { nos: (number | string)[]; codeLines: string[]; files: (string | undefined)[] } | null {
  const nonEmpty = lines.filter((l) => l.trim())
  if (!nonEmpty.length) return null
  const hitCount = (arr: string[]) => arr.reduce((n, l) => n + (!CLOCK_TIME_RE.test(l) && (BARE_NO_RE.test(l) || FILE_NO_RE.test(l)) ? 1 : 0), 0)
  const grepCmd = GREP_CMD_RE.test(command)
  const ratio = hitCount(nonEmpty) / nonEmpty.length
  if (!grepCmd && (ratio < 0.6 || nonEmpty.length < 2)) return null
  if (grepCmd && ratio < 0.5) return null
  let matched = 0
  const nos: (number | string)[] = []
  const codeLines: string[] = []
  const files: (string | undefined)[] = []
  for (const l of lines) {
    const mb = !CLOCK_TIME_RE.test(l) ? BARE_NO_RE.exec(l) : null
    const mf = !mb ? FILE_NO_RE.exec(l) : null
    if (mb) {
      nos.push(Number(mb[1]))
      codeLines.push(expandTabs(mb[2]))
      files.push(undefined)
      matched++
    } else if (mf && (grepCmd || l.trim())) {
      const f = mf[1]
      const base = f.split(/[\\/]/).pop() || f
      nos.push(Number(mf[2]))
      codeLines.push(expandTabs(mf[3]))
      files.push(base)
      matched++
    } else {
      nos.push('')
      codeLines.push(expandTabs(l))
      files.push(undefined)
    }
  }
  if (matched < 1) return null
  return { nos, codeLines, files }
}

function spaceRunStarts(s: string): number[] {
  const out: number[] = []
  const re = /[ \t]{2,}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) out.push(m.index)
  return out
}

/** 普通文本显示行：相邻行共享列起点时视为表格保留对齐；孤立的固定宽度填充（如中文 copy 的「已复制       1 个文件。」）折叠成单空格。 */
export function formatPlainOutputLines(lines: string[]): string[] {
  const starts = lines.map(spaceRunStarts)
  const multi = lines.map((l, i) => l.trim().length > 0 && starts[i].length > 0)
  return lines.map((ln, i) => {
    if (!ln.trim()) return ln
    const hasMulti = multi[i]
    if (!hasMulti) return expandTabs(ln)
    const neighbors = [i - 1, i + 1].filter((j) => j >= 0 && j < lines.length && multi[j])
    const isTableRow = neighbors.some((j) => starts[i].some((a) => starts[j].some((b) => Math.abs(a - b) <= 8)))
    if (isTableRow) return expandTabs(ln)
    return ln.replace(/\t/g, '    ').replace(/ {2,}/g, ' ').trimEnd()
  })
}

/* 中文 Windows 控制台（GBK/cp936）按「1 汉字 = 2 列、1 拉丁字符/空格 = 1 列」计算 dir/findstr 等输出的列起点；
   而前端字体栈里拉丁用 JetBrains Mono（0.6em），汉字回退到雅黑（1em），两者比例是 1:1.67 而不是 1:2，
   导致行内每出现一个汉字后面的列就偏一点。这里把全角字符逐个放进 width:2ch 的格子，
   半角片段保持普通文本，让后续所有列严格落在 N×ch 的等宽网格上。 */
const WIDE_TERM_CHAR = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/

export function isWideTermChar(ch: string): boolean {
  return WIDE_TERM_CHAR.test(ch)
}

/** 把一行终端文本切成渲染片段：半角连续段合并为一个片段（自然 1ch/字），全角字符逐字成片段（配 .wch 2ch 定宽居中）。 */
export function termLineSegs(line: string): { t: string; wide: boolean }[] {
  const out: { t: string; wide: boolean }[] = []
  for (const ch of line || '') {
    const wide = isWideTermChar(ch)
    if (wide) out.push({ t: ch, wide: true })
    else {
      const last = out[out.length - 1]
      if (last && !last.wide) last.t += ch
      else out.push({ t: ch, wide: false })
    }
  }
  return out
}

export function buildCommandOutputPreview(command: string, output: string): CommandOutputPreview {
  const normalized = stripAnsi(output).replace(/\r\n?/g, '\n')
  const rawLines = normalized.split('\n').filter((l, i, a) => !(i === a.length - 1 && l === ''))
  const lang = inferCommandCodeLang(command, output) || 'txt'
  const grep = parseGrepLines(rawLines, command)
  const labelMap: Record<string, string> = {
    html: 'HTML', js: 'JavaScript', json: 'JSON', py: 'Python', css: 'CSS', sh: 'Shell',
    clike: 'Code', ini: 'Config', make: 'Make', md: 'Markdown',
  }
  if (lang === 'txt' && grep) {
    // grep 命中文件后缀可推断语言时用推断语言高亮代码；推不出来退化为带真实行号的纯文本
    const withPath = command.match(/[\w./\\~-]+\.(?:ts|tsx|js|jsx|mjs|vue|py|html?|css|json|go|java|c|cpp|h)\b/i)
    const inferred = withPath ? langOf(withPath[0]) : 'txt'
    const nos = grep.nos
    // 命令卡纯文本一律保留原始空白（只展开 Tab），不折叠连续空格，保证列对齐
    const plainLines = grep.codeLines.map((l) => expandTabs(l))
    if (inferred === 'txt') {
      return { isCode: false, label: '', lang: 'txt', rawLines, htmlLines: [], nos, displayLines: plainLines, gutter: true }
    }
    return { isCode: true, label: (labelMap[inferred] || 'Code'), lang: inferred, rawLines: grep.codeLines, htmlLines: highlightCodeText(grep.codeLines.join('\n'), inferred), nos, displayLines: plainLines }
  }
  if (lang === 'txt') {
    return {
      isCode: false, label: '', lang, rawLines, htmlLines: [],
      nos: rawLines.map((_, i) => i + 1),
      displayLines: rawLines.map((l) => expandTabs(l)),
    }
  }
  // 文件后缀优先显示更具体的标签（如 TS / JS）
  const m = command.match(/\.(ts|tsx|js|jsx|vue|py|html?)\b/i)
  const extLabel = m ? ({ ts: 'TypeScript', tsx: 'TSX', js: 'JavaScript', jsx: 'JSX', vue: 'Vue', py: 'Python', htm: 'HTML', html: 'HTML' } as Record<string, string>)[m[1].toLowerCase()] : ''
  const codeLines = (grep ? grep.codeLines : rawLines).map((l) => expandTabs(l))
  return {
    isCode: true, label: extLabel || labelMap[lang] || 'Code', lang,
    rawLines: codeLines, htmlLines: highlightCodeText(codeLines.join('\n'), lang),
    nos: grep ? grep.nos : rawLines.map((_, i) => i + 1),
    displayLines: codeLines,
  }
}

export interface DiffLineLike { t: string; s: string; a?: number; b?: number }

/** wsDiffLines 的省略行是 {t:' ', s:'…'} 且不带 a/b；代码里真实的一行「…」会有行号字段。 */
export function isDiffGapRow(ln: DiffLineLike): boolean {
  return ln.t === ' ' && ln.s.trim() === '…' && ln.a == null && ln.b == null
}

/** 单行号栏使用「新文件行号」：上下文/新增取 b（或顺延），删除行留空。省略间隔不占号。 */
export function diffLineNumbers(rows: DiffLineLike[]): (number | '')[] {
  let nextNew = 1
  return rows.map((ln) => {
    if (isDiffGapRow(ln) || ln.t === '-') return ''
    const n = ln.b != null ? ln.b : nextNew
    nextNew = n + 1
    return n
  })
}

export function highlightDiffLines(rows: DiffLineLike[], path = ''): string[] {
  return highlightLines(rows.map((r) => r.s).join('\n'), langOf(path))
}
