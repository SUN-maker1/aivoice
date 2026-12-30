export interface ResultItemLike {
  key: string
  name: string
  kind: string
  index?: number
}

/** 解析 CSV/TSV（支持双引号包裹、转义双引号、引号内逗号与换行、BOM 与 CRLF）。 */
export function parseCsvRows(text: string, maxRows = 400, delimiter?: string): string[][] {
  const s = String(text || '').replace(/^\uFEFF/, '')
  const sep = delimiter || (s.includes('\t') && !s.includes(',') ? '\t' : ',')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++ } else inQuotes = false
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') { inQuotes = true; continue }
    if (ch === sep) { row.push(cell); cell = ''; continue }
    if (ch === '\r') continue
    if (ch === '\n') {
      row.push(cell)
      if (row.some((c) => c.trim() !== '')) rows.push(row)
      row = []
      cell = ''
      if (rows.length >= maxRows) break
      continue
    }
    cell += ch
  }
  if (cell !== '' || row.length) {
    row.push(cell)
    if (row.some((c) => c.trim() !== '')) rows.push(row)
  }
  return rows.slice(0, maxRows)
}

/** 把汇报 Markdown 清洗成一行干净纯文本（去掉 ##、**、`、表格竖线与代码块），用于列表摘要展示。 */
export function plainSummaryLine(text: string, max = 72): string {
  const s = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/[*_]{1,2}/g, '')
    .replace(/^\s*[-—>*]+\s*/gm, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s
}

/** 工作区 HTML 相对路径 -> 服务端静态预览路径（带相对 js/css 的页面必须走 URL 而非 srcdoc）。 */
export function buildWorkspacePreviewPath(wsId: string, relPath: string): string {
  const ws = String(wsId || '').trim()
  const enc = String(relPath || '').replace(/\\/g, '/').split('/').filter(Boolean).map((s) => encodeURIComponent(s)).join('/')
  return ws && enc ? `/api/preview/${encodeURIComponent(ws)}/${enc}` : ''
}

/** 自动弹出成果窗时默认展示最能体现「效果」的文件：网页 > 结果报告 md > CSV > 代码 > 汇报文档。 */
export function pickBestResultItem<T extends ResultItemLike>(items: T[]): T | null {
  if (!items.length) return null
  for (const kind of ['html', 'md', 'csv', 'code', 'report']) {
    const hit = items.find((it) => it.kind === kind && !(kind === 'md' && /任务汇报/.test(it.name)))
    if (hit) return hit
  }
  return items[0] || null
}

export function prettyCodeText(content: string, name: string): string {
  const isJson = /\.json$/i.test(name) || /^[\s]*[\[{]/.test(content)
  if (!isJson) return content
  try { return JSON.stringify(JSON.parse(content), null, 2) } catch { return content }
}
