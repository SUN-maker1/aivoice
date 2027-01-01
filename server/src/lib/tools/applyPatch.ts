// OpenAI Codex 式 apply_patch 补丁协议（纯逻辑模块，零项目内依赖，便于离线测试与复用）。
// 对齐 codex-rs apply-patch 的核心设计：
//  1. 裸文本补丁而非 JSON 内嵌代码字符串：避免大段代码双引号/反斜杠/换行转义出错；
//  2. 三种文件操作：Add File / Delete File / Update File（支持 Move to 重命名、多个 @@ hunk）；
//  3. 多级递减容错匹配：精确相等 → 忽略行尾空白 → 忽略首尾空白，配上下文锚点与单调游标防改错同名块；
//  4. 内存原子预演：调用方先把所有文件变更在内存算完再统一落盘，绝不留「改了前几个文件、第 N 个失败」的半改状态；
//  5. 失败回报附「最接近的真实代码片段」，模型下一轮可直接修正，省去再 read 一次的往返。
// 说明：Responses custom tool 的 Lark 文法在接入 wire_api='responses' 时按官方原文下发（本模块只负责解析与执行）。

export type PatchLine = { tag: ' ' | '-' | '+'; text: string }
export type PatchChunk = { anchor?: string; lines: PatchLine[] }
export type PatchOp =
  | { kind: 'add'; path: string; lines: string[]; lineNo: number }
  | { kind: 'delete'; path: string; lineNo: number }
  | { kind: 'update'; path: string; moveTo?: string; chunks: PatchChunk[]; lineNo: number }

export type ParsePatchResult = { ok: true; ops: PatchOp[] } | { ok: false; error: string; line?: number }

export const PATCH_FORMAT_GUIDE =
  '格式示例：\n*** Begin Patch\n*** Update File: src/a.ts\n@@\n const keep = 1\n-old line\n+new line\n*** Add File: src/b.ts\n+console.log(1)\n*** Delete File: src/old.ts\n*** End Patch\n' +
  '规则：上下文行行首是一个空格，删除行是 -，新增行是 +；多个修改块用 @@（或 @@ 后接定位函数名）分隔；一次补丁可包含多个文件操作。'

/** 规范化补丁里的相对路径：统一正斜杠、去首尾引号与 ./ 前缀；越界与 realpath 校验交由调用方 wsResolve 把关 */
export function normalizePatchPath(raw: string): string {
  let p = String(raw || '').trim()
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) p = p.slice(1, -1).trim()
  p = p.replace(/\\/g, '/').replace(/^\.\/+/, '').trim()
  return p
}

function pathKey(p: string): string {
  return normalizePatchPath(p).toLowerCase()
}

/**
 * 提取补丁声明的所有目标路径（含 Move to 重命名目标）。
 * 供办公协作 write_scopes 等「执行前写范围校验」使用：即使补丁整体语法有小错，也用正则兜底把所有声明的路径找出来，
 * 绝不允许因解析失败返回空数组而绕过写范围拦截。
 */
export function patchTargetPaths(input: string): string[] {
  const out = new Set<string>()
  const add = (p: string) => { const n = normalizePatchPath(p); if (n) out.add(n) }
  const parsed = parsePatch(input)
  if (parsed.ok) {
    for (const op of parsed.ops) {
      add(op.path)
      if (op.kind === 'update' && op.moveTo) add(op.moveTo)
    }
    return [...out]
  }
  const text = String(input || '')
  const re = /^\*\*\*\s*(?:Add File|Update File|Delete File|Move to)\s*:\s*(.+?)\s*$/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) add(m[1]!)
  return [...out]
}

