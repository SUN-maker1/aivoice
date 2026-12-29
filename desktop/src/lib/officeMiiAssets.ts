// 人森官方模型与部件资源层：GLB 懒加载与静态烘焙缓存、五官通道染色合成器、发丝纹理缓存。
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import type { OfficeAvatar } from './officeTypes'
import { mapRange, normalizeOfficeAvatar } from './officeAvatarParts'
import { OFFICE_MII_META, type OfficeMiiExprMeta } from './officeMiiMetaData'
import {
  BROW_PARTS, EYE_PARTS, FACE_HEAD_MODELS, GLASS_MODELS, HAIR_MODELS, MOUTH_PARTS,
} from './officeMiiCatalog'
import type { SpriteMood } from './officeSprites'

export type OfficeMiiSex = 'm' | 'f'

export function officeMiiAssetUrl(rel: string): string {
  const custom = (globalThis as Record<string, unknown>).__OFFICE_MII_ASSET_BASE__
  const base = (typeof custom === 'string' && custom ? custom : `${import.meta.env.BASE_URL || '/desktop/'}office-mii/`).replace(/\/*$/, '/')
  return base + rel.replace(/^\//, '')
}

let loader: GLTFLoader | null = null
function getLoader(): GLTFLoader {
  if (!loader) {
    loader = new GLTFLoader()
    loader.setMeshoptDecoder(MeshoptDecoder)
  }
  return loader
}

const changeListeners = new Set<() => void>()
let notifyQueued = false
export function onOfficeMiiAssetsChange(cb: () => void): () => void {
  changeListeners.add(cb)
  return () => changeListeners.delete(cb)
}
function notifyAssetsChanged(): void {
  if (notifyQueued) return
  notifyQueued = true
  queueMicrotask(() => {
    notifyQueued = false
    for (const cb of [...changeListeners]) {
      try { cb() } catch { /* ignore listener error */ }
    }
  })
}

const imagePromises = new Map<string, Promise<HTMLImageElement>>()
const imageReady = new Map<string, HTMLImageElement>()
export function loadPartImage(rel: string): Promise<HTMLImageElement> {
  const key = officeMiiAssetUrl(rel)
  let p = imagePromises.get(key)
  if (!p) {
    p = new Promise<HTMLImageElement>((res, rej) => {
      const im = new Image()
      im.crossOrigin = 'anonymous'
      im.onload = () => { imageReady.set(key, im); res(im); notifyAssetsChanged() }
      im.onerror = (e) => rej(e)
      im.src = key
    })
    imagePromises.set(key, p)
    p.catch(() => imagePromises.delete(key))
  }
  return p
}
function getImageSync(rel: string): HTMLImageElement | undefined {
  return imageReady.get(officeMiiAssetUrl(rel))
}

export interface BakedGeo { geometry: THREE.BufferGeometry }
export interface HeadTemplate {
  headGeo: THREE.BufferGeometry
  maskGeo: THREE.BufferGeometry
  headCenter: [number, number, number]
  headSizeY: number
  earLeftGeo: THREE.BufferGeometry
  earRightGeo: THREE.BufferGeometry
  sockPos: Record<string, [number, number, number]>
  sockQuat: Record<string, [number, number, number, number]>
}
export interface SimpleGeosTemplate { geos: THREE.BufferGeometry[] }
export interface NoseTemplate { lineGeo: THREE.BufferGeometry | null; volGeos: THREE.BufferGeometry[]; iconMat: THREE.MeshBasicMaterial | null }
export interface GlassTemplate { frameGeos: THREE.BufferGeometry[]; lensGeos: THREE.BufferGeometry[] }
export interface HairTemplate { geos: THREE.BufferGeometry[] }

export interface BodyTemplate {
  gltfScene: THREE.Group
  animations: THREE.AnimationClip[]
  normScale: number
  soleOffsetY: number
  hipBaseY: number
  ankleBaseY: number
  neckBaseY: number
  shoulderBaseX: number
  shoulderBaseY: number
}

const gltfPromises = new Map<string, Promise<any>>()
function loadRawGlb(path: string): Promise<any> {
  let p = gltfPromises.get(path)
  if (!p) {
    p = new Promise((res, rej) => {
      getLoader().load(officeMiiAssetUrl(path), (g) => { notifyAssetsChanged(); res(g) }, undefined, rej)
    })
    gltfPromises.set(path, p)
    p.catch(() => gltfPromises.delete(path))
  }
  return p
}

function bakeMeshGeometry(src: THREE.SkinnedMesh, keepUv = true): THREE.BufferGeometry {
  const geo = src.geometry.clone()
  const bones = src.skeleton.bones
  const C = bones.map((b, i) => b.matrixWorld.clone().multiply(src.skeleton.boneInverses[i]!))
  const pos = geo.attributes.position!
  const jnt = geo.attributes.skinIndex!, wt = geo.attributes.skinWeight!
  const v = new THREE.Vector3(), tmp = new THREE.Vector3()
  for (let i = 0; i < pos.count; i++) {
    v.set(0, 0, 0)
    const idxs = [jnt.getX(i), jnt.getY(i), jnt.getZ(i), jnt.getW(i)]
    const wts = [wt.getX(i), wt.getY(i), wt.getZ(i), wt.getW(i)]
    for (let k = 0; k < 4; k++) {
      const cm = C[idxs[k]!]
      if (wts[k]! > 0 && cm) {
        tmp.fromBufferAttribute(pos, i).applyMatrix4(cm)
        v.addScaledVector(tmp, wts[k]!)
      }
    }
    pos.setXYZ(i, v.x, v.y, v.z)
  }
  for (const key of Object.keys(geo.attributes)) {
    if (key !== 'position' && key !== 'normal' && !(keepUv && key === 'uv')) geo.deleteAttribute(key)
  }
  geo.computeVertexNormals()
  geo.computeBoundingBox()
  geo.computeBoundingSphere()
  geo.userData.shared = true
  return geo
}

