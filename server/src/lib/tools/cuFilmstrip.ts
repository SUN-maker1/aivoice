// CU 过程胶片拼图：把多步批量中间几步之后的画面拼成「一张 2×2 四格图」，让只能看静态图的模型一次看清动作先后变化。
// 只作过程回顾参考（附加在最终单窗口原图之前），严禁模型按拼图坐标点击；不生成额外磁盘文件、零额外 LLM 调用。

import fs from 'node:fs'

let fontTried = false
let fontFamily = 'sans-serif'

async function loadCanvasLib(): Promise<any> {
  const mod: any = await import('@napi-rs/canvas')
  if (!fontTried) {
    fontTried = true
    try {
      const p = 'C:\\Windows\\Fonts\\msyh.ttc'
      if (fs.existsSync(p) && mod.GlobalFonts?.registerFromPath) {
        if (mod.GlobalFonts.registerFromPath(p, 'MSYaHei')) fontFamily = 'MSYaHei'
      }
    } catch { /* 字体注册失败退回默认字体 */ }
  }
  return mod
}

export async function buildCuFilmstrip(
  frames: Array<{ url: string; label: string }>,
  opts: { maxCellW?: number } = {},
): Promise<{ url: string; width: number; height: number } | null> {
  const list = (frames || []).filter((f) => f && typeof f.url === 'string' && f.url.startsWith('data:image/')).slice(0, 4)
  if (list.length < 2) return null
  try {
    const { createCanvas, loadImage } = await loadCanvasLib()
    const imgs: any[] = []
    for (const f of list) {
      const b64 = f.url.slice(f.url.indexOf(',') + 1)
      const img = await loadImage(Buffer.from(b64, 'base64'))
      if (img?.width > 0 && img?.height > 0) imgs.push({ img, label: String(f.label || '').slice(0, 26) })
    }
    if (imgs.length < 2) return null
    const maxW = Math.min(opts.maxCellW || 420, imgs[0].img.width)
    const cw = Math.max(160, Math.round(maxW))
    const aspect = imgs[0].img.height / imgs[0].img.width
    const ch = Math.min(320, Math.max(110, Math.round(cw * aspect)))
    const cols = imgs.length <= 3 ? imgs.length : 2
    const rows = Math.ceil(imgs.length / cols)
    const gap = 5
    const headH = 30
    const W = cols * cw + (cols + 1) * gap
    const H = rows * (ch + headH) + (rows + 1) * gap
    const canvas = createCanvas(W, H)
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#0f172a'
    ctx.fillRect(0, 0, W, H)
    ctx.font = `bold 17px ${fontFamily}, sans-serif`
    ctx.textBaseline = 'middle'
    imgs.forEach((it, i) => {
      const col = i % cols
      const row = Math.floor(i / cols)
      const x = gap + col * (cw + gap)
      const y = gap + row * (ch + headH + gap)
      ctx.fillStyle = '#1e293b'
      ctx.fillRect(x, y, cw, headH)
      ctx.fillStyle = '#e2e8f0'
      ctx.fillText(`${i + 1}. ${it.label}`, x + 10, y + headH / 2 + 1, cw - 16)
      ctx.drawImage(it.img, x, y + headH, cw, ch)
    })
    const buf = canvas.toBuffer('image/jpeg', 70)
    return { url: 'data:image/jpeg;base64,' + buf.toString('base64'), width: W, height: H }
  } catch {
    return null
  }
}

export function filmstripCoordNote(): string {
  return '过程胶片拼图（格号 1→N 为动作先后过程，仅供理解中间变化；严禁按这张拼接图估算坐标点击，点击坐标请一律按最后一张当前单窗口原图）'
}