export function parsePatch(input: string): ParsePatchResult {
  if (typeof input !== 'string' || !input.trim()) {
    return { ok: false, error: 'apply_patch 需要非空补丁文本（以 *** Begin Patch 开头、*** End Patch 结尾）。' }
  }
  const rawLines = String(input).replace(/\r\n?/g, '\n').split('\n')

  // 定位 Begin Patch（容忍模型在补丁前输出一两句说明或 ```diff 代码围栏）
  let beginIdx = -1
  for (let i = 0; i < rawLines.length; i++) {
    if (rawLines[i]!.trim() === '*** Begin Patch') { beginIdx = i; break }
  }
  if (beginIdx < 0) {
    return { ok: false, error: `补丁缺少 "*** Begin Patch" 起始标记。${PATCH_FORMAT_GUIDE}` }
  }

  const ops: PatchOp[] = []
  let i = beginIdx + 1

  const readHeaderPath = (line: string, prefixRe: RegExp): string => line.replace(prefixRe, '').trim()

  while (i < rawLines.length) {
    const line = rawLines[i]!
    const trimmed = line.trim()
    const lineNo = i + 1
    if (!trimmed) { i++; continue }
    if (trimmed === '*** End Patch') { i++; break }

    if (trimmed.startsWith('*** Add File:')) {
      const path = normalizePatchPath(readHeaderPath(line, /^\s*\*\*\* Add File:\s*/))
      if (!path) return { ok: false, error: `第 ${lineNo} 行：Add File 缺少文件路径。`, line: lineNo }
      i++
      const added: string[] = []
      while (i < rawLines.length) {
        const l = rawLines[i]!
        if (l.trim().startsWith('***')) break
        if (!l) {
          // 纯空行仅在后面仍有 + 行时视为空内容行；紧跟段落末尾的纯空行视为分隔符忽略
          let nextNonEmpty = ''
          for (let j = i + 1; j < rawLines.length; j++) { const rj = rawLines[j]!; if (rj.trim()) { nextNonEmpty = rj; break } }
          if (nextNonEmpty.startsWith('+')) added.push('')
          i++
          continue
        }
        if (l.startsWith('+')) { added.push(l.slice(1)); i++; continue }
        if (l.trim().startsWith('```')) { i++; continue }
        return { ok: false, error: `第 ${i + 1} 行（Add File ${path}）：新增行必须以 "+" 开头，当前为「${l.slice(0, 60)}」。`, line: i + 1 }
      }
      ops.push({ kind: 'add', path, lines: added, lineNo })
      continue
    }

    if (trimmed.startsWith('*** Delete File:')) {
      const path = normalizePatchPath(readHeaderPath(line, /^\s*\*\*\* Delete File:\s*/))
      if (!path) return { ok: false, error: `第 ${lineNo} 行：Delete File 缺少文件路径。`, line: lineNo }
      i++
      while (i < rawLines.length && !rawLines[i]!.trim()) i++
      if (i < rawLines.length && rawLines[i]!.trim() !== '*** End Patch' && !rawLines[i]!.trim().startsWith('*** ') && !rawLines[i]!.trim().startsWith('```')) {
        return { ok: false, error: `第 ${i + 1} 行：Delete File ${path} 段内不应包含内容行（删除整个文件只需一行 *** Delete File: 路径）。`, line: i + 1 }
      }
      ops.push({ kind: 'delete', path, lineNo })
      continue
    }

    if (trimmed.startsWith('*** Update File:')) {
      const path = normalizePatchPath(readHeaderPath(line, /^\s*\*\*\* Update File:\s*/))
      if (!path) return { ok: false, error: `第 ${lineNo} 行：Update File 缺少文件路径。`, line: lineNo }
      i++
      let moveTo: string | undefined
      while (i < rawLines.length && !rawLines[i]!.trim()) i++
      if (i < rawLines.length && rawLines[i]!.trim().startsWith('*** Move to:')) {
        moveTo = normalizePatchPath(rawLines[i]!.replace(/^\s*\*\*\* Move to:\s*/, '').trim())
        if (!moveTo) return { ok: false, error: `第 ${i + 1} 行：Move to 缺少目标路径。`, line: i + 1 }
        i++
      }

      type WorkLine = PatchLine & { fromBlank?: boolean }
      const chunks: PatchChunk[] = []
      let cur: { anchor?: string; lines: WorkLine[] } | null = null
      const flushChunk = () => {
        if (!cur) return
        // 去掉 chunk 末尾由纯空行（无空格）带来的尾部空上下文，保留中间真实空行上下文
        const arr = cur.lines.slice()
        while (arr.length) {
          const last = arr[arr.length - 1]!
          if (!(last.tag === ' ' && last.text === '' && last.fromBlank)) break
          arr.pop()
        }
        const cleanLines: PatchLine[] = arr.map((l) => ({ tag: l.tag, text: l.text }))
        if (cleanLines.some((l) => l.tag !== ' ')) chunks.push({ anchor: cur.anchor, lines: cleanLines })
        cur = null
      }

      while (i < rawLines.length) {
        const l = rawLines[i]!
        const t = l.trim()
        if (t === '*** End Patch' || t.startsWith('*** Add File:') || t.startsWith('*** Update File:') || t.startsWith('*** Delete File:') || t.startsWith('*** Move to:')) break
        if (t.startsWith('*** End of File')) { i++; continue }
        if (t.startsWith('@@')) {
          flushChunk()
          cur = { anchor: t.slice(2).trim() || undefined, lines: [] }
          i++
          continue
        }
        if (!cur) cur = { lines: [] }
        if (l.startsWith(' ')) cur.lines.push({ tag: ' ', text: l.slice(1), fromBlank: false })
        else if (l.startsWith('-')) cur.lines.push({ tag: '-', text: l.slice(1), fromBlank: false })
        else if (l.startsWith('+')) cur.lines.push({ tag: '+', text: l.slice(1), fromBlank: false })
        else if (l === '') cur.lines.push({ tag: ' ', text: '', fromBlank: true })
        else if (t.startsWith('```')) { /* 忽略误包裹的代码围栏行 */ }
        else {
          return {
            ok: false,
            error: `第 ${i + 1} 行（Update File ${path}）：补丁行必须以「空格(上下文)/-(删除)/+(新增)」开头，或以 @@ / *** 分段；当前行是「${l.slice(0, 80)}」。`,
            line: i + 1,
          }
        }
        i++
      }
      flushChunk()
      if (!chunks.length) {
        return { ok: false, error: `Update File ${path}（第 ${lineNo} 行起）没有任何 -/+ 修改行。只改一部分文件时请确保包含删除与新增行。` }
      }
      ops.push({ kind: 'update', path, moveTo, chunks, lineNo })
      continue
    }

    if (trimmed.startsWith('```') || trimmed.startsWith('*** ')) {
      if (trimmed.startsWith('*** ')) {
        return { ok: false, error: `第 ${lineNo} 行：无法识别的补丁指令「${trimmed.slice(0, 60)}」。支持的指令：*** Add File / *** Delete File / *** Update File / *** Move to。`, line: lineNo }
      }
      i++
      continue
    }
    // 补丁结束后模型顺手写的解释性尾注：遇到 End Patch 已退出，这里只可能是 Begin 后段间杂音
    i++
  }

  // 与 Codex 宽松解析一致：结构已完整但漏写 End Patch 时允许收尾（上游 Lark 约束下不会触发）
  if (!ops.length) return { ok: false, error: '补丁里没有任何文件操作（Add File / Update File / Delete File）。' }

  // 合并同一文件的多个 Update 段（保持出现顺序），并拦截互斥操作与重命名冲突
  const merged: PatchOp[] = []
  const byKey = new Map<string, PatchOp>()
  for (const op of ops) {
    const k = pathKey(op.path)
    if (!k || k === '.' || k.startsWith('/') || /^[a-zA-Z]:\//.test(k)) {
      return { ok: false, error: `无效的工作区相对路径「${op.path}」：请传相对工作区根目录的路径（如 src/main.ts）。` }
    }
    const prev = byKey.get(k)
    if (!prev) { byKey.set(k, op); merged.push(op); continue }
    if (prev.kind === 'update' && op.kind === 'update') {
      if ((prev.moveTo || '') !== (op.moveTo || '')) {
        return { ok: false, error: `文件 ${op.path} 在同一补丁里被指定了不同的 Move to 目标，冲突未执行。` }
      }
      prev.chunks.push(...op.chunks)
      continue
    }
    return {
      ok: false,
      error: `文件 ${op.path} 在同一补丁里出现了冲突操作（第 ${prev.lineNo} 行与第 ${op.lineNo} 行）。同一文件请合并进一个 Update File 段；Add 要求目标尚不存在，Delete 后不要紧接着改它。`,
    }
  }

  const reserved = new Set<string>()
  for (const op of merged) {
    const k = pathKey(op.path)
    if (op.kind === 'add') {
      if (reserved.has(k)) return { ok: false, error: `新建目标路径 ${op.path} 与补丁内其它改动冲突。` }
      reserved.add(k)
    } else if (op.kind === 'update' && op.moveTo) {
      const mk = pathKey(op.moveTo)
      if (mk === k) delete op.moveTo
      else {
        const existing = byKey.get(mk)
        if (existing && existing !== op && existing.kind !== 'delete') {
          return { ok: false, error: `Move to 目标 ${op.moveTo} 与补丁内其它文件操作冲突。` }
        }
        if (reserved.has(mk)) return { ok: false, error: `多个操作试图写入同一个重命名目标 ${op.moveTo}。` }
        reserved.add(mk)
      }
    }
  }

  return { ok: true, ops: merged }
}

