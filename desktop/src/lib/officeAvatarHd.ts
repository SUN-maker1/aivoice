// 高清矢量角色渲染（人森 / Mii 风）：64×76 逻辑画布，柔和色边 + 大头清晰五官。
// drawAvatarHd 直接在目标 ctx 上做矢量绘制（不经过小位图二次缩放），任意缩放与 DPR 下都锐利清晰。
// dir='up' 为明确背影（后脑发型、后领、朝键盘伸出的手臂，无五官）；sitting=true 为屈膝坐姿。
import type { OfficeAvatar } from './officeTypes'
import { shadeHex, type SpriteDir, type SpriteMood } from './officeSprites'
// 2D 兜底渲染器自包含小工具（3D 为默认舞台，本文件用于 2D 切换与无 WebGL 环境降级）
export type FacePartKind = 'face' | 'hair' | 'eyes' | 'brows' | 'nose' | 'mouth' | 'blush' | 'beard' | 'mole' | 'accessory'
const clampIdx = (v: unknown, max: number, def: number): number => Math.max(0, Math.min(max, typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : def))
const headScaleFactor = (v: unknown): number => 0.86 + (typeof v === 'number' ? v : 50) / 100 * 0.28
const eyeScaleFactor = (v: unknown): number => 0.7 + (typeof v === 'number' ? v : 50) / 100 * 0.6
const featureOffset = (v: unknown, step = 0.8): number => ((typeof v === 'number' ? v : 50) - 50) / 50 * 4 * step

export const AVATAR_W = 64
export const AVATAR_H = 76
export const AVATAR_DPR = 3

type Ctx = CanvasRenderingContext2D

const SOFT_INK = '#3a2c38'

function ell(ctx: Ctx, x: number, y: number, rx: number, ry: number, fill?: string, stroke?: string, lw = 1.2) {
  ctx.beginPath()
  ctx.ellipse(x, y, Math.max(0.2, rx), Math.max(0.2, ry), 0, 0, Math.PI * 2)
  if (fill) { ctx.fillStyle = fill; ctx.fill() }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke() }
}

function rr(ctx: Ctx, x: number, y: number, w: number, h: number, r: number, fill?: string, stroke?: string, lw = 1.2) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, rad)
  if (fill) { ctx.fillStyle = fill; ctx.fill() }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke() }
}

function line(ctx: Ctx, pts: Array<[number, number]>, color: string, lw = 1.5) {
  if (pts.length < 2) return
  ctx.beginPath()
  ctx.moveTo(pts[0]![0], pts[0]![1])
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]![0], pts[i]![1])
  ctx.strokeStyle = color
  ctx.lineWidth = lw
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.stroke()
}

function curve(ctx: Ctx, x0: number, y0: number, cx: number, cy: number, x1: number, y1: number, color: string, lw = 1.5) {
  ctx.beginPath()
  ctx.moveTo(x0, y0)
  ctx.quadraticCurveTo(cx, cy, x1, y1)
  ctx.strokeStyle = color
  ctx.lineWidth = lw
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.stroke()
}

function capsule(ctx: Ctx, x0: number, y0: number, x1: number, y1: number, w: number, color: string, outline?: string) {
  const dx = x1 - x0, dy = y1 - y0
  const len = Math.hypot(dx, dy) || 1
  const nx = -dy / len * (w / 2), ny = dx / len * (w / 2)
  ctx.beginPath()
  ctx.moveTo(x0 + nx, y0 + ny)
  ctx.lineTo(x1 + nx, y1 + ny)
  ctx.arc(x1, y1, w / 2, Math.atan2(ny, nx), Math.atan2(-ny, -nx), false)
  ctx.lineTo(x0 - nx, y0 - ny)
  ctx.arc(x0, y0, w / 2, Math.atan2(-ny, -nx), Math.atan2(ny, nx), false)
  ctx.closePath()
  ctx.fillStyle = color
  ctx.fill()
  if (outline) { ctx.strokeStyle = outline; ctx.lineWidth = 1.1; ctx.stroke() }
}

function faceMetrics(face: number): { rx: number; ry: number } {
  switch (clampIdx(face, 7, 1)) {
    case 0: return { rx: 16.4, ry: 13.8 }
    case 2: return { rx: 14.2, ry: 15.2 }
    case 3: return { rx: 15.2, ry: 14.4 }
    case 4: return { rx: 17.4, ry: 13.0 }
    case 5: return { rx: 13.4, ry: 16.5 }
    case 6: return { rx: 16.0, ry: 14.5 }
    case 7: return { rx: 15.4, ry: 14.2 }
    default: return { rx: 14.6, ry: 15.2 }
  }
}

function facePath(ctx: Ctx, face: number, cx: number, cy: number, rx: number, ry: number) {
  const f = clampIdx(face, 7, 1)
  ctx.beginPath()
  if (f === 2 || f === 6) {
    // 瓜子 / 心形：饱满上颊 + 明显收窄尖下巴
    const taper = f === 6 ? 0.44 : 0.52
    ctx.moveTo(cx, cy - ry)
    ctx.bezierCurveTo(cx + rx * 1.08, cy - ry, cx + rx * 1.06, cy + ry * 0.14, cx + rx * taper, cy + ry * 0.70)
    ctx.quadraticCurveTo(cx, cy + ry * (f === 6 ? 1.16 : 1.13), cx - rx * taper, cy + ry * 0.70)
    ctx.bezierCurveTo(cx - rx * 1.06, cy + ry * 0.14, cx - rx * 1.08, cy - ry, cx, cy - ry)
  } else if (f === 3) {
    ctx.roundRect(cx - rx, cy - ry * 0.98, rx * 2, ry * 1.96, rx * 0.34)
  } else if (f === 7) {
    ctx.roundRect(cx - rx, cy - ry, rx * 2, ry * 2, rx * 0.48)
  } else {
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
  }
  ctx.closePath()
}

/** 单只眼睛（ex 为中心，s 为缩放倍率） */
function drawOneEye(ctx: Ctx, ex: number, eyeY: number, style: number, eyeColor: string, s: number, dir: SpriteDir, mood: SpriteMood, lidColor = '#e5bda0') {
  const st = clampIdx(style, 11, 0)
  const ink = SOFT_INK
  const pupil = shadeHex(eyeColor, -28)
  const dirShift = dir === 'left' ? -0.55 : dir === 'right' ? 0.55 : 0

  if (mood === 'sleep') {
    curve(ctx, ex - 3.2 * s, eyeY - 0.4 * s, ex, eyeY + 2.3 * s, ex + 3.2 * s, eyeY - 0.4 * s, ink, 1.8 * s)
    return
  }
  if (mood === 'error') {
    const flip = ex < 32 ? -1 : 1
    line(ctx, [[ex - flip * 2.4 * s, eyeY - 2.2 * s], [ex + flip * 1.8 * s, eyeY], [ex - flip * 2.4 * s, eyeY + 2.2 * s]], ink, 1.7 * s)
    return
  }
  if (mood === 'love' || mood === 'celebrate' || st === 5) {
    curve(ctx, ex - 3.3 * s, eyeY + 1.3 * s, ex, eyeY - 2.6 * s, ex + 3.3 * s, eyeY + 1.3 * s, ink, 1.95 * s)
    return
  }
  if (st === 2) {
    // 眯眯笑眼（向下弯的开心闭眼线）
    curve(ctx, ex - 3.2 * s, eyeY - 0.6 * s, ex, eyeY + 2.4 * s, ex + 3.2 * s, eyeY - 0.6 * s, ink, 1.9 * s)
    return
  }

  if (st === 4) {
    // Mii 豆豆眼：实心深色豆形 + 一颗高光
    ell(ctx, ex, eyeY, 2.8 * s, 3.5 * s, shadeHex(eyeColor, -10))
    ell(ctx, ex - 0.85 * s, eyeY - 1.15 * s, 0.92 * s, 0.92 * s, '#ffffff')
    return
  }
  if (st === 8) {
    // 小黑豆
    ell(ctx, ex, eyeY, 2.05 * s, 2.55 * s, shadeHex(eyeColor, -10))
    ell(ctx, ex - 0.6 * s, eyeY - 0.85 * s, 0.65 * s, 0.65 * s, '#ffffff')
    return
  }
  if (st === 11) {
    // 竖椭圆瞳（经典 Mii 长椭圆眼）
    ell(ctx, ex, eyeY, 2.55 * s, 4.2 * s, shadeHex(eyeColor, -10))
    ell(ctx, ex - 0.8 * s, eyeY - 1.5 * s, 0.85 * s, 1.05 * s, '#ffffff')
    curve(ctx, ex - 1.2 * s, eyeY + 3.1 * s, ex, eyeY + 3.6 * s, ex + 1.2 * s, eyeY + 3.1 * s, 'rgba(255,255,255,0.35)', 0.8 * s)
    return
  }

  if (st === 1) {
    // 温柔杏眼（杏仁轮廓）
    ctx.beginPath()
    ctx.moveTo(ex - 3.6 * s, eyeY + 0.2 * s)
    ctx.quadraticCurveTo(ex, eyeY - 3.5 * s, ex + 3.6 * s, eyeY - 0.2 * s)
    ctx.quadraticCurveTo(ex, eyeY + 3.1 * s, ex - 3.6 * s, eyeY + 0.2 * s)
    ctx.closePath()
    ctx.fillStyle = '#ffffff'; ctx.fill()
    ctx.strokeStyle = 'rgba(58,44,56,0.55)'; ctx.lineWidth = 0.8 * s; ctx.stroke()
    ell(ctx, ex + dirShift * s, eyeY, 2.1 * s, 2.25 * s, eyeColor)
    ell(ctx, ex + dirShift * s, eyeY + 0.1 * s, 1.15 * s, 1.3 * s, pupil)
    ell(ctx, ex - 0.7 * s + dirShift * s, eyeY - 0.85 * s, 0.75 * s, 0.75 * s, '#ffffff')
    line(ctx, [[ex - 3.5 * s, eyeY + 0.1 * s], [ex - 2.2 * s, eyeY - 1.7 * s], [ex, eyeY - 2.6 * s], [ex + 2.2 * s, eyeY - 2.0 * s], [ex + 3.5 * s, eyeY - 0.3 * s]], ink, 1.15 * s)
    return
  }

  if (st === 7) {
    // 锐利酷眼（外眼角上挑）
    const side = ex < 32 ? -1 : 1
    ctx.beginPath()
    ctx.moveTo(ex - 3.5 * s, eyeY + side * -0.6 * s)
    ctx.quadraticCurveTo(ex, eyeY - 2.4 * s, ex + side * 3.6 * s, eyeY - 1.6 * s)
    ctx.quadraticCurveTo(ex + side * 0.5 * s, eyeY + 2.8 * s, ex - side * 3.4 * s, eyeY + 1.4 * s)
    ctx.closePath()
    ctx.fillStyle = '#ffffff'; ctx.fill()
    ell(ctx, ex + dirShift * s, eyeY - 0.1 * s, 1.95 * s, 2.05 * s, eyeColor)
    ell(ctx, ex + dirShift * s, eyeY - 0.1 * s, 1.05 * s, 1.15 * s, pupil)
    ell(ctx, ex - 0.6 * s, eyeY - 0.8 * s, 0.65 * s, 0.65 * s, '#ffffff')
    line(ctx, [[ex - side * 3.4 * s, eyeY + side * -0.5 * s], [ex, eyeY - 2.2 * s], [ex + side * 3.9 * s, eyeY - 2.1 * s]], ink, 1.6 * s)
    return
  }

  if (st === 10) {
    // 慵懒半阖（裁剪在眼眶内，上眼皮盖住上半部分，绝不外溢成色块）
    ctx.save()
    ctx.beginPath()
    ctx.ellipse(ex, eyeY, 3.25 * s, 3.2 * s, 0, 0, Math.PI * 2)
    ctx.fillStyle = '#ffffff'; ctx.fill()
    ctx.clip()
    ell(ctx, ex + dirShift * s, eyeY + 0.45 * s, 2.35 * s, 2.45 * s, eyeColor)
    ell(ctx, ex + dirShift * s, eyeY + 0.55 * s, 1.25 * s, 1.3 * s, pupil)
    ctx.fillStyle = lidColor
    ctx.beginPath()
    ctx.moveTo(ex - 4 * s, eyeY - 4 * s)
    ctx.lineTo(ex + 4 * s, eyeY - 4 * s)
    ctx.lineTo(ex + 4 * s, eyeY - 0.6 * s)
    ctx.quadraticCurveTo(ex, eyeY - 0.2 * s, ex - 4 * s, eyeY - 0.9 * s)
    ctx.closePath()
    ctx.fill()
    ctx.restore()
    line(ctx, [[ex - 3.3 * s, eyeY - 0.85 * s], [ex, eyeY - 0.25 * s], [ex + 3.3 * s, eyeY - 0.55 * s]], ink, 1.5 * s)
    return
  }

  // 0 经典圆眼 / 3 元气大眼 / 9 星星亮眼：白底 + 大瞳孔 + 高光
  const big = st === 3
  const rw = (big ? 3.8 : 3.3) * s
  const rh = (big ? 4.15 : 3.65) * s
  ell(ctx, ex, eyeY, rw, rh, '#ffffff', 'rgba(58,44,56,0.42)', 0.75 * s)
  const ir = (big ? 2.75 : 2.35) * s
  ell(ctx, ex + dirShift * s, eyeY + 0.15 * s, ir, ir * 1.06, eyeColor)
  ell(ctx, ex + dirShift * s, eyeY + 0.2 * s, ir * 0.55, ir * 0.6, pupil)
  // 虹膜底部亮环（通透感，不糊）
  curve(ctx, ex - ir * 0.55, eyeY + ir * 0.65, ex, eyeY + ir * 1.0, ex + ir * 0.55, eyeY + ir * 0.65, 'rgba(255,255,255,0.38)', 0.85 * s)
  if (st === 9) {
    // 四角星高光
    const sx = ex - ir * 0.34 + dirShift * s, sy = eyeY - ir * 0.38, r = 1.25 * s
    ctx.beginPath()
    ctx.moveTo(sx, sy - r); ctx.quadraticCurveTo(sx, sy, sx + r, sy)
    ctx.quadraticCurveTo(sx, sy, sx, sy + r); ctx.quadraticCurveTo(sx, sy, sx - r, sy)
    ctx.quadraticCurveTo(sx, sy, sx, sy - r)
    ctx.fillStyle = '#ffffff'; ctx.fill()
    ell(ctx, ex + ir * 0.42, eyeY + ir * 0.52, 0.55 * s, 0.55 * s, '#ffffff')
  } else {
    ell(ctx, ex - ir * 0.34 + dirShift * s, eyeY - ir * 0.38, (big ? 0.95 : 0.82) * s, (big ? 0.95 : 0.82) * s, '#ffffff')
    ell(ctx, ex + ir * 0.42 + dirShift * s, eyeY + ir * 0.5, 0.45 * s, 0.45 * s, '#ffffff')
  }
  if (big) curve(ctx, ex - 3.3 * s, eyeY - 2.4 * s, ex, eyeY - 4.4 * s, ex + 3.3 * s, eyeY - 2.4 * s, ink, 1.35 * s)
}

