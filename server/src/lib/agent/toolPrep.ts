export interface ToolPrepInfo {
  name: string
  path: string
  kind: 'file' | 'cmd' | 'plan' | 'choice'
  chars: number
  lines: number
  tail: string
  /** 正在生成的参数字段（编辑工具区分 old/new，前端据此标注当前预览的是原文还是新内容） */
  field?: 'old' | 'new' | 'content' | 'command' | 'patch'
  /** ws_edit_file 多段替换时当前正在生成第几处（1-based） */
  editIndex?: number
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

/** 取某个字符串字段的已到达部分，同时返回该字段 token 的起始位置（用于判断哪个字段最后开始流）。 */
function partialField(text: string, field: string, last = false): { value: string; start: number } {
  const re = new RegExp(`(?<!\\\\)"${field}"\\s*:\\s*"`, 'g')
  let m: RegExpExecArray | null
  let start = -1
  let tokenStart = -1
  while ((m = re.exec(text))) {
    tokenStart = m.index
    start = m.index + m[0].length
    if (!last) break
  }
  if (start < 0) return { value: '', start: -1 }
  let raw = ''
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (!escaped && ch === '"') break
    raw += ch
    if (!escaped && ch === '\\') escaped = true
    else escaped = false
  }
  return { value: decodeJsonFragment(raw), start: tokenStart }
}

/** 从尚未流式写完的 tool_calls JSON 参数里安全取出某个字符串字段的已到达部分。 */
export function extractPartialJsonString(text: string, field: string, last = false): string {
  return partialField(text, field, last).value
}

/** ws_edit_file 的 edits 数组里 old/new 交替出现：取「最后开始流」的那个字段，
 *  否则流第二处修改的 old 时还会一直显示第一处的 new（预览卡在旧的一行不动）。 */
function editPreviewField(argsText: string): { field: 'old' | 'new'; value: string; editIndex: number } | null {
  const oldF = partialField(argsText, 'old', true)
  const newF = partialField(argsText, 'new', true)
  let cur: { field: 'old' | 'new'; value: string; start: number } | null = null
  if (oldF.start >= 0) cur = { field: 'old', value: oldF.value, start: oldF.start }
  if (newF.start >= 0 && (!cur || newF.start > cur.start)) cur = { field: 'new', value: newF.value, start: newF.start }
  if (!cur) return null
  const oldBefore = (argsText.slice(0, cur.start).match(/(?<!\\)"old"\s*:\s*"/g) || []).length
  const editIndex = cur.field === 'old' ? oldBefore + 1 : Math.max(1, oldBefore)
  return { field: cur.field, value: cur.value, editIndex }
}

export function buildToolPrepInfo(name: string, argsText: string): ToolPrepInfo | null {
  if (!argsText || argsText.length < 3) return null
  if (name === 'ws_write_file') {
    const path = extractPartialJsonString(argsText, 'path')
    const content = extractPartialJsonString(argsText, 'content')
    if (!path && !content.trim()) return null
    return {
      name, path, kind: 'file', field: 'content',
      chars: content.length,
      lines: content ? content.split('\n').length : 0,
      tail: content.slice(-2000),
    }
  }
  if (name === 'apply_patch') {
    const patch = extractPartialJsonString(argsText, 'patch')
    const m = /^\*\*\* Update File:\s*(.+)$/m.exec(patch)
    return {
      name, path: m ? m[1]!.trim() : '', kind: 'file', field: 'patch',
      chars: patch.length,
      lines: patch ? patch.split('\n').length : 0,
      tail: patch.slice(-2000),
    }
  }
  if (name === 'ws_edit_file') {
    const path = extractPartialJsonString(argsText, 'path')
    if (!path) return null
    const cur = editPreviewField(argsText)
    const value = cur?.value || ''
    return {
      name, path, kind: 'file',
      field: cur?.field || 'new',
      editIndex: cur?.editIndex || 1,
      chars: value.length,
      lines: value ? value.split('\n').length : 0,
      tail: value.slice(-2000),
    }
  }
  if (name === 'ws_run_command') {
    const cmd = extractPartialJsonString(argsText, 'command')
    if (!cmd.trim()) return null
    return { name, path: '', kind: 'cmd', field: 'command', chars: cmd.length, lines: 0, tail: cmd.slice(-1200) }
  }
  if (name === 'ws_plan' || name === 'ask_choice') {
    return { name, path: '', kind: name === 'ws_plan' ? 'plan' : 'choice', chars: argsText.length, lines: 0, tail: '' }
  }
  return null
}
