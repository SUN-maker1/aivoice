import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AVATAR_DPR, AVATAR_H, AVATAR_W, drawAvatarHd, drawFeatureIcon, getAvatarCanvas } from './officeAvatarHd'
import { SPRITE_H, SPRITE_W } from './officeSprites'
import type { OfficeAvatar } from './officeTypes'

const base: OfficeAvatar = {
  robot: false, species: 'human', hair: 0, outfit: 0, skin: '#f3cdb0', hairColor: '#3b2f35',
  shirt: '#5b8def', accent: '#ffd166', accessory: 0, face: 1, eyes: 0, brows: 1, mouth: 0, blush: 1, eyeColor: '#3a3244',
}

function mockCtx() {
  const noop = () => {}
  const fills: string[] = []
  const calls: Array<[string, any[]]> = []
  const rec = (name: string) => (...args: any[]) => { calls.push([name, args]) }
  return {
    fills,
    calls,
    save: noop, restore: noop, clip: noop,
    scale: rec('scale'), translate: rec('translate'), rotate: noop, transform: noop, setTransform: noop,
    beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, quadraticCurveTo: noop, bezierCurveTo: noop, arcTo: noop,
    arc: noop, ellipse: noop, roundRect: noop,
    fill: function (this: { fillStyle: string }) { fills.push(String(this.fillStyle)) },
    stroke: noop, fillRect: noop, clearRect: noop, drawImage: rec('drawImage'), setLineDash: noop,
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: 'round', lineJoin: 'round', globalAlpha: 1,
    imageSmoothingEnabled: false, imageSmoothingQuality: 'low',
  }
}

describe('高清人森风矢量角色渲染', () => {
  beforeEach(() => {
    vi.stubGlobal('document', {
      createElement: () => ({ width: 0, height: 0, getContext: () => mockCtx() }),
    })
  })

  it('画布与旧像素精灵保持同一宽高比，且按 DPR 超采样', () => {
    expect(AVATAR_W / AVATAR_H).toBeCloseTo(SPRITE_W / SPRITE_H, 6)
    const cv = getAvatarCanvas(base, 'down', 0, 'idle', false)!
    expect(cv.width).toBe(AVATAR_W * AVATAR_DPR)
    expect(cv.height).toBe(AVATAR_H * AVATAR_DPR)
  })

  it('缓存命中同一外观，全部捏脸与微调参数变化都会生成独立画布', () => {
    expect(getAvatarCanvas(base, 'down')).toBe(getAvatarCanvas({ ...base }, 'down'))
    const variants: Partial<OfficeAvatar>[] = [
      { face: 6 }, { eyes: 11 }, { brows: 9 }, { mouth: 8 }, { blush: 0 }, { eyeColor: '#4a6fa5' },
      { nose: 4 }, { beard: 2 }, { mole: 3 }, { headSize: 70 }, { eyeSize: 20 }, { eyeY: 10 }, { eyeGap: 60 }, { mouthY: 60 },
      { hair: 11 }, { accessory: 6 },
    ]
    for (const v of variants) {
      expect(getAvatarCanvas(base, 'down')).not.toBe(getAvatarCanvas({ ...base, ...v }, 'down'))
    }
    expect(getAvatarCanvas(base, 'up', 0, 'work', true)).not.toBe(getAvatarCanvas(base, 'down', 0, 'work', true))
  })

  it('drawAvatarHd 直接矢量绘制到目标矩形（无位图 drawImage 缩放模糊）', () => {
    const ctx = mockCtx()
    expect(drawAvatarHd(ctx as unknown as CanvasRenderingContext2D, base, 'up', 0, 'work', true, 10, 20, 56, 67)).toBe(true)
    expect(ctx.calls.some(([k, a]) => k === 'translate' && a[0] === 10 && a[1] === 20)).toBe(true)
    expect(ctx.calls.some(([k, a]) => k === 'scale' && Math.abs(a[0]! - 56 / AVATAR_W) < 1e-9 && Math.abs(a[1]! - 67 / AVATAR_H) < 1e-9)).toBe(true)
    expect(ctx.calls.some(([k]) => k === 'drawImage')).toBe(false)
    expect(drawAvatarHd(ctx as unknown as CanvasRenderingContext2D, base, 'up', 0, 'work', true, 10, 20, 0, 67)).toBe(false)
  })

  it('背影不画任何白色眼白五官，正面会画出眼白', () => {
    const backCtx = mockCtx()
    drawAvatarHd(backCtx as unknown as CanvasRenderingContext2D, { ...base, eyes: 0, hair: 1 }, 'up', 0, 'idle', true, 0, 0, 64, 76)
    expect(backCtx.fills).not.toContain('#ffffff')

    const frontCtx = mockCtx()
    drawAvatarHd(frontCtx as unknown as CanvasRenderingContext2D, { ...base, eyes: 0, hair: 1 }, 'down', 0, 'idle', false, 0, 0, 64, 76)
    expect(frontCtx.fills).toContain('#ffffff')
  })

  it('全部扩展部件的缩略图图标均可正常绘制且不抛错', () => {
    const ctx = mockCtx()
    const ranges: Array<[any, number]> = [
      ['face', 8], ['hair', 12], ['eyes', 12], ['brows', 10], ['nose', 8],
      ['mouth', 10], ['blush', 4], ['beard', 5], ['mole', 4], ['accessory', 7],
    ]
    for (const [part, n] of ranges) {
      for (let i = 0; i < n; i++) {
        expect(() => drawFeatureIcon(ctx as unknown as CanvasRenderingContext2D, base, part, i, 0, 0, 52)).not.toThrow()
      }
    }
  })
})
