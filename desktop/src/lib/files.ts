/**
 * 文件附件：选择 / 拖拽 / 粘贴 pdf/docx/xlsx/文本类 → /api/files 解析 → 作为消息附件进入上下文。
 * 解析由服务端完成，前端只负责选择、上传与展示。
 */
import { state, toast } from './state'
import { t } from './i18n'
import { apiHeaders, withToken } from './api'

export interface PendingFile {
  name: string
  chars: number
  truncated?: boolean
  text: string
  /** 原始文件在服务端 id（表格查询/刷新后精查用） */
  file_id?: string
  /** 大文件入库后的资料库 id */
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

/** 上传一批文档附件：同步占位（并发批次不抢同一名额）+ 并行上传。
 *  选择文件 / 拖拽 / Ctrl+V 都走这里，保证限额/校验/提示一致。 */
let reserved = 0
export async function addFiles(files: File[]): Promise<number> {
  if (!files.length) return 0
  const candidates: File[] = []
  for (const f of files) {
    if (state.pendingFiles.length + reserved + candidates.length >= MAX_FILES) {
      toast(t('最多 3 个文件'))
      break
    }
    if (f.size > MAX_SIZE) { toast(t('{name} 超过 25MB', { name: f.name })); continue }
    if (!isDocFile(f)) { toast(t('{name} 不是支持的文档格式', { name: f.name })); continue }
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
      if (!j?.ok) { toast(j?.error || t('{name} 解析失败', { name: f.name })); return false }
      // 扫描版 PDF：只附第 1 页缩略图预览；完整内容由模型按需用 ws_pdf_page 取页
      if (j.scanned && j.image) {
        const room = 4 - state.pendingImages.length
        if (room > 0) state.pendingImages.push(j.image)
      }
      state.pendingFiles.push({
        name: j.name || f.name,
        chars: j.chars,
        truncated: !!j.truncated,
        text: j.text,
        file_id: j.file_id || undefined,
        kb_id: j.kb_id || undefined,
      })
      if (j.scanned) toast(t('{name} 是扫描件（{n} 页），模型将按需取页识别', { name: j.name || f.name, n: String(j.page_count || 0) }))
      else toast(t('已解析：{name}（{n} 字）', { name: j.name || f.name, n: String(j.chars) }))
      return true
    } catch (e: any) {
      toast(t('{name} 上传失败：{err}', { name: f.name, err: e.message || '' }))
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

/** 文件类型 → 彩色小徽标（截图里 Excel 那种绿底 X 图标）。与 PanelFiles 配色一致。 */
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
