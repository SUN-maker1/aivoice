// 人森（Tomodachi Life: Living the Dream）捏脸参数模型：官方部件选型 + 纯函数归一化，供 3D 角色、贴图合成、后端镜像与 UI 共用。
import type { OfficeAvatar } from './officeTypes'
import {
  BEARD_LABELS, BROW_LABELS, EYE_LABELS, FACE_LABELS, GLASS_LABELS, HAIR_LABELS, MOUTH_LABELS, NOSE_LABELS,
} from './officeMiiCatalog'

export const FACE_OPTIONS = [...FACE_LABELS]
export const HAIR_OPTIONS = [...HAIR_LABELS]
export const OUTFIT_OPTIONS = ['休闲卫衣', '衬衫领带', '条纹毛衣', '机能夹克', '背带裤装', '圆领短袖', '针织开衫', '元气连衣裙']
export const EYE_OPTIONS = [...EYE_LABELS]
export const BROW_OPTIONS = [...BROW_LABELS]
export const NOSE_OPTIONS = [...NOSE_LABELS]
export const MOUTH_OPTIONS = [...MOUTH_LABELS]
export const BLUSH_OPTIONS = ['无腮红', '柔雾腮红', '元气粉团', '微醺斜腮']
export const BEARD_OPTIONS = [...BEARD_LABELS]
export const MOLE_OPTIONS = ['无痣', '单颗痣（自由定位）', '偏右点缀痣', '双颊俏皮点']
export const GLASSES_OPTIONS = [...GLASS_LABELS]
export const HEADWEAR_VALUES = [0, 2, 3, 7, 8]
export const HEADWEAR_OPTIONS = ['无头饰', '无线耳机', '蝴蝶结发夹', '复古宽发箍', '星星小发夹']

export const MII_SKIN_TONES = [
  '#ffd3ad', '#ffbea5', '#ffc58f', '#ffaa8c', '#f9b98c', '#feb66b', '#e59a68', '#de7942', '#c97a4f', '#ad5129', '#8c3c23', '#632c18',
]
export const MII_HAIR_COLORS = [
  '#2d2828', '#402010', '#5c180a', '#7c3a14', '#4e3e10', '#885818', '#d0a049', '#787880', '#a81008', '#6f42b3', '#123f66', '#0d4f59',
]
export const MII_EYE_COLORS = [
  '#4d3222', '#5a3824', '#663c2c', '#4654a8', '#387058', '#605e30', '#6c7070', '#8a5a34', '#3870a8', '#842626', '#2a82d4', '#b8842b',
]
export const MII_BROW_COLORS = ['', '#2d2828', '#402010', '#5c180a', '#7c3a14', '#885818', '#787880', '#4c1835']
export const MII_BLUSH_COLORS = ['#ff8fa3', '#f54868', '#fa7597', '#ffa6a6', '#ff7366', '#f09a74', '#fcacc9', '#e84855']
export const MII_MOUTH_COLORS = ['#c05a4e', '#d85209', '#f54849', '#b53e42', '#f09a74', '#c7546e', '#842626', '#fa7597']
export const MII_GLASSES_COLORS = ['#2d2828', '#5d391a', '#a01612', '#2e3969', '#a4601e', '#766f67', '#8d694a', '#b58b45']
export const MII_SHIRT_COLORS = [
  '#d21e14', '#ff6e19', '#ffd820', '#78d220', '#007830', '#0a48bc', '#3caade', '#f55a7d', '#7328ad', '#f4efe6', '#483818', '#181814',
]
export const MII_ACCENT_COLORS = ['#ffd820', '#ff6e19', '#f55a7d', '#7fd4c0', '#3caade', '#c5ace6', '#e0e0e0', '#78d220', '#483818', '#181814']
export const MII_PANTS_COLORS = ['#3b4458', '#2d2828', '#4654a8', '#7a5a3a', '#5c3a21', '#6c7070', '#e0e0e0', '#123f66']

export interface SliderDef {
  key: keyof OfficeAvatar
  label: string
  def: number
  leftHint?: string
  rightHint?: string
}