function markSharedGeo(g: THREE.BufferGeometry): THREE.BufferGeometry {
  g.userData.shared = true
  return g
}

function findSocketTransforms(scene: THREE.Object3D) {
  const sockPos: Record<string, [number, number, number]> = {}
  const sockQuat: Record<string, [number, number, number, number]> = {}
  scene.traverse((o) => {
    if (o.name.startsWith('set_')) {
      const p = o.getWorldPosition(new THREE.Vector3())
      const q = o.getWorldQuaternion(new THREE.Quaternion())
      const key = o.name.slice(4)
      sockPos[key] = [p.x, p.y, p.z]
      sockQuat[key] = [q.x, q.y, q.z, q.w]
    }
  })
  return { sockPos, sockQuat }
}

function buildEarGeosForHead(earGeo: THREE.BufferGeometry, sockPos: [number, number, number], sockQuat: [number, number, number, number]): [THREE.BufferGeometry, THREE.BufferGeometry] {
  const R = new THREE.Matrix4().makeRotationFromQuaternion(new THREE.Quaternion(...sockQuat))
  const right = earGeo.clone()
  right.applyMatrix4(R)
  right.translate(sockPos[0], sockPos[1], sockPos[2])
  markSharedGeo(right)
  const left = earGeo.clone()
  left.scale(-1, 1, 1)
  left.applyMatrix4(R)
  left.translate(-sockPos[0], sockPos[1], sockPos[2])
  markSharedGeo(left)
  return [left, right]
}

const resolvedMap = new Map<string, unknown>()
function trackResolved<T>(key: string, p: Promise<T>): Promise<T> {
  p.then((v) => { resolvedMap.set(key, v) }).catch(() => { /* ignore */ })
  return p
}
export function peekResolvedTemplate<T>(key: string): T | undefined {
  return resolvedMap.get(key) as T | undefined
}

const headTemplates = new Map<number, Promise<HeadTemplate>>()
const hairTemplates = new Map<string, Promise<HairTemplate>>()
const noseTemplates = new Map<number, Promise<NoseTemplate>>()
const glassTemplates = new Map<number, Promise<GlassTemplate>>()
const beardTemplates = new Map<number, Promise<SimpleGeosTemplate>>()
const bodyTemplates = new Map<OfficeMiiSex, Promise<BodyTemplate>>()

let earBasePromise: Promise<THREE.BufferGeometry> | null = null
function loadEarBase(): Promise<THREE.BufferGeometry> {
  if (!earBasePromise) {
    earBasePromise = loadRawGlb('glb/ear/MiiEar00.glb').then((g) => {
      const skels = new Set<THREE.Skeleton>()
      g.scene.traverse((o: THREE.Object3D) => { const m = o as THREE.SkinnedMesh; if (m.isSkinnedMesh) skels.add(m.skeleton) })
      for (const s of skels) s.pose()
      g.scene.updateMatrixWorld(true)
      let src: THREE.SkinnedMesh | null = null
      g.scene.traverse((o: THREE.Object3D) => { const m = o as THREE.SkinnedMesh; if (!src && m.isSkinnedMesh) src = m })
      return bakeMeshGeometry(src!)
    })
  }
  return earBasePromise
}

function loadHeadTemplateRaw(headIdx: number): Promise<HeadTemplate> {
  const model = FACE_HEAD_MODELS[headIdx] ?? 0
  let p = headTemplates.get(model)
  if (!p) {
    p = Promise.all([loadRawGlb(`glb/head/MiiHead${String(model).padStart(2, '0')}.glb`), loadEarBase()]).then(([g, earBase]) => {
      g.scene.updateMatrixWorld(true)
      const { sockPos, sockQuat } = findSocketTransforms(g.scene)
      let headSrc: THREE.SkinnedMesh | null = null
      let maskSrc: THREE.SkinnedMesh | null = null
      g.scene.traverse((o: THREE.Object3D) => {
        const m = o as THREE.SkinnedMesh
        if (!m.isSkinnedMesh) return
        if (m.name.startsWith('Head__') || m.name === 'Head') { if (!headSrc) headSrc = m }
        else if (m.name.startsWith('Mask')) { if (!maskSrc) maskSrc = m }
      })
      const headGeo = bakeMeshGeometry(headSrc!)
      const maskGeo = bakeMeshGeometry(maskSrc!)
      const bb = headGeo.boundingBox!
      const center = bb.getCenter(new THREE.Vector3())
      const earPos = sockPos.ear || [bb.max.x, 0.23, 0]
      const earQuat = sockQuat.ear || [0, 0, 0, 1]
      const [earLeftGeo, earRightGeo] = buildEarGeosForHead(earBase, earPos as [number, number, number], earQuat as [number, number, number, number])
      const ht: HeadTemplate = {
        headGeo, maskGeo,
        headCenter: [center.x, center.y, center.z],
        headSizeY: bb.max.y - bb.min.y,
        earLeftGeo, earRightGeo,
        sockPos, sockQuat,
      }
      return ht
    })
    headTemplates.set(model, p)
    p.catch(() => headTemplates.delete(model))
  }
  return p
}