/** 单侧眉毛（side=-1 左眼，+1 右眼） */
function drawOneBrow(ctx: Ctx, ex: number, by: number, style: number, color: string, s: number, side = ex < 32 ? -1 : 1) {
  const b = clampIdx(style, 9, 1)
  const lx = ex - side * 3.2 * s // 内侧（靠鼻）
  const rx = ex + side * 3.2 * s // 外侧（靠太阳穴）
  ctx.save()
  ctx.lineCap = 'round'
  if (b === 0) line(ctx, [[ex - 3.2 * s, by], [ex + 3.2 * s, by]], color, 1.9 * s)
  else if (b === 1) curve(ctx, ex - 3.3 * s, by + 0.8 * s, ex, by - 1.5 * s, ex + 3.3 * s, by + 0.8 * s, color, 1.85 * s)
  else if (b === 2) line(ctx, [[lx, by + 1.0 * s], [rx, by - 1.3 * s]], color, 2.0 * s)
  else if (b === 3) curve(ctx, ex - 3.1 * s, by + 0.6 * s, ex, by - 1.3 * s, ex + 3.1 * s, by + 0.6 * s, color, 1.15 * s)
  else if (b === 4) curve(ctx, ex - 3.4 * s, by + 0.3 * s, ex, by - 0.9 * s, ex + 3.4 * s, by + 0.3 * s, color, 2.75 * s)
  else if (b === 5) line(ctx, [[lx, by - 1.2 * s], [rx, by + 1.3 * s]], color, 1.95 * s)
  else if (b === 6) line(ctx, [[lx, by + 1.3 * s], [rx, by - 1.5 * s]], color, 2.3 * s)
  else if (b === 7) line(ctx, [[ex - 2.1 * s, by], [ex + 2.1 * s, by - 0.3 * s]], color, 2.6 * s)
  else if (b === 8) curve(ctx, ex - 3.2 * s, by + 1.4 * s, ex, by - 2.8 * s, ex + 3.2 * s, by + 1.4 * s, color, 1.75 * s)
  else line(ctx, [[ex - 3.5 * s, by], [ex + 3.5 * s, by]], color, 2.55 * s)
  ctx.restore()
}

function drawOneNose(ctx: Ctx, nx: number, ny: number, style: number, noseCol: string, s: number) {
  const n = clampIdx(style, 7, 0)
  if (n === 6) return
  if (n === 0) ell(ctx, nx, ny, 1.6 * s, 1.4 * s, noseCol)
  else if (n === 1) ell(ctx, nx, ny, 2.4 * s, 1.2 * s, noseCol)
  else if (n === 2) {
    // Mii 经典小三角鼻
    ctx.beginPath()
    ctx.moveTo(nx, ny - 1.75 * s)
    ctx.quadraticCurveTo(nx + 2.7 * s, ny + 1.6 * s, nx + 1.6 * s, ny + 1.7 * s)
    ctx.lineTo(nx - 1.6 * s, ny + 1.7 * s)
    ctx.quadraticCurveTo(nx - 2.7 * s, ny + 1.6 * s, nx, ny - 1.75 * s)
    ctx.closePath()
    ctx.fillStyle = noseCol; ctx.fill()
  } else if (n === 3) {
    curve(ctx, nx - 0.6 * s, ny - 1.6 * s, nx - 0.5 * s, ny + 0.9 * s, nx + 1.6 * s, ny + 0.8 * s, noseCol, 1.45 * s)
  } else if (n === 4) ell(ctx, nx, ny + 0.2 * s, 3.0 * s, 1.55 * s, noseCol)
  else if (n === 5) ell(ctx, nx, ny, 0.95 * s, 0.85 * s, noseCol)
  else if (n === 7) {
    ell(ctx, nx, ny, 1.8 * s, 2.0 * s, noseCol)
    ell(ctx, nx - 0.5 * s, ny - 0.6 * s, 0.6 * s, 0.6 * s, 'rgba(255,255,255,0.45)')
  }
}

function drawOneMouth(ctx: Ctx, mx: number, my: number, style: number, s: number, mood: SpriteMood) {
  const m = clampIdx(style, 9, 0)
  const lc = '#9c4f52'
  const fill = '#c25e63'
  if (mood === 'sleep') { ell(ctx, mx, my, 1.4 * s, 1.55 * s, fill); return }
  if (mood === 'error') { curve(ctx, mx - 3 * s, my + 1.6 * s, mx, my - 1.7 * s, mx + 3 * s, my + 1.6 * s, lc, 1.6 * s); return }
  if (mood === 'love' || mood === 'celebrate') {
    drawHappyOpenMouth(ctx, mx, my, s, 3.2)
    return
  }
  if (m === 0) curve(ctx, mx - 3.3 * s, my - 0.6 * s, mx, my + 2.3 * s, mx + 3.3 * s, my - 0.6 * s, lc, 1.65 * s)
  else if (m === 1) ell(ctx, mx, my, 2.5 * s, 0.85 * s, '#c9757b')
  else if (m === 2) drawHappyOpenMouth(ctx, mx, my, s, 3.0)
  else if (m === 3) ell(ctx, mx, my, 1.9 * s, 1.5 * s, '#d57c82', '#a8545b', 0.9 * s)
  else if (m === 4) drawHappyOpenMouth(ctx, mx, my, s, 4.1)
  else if (m === 5) {
    curve(ctx, mx - 3.4 * s, my - 0.4 * s, mx - 1.7 * s, my + 1.9 * s, mx, my - 0.2 * s, lc, 1.5 * s)
    curve(ctx, mx, my - 0.2 * s, mx + 1.7 * s, my + 1.9 * s, mx + 3.4 * s, my - 0.4 * s, lc, 1.5 * s)
  } else if (m === 6) line(ctx, [[mx - 2.8 * s, my], [mx + 2.8 * s, my]], lc, 1.5 * s)
  else if (m === 7) ell(ctx, mx, my, 1.5 * s, 1.5 * s, '#d57c82', '#a8545b', 0.9 * s)
  else if (m === 8) {
    // 露齿笑
    ctx.beginPath()
    ctx.moveTo(mx - 3.9 * s, my - 1.0 * s)
    ctx.quadraticCurveTo(mx, my - 0.3 * s, mx + 3.9 * s, my - 1.0 * s)
    ctx.quadraticCurveTo(mx + 3.2 * s, my + 2.8 * s, mx, my + 2.9 * s)
    ctx.quadraticCurveTo(mx - 3.2 * s, my + 2.8 * s, mx - 3.9 * s, my - 1.0 * s)
    ctx.closePath()
    ctx.fillStyle = '#ffffff'; ctx.fill()
    ctx.strokeStyle = lc; ctx.lineWidth = 1.2 * s; ctx.stroke()
  } else {
    curve(ctx, mx - 3.2 * s, my + 0.6 * s, mx + 0.4 * s, my + 2.1 * s, mx + 3.5 * s, my - 1.3 * s, lc, 1.65 * s)
  }
}