export const FACE_SLIDERS: SliderDef[] = [
  { key: 'headW', label: '脸部宽度', def: 50, leftHint: '窄', rightHint: '宽' },
  { key: 'headH', label: '脸部长短', def: 50, leftHint: '短圆', rightHint: '修长' },
  { key: 'headSize', label: '头部大小', def: 50, leftHint: '小头', rightHint: '大头' },
]
export const HAIR_SLIDERS: SliderDef[] = [
  { key: 'hairVol', label: '发量蓬松', def: 50, leftHint: '服帖', rightHint: '蓬松' },
]
export const BROW_SLIDERS: SliderDef[] = [
  { key: 'browThick', label: '眉毛粗细', def: 50, leftHint: '细', rightHint: '浓粗' },
  { key: 'browLen', label: '眉毛长短', def: 50, leftHint: '短', rightHint: '长' },
  { key: 'browGap', label: '两眉间距', def: 50, leftHint: '近', rightHint: '远' },
  { key: 'browY', label: '眉毛高低', def: 50, leftHint: '低', rightHint: '高' },
  { key: 'browTilt', label: '整体倾角', def: 50, leftHint: '平', rightHint: '扬' },
]
export const EYE_SLIDERS: SliderDef[] = [
  { key: 'eyeSize', label: '眼睛大小', def: 50, leftHint: '小', rightHint: '大' },
  { key: 'eyeAspect', label: '眼睛高扁', def: 50, leftHint: '扁长', rightHint: '圆高' },
  { key: 'eyeGap', label: '两眼间距', def: 50, leftHint: '近', rightHint: '远' },
  { key: 'eyeY', label: '眼睛位置', def: 50, leftHint: '上', rightHint: '下' },
  { key: 'eyeTilt', label: '眼尾倾角', def: 50, leftHint: '下垂', rightHint: '上挑' },
]
export const NOSE_SLIDERS: SliderDef[] = [
  { key: 'noseSize', label: '鼻子大小', def: 50, leftHint: '小', rightHint: '大' },
  { key: 'noseY', label: '鼻子位置', def: 50, leftHint: '上', rightHint: '下' },
]
export const MOUTH_SLIDERS: SliderDef[] = [
  { key: 'mouthW', label: '嘴巴宽窄', def: 50, leftHint: '窄', rightHint: '宽' },
  { key: 'mouthH', label: '嘴巴厚薄', def: 50, leftHint: '薄/小', rightHint: '厚/大' },
  { key: 'mouthY', label: '嘴巴位置', def: 50, leftHint: '上', rightHint: '下' },
]
export const BLUSH_SLIDERS: SliderDef[] = [
  { key: 'blushSize', label: '腮红大小', def: 50, leftHint: '小', rightHint: '大' },
  { key: 'blushAmt', label: '腮红浓度', def: 55, leftHint: '清淡', rightHint: '浓郁' },
]
export const BEARD_SLIDERS: SliderDef[] = [
  { key: 'beardSize', label: '胡子大小', def: 50, leftHint: '小', rightHint: '大' },
]
export const MOLE_SLIDERS: SliderDef[] = [
  { key: 'moleX', label: '痣左右位置', def: 50, leftHint: '左', rightHint: '右' },
  { key: 'moleY', label: '痣上下位置', def: 50, leftHint: '上', rightHint: '下' },
]
export const GLASSES_SLIDERS: SliderDef[] = [
  { key: 'glassesSize', label: '镜框大小', def: 50, leftHint: '小', rightHint: '大' },
]
export const BODY_SLIDERS: SliderDef[] = [
  { key: 'bodyH', label: '身高比例', def: 50, leftHint: '娇小', rightHint: '高挑' },
  { key: 'bodyW', label: '身材胖瘦', def: 50, leftHint: '纤细', rightHint: '圆润' },
]

export function clamp100(v: unknown, def = 50): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : def
  return Math.max(0, Math.min(100, n))
}

export function clampIdx(v: unknown, max: number, dflt: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : dflt
  return Math.max(0, Math.min(max, n))
}

export function mapRange(v: unknown, min: number, max: number, def = 50): number {
  const t = clamp100(v, def) / 100
  return min + (max - min) * t
}

export function mapSigned(v: unknown, def = 50): number {
  return (clamp100(v, def) - def) / Math.max(1, Math.max(def, 100 - def))
}

