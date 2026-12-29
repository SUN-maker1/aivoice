// 真 3D 人森角色系统：人类使用官方 3D 头模/发型网格/3D 镜框/3D 胡子 + 自绘矢量五官 Mask 贴图 + Switch 官方骨骼身体两骨 IK；
// 机器人与萌宠保留原有程序化造型路径。MiiRig 对外接口与旧版兼容（可同步调用、模型就绪后自动补齐）。
import * as THREE from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js'
import type { OfficeAvatar } from './officeTypes'
import { mapRange, normalizeOfficeAvatar } from './officeAvatarParts'
import {
  ensureRigAssetsForAvatar, getBodyTemplate,
  onOfficeMiiAssetsChange, peekBeardTemplate, peekBodyTemplate,
  peekGlassTemplate, peekHairTemplate, peekHeadTemplate, sexForAvatar,
  type BodyTemplate, type OfficeMiiSex,
} from './officeMiiAssets'
import { composeVectorMiiFace, computeFaceLayout } from './officeMiiVectorFace'
import { GLASS_MODELS, BEARD_MODELS } from './officeMiiCatalog'
import { shadeColor } from './officeMiiFaceTexture'
import type { SpriteMood } from './officeSprites'

export interface HeadDims { rx: number; ry: number; rz: number; scale: number }

export function computeHeadDims(a: OfficeAvatar): HeadDims {
  const scale = mapRange(a.headSize, 0.9, 1.12, 1)
  const rx = 0.255 * mapRange(a.headW, 0.94, 1.06, 1)
  const ry = 0.33 * mapRange(a.headH, 0.95, 1.05, 1)
  return { rx, ry, rz: 0.25, scale }
}

function makeMatteSkinMaterial(colorHex: string): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(colorHex) } },
    vertexShader: `
      varying vec3 vN;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      varying vec3 vN;
      void main() {
        vec3 N = normalize(vN);
        vec3 L = normalize(vec3(0.18, 0.35, 0.92));
        float t = smoothstep(-0.25, 0.75, dot(N, L));
        float k = 0.82 + 0.18 * t;
        gl_FragColor = vec4(uColor * k, 1.0);
        #include <colorspace_fragment>
      }
    `,
    toneMapped: false,
  })
}
function stdMat(color: string, opts?: { roughness?: number; metalness?: number; emissive?: string; emissiveIntensity?: number }): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: new THREE.Color(color || '#ffffff'),
    roughness: opts?.roughness ?? 0.72,
    metalness: opts?.metalness ?? 0.01,
    emissive: opts?.emissive ? new THREE.Color(opts.emissive) : new THREE.Color(0x000000),
    emissiveIntensity: opts?.emissiveIntensity ?? 0,
  })
}

function ellMesh(r: number, sx: number, sy: number, sz: number, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.SphereGeometry(r, 24, 18), mat)
  m.scale.set(sx, sy, sz)
  m.position.set(x, y, z)
  m.castShadow = true
  return m
}

function boxMesh(w: number, h: number, d: number, radius: number, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 3, radius), mat)
  m.position.set(x, y, z)
  m.castShadow = true
  return m
}

const DOUBLE = THREE.DoubleSide

function torsoLathe(height: number, hipR: number, waistR: number, shoulderR: number, neckR: number, mat: THREE.Material, flareBottom = 0): THREE.Mesh {
  const pts: THREE.Vector2[] = []
  const N = 20
  for (let i = 0; i <= N; i++) {
    const t = i / N
    let r: number
    if (t < 0.12) r = hipR * (0.68 + 0.32 * Math.sin((t / 0.12) * (Math.PI / 2)))
    else if (t < 0.45) r = hipR + (waistR * 1.05 - hipR) * Math.sin(((t - 0.12) / 0.33) * (Math.PI / 2))
    else if (t < 0.86) {
      const u = (t - 0.45) / 0.41
      r = waistR * 1.05 + (shoulderR - waistR * 1.05) * (u * u * (3 - 2 * u))
    } else r = shoulderR + (neckR - shoulderR) * Math.min(1, (t - 0.86) / 0.14)
    if (flareBottom > 0 && t < 0.35) r += flareBottom * Math.pow((0.35 - t) / 0.35, 1.5)
    pts.push(new THREE.Vector2(r, t * height))
  }
  const geo = new THREE.LatheGeometry(pts, 28)
  geo.scale(1, 1, 0.78)
  const m = new THREE.Mesh(geo, mat)
  m.castShadow = true
  return m
}

function solveIKLocal(S: THREE.Vector3, T: THREE.Vector3, l1: number, l2: number, pole: THREE.Vector3, outJ: THREE.Vector3): void {
  const dir = new THREE.Vector3().subVectors(T, S)
  let d = dir.length()
  d = Math.max(Math.abs(l1 - l2) + 0.02, Math.min((l1 + l2) * 0.995, d))
  if (dir.lengthSq() < 1e-8) dir.set(0, -1, 0)
  dir.normalize()
  const cosA = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)))
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA))
  const p = pole.clone().addScaledVector(dir, -pole.dot(dir))
  if (p.lengthSq() < 1e-8) p.set(1, 0, 0)
  p.normalize()
  outJ.copy(S).addScaledVector(dir, l1 * cosA).addScaledVector(p, l1 * sinA)
}

const DOWN = new THREE.Vector3(0, -1, 0)
function placeSegment(mesh: THREE.Object3D, a: THREE.Vector3, b: THREE.Vector3, radius: number) {
  const mid = new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5)
  const dir = new THREE.Vector3().subVectors(b, a)
  const len = Math.max(0.001, dir.length())
  mesh.position.copy(mid)
  mesh.quaternion.setFromUnitVectors(DOWN, dir.normalize())
  mesh.scale.set(radius, len, radius)
}

function aimBoneWorld(bone: THREE.Object3D, childCurW: THREE.Vector3, targetW: THREE.Vector3): void {
  const origin = bone.getWorldPosition(new THREE.Vector3())
  const curDir = childCurW.clone().sub(origin).normalize()
  const desDir = targetW.clone().sub(origin).normalize()
  if (curDir.lengthSq() < 1e-8 || desDir.lengthSq() < 1e-8) return
  const qDelta = new THREE.Quaternion().setFromUnitVectors(curDir, desDir)
  const qWorld = bone.getWorldQuaternion(new THREE.Quaternion())
  const qParentWorld = bone.parent ? bone.parent.getWorldQuaternion(new THREE.Quaternion()) : new THREE.Quaternion()
  bone.quaternion.copy(qParentWorld.invert().multiply(qDelta.multiply(qWorld)))
  bone.updateMatrixWorld(true)
}

function solveBoneChainIK(rootB: THREE.Object3D, midB: THREE.Object3D, endB: THREE.Object3D, targetW: THREE.Vector3, poleW: THREE.Vector3): void {
  const S = rootB.getWorldPosition(new THREE.Vector3())
  const M = midB.getWorldPosition(new THREE.Vector3())
  const E = endB.getWorldPosition(new THREE.Vector3())
  const l1 = S.distanceTo(M), l2 = M.distanceTo(E)
  if (l1 < 1e-4 || l2 < 1e-4) return
  const dir = targetW.clone().sub(S)
  let d = dir.length()
  d = Math.max(Math.abs(l1 - l2) + 0.004, Math.min((l1 + l2) * 0.995, d))
  if (dir.lengthSq() < 1e-10) dir.set(0, -1, 0)
  dir.normalize()
  const cosA = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)))
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA))
  const poleDir = poleW.clone().sub(S)
  poleDir.addScaledVector(dir, -poleDir.dot(dir))
  if (poleDir.lengthSq() < 1e-8) poleDir.set(0, 0, 1)
  poleDir.normalize()
  const J = S.clone().addScaledVector(dir, l1 * cosA).addScaledVector(poleDir, l1 * sinA)
  const Tc = S.clone().addScaledVector(dir, d)
  aimBoneWorld(rootB, M, J)
  aimBoneWorld(midB, E, Tc)
}

