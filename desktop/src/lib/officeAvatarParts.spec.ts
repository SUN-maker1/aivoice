import { describe, expect, it } from 'vitest'
import {
  BEARD_OPTIONS, BLUSH_OPTIONS, BROW_OPTIONS, EYE_OPTIONS, FACE_OPTIONS, FACE_SHAPE_PRESETS,
  GLASSES_OPTIONS, HAIR_OPTIONS, MOLE_OPTIONS, MOUTH_OPTIONS, NOSE_OPTIONS, OUTFIT_OPTIONS,
  AVATAR_INT_RANGES, AVATAR_STYLE_PRESETS, clampIdx, defaultFaceParams, mapRange, normalizeOfficeAvatar,
  randomFaceParams, randomHairParams,
} from './officeAvatarParts'

describe('人森深度捏脸参数模型', () => {
  it('各部件库数量齐全且与整型范围表上限一致', () => {
    expect(FACE_OPTIONS.length).toBe(16)
    expect(FACE_SHAPE_PRESETS.length).toBe(16)
    expect(HAIR_OPTIONS.length).toBe(20)
    expect(OUTFIT_OPTIONS.length).toBe(8)
    expect(EYE_OPTIONS.length).toBe(12)
    expect(BROW_OPTIONS.length).toBe(10)
    expect(NOSE_OPTIONS.length).toBe(8)
    expect(MOUTH_OPTIONS.length).toBe(12)
    expect(BLUSH_OPTIONS.length).toBe(4)
    expect(BEARD_OPTIONS.length).toBe(6)
    expect(MOLE_OPTIONS.length).toBe(4)
    expect(GLASSES_OPTIONS.length).toBe(12)
    expect(AVATAR_STYLE_PRESETS.length).toBe(8)

    expect(AVATAR_INT_RANGES.hair![1]).toBe(HAIR_OPTIONS.length - 1)
    expect(AVATAR_INT_RANGES.eyes![1]).toBe(EYE_OPTIONS.length - 1)
    expect(AVATAR_INT_RANGES.brows![1]).toBe(BROW_OPTIONS.length - 1)
    expect(AVATAR_INT_RANGES.nose![1]).toBe(NOSE_OPTIONS.length - 1)
    expect(AVATAR_INT_RANGES.mouth![1]).toBe(MOUTH_OPTIONS.length - 1)
    expect(AVATAR_INT_RANGES.outfit![1]).toBe(OUTFIT_OPTIONS.length - 1)
  })

  it('mapRange 滑杆映射与归一化默认正确，越界会被夹紧', () => {
    expect(mapRange(50, 0, 10, 50)).toBe(5)
    expect(mapRange(0, 10, 20, 50)).toBe(10)
    expect(mapRange(100, 10, 20, 50)).toBe(20)
    expect(clampIdx(99, 15, 0)).toBe(15)
    expect(clampIdx(-1, 15, 3)).toBe(0)

    const n = normalizeOfficeAvatar({ eyeGap: 999, glasses: 99, headW: -10 })
    expect(n.eyeGap).toBe(100)
    expect(n.glasses).toBe(11)
    expect(n.headW).toBe(0)
    expect(n.eyeSize).toBe(50)
    expect(n.chinSharp).toBe(35)
  })

  it('旧版 accessory=1 眼镜自动迁移到独立 glasses 并释放头饰位', () => {
    const n = normalizeOfficeAvatar({ accessory: 1 })
    expect(n.glasses).toBe(1)
    expect(n.accessory).toBe(0)
    const n2 = normalizeOfficeAvatar({ accessory: 2 }) // 耳机保留在 accessory
    expect(n2.accessory).toBe(2)
    expect(n2.glasses).toBe(0)
  })

  it('随机五官与随机发型产出合法字段，且保留发型/服装互不覆盖', () => {
    let seed = 11
    const rng = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646 }
    const r = randomFaceParams(rng)
    expect(r.face!).toBeGreaterThanOrEqual(0)
    expect(r.face!).toBeLessThan(16)
    expect(r.eyeSize!).toBeGreaterThanOrEqual(0); expect(r.eyeSize!).toBeLessThanOrEqual(100)
    expect(r.hair).toBeUndefined()
    expect(r.shirt).toBeUndefined()

    const rh = randomHairParams(rng)
    expect(rh.hair!).toBeGreaterThanOrEqual(0); expect(rh.hair!).toBeLessThan(HAIR_OPTIONS.length)
    expect(rh.eyes).toBeUndefined()

    const def = defaultFaceParams()
    expect(def.eyes).toBe(0)
    expect(def.eyeSize).toBe(50)
  })

  it('旧版非人部件序号自动迁移为 v2 自然部件且二次归一不重复映射', () => {
    const legacy = normalizeOfficeAvatar({ hair: 31, eyes: 3, brows: 4, nose: 8, mouth: 3 })
    expect(legacy.avVer).toBe(2)
    expect(legacy.hair).toBe(6) // 旧刺猬爆炸头 → 软萌卷刘海短发
    expect(legacy.eyes).toBe(0) // 旧豆豆眼 → 温柔圆瞳
    expect(legacy.brows).toBe(1) // 旧八字眉 → 柔和弯眉
    expect(legacy.mouth).toBe(0) // 旧猫嘴 ω → 温柔微笑
    expect(legacy.nose).toBe(4) // 旧 L 折角鼻 → 圆翘小鼻
    const again = normalizeOfficeAvatar(legacy)
    expect(again.hair).toBe(6)
    expect(again.eyes).toBe(0)
    expect(again.mouth).toBe(0)
    // 新序号对象显式携带 avVer: 2 时按新序号夹紧不误迁移
    expect(normalizeOfficeAvatar({ avVer: 2, eyes: 11, mouth: 11 }).eyes).toBe(11)
  })
})