function drawHappyOpenMouth(ctx: Ctx, mx: number, my: number, s: number, r: number) {
  const lc = '#9c4f52'
  ctx.beginPath()
  ctx.arc(mx, my - r * 0.25, r * s, 0.12, Math.PI - 0.12)
  ctx.closePath()
  ctx.fillStyle = '#b4555c'; ctx.fill()
  ctx.save()
  ctx.clip()
  ell(ctx, mx, my + r * s * 0.78, r * s * 0.72, r * s * 0.42, '#f28b96')
  ctx.restore()
  ctx.strokeStyle = lc; ctx.lineWidth = 1.05 * s; ctx.stroke()
}

function drawBeardShape(ctx: Ctx, mx: number, my: number, beard: number, hair: string, s: number) {
  const b = clampIdx(beard, 4, 0)
  if (!b) return
  const col = shadeHex(hair, -4)
  const rim = shadeHex(hair, -22)
  if (b === 1) {
    // 八字胡
    ctx.beginPath()
    ctx.moveTo(mx, my - 2.6 * s)
    ctx.quadraticCurveTo(mx - 3.2 * s, my - 4.8 * s, mx - 6.4 * s, my - 2.6 * s)
    ctx.quadraticCurveTo(mx - 4.2 * s, my - 1.3 * s, mx, my - 2.1 * s)
    ctx.quadraticCurveTo(mx + 4.2 * s, my - 1.3 * s, mx + 6.4 * s, my - 2.6 * s)
    ctx.quadraticCurveTo(mx + 3.2 * s, my - 4.8 * s, mx, my - 2.6 * s)
    ctx.fillStyle = col; ctx.fill()
    return
  }
  if (b === 2) {
    rr(ctx, mx - 5.4 * s, my - 4.5 * s, 10.8 * s, 2.6 * s, 1.3 * s, col, rim, 0.7 * s)
    return
  }
  if (b === 3) {
    // 络腮胡：沿下颌一圈留出口部
    ctx.beginPath()
    ctx.moveTo(mx - 11.5 * s, my - 5.0 * s)
    ctx.quadraticCurveTo(mx - 10.5 * s, my + 6.5 * s, mx, my + 7.2 * s)
    ctx.quadraticCurveTo(mx + 10.5 * s, my + 6.5 * s, mx + 11.5 * s, my - 5.0 * s)
    ctx.lineTo(mx + 8.8 * s, my - 3.6 * s)
    ctx.quadraticCurveTo(mx + 8.0 * s, my + 3.6 * s, mx, my + 4.3 * s)
    ctx.quadraticCurveTo(mx - 8.0 * s, my + 3.6 * s, mx - 8.8 * s, my - 3.6 * s)
    ctx.closePath()
    ctx.fillStyle = col; ctx.fill()
    // 连接唇上须
    rr(ctx, mx - 5.2 * s, my - 4.4 * s, 10.4 * s, 2.4 * s, 1.1 * s, col)
    return
  }
  // 山羊胡
  ctx.beginPath()
  ctx.moveTo(mx - 2.6 * s, my + 2.3 * s)
  ctx.quadraticCurveTo(mx - 2.2 * s, my + 6.6 * s, mx, my + 7.2 * s)
  ctx.quadraticCurveTo(mx + 2.2 * s, my + 6.6 * s, mx + 2.6 * s, my + 2.3 * s)
  ctx.quadraticCurveTo(mx, my + 3.0 * s, mx - 2.6 * s, my + 2.3 * s)
  ctx.fillStyle = col; ctx.fill()
}

function drawGlasses(ctx: Ctx, style: number, accent: string, s = 1, cx = 32, cy = 24.5) {
  const ink = '#3d3448'
  const lens = 'rgba(215,238,255,0.10)'
  if (style === 1) {
    // 圆框（镜片略大于眼眶，不挤压豆豆眼/小眼睛）
    ell(ctx, cx - 7.5 * s, cy, 5.1 * s, 4.8 * s, lens, ink, 1.25 * s)
    ell(ctx, cx + 7.5 * s, cy, 5.1 * s, 4.8 * s, lens, ink, 1.25 * s)
    curve(ctx, cx - 2.4 * s, cy - 0.8 * s, cx, cy - 1.8 * s, cx + 2.4 * s, cy - 0.8 * s, ink, 1.2 * s)
    line(ctx, [[cx - 12.6 * s, cy - 0.6 * s], [cx - 14.2 * s, cy - 1.4 * s]], ink, 1.2 * s)
    line(ctx, [[cx + 12.6 * s, cy - 0.6 * s], [cx + 14.2 * s, cy - 1.4 * s]], ink, 1.2 * s)
  } else if (style === 4) {
    // 方框
    rr(ctx, cx - 11.8 * s, cy - 3.9 * s, 9.4 * s, 7.8 * s, 2 * s, lens, ink, 1.4 * s)
    rr(ctx, cx + 2.4 * s, cy - 3.9 * s, 9.4 * s, 7.8 * s, 2 * s, lens, ink, 1.4 * s)
    line(ctx, [[cx - 2.4 * s, cy - 1.0 * s], [cx + 2.4 * s, cy - 1.0 * s]], ink, 1.3 * s)
    line(ctx, [[cx - 11.8 * s, cy - 2.0 * s], [cx - 14.2 * s, cy - 2.8 * s]], ink, 1.2 * s)
    line(ctx, [[cx + 11.8 * s, cy - 2.0 * s], [cx + 14.2 * s, cy - 2.8 * s]], ink, 1.2 * s)
  } else if (style === 5) {
    // 半框眉线眼镜
    ctx.beginPath()
    ctx.moveTo(cx - 11.8 * s, cy - 3.2 * s); ctx.lineTo(cx - 2.5 * s, cy - 3.2 * s)
    ctx.lineTo(cx - 3.2 * s, cy + 3.2 * s); ctx.quadraticCurveTo(cx - 7.5 * s, cy + 4.4 * s, cx - 11.2 * s, cy + 2.6 * s)
    ctx.closePath()
    ctx.fillStyle = lens; ctx.fill(); ctx.strokeStyle = ink; ctx.lineWidth = 1.2 * s; ctx.stroke()
    ctx.beginPath()
    ctx.moveTo(cx + 2.5 * s, cy - 3.2 * s); ctx.lineTo(cx + 11.8 * s, cy - 3.2 * s)
    ctx.lineTo(cx + 11.2 * s, cy + 2.6 * s); ctx.quadraticCurveTo(cx + 7.5 * s, cy + 4.4 * s, cx + 3.2 * s, cy + 3.2 * s)
    ctx.closePath()
    ctx.fillStyle = lens; ctx.fill(); ctx.stroke()
    line(ctx, [[cx - 12.2 * s, cy - 3.2 * s], [cx - 2.3 * s, cy - 3.2 * s]], ink, 2.3 * s)
    line(ctx, [[cx + 2.3 * s, cy - 3.2 * s], [cx + 12.2 * s, cy - 3.2 * s]], ink, 2.3 * s)
    line(ctx, [[cx - 2.3 * s, cy - 2.4 * s], [cx + 2.3 * s, cy - 2.4 * s]], ink, 1.3 * s)
  } else if (style === 6) {
    // 酷墨镜
    const col = '#2b2a38'
    ctx.beginPath()
    ctx.moveTo(cx - 12.4 * s, cy - 3.4 * s); ctx.lineTo(cx - 1.8 * s, cy - 3.4 * s)
    ctx.quadraticCurveTo(cx - 2.2 * s, cy + 4.2 * s, cx - 7.2 * s, cy + 4.2 * s)
    ctx.quadraticCurveTo(cx - 12.0 * s, cy + 4.0 * s, cx - 12.4 * s, cy - 3.4 * s)
    ctx.fillStyle = col; ctx.fill()
    ctx.beginPath()
    ctx.moveTo(cx + 1.8 * s, cy - 3.4 * s); ctx.lineTo(cx + 12.4 * s, cy - 3.4 * s)
    ctx.quadraticCurveTo(cx + 12.0 * s, cy + 4.0 * s, cx + 7.2 * s, cy + 4.2 * s)
    ctx.quadraticCurveTo(cx + 2.2 * s, cy + 4.2 * s, cx + 1.8 * s, cy - 3.4 * s)
    ctx.fillStyle = col; ctx.fill()
    line(ctx, [[cx - 2.4 * s, cy - 2.4 * s], [cx + 2.4 * s, cy - 2.4 * s]], col, 2.0 * s)
    line(ctx, [[cx - 10.4 * s, cy - 1.8 * s], [cx - 7.8 * s, cy + 1.6 * s]], 'rgba(255,255,255,0.45)', 1.2 * s)
    line(ctx, [[cx + 3.4 * s, cy - 1.8 * s], [cx + 6.0 * s, cy + 1.6 * s]], 'rgba(255,255,255,0.45)', 1.2 * s)
    void accent
  }
}

function drawHeadphones(ctx: Ctx, accent: string, cyOffset = 0) {
  ctx.strokeStyle = '#454a5c'; ctx.lineWidth = 3.2
  ctx.beginPath(); ctx.arc(32, 24 + cyOffset, 16.2, Math.PI * 1.06, Math.PI * 1.94); ctx.stroke()
  rr(ctx, 14.6, 20 + cyOffset, 4.8, 11.5, 2.3, accent, '#454a5c', 1.1)
  rr(ctx, 44.6, 20 + cyOffset, 4.8, 11.5, 2.3, accent, '#454a5c', 1.1)
}

function drawBow(ctx: Ctx, cx: number, cy: number, accent: string, s = 1) {
  ctx.beginPath()
  ctx.moveTo(cx, cy)
  ctx.quadraticCurveTo(cx - 6.5 * s, cy - 5 * s, cx - 6.2 * s, cy)
  ctx.quadraticCurveTo(cx - 6.2 * s, cy + 4.8 * s, cx, cy)
  ctx.moveTo(cx, cy)
  ctx.quadraticCurveTo(cx + 6.5 * s, cy - 5 * s, cx + 6.2 * s, cy)
  ctx.quadraticCurveTo(cx + 6.2 * s, cy + 4.8 * s, cx, cy)
  ctx.fillStyle = accent; ctx.fill()
  ctx.strokeStyle = shadeHex(accent, -40); ctx.lineWidth = 1.0 * s; ctx.stroke()
  ell(ctx, cx, cy, 1.9 * s, 1.9 * s, shadeHex(accent, -22), shadeHex(accent, -45), 0.8 * s)
}