function loadHairTemplateRaw(hairIdx: number): Promise<HairTemplate> {
  const base = HAIR_MODELS[hairIdx] || HAIR_MODELS[0]!
  let p = hairTemplates.get(base)
  if (!p) {
    p = Promise.all([
      loadRawGlb(`glb/hair/${base}.glb`),
      loadPartImage(`hair_tex/${base}.png`).catch(() => null),
    ]).then(([g]) => {
      g.scene.updateMatrixWorld(true)
      const geos: THREE.BufferGeometry[] = []
      const isSub = (obj: THREE.Object3D): boolean => {
        let cur: THREE.Object3D | null = obj
        while (cur && cur !== g.scene) {
          if (cur.name.includes('Hat') || cur.name.endsWith('_Flip')) return true
          cur = cur.parent
        }
        return false
      }
      g.scene.traverse((o: THREE.Object3D) => {
        const m = o as THREE.SkinnedMesh
        if (!m.isSkinnedMesh || m.name.startsWith('UnderCut')) return
        if (isSub(m)) return
        geos.push(bakeMeshGeometry(m, true))
      })
      const tpl: HairTemplate = { geos: geos.map((geo) => (geo.userData.shared = true, geo)) }
      return tpl
    })
    hairTemplates.set(base, p)
    p.catch(() => hairTemplates.delete(base))
  }
  return p
}

function tightCropIcon(im: HTMLImageElement): HTMLCanvasElement {
  const cc = document.createElement('canvas')
  cc.width = im.width; cc.height = im.height
  const cx = cc.getContext('2d')!
  cx.drawImage(im, 0, 0)
  const d = cx.getImageData(0, 0, cc.width, cc.height).data
  let x0 = cc.width, y0 = cc.height, x1 = 0, y1 = 0
  for (let y = 0; y < cc.height; y++) {
    for (let x = 0; x < cc.width; x++) {
      if (d[(y * cc.width + x) * 4 + 3]! > 8) {
        if (x < x0) x0 = x; if (x > x1) x1 = x
        if (y < y0) y0 = y; if (y > y1) y1 = y
      }
    }
  }
  const pad = 2
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad)
  x1 = Math.min(cc.width, x1 + 1 + pad); y1 = Math.min(cc.height, y1 + 1 + pad)
  const crop = document.createElement('canvas')
  crop.width = Math.max(1, x1 - x0); crop.height = Math.max(1, y1 - y0)
  const cctx = crop.getContext('2d')!
  cctx.drawImage(im, x0, y0, crop.width, crop.height, 0, 0, crop.width, crop.height)
  // Convert black ink + alpha to white RGB + alpha so material.color can tint freely
  const id = cctx.getImageData(0, 0, crop.width, crop.height)
  for (let i = 0; i < id.data.length; i += 4) {
    id.data[i] = 255; id.data[i + 1] = 255; id.data[i + 2] = 255
  }
  cctx.putImageData(id, 0, 0)
  return crop
}

function loadNoseTemplateRaw(noseModel: number): Promise<NoseTemplate> {
  let p = noseTemplates.get(noseModel)
  if (!p) {
    const nn = String(noseModel).padStart(2, '0')
    p = Promise.all([
      loadRawGlb(`glb/nose/MiiNose${nn}.glb`),
      loadPartImage(`nose_icon/Nose${nn}.png`),
    ]).then(([g, im]) => {
      g.scene.updateMatrixWorld(true)
      let lineGeo: THREE.BufferGeometry | null = null
      const volGeos: THREE.BufferGeometry[] = []
      g.scene.traverse((o: THREE.Object3D) => {
        const m = o as THREE.SkinnedMesh
        if (!m.isSkinnedMesh) return
        const geo = bakeMeshGeometry(m, false)
        if (m.name.startsWith('NoseLine')) lineGeo = geo
        else volGeos.push(geo)
      })
      let iconMat: THREE.MeshBasicMaterial | null = null
      if (lineGeo) {
        const geo = lineGeo as THREE.BufferGeometry
        const bb = geo.boundingBox!
        const pos = geo.attributes.position!
        const uv = new Float32Array(pos.count * 2)
        for (let i = 0; i < pos.count; i++) {
          uv[i * 2] = (pos.getX(i) - bb.min.x) / Math.max(1e-6, bb.max.x - bb.min.x)
          uv[i * 2 + 1] = (pos.getY(i) - bb.min.y) / Math.max(1e-6, bb.max.y - bb.min.y)
        }
        geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2))
        const crop = tightCropIcon(im)
        const tex = new THREE.CanvasTexture(crop)
        tex.colorSpace = THREE.SRGBColorSpace
        tex.flipY = true
        tex.userData.shared = true
        iconMat = new THREE.MeshBasicMaterial({ map: tex, color: '#2d232b', side: THREE.DoubleSide, transparent: true, toneMapped: false })
        iconMat.userData.shared = true
      }
      return { lineGeo, volGeos, iconMat }
    })
    noseTemplates.set(noseModel, p)
    p.catch(() => noseTemplates.delete(noseModel))
  }
  return p
}

function loadGlassTemplateRaw(glassModel: number): Promise<GlassTemplate> {
  let p = glassTemplates.get(glassModel)
  if (!p) {
    p = loadRawGlb(`glb/glass/MiiGlass${String(glassModel).padStart(2, '0')}.glb`).then((g) => {
      g.scene.updateMatrixWorld(true)
      const frameGeos: THREE.BufferGeometry[] = []
      const lensGeos: THREE.BufferGeometry[] = []
      g.scene.traverse((o: THREE.Object3D) => {
        const m = o as THREE.SkinnedMesh
        if (!m.isSkinnedMesh) return
        if (m.name.startsWith('Opa')) return
        const geo = bakeMeshGeometry(m, false)
        if (m.name.startsWith('Trs')) lensGeos.push(geo)
        else frameGeos.push(geo)
      })
      return { frameGeos, lensGeos }
    })
    glassTemplates.set(glassModel, p)
    p.catch(() => glassTemplates.delete(glassModel))
  }
  return p
}