export function normalizeOfficeAvatar(input?: Partial<OfficeAvatar> | null): OfficeAvatar {
  const raw = (input || {}) as Record<string, any>
  const sp = raw.species || (raw.robot ? 'robot' : 'human')
  const species = (['human', 'robot', 'cat', 'dog', 'penguin', 'fox'].includes(sp) ? sp : 'human') as OfficeAvatar['species']

  let glasses = raw.glasses
  let accessory = typeof raw.accessory === 'number' ? raw.accessory : 0
  if (typeof glasses !== 'number') {
    if (accessory === 1) { glasses = 1; accessory = 0 }
    else if (accessory === 4) { glasses = 2; accessory = 0 }
    else if (accessory === 5) { glasses = 3; accessory = 0 }
    else if (accessory === 6) { glasses = 4; accessory = 0 }
    else glasses = 0
  } else {
    glasses = clampIdx(glasses, GLASSES_OPTIONS.length - 1, 0)
    if (accessory === 1 || accessory === 4 || accessory === 5 || accessory === 6) accessory = 0
  }

  const outfit = clampIdx(raw.outfit, OUTFIT_OPTIONS.length - 1, 0)
  const isV2 = Number(raw.avVer || 0) >= AVATAR_SCHEMA_VER
  const mp = (key: string, v: unknown) => migrateLegacyPartIndex(key, v, isV2)
  const out: OfficeAvatar = {
    robot: species === 'robot',
    species,
    avVer: AVATAR_SCHEMA_VER,
    hair: clampIdx(mp('hair', raw.hair), HAIR_OPTIONS.length - 1, 0),
    outfit,
    bodyType: raw.bodyType === 1 ? 1 : raw.bodyType === 0 ? 0 : (outfit === 7 ? 1 : 0),
    skin: typeof raw.skin === 'string' && raw.skin ? raw.skin : '#ffd3ad',
    hairColor: typeof raw.hairColor === 'string' && raw.hairColor ? raw.hairColor : '#402010',
    shirt: typeof raw.shirt === 'string' && raw.shirt ? raw.shirt : '#5b8def',
    accent: typeof raw.accent === 'string' && raw.accent ? raw.accent : '#ffd166',
    accessory: clampIdx(accessory, 8, 0),
    glasses,
    face: clampIdx(raw.face, FACE_OPTIONS.length - 1, 1),
    eyes: clampIdx(mp('eyes', raw.eyes), EYE_OPTIONS.length - 1, 0),
    brows: clampIdx(mp('brows', raw.brows), BROW_OPTIONS.length - 1, 0),
    mouth: clampIdx(mp('mouth', raw.mouth), MOUTH_OPTIONS.length - 1, 0),
    blush: clampIdx(raw.blush, 3, 1),
    eyeColor: typeof raw.eyeColor === 'string' && raw.eyeColor ? raw.eyeColor : '#4d3222',
    nose: clampIdx(mp('nose', raw.nose), NOSE_OPTIONS.length - 1, 0),
    beard: clampIdx(raw.beard, BEARD_OPTIONS.length - 1, 0),
    mole: clampIdx(raw.mole, MOLE_OPTIONS.length - 1, 0),

    pantsColor: typeof raw.pantsColor === 'string' && raw.pantsColor ? raw.pantsColor : '#46506b',
    browColor: typeof raw.browColor === 'string' ? raw.browColor : '',
    beardColor: typeof raw.beardColor === 'string' ? raw.beardColor : '',
    blushColor: typeof raw.blushColor === 'string' && raw.blushColor ? raw.blushColor : '#ff8fa3',
    mouthColor: typeof raw.mouthColor === 'string' && raw.mouthColor ? raw.mouthColor : '#c05a4e',
    glassesColor: typeof raw.glassesColor === 'string' && raw.glassesColor ? raw.glassesColor : '#3a3544',
  }
  const legacyPair = (newKey: string, oldKey: string, def: number): number => {
    if (typeof raw[newKey] === 'number') return clamp100(raw[newKey], def)
    if (typeof raw[oldKey] === 'number' && raw[oldKey] >= 0 && raw[oldKey] <= 8) return Math.round((raw[oldKey] / 8) * 100)
    return def
  }
  out.headW = clamp100(raw.headW, 50)
  out.headH = clamp100(raw.headH, 50)
  out.chinSharp = clamp100(raw.chinSharp, 35)
  out.jawW = clamp100(raw.jawW, 45)
  out.cheekFull = clamp100(raw.cheekFull, 55)
  out.foreheadH = clamp100(raw.foreheadH, 50)
  out.headSize = legacyPair('headSize', 'headScale', 50)
  out.eyeSize = legacyPair('eyeSize', 'eyeScale', 50)
  out.eyeAspect = clamp100(raw.eyeAspect, 50)
  out.eyeGap = legacyPair('eyeGap', '__never', 50)
  out.eyeY = legacyPair('eyeY', 'eyeYOff', 50)
  out.eyeTilt = clamp100(raw.eyeTilt, 50)
  out.pupilSize = clamp100(raw.pupilSize, 50)
  out.browThick = clamp100(raw.browThick, 50)
  out.browLen = clamp100(raw.browLen, 50)
  out.browGap = clamp100(raw.browGap, 50)
  out.browY = clamp100(raw.browY, 50)
  out.browTilt = clamp100(raw.browTilt, 50)
  out.noseSize = clamp100(raw.noseSize, 50)
  out.noseY = clamp100(raw.noseY, 50)
  out.noseTone = clamp100(raw.noseTone, 50)
  out.mouthW = clamp100(raw.mouthW, 50)
  out.mouthH = clamp100(raw.mouthH, 50)
  out.mouthY = legacyPair('mouthY', 'mouthYOff', 50)
  out.blushSize = clamp100(raw.blushSize, 50)
  out.blushAmt = clamp100(raw.blushAmt, 55)
  out.beardSize = clamp100(raw.beardSize, 50)
  out.moleX = clamp100(raw.moleX, 50)
  out.moleY = clamp100(raw.moleY, 50)
  out.glassesSize = clamp100(raw.glassesSize, 50)
  out.bangLen = clamp100(raw.bangLen, 50)
  out.hairVol = clamp100(raw.hairVol, 50)
  out.bodyH = clamp100(raw.bodyH, 50)
  out.bodyW = clamp100(raw.bodyW, 50)
  out.shoulderW = clamp100(raw.shoulderW, 50)
  return out
}

