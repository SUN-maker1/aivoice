// 工具参数流（tool_prep）本地逐字揭示纯函数：
// 网络/SSE 参数按成簇 chunk 到达，服务端又按固定间隔节流，直接整段替换会「一顿一顿」跳。
// 这里只记录已揭示到第几个字符（单调游标 shownChars），配合滑动尾窗按字符余量切片，既支持窗口滑动又平滑摊匀突发。

export function prepRevealStep(backlog: number, dtMs = 16.7): number {
  if (backlog <= 0) return 0
  const eased = Math.max(2, Math.ceil(backlog * 0.24))
  const perFrame = Math.min(64, backlog, eased)
  const dt = Math.max(4, Math.min(64, Number(dtMs) || 16.7))
  return Math.min(backlog, Math.max(1, Math.round(perFrame * (dt / 16.7))))
}

/** tail 是全长 chars 内容的最后一段（滑动窗口）：未揭示的 chars-shownChars 个尾字符暂不显示。 */
export function revealTailWindow(tail: string, chars: number, shownChars: number, maxLines = 80): string {
  const raw = String(tail || '')
  const c = Math.max(0, Math.floor(Number(chars) || 0))
  const s = Math.max(0, Math.min(c, Math.floor(Number(shownChars) || 0)))
  const hidden = c - s
  const cut = hidden >= raw.length ? '' : raw.slice(0, raw.length - hidden)
  const norm = cut.replace(/\r\n/g, '\n').slice(-8_000)
  if (!norm) return ''
  const lines = norm.split('\n')
  return lines.slice(-Math.max(1, Math.floor(maxLines))).join('\n')
}
