// 扫描版 PDF 页面渲染：整页真渲染成图片，交给已有视觉管线识别（Kimi Code 式按需取图）。
// 用 @napi-rs/canvas（N-API 预编译，非 Python）给 unpdf 的 pdfjs 提供 canvas 后端；
// 支持区域裁剪与分辨率档位，带 LRU 缓存避免同一页重复渲染。
import { createHash } from 'node:crypto'

const MAX_CACHE = 24
// canvas 渲染吃 CPU：无上限并发会瞬时打满核心、互相拖慢。限 3 路（对齐 WorkBuddy 的并发闸门思路）。
const RENDER_CONCURRENCY = 3
let renderActive = 0
const renderQueue: Array<() => void> = []
async function withRenderSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (renderActive >= RENDER_CONCURRENCY) await new Promise<void>((r) => renderQueue.push(r))
  renderActive++
  try { return await fn() } finally {
    renderActive--
    renderQueue.shift()?.()
  }
}

export interface PageImage {
  page: number
  dataUrl: string
  width: number
  height: number
  bytes: number
}

interface CacheEntry { dataUrl: string; width: number; height: number; bytes: number }
const cache = new Map<string, CacheEntry>()

function cacheKey(id: string, page: number, width: number, region: string): string {
  return createHash('sha1').update(`${id}|${page}|${width}|${region}`).digest('hex').slice(0, 20)
}

/** 分辨率档位：默认 1280（省 token），full=1800，thumb=800。
 *  实测（MiniCPM-V-4.7-1B）：印刷体文字 thumb/normal/full 识别率一致，
 *  multimodal token 473/725/654——只有小字/复杂图表才需要 full。 */
export function resolveWidth(mode?: 'thumb' | 'normal' | 'full' | number, optimalSide = 1568): number {
  if (typeof mode === 'number' && Number.isFinite(mode)) return Math.max(320, Math.min(2400, Math.round(mode)))
  if (mode === 'full') return Math.min(2048, optimalSide)
  if (mode === 'thumb') return 800
  return Math.min(1280, optimalSide)
}

/**
 * 渲染 PDF 指定页为 PNG data URL。
 * @param source PDF 原始字节
 * @param cacheId 稳定缓存键（上传 file_id），空则不缓存
 * @param page 页码，从 1 开始
 * @param width 目标宽度（高度按比例）
 * @param region 可选裁剪区 {x,y,w,h}，比例坐标 0..1（相对页面）
 */
export async function renderPdfPage(
  source: Buffer,
  cacheId: string,
  page: number,
  width: number,
  region?: { x: number; y: number; w: number; h: number },
): Promise<PageImage> {
  const regionKey = region ? `${region.x},${region.y},${region.w},${region.h}` : ''
  const key = cacheId ? cacheKey(cacheId, page, width, regionKey) : ''
  if (key && cache.has(key)) {
    const c = cache.get(key)!
    return { page, ...c }
  }
  const entry = await withRenderSlot(async () => {
    const { renderPageAsImage } = await import('unpdf')
    const canvasImport = () => import('@napi-rs/canvas')
    const raw = await renderPageAsImage(new Uint8Array(source), page, {
      canvasImport,
      width,
      toDataURL: true,
    } as any)
    let dataUrl = String(raw)

    // 区域裁剪：把整页画到新画布再切。比例坐标，边界裁剪。
    if (region) {
      const { createCanvas, loadImage } = await import('@napi-rs/canvas') as any
      const img = await loadImage(dataUrl)
      const x0 = Math.max(0, Math.min(1, region.x))
      const y0 = Math.max(0, Math.min(1, region.y))
      const sx = x0 * img.width
      const sy = y0 * img.height
      // 先按比例裁剪再转像素（Math.max(1,...) 要作用在像素上，不能作用在比例上）
      const sw = Math.max(1, Math.round(Math.min(1 - x0, region.w) * img.width))
      const sh = Math.max(1, Math.round(Math.min(1 - y0, region.h) * img.height))
      const out = createCanvas(sw, sh)
      const ctx = out.getContext('2d')
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, out.width, out.height)
      dataUrl = out.toDataURL('image/png')
    }

    const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
    const bytes = Math.floor(b64.length * 3 / 4)
    const { imageSize } = await import('./vision_image.js')
    const sz = imageSize(Buffer.from(b64, 'base64'))
    return {
      dataUrl,
      width: sz.width || width,
      height: sz.height || Math.round(width * 1.4),
      bytes,
    } as CacheEntry
  })
  if (key) {
    cache.set(key, entry)
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!)
  }
  return { page, ...entry }
}

/** 取 PDF 总页数 */
export async function pdfPageCount(source: Buffer): Promise<number> {
  const { getDocumentProxy } = await import('unpdf')
  const pdf = await getDocumentProxy(new Uint8Array(source))
  return pdf.numPages || 0
}

/** 后台预热：提前加载 unpdf/pdfjs 与 @napi-rs/canvas 原生模块。
 *  实测首次 getDocumentProxy 361ms + 首次 canvas 渲染 583ms ≈ 944ms；
 *  在启动时异步预热后，用户首次上传扫描件不再吃这笔冷启动开销。 */
export async function warmupPdfRender(): Promise<void> {
  try {
    const [{ getDocumentProxy }, { createCanvas }] = await Promise.all([
      import('unpdf'), import('@napi-rs/canvas'),
    ])
    // 最小 1x1 白页 PDF，触发 pdfjs 解析 + canvas 绘制的完整初始化路径
    const mini = `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1 1] >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF`
    const doc = await getDocumentProxy(new Uint8Array(Buffer.from(mini, 'latin1')))
    void doc.numPages
    const c = createCanvas(1, 1)
    c.getContext('2d').fillRect(0, 0, 1, 1)
    c.toBuffer('image/png')
  } catch { /* 预热失败不影响正常运行，首次上传仍会即时初始化 */ }
}

/** 清空渲染缓存 */
export function clearRenderCache(id?: string): void {
  if (!id) { cache.clear(); return }
  for (const k of [...cache.keys()]) if (k.startsWith(id)) cache.delete(k)
}