function loadBeardTemplateRaw(beardModel: number): Promise<SimpleGeosTemplate> {
  let p = beardTemplates.get(beardModel)
  if (!p) {
    p = loadRawGlb(`glb/beard/MiiBeard${String(beardModel).padStart(2, '0')}.glb`).then((g) => {
      g.scene.updateMatrixWorld(true)
      const geos: THREE.BufferGeometry[] = []
      g.scene.traverse((o: THREE.Object3D) => {
        const m = o as THREE.SkinnedMesh
        if (m.isSkinnedMesh) geos.push(bakeMeshGeometry(m, false))
      })
      return { geos }
    })
    beardTemplates.set(beardModel, p)
    p.catch(() => beardTemplates.delete(beardModel))
  }
  return p
}

function manualSkinPos(mesh: THREE.SkinnedMesh, i: number, out: THREE.Vector3): THREE.Vector3 {
  const geo = mesh.geometry
  const pos = geo.attributes.position!
  const jnt = geo.attributes.skinIndex!, wt = geo.attributes.skinWeight!
  const bones = mesh.skeleton.bones, inv = mesh.skeleton.boneInverses
  out.set(0, 0, 0)
  const tmp = new THREE.Vector3(), m = new THREE.Matrix4()
  const pairs = [[jnt.getX(i), wt.getX(i)], [jnt.getY(i), wt.getY(i)], [jnt.getZ(i), wt.getZ(i)], [jnt.getW(i), wt.getW(i)]]
  for (const [bi, w] of pairs) {
    if (w! <= 0 || !bones[bi!]) continue
    m.multiplyMatrices(bones[bi!]!.matrixWorld, inv[bi!]!)
    tmp.fromBufferAttribute(pos, i).applyMatrix4(m)
    out.addScaledVector(tmp, w!)
  }
  return out
}

function loadBodyTemplateRaw(sex: OfficeMiiSex): Promise<BodyTemplate> {
  let p = bodyTemplates.get(sex)
  if (!p) {
    p = loadRawGlb(`glb/body/miiBody${sex === 'm' ? 'M' : 'F'}_switch.glb`).then((g) => {
      const scene: THREE.Group = g.scene
      const mixer = new THREE.AnimationMixer(scene)
      const clip = g.animations.find((c: THREE.AnimationClip) => c.name === 'Pose.01') || g.animations[0]
      const action = mixer.clipAction(clip)
      action.play(); action.time = 0.3; action.timeScale = 0; action.paused = true
      mixer.update(0)
      scene.updateMatrixWorld(true)
      const meshes: THREE.SkinnedMesh[] = []
      scene.traverse((o: THREE.Object3D) => { const m = o as THREE.SkinnedMesh; if (m.isSkinnedMesh) meshes.push(m) })
      let minY = Infinity
      const v = new THREE.Vector3()
      for (const mesh of meshes) {
        for (let i = 0; i < mesh.geometry.attributes.position!.count; i++) {
          manualSkinPos(mesh, i, v)
          if (v.y < minY) minY = v.y
        }
      }
      const wy = (name: string) => scene.getObjectByName(name)!.getWorldPosition(new THREE.Vector3()).y
      const wx = (name: string) => scene.getObjectByName(name)!.getWorldPosition(new THREE.Vector3()).x
      const headBoneY = wy('head')
      const rawH = Math.max(1, headBoneY - minY)
      const normScale = 1.02 / rawH
      const soleOffsetY = -minY * normScale
      const hipBaseY = (wy('foot_l1') - minY) * normScale
      const ankleBaseY = (wy('ankle_l') - minY) * normScale
      const neckBaseY = (headBoneY - minY) * normScale
      const shoulderBaseX = Math.abs(wx('arm_l1'))
      const shoulderBaseY = (wy('arm_l1') - minY) * normScale
      return {
        gltfScene: scene, animations: g.animations as THREE.AnimationClip[],
        normScale, soleOffsetY, hipBaseY, ankleBaseY, neckBaseY, shoulderBaseX, shoulderBaseY,
      }
    })
    bodyTemplates.set(sex, p)
    p.catch(() => bodyTemplates.delete(sex))
  }
  return p
}

export function sexForAvatar(a: OfficeAvatar): OfficeMiiSex {
  return a.bodyType === 1 || (a.bodyType === undefined && a.outfit === 7) ? 'f' : 'm'
}

// —— 五官通道染色与合成 ——
function hexToLin(hex: string): [number, number, number] {
  const n = parseInt(String(hex || '#888888').replace('#', ''), 16)
  const toL = (v: number) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4) }
  return [toL((n >> 16) & 255), toL((n >> 8) & 255), toL(n & 255)]
}
function linToSrgbByte(x: number): number {
  x = Math.max(0, Math.min(1, x))
  const s = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055
  return Math.round(s * 255)
}

type SpriteOpt = { eyeLin?: [number, number, number]; mouthLin?: [number, number, number]; fillLin?: [number, number, number]; dropLip?: boolean; useHighlight?: boolean }
const spriteCache = new Map<string, HTMLCanvasElement>()
const SPRITE_CACHE_MAX = 260

export function spriteRelFor(cat: string, texIdx: number, dropLip = false): string {
  const pad = (cat === 'Eye' || cat === 'Mouth') ? 3 : 2
  const num = String(texIdx).padStart(pad, '0')
  if (cat === 'Mouth' && dropLip) return `parts/Mouth${num}_NoLip.png`
  return `parts/${cat}${num}.png`
}

