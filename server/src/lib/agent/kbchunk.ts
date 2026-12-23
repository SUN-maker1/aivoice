// 知识库文本切块：按段落/句子边界切，带重叠，供检索用。
// 纯函数、零依赖；只在 store 入库与检索重建索引时调用。
export interface TextChunk {
  ord: number
  text: string
  chars: number
}

const SEPARATORS = ['\n\n', '\n', '。', '！', '？', '；', '. ', '! ', '? ', '; ']

/**
 * 把长文本切成适合检索的块。
 * - maxChars：单块目标上限（字符数）
 * - overlap：相邻块重叠的字符数，避免句子被切断后两半都搜不到
 * 优先在窗口后 35% 的段落/句子边界下刀，切不出就硬切，保证 pos 严格递增。
 */
export function chunkText(text: string, maxChars = 1200, overlap = 150): TextChunk[] {
  const src = String(text || '').replace(/\r\n/g, '\n')
  if (!src.trim()) return []
  const out: TextChunk[] = []
  const n = src.length
  let pos = 0
  let ord = 0
  while (pos < n) {
    let end = Math.min(pos + maxChars, n)
    if (end < n) {
      const win = src.slice(pos, end)
      const floor = Math.floor(win.length * 0.65)
      let cut = -1
      for (const sep of SEPARATORS) {
        const i = win.lastIndexOf(sep)
        if (i >= floor) { cut = i + sep.length; break }
      }
      if (cut > 0) end = pos + cut
    }
    const piece = src.slice(pos, end).trim()
    if (piece) out.push({ ord: ord++, text: piece, chars: piece.length })
    if (end >= n) break
    pos = Math.max(end - overlap, pos + 1)
  }
  return out
}