/** 头顶发型（正面/侧面）：头发轮廓画在眉毛之前，眉毛随后压在刘海上保持清晰可读 */
function drawFrontHair(ctx: Ctx, h: number, hair: string, hairLight: string, hairDark: string, shirt: string, shirtDark: string, accent: string, dir: SpriteDir) {
  const rim = hairDark
  const side = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const style = clampIdx(h, 11, 0)

  if (style === 5) {
    // 棒球帽
    ctx.beginPath()
    ctx.arc(32, 20, 15.2, Math.PI, Math.PI * 2)
    ctx.closePath()
    ctx.fillStyle = shirt; ctx.fill(); ctx.strokeStyle = shadeHex(shirt, -32); ctx.lineWidth = 1.2; ctx.stroke()
    curve(ctx, 24, 11, 31, 8, 39, 11, 'rgba(255,255,255,0.35)', 2)
    ell(ctx, 32, 5.6, 2.3, 2.0, accent, shadeHex(accent, -35), 0.9)
    const brimX = dir === 'left' ? 9.5 : dir === 'right' ? 38 : 15.5
    const brimW = dir === 'down' ? 33 : 16.5
    rr(ctx, brimX, 17.8, brimW, 3.6, 1.8, shirtDark, shadeHex(shirt, -38), 1.1)
    if (dir === 'down') {
      rr(ctx, 17.5, 20, 3.4, 6.5, 1.6, hair)
      rr(ctx, 43.1, 20, 3.4, 6.5, 1.6, hair)
    }
    return
  }

  // 通用头顶发帽基底
  const capPath = () => {
    ctx.beginPath()
    ctx.moveTo(16.8, 21.5)
    ctx.bezierCurveTo(15.5, 10.5, 23, 6.5, 32, 6.5)
    ctx.bezierCurveTo(41, 6.5, 48.5, 10.5, 47.2, 21.5)
    ctx.quadraticCurveTo(32, 16.5, 16.8, 21.5)
    ctx.closePath()
  }
  ctx.save()
  capPath()
  ctx.fillStyle = hair; ctx.fill()
  ctx.strokeStyle = rim; ctx.lineWidth = 1.15; ctx.stroke()

  // 两侧鬓发基础
  if (style !== 4) {
    const sideH = style === 1 || style === 3 || style === 10 ? 22 : 10.5
    rr(ctx, 16.0, 17.5, 4.8, sideH, 2.4, hair, rim, 1.0)
    rr(ctx, 43.2, 17.5, 4.8, sideH, 2.4, hair, rim, 1.0)
  }

  if (style === 0) {
    // 清爽碎短发（明显碎齿刘海，露出额头）
    ctx.beginPath()
    ctx.moveTo(17.2, 15.5); ctx.lineTo(21, 19.4); ctx.lineTo(24.5, 15.8); ctx.lineTo(28.5, 19.8)
    ctx.lineTo(32, 15.6); ctx.lineTo(36, 19.4); ctx.lineTo(39.8, 15.8); ctx.lineTo(43, 19.0); ctx.lineTo(46.8, 15.5)
    ctx.lineTo(46.8, 12.5); ctx.lineTo(17.2, 12.5); ctx.closePath()
    ctx.fillStyle = hair; ctx.fill()
  } else if (style === 1) {
    // 齐刘海波波头
    ctx.beginPath()
    ctx.moveTo(17.2, 15); ctx.lineTo(46.8, 15); ctx.lineTo(46.8, 18.8)
    ctx.quadraticCurveTo(40, 20.4, 32, 20.2); ctx.quadraticCurveTo(24, 20.4, 17.2, 18.8)
    ctx.closePath()
    ctx.fillStyle = hair; ctx.fill()
    if (side !== 0) rr(ctx, side > 0 ? 40 : 20.5, 17, 5, 17, 2.5, hair, rim, 1.0)
  } else if (style === 2) {
    // 丸子头 + 齐眉刘海
    ell(ctx, 32, 7.4, 6.2, 5.4, hair, rim, 1.2)
    rr(ctx, 27.5, 10.4, 9, 3.0, 1.4, accent, shadeHex(accent, -35), 0.9)
    curve(ctx, 28, 5.5, 32, 4.2, 36, 5.8, hairLight, 1.5)
    ctx.beginPath()
    ctx.moveTo(17.4, 15); ctx.quadraticCurveTo(25, 21.4, 32, 18.6); ctx.quadraticCurveTo(39, 21.4, 46.6, 15)
    ctx.lineTo(46.6, 14); ctx.lineTo(17.4, 14); ctx.closePath()
    ctx.fillStyle = hair; ctx.fill()
  } else if (style === 3) {
    // 长直发中分
    ctx.beginPath()
    ctx.moveTo(17.0, 16.5); ctx.quadraticCurveTo(24, 20.5, 31.6, 14.5)
    ctx.quadraticCurveTo(39, 20.5, 47.0, 16.5); ctx.lineTo(47.0, 13.5); ctx.lineTo(17.0, 13.5)
    ctx.closePath()
    ctx.fillStyle = hair; ctx.fill()
    rr(ctx, 15.6, 17, 5.2, 31, 2.5, hair, rim, 1.1)
    rr(ctx, 43.2, 17, 5.2, 31, 2.5, hair, rim, 1.1)
    line(ctx, [[18, 24], [17.8, 43]], hairLight, 1.3)
    line(ctx, [[46, 24], [46.2, 43]], hairLight, 1.3)
  } else if (style === 4) {
    // 刺猬短发（5 簇利落尖刺）
    ctx.beginPath()
    ctx.moveTo(16.8, 20)
    ctx.lineTo(15.0, 11); ctx.lineTo(21.5, 13)
    ctx.lineTo(22.5, 4.5); ctx.lineTo(28.5, 11)
    ctx.lineTo(32, 3.0); ctx.lineTo(35.5, 11)
    ctx.lineTo(41.5, 4.5); ctx.lineTo(42.5, 13)
    ctx.lineTo(49.0, 11); ctx.lineTo(47.2, 20)
    ctx.quadraticCurveTo(32, 16.5, 16.8, 20)
    ctx.closePath()
    ctx.fillStyle = hair; ctx.fill(); ctx.strokeStyle = rim; ctx.lineWidth = 1.15; ctx.stroke()
  } else if (style === 6) {
    // Mii 经典短发（圆弧蘑菇盖 + 侧分刘海）
    ctx.beginPath()
    ctx.moveTo(16.8, 16); ctx.quadraticCurveTo(20, 20.8, 29, 19.2); ctx.quadraticCurveTo(38, 17.6, 47.2, 17.8)
    ctx.lineTo(47.2, 13); ctx.lineTo(16.8, 13); ctx.closePath()
    ctx.fillStyle = hair; ctx.fill()
    curve(ctx, 27, 11.5, 25.5, 15, 29, 19.2, rim, 1.15)
  } else if (style === 7) {
    // 斜刘海短发（大斜跨刘海）
    ctx.beginPath()
    ctx.moveTo(16.8, 13.5); ctx.lineTo(47.2, 13.5); ctx.lineTo(47.2, 19.6)
    ctx.quadraticCurveTo(37, 18.8, 25, 21.8); ctx.quadraticCurveTo(19.5, 20.5, 16.8, 16.5)
    ctx.closePath()
    ctx.fillStyle = hair; ctx.fill()
    curve(ctx, 24, 14.8, 33, 16.5, 44, 17.2, hairLight, 1.3)
  } else if (style === 8) {
    // 双马尾前刘海
    ctx.beginPath()
    ctx.moveTo(17.2, 14.5); ctx.quadraticCurveTo(26, 21, 32, 17.5); ctx.quadraticCurveTo(38, 21, 46.8, 14.5)
    ctx.lineTo(46.8, 13); ctx.lineTo(17.2, 13); ctx.closePath()
    ctx.fillStyle = hair; ctx.fill()
    ell(ctx, 17.5, 23, 2.1, 2.1, accent, shadeHex(accent, -35), 0.8)
    ell(ctx, 46.5, 23, 2.1, 2.1, accent, shadeHex(accent, -35), 0.8)
  } else if (style === 9) {
    // 蓬松小卷发：多圆并集描边法
    const puffs: Array<[number, number, number]> = [
      [20, 14, 6.2], [26, 10.5, 6.8], [33, 9.5, 7.0], [39.5, 11, 6.6], [44.5, 15, 6.0], [18, 19, 5.0], [46.5, 20, 5.0], [24, 16, 6.0], [32, 15.5, 6.4], [40, 16, 6.0],
    ]
    ctx.lineWidth = 2.0; ctx.strokeStyle = rim; ctx.fillStyle = hair
    for (const [x, y, r] of puffs) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke() }
    ctx.fillStyle = hair
    for (const [x, y, r] of puffs) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill() }
    curve(ctx, 24, 13, 26, 10, 29, 12, hairLight, 1.4)
    curve(ctx, 35, 12, 38, 10, 40, 13, hairLight, 1.4)
  } else if (style === 10) {
    // 中分微卷
    ctx.beginPath()
    ctx.moveTo(17.2, 17); ctx.quadraticCurveTo(23, 22, 31.5, 15); ctx.quadraticCurveTo(40, 22, 46.8, 17)
    ctx.lineTo(46.8, 13); ctx.lineTo(17.2, 13); ctx.closePath()
    ctx.fillStyle = hair; ctx.fill()
    ctx.beginPath()
    ctx.moveTo(15.8, 18); ctx.quadraticCurveTo(13.8, 29, 16.5, 36); ctx.quadraticCurveTo(13.5, 42, 18, 47)
    ctx.lineTo(21.5, 46); ctx.quadraticCurveTo(19, 39, 21, 33); ctx.lineTo(21, 19); ctx.closePath()
    ctx.fillStyle = hair; ctx.fill(); ctx.strokeStyle = rim; ctx.lineWidth = 1.05; ctx.stroke()
    ctx.beginPath()
    ctx.moveTo(48.2, 18); ctx.quadraticCurveTo(50.2, 29, 47.5, 36); ctx.quadraticCurveTo(50.5, 42, 46, 47)
    ctx.lineTo(42.5, 46); ctx.quadraticCurveTo(45, 39, 43, 33); ctx.lineTo(43, 19); ctx.closePath()
    ctx.fillStyle = hair; ctx.fill(); ctx.stroke()
  } else if (style === 11) {
    // 高扎马尾刘海
    ctx.beginPath()
    ctx.moveTo(17.0, 15.5); ctx.quadraticCurveTo(27, 21.5, 45.5, 17.5); ctx.lineTo(46.8, 14); ctx.lineTo(17.0, 13)
    ctx.closePath()
    ctx.fillStyle = hair; ctx.fill()
  }
  ctx.restore()
  void shirtDark
}

