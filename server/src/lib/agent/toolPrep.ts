export interface ToolPrepInfo {
  name: string
  path: string
  kind: 'file' | 'cmd' | 'plan' | 'choice'
  chars: number
  lines: number
  tail: string
}

function decodeJsonFragment(raw: string): string {
  let s = raw
  s = s.replace(/\\u[0-9a-fA-F]{0,3}$/, '')
  let bs = 0
  for (let i = s.length - 1; i >= 0 && s[i] === '\\'; i--) bs++
  if (bs % 2 === 1) s = s.slice(0, -1)
  try { return JSON.parse(`"${s}"`) } catch {
    return s.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
}

/** 从尚未流式写完的 tool_calls JSON 参数里安全取出某个字符串字段的已到达部分。 */
export function extractPartialJsonString(text: string, field: string, last = false): string {
  const re = new RegExp(`(?<!\\\\)"${field}"\\s*:\\s*"`, 'g')
  let m: RegExpExecArray | null
  let start = -1
  while ((m = re.exec(text))) {
    start = m.index + m[0].length
    if (!last) break
  }
  if (start < 0) return ''
  let raw = ''
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (!escaped && ch === '"') break
    raw += ch
    if (!escaped && ch === '\\') escaped = true
    else escaped = false
  }
  return decodeJsonFragment(raw)
}

export function buildToolPrepInfo(name: string, argsText: string): ToolPrepInfo | null {
  if (!argsText || argsText.length < 3) return null
  if (name === 'ws_write_file') {
    const path = extractPartialJsonString(argsText, 'path')
    const content = extractPartialJsonString(argsText, 'content')
    if (!path && !content.trim()) return null
    return {
      name, path, kind: 'file',
      chars: content.length,
      lines: content ? content.split('\n').length : 0,
      tail: content.slice(-2000),
    }
  }
  if (name === 'ws_edit_file') {
    const path = extractPartialJsonString(argsText, 'path')
    const nw = extractPartialJsonString(argsText, 'new', true)
    if (!path) return null
    return {
      name, path, kind: 'file',
      chars: nw.length,
      lines: nw ? nw.split('\n').length : 0,
      tail: nw.slice(-2000),
    }
  }
  if (name === 'ws_run_command') {
    const cmd = extractPartialJsonString(argsText, 'command')
    if (!cmd.trim()) return null
    return { name, path: '', kind: 'cmd', chars: cmd.length, lines: 0, tail: cmd.slice(-1200) }
  }
  if (name === 'ws_plan' || name === 'ask_choice') {
    return { name, path: '', kind: name === 'ws_plan' ? 'plan' : 'choice', chars: argsText.length, lines: 0, tail: '' }
  }
  return null
}