export interface FacePresetShape {
  headW: number; headH: number; chinSharp: number; jawW: number; cheekFull: number
}
export const FACE_SHAPE_PRESETS: FacePresetShape[] = Array.from({ length: FACE_OPTIONS.length }, () => ({
  headW: 50, headH: 50, chinSharp: 35, jawW: 45, cheekFull: 55,
}))

export interface AvatarStylePreset {
  label: string
  sub: string
  patch: Partial<OfficeAvatar>
}

export const AVATAR_STYLE_PRESETS: AvatarStylePreset[] = [
  {
    label: '元气少年', sub: '利落短发 · 温柔圆瞳',
    patch: { avVer: 2, species: 'human', robot: false, bodyType: 0, hair: 0, hairColor: '#3a2b28', eyes: 0, brows: 0, nose: 0, mouth: 0, face: 1, headW: 50, headH: 50, skin: '#f9dcc2', shirt: '#4f86c6', accent: '#ffd166', outfit: 0, accessory: 0, glasses: 0, blush: 1, eyeColor: '#4d3222', beard: 0, mole: 0 },
  },
  {
    label: '温柔学姐', sub: '柔顺长直发 · 柔和杏眼',
    patch: { avVer: 2, species: 'human', robot: false, bodyType: 1, hair: 15, hairColor: '#563b2e', eyes: 1, brows: 1, nose: 0, mouth: 0, face: 1, headW: 50, headH: 50, skin: '#fde8d7', shirt: '#e06d53', accent: '#ffd166', outfit: 6, accessory: 0, glasses: 0, blush: 1, eyeColor: '#4a2e1c', blushColor: '#ff9aa8', beard: 0, mole: 0 },
  },
  {
    label: '甜酷双丸子', sub: '双丸子头 · 弯月笑眼',
    patch: { avVer: 2, species: 'human', robot: false, bodyType: 1, hair: 13, hairColor: '#a3322f', eyes: 10, brows: 0, nose: 1, mouth: 1, face: 0, headW: 52, headH: 48, skin: '#fde8d7', shirt: '#e05d8f', accent: '#ffd166', outfit: 4, accessory: 0, glasses: 0, blush: 2, eyeColor: '#4d3222', blushColor: '#f47c8a', beard: 0, mole: 0 },
  },
  {
    label: '酷帅极客', sub: '碎发短发 · 半框眼镜',
    patch: { avVer: 2, species: 'human', robot: false, bodyType: 0, hair: 1, hairColor: '#26222a', eyes: 8, brows: 4, nose: 3, mouth: 7, face: 7, headW: 52, headH: 50, skin: '#f4cda6', shirt: '#3b4458', accent: '#4db6a3', outfit: 3, accessory: 0, glasses: 8, glassesColor: '#1f2430', blush: 0, eyeColor: '#3b2b22', beard: 0, mole: 0 },
  },
  {
    label: '胡子大叔', sub: '侧分短发 · 络腮胡',
    patch: { avVer: 2, species: 'human', robot: false, bodyType: 0, hair: 2, hairColor: '#3a2b28', eyes: 3, brows: 2, nose: 2, mouth: 7, face: 13, headW: 58, headH: 50, skin: '#eab58c', shirt: '#6bcb77', accent: '#f4d35e', outfit: 2, accessory: 0, glasses: 0, blush: 0, eyeColor: '#3b2921', beard: 3, beardSize: 56, beardColor: '', mole: 0 },
  },
  {
    label: '文艺眼镜娘', sub: '齐刘海短发 · 细边圆框',
    patch: { avVer: 2, species: 'human', robot: false, bodyType: 1, hair: 9, hairColor: '#774f38', eyes: 1, brows: 3, nose: 1, mouth: 0, face: 5, headW: 50, headH: 50, skin: '#f9dcc2', shirt: '#9b72cf', accent: '#ffd166', outfit: 2, accessory: 3, glasses: 1, glassesColor: '#b58b45', blush: 1, eyeColor: '#4b3420', beard: 0, mole: 0 },
  },
  {
    label: '阳光运动派', sub: '自然短碎发 · 露齿笑',
    patch: { avVer: 2, species: 'human', robot: false, bodyType: 0, hair: 4, hairColor: '#26222a', eyes: 2, brows: 0, nose: 0, mouth: 4, face: 0, headW: 54, headH: 50, skin: '#dba079', shirt: '#4db6a3', accent: '#ffd166', outfit: 5, accessory: 0, glasses: 0, blush: 1, eyeColor: '#4d3222', beard: 0, mole: 0 },
  },
  {
    label: '软萌羊毛卷', sub: '法式卷中发 · 元气圆眸',
    patch: { avVer: 2, species: 'human', robot: false, bodyType: 1, hair: 19, hairColor: '#c79252', eyes: 4, brows: 1, nose: 1, mouth: 0, face: 0, headW: 56, headH: 46, skin: '#fde8d7', shirt: '#f2a65a', accent: '#ff8fab', outfit: 7, accessory: 0, glasses: 0, blush: 2, eyeColor: '#6e4224', blushColor: '#ff9aa8', beard: 0, mole: 0 },
  },
]