/** 后脑发型（dir='up' 专用）：完整覆盖后脑，风格与正面发型一一对应 */
function drawBackHair(ctx: Ctx, h: number, hair: string, hairLight: string, hairDark: string, shirt: string, shirtDark: string, accent: string) {
  const style = clampIdx(h, 11, 0)
  const rim = hairDark

  if (style === 5) {
    // 棒球帽背面：圆润帽壳 + 调节带 + 后颈发尾
    ctx.beginPath()
    ctx.moveTo(16.8, 25.5)
    ctx.bezierCurveTo(15.6, 10, 23, 7, 32, 7)
    ctx.bezierCurveTo(41, 7, 48.4, 10, 47.2, 25.5)
    ctx.quadraticCurveTo(32, 29.5, 16.8, 25.5)
    ctx.closePath()
    ctx.fillStyle = shirt; ctx.fill(); ctx.strokeStyle = shadeHex(shirt, -34); ctx.lineWidth = 1.2; ctx.stroke()
    curve(ctx, 24, 12, 31, 8.8, 40, 12, 'rgba(255,255,255,0.35)', 2)
    line(ctx, [[32, 7.5], [32, 25.5]], shadeHex(shirt, -24), 1.0)
    // 帽下露出的头发与后颈发际
    ctx.beginPath()
    ctx.moveTo(20.5, 26.5); ctx.quadraticCurveTo(32, 31.5, 43.5, 26.5)
    ctx.quadraticCurveTo(39, 36.5, 32, 37); ctx.quadraticCurveTo(25, 36.5, 20.5, 26.5)
    ctx.closePath()
    ctx.fillStyle = hair; ctx.fill()
    rr(ctx, 24.5, 24.5, 15, 3.8, 1.8, shirtDark, shadeHex(shirt, -42), 1.0)
    rr(ctx, 30, 24.9, 4, 3.0, 0.8, accent)
    return
  }

  if (style === 3) {
    // 长直发背影：自然收窄发顶、柔顺微宽发尾与弧形发梢（不是方盒子）
    ctx.beginPath()
    ctx.moveTo(17.8, 22)
    ctx.bezierCurveTo(16.6, 10, 23, 7.2, 32, 7.2)
    ctx.bezierCurveTo(41, 7.2, 47.4, 10, 46.2, 22)
    ctx.bezierCurveTo(47.6, 31, 48.6, 40, 47.8, 46.5)
    ctx.quadraticCurveTo(44, 49.5, 40.5, 47.8)
    ctx.quadraticCurveTo(36.5, 50.8, 32, 49)
    ctx.quadraticCurveTo(27.5, 50.8, 23.5, 47.8)
    ctx.quadraticCurveTo(20, 49.5, 16.2, 46.5)
    ctx.bezierCurveTo(15.4, 40, 16.4, 31, 17.8, 22)
    ctx.closePath()
    ctx.fillStyle = hair; ctx.fill(); ctx.strokeStyle = rim; ctx.lineWidth = 1.2; ctx.stroke()
    curve(ctx, 23, 15, 21.5, 28, 22.5, 43, hairLight, 1.9)
    curve(ctx, 41, 15, 42.5, 28, 41.5, 43, hairLight, 1.9)
    curve(ctx, 24, 11, 32, 9.4, 40, 11, hairLight, 1.8)
    return
  }

  if (style === 9) {
    // 蓬松卷发背影
    const puffs: Array<[number, number, number]> = [
      [19.5, 17, 6.8], [26, 11, 7.4], [33, 9.5, 7.8], [40, 11.5, 7.4], [45.5, 18, 6.8], [46, 26, 5.8], [40, 29, 6.0], [32, 30, 6.4], [24, 29, 6.0], [18, 25, 5.8], [26, 20, 7.0], [38, 20, 7.0], [32, 22, 7.4],
    ]
    ctx.lineWidth = 2.2; ctx.strokeStyle = rim; ctx.fillStyle = hair
    for (const [x, y, r] of puffs) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke() }
    ctx.fillStyle = hair
    for (const [x, y, r] of puffs) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill() }
    curve(ctx, 23, 14, 27, 10, 32, 12, hairLight, 1.8)
    curve(ctx, 36, 12, 41, 11, 43, 16, hairLight, 1.6)
    curve(ctx, 24, 21, 28, 18, 31, 22, hairLight, 1.4)
    curve(ctx, 36, 22, 39, 18, 42, 21, hairLight, 1.4)
    return
  }

  // 其余基础后脑轮廓
  const bottomY = style === 1 ? 37.0 : style === 10 ? 43 : 35.2
  ctx.beginPath()
  ctx.moveTo(17.4, 23)
  ctx.bezierCurveTo(15.8, 10, 23, 7, 32, 7)
  ctx.bezierCurveTo(41, 7, 48.2, 10, 46.6, 23)
  if (style === 1) {
    // 波波头 A 字圆弧发尾
    ctx.quadraticCurveTo(47.6, bottomY - 2, 43.5, bottomY)
    ctx.quadraticCurveTo(32, bottomY + 2.4, 20.5, bottomY)
    ctx.quadraticCurveTo(16.4, bottomY - 2, 17.4, 23)
  } else if (style === 10) {
    ctx.quadraticCurveTo(48.2, bottomY - 4, 43.5, bottomY)
    ctx.quadraticCurveTo(37, bottomY + 2.5, 32, bottomY)
    ctx.quadraticCurveTo(27, bottomY + 2.5, 20.5, bottomY)
    ctx.quadraticCurveTo(15.8, bottomY - 4, 17.4, 23)
  } else {
    ctx.quadraticCurveTo(46.5, bottomY - 3, 41.0, bottomY - 1.2)
    ctx.quadraticCurveTo(32, bottomY + 2.0, 23.0, bottomY - 1.2)
    ctx.quadraticCurveTo(17.5, bottomY - 3, 17.4, 23)
  }
  ctx.closePath()
  ctx.fillStyle = hair; ctx.fill()
  ctx.strokeStyle = rim; ctx.lineWidth = 1.2; ctx.stroke()
  curve(ctx, 22, 13.5, 28, 10, 36, 11.2, hairLight, 1.8)
  // 后脑柔和发丝弧线（让后脑饱满不呆板）
  const flowCol = shadeHex(hair, 18)
  curve(ctx, 23, 18, 22, 25, 24, bottomY - 3, flowCol, 1.3)
  curve(ctx, 32, 17, 31.5, 24, 32, bottomY - 1.5, flowCol, 1.3)
  curve(ctx, 41, 18, 42, 25, 40, bottomY - 3, flowCol, 1.3)

  if (style === 2) {
    ell(ctx, 32, 7.2, 6.2, 5.4, hair, rim, 1.2)
    rr(ctx, 27.5, 10.2, 9, 3.0, 1.4, accent, shadeHex(accent, -35), 0.9)
    curve(ctx, 28, 5.4, 32, 4.2, 36, 5.6, hairLight, 1.5)
  } else if (style === 4) {
    ctx.beginPath()
    ctx.moveTo(17, 18); ctx.lineTo(15.5, 9); ctx.lineTo(22, 11.5); ctx.lineTo(23, 4); ctx.lineTo(28.5, 9.5)
    ctx.lineTo(32, 2.5); ctx.lineTo(35.5, 9.5); ctx.lineTo(41, 4); ctx.lineTo(42, 11.5); ctx.lineTo(48.5, 9); ctx.lineTo(47, 18)
    ctx.quadraticCurveTo(32, 12, 17, 18); ctx.closePath()
    ctx.fillStyle = hair; ctx.fill(); ctx.strokeStyle = rim; ctx.lineWidth = 1.1; ctx.stroke()
  } else if (style === 8) {
    // 双马尾从耳后垂到肩下
    capsule(ctx, 18.5, 25, 14.5, 46, 8.5, hair, rim)
    capsule(ctx, 45.5, 25, 49.5, 46, 8.5, hair, rim)
    ell(ctx, 18.2, 26.5, 3.2, 2.4, accent, shadeHex(accent, -35), 0.9)
    ell(ctx, 45.8, 26.5, 3.2, 2.4, accent, shadeHex(accent, -35), 0.9)
    curve(ctx, 15.5, 32, 14.5, 38, 15, 43, hairLight, 1.3)
    curve(ctx, 48.5, 32, 49.5, 38, 49, 43, hairLight, 1.3)
  } else if (style === 11) {
    // 高扎马尾：高扎发圈 + 垂到肩后的马尾束
    ctx.beginPath()
    ctx.moveTo(27, 10)
    ctx.quadraticCurveTo(44, 2, 44, 20)
    ctx.quadraticCurveTo(45, 34, 39, 45)
    ctx.quadraticCurveTo(34, 45, 33.5, 40)
    ctx.quadraticCurveTo(37, 28, 33, 16)
    ctx.closePath()
    ctx.fillStyle = hair; ctx.fill(); ctx.strokeStyle = rim; ctx.lineWidth = 1.2; ctx.stroke()
    curve(ctx, 38, 11, 41.5, 22, 38.5, 38, hairLight, 1.6)
    ell(ctx, 31.5, 10.5, 4.2, 3.0, accent, shadeHex(accent, -35), 1.0)
  }
}

/** 长发/双马尾在身体后方的垂发层（非 back 视角时垫在衣服后面） */
function drawBackLayerHair(ctx: Ctx, h: number, hair: string, hairDark: string, hairLight: string) {
  const style = clampIdx(h, 11, 0)
  if (style === 3) {
    rr(ctx, 16.2, 20, 31.6, 31, 9, hair, hairDark, 1.1)
    line(ctx, [[20, 28], [20, 46]], hairLight, 1.3)
    line(ctx, [[44, 28], [44, 46]], hairLight, 1.3)
  } else if (style === 10) {
    rr(ctx, 16.8, 22, 30.4, 25, 10, hair, hairDark, 1.1)
  } else if (style === 8) {
    capsule(ctx, 18.5, 26, 14.5, 46, 8.5, hair, hairDark)
    capsule(ctx, 45.5, 26, 49.5, 46, 8.5, hair, hairDark)
  } else if (style === 1) {
    rr(ctx, 17, 22, 30, 18, 8, hair, hairDark, 1.1)
  }
}

