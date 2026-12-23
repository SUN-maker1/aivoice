/**
 * 文件附件：选择 / 拖拽 / 粘贴 pdf/docx/xlsx/文本类 → /api/files 解析 → 作为消息附件进入上下文。
 * 解析由服务端完成，前端只负责选择、上传与展示。
 */
import { state, toast } from './state'
import { apiHeaders, withToken } from './api'

export interface PendingFile {
  name: string
  chars: number
  truncated?: boolean
  text: string
  file_id?: string
  kb_id?: number
}

const MAX_FILES = 3
const MAX_SIZE = 25 * 1024 * 1024
const EXTS = new Set([
  'pdf', 'doc', 'docx', 'xlsx', 'xls', 'csv', 'txt', 'md', 'json', 'log',
  'py', 'js', 'ts', 'html', 'css', 'xml',
])

/** 是否是可作为附件上传的文档（按扩展名，不依赖 MIME——拖拽/粘贴时 MIME 常为空） */
export function isDocFile(f: File): boolean {
  const name = String(f?.name || '')
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  return EXTS.has(ext)
}

/** 上传一批文档附件：同步占位 + 并行上传，选择/拖拽/Ctrl+V 共用 */
let reserved = 0
export async function addFiles(files: File[]): Promise<number> {
  if (!files.length) return 0
  const candidates: File[] = []
  for (const f of files) {
    if (state.pendingFiles.length + reserved + candidates.length >= MAX_FILES) {
      toast('最多 3 个文件')
      break
    }
    if (f.size > MAX_SIZE) { toast(f.name + ' 超过 25MB'); continue }
    if (!isDocFile(f)) { toast(f.name + ' 不是支持的文档格式'); continue }
    candidates.push(f)
  }
  if (!candidates.length) return 0
  reserved += candidates.length

  const results = await Promise.all(candidates.map(async (f) => {
    try {
      const fd = new FormData()
      fd.append('file', f)
      const res = await fetch(withToken('/api/files'), { method: 'POST', headers: apiHeaders(), body: fd })
      const j = await res.json()
      if (!j?.ok) { toast(j?.error || f.name + ' 解析失败'); return false }
      if (j.scanned && j.image) {
        const room = 4 - state.pendingImages.length
        if (room > 0) state.pendingImages.push(j.image)
      }
      state.pendingFiles.push({
        name: j.name || f.name, chars: j.chars, truncated: !!j.truncated,
        text: j.text, file_id: j.file_id || undefined, kb_id: j.kb_id || undefined,
      })
      if (j.scanned) toast((j.name || f.name) + ' 是扫描件（' + (j.page_count || 0) + ' 页），模型将按需取页识别')
      else toast('已解析：' + (j.name || f.name) + '（' + j.chars + ' 字）')
      return true
    } catch (e: any) {
      toast(f.name + ' 上传失败：' + (e.message || ''))
      return false
    } finally {
      reserved = Math.max(0, reserved - 1)
    }
  }))
  return results.filter(Boolean).length
}

export function pickFiles() {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept =
    '.pdf,.doc,.docx,.xlsx,.xls,.csv,.txt,.md,.json,.log,.py,.js,.ts,.html,.css,.xml,text/*,application/pdf'
  input.multiple = true
  input.style.display = 'none'
  document.body.appendChild(input)
  input.onchange = () => {
    const list = [...(input.files || [])]
    input.value = ''
    document.body.removeChild(input)
    void addFiles(list)
  }
  input.click()
}

/** 文件类型 → 彩色小徽标 */
const FILE_BADGE: Record<string, { t: string; c: string }> = {
  xlsx: { t: 'X', c: '#21a366' }, xls: { t: 'X', c: '#21a366' }, csv: { t: 'X', c: '#21a366' },
  docx: { t: 'W', c: '#2b579a' }, doc: { t: 'W', c: '#2b579a' },
  pdf: { t: 'PDF', c: '#d13333' },
  txt: { t: 'T', c: '#6e7681' }, md: { t: 'M', c: '#6e7681' },
  json: { t: '{}', c: '#8c8c8c' }, log: { t: 'L', c: '#6e7681' },
  py: { t: 'PY', c: '#3572a5' }, js: { t: 'JS', c: '#c9a227' }, ts: { t: 'TS', c: '#3178c6' },
  html: { t: '<>', c: '#e37933' }, css: { t: '#', c: '#663399' }, xml: { t: '<>', c: '#e37933' },
}
export function fileBadge(name: string): { t: string; c: string } {
  const lower = String(name || '').toLowerCase()
  const ext = lower.includes('.') ? lower.split('.').pop()! : ''
  return FILE_BADGE[ext] || { t: (lower[0] || '·').toUpperCase(), c: '#8b949e' }
}