function linesOf(text: string): { arr: string[]; trailingNewline: boolean } {
  if (!text) return { arr: [], trailingNewline: false }
  const norm = text.replace(/\r\n?/g, '\n')
  const trailingNewline = norm.endsWith('\n')
  const arr = norm.split('\n')
  if (trailingNewline) arr.pop()
  return { arr, trailingNewline }
}

function joinLines(arr: string[], trailingNewline: boolean): string {
  if (!arr.length) return ''
  return arr.join('\n') + (trailingNewline ? '\n' : '')
}

function matchWindow(lines: string[], start: number, pattern: string[], mode: 1 | 2 | 3): boolean {
  for (let j = 0; j < pattern.length; j++) {
    const a = lines[start + j]!
    const b = pattern[j]!
    if (mode === 1) { if (a !== b) return false }
    else if (mode === 2) { if (a.trimEnd() !== b.trimEnd()) return false }
    else { if (a.trim() !== b.trim()) return false }
  }
  return true
}

function seekDetailed(lines: string[], pattern: string[], fromIdx: number): { idx: number; mode: 1 | 2 | 3 } {
  if (!pattern.length) return { idx: Math.min(fromIdx, lines.length), mode: 1 }
  const maxStart = lines.length - pattern.length
  if (maxStart < 0) return { idx: -1, mode: 1 }
  const start = Math.max(0, Math.min(fromIdx, maxStart))
  for (const mode of [1, 2, 3] as const) {
    for (let i = start; i <= maxStart; i++) if (matchWindow(lines, i, pattern, mode)) return { idx: i, mode }
    for (let i = 0; i < start; i++) if (matchWindow(lines, i, pattern, mode)) return { idx: i, mode }
  }
  return { idx: -1, mode: 1 }
}