/** 在 64×76 逻辑坐标系中绘制高清人森风矢量角色 */
function drawAvatar(ctx: Ctx, avatar: OfficeAvatar, dir: SpriteDir, frame: number, mood: SpriteMood, sitting: boolean): void {
  const skin = avatar.skin || '#f3cdb0'
  const skinShade = shadeHex(skin, -20)
  const skinRim = shadeHex(skin, -34)
  const hair = avatar.hairColor || '#3b2f35'
  const hairLight = shadeHex(hair, 34)
  const hairDark = shadeHex(hair, -20)
  const shirt = avatar.shirt || '#5b8def'
  const shirtDark = shadeHex(shirt, -26)
  const shirtLight = shadeHex(shirt, 26)
  const shirtRim = shadeHex(shirt, -38)
  const accent = avatar.accent || '#ffd166'
  const pants = avatar.robot ? shadeHex(shirt, -52) : '#495069'
  const pantsDark = shadeHex(pants, -14)
  const shoe = '#363142'
  const species = avatar.species || (avatar.robot ? 'robot' : 'human')
  const back = dir === 'up'
  const f = ((frame % 4) + 4) % 4
  const swing = (!sitting && (f === 1 || f === 3)) ? (f === 1 ? 2.2 : -2.2) : 0
  const typing = sitting || mood === 'work' || mood === 'thinking'
  const h = clampIdx(avatar.hair, 11, 0)
  const hk = headScaleFactor(avatar.headSize ?? 50)
  const isAnimal = species === 'cat' || species === 'dog' || species === 'fox' || species === 'penguin'

  ctx.save()
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'

  // —— 萌宠尾巴 ——
  if (species === 'cat' || species === 'dog' || species === 'fox') {
    const tx = dir === 'left' ? 47 : 17
    const sdir = dir === 'left' ? 1 : -1
    if (species === 'cat') {
      curve(ctx, tx, 58, tx + sdir * 11, 46, tx + sdir * 9, 35, skinShade, 5.5)
      curve(ctx, tx, 58, tx + sdir * 11, 46, tx + sdir * 9, 35, skin, 3.8)
    } else {
      ell(ctx, tx, 51, 5.2, 6.8, skin, skinShade, 1.2)
      if (species === 'fox') ell(ctx, tx + sdir * 1.5, 46.5, 3.0, 3.0, '#fff4e6')
    }
  }

  // —— 腿与鞋（坐姿屈膝收短，站姿自然迈步）——
  if (isAnimal) {
    const fur = species === 'penguin' ? '#2a3550' : skin
    const foot = species === 'penguin' ? '#f59e2d' : skinShade
    const legTop = sitting ? 58 : 58
    rr(ctx, 23.5, legTop, 6.6, sitting ? 9 : 11, 3, fur)
    rr(ctx, 33.9, legTop, 6.6, sitting ? 9 : 11, 3, shadeHex(fur, -8))
    ell(ctx, 25.5, sitting ? 68.5 : 70, 5.4, 2.8, foot)
    ell(ctx, 38.5, sitting ? 68.5 : 70, 5.4, 2.8, foot)
  } else if (sitting) {
    // 坐姿：大腿水平内收（被椅背遮大半），小腿自然下垂，两只小鞋露出椅底
    rr(ctx, 23.2, 57.5, 7.4, 10.5, 3.4, pants, pantsDark, 1.1)
    rr(ctx, 33.4, 57.5, 7.4, 10.5, 3.4, pantsDark, pantsDark, 1.1)
    ell(ctx, 26.2, 69.4, 5.2, 2.6, shoe)
    ell(ctx, 37.8, 69.4, 5.2, 2.6, shoe)
  } else {
    rr(ctx, 23.2, 58 + Math.max(0, swing), 7.4, 11.5, 3.2, pants, pantsDark, 1.1)
    rr(ctx, 33.4, 58 + Math.max(0, -swing), 7.4, 11.5, 3.2, pantsDark, pantsDark, 1.1)
    ell(ctx, 26, 70 + Math.max(0, swing), 5.8, 2.9, shoe)
    ell(ctx, 38, 70 + Math.max(0, -swing), 5.8, 2.9, shoe)
    ell(ctx, 25, 68.9 + Math.max(0, swing), 2.6, 0.9, 'rgba(255,255,255,0.35)')
    ell(ctx, 37, 68.9 + Math.max(0, -swing), 2.6, 0.9, 'rgba(255,255,255,0.35)')
  }

  // 背影打字时：袖管从肩外侧斜伸向桌面（内半段被躯干遮，外半段形成自然前臂）
  const handBob = (typing || sitting) && (f === 1 || f === 3) ? 0.55 : 0
  if (back && (typing || sitting) && !isAnimal) {
    capsule(ctx, 20.5, 45, 17.8, 40.6 - handBob, 6.2, shirtDark)
    capsule(ctx, 43.5, 45, 46.2, 40.6 + handBob, 6.2, shirt)
  }

  // —— 头部组（含后脑/后摆头发、脖子、躯干之外的头部整体按 headScale 缩放）——
  const headTransform = () => {
    ctx.translate(32, 30)
    ctx.scale(hk, hk)
    ctx.translate(-32, -30)
  }

  // 身体后方的长发垂层（仅非背影，背影在头部组内直接画整片后发改）
  if (!back && !avatar.robot && species === 'human') {
    ctx.save()
    headTransform()
    drawBackLayerHair(ctx, h, hair, hairDark, hairLight)
    ctx.restore()
  }

  // —— 脖子 ——
  if (!isAnimal && species !== 'robot') {
    rr(ctx, 28.6, 36.5, 6.8, 6.5, 2.8, skinShade)
  }

  // —— 躯干 ——
  const torsoY = 39.5
  const torsoH = sitting ? 20 : 21
  if (species === 'robot') {
    rr(ctx, 18, torsoY, 28, torsoH + 0.5, 7, shirt, shirtRim, 1.3)
    rr(ctx, 21, torsoY + 1, 22, 4.5, 2.5, shirtLight)
    if (back) {
      rr(ctx, 25.5, 45, 13, 10, 3, shadeHex(shirt, -16), shirtRim, 1.1)
      rr(ctx, 28.5, 48, 7, 3, 1.5, accent)
    } else {
      rr(ctx, 22, 43, 20, 13, 4, shadeHex(shirt, -14))
      rr(ctx, 26, 44.5, 12, 8, 3, accent, shirtRim, 1.1)
      rr(ctx, 28, 46.3, 8, 3.6, 1.5, shadeHex(accent, 45))
    }
  } else if (species === 'penguin') {
    rr(ctx, 18, torsoY, 28, torsoH + 1, 9, '#2a3550', '#1d263a', 1.2)
    ell(ctx, 32, 49, 8.8, 8.5, '#f7f9fc')
    rr(ctx, 19, torsoY, 26, 3.8, 2, accent)
  } else if (avatar.outfit === 0) {
    // 连帽卫衣
    rr(ctx, 18.5, torsoY, 27, torsoH, 7, shirt, shirtRim, 1.2)
    rr(ctx, 24.8, torsoY - 0.8, 14.4, 4.8, 2.8, shirtDark)
    if (back) {
      curve(ctx, 23, 45, 32, 49.5, 41, 45, shirtDark, 1.5)
      line(ctx, [[32, 49], [32, torsoY + torsoH - 2]], shirtRim, 1.0)
    } else {
      curve(ctx, 28.5, 43.5, 28, 47, 28.5, 48, accent, 1.1)
      curve(ctx, 35.5, 43.5, 36, 47, 35.5, 48, accent, 1.1)
      rr(ctx, 23.5, 52, 17, 4.5, 2.2, shirtDark)
    }
  } else if (avatar.outfit === 1) {
    // 利落衬衫 + 领带
    rr(ctx, 18.5, torsoY, 27, torsoH, 6, shirt, shirtRim, 1.2)
    if (!back) {
      ctx.beginPath()
      ctx.moveTo(25, torsoY); ctx.lineTo(32, 45.5); ctx.lineTo(39, torsoY); ctx.closePath()
      ctx.fillStyle = '#fff7ec'; ctx.fill()
      line(ctx, [[32, 44.5], [32, torsoY + torsoH - 1]], accent, 3.0)
      rr(ctx, 30.2, 40.5, 3.6, 2.8, 1, shadeHex(accent, -20))
    } else {
      curve(ctx, 23, 41, 32, 45.5, 41, 41, shirtDark, 1.4)
      line(ctx, [[32, 45], [32, torsoY + torsoH - 2]], shirtRim, 0.9)
    }
  } else if (avatar.outfit === 2) {
    // 条纹毛衣（前后都有条纹）
    rr(ctx, 18.5, torsoY, 27, torsoH, 7, shirt, shirtRim, 1.2)
    rr(ctx, 19, 48, 26, 3.2, 1.2, accent)
    rr(ctx, 19.5, 54, 25, 2.5, 1.1, shadeHex(accent, -18))
    if (back) rr(ctx, 26, torsoY + 0.4, 12, 2.8, 1.4, shirtLight)
    else rr(ctx, 26.5, torsoY + 0.4, 11, 2.8, 1.4, shirtDark)
  } else if (avatar.outfit === 3) {
    // 机能工装
    rr(ctx, 18.5, torsoY, 27, torsoH, 6, shirt, shirtRim, 1.2)
    if (!back) {
      rr(ctx, 22, 44, 6, 5, 1.2, shirtDark)
      rr(ctx, 36, 44, 6, 5, 1.2, shirtDark)
      line(ctx, [[32, 42], [32, torsoY + torsoH - 1]], accent, 1.4)
      rr(ctx, 25, torsoY, 14, 3.4, 1.5, shirtDark)
    } else {
      rr(ctx, 23, torsoY + 1, 18, 4.5, 2, shirtDark)
      line(ctx, [[32, 45.5], [32, torsoY + torsoH - 1]], shirtRim, 1.2)
    }
  } else {
    // 背带马甲（后背交叉背带很好看）
    rr(ctx, 18.5, torsoY, 27, torsoH, 6, shirt, shirtRim, 1.2)
    if (!back) {
      ctx.beginPath()
      ctx.moveTo(26, torsoY); ctx.lineTo(32, 45); ctx.lineTo(38, torsoY); ctx.closePath()
      ctx.fillStyle = '#f7efe4'; ctx.fill()
      rr(ctx, 22.5, torsoY, 4, 11, 1.5, shirtDark)
      rr(ctx, 37.5, torsoY, 4, 11, 1.5, shirtDark)
      ell(ctx, 24.5, 48, 1.3, 1.3, accent)
      ell(ctx, 39.5, 48, 1.3, 1.3, accent)
    } else {
      line(ctx, [[23, torsoY + 1], [40, torsoY + torsoH - 2]], shirtDark, 3.2)
      line(ctx, [[41, torsoY + 1], [24, torsoY + torsoH - 2]], shirtDark, 3.2)
    }
  }

  // —— 正面/侧面手臂 ——
  if (!back) {
    const handFill = avatar.robot ? shirtLight : skin
    const handRim = avatar.robot ? shirtRim : skinRim
    if (typing) {
      capsule(ctx, 20, 44, 17.5, 53, 6.6, shirtDark, shirtRim)
      capsule(ctx, 44, 44, 46.5, 53, 6.6, shirt, shirtRim)
      capsule(ctx, 17.5, 53, 24, 56.5, 5.4, shirtDark, shirtRim)
      capsule(ctx, 46.5, 53, 40, 56.5, 5.4, shirt, shirtRim)
      ell(ctx, 24.5, 56.5, 3.1, 2.5, handFill, handRim, 0.9)
      ell(ctx, 39.5, 56.5, 3.1, 2.5, handFill, handRim, 0.9)
    } else if (dir === 'left') {
      capsule(ctx, 22, 44, 19 + swing, 55, 6.6, shirtDark, shirtRim)
      ell(ctx, 19 + swing, 56, 3.1, 3, handFill, handRim, 0.9)
    } else if (dir === 'right') {
      capsule(ctx, 42, 44, 45 - swing, 55, 6.6, shirt, shirtRim)
      ell(ctx, 45 - swing, 56, 3.1, 3, handFill, handRim, 0.9)
    } else {
      capsule(ctx, 20, 44, 15.8 - swing, 54.5, 6.6, shirtDark, shirtRim)
      capsule(ctx, 44, 44, 48.2 + swing, 54.5, 6.6, shirt, shirtRim)
      ell(ctx, 15.8 - swing, 55.5, 3.1, 3, handFill, handRim, 0.9)
      ell(ctx, 48.2 + swing, 55.5, 3.1, 3, handFill, handRim, 0.9)
    }
  }

  // 背影打字的手掌在躯干之后画，保证落在桌面键盘两端不被吞掉
  if (back && (typing || sitting) && species !== 'robot' && !isAnimal) {
    ell(ctx, 17.4, 40.0 - handBob, 2.7, 2.25, skin, skinRim, 0.95)
    ell(ctx, 46.6, 40.0 + handBob, 2.7, 2.25, skin, skinRim, 0.95)
  }

  // —— 头部与五官 ——
  ctx.save()
  headTransform()

  if (species === 'robot') {
    line(ctx, [[32, 11], [32, 4.5]], shadeHex(skin, -30), 2.2)
    ell(ctx, 32, 4, 3.2, 3.2, accent, '#3a4152', 1.1)
    ell(ctx, 31, 3, 1, 1, '#ffffff')
    rr(ctx, 14, 20, 4.5, 11, 2.2, shadeHex(skin, -25), '#4c566b', 1.1)
    rr(ctx, 45.5, 20, 4.5, 11, 2.2, shadeHex(skin, -25), '#4c566b', 1.1)
    ell(ctx, 32, 25, 14.6, 14.2, skin, shadeHex(skin, -32), 1.3)
    if (back) {
      line(ctx, [[32, 12.5], [32, 37]], shadeHex(skin, -18), 2.2)
      rr(ctx, 29.8, 19, 4.4, 11, 2, accent, '#4c566b', 0.9)
    } else {
      rr(ctx, 20, 18, 24, 13.5, 5, '#202a3c')
      rr(ctx, 22, 19, 20, 2, 1, '#496081')
      const eyeC = mood === 'error' ? '#ff6b6b' : mood === 'thinking' ? '#ffd166' : accent
      const eyeX = dir === 'left' ? [25, 31] : dir === 'right' ? [33, 39] : [24.5, 36.5]
      for (const ex of eyeX) {
        if (mood === 'happy' || mood === 'celebrate' || mood === 'love') curve(ctx, ex, 25, ex + 2.4, 21.8, ex + 4.8, 25, eyeC, 1.8)
        else if (mood === 'sleep') line(ctx, [[ex, 25], [ex + 4.8, 25]], eyeC, 1.8)
        else if (mood === 'error') { line(ctx, [[ex, 22], [ex + 5, 27]], eyeC, 1.8); line(ctx, [[ex + 5, 22], [ex, 27]], eyeC, 1.8) }
        else rr(ctx, ex, 21.5, 4.8, 3.6, 1.8, eyeC)
      }
    }
  } else if (isAnimal) {
    const fur = species === 'penguin' ? '#2a3550' : skin
    const furDark = shadeHex(fur, -22)
    const furLight = shadeHex(fur, 24)
    const belly = species === 'penguin' || species === 'fox' || species === 'dog' ? '#faf3e6' : furLight
    if (species === 'cat') {
      for (const ex of [20, 44]) {
        ctx.beginPath()
        ctx.moveTo(ex - 4.8, 16); ctx.quadraticCurveTo(ex - 1, 5, ex, 5.5); ctx.quadraticCurveTo(ex + 2, 6, ex + 4.8, 16); ctx.closePath()
        ctx.fillStyle = fur; ctx.fill(); ctx.strokeStyle = furDark; ctx.lineWidth = 1.2; ctx.stroke()
        ctx.beginPath()
        ctx.moveTo(ex - 2.4, 14.5); ctx.lineTo(ex, 8.5); ctx.lineTo(ex + 2.4, 14.5); ctx.closePath()
        ctx.fillStyle = '#f2a8b8'; ctx.fill()
      }
    } else if (species === 'dog') {
      rr(ctx, 13.5, 13, 7.2, 15, 3.5, furDark, shadeHex(furDark, -20), 1.1)
      rr(ctx, 43.3, 13, 7.2, 15, 3.5, furDark, shadeHex(furDark, -20), 1.1)
    } else if (species === 'fox') {
      for (const ex of [20, 44]) {
        ctx.beginPath()
        ctx.moveTo(ex - 5.5, 16); ctx.lineTo(ex - 1, 4.5); ctx.lineTo(ex + 5.5, 15.5); ctx.closePath()
        ctx.fillStyle = fur; ctx.fill(); ctx.strokeStyle = furDark; ctx.lineWidth = 1.2; ctx.stroke()
        ctx.beginPath()
        ctx.moveTo(ex - 2.6, 14); ctx.lineTo(ex - 0.5, 7.5); ctx.lineTo(ex + 2.8, 13.8); ctx.closePath()
        ctx.fillStyle = '#fff3e0'; ctx.fill()
      }
    }
    ell(ctx, 32, 25.5, 14.8, 13.8, fur, furDark, 1.2)
    if (back) {
      ell(ctx, 32, 27, 9.5, 8, furDark)
      if (species === 'penguin') rr(ctx, 26, 17, 12, 3, 1.5, '#425575')
    } else {
      ell(ctx, 32, 28.5, 10.2, 9, belly)
      const exList = dir === 'left' ? [24.5] : dir === 'right' ? [39.5] : [25, 39]
      for (const ex of exList) {
        ell(ctx, ex, 23.5, 2.9, 3.3, eyeColorOrDark(avatar))
        ell(ctx, ex - 0.8, 22.2, 1, 1, '#ffffff')
      }
      if (species === 'penguin') {
        ell(ctx, 32, 28, 4.5, 2.6, '#f59e2d', '#b96e16', 1.0)
      } else {
        ell(ctx, 32, 28.5, 2.4, 1.8, '#3b2b33')
        curve(ctx, 28, 31.5, 32, 35, 36, 31.5, '#8c4c53', 1.4)
        if (species === 'cat') {
          line(ctx, [[17, 28], [22.5, 29]], furDark, 1); line(ctx, [[17, 31], [22.5, 31]], furDark, 1)
          line(ctx, [[41.5, 29], [47, 28]], furDark, 1); line(ctx, [[41.5, 31], [47, 31]], furDark, 1)
        }
      }
      ell(ctx, 22, 28.5, 2.4, 1.5, 'rgba(243,156,156,0.55)')
      ell(ctx, 42, 28.5, 2.4, 1.5, 'rgba(243,156,156,0.55)')
    }
    if (avatar.accessory === 2) drawHeadphones(ctx, accent)
  } else {
    // —— 人类（人森 Mii 风）——
    // 耳朵（正/背/侧通用，放在脸层下面）
    if (dir === 'left') ell(ctx, 46.2, 26.5, 2.5, 3.7, skinShade, skinRim, 0.9)
    else if (dir === 'right') ell(ctx, 17.8, 26.5, 2.5, 3.7, skinShade, skinRim, 0.9)
    else {
      ell(ctx, 32 - faceMetrics(avatar.face ?? 1).rx + 0.8, 26.5, 2.5, 3.7, skin, skinRim, 0.9)
      ell(ctx, 32 + faceMetrics(avatar.face ?? 1).rx - 0.8, 26.5, 2.5, 3.7, skin, skinRim, 0.9)
    }

    const { rx, ry } = faceMetrics(avatar.face ?? 1)
    facePath(ctx, avatar.face ?? 1, 32, 26, rx, ry)
    ctx.fillStyle = skin; ctx.fill()
    ctx.strokeStyle = skinRim; ctx.lineWidth = 1.05; ctx.stroke()

    if (back) {
      drawBackHair(ctx, h, hair, hairLight, hairDark, shirt, shirtDark, accent)
      // 屏幕冷光轮廓（在头顶发丝上一点柔和高光感，干净不生硬）
      curve(ctx, 22, 12.5, 32, 8.5, 42, 12.5, 'rgba(180,220,255,0.45)', 1.5)
    } else {
      drawFrontHair(ctx, h, hair, hairLight, hairDark, shirt, shirtDark, accent, dir)

      const shift = dir === 'left' ? -3.2 : dir === 'right' ? 3.2 : 0
      const es = eyeScaleFactor(avatar.eyeSize ?? 50)
      const eyeY = 24.5 + featureOffset(avatar.eyeY, 0.8)
      const gap = 7.3 + featureOffset(avatar.eyeGap, 0.85)
      const browStyle = avatar.brows ?? 1
      const eyesStyle = avatar.eyes ?? 0
      const mouthStyle = avatar.mouth ?? 0
      const blush = avatar.blush ?? 1
      const browCol = shadeHex(hair, -14)
      const noseCol = shadeHex(skin, -32)

      // 腮红
      if (blush > 0) {
        const bAlpha = blush === 2 ? '88' : blush === 3 ? '6e' : '52'
        const by = eyeY + 5.2
        if (dir === 'down') {
          const rxB = blush === 3 ? 2.3 : 3.0, ryB = blush === 3 ? 2.1 : 1.7
          ell(ctx, 32 - (gap + 0.6), by, rxB, ryB, `#f47c8a${bAlpha}`)
          ell(ctx, 32 + (gap + 0.6), by, rxB, ryB, `#f47c8a${bAlpha}`)
        } else {
          ell(ctx, 32 + shift * 0.8, by, 2.8, 1.7, `#f47c8a${bAlpha}`)
        }
      }

      // 眉毛（画在刘海之上，像 Mii Maker 一样保证清晰可见）
      if (mood !== 'sleep') {
        if (dir === 'down') {
          drawOneBrow(ctx, 32 - gap, eyeY - 7.2, browStyle, browCol, 1)
          drawOneBrow(ctx, 32 + gap, eyeY - 7.2, browStyle, browCol, 1)
        } else {
          drawOneBrow(ctx, 32 + shift, eyeY - 7.0, browStyle, browCol, 0.95, dir === 'left' ? -1 : 1)
        }
      }

      // 眼睛（捏脸眼型直接可见，不被思考状态抹掉）
      const eyeList = dir === 'left' ? [32 + shift + 0.8] : dir === 'right' ? [32 + shift - 0.8] : [32 - gap, 32 + gap]
      for (const ex of eyeList) drawOneEye(ctx, ex, eyeY, eyesStyle, avatar.eyeColor || '#3a3244', es, dir, mood, shadeHex(skin, -12))

      // 鼻子
      drawOneNose(ctx, 32 + shift * (dir === 'down' ? 0 : 1.25), eyeY + 5.8, avatar.nose ?? 0, noseCol, 1)

      const mx = 32 + shift * 0.6
      const my = eyeY + 10.6 + featureOffset(avatar.mouthY, 0.7)
      // 胡子在嘴下画，嘴巴压在上面保持清晰
      drawBeardShape(ctx, mx, my, avatar.beard ?? 0, hair, 1)
      drawOneMouth(ctx, mx, my, mouthStyle, 1, mood)

      // 痣
      const mole = clampIdx(avatar.mole, 3, 0)
      if (mole && dir === 'down') {
        const mPos: [number, number] = mole === 1 ? [32 - gap - 0.5, eyeY + 4.8] : mole === 2 ? [32 + gap + 0.5, eyeY + 4.8] : [mx + 4.4, my - 1.0]
        ell(ctx, mPos[0], mPos[1], 0.68, 0.68, '#4a3535')
      }
    }

    // 配饰（正背都合理的部分：耳机、发夹；眼镜仅正面/侧面）
    const acc = clampIdx(avatar.accessory, 6, 0)
    if (back) {
      if (acc === 2) drawHeadphones(ctx, accent)
      else if (acc === 3) drawBow(ctx, 42.5, 13.5, accent, 0.9)
      else if (acc === 1 || acc === 4 || acc === 5 || acc === 6) {
        // 眼镜镜腿在两侧露出一点，细节真实
        line(ctx, [[17.2, 25], [15.5, 25.5]], '#3d3448', 1.2)
        line(ctx, [[46.8, 25], [48.5, 25.5]], '#3d3448', 1.2)
      }
    } else {
      if (acc === 1 || acc === 4 || acc === 5 || acc === 6) {
        if (dir === 'down') drawGlasses(ctx, acc, accent, 1, 32, eyeCenterForGlasses(avatar))
        else {
          const gx = dir === 'left' ? 23.5 : 34.5
          if (acc === 6) rr(ctx, gx - 4, eyeCenterForGlasses(avatar) - 3, 9, 6.4, 2, '#2b2a38')
          else rr(ctx, gx - 4, eyeCenterForGlasses(avatar) - 3.4, 9, 7, 2, 'rgba(255,255,255,0.28)', '#3d3448', 1.3)
        }
      } else if (acc === 2) drawHeadphones(ctx, accent)
      else if (acc === 3) drawBow(ctx, dir === 'left' ? 23 : 41, 12.8, accent, 0.95)
    }
  }

  ctx.restore() // end headTransform
  ctx.restore()
}