function buildSpriteSync(cat: string, opt: SpriteOpt, im: HTMLImageElement): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = im.width; c.height = im.height
  const ctx = c.getContext('2d')!
  ctx.drawImage(im, 0, 0)
  const id = ctx.getImageData(0, 0, c.width, c.height)
  const d = id.data
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i]!, g = d[i + 1]!, b = d[i + 2]!, a = d[i + 3]!
    const rf = r / 255, gf = g / 255, bf = b / 255
    let A = a / 255
    if (cat === 'Eye') {
      const ec = opt.eyeLin || [0.05, 0.03, 0.02]
      const lc = [0.028, 0.02, 0.032]
      const R = rf * lc[0] + gf + bf * ec[0], G = rf * lc[1] + gf + bf * ec[1], B = rf * lc[2] + gf + bf * ec[2]
      d[i] = linToSrgbByte(R); d[i + 1] = linToSrgbByte(G); d[i + 2] = linToSrgbByte(B)
    } else if (cat === 'Mouth') {
      const mc = opt.mouthLin || [0.6, 0.12, 0.12]
      if (opt.dropLip) {
        const drop = ((r > 0 || g > 0) && b === 0) ? 1 : 0
        d[i] = linToSrgbByte(bf); d[i + 1] = linToSrgbByte(bf); d[i + 2] = linToSrgbByte(bf)
        A = (a / 255) * (1 - drop)
      } else {
        d[i] = linToSrgbByte(rf * mc[0] + gf * mc[0] + bf)
        d[i + 1] = linToSrgbByte(rf * mc[1] + gf * mc[1] + bf)
        d[i + 2] = linToSrgbByte(rf * mc[2] + gf * mc[2] + bf)
      }
    } else {
      const fc = opt.fillLin || [0.02, 0.015, 0.02]
      d[i] = linToSrgbByte(fc[0]); d[i + 1] = linToSrgbByte(fc[1]); d[i + 2] = linToSrgbByte(fc[2])
      A = cat === 'BeardShort' ? Math.max(rf, gf) : rf
    }
    d[i + 3] = Math.round(Math.max(0, Math.min(1, A)) * 255)
  }
  ctx.putImageData(id, 0, 0)
  return c
}

export function getPartSpriteSync(cat: string, texIdx: number, opt: SpriteOpt = {}): HTMLCanvasElement | undefined {
  const isMouthNoLipFile = cat === 'Mouth' && !!opt.dropLip && OFFICE_MII_META.nolipMouths.includes(texIdx)
  const actualDrop = cat === 'Mouth' && !!opt.dropLip && isMouthNoLipFile ? false : (cat === 'Mouth' ? !!opt.dropLip : false)
  const rel = spriteRelFor(cat, texIdx, isMouthNoLipFile)
  const key = `${cat}|${texIdx}|${rel}|${JSON.stringify(opt)}`
  const hit = spriteCache.get(key)
  if (hit) return hit
  const im = getImageSync(rel)
  if (!im) {
    loadPartImage(rel).catch(() => null)
    return undefined
  }
  const canvas = buildSpriteSync(cat, { ...opt, dropLip: actualDrop }, im)
  if (spriteCache.size >= SPRITE_CACHE_MAX) {
    const oldest = spriteCache.keys().next().value
    if (oldest !== undefined) spriteCache.delete(oldest)
  }
  spriteCache.set(key, canvas)
  return canvas
}

const inkBoxCache = new WeakMap<HTMLCanvasElement, { cx: number; cy: number; w: number; h: number }>()
function getInkBox(sprite: HTMLCanvasElement): { cx: number; cy: number; w: number; h: number } {
  const hit = inkBoxCache.get(sprite)
  if (hit) return hit
  const data = sprite.getContext('2d')!.getImageData(0, 0, sprite.width, sprite.height).data
  let x0 = sprite.width, y0 = sprite.height, x1 = 0, y1 = 0
  for (let y = 0; y < sprite.height; y++) {
    for (let x = 0; x < sprite.width; x++) {
      if (data[(y * sprite.width + x) * 4 + 3]! > 18) {
        if (x < x0) x0 = x; if (x > x1) x1 = x
        if (y < y0) y0 = y; if (y > y1) y1 = y
      }
    }
  }
  const box = (x1 >= x0 && y1 >= y0)
    ? { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w: Math.max(1, x1 - x0 + 1), h: Math.max(1, y1 - y0 + 1) }
    : { cx: sprite.width / 2, cy: sprite.height / 2, w: sprite.width, h: sprite.height }
  inkBoxCache.set(sprite, box)
  return box
}

/** 以部件「墨迹中心」对齐目标点，按目标墨迹宽高绘制（不受 PNG 透明留白与偏心影响） */
function drawInkFeature(ctx: CanvasRenderingContext2D, src: HTMLCanvasElement | undefined, cx: number, cy: number, targetW: number, aspectK: number, deg: number, mirror: boolean): void {
  if (!src || targetW <= 0) return
  const ib = getInkBox(src)
  const sx = targetW / ib.w, sy = sx * aspectK
  ctx.save()
  ctx.translate(cx, cy)
  if (mirror) {
    ctx.scale(-1, 1)
    ctx.rotate((deg * Math.PI) / 180)
  } else {
    ctx.rotate((deg * Math.PI) / 180)
  }
  ctx.drawImage(src, -ib.cx * sx, -ib.cy * sy, src.width * sx, src.height * sy)
  ctx.restore()
}

