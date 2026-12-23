// 图像输入管线的纯逻辑部分（对齐 ios/vision_image.py）。
// 差异说明：Python 用 Pillow 做缩放/重编码，TS 这里不缩放——前端 images.ts 已把图压到预算内，
// 服务端仅做 MIME 嗅探 / data URL 编解码 / 尺寸解析 / token 估算 / 去重 / 内部字段清理。
// 需要服务端强制缩放时，可在数据目录安装 sharp 后接入（此处留纯逻辑，零依赖）。
import { createHash } from 'node:crypto'

export const MAX_SIDE = 1024
export const BYTE_BUDGET = 3_750_000
export const MAX_INPUT_BYTES = 64 * 1024 * 1024
const MODEL_SIDE: [string, number][] = [
  ['claude', 1568], ['gemini', 2048], ['gpt-4o', 1536], ['gpt-5', 1536], ['gpt-6', 1536],
  ['qwen-vl', 1280], ['qwen2-vl', 1280], ['qwen3-vl', 1280], ['doubao-vision', 1280],
  ['glm-4v', 1120], ['sensenova', 1024], ['step-1o', 1024], ['step-1v', 1024],
]

export function optimalSide(model: string): number {
  const low = String(model || '').toLowerCase()
  for (const [key, side] of MODEL_SIDE) if (low.includes(key)) return side
  return MAX_SIDE
}
export function edgeLadder(maxSide: number): number[] {
  return [2048, 1568, 1536, 1280, 1120, 1024, 768, 512, 384].filter((e) => e <= maxSide)
}
export function sniffMime(raw: Buffer): string | null {
  if (!raw?.length) return null
  if (raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff) return 'image/jpeg'
  if (raw.subarray(0, 4).toString('ascii') === 'RIFF') {
    return raw.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp' : null
  }
  const head = raw.subarray(0, 6).toString('ascii')
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  return null
}

export function decodeDataUrl(url: string): { mime: string; raw: Buffer } | null {
  const m = String(url || '').match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.*)$/is)
  if (!m) return null
  let raw: Buffer
  try { raw = Buffer.from(m[2] || '', 'base64') } catch { return null }
  if (!raw.length || raw.length > MAX_INPUT_BYTES) return null
  return { mime: sniffMime(raw) || (m[1] || '').toLowerCase(), raw }
}
export function encodeDataUrl(raw: Buffer, mime: string): string {
  return `data:${mime};base64,${raw.toString('base64')}`
}
export function estimateTokens(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 1200
  return Math.max(256, Math.min(2048, Math.floor((width * height) / 1600)))
}

/** 从 JPEG/PNG 头解析尺寸（不做缩放）。解析失败返回 0。 */
export function imageSize(raw: Buffer): { width: number; height: number } {
  try {
    if (raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      return { width: raw.readUInt32BE(16), height: raw.readUInt32BE(20) }
    }
    if (raw[0] === 0xff && raw[1] === 0xd8) {
      let i = 2
      while (i < raw.length - 9) {
        if (raw[i] !== 0xff) { i++; continue }
        const marker = raw[i + 1] ?? 0
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
          return { height: raw.readUInt16BE(i + 5), width: raw.readUInt16BE(i + 7) }
        }
        const len = raw.readUInt16BE(i + 2)
        if (len < 2) break
        i += 2 + len
      }
    }
  } catch { /* 解析失败 */ }
  return { width: 0, height: 0 }
}

function contentHash(url: string): string {
  const d = decodeDataUrl(url)
  return d ? createHash('sha256').update(d.raw).digest('hex').slice(0, 16) : ''
}

export function dedupeHistoryImages(valid: any[]): string[] {
  const seen = new Map<string, number>()
  valid.forEach((m, i) => {
    const c = m?.content
    if (!Array.isArray(c)) return
    for (const p of c) {
      if (p?.type === 'image_url') {
        const iu = p.image_url || {}
        const h = iu._vh || contentHash(iu.url || '')
        if (h) seen.set(h, i)
      }
    }
  })
  const lastPos = new Set(seen.values())
  const notes: string[] = []
  valid.forEach((m, i) => {
    if (lastPos.has(i)) return
    const c = m?.content
    if (!Array.isArray(c)) return
    const kept: any[] = []
    let n = 0
    for (const p of c) {
      if (p?.type === 'image_url') {
        const iu = p.image_url || {}
        const h = iu._vh || contentHash(iu.url || '')
        if (h && (seen.get(h) ?? -1) !== i) { n++; continue }
      }
      kept.push(p)
    }
    if (n) {
      kept.push({ type: 'text', text: `（本轮曾有 ${n} 张图片，与后文重复已省略，模型在后面能看到原图）` })
      m.content = kept
      notes.push(`第${i + 1}条消息去掉${n}张重复图`)
    }
  })
  return notes
}

export function visualTokens(content: any): number {
  let total = 0
  if (!Array.isArray(content)) return 0
  for (const p of content) {
    if (p?.type !== 'image_url') continue
    const iu = p.image_url || {}
    if (Number.isInteger(iu._vt)) { total += iu._vt; continue }
    const d = decodeDataUrl(iu.url || '')
    if (d) {
      const sz = imageSize(d.raw)
      if (sz.width && sz.height) { total += estimateTokens(sz.width, sz.height); continue }
    }
    total += 1200
  }
  return total
}

export function stripInternalFields(messages: any[]): void {
  for (const m of messages) {
    const c = m?.content
    if (!Array.isArray(c)) continue
    for (const p of c) {
      if (p && typeof p === 'object' && p.image_url && typeof p.image_url === 'object') {
        delete p.image_url._vt
        delete p.image_url._vh
      }
    }
  }
}
export function totalVisualTokens(messages: any[]): number {
  return (messages || []).reduce((n, m) => n + visualTokens(m?.content), 0)
}