function eyeColorOrDark(a: OfficeAvatar): string {
  return a.eyeColor || '#332b3b'
}

function eyeCenterForGlasses(a: OfficeAvatar): number {
  return 24.5 + featureOffset(a.eyeY, 0.8)
}

const cache = new Map<string, HTMLCanvasElement>()

function avatarKey(a: OfficeAvatar): string {
  return JSON.stringify(a)
}

/** 生成角色位图缓存（用于静态缩略图等少数场景；默认 3× 超采样保证缩小后仍锐利） */
export function getAvatarCanvas(
  avatar: OfficeAvatar,
  dir: SpriteDir = 'down',
  frame = 0,
  mood: SpriteMood = 'idle',
  sitting = false,
  dpr: number = AVATAR_DPR,
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const key = `${avatarKey(avatar)}|${dir}|${frame & 3}|${mood}|${sitting ? 1 : 0}|${dpr}`
  const hit = cache.get(key)
  if (hit) return hit
  const c = document.createElement('canvas')
  c.width = Math.round(AVATAR_W * dpr)
  c.height = Math.round(AVATAR_H * dpr)
  const ctx = c.getContext('2d')
  if (ctx) {
    ctx.scale(dpr, dpr)
    drawAvatar(ctx, avatar, dir, frame, mood, sitting)
  }
  if (cache.size > 400) cache.clear()
  cache.set(key, c)
  return c
}