/** 三级递减匹配定位（返回起始行下标，未找到返回 -1）；优先从 fromIdx 向后找，再回头扫前半段，避免后一个 hunk 匹配到前面同名行。 */
export function seekSequence(lines: string[], pattern: string[], fromIdx: number): number {
  return seekDetailed(lines, pattern, fromIdx).idx
}

function leadSpaces(s: string): number {
  const m = /^ */.exec(s)
  return m ? m[0].length : 0
}

function applyIndentDelta(text: string, delta: number): string {
  if (delta === 0 || !text.trim() || Math.abs(delta) > 24) return text
  if (delta > 0) return ' '.repeat(delta) + text
  return text.slice(Math.min(-delta, leadSpaces(text)))
}

/**
 * 逐行缩进对齐：每个 '+' 新增行对照它紧邻的前一个 '-'/' ' 锚点行在原文件中的真实缩进做补偿。
 * 精确匹配时锚点行缩进与文件一致（delta=0）无副作用；模型把局部缩进写歪时也能按所在块的真实层级自动修正。
 */
function rebuildWithIndent(chunkLines: PatchLine[], work: string[], startIdx: number): string[] {
  const out: string[] = []
  let origPos = 0
  let lastOrigIndent: number | undefined
  let lastPatIndent = 0
  for (const l of chunkLines) {
    if (l.tag === ' ') {
      const origLine = work[startIdx + origPos]
      lastOrigIndent = origLine !== undefined ? leadSpaces(origLine) : leadSpaces(l.text)
      lastPatIndent = leadSpaces(l.text)
      out.push(origLine !== undefined && origLine.trimEnd() === l.text.trimEnd() ? origLine : l.text)
      origPos++
    } else if (l.tag === '-') {
      const origLine = work[startIdx + origPos]
      lastOrigIndent = origLine !== undefined ? leadSpaces(origLine) : leadSpaces(l.text)
      lastPatIndent = leadSpaces(l.text)
      origPos++
    } else {
      const delta = lastOrigIndent !== undefined ? lastOrigIndent - lastPatIndent : 0
      out.push(applyIndentDelta(l.text, delta))
    }
  }
  return out
}

function tokensOf(line: string): Set<string> {
  return new Set(line.trim().toLowerCase().split(/[^a-z0-9_一-龥]+/).filter(Boolean))
}