export interface PoseParams {
  mode: 'sitWork' | 'sitIdle' | 'stand' | 'lookAt' | 'wave' | 'sleep' | 'walk' | 'drink' | 'read' | 'chat' | 'stretch' | 'water' | 'play'
  seatHeight?: number
  deskHeight?: number
  reachZ?: number
  time: number
  headYaw?: number
  headPitch?: number
}

export interface MiiRig {
  root: THREE.Group
  headPivot: THREE.Group
  faceTexture: THREE.CanvasTexture
  redrawFace: (mood?: SpriteMood) => void
  setAvatar: (next: Partial<OfficeAvatar>) => void
  pose: (p: PoseParams) => void
  dispose: () => void
  isReady?: () => boolean
}

export function createMiiRig(init: Partial<OfficeAvatar>, opts?: { hideHair?: boolean }): MiiRig {
  const hideHairForPreview = !!opts?.hideHair
  let avatar = normalizeOfficeAvatar(init)
  const root = new THREE.Group()
  root.name = 'mii-root'

  const faceCanvas = document.createElement('canvas')
  faceCanvas.width = 600
  faceCanvas.height = 600
  const faceCtx = faceCanvas.getContext('2d')!
  const faceTexture = new THREE.CanvasTexture(faceCanvas)
  faceTexture.colorSpace = THREE.SRGBColorSpace
  faceTexture.flipY = false
  faceTexture.anisotropy = 4
  const faceMat = new THREE.MeshBasicMaterial({ map: faceTexture, transparent: true, depthWrite: false, toneMapped: false })
  faceMat.userData.shared = true
  const opaqueFaceMat = new THREE.MeshStandardMaterial({ map: faceTexture, roughness: 0.65, metalness: 0.01 })
  const skinMat = makeMatteSkinMaterial(avatar.skin)
  skinMat.userData.shared = true
  const hairMat = new THREE.MeshLambertMaterial({ color: avatar.hairColor, side: DOUBLE, envMapIntensity: 0.28 })
  const glassMat = stdMat(avatar.glassesColor || '#2d2828', { roughness: 0.42, metalness: 0.08 })
  const lensMat = new THREE.MeshBasicMaterial({ color: '#101820', transparent: true, opacity: 0.07, depthWrite: false })
  lensMat.userData.shared = true
  const beardMat = stdMat(avatar.beardColor || avatar.hairColor, { roughness: 0.68 })
  const accentMat = stdMat(avatar.accent || '#ffd166', { roughness: 0.5 })
  const bodyVertexMat = new THREE.MeshLambertMaterial({ vertexColors: true, envMapIntensity: 0.25 })

  // 顶层分组：bodyHolder 放身体，headPivot 放头（人类直接挂 root 下；非人类走 torsoGroup）
  const bodyHolder = new THREE.Group()
  root.add(bodyHolder)
  const headPivot = new THREE.Group()
  root.add(headPivot)
  let humanHeadRoot = new THREE.Group() // headPivot 下的头模型根（位置在头中心偏移处）
  headPivot.add(humanHeadRoot)
  let headAnchorObj = new THREE.Object3D()
  headAnchorObj.name = 'mii-head'
  headPivot.add(headAnchorObj)

  // 非人类旧路径容器
  const legacyTorsoGroup = new THREE.Group()
  root.add(legacyTorsoGroup)
  const legacyHeadAnchor = new THREE.Group()
  legacyTorsoGroup.add(legacyHeadAnchor)
  legacyHeadAnchor.name = 'legacy-head-anchor'
  const legacyBodyBox = new THREE.Group()
  legacyTorsoGroup.add(legacyBodyBox)
  const legacyHeadInner = new THREE.Group()
  legacyHeadAnchor.add(legacyHeadInner)
  const legacyLimbsGroup = new THREE.Group()
  root.add(legacyLimbsGroup)

  interface LegacyLimbSet {
    uArmL: THREE.Mesh; fArmL: THREE.Mesh; handL: THREE.Mesh
    uArmR: THREE.Mesh; fArmR: THREE.Mesh; handR: THREE.Mesh
    uLegL: THREE.Mesh; fLegL: THREE.Mesh; shoeL: THREE.Mesh
    uLegR: THREE.Mesh; fLegR: THREE.Mesh; shoeR: THREE.Mesh
    elbowL: THREE.Mesh; elbowR: THREE.Mesh; kneeL: THREE.Mesh; kneeR: THREE.Mesh
  }
  let legacyLimbs: LegacyLimbSet | null = null
  let legacyRadii = { arm: 0.047, foreArm: 0.043, leg: 0.055, calf: 0.05 }
  let legacyDims = { torsoH: 0.44, hipR: 0.2, legL1: 0.26, legL2: 0.27, armL1: 0.23, armL2: 0.22, shoulderX: 0.2, shoulderY: 0.37, isRobot: false, isAnimal: false }
  let legacyHeadMesh: THREE.Mesh | null = null
  let legacyFacelineMesh: THREE.Mesh | null = null

  // 人类 Switch 身体状态
  interface HumanBodyState {
    sex: OfficeMiiSex
    scene: THREE.Group
    mixer: THREE.AnimationMixer
    baseAction: THREE.AnimationAction
    meshes: THREE.SkinnedMesh[]
    bones: Record<string, THREE.Object3D>
    bt: BodyTemplate
    ownedGeos: THREE.BufferGeometry[]
  }
  let humanBody: HumanBodyState | null = null
  let humanHeadBuiltKey = ''
  let humanHeadReady = false
  let currentMood: SpriteMood = 'idle'
  let disposed = false
  let ensureSeq = 0

  const persistentMats = new Set<THREE.Material>([faceMat, opaqueFaceMat, skinMat, hairMat, glassMat, lensMat, beardMat, accentMat, bodyVertexMat])

  function disposeObjTree(obj: THREE.Object3D, extraKeep: THREE.Material[] = [], detachSelf = false): void {
    const keep = new Set([...persistentMats, ...extraKeep])
    for (const child of [...obj.children]) disposeObjTree(child, extraKeep, true)
    if (obj instanceof THREE.Mesh || (obj as THREE.SkinnedMesh).isSkinnedMesh) {
      const m = obj as THREE.Mesh
      const g = m.geometry as THREE.BufferGeometry
      if (g && !g.userData.shared) g.dispose()
      const mats = Array.isArray(m.material) ? m.material : [m.material]
      for (const mt of mats) {
        if (mt && !mt.userData.shared && !keep.has(mt)) mt.dispose()
      }
    }
    if (detachSelf) obj.removeFromParent()
  }

  function redrawFace(mood?: SpriteMood): void {
    if (mood) currentMood = mood
    if (isHumanAvatar(avatar)) {
      const ht = peekHeadTemplate(avatar.face ?? 1)
      const layout = ht ? computeFaceLayout(ht.sockPos.nose?.[1] ?? 0.23, ht.headGeo.boundingBox!.max.x, 1) : undefined
      composeVectorMiiFace(faceCtx, avatar, currentMood, 600, layout)
      faceTexture.needsUpdate = true
    } else {
      if (avatar.robot) drawRobotFace(faceCtx, avatar, 600, currentMood)
      else drawAnimalFace(faceCtx, avatar, 600, currentMood)
      faceTexture.needsUpdate = true
    }
  }

  function isHumanAvatar(a: OfficeAvatar): boolean {
    return (a.species || 'human') === 'human' && !a.robot
  }

  function headSignature(a: OfficeAvatar): string {
    return JSON.stringify([a.species, a.robot, a.face, a.hair, a.hairColor, a.glasses, a.beard, a.accessory, a.accent, hideHairForPreview])
  }

  function headScaleKey(a: OfficeAvatar): string {
    return JSON.stringify([a.headSize, a.headW, a.headH])
  }

  function bodyBuildSignature(a: OfficeAvatar): string {
    return JSON.stringify([a.species, a.robot, sexForAvatar(a), a.outfit, a.bodyW, a.bodyH])
  }

  function headColorSignature(a: OfficeAvatar): string {
    return JSON.stringify([a.skin, a.hairColor, a.glassesColor, a.beardColor, a.accent, a.shirt, a.pantsColor])
  }

  let lastHeadScaleKey = ''
  let lastBodySig = ''
  let lastColorSig = ''

  function refreshHumanMaterials(): void {
    ;(skinMat as THREE.ShaderMaterial).uniforms.uColor!.value.set(avatar.skin)
    glassMat.color.set(avatar.glassesColor || '#2d2828')
    beardMat.color.set(avatar.beardColor || avatar.hairColor)
    accentMat.color.set(avatar.accent || '#ffd166')
    hairMat.color.set(avatar.hairColor)
  }

  function updateHumanHeadScale(): void {
    const baseScale = (0.66 * mapRange(avatar.headSize, 0.9, 1.12, 1)) / (humanHeadRoot.userData.baseHeadSizeY || 0.664)
    const kw = mapRange(avatar.headW, 0.94, 1.06, 1)
    const kh = mapRange(avatar.headH, 0.95, 1.05, 1)
    humanHeadRoot.scale.set(baseScale * kw, baseScale * kh, baseScale * kw)
    const neckToCenter = 0.25 * mapRange(avatar.headSize, 0.9, 1.12, 1)
    humanHeadRoot.position.set(0, neckToCenter, 0)
    headAnchorObj.position.set(0, neckToCenter, 0)
  }

  function buildHumanHeadIfNeeded(force = false): void {
    const sig = headSignature(avatar)
    if (!force && sig === humanHeadBuiltKey && humanHeadReady) {
      const sk = headScaleKey(avatar)
      if (sk !== lastHeadScaleKey) { lastHeadScaleKey = sk; updateHumanHeadScale() }
      return
    }
    const glassModel = GLASS_MODELS[avatar.glasses ?? 0] ?? -1
    const beardModel = BEARD_MODELS[avatar.beard ?? 0] ?? -1
    const ht = peekHeadTemplate(avatar.face ?? 1)
    const hairT = hideHairForPreview ? undefined : peekHairTemplate(avatar.hair)
    const glassT = glassModel >= 0 ? peekGlassTemplate(glassModel) : undefined
    const beardT = beardModel >= 0 ? peekBeardTemplate(beardModel) : undefined
    if (!ht || (!hideHairForPreview && !hairT) || (glassModel >= 0 && !glassT) || (beardModel >= 0 && !beardT)) {
      humanHeadReady = false
      void ensureRigAssetsForAvatar(avatar, currentMood).then(() => { if (!disposed && isHumanAvatar(avatar)) buildHumanHeadIfNeeded(true) })
      return
    }

    disposeObjTree(humanHeadRoot)
    humanHeadRoot.userData.baseHeadSizeY = ht.headSizeY

    // 模型局部空间 → 头中心在原点的偏移组
    const offsetG = new THREE.Group()
    offsetG.position.set(-ht.headCenter[0], -ht.headCenter[1], -ht.headCenter[2])
    humanHeadRoot.add(offsetG)

    const headMesh = new THREE.Mesh(ht.headGeo, skinMat)
    headMesh.castShadow = true
    headMesh.receiveShadow = false
    headMesh.name = 'mii-head-skin'
    offsetG.add(headMesh)

    const maskMesh = new THREE.Mesh(ht.maskGeo, faceMat)
    maskMesh.renderOrder = 5
    maskMesh.name = 'mii-faceline'
    offsetG.add(maskMesh)

    // 耳朵（已在 HeadTemplate 中按挂点与旋转预变换到头模局部空间）
    offsetG.add(new THREE.Mesh(ht.earLeftGeo, skinMat))
    offsetG.add(new THREE.Mesh(ht.earRightGeo, skinMat))

    const noseSock = ht.sockPos.nose || [0, 0.23, 0.26]
    if (glassT) {
      const gGroup = new THREE.Group()
      for (const g of glassT.frameGeos) gGroup.add(new THREE.Mesh(g, glassMat))
      for (const g of glassT.lensGeos) gGroup.add(new THREE.Mesh(g, lensMat))
      const gs = mapRange(avatar.glassesSize, 0.78, 1.15, 1) * 1.04
      gGroup.scale.setScalar(gs)
      const gyShift = ((avatar.eyeY ?? 50) - 50) / 50 * 0.016
      gGroup.position.set(0, noseSock[1] + 0.08 + gyShift, noseSock[2] + 0.008)
      offsetG.add(gGroup)
    }

    if (beardT && beardModel >= 0) {
      const bSock = ht.sockPos.beard || [0, -0.01, 0.04]
      const wrapB = new THREE.Group()
      for (const g of beardT.geos) wrapB.add(new THREE.Mesh(g, beardMat))
      wrapB.scale.setScalar(mapRange(avatar.beardSize, 0.8, 1.2, 1))
      wrapB.position.set(bSock[0], bSock[1], bSock[2])
      offsetG.add(wrapB)
    }

    if (hairT) {
      const hGroup = new THREE.Group()
      for (const g of hairT.geos) {
        const m = new THREE.Mesh(g, hairMat)
        m.castShadow = true
        m.receiveShadow = false
        hGroup.add(m)
      }
      const hSock = ht.sockPos.hair || [0, 0, 0]
      hGroup.position.set(hSock[0], hSock[1], hSock[2])
      const volK = mapRange(avatar.hairVol, 0.97, 1.05, 1)
      hGroup.scale.set(volK, 1 + (volK - 1) * 0.5, volK)
      offsetG.add(hGroup)
    }

    // 头饰/耳机（与发型独立，用持久 accentMat 按头模尺寸缩放）
    buildHumanAccessories(offsetG, avatar, ht.headGeo.boundingBox!)

    headPivot.visible = true
    headPivot.add(headAnchorObj)
    headPivot.add(humanHeadRoot)
    lastHeadScaleKey = headScaleKey(avatar)
    updateHumanHeadScale()
    refreshHumanMaterials()
    humanHeadBuiltKey = sig
    humanHeadReady = true
    redrawFace(currentMood)
  }

  function buildHumanAccessories(parent: THREE.Group, a: OfficeAvatar, bb: THREE.Box3): void {
    const acc = a.accessory || 0
    const rx = bb.max.x || 0.26, ry = bb.max.y - (bb.min.y || 0) || 0.66
    if (acc === 2) {
      const bandMat = stdMat('#3c4254', { roughness: 0.45, metalness: 0.2 })
      const band = new THREE.Mesh(new THREE.TorusGeometry(rx * 1.06 + 0.015, 0.016, 12, 36, Math.PI), bandMat)
      band.position.set(0, ry * 0.02, -0.01)
      parent.add(band)
      for (const sx of [-1, 1]) {
        const cup = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.068, 0.05, 24), accentMat)
        cup.rotation.z = Math.PI / 2
        cup.position.set(sx * (rx * 1.02 + 0.035), -0.01, 0)
        parent.add(cup)
      }
    } else if (acc === 3) {
      const bx = rx * 0.56, by = ry * 0.28, bz = rx * 0.72
      for (const sx of [-1, 1]) {
        const wing = ellMesh(0.055, 1.25, 0.78, 0.42, accentMat, bx + sx * 0.044, by, bz)
        wing.rotation.z = sx * 0.35
        parent.add(wing)
      }
      parent.add(ellMesh(0.022, 1, 1, 1, accentMat, bx, by, bz + 0.012))
    } else if (acc === 7) {
      const hoop = new THREE.Mesh(new THREE.TorusGeometry(rx * 1.03, 0.018, 12, 40, Math.PI * 0.95), accentMat)
      hoop.position.set(0, -ry * 0.02, rx * 0.2)
      hoop.rotation.z = Math.PI * 0.025
      parent.add(hoop)
    } else if (acc === 8) {
      const starShape = new THREE.Shape()
      for (let i = 0; i < 10; i++) {
        const rr = i % 2 === 0 ? 0.058 : 0.026
        const ang = -Math.PI / 2 + (i * Math.PI) / 5
        if (i === 0) starShape.moveTo(Math.cos(ang) * rr, Math.sin(ang) * rr)
        else starShape.lineTo(Math.cos(ang) * rr, Math.sin(ang) * rr)
      }
      starShape.closePath()
      const sm = new THREE.Mesh(new THREE.ExtrudeGeometry(starShape, { depth: 0.014, bevelEnabled: true, bevelSize: 0.004, bevelThickness: 0.004, bevelSegments: 1 }), accentMat)
      sm.position.set(-rx * 0.54, ry * 0.22, rx * 0.74)
      sm.rotation.z = 0.2
      parent.add(sm)
    }
  }

  function computeBodyRegionWeights(geo: THREE.BufferGeometry, mesh: THREE.SkinnedMesh, isLegs: boolean): Float32Array {
    const jnt = geo.attributes.skinIndex!, wt = geo.attributes.skinWeight!
    const count = jnt.count
    const rw = new Float32Array(count * 5) // 0 shirt / 1 skin / 2 pants / 3 shoe / 4 forearm
    for (let i = 0; i < count; i++) {
      const idxs = [jnt.getX(i), jnt.getY(i), jnt.getZ(i), jnt.getW(i)]
      const wts = [wt.getX(i), wt.getY(i), wt.getZ(i), wt.getW(i)]
      for (let k = 0; k < 4; k++) {
        const w = wts[k]!
        if (w <= 0) continue
        const bn = mesh.skeleton.bones[idxs[k]!]?.name || ''
        let code = isLegs ? 2 : 0
        if (!isLegs) {
          if (bn === 'wrist_l' || bn === 'wrist_r' || bn === 'head') code = 1
          else if (bn === 'arm_l2' || bn === 'arm_r2') code = 4
        } else if (bn === 'ankle_l' || bn === 'ankle_r') code = 3
        rw[i * 5 + code] = rw[i * 5 + code]! + w
      }
    }
    return rw
  }

  function updateHumanBodyColors(): void {
    if (!humanBody) return
    const a = avatar
    const shirt = new THREE.Color(a.shirt)
    const skin = new THREE.Color(a.skin)
    const pants = new THREE.Color(a.pantsColor || '#46506b')
    const shoe = new THREE.Color('#39323e')
    const bareForearm = a.outfit === 5

    for (const mesh of humanBody.meshes) {
      const geo = mesh.geometry
      const rw = geo.userData.rw as Float32Array | undefined
      if (!rw) continue
      let colAttr = geo.attributes.color as THREE.BufferAttribute | undefined
      if (!colAttr) {
        colAttr = new THREE.BufferAttribute(new Float32Array((rw.length / 5) * 3), 3)
        geo.setAttribute('color', colAttr)
      }
      for (let i = 0; i < rw.length / 5; i++) {
        const sShirt = rw[i * 5]! + rw[i * 5 + 4]! * (bareForearm ? 0 : 1)
        const sSkin = rw[i * 5 + 1]! + rw[i * 5 + 4]! * (bareForearm ? 1 : 0)
        const sPants = rw[i * 5 + 2]!
        const sShoe = rw[i * 5 + 3]!
        colAttr.setXYZ(
          i,
          shirt.r * sShirt + skin.r * sSkin + pants.r * sPants + shoe.r * sShoe,
          shirt.g * sShirt + skin.g * sSkin + pants.g * sPants + shoe.g * sShoe,
          shirt.b * sShirt + skin.b * sSkin + pants.b * sPants + shoe.b * sShoe,
        )
      }
      colAttr.needsUpdate = true
    }
  }

  function buildHumanBodyIfNeeded(force = false): void {
    const sex = sexForAvatar(avatar)
    const sig = bodyBuildSignature(avatar)
    if (!force && humanBody && humanBody.sex === sex && sig === lastBodySig) {
      applyHumanBodyScaleAndBase(0.46, false, 0)
      return
    }
    const bt = peekBodyTemplate(sex)
    if (!bt) {
      void getBodyTemplate(sex).then(() => { if (!disposed && isHumanAvatar(avatar)) buildHumanBodyIfNeeded(true) })
      return
    }
    if (humanBody) {
      humanBody.mixer.stopAllAction()
      humanBody = null
    }
    disposeObjTree(bodyHolder)
    const scene: THREE.Group = cloneSkeleton(bt.gltfScene) as unknown as THREE.Group
    bodyHolder.add(scene)
    const mixer = new THREE.AnimationMixer(scene)
    const clip = bt.animations.find((c) => c.name === 'Pose.01') || bt.animations[0]!
    const baseAction = mixer.clipAction(clip)
    baseAction.play(); baseAction.time = 0.3; baseAction.timeScale = 0; baseAction.paused = true

    const meshes: THREE.SkinnedMesh[] = []
    const ownedGeos: THREE.BufferGeometry[] = []
    scene.traverse((o) => {
      const m = o as THREE.SkinnedMesh
      if (!m.isSkinnedMesh) return
      m.material = bodyVertexMat
      m.frustumCulled = false
      m.castShadow = true
      m.receiveShadow = false
      const geo = m.geometry.clone()
      m.geometry = geo
      ownedGeos.push(geo)
      geo.userData.rw = computeBodyRegionWeights(geo, m, m.name.startsWith('legs'))
      meshes.push(m)
    })
    const boneNames = ['skl_root', 'chest', 'head', 'arm_l1', 'arm_l2', 'wrist_l', 'arm_r1', 'arm_r2', 'wrist_r', 'foot_l1', 'foot_l2', 'ankle_l', 'foot_r1', 'foot_r2', 'ankle_r']
    const bones: Record<string, THREE.Object3D> = {}
    for (const bn of boneNames) bones[bn] = scene.getObjectByName(bn)!
    humanBody = { sex, scene, mixer, baseAction, meshes, bones, bt, ownedGeos }
    lastBodySig = sig
    updateHumanBodyColors()
    applyHumanBodyScaleAndBase(0.46, false, 0)
  }

  function applyHumanBodyScaleAndBase(seatH: number, sitting: boolean, rootLocalZShift = 0): void {
    if (!humanBody) return
    const { scene, bt } = humanBody
    const bwK = mapRange(avatar.bodyW, 0.88, 1.16, 1)
    const bhK = mapRange(avatar.bodyH, 0.92, 1.1, 1)
    scene.scale.set(bt.normScale * bwK, bt.normScale * bhK, bt.normScale * bwK)
    scene.position.x = 0
    scene.position.z = rootLocalZShift
    scene.position.y = sitting ? (seatH + 0.055) - bt.hipBaseY * bhK : bt.soleOffsetY * bhK
    scene.updateMatrixWorld(true)
  }

  // —— 非人类旧路径（机器人/萌宠）——
  function buildLegacyBodyAndHead(): void {
    disposeObjTree(legacyBodyBox)
    disposeObjTree(legacyLimbsGroup)
    disposeObjTree(legacyHeadInner, [opaqueFaceMat, skinMat])

    const species = avatar.species || (avatar.robot ? 'robot' : 'human')
    const isRobot = species === 'robot'
    const isAnimal: boolean = species !== 'human' && !isRobot
    const bw = mapRange(avatar.bodyW, 0.84, 1.2, 1)
    const bh = mapRange(avatar.bodyH, 0.86, 1.16, 1)
    const sw = mapRange(avatar.shoulderW, 0.84, 1.18, 1)

    const torsoH = (isAnimal ? 0.4 : 0.44) * bh
    const hipR = 0.215 * bw
    const shoulderR = (isAnimal ? 0.19 : 0.205) * bw * sw
    const shoulderX = Math.max(hipR * 0.9, shoulderR * 0.98)
    const legL1 = (isAnimal ? 0.24 : 0.26) * bh, legL2 = (isAnimal ? 0.25 : 0.27) * bh
    const armL1 = (isAnimal ? 0.2 : 0.23) * (0.92 + bw * 0.08), armL2 = (isAnimal ? 0.2 : 0.22) * (0.92 + bw * 0.08)
    legacyDims = { torsoH, hipR, legL1, legL2, armL1, armL2, shoulderX, shoulderY: torsoH * 0.84, isRobot, isAnimal }

    const shirtMat = stdMat(avatar.shirt, { roughness: 0.68 })
    const accMat = stdMat(avatar.accent, { roughness: 0.58 })
    const pantsMat = stdMat(avatar.pantsColor || '#46506b', { roughness: 0.72 })

    if (isRobot) {
      const shellMat = stdMat(avatar.shirt, { roughness: 0.38, metalness: 0.28 })
      legacyBodyBox.add(boxMesh(hipR * 2.3, torsoH, hipR * 1.85, 0.09, shellMat, 0, torsoH / 2, 0))
      legacyBodyBox.add(boxMesh(0.12, 0.12, 0.03, 0.03, stdMat(avatar.accent, { emissive: avatar.accent, emissiveIntensity: 0.9 }), 0, torsoH * 0.62, hipR * 0.92))
    } else if (isAnimal || species === 'penguin') {
      const bodyMat2 = isAnimal ? shirtMat : stdMat('#2a3550', { roughness: 0.6 })
      legacyBodyBox.add(torsoLathe(torsoH, hipR, hipR * 0.95, shoulderR, shoulderR * 0.5, bodyMat2))
      legacyBodyBox.add(ellMesh(1, hipR * 0.88, torsoH * 0.38, 0.06, stdMat('#f8fafc'), 0, torsoH * 0.48, hipR * 0.78))
    } else {
      legacyBodyBox.add(torsoLathe(torsoH, hipR, hipR * 0.94, shoulderR, shoulderR * 0.44, shirtMat))
    }
    legacyBodyBox.add(new THREE.Mesh(new THREE.CylinderGeometry(shoulderR * 0.32, shoulderR * 0.36, 0.12, 16), skinMat)).position.set(0, torsoH + 0.02, 0)

    // 头
    const dims: HeadDims = computeHeadDims(avatar)
    const geo = new THREE.SphereGeometry(0.325, 48, 36)
    legacyHeadMesh = new THREE.Mesh(geo, opaqueFaceMat)
    legacyHeadMesh.scale.set(dims.rx / 0.325, dims.ry / 0.325, dims.rz / 0.325)
    legacyHeadMesh.castShadow = true
    legacyHeadInner.add(legacyHeadMesh)
    legacyHeadInner.add(ellMesh(0.05, 0.55, 1.0, 0.75, skinMat, -dims.rx * 0.98, -0.01, 0))
    legacyHeadInner.add(ellMesh(0.05, 0.55, 1.0, 0.75, skinMat, dims.rx * 0.98, -0.01, 0))
    if (species === 'penguin') {
      const beak = new THREE.Mesh(new THREE.ConeGeometry(0.055, 0.11, 16), stdMat('#f59e2d'))
      beak.rotation.x = Math.PI / 2; beak.position.set(0, -0.035, dims.rz * 0.97)
      legacyHeadInner.add(beak)
    } else if (isRobot) {
      const metal = stdMat(shadeColor(avatar.skin, -25), { metalness: 0.35, roughness: 0.4 })
      for (const sx of [-1, 1]) {
        const ear = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.05, 20), metal)
        ear.rotation.z = Math.PI / 2; ear.position.set(sx * (dims.rx + 0.025), 0, 0)
        legacyHeadInner.add(ear)
      }
      const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.016, 0.12, 10), metal)
      rod.position.set(0, dims.ry + 0.06, 0)
      legacyHeadInner.add(rod)
      legacyHeadInner.add(ellMesh(0.032, 1, 1, 1, accMat, 0, dims.ry + 0.13, 0))
    } else if (isAnimal) {
      if (species === 'cat' || species === 'fox') {
        for (const sx of [-1, 1]) {
          const ear = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.17, 20), skinMat)
          ear.position.set(sx * dims.rx * 0.66, dims.ry * 0.88, -0.01)
          ear.rotation.z = -sx * 0.24
          legacyHeadInner.add(ear)
        }
      } else if (species === 'dog') {
        for (const sx of [-1, 1]) {
          const ear = ellMesh(0.09, 0.6, 1.5, 0.55, stdMat(shadeColor(avatar.skin, -35)), sx * dims.rx * 0.98, dims.ry * 0.3, -0.02)
          ear.rotation.z = sx * 0.22
          legacyHeadInner.add(ear)
        }
      }
    }

    legacyHeadAnchor.position.set(0, torsoH + 0.085 + dims.ry * 0.86, 0)
    legacyHeadAnchor.scale.setScalar(dims.scale)

    const unitCyl = (mat: THREE.Material) => {
      const m = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 16), mat)
      m.castShadow = true
      return m
    }
    const limbR = isRobot ? 0.042 : 0.047 * Math.sqrt(bw), legR = isRobot ? 0.048 : 0.055 * Math.sqrt(bw)
    legacyRadii = { arm: limbR, foreArm: limbR * 0.9, leg: legR, calf: legR * 0.9 }
    const sleeveMat = isRobot ? stdMat(avatar.shirt, { metalness: 0.25, roughness: 0.42 }) : (isAnimal ? stdMat(avatar.skin) : shirtMat)
    const shoeMat = stdMat(isRobot ? '#30384a' : '#343044', { roughness: 0.5 })
    legacyLimbs = {
      uArmL: unitCyl(sleeveMat), fArmL: unitCyl(sleeveMat), handL: ellMesh(0.054 * bw, 1, 1, 1, skinMat),
      uArmR: unitCyl(sleeveMat), fArmR: unitCyl(sleeveMat), handR: ellMesh(0.054 * bw, 1, 1, 1, skinMat),
      uLegL: unitCyl(pantsMat), fLegL: unitCyl(pantsMat), shoeL: ellMesh(0.088 * bw, 1, 0.66, 1.38, shoeMat),
      uLegR: unitCyl(pantsMat), fLegR: unitCyl(pantsMat), shoeR: ellMesh(0.088 * bw, 1, 0.66, 1.38, shoeMat),
      elbowL: unitCyl(sleeveMat), elbowR: unitCyl(sleeveMat), kneeL: unitCyl(pantsMat), kneeR: unitCyl(pantsMat),
    }
    for (const k of Object.keys(legacyLimbs) as Array<keyof LegacyLimbSet>) legacyLimbsGroup.add(legacyLimbs[k])
    void legacyFacelineMesh
    redrawFace(currentMood)
  }

  function poseLegacyLimbs(p: PoseParams): void {
    if (!legacyLimbs) return
    const D = legacyDims, L = legacyLimbs
    const t = p.time
    const sitting = p.mode === 'sitWork' || p.mode === 'sitIdle' || p.mode === 'sleep' || (p.mode === 'lookAt' && p.seatHeight !== undefined)
    const seatH = p.seatHeight ?? 0.46
    const standPelvisY = D.legL1 + D.legL2 + 0.035
    const pelvisY = sitting ? seatH + 0.02 : standPelvisY + (p.mode === 'walk' ? Math.abs(Math.cos(t * 9)) * 0.026 : 0)
    legacyTorsoGroup.position.set(0, pelvisY - standPelvisY + Math.sin(t * 1.9) * 0.007, 0)
    legacyTorsoGroup.rotation.set(p.mode === 'sitWork' ? 0.09 : 0.02, 0, 0)
    legacyHeadAnchor.position.y = D.torsoH + 0.085 + 0.33 * 0.86
    legacyHeadAnchor.rotation.set(p.headPitch ?? (p.mode === 'sitWork' ? 0.12 : 0), p.headYaw ?? Math.sin(t * 0.65) * 0.07, 0)

    for (const sx of [-1, 1]) {
      const S = new THREE.Vector3(sx * 0.105, pelvisY, 0)
      let F: THREE.Vector3
      if (sitting) F = new THREE.Vector3(sx * 0.12, 0.045, D.legL1 * 0.88)
      else if (p.mode === 'walk') {
        const ph = t * 9 + (sx > 0 ? Math.PI : 0)
        F = new THREE.Vector3(sx * 0.12, 0.045 + Math.max(0, Math.cos(ph)) * 0.07, Math.sin(ph) * 0.19)
      } else F = new THREE.Vector3(sx * 0.12, 0.045, 0.01)
      const J = new THREE.Vector3()
      solveIKLocal(S, F, D.legL1, D.legL2, new THREE.Vector3(sx * 0.15, sitting ? 0.4 : 0.1, 1), J)
      placeSegment(sx < 0 ? L.uLegL : L.uLegR, S, J, legacyRadii.leg)
      placeSegment(sx < 0 ? L.fLegL : L.fLegR, J, F, legacyRadii.calf)
      const shoe = sx < 0 ? L.shoeL : L.shoeR
      shoe.position.set(F.x, Math.max(0.052, F.y), F.z + 0.03)
      shoe.rotation.set(0, 0, 0); shoe.scale.set(1, 0.66, 1.38)

      const shoulderWorld = new THREE.Vector3(sx * D.shoulderX, D.shoulderY, 0)
      legacyTorsoGroup.localToWorld(shoulderWorld)
      root.worldToLocal(shoulderWorld)
      const AS = shoulderWorld
      const hipY = pelvisY
      let T: THREE.Vector3, pole: THREE.Vector3
      if (p.mode === 'sitWork' && sitting) {
        T = new THREE.Vector3(sx * 0.15, (p.deskHeight ?? 0.78) + Math.max(0, Math.sin(t * 11 + sx)) * 0.02, p.reachZ ?? 0.52)
        pole = new THREE.Vector3(sx * 0.48, -1.1, -0.25)
      } else if (p.mode === 'wave' && sx > 0) {
        T = new THREE.Vector3(0.31 + Math.sin(t * 9) * 0.07, hipY + D.torsoH + 0.28, 0.22); pole = new THREE.Vector3(1.2, -0.5, -0.4)
      } else {
        T = new THREE.Vector3(sx * (D.hipR + 0.07), hipY - 0.06, 0.04); pole = new THREE.Vector3(sx, 0, -1)
      }
      const AJ = new THREE.Vector3()
      solveIKLocal(AS, T, D.armL1, D.armL2, pole, AJ)
      placeSegment(sx < 0 ? L.uArmL : L.uArmR, AS, AJ, legacyRadii.arm)
      placeSegment(sx < 0 ? L.fArmL : L.fArmR, AJ, T, legacyRadii.foreArm)
      const hand = sx < 0 ? L.handL : L.handR
      hand.position.copy(T); hand.scale.setScalar(1)
    }
  }

  // —— 人类姿态与 IK ——
  function poseHuman(p: PoseParams): void {
    if (!humanBody) {
      const t = p.time
      headPivot.position.set(0, 1.26, 0)
      headPivot.rotation.set(p.headPitch ?? (p.mode === 'sitWork' ? 0.12 : 0), p.headYaw ?? Math.sin(t * 0.65) * 0.07, 0)
      return
    }
    const H = humanBody, bt = H.bt, B = H.bones
    const sitting = p.mode === 'sitWork' || p.mode === 'sitIdle' || p.mode === 'sleep' || (p.mode === 'lookAt' && p.seatHeight !== undefined)
    const seatH = p.seatHeight ?? 0.46

    // 基础姿态复位（固定 Pose.01 帧避免骨骼累积旋转）
    H.baseAction.time = 0.3
    H.mixer.update(0)
    applyHumanBodyScaleAndBase(seatH, sitting)
    root.updateMatrixWorld(true)

    const toLocal = (w: THREE.Vector3) => root.worldToLocal(w.clone())
    const toWorld = (l: THREE.Vector3) => root.localToWorld(l.clone())

    const bwK = mapRange(avatar.bodyW, 0.88, 1.16, 1)
    const bhK = mapRange(avatar.bodyH, 0.92, 1.1, 1)
    const t = p.time
    const ankleFloorY = bt.ankleBaseY * bhK
    const hipRootY = bt.hipBaseY * bhK + (sitting ? (seatH + 0.055 - bt.hipBaseY * bhK) : 0)

    // 腿部 IK
    for (const side of ['l', 'r'] as const) {
      const sx = side === 'l' ? 1 : -1
      const A = B[`foot_${side}1`], Mid = B[`foot_${side}2`], C = B[`ankle_${side}`]
      if (!A || !Mid || !C) continue
      const S = toLocal(A.getWorldPosition(new THREE.Vector3()))
      const M = toLocal(Mid.getWorldPosition(new THREE.Vector3()))
      const thighL = Math.hypot(M.x - S.x, M.y - S.y, M.z - S.z)
      const fx = sx * 0.112 * bwK
      let footTargetLocal: THREE.Vector3
      if (sitting) footTargetLocal = new THREE.Vector3(fx, ankleFloorY, S.z + thighL * 0.94)
      else if (p.mode === 'walk') {
        const ph = t * 9 + (side === 'l' ? 0 : Math.PI)
        footTargetLocal = new THREE.Vector3(fx, ankleFloorY + Math.max(0, Math.cos(ph)) * 0.07, S.z + Math.sin(ph) * 0.17)
      } else footTargetLocal = new THREE.Vector3(fx, ankleFloorY, S.z + 0.015)
      const poleLocal = new THREE.Vector3(fx + sx * 0.06, S.y - 0.05, S.z + 1.5)
      solveBoneChainIK(A, Mid, C, toWorld(footTargetLocal), toWorld(poleLocal))
    }

    // 手臂 IK
    const neckRoot0 = toLocal(B.head!.getWorldPosition(new THREE.Vector3()))
    const chestY = sitting ? seatH + 0.3 : bt.hipBaseY * bhK + 0.24
    for (const side of ['l', 'r'] as const) {
      const sx = side === 'l' ? 1 : -1
      const UA = B[`arm_${side}1`], UB = B[`arm_${side}2`], UC = B[`wrist_${side}`]
      if (!UA || !UB || !UC) continue
      const S = toLocal(UA.getWorldPosition(new THREE.Vector3()))
      let handLocal: THREE.Vector3, poleLocal: THREE.Vector3
      if (p.mode === 'sitWork') {
        const deskH = p.deskHeight ?? 0.855
        const reachZ = p.reachZ ?? 0.76
        const tap = Math.max(0, Math.sin(t * 11 + (side === 'l' ? 0 : Math.PI))) * 0.018
        const jitter = Math.sin(t * 7.3 + sx * 2) * 0.008
        handLocal = new THREE.Vector3(sx * 0.155 + jitter, deskH + 0.01 + tap, reachZ - 0.04)
        poleLocal = new THREE.Vector3(S.x + sx * 0.32, S.y - 0.48, S.z - 0.15)
      } else if (p.mode === 'sleep' && sitting) {
        const deskH = p.deskHeight ?? 0.85
        handLocal = new THREE.Vector3(sx * 0.18, deskH + 0.06, (p.reachZ ?? 0.72) - 0.12)
        poleLocal = new THREE.Vector3(sx * 0.5, deskH - 0.3, 0.2)
      } else if (p.mode === 'sitIdle' || (p.mode === 'lookAt' && sitting)) {
        handLocal = new THREE.Vector3(sx * 0.155, hipRootY + 0.1, S.z + 0.2)
        poleLocal = new THREE.Vector3(sx * 0.48, S.y - 0.42, S.z - 0.1)
        if (p.mode === 'lookAt' && side === 'l') {
          handLocal = new THREE.Vector3(sx * 0.36 + Math.sin(t * 8) * 0.05, neckRoot0.y + 0.15, 0.2)
          poleLocal = new THREE.Vector3(sx * 0.8, neckRoot0.y - 0.25, 0.1)
        }
      } else if (p.mode === 'wave' && side === 'l') {
        handLocal = new THREE.Vector3(sx * 0.31 + Math.sin(t * 9) * 0.045, neckRoot0.y + 0.24, 0.2)
        poleLocal = new THREE.Vector3(sx * 0.65, neckRoot0.y - 0.18, 0.05)
      } else if (p.mode === 'drink') {
        const sip = Math.max(0, Math.sin(t * 1.6))
        if (side === 'r') {
          handLocal = new THREE.Vector3(sx * 0.14, chestY + 0.12 + sip * (neckRoot0.y - chestY - 0.02), 0.26)
          poleLocal = new THREE.Vector3(sx * 0.7, chestY - 0.05, -0.05)
        } else {
          handLocal = new THREE.Vector3(sx * 0.21, hipRootY + 0.04, 0.05)
          poleLocal = new THREE.Vector3(sx * 0.6, hipRootY + 0.2, -0.15)
        }
      } else if (p.mode === 'read') {
        handLocal = new THREE.Vector3(sx * 0.125, chestY + Math.sin(t * 1.2) * 0.004, 0.26)
        poleLocal = new THREE.Vector3(sx * 0.6, chestY - 0.25, 0.05)
      } else if (p.mode === 'water') {
        handLocal = side === 'r' ? new THREE.Vector3(0.15, chestY - 0.02, 0.34) : new THREE.Vector3(-0.22, hipRootY + 0.02, 0.08)
        poleLocal = new THREE.Vector3(sx * 0.7, chestY - 0.3, -0.05)
      } else if (p.mode === 'stretch') {
        handLocal = new THREE.Vector3(sx * (0.22 + Math.sin(t * 1.8) * 0.03), neckRoot0.y + 0.42, 0.06)
        poleLocal = new THREE.Vector3(sx * 0.7, neckRoot0.y + 0.1, -0.1)
      } else if (p.mode === 'play') {
        const press = Math.sin(t * 12 + sx * 1.5) * 0.014
        handLocal = new THREE.Vector3(sx * 0.14, chestY + press, 0.3)
        poleLocal = new THREE.Vector3(sx * 0.5, chestY - 0.3, 0.05)
      } else if (p.mode === 'walk') {
        const ph = t * 9 + (side === 'l' ? 0 : Math.PI)
        handLocal = new THREE.Vector3(sx * 0.215, hipRootY + 0.04, S.z - Math.sin(ph) * 0.15)
        poleLocal = new THREE.Vector3(S.x + sx * 0.3, S.y - 0.45, S.z - 0.35)
      } else if (p.mode === 'chat' && side === 'l' && Math.sin(t * 2.1) > 0.25) {
        handLocal = new THREE.Vector3(0.24 + Math.sin(t * 5) * 0.03, chestY + 0.12, 0.26)
        poleLocal = new THREE.Vector3(0.6, chestY - 0.2, 0)
      } else {
        const sway = Math.sin(t * 1.5 + (side === 'l' ? 0 : Math.PI)) * 0.012
        handLocal = new THREE.Vector3(sx * 0.21 * bwK, hipRootY + 0.02 + sway, S.z + 0.045)
        poleLocal = new THREE.Vector3(S.x + sx * 0.3, S.y - 0.45, S.z - 0.32)
      }
      solveBoneChainIK(UA, UB, UC, toWorld(handLocal), toWorld(poleLocal))
    }

    // 头部位置与旋转（跟随颈骨位置，局部旋转由 lookYaw/lookPitch 控制）
    root.updateMatrixWorld(true)
    const neckRoot = toLocal(B.head!.getWorldPosition(new THREE.Vector3()))
    const sitForwardShift = sitting ? -Math.sin(p.mode === 'sitWork' ? 0.06 : 0) * 0.04 : 0
    headPivot.position.set(neckRoot.x, neckRoot.y, neckRoot.z + sitForwardShift)

    shoeL.visible = shoeR.visible = collarMesh.visible = true
    const al = toLocal(B.ankle_l!.getWorldPosition(new THREE.Vector3()))
    const ar = toLocal(B.ankle_r!.getWorldPosition(new THREE.Vector3()))
    shoeL.position.set(al.x, al.y - 0.012, al.z + 0.032)
    shoeR.position.set(ar.x, ar.y - 0.012, ar.z + 0.032)
    collarMesh.position.set(neckRoot.x, neckRoot.y - 0.078, neckRoot.z + sitForwardShift * 0.5 + 0.005)
    collarMesh.scale.set(1.12, 0.82, 1)
    const lookYaw = p.headYaw ?? (p.mode === 'sitWork' ? Math.sin(t * 0.65) * 0.06 : p.mode === 'chat' ? Math.sin(t * 1.6) * 0.09 : Math.sin(t * 0.8) * 0.05)
    const lookPitch = p.headPitch ?? (p.mode === 'sitWork' ? 0.1 + Math.sin(t * 2.3) * 0.02 : p.mode === 'read' ? 0.28 : p.mode === 'sleep' ? 0.36 : 0)
    headPivot.rotation.set(lookPitch, lookYaw, p.mode === 'lookAt' ? Math.sin(t * 3) * 0.04 : 0)
  }

  // 活动道具（喝水杯/书/浇水壶，只在对应姿态显示）
  const mugG = new THREE.Group()
  {
    const mMat = stdMat('#ffd166', { roughness: 0.35 })
    mugG.add(new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.045, 0.095, 20), mMat))
    const mh = new THREE.Mesh(new THREE.TorusGeometry(0.028, 0.008, 8, 16, Math.PI), mMat)
    mh.rotation.z = -Math.PI / 2; mh.position.x = 0.05
    mugG.add(mh)
  }
  const bookG = new THREE.Group()
  {
    const cov = stdMat('#c7546e', { roughness: 0.6 }), pg = stdMat('#fffaf0')
    for (const sx of [-1, 1]) {
      const half = new THREE.Group()
      half.add(new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.15, 0.01), cov))
      const p = new THREE.Mesh(new THREE.BoxGeometry(0.104, 0.142, 0.014), pg)
      p.position.z = 0.006; half.add(p)
      half.position.x = sx * 0.052; half.rotation.y = sx * -0.42
      bookG.add(half)
    }
  }
  root.add(mugG, bookG)
  mugG.visible = false; bookG.visible = false

  // 圆润鞋子与领口边（人类官方骨骼身体配件，位置每帧跟随骨骼）
  const shoeMat = new THREE.MeshLambertMaterial({ color: '#3d3547', envMapIntensity: 0.2 })
  const collarMat = new THREE.MeshLambertMaterial({ color: shadeColor(avatar.shirt || '#e05d8f', -26), envMapIntensity: 0.2 })
  const shoeGeo = new RoundedBoxGeometry(0.105, 0.068, 0.155, 3, 0.03)
  const collarGeo = new THREE.TorusGeometry(0.108, 0.022, 10, 32)
  const shoeL = new THREE.Mesh(shoeGeo, shoeMat), shoeR = new THREE.Mesh(shoeGeo, shoeMat)
  const collarMesh = new THREE.Mesh(collarGeo, collarMat)
  collarMesh.rotation.x = Math.PI / 2
  root.add(shoeL, shoeR, collarMesh)
  shoeL.visible = shoeR.visible = collarMesh.visible = false

  function pose(p: PoseParams): void {
    if (isHumanAvatar(avatar)) {
      legacyTorsoGroup.visible = false
      legacyLimbsGroup.visible = false
      bodyHolder.visible = true
      headPivot.visible = true
      legacyHeadInner.visible = false
      poseHuman(p)
      collarMat.color.set(shadeColor(avatar.shirt || '#e05d8f', -26))
      mugG.visible = p.mode === 'drink'
      bookG.visible = p.mode === 'read'
      if (humanBody) {
        if (mugG.visible) {
          const wristW = humanBody.bones.wrist_r!.getWorldPosition(new THREE.Vector3())
          const lp = root.worldToLocal(wristW)
          mugG.position.set(lp.x + 0.01, lp.y + 0.04, lp.z)
        } else if (bookG.visible) {
          bookG.position.set(0, root.worldToLocal(humanBody.bones.chest!.getWorldPosition(new THREE.Vector3())).y - 0.04, 0.28)
          bookG.rotation.set(-0.62, 0, 0)
        }
      }
    } else {
      bodyHolder.visible = false
      headPivot.visible = false
      shoeL.visible = shoeR.visible = collarMesh.visible = false
      mugG.visible = false; bookG.visible = false
      legacyTorsoGroup.visible = true
      legacyLimbsGroup.visible = true
      legacyHeadInner.visible = true
      poseLegacyLimbs(p)
    }
  }

  function ensureAndSync(): void {
    const my = ++ensureSeq
    void ensureRigAssetsForAvatar(avatar, currentMood).then(() => {
      if (disposed || my !== ensureSeq) return
      syncHuman()
    })
  }

  function syncHuman(): void {
    if (isHumanAvatar(avatar)) {
      legacyTorsoGroup.visible = false
      legacyLimbsGroup.visible = false
      bodyHolder.visible = true
      buildHumanHeadIfNeeded()
      buildHumanBodyIfNeeded()
      const ck = headColorSignature(avatar)
      if (ck !== lastColorSig) { lastColorSig = ck; refreshHumanMaterials(); updateHumanBodyColors() }
      redrawFace(currentMood)
    } else {
      headPivot.visible = false
      bodyHolder.visible = false
      buildLegacyBodyAndHead()
    }
  }

  // 资源加载完成时刷新未就绪材质/表情（如发丝贴图、晚到的五官贴图）
  const unsubAssets = onOfficeMiiAssetsChange(() => {
    if (disposed) return
    if (isHumanAvatar(avatar)) {
      if (!humanHeadReady || !humanBody) syncHuman()
      refreshHumanMaterials()
      redrawFace(currentMood)
    }
  })

  syncHuman()

  return {
    root,
    headPivot,
    faceTexture,
    redrawFace,
    isReady: () => !isHumanAvatar(avatar) || (humanHeadReady && !!humanBody),
    setAvatar(next: Partial<OfficeAvatar>) {
      const prev = avatar
      avatar = normalizeOfficeAvatar({ ...avatar, ...next })
      const sp = (avatar.species || 'human')
      const prevSp = (prev.species || 'human')
      if (sp !== prevSp || avatar.robot !== prev.robot) {
        humanHeadBuiltKey = ''
        lastBodySig = ''
        lastColorSig = ''
        humanHeadReady = false
      }
      syncHuman()
      // 若当前选择还有未加载部件，后台加载完成后补齐
      const ck = headColorSignature(avatar)
      if (isHumanAvatar(avatar) && ck !== lastColorSig) { lastColorSig = ck; refreshHumanMaterials(); updateHumanBodyColors() }
      ensureAndSync()
    },
    pose,
    dispose() {
      if (disposed) return
      disposed = true
      unsubAssets()
      disposeObjTree(humanHeadRoot)
      disposeObjTree(humanBody?.scene || new THREE.Group())
      if (humanBody) {
        for (const g of humanBody.ownedGeos) g.dispose()
        humanBody.mixer.stopAllAction()
      }
      disposeObjTree(bodyHolder)
      disposeObjTree(legacyBodyBox)
      disposeObjTree(legacyHeadInner)
      disposeObjTree(legacyLimbsGroup)
      faceTexture.dispose()
      for (const m of persistentMats) if (m !== faceMat) m.dispose()
      faceMat.dispose()
      mugG.removeFromParent()
      bookG.removeFromParent()
      shoeL.removeFromParent(); shoeR.removeFromParent(); collarMesh.removeFromParent()
      shoeGeo.dispose(); collarGeo.dispose(); shoeMat.dispose(); collarMat.dispose()
      root.removeFromParent()
    },
  }
}

