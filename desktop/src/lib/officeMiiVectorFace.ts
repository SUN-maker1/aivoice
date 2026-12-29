// 人森/动森风自然人类矢量五官：画在 Mask 网格精确 UV 投影画布上（flipY=false，横纵等比）。
// 只保留正常人类五官（眼白+彩瞳+上睫毛、自然鼻形、人类唇形）；不依赖第三方 BNTX 五官 PNG 与 3D 鼻网格。
import type { OfficeAvatar } from './officeTypes'
import { clampIdx, mapRange, normalizeOfficeAvatar } from './officeAvatarParts'
import type { SpriteMood } from './officeSprites'

type Ctx = CanvasRenderingContext2D

function hexToRgb(hex: string): [number, number, number] {
  const s = String(hex || '#888888').replace('#', '')
  const full = s.length === 3 ? s.split('').map((c) => c + c).join('') : s.padEnd(6, '8')
  const n = parseInt(full, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function shade(hex: string, delta: number): string {
  const [r, g, b] = hexToRgb(hex)
  const cl = (v: number) => Math.max(0, Math.min(255, Math.round(v)))
  return `rgb(${cl(r + delta)},${cl(g + delta)},${cl(b + delta)})`
}

function rgba(hex: string, a: number): string {
  const [r, g, b] = hexToRgb(hex)
  return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, a))})`
}

/** 变宽度二次贝塞尔笔画（cy 为控制点；曲线中点 = 0.25*y0 + 0.5*cy + 0.25*y1） */
function tapered(ctx: Ctx, x0: number, y0: number, cx: number, cy: number, x1: number, y1: number, w0: number, wMid: number, w1: number, color: string) {
  const N = 20
  const left: Array<[number, number]> = []
  const right: Array<[number, number]> = []
  for (let i = 0; i <= N; i++) {
    const t = i / N, mt = 1 - t
    const px = mt * mt * x0 + 2 * mt * t * cx + t * t * x1
    const py = mt * mt * y0 + 2 * mt * t * cy + t * t * y1
    const dx = 2 * mt * (cx - x0) + 2 * t * (x1 - cx)
    const dy = 2 * mt * (cy - y0) + 2 * t * (y1 - cy)
    const len = Math.hypot(dx, dy) || 1
    const nx = -dy / len, ny = dx / len
    const w = (mt * mt * w0 + 2 * mt * t * wMid + t * t * w1) / 2
    left.push([px + nx * w, py + ny * w])
    right.push([px - nx * w, py - ny * w])
  }
  ctx.beginPath()
  ctx.moveTo(left[0]![0], left[0]![1])
  for (let i = 1; i < left.length; i++) ctx.lineTo(left[i]![0], left[i]![1])
  for (let i = right.length - 1; i >= 0; i--) ctx.lineTo(right[i]![0], right[i]![1])
  ctx.closePath()
  ctx.fillStyle = color
  ctx.fill()
}

function ell(ctx: Ctx, x: number, y: number, rx: number, ry: number, fill?: string | CanvasGradient, stroke?: string, lw = 1) {
  ctx.beginPath()
  ctx.ellipse(x, y, Math.max(0.1, rx), Math.max(0.1, ry), 0, 0, Math.PI * 2)
  if (fill) { ctx.fillStyle = fill; ctx.fill() }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke() }
}

export interface FaceLayout {
  eyeDx: number
  eyeCy: number
  browCy: number
  noseCy: number
  mouthCy: number
  scale: number
}

export const DEFAULT_LAYOUT: FaceLayout = {
  eyeDx: 83, eyeCy: 292, browCy: 232, noseCy: 330, mouthCy: 404, scale: 1,
}

export function computeFaceLayout(_noseY: number, headHalfW: number, headScale: number): FaceLayout {
  const unitPx = 598.7
  const headWScale = headHalfW / 0.2625
  const eyeDx = 0.139 * headWScale * unitPx
  const eyeCy = 344.82 - 0.088 * unitPx
  const noseCy = 330
  const browCy = eyeCy - 0.10 * unitPx
  const mouthCy = noseCy + 0.124 * unitPx
  return { eyeDx, eyeCy, browCy, noseCy, mouthCy, scale: headScale }
}

export type EyeKind = 'round' | 'almond' | 'cat' | 'droop' | 'happyArc' | 'sleep'

interface EyeSpec { kind: EyeKind; rx: number; ry: number; lash?: boolean }

// 12 款自然人类眼型（全部为正常睁眼或人类笑眼，无豆豆眼/死鱼半阖/永久闭眼线）
const EYE_SPECS: EyeSpec[] = [
  { kind: 'round', rx: 33, ry: 32 },               // 0 温柔圆瞳（默认）
  { kind: 'almond', rx: 35, ry: 29, lash: true },   // 1 柔和杏眼
  { kind: 'round', rx: 38, ry: 36 },                // 2 圆润大眼
  { kind: 'round', rx: 30, ry: 29 },                // 3 清澈圆眼（稍小自然）
  { kind: 'round', rx: 35, ry: 34, lash: true },    // 4 元气圆眸
  { kind: 'round', rx: 32, ry: 35 },                // 5 小鹿圆眼
  { kind: 'cat', rx: 35, ry: 26 },                  // 6 微挑长眸（丹凤微挑，无夸张睫毛尾）
  { kind: 'cat', rx: 36, ry: 28, lash: true },      // 7 微翘猫眼（人类猫眼妆眼线）
  { kind: 'almond', rx: 37, ry: 25 },               // 8 纤细长眼
  { kind: 'droop', rx: 34, ry: 31 },                // 9 无辜垂眼（外眼角微垂的开阔圆眼）
  { kind: 'happyArc', rx: 31, ry: 26 },             // 10 弯月笑眼（开心 ^^ 眼）
  { kind: 'almond', rx: 34, ry: 31, lash: true },   // 11 灵动圆杏
]

export const EYE_STYLE_COUNT = EYE_SPECS.length

// 上眼眶轮廓曲线：睫毛线直接沿这条完全相同的路径描边，杜绝眼眶外白边
function traceEyeTopCurve(ctx: Ctx, kind: EyeKind, rx: number, ry: number, outerSign: number): void {
  const xi = -outerSign * rx, xo = outerSign * rx
  if (kind === 'almond' || kind === 'cat') {
    const yo = kind === 'cat' ? -ry * 0.2 : 0
    ctx.moveTo(xi, 2)
    ctx.bezierCurveTo(-outerSign * rx * 0.52, -ry * 1.2, outerSign * rx * 0.48, -ry * 1.24, xo, yo)
  } else {
    const k = 0.5522848
    ctx.moveTo(-rx, 0)
    ctx.bezierCurveTo(-rx, -ry * k, -rx * k, -ry, 0, -ry)
    ctx.bezierCurveTo(rx * k, -ry, rx, -ry * k, rx, 0)
  }
}

function traceEyeOutline(ctx: Ctx, kind: EyeKind, rx: number, ry: number, outerSign: number) {
  ctx.beginPath()
  const xi = -outerSign * rx, xo = outerSign * rx
  if (kind === 'almond' || kind === 'cat') {
    const yo = kind === 'cat' ? -ry * 0.2 : 0
    ctx.moveTo(xi, 2)
    ctx.bezierCurveTo(-outerSign * rx * 0.52, -ry * 1.2, outerSign * rx * 0.48, -ry * 1.24, xo, yo)
    ctx.bezierCurveTo(outerSign * rx * 0.48, ry * 1.12, -outerSign * rx * 0.5, ry * 1.08, xi, 2)
  } else {
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2)
  }
  ctx.closePath()
}

/** 单只眼睛绘制：outerSign = -1 画面左眼（外侧在 -x），+1 画面右眼（外侧在 +x） */
export function drawEyeVector(ctx: Ctx, spec: EyeSpec, cx: number, cy: number, outerSign: number, a: OfficeAvatar, tiltDeg = 0, k = 1) {
  const rx = spec.rx * k, ry = spec.ry * k
  const ink = '#261b24'
  const eyeColor = a.eyeColor || '#4d3222'
  ctx.save()
  ctx.translate(cx, cy)
  ctx.rotate((tiltDeg * Math.PI) / 180)
  if (spec.kind === 'droop') ctx.rotate((-outerSign * 6.2 * Math.PI) / 180)

  if (spec.kind === 'sleep') {
    ctx.beginPath()
    ctx.moveTo(-rx * 0.88, -ry * 0.12)
    ctx.quadraticCurveTo(0, ry * 0.85, rx * 0.88, -ry * 0.12)
    ctx.strokeStyle = ink; ctx.lineWidth = 4.4 * k; ctx.lineCap = 'round'; ctx.stroke()
    ctx.restore(); return
  }
  if (spec.kind === 'happyArc') {
    ctx.beginPath()
    ctx.moveTo(-rx * 0.92, ry * 0.32)
    ctx.quadraticCurveTo(0, -ry * 1.62, rx * 0.92, ry * 0.32)
    ctx.strokeStyle = ink; ctx.lineWidth = 4.8 * k; ctx.lineCap = 'round'; ctx.stroke()
    ctx.restore(); return
  }

  // 白眼球底
  ctx.save()
  traceEyeOutline(ctx, spec.kind, rx, ry, outerSign)
  ctx.fillStyle = '#ffffff'
  ctx.fill()
  ctx.clip()

  // 大深虹膜（顶部直抵睫毛下沿，白眼球只露外下侧月牙，不形成头顶白圈）
  const irx = rx * 0.84, iry = ry * 0.97
  const ix = outerSign * -rx * 0.04
  const iy = -ry * 0.03
  const g = ctx.createRadialGradient(ix, iy - iry * 0.4, iry * 0.12, ix, iy, iry)
  g.addColorStop(0, shade(eyeColor, 18))
  g.addColorStop(0.62, eyeColor)
  g.addColorStop(1, shade(eyeColor, 26))
  ctx.beginPath(); ctx.ellipse(ix, iy, irx, iry, 0, 0, Math.PI * 2)
  ctx.fillStyle = g; ctx.fill()

  ell(ctx, ix, iy + iry * 0.04, irx * 0.62, iry * 0.62, '#1d1420')
  ctx.beginPath()
  ctx.ellipse(ix, iy, irx * 0.84, iry * 0.86, 0, Math.PI * 0.2, Math.PI * 0.8)
  ctx.strokeStyle = rgba(eyeColor, 0.38)
  ctx.lineWidth = iry * 0.16
  ctx.stroke()

  ell(ctx, ix - irx * 0.34, iy - iry * 0.38, irx * 0.26, iry * 0.24, '#ffffff')
  ell(ctx, ix + irx * 0.32, iy + iry * 0.34, irx * 0.12, iry * 0.12, 'rgba(255,255,255,0.9)')
  ctx.restore()

  // 上睫毛线：严格沿上眼眶轮廓路径描边（不会切进瞳孔也不会露白边）
  ctx.beginPath()
  traceEyeTopCurve(ctx, spec.kind, rx, ry, outerSign)
  ctx.strokeStyle = ink
  ctx.lineWidth = (spec.kind === 'cat' ? 4.9 : spec.kind === 'almond' ? 4.4 : 4.3) * k
  ctx.lineCap = 'round'
  ctx.stroke()

  if (spec.lash) {
    const ox = outerSign * rx
    const oy = spec.kind === 'cat' ? -ry * 0.2 : 0
    ctx.beginPath()
    ctx.moveTo(ox * 0.9, oy - ry * 0.32)
    ctx.quadraticCurveTo(ox * 1.08, oy - ry * 0.72, ox + outerSign * 6.5, oy - ry * 0.85)
    ctx.strokeStyle = ink; ctx.lineWidth = 3.4 * k; ctx.lineCap = 'round'; ctx.stroke()
  }

  ctx.restore()
}

interface BrowSpec { arch: number; tilt: number; thick: number; len: number }
// 10 款自然人类眉形（剔除八字哭眉、过陡高挑眉与细弱近似重复款）
const BROW_SPECS: BrowSpec[] = [
  { arch: 0.32, tilt: -0.04, thick: 9.5, len: 66 }, // 0 自然柔眉
  { arch: 0.5, tilt: 0.02, thick: 8.5, len: 66 },   // 1 柔和弯眉
  { arch: 0.22, tilt: 0.07, thick: 10, len: 70 },   // 2 英气平眉
  { arch: 0.36, tilt: -0.06, thick: 6.5, len: 68 }, // 3 纤细柳眉
  { arch: 0.28, tilt: 0.04, thick: 11, len: 70 },   // 4 英挺浓眉
  { arch: 0.2, tilt: -0.02, thick: 9, len: 72 },    // 5 平直长眉
  { arch: 0.44, tilt: -0.08, thick: 8.5, len: 58 }, // 6 圆润短眉
  { arch: 0.2, tilt: 0.11, thick: 9.5, len: 68 },   // 7 微挑眉
  { arch: 0.48, tilt: -0.02, thick: 8.5, len: 62 }, // 8 圆拱眉
  { arch: 0.34, tilt: 0.12, thick: 10, len: 70 },   // 9 利落扬眉
]
export const BROW_STYLE_COUNT = BROW_SPECS.length

function browThickK(a: OfficeAvatar): number {
  return mapRange(a.browThick, 0.78, 1.25, 1)
}

function drawBrowVector(ctx: Ctx, idx: number, bx: number, by: number, side: -1 | 1, a: OfficeAvatar, tiltExtra = 0, k = 1) {
  const s = BROW_SPECS[clampIdx(idx, BROW_SPECS.length - 1, 0)]!
  const col = a.browColor || shade(a.hairColor || '#402010', 14)
  const half = s.len * 0.5 * k
  const xOuter = bx + side * half
  const xInner = bx - side * half
  const yOuter = by - s.tilt * 40 * k - tiltExtra * 0.35
  const yInner = by + s.tilt * 16 * k + tiltExtra * 0.35
  const cx = (xOuter + xInner) / 2
  const targetArchY = by - s.arch * 15 * k - tiltExtra * 0.2
  const cy = 2 * targetArchY - (yOuter + yInner) * 0.5
  tapered(ctx, xOuter, yOuter, cx, cy, xInner, yInner, 0.34 * s.thick * k, s.thick * browThickK(a) * k, 0.2 * s.thick * k, col)
}

type NoseKind = 'hook' | 'dot' | 'curve' | 'bridge' | 'button' | 'softShadow' | 'softCurve' | 'none'
// 8 款不同自然鼻形（不再用同款缩放好几种充数，也不用 L 字几何折角）
const NOSE_SPECS: Array<{ kind: NoseKind }> = [
  { kind: 'hook' },       // 0 自然小弯鼻
  { kind: 'dot' },        // 1 圆鼻点
  { kind: 'curve' },      // 2 柔弧小鼻
  { kind: 'bridge' },     // 3 秀挺鼻线
  { kind: 'button' },     // 4 圆翘小鼻
  { kind: 'softShadow' }, // 5 柔影鼻头
  { kind: 'softCurve' },  // 6 淡柔小弧
  { kind: 'none' },       // 7 清爽无鼻
]
export const NOSE_STYLE_COUNT = NOSE_SPECS.length

function drawNoseVector(ctx: Ctx, idx: number, cx: number, cy: number, sizeK: number, scale = 1) {
  const s = NOSE_SPECS[clampIdx(idx, NOSE_SPECS.length - 1, 0)]!
  if (s.kind === 'none') return
  const col = '#7b5849'
  ctx.save()
  ctx.translate(cx, cy)
  const sc = sizeK * scale * 1.2
  ctx.scale(sc, sc)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = col
  if (s.kind === 'hook') {
    ctx.lineWidth = 2.5
    ctx.beginPath(); ctx.moveTo(1, -8); ctx.bezierCurveTo(-2.5, -4, -6, 1.5, -3, 4.8); ctx.quadraticCurveTo(0.2, 7.2, 4.8, 4); ctx.stroke()
  } else if (s.kind === 'dot') {
    ell(ctx, 0, 0, 4.2, 3.4, '#856050')
  } else if (s.kind === 'curve') {
    ctx.lineWidth = 2.4
    ctx.beginPath(); ctx.moveTo(-6.5, -1); ctx.quadraticCurveTo(0, 6.2, 6.5, -1); ctx.stroke()
  } else if (s.kind === 'bridge') {
    ctx.lineWidth = 2.3
    ctx.beginPath(); ctx.moveTo(1.8, -10.5); ctx.bezierCurveTo(-2.2, -4.5, -5, 1.5, -2.2, 4.6); ctx.quadraticCurveTo(0.4, 6.4, 4.5, 4.2); ctx.stroke()
  } else if (s.kind === 'button') {
    ctx.lineWidth = 2.5
    ctx.beginPath(); ctx.moveTo(-5.5, -1.5); ctx.quadraticCurveTo(-1.2, 6.2, 5.5, 1.6); ctx.stroke()
  } else if (s.kind === 'softShadow') {
    ell(ctx, 0, 1.5, 6.4, 4.0, 'rgba(196,120,90,0.24)')
    ctx.lineWidth = 2.1
    ctx.beginPath(); ctx.moveTo(-3.6, 2.6); ctx.quadraticCurveTo(0, 5.8, 3.6, 2.6); ctx.stroke()
  } else if (s.kind === 'softCurve') {
    ctx.strokeStyle = 'rgba(123,88,73,0.72)'; ctx.lineWidth = 2.2
    ctx.beginPath(); ctx.moveTo(-5.5, 0); ctx.quadraticCurveTo(0, 5, 5.5, 0); ctx.stroke()
  }
  ctx.restore()
}

type MouthKind = 'smile' | 'open' | 'teeth' | 'lips' | 'softLips' | 'line' | 'o' | 'smirk' | 'softSmile' | 'naturalLip'
// 12 款正常人类嘴型（无猫嘴 ω、红心嘟嘴、波浪线、獠牙楔块）
const MOUTH_SPECS: Array<{ kind: MouthKind; w: number; h: number }> = [
  { kind: 'smile', w: 42, h: 11 },      // 0 温柔微笑
  { kind: 'smile', w: 30, h: 8 },       // 1 腼腆浅笑
  { kind: 'open', w: 40, h: 28 },       // 2 开心笑
  { kind: 'open', w: 50, h: 38 },       // 3 开怀大笑
  { kind: 'teeth', w: 46, h: 18 },      // 4 露齿笑
  { kind: 'lips', w: 34, h: 18 },       // 5 樱桃红唇
  { kind: 'softLips', w: 30, h: 13 },   // 6 淡彩薄唇
  { kind: 'line', w: 32, h: 3 },        // 7 平静唇线
  { kind: 'o', w: 18, h: 22 },          // 8 小圆开口
  { kind: 'smirk', w: 36, h: 11 },      // 9 歪嘴浅笑
  { kind: 'softSmile', w: 38, h: 10 },  // 10 抿嘴微笑
  { kind: 'naturalLip', w: 34, h: 14 }, // 11 自然唇形
]
export const MOUTH_STYLE_COUNT = MOUTH_SPECS.length

function traceOpenMouth(ctx: Ctx, w: number, h: number) {
  ctx.beginPath()
  ctx.moveTo(-w / 2, -h * 0.28)
  ctx.quadraticCurveTo(0, -h * 0.46, w / 2, -h * 0.28)
  ctx.bezierCurveTo(w * 0.56, h * 0.4, w * 0.32, h * 0.6, 0, h * 0.6)
  ctx.bezierCurveTo(-w * 0.32, h * 0.6, -w * 0.56, h * 0.4, -w / 2, -h * 0.28)
  ctx.closePath()
}

function traceLipShape(ctx: Ctx, w: number, h: number) {
  ctx.beginPath()
  ctx.moveTo(-w / 2, 0)
  ctx.quadraticCurveTo(-w * 0.22, -h * 0.82, 0, -h * 0.34)
  ctx.quadraticCurveTo(w * 0.22, -h * 0.82, w / 2, 0)
  ctx.quadraticCurveTo(0, h * 0.92, -w / 2, 0)
  ctx.closePath()
}

function drawMouthVector(ctx: Ctx, idx: number, cx: number, cy: number, a: OfficeAvatar, k = 1, overrideKind?: MouthKind, overrideW?: number, overrideH?: number) {
  const s = MOUTH_SPECS[clampIdx(idx, MOUTH_SPECS.length - 1, 0)]!
  const kind = overrideKind || s.kind
  const w = (overrideW ?? s.w) * mapRange(a.mouthW, 0.84, 1.18, 1) * k
  const h = (overrideH ?? s.h) * mapRange(a.mouthH, 0.85, 1.18, 1) * k
  const lineCol = '#5a3b3b'
  const lipCol = a.mouthColor || '#c05a4e'

  ctx.save()
  ctx.translate(cx, cy)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  if (kind === 'smile') {
    // 向下弯的微笑弧：中点目标 +0.55h，控制点取 2*0.55h - (-0.35h) = 1.45h
    tapered(ctx, -w / 2, -h * 0.35, 0, h * 1.45, w / 2, -h * 0.35, 2.0, 4.6, 2.0, lineCol)
  } else if (kind === 'line') {
    tapered(ctx, -w / 2, 0, 0, h * 0.5, w / 2, 0, 1.8, 3.8, 1.8, lineCol)
  } else if (kind === 'smirk') {
    tapered(ctx, -w / 2, -h * 0.1, -w * 0.05, h * 1.3, w / 2, -h * 0.85, 1.8, 4.0, 1.8, lineCol)
  } else if (kind === 'softSmile') {
    ctx.globalAlpha = 0.22
    ell(ctx, 0, h * 0.42, w * 0.34, h * 0.38, lipCol)
    ctx.globalAlpha = 1
    tapered(ctx, -w / 2, -h * 0.25, 0, h * 1.4, w / 2, -h * 0.25, 1.8, 4.0, 1.8, lineCol)
  } else if (kind === 'lips' || kind === 'softLips') {
    if (kind === 'softLips') ctx.globalAlpha = 0.78
    traceLipShape(ctx, w, h)
    ctx.fillStyle = lipCol
    ctx.fill()
    ctx.strokeStyle = rgba('#6b2f36', 0.3); ctx.lineWidth = 1.1; ctx.stroke()
    tapered(ctx, -w * 0.38, 0.5, 0, 1.8, w * 0.38, 0.5, 0.8, 1.8, 0.8, rgba('#5a2830', 0.55))
    ell(ctx, 0, h * 0.3, w * 0.2, h * 0.12, 'rgba(255,255,255,0.28)')
    ctx.globalAlpha = 1
  } else if (kind === 'naturalLip') {
    traceLipShape(ctx, w, h)
    ctx.fillStyle = rgba(lipCol, 0.16)
    ctx.fill()
    ctx.strokeStyle = rgba(lipCol, 0.62); ctx.lineWidth = 1.6; ctx.stroke()
    ctx.beginPath(); ctx.moveTo(-w * 0.42, 0.6); ctx.quadraticCurveTo(0, h * 0.14, w * 0.42, 0.6)
    ctx.strokeStyle = rgba('#6b3535', 0.5); ctx.lineWidth = 1.5; ctx.stroke()
  } else if (kind === 'o') {
    ell(ctx, 0, 0, w / 2, h / 2, '#8a3b44', lineCol, 2.0)
    ell(ctx, 0, -h * 0.14, w * 0.34, h * 0.2, 'rgba(70,20,30,0.28)')
  } else if (kind === 'teeth') {
    // 圆润自然上齿笑带（非尖三角獠牙）
    ctx.beginPath()
    ctx.moveTo(-w / 2, -h * 0.26)
    ctx.quadraticCurveTo(0, -h * 0.5, w / 2, -h * 0.26)
    ctx.bezierCurveTo(w * 0.36, h * 0.44, w * 0.2, h * 0.52, 0, h * 0.52)
    ctx.bezierCurveTo(-w * 0.2, h * 0.52, -w * 0.36, h * 0.44, -w / 2, -h * 0.26)
    ctx.closePath()
    ctx.fillStyle = '#ffffff'
    ctx.fill()
    ctx.strokeStyle = '#7d4b48'; ctx.lineWidth = 2.2; ctx.stroke()
  } else if (kind === 'open') {
    // 口腔底 → clip 内画白齿和粉舌（不给舌头描黑圈）→ restore 后重新建路径只描外唇轮廓
    traceOpenMouth(ctx, w, h)
    ctx.fillStyle = '#7d343d'
    ctx.fill()
    ctx.save()
    traceOpenMouth(ctx, w, h)
    ctx.clip()
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.moveTo(-w, -h)
    ctx.lineTo(w, -h)
    ctx.lineTo(w, -h * 0.04)
    ctx.quadraticCurveTo(0, -h * 0.22, -w, -h * 0.04)
    ctx.closePath()
    ctx.fill()
    ell(ctx, 0, h * 0.38, w * 0.3, h * 0.2, '#e78c92')
    ctx.restore()

    traceOpenMouth(ctx, w, h)
    ctx.strokeStyle = lineCol
    ctx.lineWidth = 2.4
    ctx.stroke()
  }

  ctx.restore()
}

function drawBlushVector(ctx: Ctx, a: OfficeAvatar, x: number, y: number, extraK = 1) {
  const style = a.blush ?? 1
  const rx = (style === 2 ? 17 : 18) * mapRange(a.blushSize, 0.78, 1.26, 1)
  const ry = (style === 2 ? 11 : 10) * mapRange(a.blushSize, 0.78, 1.26, 1)
  const alphaBase = (style === 2 ? 0.42 : style === 3 ? 0.38 : 0.26) * mapRange(a.blushAmt, 0.45, 1.5, 1) * extraK
  const bc = a.blushColor || '#ff8fa3'
  ctx.save()
  ctx.translate(x, y)
  if (style === 3) ctx.rotate(-0.18)
  ctx.scale(rx, ry)
  const g = ctx.createRadialGradient(0, 0, 0.05, 0, 0, 1)
  g.addColorStop(0, rgba(bc, Math.min(0.85, alphaBase * 1.5)))
  g.addColorStop(0.55, rgba(bc, Math.min(0.6, alphaBase)))
  g.addColorStop(1, rgba(bc, 0))
  ctx.fillStyle = g
  ctx.beginPath(); ctx.arc(0, 0, 1, 0, Math.PI * 2); ctx.fill()
  ctx.restore()
}

function drawMoleVector(ctx: Ctx, a: OfficeAvatar, cx: number, cy: number, scale: number) {
  if ((a.mole ?? 0) <= 0) return
  const mxPos = mapRange(a.moleX, -1.1, 1.1, 0.45)
  const myPos = mapRange(a.moleY, -1, 1, 0)
  const side = mxPos < 0 ? -1 : 1
  const bx = cx + side * (66 + Math.abs(mxPos) * 22) * scale
  const by = cy + 28 * scale + myPos * 20 * scale
  ctx.fillStyle = '#5a3d3b'
  const pts = a.mole === 2 ? [[6, 3]] : a.mole === 3 ? [[-22, -2]] : [[0, 0]]
  for (const [ox, oy] of pts) {
    ctx.beginPath(); ctx.arc(bx + ox! * scale, by + oy! * scale, 2.1 * scale, 0, Math.PI * 2); ctx.fill()
  }
}

export function composeVectorMiiFace(ctx: Ctx, input: Partial<OfficeAvatar>, mood: SpriteMood = 'idle', size = 600, layout?: FaceLayout): void {
  const a = normalizeOfficeAvatar(input)
  const L = layout || DEFAULT_LAYOUT
  const s = (size / 600)
  ctx.save()
  ctx.setTransform(s, 0, 0, s, 0, 0)
  ctx.clearRect(0, 0, 600, 600)
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'

  const k = L.scale
  const eyeSizeK = mapRange(a.eyeSize, 0.8, 1.22, 1) * k
  const eyeAspK = mapRange(a.eyeAspect, 0.88, 1.12, 1)
  const eyeGapK = mapRange(a.eyeGap, 0.84, 1.2, 1)
  const eyeYShift = ((a.eyeY ?? 50) - 50) / 50 * 14 * k
  const eyeTilt = mapRange(a.eyeTilt, -12, 12, 0)

  const ex = L.eyeDx * eyeGapK
  const ey = L.eyeCy + eyeYShift

  if ((a.blush ?? 1) > 0 || mood === 'love' || mood === 'happy' || mood === 'celebrate') {
    const extra = (mood === 'love' ? 1.7 : mood === 'celebrate' ? 1.35 : mood === 'happy' ? 1.2 : 1)
    const blushA = { ...a, blush: (a.blush ?? 1) > 0 ? a.blush : 1 }
    for (const side of [-1, 1]) drawBlushVector(ctx, blushA, 300 + side * (ex * 1.26), ey + 44 * k, extra)
  }

  let eyeKindOverride: EyeKind | undefined
  if (mood === 'sleep') eyeKindOverride = 'sleep'
  else if (mood === 'love' || mood === 'celebrate') eyeKindOverride = 'happyArc'

  const spec = EYE_SPECS[clampIdx(a.eyes ?? 0, EYE_SPECS.length - 1, 0)]!
  const specL: EyeSpec = { ...spec, kind: eyeKindOverride || spec.kind, rx: spec.rx, ry: spec.ry * eyeAspK }
  drawEyeVector(ctx, specL, 300 - ex, ey, -1, a, eyeTilt, eyeSizeK)
  drawEyeVector(ctx, specL, 300 + ex, ey, 1, a, -eyeTilt, eyeSizeK)

  const browExtra = mood === 'error' ? 4 : mood === 'thinking' ? -3 : mapRange(a.browTilt, -8, 8, 0) * 0.5
  const browK = mapRange(a.browLen, 0.88, 1.12, 1) * k
  const browY = L.browCy + ((a.browY ?? 50) - 50) / 50 * 14 * k
  drawBrowVector(ctx, a.brows ?? 0, 300 - ex * mapRange(a.browGap, 0.9, 1.1, 1), browY, -1, a, browExtra, browK)
  drawBrowVector(ctx, a.brows ?? 0, 300 + ex * mapRange(a.browGap, 0.9, 1.1, 1), browY, 1, a, browExtra, browK)

  const noseSizeK = mapRange(a.noseSize, 0.7, 1.3, 1) * k
  const noseCy = L.noseCy + ((a.noseY ?? 50) - 50) / 50 * 14 * k
  drawNoseVector(ctx, a.nose ?? 0, 300, noseCy, noseSizeK, 1)

  let mouthOverride: MouthKind | undefined, mwO: number | undefined, mhO: number | undefined
  if (mood === 'happy') { mouthOverride = 'open'; mwO = 38; mhO = 26 }
  else if (mood === 'celebrate') { mouthOverride = 'open'; mwO = 48; mhO = 36 }
  else if (mood === 'love') { mouthOverride = 'smile'; mwO = 40; mhO = 12 }
  else if (mood === 'sleep') { mouthOverride = 'o'; mwO = 15; mhO = 18 }
  else if (mood === 'error') { mouthOverride = 'smirk'; mwO = 32; mhO = 8 }
  else if (mood === 'thinking') { mouthOverride = 'line'; mwO = 26; mhO = 3 }
  const mouthCy = L.mouthCy + ((a.mouthY ?? 50) - 50) / 50 * 14 * k
  drawMouthVector(ctx, a.mouth ?? 0, 300, mouthCy, a, k, mouthOverride, mwO, mhO)

  drawMoleVector(ctx, a, 300, ey, k)
  ctx.restore()
}

export type VectorThumbPart = 'eyes' | 'brows' | 'nose' | 'mouth' | 'blush' | 'mole'

export function drawVectorThumb(ctx: Ctx, input: Partial<OfficeAvatar>, part: VectorThumbPart, value: number, x: number, y: number, size: number): void {
  const a = normalizeOfficeAvatar(input)
  ctx.save()
  ctx.translate(x, y)
  ctx.beginPath(); ctx.roundRect(1, 1, size - 2, size - 2, size * 0.24)
  ctx.fillStyle = '#f6efe6'
  ctx.fill()

  const cx = size / 2, cy = size / 2
  if (part === 'eyes') {
    const raw = EYE_SPECS[clampIdx(value, EYE_SPECS.length - 1, 0)]!
    const spec: EyeSpec = { ...raw, rx: raw.rx * 0.42, ry: raw.ry * 0.43 }
    const k = size / 64
    const dx = 17 * k
    drawEyeVector(ctx, spec, cx - dx, cy, -1, a, 0, k)
    drawEyeVector(ctx, spec, cx + dx, cy, 1, a, 0, k)
  } else if (part === 'brows') {
    const k = size / 64
    drawBrowVector(ctx, value, cx - 15.5 * k, cy, -1, { ...a, browLen: 50, browThick: 50, browTilt: 50 }, 0, k * 0.38)
    drawBrowVector(ctx, value, cx + 15.5 * k, cy, 1, { ...a, browLen: 50, browThick: 50, browTilt: 50 }, 0, k * 0.38)
  } else if (part === 'nose') {
    drawNoseVector(ctx, value, cx, cy, size / 64 * 2.0, 1)
  } else if (part === 'mouth') {
    drawMouthVector(ctx, value, cx, cy, a, size / 64 * 1.02)
  } else if (part === 'blush') {
    if (value === 0) {
      ctx.strokeStyle = 'rgba(150,150,168,0.65)'; ctx.lineWidth = 2
      ctx.setLineDash([4, 3.5])
      ctx.beginPath(); ctx.arc(cx, cy, size * 0.24, 0, Math.PI * 2); ctx.stroke()
    } else {
      drawBlushVector(ctx, { ...a, blush: value }, cx - 10, cy, 1.6)
      drawBlushVector(ctx, { ...a, blush: value }, cx + 10, cy, 1.6)
    }
  } else if (part === 'mole') {
    if (value === 0) {
      ctx.strokeStyle = 'rgba(150,150,168,0.65)'; ctx.lineWidth = 2
      ctx.setLineDash([4, 3.5])
      ctx.beginPath(); ctx.arc(cx, cy, size * 0.24, 0, Math.PI * 2); ctx.stroke()
    } else {
      ctx.fillStyle = '#5a3d3b'
      const pts = value === 2 ? [[6, 2]] : value === 3 ? [[-11, 0], [11, 0]] : [[0, 0]]
      for (const [ox, oy] of pts) { ctx.beginPath(); ctx.arc(cx + ox!, cy + oy!, 2.8, 0, Math.PI * 2); ctx.fill() }
    }
  }
  ctx.restore()
}