// Mask 网格 UV 实测线性拟合（误差 < 0.0002）：
// u = 0.99824*x + 0.50014，v 相对鼻挂点：v_nose = 0.5747 且 dv/dy = -0.99789。
// CanvasTexture flipY=false 下画布像素 (px,py) 满足 u=px/600, v=py/600。
const UV_X_K = 0.99824 * 600
const UV_X_B = 0.50014 * 600
const UV_Y_NOSE_PX = 0.5747 * 600
const UV_Y_K = 0.99789 * 600

export function moodToExpr(mood: SpriteMood | string): string {
  const map: Record<string, string> = { idle: 'Normal', work: 'Normal', happy: 'Smile', celebrate: 'SmileOpenMouth', thinking: 'Iffy', love: 'BlushSmile', sleep: 'Napping', error: 'Frustrated' }
  return map[mood] || 'Normal'
}

const CUTE_MOOD_EXPR: Record<string, OfficeMiiExprMeta> = {
  happy: { mouth: 'Mouth022' },
  celebrate: { mouth: 'Mouth051' },
  love: { mouth: 'Mouth019' },
  thinking: { mouth: 'Mouth005', browRot: -1.5 },
  sleep: { eyeL: 'Eye060', eyeR: 'Eye060', mouth: 'Mouth037' },
  error: { mouth: 'Mouth012' },
}

export function getMoodExprParts(a: OfficeAvatar, mood: SpriteMood): { eyeL: string; eyeR: string; browL: string; browR: string; mouth: string; expr: OfficeMiiExprMeta } {
  const ex: OfficeMiiExprMeta = (mood === 'idle' || mood === 'work') ? {} : (CUTE_MOOD_EXPR[mood] || OFFICE_MII_META.expressions[moodToExpr(mood)] || {})
  const eyeName = EYE_PARTS[a.eyes ?? 0] || EYE_PARTS[0]!
  const browName = BROW_PARTS[a.brows ?? 1] || BROW_PARTS[0]!
  const mouthName = MOUTH_PARTS[a.mouth ?? 0] || MOUTH_PARTS[0]!
  return {
    eyeL: ex.eyeL || eyeName,
    eyeR: ex.eyeR || eyeName,
    browL: ex.browL || browName,
    browR: ex.browR || browName,
    mouth: ex.mouth || mouthName,
    expr: ex,
  }
}

export interface FaceMetrics { hx: number; noseY: number }
export const DEFAULT_FACE_METRICS: FaceMetrics = { hx: 0.263, noseY: 0.23 }

export function partImageRelsForAvatar(input: Partial<OfficeAvatar>, mood: SpriteMood = 'idle'): string[] {
  const a = normalizeOfficeAvatar(input)
  const rels = new Set<string>()
  const p = getMoodExprParts(a, mood)
  const pushEye = (name: string) => { const pm = OFFICE_MII_META.parts[name]; if (pm) rels.add(spriteRelFor('Eye', pm.tex, false)) }
  const pushBrow = (name: string) => { const pm = OFFICE_MII_META.parts[name]; if (pm) rels.add(spriteRelFor('Eyebrow', pm.tex, false)) }
  const pushMouth = (name: string) => { const pm = OFFICE_MII_META.parts[name]; if (pm) rels.add(spriteRelFor('Mouth', pm.tex, false)) }
  pushEye(p.eyeL); pushEye(p.eyeR)
  pushBrow(p.browL); pushBrow(p.browR)
  pushMouth(p.mouth)
  return [...rels]
}