export function randomFaceParams(rng: () => number = Math.random): Partial<OfficeAvatar> {
  const ri = (n: number) => Math.floor(rng() * n)
  const rSpan = (base: number, spread: number) => Math.max(0, Math.min(100, Math.round(base + (rng() - 0.5) * 2 * spread)))
  return {
    face: ri(FACE_OPTIONS.length),
    headW: rSpan(50, 10),
    headH: rSpan(50, 10),
    headSize: rSpan(50, 8),
    eyes: ri(EYE_OPTIONS.length),
    eyeSize: rSpan(50, 10),
    eyeAspect: rSpan(50, 12),
    eyeGap: rSpan(50, 10),
    eyeY: rSpan(50, 10),
    eyeTilt: rSpan(50, 10),
    brows: ri(BROW_OPTIONS.length),
    browThick: rSpan(50, 10),
    browLen: rSpan(50, 10),
    browGap: rSpan(50, 10),
    browY: rSpan(50, 10),
    browTilt: rSpan(50, 10),
    nose: ri(NOSE_OPTIONS.length - 1),
    noseSize: rSpan(50, 10),
    noseY: rSpan(50, 10),
    mouth: ri(MOUTH_OPTIONS.length),
    mouthW: rSpan(50, 10),
    mouthH: rSpan(50, 10),
    mouthY: rSpan(50, 10),
    blush: rng() < 0.4 ? 0 : 1 + ri(3),
    blushColor: MII_BLUSH_COLORS[ri(MII_BLUSH_COLORS.length)]!,
    eyeColor: MII_EYE_COLORS[ri(5)]!,
    mouthColor: MII_MOUTH_COLORS[ri(5)]!,
    beard: rng() < 0.8 ? 0 : ri(BEARD_OPTIONS.length),
    mole: rng() < 0.85 ? 0 : 1 + ri(3),
    glasses: rng() < 0.75 ? 0 : 1 + ri(GLASSES_OPTIONS.length - 1),
    glassesSize: rSpan(50, 8),
    moleX: rSpan(50, 30),
    moleY: rSpan(50, 20),
  }
}

export function randomHairParams(rng: () => number = Math.random): Partial<OfficeAvatar> {
  const ri = (n: number) => Math.floor(rng() * n)
  return {
    hair: ri(HAIR_OPTIONS.length),
    hairColor: MII_HAIR_COLORS[ri(MII_HAIR_COLORS.length)]!,
    hairVol: Math.round(40 + rng() * 24),
  }
}

