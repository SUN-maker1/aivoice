import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync, promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { decodeDataUrl, sniffMime } from './vision_image.js'

export const TOOL_SHOT_DIR = 'tool_shots'
export const TOOL_SHOT_NAME_RE = /^[a-f0-9]{32}\.(png|jpg|jpeg|webp|gif)$/
const MAX_IMAGE_BYTES = 12 * 1024 * 1024
const GC_INTERVAL_MS = 60 * 60 * 1000

let lastGcAt = 0

export function imageMimeForExt(ext: string): string {
  switch (String(ext || '').toLowerCase().replace(/^\./, '')) {
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'gif': return 'image/gif'
    case 'webp': return 'image/webp'
    case 'bmp': return 'image/bmp'
    case 'ico': return 'image/x-icon'
    case 'avif': return 'image/avif'
    case 'svg': return 'image/svg+xml'
    default: return ''
  }
}

function extForMime(mime: string): string {
  if (mime === 'image/jpeg') return 'jpg'
  if (mime === 'image/webp') return 'webp'
  if (mime === 'image/gif') return 'gif'
  return 'png'
}

/** 工具产生的截图/读图 data URL 落盘为内容寻址缓存文件，返回短 URL，避免 base64 进 SSE/localStorage。 */
export function persistToolImagesForUi(
  dataDir: string,
  result: { model_images?: unknown; images?: unknown },
  maxCount = 4,
): string[] {
  const out: string[] = []
  const src = Array.isArray(result.images) && result.images.length
    ? result.images
    : Array.isArray(result.model_images)
      ? result.model_images.map((im: any) => (typeof im === 'string' ? im : im?.url))
      : []
  const seen = new Set<string>()
  const dir = dataDir ? join(dataDir, TOOL_SHOT_DIR) : ''
  for (const item of src) {
    if (out.length >= maxCount) break
    const url = String(item || '').trim()
    if (!url || seen.has(url)) continue
    seen.add(url)
    if (/^\/api\/tool-shots\/[a-f0-9]{32}\.(?:png|jpg|jpeg|webp|gif)$/.test(url)) {
      out.push(url)
      continue
    }
    if (/^https?:\/\//i.test(url) && url.length <= 1024) {
      out.push(url)
      continue
    }
    if (!dir || !url.startsWith('data:image/')) continue
    try {
      const dec = decodeDataUrl(url)
      if (!dec || !dec.raw.length || dec.raw.length > MAX_IMAGE_BYTES) continue
      const sniffed = sniffMime(dec.raw)
      const mime = sniffed || dec.mime
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) continue
      const name = `${createHash('sha256').update(dec.raw).digest('hex').slice(0, 32)}.${extForMime(mime)}`
      mkdirSync(dir, { recursive: true })
      const dest = join(dir, name)
      if (!existsSync(dest)) {
        const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`
        writeFileSync(tmp, dec.raw)
        try { renameSync(tmp, dest) } catch { try { unlinkSync(tmp) } catch { /* ignore */ } }
      }
      out.push(`/api/tool-shots/${name}`)
    } catch { /* 单张图片缓存失败不影响工具主流程 */ }
  }
  if (dir) {
    const now = Date.now()
    if (now - lastGcAt > GC_INTERVAL_MS) {
      lastGcAt = now
      void gcToolShots(dir).catch(() => {})
    }
  }
  return out
}

export async function gcToolShots(dir: string, opts?: { maxBytes?: number; maxAgeMs?: number }): Promise<void> {
  const maxBytes = opts?.maxBytes ?? 300 * 1024 * 1024
  const maxAgeMs = opts?.maxAgeMs ?? 3 * 24 * 60 * 60 * 1000
  const now = Date.now()
  let files: Array<{ name: string; path: string; size: number; mtimeMs: number }> = []
  try {
    const names = await fsp.readdir(dir)
    for (const name of names) {
      if (!TOOL_SHOT_NAME_RE.test(name)) continue
      try {
        const st = statSync(join(dir, name))
        files.push({ name, path: join(dir, name), size: st.size, mtimeMs: st.mtimeMs })
      } catch { /* ignore */ }
    }
  } catch { return }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  let keptBytes = 0
  const survivors: typeof files = []
  for (const f of files) {
    if (now - f.mtimeMs > maxAgeMs || keptBytes + f.size > maxBytes) {
      try { await fsp.unlink(f.path) } catch { /* ignore */ }
    } else {
      keptBytes += f.size
      survivors.push(f)
    }
  }
  void survivors
}
