export function parseWatchPathsText(text: string): string[] {
  const out: string[] = []
  for (const part of String(text || '').split(/[,\n;，；]+/)) {
    const p = part.trim()
    if (p && !out.includes(p)) out.push(p)
  }
  return out.slice(0, 20)
}

export function formatWatchPaths(paths?: string[]): string {
  return Array.isArray(paths) ? paths.filter(Boolean).join(', ') : ''
}

export function hookEventShortLabel(event: string): string {
  if (event === 'pre_tool') return '调用前'
  if (event === 'post_tool') return '调用后'
  if (event === 'file_changed') return '文件变更'
  return event || '钩子'
}
