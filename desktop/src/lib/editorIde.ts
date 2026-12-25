// IDE 编辑器纯函数辅助：textarea 选区偏移转 1-based 行/列号、行范围替换、跳行偏移。
// 与后端 editorContext.ts 的行替换语义保持一致（统一 \n 切分，不吞尾部行）。

export interface CursorSelInfo {
  startLine: number
  endLine: number
  cursorLine: number
  charCol: number
  hasSel: boolean
  text: string
}

export function cursorSelFromOffsets(text: string, selStart: number, selEnd: number): CursorSelInfo {
  const len = text.length
  const a = Math.max(0, Math.min(len, Math.trunc(Number(selStart) || 0)))
  const b = Math.max(a, Math.min(len, Math.trunc(Number(selEnd) || 0)))
  const lineAt = (idx: number): number => {
    let n = 1
    for (let i = 0; i < idx; i++) if (text.charCodeAt(i) === 10) n++
    return n
  }
  const hasSel = b > a
  const startLine = lineAt(a)
  const endIdx = hasSel && text[b - 1] === '\n' ? b - 1 : b
  const endLine = lineAt(Math.max(a, endIdx))
  const lastNl = text.lastIndexOf('\n', Math.max(0, b - 1))
  const lastNlA = a <= 0 ? -1 : text.lastIndexOf('\n', a - 1)
  const charCol = hasSel ? Math.max(1, a - lastNlA) : Math.max(1, b - lastNl)
  return {
    startLine,
    endLine,
    cursorLine: startLine,
    charCol,
    hasSel,
    text: hasSel ? text.slice(a, b) : '',
  }
}

export function jumpOffsetForLine(text: string, line1: number): number {
  const target = Math.max(1, Math.trunc(Number(line1) || 1))
  if (target <= 1) return 0
  let line = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++
      if (line === target) return i + 1
    }
  }
  return text.length
}

export function applyLinesReplacementToDraft(draft: string, startLine: number, endLine: number, replacementText: string): string {
  const lines = String(draft || '').replace(/\r\n/g, '\n').split('\n')
  const s = Math.max(1, Math.min(lines.length, Math.trunc(Number(startLine) || 1)))
  const e = Math.max(s, Math.min(lines.length, Math.trunc(Number(endLine) || s)))
  const clean = String(replacementText || '').replace(/\r\n/g, '\n').replace(/\n$/, '')
  lines.splice(s - 1, e - s + 1, ...(clean ? clean.split('\n') : []))
  return lines.join('\n')
}

/** 输入一行中的字符偏移（1-based）算字符列 */
export function charColOfLineOffset(lineText: string, offset0: number): number {
  return Math.max(1, Math.min(lineText.length + 1, Math.trunc(offset0 || 0) + 1))
}