export function composeOfficeMiiFace(ctx: CanvasRenderingContext2D, input: Partial<OfficeAvatar>, mood: SpriteMood = 'idle', size = 600, metrics: FaceMetrics = DEFAULT_FACE_METRICS): void {
  const a = normalizeOfficeAvatar(input)
  const s = size / 600
  ctx.save()
  ctx.setTransform(s, 0, 0, s, 0, 0)
  ctx.clearRect(0, 0, 600, 600)
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'

  const { eyeL, eyeR, browL, browR, mouth, expr } = getMoodExprParts(a, mood)
  const xToPx = (x3: number) => UV_X_K * x3 + UV_X_B
  const yToPx = (y3: number) => UV_Y_NOSE_PX - UV_Y_K * (y3 - metrics.noseY)
  const unitPx = UV_X_K

  const eyeScaleK = mapRange(a.eyeSize, 0.8, 1.22, 1)
  const eyeAspectK = mapRange(a.eyeAspect, 0.88, 1.12, 1)
  const eyeGapK = mapRange(a.eyeGap, 0.85, 1.18, 1)
  const eyeOffsetX3 = (0.098 * (metrics.hx / 0.263)) * eyeGapK
  const eyeCenterY3 = metrics.noseY + mapRange(a.eyeY, 0.036, 0.08, 0.056)
  const eyeRotUser = mapRange(a.eyeTilt, -10, 10, 0)

  const browOffsetX3 = eyeOffsetX3 * mapRange(a.browGap, 0.88, 1.12, 1)
  const browCenterY3 = eyeCenterY3 + mapRange(a.browY, 0.042, 0.078, 0.056)
  const browRotUser = mapRange(a.browTilt, -8, 8, 0)
  const browThickK = mapRange(a.browThick, 0.82, 1.2, 1)
  const browLenK = mapRange(a.browLen, 0.88, 1.12, 1)

  const mouthY3 = metrics.noseY - mapRange(a.mouthY, 0.062, 0.106, 0.082)
  const mouthW3 = 0.092 * mapRange(a.mouthW, 0.82, 1.2, 1)
  const mouthHK = mapRange(a.mouthH, 0.85, 1.18, 1)

  if ((a.blush ?? 1) > 0) {
    const style = a.blush ?? 1
    const alphaBase = (style === 2 ? 0.42 : style === 3 ? 0.36 : 0.26) * mapRange(a.blushAmt, 0.45, 1.5, 1)
    const bScale = mapRange(a.blushSize, 0.75, 1.3, 1)
    const rx = 0.034 * unitPx * bScale, ry = 0.022 * unitPx * bScale
    const bc = a.blushColor || '#ff8fa3'
    for (const side of [-1, 1]) {
      ctx.save()
      ctx.translate(xToPx(side * eyeOffsetX3 * 1.5), yToPx(eyeCenterY3 - 0.048 * bScale))
      if (style === 3) ctx.rotate(side * 0.24)
      ctx.scale(rx, ry)
      const g = ctx.createRadialGradient(0, 0, 0.05, 0, 0, 1)
      g.addColorStop(0, shadeHexAlpha(bc, Math.min(0.85, alphaBase * 1.5)))
      g.addColorStop(0.55, shadeHexAlpha(bc, Math.min(0.6, alphaBase)))
      g.addColorStop(1, shadeHexAlpha(bc, 0))
      ctx.fillStyle = g
      ctx.beginPath(); ctx.arc(0, 0, 1, 0, Math.PI * 2); ctx.fill()
      ctx.restore()
    }
  }

  const pEL = OFFICE_MII_META.parts[eyeL] || { tex: 15 }
  const pER = OFFICE_MII_META.parts[eyeR] || pEL
  const eyeLin = hexToLin(a.eyeColor || '#3a2a22')
  const sprEL = getPartSpriteSync('Eye', pEL.tex, { eyeLin })
  const sprER = getPartSpriteSync('Eye', pER.tex, { eyeLin })
  const beanK = (eyeL === 'Eye013' || eyeL === 'Eye021' || eyeL === 'Eye065' || eyeL === 'Eye069') ? 0.72 : 1
  const eyeW = 0.112 * unitPx * eyeScaleK * beanK
  const eyeAng = (expr.eyeRot || 0) + eyeRotUser
  const eyeCxPx = eyeOffsetX3 * unitPx
  drawInkFeature(ctx, sprEL, 300 - eyeCxPx, yToPx(eyeCenterY3), eyeW, eyeAspectK, eyeAng, true)
  drawInkFeature(ctx, sprER, 300 + eyeCxPx, yToPx(eyeCenterY3), eyeW, eyeAspectK, eyeAng, false)

  const bPL = OFFICE_MII_META.parts[browL], bPR = OFFICE_MII_META.parts[browR]
  if (bPL && bPR) {
    const browCol = a.browColor || a.hairColor || '#402010'
    const browLin = hexToLin(browCol)
    const sprB = getPartSpriteSync('Eyebrow', bPL.tex, { fillLin: browLin })
    const sprBR = bPL.tex === bPR.tex ? sprB : getPartSpriteSync('Eyebrow', bPR.tex, { fillLin: browLin })
    const bw = 0.112 * unitPx * browLenK
    const browAng = (expr.browRot || 0) + browRotUser
    const browCxPx = browOffsetX3 * unitPx
    drawInkFeature(ctx, sprBR, 300 - browCxPx, yToPx(browCenterY3), bw, browThickK, browAng, true)
    drawInkFeature(ctx, sprB, 300 + browCxPx, yToPx(browCenterY3), bw, browThickK, browAng, false)
  }

  const mP = OFFICE_MII_META.parts[mouth]
  if (mP) {
    const sprM = getPartSpriteSync('Mouth', mP.tex, { mouthLin: hexToLin(a.mouthColor || '#c05a4e'), dropLip: false })
    drawInkFeature(ctx, sprM, 300, yToPx(mouthY3), mouthW3 * unitPx, mouthHK, expr.mouthRot || 0, false)
  }

  if ((a.mole ?? 0) > 0) {
    const mxPos = mapRange(a.moleX, -1.1, 1.1, 0.45)
    const myPos = mapRange(a.moleY, -1, 1, 0)
    const sideSign = mxPos < 0 ? -1 : 1
    const baseX = xToPx(sideSign * eyeOffsetX3 * (0.8 + Math.abs(mxPos) * 0.5))
    const baseY = yToPx(eyeCenterY3 - 0.05 - myPos * 0.02)
    const offsets = a.mole === 2 ? [[7, 3]] : a.mole === 3 ? [[-eyeOffsetX3 * unitPx * 1.6, -2]] : [[0, 0]]
    ctx.fillStyle = '#3b2a2a'
    for (const [ox, oy] of offsets) {
      ctx.beginPath(); ctx.arc(baseX + ox!, baseY + oy!, 2.4, 0, Math.PI * 2); ctx.fill()
    }
  }

  ctx.restore()
}

