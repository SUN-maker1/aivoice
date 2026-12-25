// 编辑器集成（IDE 级上下文与内联改写的纯逻辑层）：光标/选区注入块、手动保存一次性告知、
// 内联改写提示词与围栏清洗、行范围替换、diff 分块、词边界引用兜底检索（无 LSP 也能用）。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { diffLines } from 'diff'

const REF_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.py', '.go', '.rs', '.java', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.php', '.rb', '.swift', '.kt'])
const REF_SKIP = new Set(['.git', '.svn', '.hg', 'node_modules', '__pycache__', 'dist', 'build', 'out', 'target', '.venv', 'venv', 'coverage', '.idea'])

const clampInt = (v: unknown, def: number, lo: number, hi: number): number => {
  const n = Math.trunc(Number(v))
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def
}

export interface EditorContextRaw {
  path?: unknown
  cursor_line?: unknown
  start_line?: unknown
  end_line?: unknown
  text?: unknown
}

/** 生成一次性尾部注入的「当前编辑器上下文」块（基于请求时从磁盘读到的最新内容，防陈旧文本） */
export function buildEditorContextBlock(raw: EditorContextRaw | null | undefined, fileText: string | null, relPath: string): string {
  if (!raw || typeof raw.path !== 'string' || !raw.path.trim() || !fileText) return ''
  const lines = fileText.replace(/\r\n/g, '\n').split('\n')
  const total = lines.length || 1
  const cursor = clampInt(raw.cursor_line, 1, 1, total)
  const selRaw = clampInt(raw.start_line, 0, 0, total)
  const selEndRaw = clampInt(raw.end_line, 0, 0, total)
  const hasSel = selRaw >= 1 && selEndRaw >= selRaw && selEndRaw - selRaw + 1 <= 300
  const capText = (s: string, max: number) => (s.length > max ? s.slice(0, max) + '\n…（片段过长已截断）' : s)

  if (hasSel) {
    const lineSlice = lines.slice(selRaw - 1, selEndRaw).join('\n')
    const body = (typeof raw.text === 'string' && raw.text.trim()) ? raw.text : lineSlice
    return [
      `【编辑器现场 · 用户当前打开并选中的代码】文件：${relPath}，选中第 ${selRaw}–${selEndRaw} 行（光标第 ${cursor} 行）。`,
      '用户正在看的最新代码如下（若与旧历史不一致以此为准；需要改整个文件时请结合上下文或调用工具读写）：',
      '```' + (extname(relPath).slice(1) || '') + `\n${capText(body.replace(/\r\n/g, '\n'), 6000)}\n\`\`\``,
    ].join('\n')
  }

  const from = Math.max(1, cursor - 6)
  const to = Math.min(total, cursor + 6)
  const numbered = lines.slice(from - 1, to).map((ln, i) => `${from + i}${from + i === cursor ? ' →' : '   '}| ${ln}`).join('\n')
  return [
    `【编辑器现场 · 用户当前光标位置】文件：${relPath}，光标在第 ${cursor} 行（共 ${total} 行；→ 标记为光标行）。`,
    capText(numbered, 2200),
  ].join('\n')
}

// 用户在编辑器手动保存 / 内联接受改写后，给下一轮 AI 一次性提醒（消费即删，不每轮重复发）
const pendingEdits = new Map<string, Map<string, { count: number; kind: string }>>()

export function recordEditorFileEdit(wsId: string, relPath: string, kind = '编辑器手动修改'): void {
  if (!wsId || !relPath) return
  let m = pendingEdits.get(wsId)
  if (!m) { m = new Map(); pendingEdits.set(wsId, m) }
  const key = `${relPath}\u0000${kind}`
  const prev = m.get(key) || { count: 0, kind }
  prev.count += 1
  m.set(key, prev)
  while (m.size > 20) m.delete(m.keys().next().value as string)
}

export function drainEditorFileEdits(wsId: string): string {
  const m = wsId ? pendingEdits.get(wsId) : undefined
  if (!m || !m.size) return ''
  pendingEdits.delete(wsId)
  const lines = [...m.entries()].slice(0, 15).map(([k, v]) => {
    const rel = k.split('\u0000')[0]!
    return `- ${rel}（${v.kind}${v.count > 1 ? `，共 ${v.count} 次保存` : ''}）`
  })
  return `【外部/手动编辑提醒】自上一轮以来，工作区里这些文件在对话外被用户手动修改或内联接受改写（均已自动备份旧版）：\n${lines.join('\n')}\n如果你接下来要改这些文件，请先读取最新内容，不要把用户刚改的内容覆盖回旧版本。`
}

export function _resetEditorContextForTest(): void {
  pendingEdits.clear()
}

export function extractWordAt(text: string, line1: number, char1 = 1): string {
  const lines = String(text || '').split(/\r?\n/)
  const line = lines[clampInt(line1, 1, 1, Math.max(1, lines.length)) - 1] || ''
  const pos = clampInt(char1, 1, 1, Math.max(1, line.length + 1)) - 1
  const re = /[A-Za-z_$一-龥][\w$一-龥]*/g
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) {
    const s = m.index
    const e = s + m[0].length
    if ((pos >= s && pos < e) || pos === s) return m[0]
  }
  return ''
}

function walkSourceFiles(root: string, maxFiles = 4000): string[] {
  const out: string[] = []
  const stack: string[] = [root]
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop()!
    let ents: any[] = []
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      if (out.length >= maxFiles) break
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (!REF_SKIP.has(e.name)) stack.push(full)
      } else if (e.isFile() && REF_EXTS.has(extname(e.name).toLowerCase())) {
        out.push(full)
      }
    }
  }
  return out
}