function drawRobotFace(ctx: CanvasRenderingContext2D, a: OfficeAvatar, size: number, mood: SpriteMood) {
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.fillStyle = a.skin || '#c9d6e8'
  ctx.fillRect(0, 0, size, size)
  const cx = size * 0.25, cy = size * 0.5
  const w = size * 0.3, h = size * 0.21
  ctx.fillStyle = '#1b2434'
  ctx.beginPath(); ctx.roundRect(cx - w / 2, cy - h / 2, w, h, h * 0.28); ctx.fill()
  ctx.fillStyle = a.accent || '#8ff5d2'
  const lerpX = (off: number) => cx + off * (w * 0.5) * Math.PI * 0.5
  for (const ex of [lerpX(-0.36), lerpX(0.36)]) {
    if (mood === 'sleep') ctx.fillRect(ex - 14, eyOff(mood), 28, 5)
    else if (mood === 'happy' || mood === 'love') {
      ctx.strokeStyle = a.accent || '#8ff5d2'; ctx.lineWidth = 7; ctx.lineCap = 'round'
      ctx.beginPath(); ctx.arc(ex, eyOff(mood) + 6, 13, Math.PI * 1.1, Math.PI * 1.9); ctx.stroke()
    } else {
      ctx.beginPath(); ctx.roundRect(ex - 11, eyOff(mood) - 13, 22, 26, 8); ctx.fill()
      ctx.fillStyle = 'rgba(255,255,255,0.7)'; ctx.fillRect(ex - 7, eyOff(mood) - 10, 6, 6); ctx.fillStyle = a.accent || '#8ff5d2'
    }
  }
  ctx.restore()
  function eyOff(_m: SpriteMood) { return cy }
}