export function defaultFaceParams(): Partial<OfficeAvatar> {
  return {
    face: 1,
    headW: 50, headH: 50, chinSharp: 35, jawW: 45, cheekFull: 55, headSize: 50,
    eyes: 0, eyeSize: 50, eyeAspect: 50, eyeGap: 50, eyeY: 50, eyeTilt: 50, pupilSize: 50,
    brows: 0, browThick: 50, browLen: 50, browGap: 50, browY: 50, browTilt: 50,
    nose: 0, noseSize: 50, noseY: 50, noseTone: 50, mouth: 0, mouthW: 50, mouthH: 50, mouthY: 50,
    blush: 1, blushSize: 50, blushAmt: 55, blushColor: '#ff8fa3', eyeColor: '#4d3222', mouthColor: '#c05a4e',
    beard: 0, mole: 0, glasses: 0, glassesSize: 50,
    moleX: 50, moleY: 50,
  }
}

// —— 精选人类部件库索引版本与旧序号迁移（与后端 runtime.ts AVATAR_PART_LEGACY_MAP 保持完全一致）——
export const AVATAR_SCHEMA_VER = 2
export const LEGACY_AVATAR_PART_MAP: Record<string, number[]> = {
  hair: [8, 8, 9, 14, 15, 5, 10, 9, 3, 18, 7, 9, 0, 16, 1, 1, 12, 18, 13, 8, 0, 17, 12, 9, 3, 7, 4, 0, 10, 9, 8, 6],
  eyes: [0, 1, 2, 0, 10, 6, 1, 11, 3, 10, 5, 6, 0, 8, 4, 1, 3, 10, 7, 9, 2, 8, 10, 0],
  brows: [0, 1, 2, 3, 1, 8, 4, 5, 6, 3, 1, 7, 8, 3, 9, 0],
  nose: [0, 1, 2, 0, 4, 3, 2, 1, 4, 3, 6, 7],
  mouth: [0, 2, 4, 0, 5, 7, 8, 3, 11, 4, 0, 1, 6, 10, 0, 11, 8, 1, 8, 4],
}

export function migrateLegacyPartIndex(key: string, v: unknown, isV2: boolean): unknown {
  if (isV2 || typeof v !== 'number' || !Number.isFinite(v)) return v
  const table = LEGACY_AVATAR_PART_MAP[key]
  if (!table) return v
  const i = Math.max(0, Math.min(table.length - 1, Math.round(v)))
  return table[i]!
}

export const AVATAR_INT_RANGES: Record<string, [number, number, number]> = {
  hair: [0, HAIR_OPTIONS.length - 1, 0], outfit: [0, 7, 0], bodyType: [0, 1, 0], accessory: [0, 8, 0],
  glasses: [0, GLASSES_OPTIONS.length - 1, 0],
  face: [0, FACE_OPTIONS.length - 1, 1], eyes: [0, EYE_OPTIONS.length - 1, 0], brows: [0, BROW_OPTIONS.length - 1, 0],
  mouth: [0, MOUTH_OPTIONS.length - 1, 0], blush: [0, 3, 1], nose: [0, NOSE_OPTIONS.length - 1, 0],
  beard: [0, BEARD_OPTIONS.length - 1, 0], mole: [0, 3, 0],
  headW: [0, 100, 50], headH: [0, 100, 50], chinSharp: [0, 100, 35], jawW: [0, 100, 45],
  cheekFull: [0, 100, 55], foreheadH: [0, 100, 50], headSize: [0, 100, 50],
  eyeSize: [0, 100, 50], eyeAspect: [0, 100, 50], eyeGap: [0, 100, 50], eyeY: [0, 100, 50], eyeTilt: [0, 100, 50], pupilSize: [0, 100, 50],
  browThick: [0, 100, 50], browLen: [0, 100, 50], browGap: [0, 100, 50], browY: [0, 100, 50], browTilt: [0, 100, 50],
  noseSize: [0, 100, 50], noseY: [0, 100, 50], noseTone: [0, 100, 50],
  mouthW: [0, 100, 50], mouthH: [0, 100, 50], mouthY: [0, 100, 50],
  blushSize: [0, 100, 50], blushAmt: [0, 100, 55], beardSize: [0, 100, 50],
  moleX: [0, 100, 50], moleY: [0, 100, 50], glassesSize: [0, 100, 50],
  bangLen: [0, 100, 50], hairVol: [0, 100, 50], bodyH: [0, 100, 50], bodyW: [0, 100, 50], shoulderW: [0, 100, 50],
}