/** 无 LSP 时的引用兜底：按标识符边界做文本检索，返回 1-based 行列和行预览 */
export function findTextReferences(root: string, symbol: string, limit = 200): { path: string; line: number; character: number; preview: string }[] {
  const sym = String(symbol || '').trim()
  if (!/^[A-Za-z_$一-龥][\w$一-龥]*$/.test(sym)) return []
  const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![A-Za-z0-9_$一-龥])${esc}(?![A-Za-z0-9_$一-龥])`, 'g')
  const out: { path: string; line: number; character: number; preview: string }[] = []
  const max = Math.max(1, Math.min(500, limit))
  for (const f of walkSourceFiles(root)) {
    let st
    try { st = statSync(f) } catch { continue }
    if (st.size > 400_000) continue
    let txt = ''
    try { txt = readFileSync(f, 'utf-8') } catch { continue }
    const rel = relative(root, f).replace(/\\/g, '/')
    const lines = txt.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i]!.replace(/\r$/, '')
      re.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = re.exec(ln)) !== null) {
        out.push({ path: rel, line: i + 1, character: m.index + 1, preview: ln.trim().slice(0, 180) })
        if (out.length >= max) return out
      }
    }
  }
  return out
}

export function buildInlineEditPrompt(args: {
  rel: string
  startLine: number
  endLine: number
  targetText: string
  beforeText: string
  afterText: string
  instruction: string
  mode: 'edit' | 'explain'
}): { system: string; user: string } {
  const { rel, startLine, endLine, targetText, beforeText, afterText, instruction } = args
  if (args.mode === 'explain') {
    return {
      system: '你是代码讲解助手。用简洁中文解释用户选中代码的作用、关键逻辑、边界条件与潜在坑，必要时用少量要点或小段示意，不要改写文件。',
      user: `文件：${rel}（第 ${startLine}–${endLine} 行）\n用户要求：${instruction || '解释这段代码'}\n\n【选中代码】\n${targetText}\n\n【上文参考】\n${beforeText || '（无）'}\n\n【下文参考】\n${afterText || '（无）'}`,
    }
  }
  return {
    system: [
      '你是 IDE 内联代码编辑器（Cursor Inline Edit）。任务：只改写用户指定范围内的代码。',
      '硬性输出规则：',
      '1. 只输出「新代码原文」，用于逐行替换指定行范围；不要输出解释、不要使用 Markdown 代码围栏、不要包裹 <code> 标签。',
      '2. 保持原有缩进宽度与代码风格；不要擅自改动指定范围之外的代码（范围外代码仅供上下文参考）。',
      '3. 完整输出替换后的整个片段（不要只输出 diff 或省略号占位）。若用户要求无需改动，原样输出原片段。',
    ].join('\n'),
    user: [
      `文件：${rel}，待替换行范围：第 ${startLine} 行到第 ${endLine} 行（含两端，共 ${endLine - startLine + 1} 行）。`,
      `用户修改要求：${instruction}`,
      '',
      '【范围前上下文（只读参考，不要输出）】',
      beforeText || '（文件开头）',
      '',
      `【待替换片段：第 ${startLine}–${endLine} 行（开始）】`,
      targetText,
      `【待替换片段：结束】`,
      '',
      '【范围后上下文（只读参考，不要输出）】',
      afterText || '（文件结尾）',
    ].join('\n'),
  }
}

/** 去掉模型包裹的 Markdown 围栏/<code> 标签，返回纯代码文本（保留行内缩进） */
export function cleanInlineCodeOutput(raw: string): string {
  let s = String(raw || '').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '')
  s = s.replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '')
  const fence = /^```[a-zA-Z0-9+#._-]*\n([\s\S]*?)\n?```$/.exec(s)
  if (fence) s = fence[1]!
  else if (s.startsWith('<code>') && s.endsWith('</code>')) s = s.slice(6, -7)
  return s.replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '')
}

/** 按 1-based 闭区间行范围替换文本（行内无换行符模型输出按 \n 切分行），返回完整新文件内容 */
export function applyLineRangeReplacement(fileText: string, startLine: number, endLine: number, replacementText: string): { text: string; addedLines: number; removedLines: number } {
  const norm = String(fileText || '').replace(/\r\n/g, '\n')
  const lines = norm.split('\n')
  const s = clampInt(startLine, 1, 1, lines.length)
  const e = clampInt(endLine, s, s, lines.length)
  const clean = String(replacementText || '').replace(/\r\n/g, '\n').replace(/\n$/, '')
  const replLines = clean ? clean.split('\n') : []
  lines.splice(s - 1, e - s + 1, ...replLines)
  return { text: lines.join('\n'), addedLines: replLines.length, removedLines: e - s + 1 }
}

export function buildInlineDiffParts(oldText: string, newText: string): { kind: 'same' | 'add' | 'del'; lines: string[] }[] {
  const changes = diffLines(String(oldText || ''), String(newText || ''))
  const out: { kind: 'same' | 'add' | 'del'; lines: string[] }[] = []
  for (const c of changes) {
    const raw = String(c.value || '').replace(/\n$/, '')
    if (!raw) continue
    out.push({ kind: c.added ? 'add' : c.removed ? 'del' : 'same', lines: raw.split('\n') })
  }
  return out
}
