// 界面明细与命令输出的源头限容（对齐 Codex webview：aggregatedOutput 进 store 前就截断到默认 20,000 字符）。
// 原则：完整数据仍在工作区原文件 / bg_output/*.log（outputPath）里，模型侧 for_model 预算独立；界面 state 绝不承载单行数十万字符。

export const UI_LINE_MAX_CHARS = 500
export const MODEL_GREP_LINE_MAX_CHARS = 300
export const UI_GREP_FILE_MAX_LINES = 200
export const UI_GREP_FILE_MAX_CHARS = 24_000
export const UI_GREP_TOTAL_MAX_LINES = 800
export const UI_GREP_TOTAL_MAX_CHARS = 120_000
export const UI_READ_DETAIL_MAX_LINES = 200
export const UI_READ_DETAIL_MAX_CHARS = 40_000
export const UI_COMMAND_OUTPUT_MAX_CHARS = 20_000
export const UI_GLOB_DETAIL_MAX_FILES = 300

export function capDetailLine(text: string, maxChars = UI_LINE_MAX_CHARS): string {
  const s = String(text ?? '')
  return s.length <= maxChars ? s : s.slice(0, Math.max(1, maxChars - 2)) + ' …'
}

/** Codex eLe 语义：超长只保留最后 maxChars 个字符并打 [output truncated] 前缀（剥掉已有前缀防叠加）。 */
export function capUiCommandOutput(text: string, maxChars = UI_COMMAND_OUTPUT_MAX_CHARS): string {
  const prefix = '[output truncated] '
  let raw = String(text ?? '')
  if (raw.startsWith(prefix)) raw = raw.slice(prefix.length)
  if (maxChars <= 0) return ''
  if (raw.length <= maxChars) return raw
  return prefix + raw.slice(-maxChars)
}

/** 把「行号\t内容」列表截成有界 UI snippet，保证返回行数与实际 snippet 行数一致（调用方据此算 to，不误导行范围）。 */
export function boundReadDetailSnippet(fullNumbered: string): { snippet: string; emittedLines: number; truncated: boolean } {
  const rawLines = String(fullNumbered || '').split('\n').filter((l) => l.length > 0)
  if (!rawLines.length) return { snippet: '', emittedLines: 0, truncated: false }
  const out: string[] = []
  let totalChars = 0
  for (const line of rawLines) {
    if (out.length >= UI_READ_DETAIL_MAX_LINES) break
    const capped = capDetailLine(line, UI_LINE_MAX_CHARS)
    if (out.length > 0 && totalChars + capped.length + 1 > UI_READ_DETAIL_MAX_CHARS) break
    out.push(capped)
    totalChars += capped.length + 1
  }
  return { snippet: out.join('\n'), emittedLines: out.length, truncated: out.length < rawLines.length }
}

export interface GrepGroupLike {
  path: string
  count: number
  total: number
  more?: number
  lines: { n: number; text: string }[]
}

export function boundGrepDetailGroups(groups: GrepGroupLike[]): { files: GrepGroupLike[]; moreFiles: number; truncated: boolean } {
  const files: GrepGroupLike[] = []
  let keptTotal = 0
  let keptCharsTotal = 0
  let omittedFiles = 0
  for (const g of groups) {
    const outLines: { n: number; text: string }[] = []
    let fileChars = 0
    for (const l of g.lines) {
      if (outLines.length >= UI_GREP_FILE_MAX_LINES || keptTotal + outLines.length >= UI_GREP_TOTAL_MAX_LINES) break
      const text = capDetailLine(l.text, UI_LINE_MAX_CHARS)
      if (outLines.length > 0 && (fileChars + text.length > UI_GREP_FILE_MAX_CHARS || keptCharsTotal + fileChars + text.length > UI_GREP_TOTAL_MAX_CHARS)) break
      outLines.push({ n: l.n, text })
      fileChars += text.length + 1
    }
    const more = (g.more || 0) + (g.lines.length - outLines.length)
    if (outLines.length === 0 && (g.lines.length > 0 || g.more)) {
      omittedFiles++
      continue
    }
    files.push({ ...g, more: more > 0 ? more : undefined, lines: outLines })
    keptTotal += outLines.length
    keptCharsTotal += fileChars
  }
  return { files, moreFiles: omittedFiles, truncated: omittedFiles > 0 || files.some((f) => (f.more || 0) > 0) }
}