function shadeHexAlpha(hex: string, alpha: number): string {
  const n = parseInt(String(hex || '#ff8fa3').replace('#', ''), 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${Math.max(0, Math.min(1, alpha))})`
}

// —— 发丝双通道纹理缓存 ——
const hairStrandTexCache = new Map<string, THREE.CanvasTexture>()
export function getHairStrandTexture(hairIdx: number, hairColor: string): THREE.CanvasTexture | null {
  const base = HAIR_MODELS[hairIdx] || HAIR_MODELS[0]!
  const key = `${base}|${hairColor}`
  const hit = hairStrandTexCache.get(key)
  if (hit) return hit
  const im = getImageSync(`hair_tex/${base}.png`)
  if (!im) {
    loadPartImage(`hair_tex/${base}.png`).catch(() => null)
    return null
  }
  const c = document.createElement('canvas')
  c.width = im.width; c.height = im.height
  const ctx = c.getContext('2d')!
  ctx.drawImage(im, 0, 0)
  const id = ctx.getImageData(0, 0, c.width, c.height)
  const d = id.data
  const t0 = hexToLin(hairColor || '#402010')
  const t1 = t0.map((v) => Math.min(1, v * 1.35 + 0.015))
  for (let i = 0; i < d.length; i += 4) {
    const R = d[i]! / 255, G = d[i + 1]! / 255
    d[i] = linToSrgbByte(Math.max(t0[0] * 0.7, R * t0[0] + G * t1[0]))
    d[i + 1] = linToSrgbByte(Math.max(t0[1] * 0.7, R * t0[1] + G * t1[1]))
    d[i + 2] = linToSrgbByte(Math.max(t0[2] * 0.7, R * t0[2] + G * t1[2]))
    d[i + 3] = 255
  }
  ctx.putImageData(id, 0, 0)
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.flipY = true
  tex.anisotropy = 4
  tex.userData.shared = true
  if (hairStrandTexCache.size >= 48) {
    const oldestKey = hairStrandTexCache.keys().next().value
    if (oldestKey !== undefined) {
      const old = hairStrandTexCache.get(oldestKey)
      old?.dispose()
      hairStrandTexCache.delete(oldestKey)
    }
  }
  hairStrandTexCache.set(key, tex)
  return tex
}

/** 预先加载某个角色需要的全部 3D 模型与五官贴图（缩略图/头像/预览可 await 后同步渲染） */
export async function ensureRigAssetsForAvatar(input: Partial<OfficeAvatar>, _mood: SpriteMood = 'idle'): Promise<void> {
  const a = normalizeOfficeAvatar(input)
  const human = (a.species || 'human') === 'human' && !a.robot
  const loads: Array<Promise<unknown>> = []
  if (human) {
    const glassModel = GLASS_MODELS[a.glasses ?? 0] ?? -1
    const beardModel = [-1, 0, 1, 3, 6, 9][a.beard ?? 0] ?? -1
    loads.push(getHeadTemplate(a.face ?? 1))
    loads.push(getHairTemplate(a.hair))
    loads.push(getBodyTemplate(sexForAvatar(a)))
    if (glassModel >= 0) loads.push(getGlassTemplate(glassModel))
    if (beardModel >= 0) loads.push(getBeardTemplate(beardModel))
  } else if (a.robot || (a.species || 'human') === 'human') {
    loads.push(getBodyTemplate('m'))
  } else {
    loads.push(getBodyTemplate('m'))
  }
  await Promise.all(loads)
}

export function getHeadTemplate(headIdx: number): Promise<HeadTemplate> {
  const model = FACE_HEAD_MODELS[headIdx] ?? 0
  const k = `head:${model}`
  if (resolvedMap.has(k)) return Promise.resolve(peekResolvedTemplate<HeadTemplate>(k)!)
  return trackResolved(k, loadHeadTemplateRaw(headIdx))
}
export function getHairTemplate(hairIdx: number): Promise<HairTemplate> {
  const base = HAIR_MODELS[hairIdx] || HAIR_MODELS[0]!
  const k = `hair:${base}`
  if (resolvedMap.has(k)) return Promise.resolve(peekResolvedTemplate<HairTemplate>(k)!)
  return trackResolved(k, loadHairTemplateRaw(hairIdx))
}
export function getNoseTemplate(noseModel: number): Promise<NoseTemplate> {
  const k = `nose:${noseModel}`
  if (resolvedMap.has(k)) return Promise.resolve(peekResolvedTemplate<NoseTemplate>(k)!)
  return trackResolved(k, loadNoseTemplateRaw(noseModel))
}
export function getGlassTemplate(glassModel: number): Promise<GlassTemplate> {
  const k = `glass:${glassModel}`
  if (resolvedMap.has(k)) return Promise.resolve(peekResolvedTemplate<GlassTemplate>(k)!)
  return trackResolved(k, loadGlassTemplateRaw(glassModel))
}
export function getBeardTemplate(beardModel: number): Promise<SimpleGeosTemplate> {
  const k = `beard:${beardModel}`
  if (resolvedMap.has(k)) return Promise.resolve(peekResolvedTemplate<SimpleGeosTemplate>(k)!)
  return trackResolved(k, loadBeardTemplateRaw(beardModel))
}
export function getBodyTemplate(sex: OfficeMiiSex): Promise<BodyTemplate> {
  const k = `body:${sex}`
  if (resolvedMap.has(k)) return Promise.resolve(peekResolvedTemplate<BodyTemplate>(k)!)
  return trackResolved(k, loadBodyTemplateRaw(sex))
}

export const peekHeadTemplate = (faceIdx: number) => peekResolvedTemplate<HeadTemplate>(`head:${FACE_HEAD_MODELS[faceIdx] ?? 0}`)
export const peekHairTemplate = (hairIdx: number) => peekResolvedTemplate<HairTemplate>(`hair:${HAIR_MODELS[hairIdx] || HAIR_MODELS[0]}`)
export const peekNoseTemplate = (noseModel: number) => peekResolvedTemplate<NoseTemplate>(`nose:${noseModel}`)
export const peekGlassTemplate = (glassModel: number) => peekResolvedTemplate<GlassTemplate>(`glass:${glassModel}`)
export const peekBeardTemplate = (beardModel: number) => peekResolvedTemplate<SimpleGeosTemplate>(`beard:${beardModel}`)
export const peekBodyTemplate = (sex: OfficeMiiSex) => peekResolvedTemplate<BodyTemplate>(`body:${sex}`)
