// 程序化像素角色：纯像素矩阵生成（可在 Node 测试）+ 浏览器 Canvas 缓存。
import type { OfficeAvatar } from './officeTypes'

export type SpriteDir = 'down' | 'up' | 'left' | 'right'
export type SpriteMood = 'idle' | 'happy' | 'thinking' | 'work' | 'sleep' | 'error' | 'love' | 'celebrate'

export const SPRITE_W = 32
export const SPRITE_H = 38

export function shadeHex(hex: string, delta: number): string {
  const s = String(hex || '#888888').replace('#', '')
  const full = s.length === 3 ? s.split('').map((c) => c + c).join('') : s.padEnd(6, '8')
  const n = parseInt(full, 16)
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)))
  const r = clamp(((n >> 16) & 255) + delta)
  const g = clamp(((n >> 8) & 255) + delta)
  const b = clamp((n & 255) + delta)
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`
}

type Grid = (string | null)[][]

function applyGridOutline(g: Grid, color: string): void {
  const H = g.length, W = g[0]!.length
  const outSet = new Set<number>()
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!g[y]![x]) continue
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue
          if (!g[ny]![nx]) outSet.add(ny * W + nx)
        }
      }
    }
  }
  for (const idx of outSet) g[Math.floor(idx / W)]![idx % W] = color
}

export function buildSpriteGrid(
  avatar: OfficeAvatar,
  dir: SpriteDir = 'down',
  frame = 0,
  mood: SpriteMood = 'idle',
  sitting = false,
): Grid {
  const W = SPRITE_W
  const H = SPRITE_H
  const g: Grid = Array.from({ length: H }, () => Array<string | null>(W).fill(null))
  const px = (x: number, y: number, c: string | null) => {
    const ix = Math.round(x)
    const iy = Math.round(y)
    if (ix >= 0 && iy >= 0 && ix < W && iy < H) g[iy]![ix] = c
  }
  const rect = (x: number, y: number, w: number, h: number, c: string) => {
    for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) px(x + xx, y + yy, c)
  }
  const disc = (cx: number, cy: number, rx: number, ry: number, c: string) => {
    for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y++) {
      for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x++) {
        if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1.05) px(x, y, c)
      }
    }
  }

  const skin = avatar.skin || '#f3cdb0'
  const skinShade = shadeHex(skin, -18)
  const hair = avatar.hairColor || '#3b2f35'
  const hairLight = shadeHex(hair, 30)
  const shirt = avatar.shirt || '#5b8def'
  const shirtDark = shadeHex(shirt, -24)
  const shirtLight = shadeHex(shirt, 28)
  const accent = avatar.accent || '#ffd166'
  const outlineTarget = avatar.robot ? '#273142' : '#2b2438'
  const pants = avatar.robot ? shadeHex(shirt, -45) : '#3d415a'
  const shoe = '#2b2736'

  const f = ((frame % 4) + 4) % 4
  const legA = sitting ? 0 : f === 1 ? -2 : f === 3 ? 2 : 0
  const legB = sitting ? 0 : f === 1 ? 2 : f === 3 ? -2 : 0
  const P = (x: number, y: number, c: string) => px(x, y, c)
  const R = (x: number, y: number, w: number, h: number, c: string) => rect(x, y, w, h, c)
  const D = (cx: number, cy: number, rx: number, ry: number, c: string) => disc(cx, cy, rx, ry, c)

  const species = avatar.species || (avatar.robot ? 'robot' : 'human')
  if (species === 'cat' || species === 'dog' || species === 'penguin' || species === 'fox') {
    const isPeng = species === 'penguin'
    const fur = isPeng ? '#263248' : (avatar.skin || (species === 'cat' ? '#f2b36d' : species === 'dog' ? '#d99a4e' : '#e8793f'))
    const furDark = shadeHex(fur, -26)
    const furLight = shadeHex(fur, 24)
    const belly = isPeng ? '#f6f8fc' : (species === 'fox' || species === 'dog' ? '#fbeed3' : furLight)
    const outfit = avatar.shirt || '#4f86c6'
    const outfitD = shadeHex(outfit, -24)
    const band = avatar.accent || '#ffd166'
    const ink = '#231f2e'
    const f2 = ((frame % 4) + 4) % 4
    const swing = sitting ? 0 : f2 === 1 ? 2 : f2 === 3 ? -2 : 0

    // 尾巴（在身后）
    if (species === 'cat') {
      const side = dir === 'left' ? 22 : 6
      R(side, 22 - swing, 3, 9, fur)
      R(side - (side > 16 ? 1 : 0), 19 - swing, 4, 4, furDark)
      P(side + (side > 16 ? 1 : -1), 18 - swing, furLight)
    } else if (species === 'dog') {
      D(dir === 'left' ? 23 : 8, 26, 3, 4, furLight)
    } else if (species === 'fox') {
      const tx = dir === 'left' ? 25 : 4
      D(tx, 26, 4.5, 5, fur)
      D(tx + (tx > 16 ? 1 : -1), 22, 3, 3, '#fff5e8')
    }

    // 小短腿与脚爪
    if (dir === 'left' || dir === 'right') {
      const s = dir === 'right' ? 1 : -1
      R(14 + s * swing * 0.5, 28, 3, 4, furDark)
      R(16 - s * swing * 0.5, 28, 3, 4, fur)
      R(13 + s * swing * 0.5, 32, 4, 2, isPeng ? '#f59e2d' : furDark)
      R(15 - s * swing * 0.5, 32, 4, 2, isPeng ? '#f59e2d' : furDark)
    } else {
      R(11, 28 + Math.max(0, swing), 4, 4, fur)
      R(18, 28 + Math.max(0, -swing), 4, 4, furDark)
      R(10, 31 + Math.max(0, swing), 5, 2, isPeng ? '#f59e2d' : furDark)
      R(18, 31 + Math.max(0, -swing), 5, 2, isPeng ? '#f59e2d' : furDark)
    }

    // 身体：毛茸茸身体 + 工作小背心
    D(16, 24, 7.5, 6, fur)
    R(10, 22, 12, 8, outfit)
    R(12, 22, 8, 2, shadeHex(outfit, 20))
    R(13, 25, 6, 4, belly)
    P(11, 27, outfitD); P(20, 27, outfitD)
    // 小围巾/领结
    R(10, 20, 12, 3, band)
    if (dir !== 'up') { R(15, 22, 3, 3, band); P(15, 23, shadeHex(band, -30)) }

    // 小翅膀/小爪子
    if (isPeng) {
      R(6, 21, 4, 8 + swing, furDark); R(22, 21, 4, 8 - swing, furDark)
    } else if (sitting || mood === 'work') {
      R(8, 22, 3, 5, furDark); R(21, 22, 3, 5, fur)
      R(9, 26, 4, 3, furLight); R(19, 26, 4, 3, furLight)
    } else {
      R(6, 21 + swing, 3, 7, furDark); R(23, 21 - swing, 3, 7, fur)
      R(6, 27 + swing, 3, 2, furLight); R(23, 27 - swing, 3, 2, furLight)
    }

    // 头部轮廓
    if (species === 'penguin') {
      D(16, 13, 7.6, 7.6, fur)
      if (dir !== 'up') {
        D(16, 14, 5.6, 5.4, '#f6f8fc')
      } else {
        D(16, 14, 5.5, 5, furDark)
      }
      // 头顶高光
      R(12, 6, 6, 2, '#3d4d6b')
    } else {
      D(16, 14, 7.2, 6.8, fur)
      R(10, 18, 12, 2, furDark)
      if (dir !== 'up') { R(9, 15, 4, 3, belly); R(19, 15, 4, 3, belly) }
      else { R(10, 16, 12, 3, furDark) }

      // 耳朵（不同动物造型）
      if (species === 'cat') {
        for (const ex of [8, 20]) {
          P(ex, 3, fur); R(ex - 1, 4, 3, 2, fur); R(ex - 2, 6, 5, 3, fur)
        }
        P(8, 5, '#f2a3b3'); P(20, 5, '#f2a3b3')
        P(9, 6, '#f2a3b3'); P(19, 6, '#f2a3b3')
      } else if (species === 'dog') {
        R(6, 7, 4, 8, furDark); R(22, 7, 4, 8, furDark)
        R(7, 6, 4, 3, fur); R(21, 6, 4, 3, fur)
        R(7, 11, 2, 3, shadeHex(furDark, -12)); R(23, 11, 2, 3, shadeHex(furDark, -12))
      } else if (species === 'fox') {
        R(6, 3, 5, 7, fur); R(21, 3, 5, 7, fur)
        P(6, 3, ink); P(7, 3, ink); R(6, 4, 3, 1, ink)
        P(24, 3, ink); P(23, 3, ink); R(23, 4, 3, 1, ink)
        P(8, 6, '#fff3e0'); P(22, 6, '#fff3e0')
      }
    }

    // 五官（正面/侧面）
    if (dir !== 'up') {
      const eyeAt = (ex: number) => {
        const ey = 13
        if (mood === 'happy' || mood === 'love' || mood === 'celebrate') {
          P(ex, ey + 1, ink); P(ex + 1, ey, ink); P(ex + 2, ey + 1, ink)
        } else if (mood === 'sleep') R(ex, ey + 2, 3, 1, ink)
        else if (mood === 'error') { P(ex, ey, ink); P(ex + 2, ey, ink); P(ex + 1, ey + 1, '#d9533f') }
        else if (mood === 'thinking') R(ex, ey + 1, 2, 1, ink)
        else { R(ex, ey, 2, 3, ink); P(ex, ey, '#ffffff') }
      }
      if (dir === 'down') { eyeAt(10); eyeAt(19) }
      else if (dir === 'left') eyeAt(9)
      else eyeAt(20)

      // 鼻子/喙与胡须
      if (species === 'penguin') {
        R(14, 15, 4, 2, '#f59e2d'); P(15, 17, '#d9821c'); P(16, 17, '#d9821c')
      } else {
        R(15, 16, 3, 2, '#2b2438'); P(15, 16, '#5b4b5c')
        if (mood === 'happy' || mood === 'love' || mood === 'celebrate') { P(14, 18, ink); P(18, 18, ink) }
        if (species === 'cat') {
          R(6, 16, 3, 1, ink); R(6, 18, 3, 1, ink)
          R(23, 16, 3, 1, ink); R(23, 18, 3, 1, ink)
          P(13, 15, '#f2a3b3'); P(19, 15, '#f2a3b3')
        }
      }
      if (mood !== 'error') { P(9, 15, '#f2a3b3'); P(22, 15, '#f2a3b3') }
    }

    // 小配饰（眼镜/耳机/蝴蝶结）
    const acc = avatar.accessory || 0
    if (acc === 1 && dir !== 'up') {
      const fc = '#3a3345'
      const gl = (gx: number) => { R(gx, 12, 4, 1, fc); R(gx, 15, 4, 1, fc); P(gx, 13, fc); P(gx, 14, fc); P(gx + 3, 13, fc); P(gx + 3, 14, fc) }
      if (dir === 'down') { gl(9); gl(18); R(13, 13, 5, 1, fc) }
      else if (dir === 'left') gl(8)
      else gl(19)
    } else if (acc === 2) {
      R(9, 4, 14, 2, '#3b3d52'); R(5, 11, 3, 6, band); R(24, 11, 3, 6, band)
    } else if (acc === 3) {
      D(10, 7, 2.5, 2, band); D(14, 7, 2.5, 2, band); P(12, 7, shadeHex(band, -30))
    }

    applyGridOutline(g, '#2b2438')
    return g
  }

  // —— 腿部与鞋（从脚尖位置往上算）——
  const legTop = sitting ? 27 : 27
  const legH = sitting ? 4 : 6
  if (dir === 'left' || dir === 'right') {
    const s = dir === 'right' ? 1 : -1
    R(15 + s * legA * 0.5 - 1, legTop + Math.max(0, legA), 3, legH, pants)
    R(15 + s * legB * 0.5 + 1, legTop + Math.max(0, legB), 3, legH, shadeHex(pants, -12))
    R(14 + s * legA * 0.5 - 1, legTop + legH + Math.max(0, legA) - 1, 4, 2, shoe)
    R(15 + s * legB * 0.5 + 1, legTop + legH + Math.max(0, legB) - 1, 4, 2, shoe)
  } else {
    R(11, legTop + Math.max(0, legA), 4, legH, pants)
    R(18, legTop + Math.max(0, legB), 4, legH, shadeHex(pants, -10))
    R(10, legTop + legH - 1 + Math.max(0, legA), 5, 2, shoe)
    R(18, legTop + legH - 1 + Math.max(0, legB), 5, 2, shoe)
  }

  // 长发后摆（画在身体和头后面）
  if (!avatar.robot && (avatar.hair === 3 || avatar.hair === 1)) {
    const len = avatar.hair === 3 ? 19 : 14
    const hw = avatar.hair === 3 ? 9 : 8
    D(16, 14, hw, 7, hair)
    R(16 - hw, 13, hw * 2, len - 5, hair)
    R(16 - hw + 2, 14, 3, len - 7, hairLight)
  }

  // —— 身体服装 ——
  if (avatar.robot || avatar.outfit === 3) {
    R(9, 20, 14, 10, shirt)
    R(10, 20, 12, 2, shirtLight)
    R(11, 22, 10, 7, shadeHex(shirt, -14))
    R(13, 23, 6, 5, accent)
    R(14, 24, 4, 3, shadeHex(accent, 45))
    R(8, 20, 3, 6, shadeHex(shirt, -20))
    R(21, 20, 3, 6, shadeHex(shirt, -20))
  } else if (avatar.outfit === 1) {
    R(9, 20, 14, 11, shirt)
    R(13, 20, 6, 7, '#fff4e4')
    R(15, 21, 2, 6, accent)
    R(10, 20, 3, 2, shirtLight)
    R(19, 20, 3, 2, shirtLight)
    P(11, 27, shirtDark); P(20, 27, shirtDark)
  } else if (avatar.outfit === 2) {
    R(9, 20, 14, 11, shirt)
    R(9, 24, 14, 2, accent)
    R(9, 28, 14, 1, shadeHex(accent, -20))
    R(13, 20, 6, 1, shirtDark)
  } else if (avatar.outfit === 4) {
    R(9, 20, 14, 10, shirtLight)
    R(10, 21, 4, 10, shirt)
    R(18, 21, 4, 10, shirt)
    R(10, 27, 12, 4, shirt)
    P(12, 24, accent); P(19, 24, accent)
  } else {
    // hoodie
    R(9, 20, 14, 11, shirt)
    R(12, 19, 8, 3, shirtDark)
    R(13, 20, 6, 2, shirt)
    P(14, 23, accent); P(17, 23, accent)
    R(12, 27, 8, 3, shirtDark)
    R(13, 27, 6, 2, shirt)
  }

  // 手臂（按朝向和动作摆位）
  const armSwing = sitting ? 0 : f === 1 ? 2 : f === 3 ? -2 : 0
  if (sitting || mood === 'work') {
    // 向前伸出的打字小手
    R(8, 23, 3, 5, shirtDark)
    R(21, 23, 3, 5, shirt)
    R(10, 27, 4, 3, avatar.robot ? shirtLight : skin)
    R(18, 27, 4, 3, avatar.robot ? shirtLight : skin)
  } else if (dir === 'left') {
    R(10, 21, 3, 7 + armSwing, shirtDark)
    R(10, 28 + armSwing, 3, 2, skin)
  } else if (dir === 'right') {
    R(19, 21, 3, 7 - armSwing, shirtDark)
    R(19, 28 - armSwing, 3, 2, skin)
  } else {
    R(7, 21 + armSwing, 3, 7, shirtDark)
    R(22, 21 - armSwing, 3, 7, shirt)
    R(7, 28 + armSwing, 3, 2, avatar.robot ? shirtLight : skin)
    R(22, 28 - armSwing, 3, 2, avatar.robot ? shirtLight : skin)
  }

  // —— 头部 ——
  if (avatar.robot) {
    // 天线
    R(15, 3, 2, 5, shadeHex(skin, -30))
    D(16, 2, 2.2, 2.2, accent)
    px(15, 1, '#ffffff')
    // 耳麦舱
    R(6, 11, 3, 7, shadeHex(skin, -25))
    R(23, 11, 3, 7, shadeHex(skin, -25))
    R(6, 13, 3, 2, accent)
    R(23, 13, 3, 2, accent)
    // 金属圆头 + 深色面罩
    D(16, 14, 7.5, 7.5, skin)
    R(9, 10, 14, 8, '#202a3c')
    R(10, 10, 12, 1, '#3c4d68')
    const eyeC = mood === 'error' ? '#ff6b6b' : mood === 'thinking' ? '#ffd166' : accent
    const eye = (x: number, y: number) => {
      if (mood === 'happy' || mood === 'celebrate' || mood === 'love') {
        px(x, y, eyeC); px(x + 1, y - 1, eyeC); px(x + 2, y, eyeC)
      } else if (mood === 'sleep') {
        R(x, y + 1, 3, 1, eyeC)
      } else if (mood === 'error') {
        px(x, y, eyeC); px(x + 2, y, eyeC); px(x + 1, y + 1, eyeC); px(x, y + 2, eyeC); px(x + 2, y + 2, eyeC)
      } else if (mood === 'thinking') {
        R(x, y + 1, 3, 1, eyeC)
      } else {
        R(x, y, 3, 2, eyeC)
        px(x, y, '#ffffff')
      }
    }
    if (dir === 'down') { eye(11, 12); eye(18, 12) }
    else if (dir === 'left') { eye(10, 12); px(10, 15, eyeC) }
    else if (dir === 'right') { eye(17, 12); px(21, 15, eyeC) }
    else {
      // 后脑壳接缝线
      R(14, 9, 4, 10, shadeHex(skin, -18))
      R(15, 11, 2, 6, accent)
    }
  } else {
    // 脸与耳朵
    if (dir === 'left') { P(22, 13, skinShade); R(21, 13, 2, 3, skin) }
    else if (dir === 'right') { R(8, 13, 2, 3, skin) }
    else { R(8, 13, 2, 3, skinShade); R(22, 13, 2, 3, skin) }
    D(16, 14, 6.8, 6.8, skin)
    R(10, 18, 12, 2, skinShade)

    // 发型覆盖
    const h = avatar.hair
    if (h === 0) {
      D(16, 10, 7.5, 5, hair)
      R(9, 7, 14, 4, hair)
      R(10, 10, 3, 1, hair); R(14, 10, 4, 1, hair); R(19, 10, 3, 1, hair)
      R(10, 6, 6, 2, hairLight)
      if (dir !== 'up') { R(9, 10, 2, 3, hair); R(21, 10, 2, 3, hair) }
    } else if (h === 1) {
      D(16, 10, 7.8, 5.4, hair)
      if (dir === 'down' || dir === 'up') {
        R(8, 8, 3, 11, hair); R(21, 8, 3, 11, hair)
        R(11, 8, 10, 3, hair)
        R(10, 6, 6, 2, hairLight)
        P(20, 11, accent); P(21, 11, accent)
      } else {
        R(dir === 'left' ? 17 : 9, 8, 6, 10, hair)
        R(10, 6, 6, 2, hairLight)
      }
    } else if (h === 2) {
      D(16, 5, 4.5, 4, hair)
      D(16, 5, 2.5, 2, hairLight)
      R(14, 8, 4, 1, accent)
      D(16, 11, 7.5, 4.8, hair)
      R(11, 10, 10, 2, hair)
      R(11, 7, 5, 2, hairLight)
      if (dir !== 'up') { R(9, 10, 2, 4, hair); R(21, 10, 2, 4, hair) }
    } else if (h === 3) {
      D(16, 10, 7.8, 5.5, hair)
      R(9, 9, 14, 3, hair)
      R(10, 6, 6, 2, hairLight)
      if (dir === 'down') { R(8, 10, 3, 13, hair); R(21, 10, 3, 13, hair) }
      else if (dir === 'up') { R(8, 9, 16, 13, hair); R(12, 11, 4, 10, hairLight) }
      else { R(dir === 'left' ? 17 : 9, 10, 5, 12, hair) }
    } else if (h === 4) {
      // 刺猬短发尖
      for (let i = 0; i < 6; i++) {
        const sx = 9 + i * 2.4
        P(sx, 5 - (i % 2) * 2, hair)
        P(sx + 1, 5 - (i % 2) * 2, hair)
        R(Math.round(sx - 0.5), 6, 3, 5, hair)
      }
      R(9, 9, 14, 3, hair)
      R(11, 6, 5, 2, hairLight)
    } else {
      // 棒球帽
      D(16, 9, 7.5, 4.5, shirt)
      R(9, 10, 14, 2, shirtDark)
      P(15, 7, accent); P(16, 7, accent)
      if (dir === 'left') R(5, 11, 6, 2, shirtDark)
      else if (dir === 'right') R(21, 11, 6, 2, shirtDark)
      else R(10, 11, 12, 1, accent)
      R(9, 12, 2, 3, hair); R(21, 12, 2, 3, hair)
    }

    if (dir !== 'up') {
      // 腮红
      if (mood !== 'error') {
        R(dir === 'left' ? 11 : 10, 15, 2, 1, '#f39c9c')
        R(dir === 'right' ? 19 : 20, 15, 2, 1, '#f39c9c')
      }
      const drawEye = (ex: number) => {
        const ey = 14
        if (mood === 'happy' || mood === 'love' || mood === 'celebrate') {
          P(ex, ey + 1, '#2c2230'); P(ex + 1, ey, '#2c2230'); P(ex + 2, ey + 1, '#2c2230')
        } else if (mood === 'sleep') {
          R(ex, ey + 2, 3, 1, '#2c2230')
        } else if (mood === 'error') {
          P(ex, ey, '#2c2230'); P(ex + 2, ey + 2, '#2c2230'); P(ex + 1, ey + 1, '#2c2230'); P(ex, ey + 2, '#2c2230'); P(ex + 2, ey, '#2c2230')
        } else if (mood === 'thinking') {
          R(ex, ey + 1, 3, 1, '#2c2230'); P(ex + 1, ey, '#2c2230')
        } else if (mood === 'work') {
          R(ex, ey, 2, 3, '#2c2230'); P(ex, ey, '#ffffff')
        } else {
          R(ex, ey, 2, 3, '#2c2230'); P(ex, ey, '#ffffff')
        }
      }
      if (dir === 'down') { drawEye(11); drawEye(18) }
      else if (dir === 'left') { drawEye(10); P(12, 15, '#d47b6b') }
      else if (dir === 'right') { drawEye(19); P(19, 15, '#d47b6b') }
      // 微笑嘴
      if (mood === 'happy' || mood === 'celebrate' || mood === 'love') {
        R(dir === 'left' ? 13 : dir === 'right' ? 16 : 14, 17, 3, 1, '#a35353')
      }
    }

    // 配饰：1 圆眼镜 / 2 耳机 / 3 蝴蝶结
    const acc = avatar.accessory || 0
    if (acc === 1 && dir !== 'up') {
      const frameC = '#3a3345'
      const glass = (gx: number) => {
        R(gx, 13, 4, 1, frameC); R(gx, 16, 4, 1, frameC)
        P(gx, 14, frameC); P(gx, 15, frameC); P(gx + 3, 14, frameC); P(gx + 3, 15, frameC)
      }
      if (dir === 'down') { glass(10); glass(17); R(14, 14, 3, 1, frameC) }
      else if (dir === 'left') glass(9)
      else glass(18)
    } else if (acc === 2) {
      R(9, 4, 14, 2, '#3b3d52')
      R(6, 11, 3, 6, accent); R(23, 11, 3, 6, accent)
      if (dir !== 'up') { R(23, 16, 1, 3, '#3b3d52'); P(21, 18, accent) }
    } else if (acc === 3) {
      D(10, 7, 2.5, 2, accent); D(14, 7, 2.5, 2, accent); P(12, 7, shadeHex(accent, -30))
    }
  }

  applyGridOutline(g, outlineTarget)
  return g
}

export function moodForPhase(phase?: string): SpriteMood {
  switch (phase) {
    case 'thinking': return 'thinking'
    case 'research': return 'work'
    case 'writing': return 'work'
    case 'command': return 'work'
    case 'executing': return 'work'
    case 'waiting': return 'love'
    case 'error': return 'error'
    case 'celebrate': return 'celebrate'
    case 'meeting': return 'work'
    default: return 'idle'
  }
}

const canvasCache = new Map<string, HTMLCanvasElement>()

export function getSpriteCanvas(
  avatar: OfficeAvatar,
  dir: SpriteDir = 'down',
  frame = 0,
  mood: SpriteMood = 'idle',
  sitting = false,
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const key = JSON.stringify([avatar.species || '', avatar.robot, avatar.hair, avatar.outfit, avatar.skin, avatar.hairColor, avatar.shirt, avatar.accent, avatar.accessory || 0, dir, frame, mood, sitting ? 1 : 0])
  const hit = canvasCache.get(key)
  if (hit) return hit
  const grid = buildSpriteGrid(avatar, dir, frame, mood, sitting)
  const c = document.createElement('canvas')
  c.width = SPRITE_W
  c.height = SPRITE_H
  const ctx = c.getContext('2d')
  if (ctx) {
    ctx.imageSmoothingEnabled = false
    // 横向连续同色像素合并一次 fillRect，提升绘制效率
    for (let y = 0; y < SPRITE_H; y++) {
      let x = 0
      while (x < SPRITE_W) {
        const col = grid[y]![x]
        if (!col) { x++; continue }
        let end = x + 1
        while (end < SPRITE_W && grid[y]![end] === col) end++
        ctx.fillStyle = col
        ctx.fillRect(x, y, end - x, 1)
        x = end
      }
    }
  }
  if (canvasCache.size > 500) canvasCache.clear()
  canvasCache.set(key, c)
  return c
}

/** 编辑器里的实时动态预览：底部柔光底座 + 呼吸/走路/工作动画。 */
export function drawAvatarPreview(canvas: HTMLCanvasElement, avatar: OfficeAvatar, now: number, mood: SpriteMood = 'idle', walking = false): void {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const cw = canvas.clientWidth || 180
  const ch = canvas.clientHeight || 160
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr)
    canvas.height = Math.round(ch * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cw, ch)

  const grd = ctx.createRadialGradient(cw * 0.5, ch * 0.56, 6, cw * 0.5, ch * 0.56, cw * 0.52)
  grd.addColorStop(0, avatar.accent + '38')
  grd.addColorStop(0.6, avatar.shirt + '18')
  grd.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = grd
  ctx.fillRect(0, 0, cw, ch)

  // 椭圆像素地毯底座
  ctx.save()
  ctx.fillStyle = 'rgba(0,0,0,0.10)'
  ctx.beginPath(); ctx.ellipse(cw / 2, ch - 22, 42, 10, 0, 0, Math.PI * 2); ctx.fill()
  ctx.fillStyle = avatar.shirt + '33'
  ctx.beginPath(); ctx.ellipse(cw / 2, ch - 24, 36, 8, 0, 0, Math.PI * 2); ctx.fill()
  ctx.restore()

  const frame = walking ? Math.floor(now / 170) % 4 : 0
  const dir: SpriteDir = walking && frame === 1 ? 'left' : walking && frame === 3 ? 'right' : 'down'
  const sp = getSpriteCanvas(avatar, walking ? (Math.floor(now / 700) % 2 ? 'left' : 'right') : 'down', frame, mood, mood === 'work')
  if (!sp) return
  const scale = Math.floor(Math.min(cw / 44, (ch - 34) / 34))
  const s = Math.max(3, scale)
  const dx = Math.round((cw - SPRITE_W * s) / 2)
  const floatY = mood === 'idle' && !walking ? Math.round(Math.sin(now / 520) * 1.5) : 0
  const dy = Math.round(ch - 25 - SPRITE_H * s + floatY)
  ctx.imageSmoothingEnabled = false
  ctx.drawImage(sp, dx, dy, SPRITE_W * s, SPRITE_H * s)
  void dir
}
