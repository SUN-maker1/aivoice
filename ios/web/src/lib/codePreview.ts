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
}

export function buildCommandOutputPreview(command: string, output: string): CommandOutputPreview {
  const normalized = stripAnsi(output).replace(/\r\n?/g, '\n')
  const rawLines = normalized.split('\n').filter((l, i, a) => !(i === a.length - 1 && l === ''))
  const lang = inferCommandCodeLang(command, output) || 'txt'
  const labelMap: Record<string, string> = {
    html: 'HTML', js: 'JavaScript', json: 'JSON', py: 'Python', css: 'CSS', sh: 'Shell',
    clike: 'Code', ini: 'Config', make: 'Make', md: 'Markdown',
  }
  if (lang === 'txt') return { isCode: false, label: '', lang, rawLines, htmlLines: [] }
  // 文件后缀优先显示更具体的标签（如 TS / JS）
  const m = command.match(/\.(ts|tsx|js|jsx|vue|py|html?)\b/i)
  const extLabel = m ? ({ ts: 'TypeScript', tsx: 'TSX', js: 'JavaScript', jsx: 'JSX', vue: 'Vue', py: 'Python', htm: 'HTML', html: 'HTML' } as Record<string, string>)[m[1].toLowerCase()] : ''
  return { isCode: true, label: extLabel || labelMap[lang] || 'Code', lang, rawLines, htmlLines: highlightCodeText(rawLines.join('\n'), lang) }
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