function drawAnimalFace(ctx: CanvasRenderingContext2D, a: OfficeAvatar, size: number, mood: SpriteMood) {
  const skin = a.species === 'penguin' ? '#2a3550' : a.skin || '#f2b36d'
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.fillStyle = skin
  ctx.fillRect(0, 0, size, size)
  ctx.lineCap = 'round'
  const cx = size * 0.25
  ctx.fillStyle = a.species === 'cat' ? shadeColor(skin, 28) : '#faf3e6'
  ctx.beginPath(); ctx.ellipse(cx, size * 0.61, size * 0.095, size * 0.07, 0, 0, Math.PI * 2); ctx.fill()
  for (const fx of [-0.042, 0.042]) {
    const ex = cx + fx * size, ey = size * 0.49
    if (mood === 'happy' || mood === 'love') {
      ctx.strokeStyle = '#2b2330'; ctx.lineWidth = 7
      ctx.beginPath(); ctx.arc(ex, ey + 6, 22, Math.PI * 1.1, Math.PI * 1.9); ctx.stroke()
    } else {
      ctx.fillStyle = a.eyeColor || '#2e2636'
      ctx.beginPath(); ctx.ellipse(ex, ey, 23, 28, 0, 0, Math.PI * 2); ctx.fill()
      ctx.fillStyle = '#ffffff'
      ctx.beginPath(); ctx.arc(ex - 7, ey - 10, 8, 0, Math.PI * 2); ctx.fill()
      ctx.beginPath(); ctx.arc(ex + 6, ey + 10, 4, 0, Math.PI * 2); ctx.fill()
    }
  }
  ctx.fillStyle = 'rgba(244,124,138,0.5)'
  ctx.beginPath(); ctx.ellipse(cx - size * 0.07, size * 0.56, 20, 12, 0, 0, Math.PI * 2); ctx.fill()
  ctx.beginPath(); ctx.ellipse(cx + size * 0.07, size * 0.56, 20, 12, 0, 0, Math.PI * 2); ctx.fill()
  if (a.species !== 'penguin') {
    ctx.fillStyle = '#3b2b33'
    ctx.beginPath(); ctx.ellipse(cx, size * 0.59, 11, 8, 0, 0, Math.PI * 2); ctx.fill()
  }
  ctx.strokeStyle = '#5c3c42'; ctx.lineWidth = 5
  ctx.beginPath()
  ctx.moveTo(cx - 22, size * 0.63); ctx.quadraticCurveTo(cx - 10, size * 0.645, cx, size * 0.625)
  ctx.quadraticCurveTo(cx + 10, size * 0.645, cx + 22, size * 0.63)
  ctx.stroke()
  ctx.restore()
}