/** 编辑未命中时找文件里最接近的真实代码窗口（词元 Jaccard 相似度，差几个变量名/数字也能命中；附行号回喂模型）。 */
export function nearestSnippet(lines: string[], pattern: string[], maxLines = 16): { line: number; score: number; text: string } | null {
  if (!lines.length || !pattern.length) return null
  const targetLines = pattern.map((l) => l.trim()).filter(Boolean).slice(0, 24)
  if (!targetLines.length) return null
  const tTokens = targetLines.map(tokensOf)
  const winSize = Math.min(lines.length, Math.max(targetLines.length + 3, Math.min(maxLines, 24)))
  let bestScore = 0
  let bestIdx = -1
  const maxStart = Math.min(lines.length - 1, 50_000)
  for (let i = 0; i <= maxStart; i++) {
    if (!lines[i]!.trim() && i > 0) continue
    const wTokens: Set<string>[] = []
    const end = Math.min(lines.length, i + winSize)
    for (let j = i; j < end; j++) wTokens.push(tokensOf(lines[j]!))
    let sum = 0
    for (let t = 0; t < targetLines.length; t++) {
      const tt = tTokens[t]!
      let best = 0
      for (const wt of wTokens) {
        if (!wt.size) continue
        let inter = 0
        for (const tok of tt) if (wt.has(tok)) inter++
        const sim = inter / (tt.size + wt.size - inter)
        if (sim > best) best = sim
        if (best === 1) break
      }
      sum += best
    }
    const score = sum / targetLines.length
    if (score > bestScore) { bestScore = score; bestIdx = i }
  }
  if (bestIdx < 0 || bestScore < 0.15) return null
  const count = Math.min(lines.length - bestIdx, Math.max(8, Math.min(maxLines, pattern.length + 4)))
  const text = lines.slice(bestIdx, bestIdx + count).map((ln, k) => `${bestIdx + k + 1}\t${ln}`).join('\n')
  return { line: bestIdx + 1, score: bestScore, text }
}

export type ApplyTextResult =
  | { ok: true; content: string; added: number; removed: number }
  | { ok: false; error: string; chunkIndex: number }

/** 把单个文件的 chunks 按顺序应用到原文（纯内存，不写盘）；任一 hunk 失败则整文件返回失败。 */
export function applyChunksToText(baseText: string, chunks: PatchChunk[], fileLabel: string): ApplyTextResult {
  const { arr, trailingNewline } = linesOf(baseText)
  const work = arr.slice()
  let cursor = 0
  let added = 0
  let removed = 0

  for (let c = 0; c < chunks.length; c++) {
    const ch = chunks[c]!
    const pattern = ch.lines.filter((l) => l.tag !== '+').map((l) => l.text)
    const replacement = ch.lines.filter((l) => l.tag !== '-').map((l) => l.text)
    added += ch.lines.filter((l) => l.tag === '+').length
    removed += ch.lines.filter((l) => l.tag === '-').length

    let searchFrom = cursor
    if (ch.anchor) {
      const anchorText = ch.anchor.trim()
    for (let k = Math.min(cursor, work.length - 1); k >= 0 && k < work.length; k++) {
      const wk = work[k]!
      if (wk.trim() === anchorText || wk.includes(anchorText)) { searchFrom = k + 1; break }
    }
      if (searchFrom === cursor) {
        // 锚点在 cursor 之前（模型把前面的小段放在后面写）也允许按锚点定位一次
        const ai = work.findIndex((ln) => ln.trim() === anchorText || ln.includes(anchorText))
        if (ai >= 0) searchFrom = ai + 1
      }
    }

    // 空 pattern（纯新增块）：插入在 searchFrom 处
    const hit = pattern.length ? seekDetailed(work, pattern, searchFrom) : { idx: Math.max(0, Math.min(searchFrom, work.length)), mode: 1 as const }
    const idx = hit.idx
    if (idx < 0) {
      const near = nearestSnippet(work, pattern.length ? pattern : replacement)
      const hint = ch.anchor ? `（定位提示 @@ ${ch.anchor}）` : ''
      const nearText = near
        ? `\n当前文件第 ${near.line} 行附近最像的原文是（行号\t内容）：\n${near.text}\n请对照上面的真实原文修正 old 上下文行后重发整个补丁（失败未写入任何文件）。`
        : '\n未能在文件中找到相近片段，请先用 ws_read_file 读取该文件最新内容后再重新生成补丁。'
      return {
        ok: false,
        chunkIndex: c,
        error: `${fileLabel} 的第 ${c + 1}/${chunks.length} 个修改块${hint}未匹配到上下文（原补丁第 ${pattern.length} 行上下文/删除内容在文件中不存在或已漂移）。${nearText}`,
      }
    }
    const finalRepl = rebuildWithIndent(ch.lines, work, idx)
    work.splice(idx, pattern.length, ...finalRepl)
    cursor = idx + finalRepl.length
  }

  return { ok: true, content: joinLines(work, trailingNewline), added, removed }
}
