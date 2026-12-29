// 捏脸宫格 2D 缩略图绘制：五官/腮红/痣直接复用 3D Mask 上的矢量绘制函数，保证「缩略图 = 3D 脸上效果」。
import type { OfficeAvatar } from './officeTypes'
import { drawVectorThumb } from './officeMiiVectorFace'

type Ctx = CanvasRenderingContext2D

export function shadeColor(hex: string, delta: number): string {
  const full = String(hex || '#888888').replace('#', '')
  const v = full.length === 3 ? full.split('').map((c) => c + c).join('') : full.padEnd(6, '8')
  const num = parseInt(v, 16)
  const cl = (x: number) => Math.max(0, Math.min(255, Math.round(x)))
  return `rgb(${cl(((num >> 16) & 255) + delta)},${cl(((num >> 8) & 255) + delta)},${cl((num & 255) + delta)})`
}

export type MiiThumbPart = 'face' | 'eyes' | 'brows' | 'nose' | 'mouth' | 'blush' | 'beard' | 'mole' | 'glasses' | 'accessory'

function roundRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
}

export function drawMiiThumb(ctx: Ctx, input: Partial<OfficeAvatar>, part: MiiThumbPart, value: number, x: number, y: number, size: number): void {
  if (part === 'eyes' || part === 'brows' || part === 'nose' || part === 'mouth' || part === 'blush' || part === 'mole') {
    drawVectorThumb(ctx, input, part, value, x, y, size)
    return
  }
  ctx.save()
  ctx.translate(x, y)
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'

  if (part !== 'face') {
    roundRect(ctx, 1, 1, size - 2, size - 2, size * 0.24)
    ctx.fillStyle = '#f5efe6'
    ctx.fill()
  }

  if (part === 'accessory') {
    if (value === 0) { drawNone(ctx, size); ctx.restore(); return }
    ctx.save()
    ctx.translate(size / 2, size / 2)
    const s = size / 64
    ctx.scale(s, s)
    if (value === 2) {
      ctx.strokeStyle = '#3b4152'; ctx.lineWidth = 6; ctx.lineCap = 'round'
      ctx.beginPath(); ctx.arc(0, 4, 24, Math.PI * 1.05, Math.PI * 1.95); ctx.stroke()
      roundRect(ctx, -29, -4, 11, 24, 5); ctx.fillStyle = input.accent || '#ffd166'; ctx.fill(); ctx.stroke()
      roundRect(ctx, 18, -4, 11, 24, 5); ctx.fill(); ctx.stroke()
    } else if (value === 7) {
      ctx.strokeStyle = input.accent || '#ffd166'; ctx.lineWidth = 9; ctx.lineCap = 'round'
      ctx.beginPath(); ctx.arc(0, 12, 25, Math.PI * 1.12, Math.PI * 1.88); ctx.stroke()
    } else if (value === 3) {
      ctx.fillStyle = input.accent || '#ffd166'
      ctx.beginPath(); ctx.ellipse(-12, 0, 13, 8, -0.3, 0, Math.PI * 2); ctx.fill()
      ctx.beginPath(); ctx.ellipse(12, 0, 13, 8, 0.3, 0, Math.PI * 2); ctx.fill()
      ctx.beginPath(); ctx.arc(0, 0, 5, 0, Math.PI * 2); ctx.fill()
    } else {
      ctx.fillStyle = input.accent || '#ffd166'
      ctx.beginPath()
      for (let i = 0; i < 10; i++) {
        const rr = i % 2 === 0 ? 20 : 9
        const ang = -Math.PI / 2 + (i * Math.PI) / 5
        if (i === 0) ctx.moveTo(Math.cos(ang) * rr, Math.sin(ang) * rr)
        else ctx.lineTo(Math.cos(ang) * rr, Math.sin(ang) * rr)
      }
      ctx.closePath(); ctx.fill()
    }
    ctx.restore()
  } else {
    drawNone(ctx, size)
  }
  ctx.restore()
}

function drawNone(ctx: Ctx, size: number) {
  ctx.save()
  ctx.strokeStyle = 'rgba(150,150,168,0.65)'
  ctx.lineWidth = Math.max(1.5, size * 0.03)
  ctx.setLineDash([size * 0.06, size * 0.05])
  ctx.beginPath(); ctx.arc(size / 2, size / 2, size * 0.28, 0, Math.PI * 2); ctx.stroke()
  ctx.restore()
}

/** 矢量缩略图同步即画，无需预热外部贴图 */
export function preloadMiiThumbAssets(_part: MiiThumbPart, _input: Partial<OfficeAvatar>, _value: number): Promise<void> {
  return Promise.resolve()
}