/** 直接在目标上下文矢量绘制角色：无位图缩放损耗，边缘和五官始终锐利 */
export function drawAvatarHd(
  ctx: Ctx,
  avatar: OfficeAvatar,
  dir: SpriteDir,
  frame: number,
  mood: SpriteMood,
  sitting: boolean,
  x: number,
  y: number,
  w: number,
  h: number,
): boolean {
  if (!(w > 0 && h > 0)) return false
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(w / AVATAR_W, h / AVATAR_H)
  drawAvatar(ctx, avatar, dir, frame, mood, sitting)
  ctx.restore()
  return true
}

/** 画“无此部件”占位圈（虚线圈 + 斜杠，用于缩略图宫格的「无」选项） */
function drawNoneIcon(ctx: Ctx) {
  ctx.save()
  ctx.strokeStyle = '#b7b0bc'
  ctx.lineWidth = 2
  ctx.setLineDash([3.5, 3])
  ctx.beginPath(); ctx.arc(32, 32, 15, 0, Math.PI * 2); ctx.stroke()
  ctx.setLineDash([])
  ctx.beginPath(); ctx.moveTo(21.5, 42.5); ctx.lineTo(42.5, 21.5); ctx.stroke()
  ctx.restore()
}

/**
 * 捏脸宫格缩略图：在 size×size 逻辑正方形内绘制某个部件选项（调用方先设好 DPR 变换）。
 */
export function drawFeatureIcon(
  ctx: Ctx,
  avatar: OfficeAvatar,
  part: FacePartKind,
  value: number,
  x: number,
  y: number,
  size: number,
): void {
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(size / 64, size / 64)
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'

  const skin = avatar.skin || '#f3cdb0'
  const skinRim = shadeHex(skin, -34)
  const hair = avatar.hairColor || '#3b2f35'

  if (part === 'face') {
    const { rx, ry } = faceMetrics(value)
    const k = 1.48
    facePath(ctx, value, 32, 32, rx * k, ry * k)
    ctx.fillStyle = skin; ctx.fill()
    ctx.strokeStyle = skinRim; ctx.lineWidth = 1.4; ctx.stroke()
    if ((avatar.blush ?? 1) > 0) {
      ell(ctx, 32 - 19, 36, 4.2, 2.6, 'rgba(244,124,138,0.45)')
      ell(ctx, 32 + 19, 36, 4.2, 2.6, 'rgba(244,124,138,0.45)')
    }
  } else if (part === 'hair') {
    // 用完整头部组画发型小头像（只画到下巴/脖子，不带衣服，聚焦发型轮廓）
    ctx.save()
    ctx.translate(32, 30)
    ctx.scale(1.42, 1.42)
    ctx.translate(-32, -25)
    ell(ctx, 17.8, 26.5, 2.4, 3.5, skin, skinRim, 0.9)
    ell(ctx, 46.2, 26.5, 2.4, 3.5, skin, skinRim, 0.9)
    const m = faceMetrics(avatar.face ?? 1)
    facePath(ctx, avatar.face ?? 1, 32, 26, m.rx, m.ry)
    ctx.fillStyle = skin; ctx.fill(); ctx.strokeStyle = skinRim; ctx.lineWidth = 1.0; ctx.stroke()
    if (value === 5) {
      // 帽款也给一点后脑头发层次
      ell(ctx, 32, 24, 14.5, 13, avatar.hairColor || '#3b2f35')
    }
    drawFrontHair(ctx, value, hair, shadeHex(hair, 34), shadeHex(hair, -20), avatar.shirt || '#5b8def', shadeHex(avatar.shirt || '#5b8def', -26), avatar.accent || '#ffd166', 'down')
    // 两颗小豆豆眼辅助看发型比例
    ell(ctx, 25, 27, 1.5, 1.9, '#3a3244')
    ell(ctx, 39, 27, 1.5, 1.9, '#3a3244')
    drawOneMouth(ctx, 32, 32, avatar.mouth ?? 0, 0.8, 'idle')
    ctx.restore()
  } else if (part === 'brows') {
    ctx.save()
    ctx.translate(32, 32); ctx.scale(2.4, 2.4); ctx.translate(-32, -32)
    drawOneBrow(ctx, 25, 32, value, shadeHex(hair, -10), 1, -1)
    drawOneBrow(ctx, 39, 32, value, shadeHex(hair, -10), 1, 1)
    ctx.restore()
  } else if (part === 'eyes') {
    const lid = shadeHex(skin, -12)
    ctx.save()
    ctx.translate(32, 32); ctx.scale(2.25, 2.25); ctx.translate(-32, -32)
    drawOneEye(ctx, 25.5, 32, value, avatar.eyeColor || '#3a3244', 1.2, 'down', 'idle', lid)
    drawOneEye(ctx, 38.5, 32, value, avatar.eyeColor || '#3a3244', 1.2, 'down', 'idle', lid)
    ctx.restore()
  } else if (part === 'nose') {
    if (clampIdx(value, 7, 0) === 6) drawNoneIcon(ctx)
    else {
      ctx.save()
      ctx.translate(32, 32); ctx.scale(6.2, 6.2)
      drawOneNose(ctx, 0, 0, value, shadeHex(skin, -32), 1)
      ctx.restore()
    }
  } else if (part === 'mouth') {
    ctx.save()
    ctx.translate(32, 31); ctx.scale(2.85, 2.85)
    drawOneMouth(ctx, 0, 0, value, 1, 'idle')
    ctx.restore()
  } else if (part === 'blush') {
    if (clampIdx(value, 3, 0) === 0) drawNoneIcon(ctx)
    else {
      facePath(ctx, 1, 32, 32, 27, 23)
      ctx.fillStyle = 'rgba(243,205,176,0.35)'; ctx.fill()
      const a = value === 2 ? '99' : value === 3 ? '80' : '60'
      ell(ctx, 18, 33, value === 3 ? 4.2 : 5.6, value === 3 ? 4.0 : 3.2, `#f47c8a${a}`)
      ell(ctx, 46, 33, value === 3 ? 4.2 : 5.6, value === 3 ? 4.0 : 3.2, `#f47c8a${a}`)
    }
  } else if (part === 'beard') {
    if (clampIdx(value, 4, 0) === 0) drawNoneIcon(ctx)
    else {
      ctx.save()
      ctx.translate(32, 27)
      ctx.scale(2.55, 2.55)
      drawBeardShape(ctx, 0, 0, value, hair, 1)
      drawOneMouth(ctx, 0, 0, 0, 0.85, 'idle')
      ctx.restore()
    }
  } else if (part === 'mole') {
    if (clampIdx(value, 3, 0) === 0) drawNoneIcon(ctx)
    else {
      ell(ctx, 32, 32, 27, 23, 'rgba(243,205,176,0.35)', 'rgba(120,95,85,0.25)', 1)
      const px = value === 1 ? 16 : value === 2 ? 48 : 42
      const py = value === 3 ? 35 : 32
      ell(ctx, px, py, 2.6, 2.6, '#4a3535')
    }
  } else if (part === 'accessory') {
    const a = clampIdx(value, 6, 0)
    if (a === 0) drawNoneIcon(ctx)
    else if (a === 1 || a === 4 || a === 5 || a === 6) drawGlasses(ctx, a, avatar.accent || '#ffd166', 1.9, 32, 32)
    else if (a === 2) {
      ctx.save(); ctx.translate(0, 8); ctx.scale(1.12, 1.12); ctx.translate(-3.4, 0); drawHeadphones(ctx, avatar.accent || '#ffd166', 0); ctx.restore()
    } else if (a === 3) drawBow(ctx, 32, 32, avatar.accent || '#ffd166', 3.1)
  }

  ctx.restore()
}
