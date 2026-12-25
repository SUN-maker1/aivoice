// 办公室指挥台的选人与 @点名纯逻辑（便于单测）。

export function toggleTarget(current: string[], id: string, additive: boolean): string[] {
  if (!additive) return current.length === 1 && current[0] === id ? [id] : [id]
  const set = new Set(current)
  if (set.has(id)) set.delete(id)
  else set.add(id)
  return [...set]
}

export function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const before = String(text || '').slice(0, caret)
  const m = /(?:^|\s)@([^\s@，。,!?！？:：;；]{0,16})$/.exec(before)
  if (!m) return null
  const full = m[0]!
  const atIdx = full.lastIndexOf('@')
  return { start: caret - (full.length - atIdx), query: m[1] || '' }
}

export function applyMentionToPrompt(text: string, start: number, caret: number): string {
  const a = String(text || '').slice(0, start)
  const b = String(text || '').slice(caret)
  return (a + b).trim()
}
