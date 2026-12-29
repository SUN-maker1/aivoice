// 共享离屏 3D 肖像与缩略图渲染器：生成透明背景 PNG dataURL，带 LRU 缓存，供头像徽章、发型缩略图、脸型预览使用。
import * as THREE from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import type { OfficeAvatar } from './officeTypes'
import { createMiiRig, computeHeadDims } from './officeMii3D'
import { normalizeOfficeAvatar } from './officeAvatarParts'
import { ensureRigAssetsForAvatar } from './officeMiiAssets'
export { ensureRigAssetsForAvatar }
import type { SpriteMood } from './officeSprites'

let renderer: THREE.WebGLRenderer | null = null
let scene: THREE.Scene | null = null
let camera: THREE.PerspectiveCamera | null = null
let initFailed = false

const cache = new Map<string, string>()
const MAX_CACHE = 420

function ensureStudio(): boolean {
  if (renderer && scene && camera) return true
  if (initFailed || typeof document === 'undefined') return false
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true, powerPreference: 'low-power' })
    renderer.setClearColor(0x000000, 0)
    renderer.setPixelRatio(2)
    renderer.setSize(256, 256, false)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.06

    scene = new THREE.Scene()
    // 柔和室内环境反射（让头发/眼镜/衣服有细腻立体高光而非灰扑扑）
    const pmrem = new THREE.PMREMGenerator(renderer)
    const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04)
    scene.environment = envRT.texture
    scene.environmentIntensity = 0.55
    pmrem.dispose()

    const hemi = new THREE.HemisphereLight(0xfff7ec, 0x6a6478, 1.2)
    scene.add(hemi)
    const key = new THREE.DirectionalLight(0xffffff, 2.15)
    key.position.set(1.8, 3.2, 4.0)
    scene.add(key)
    const fill = new THREE.DirectionalLight(0xdbe8ff, 0.85)
    fill.position.set(-2.4, 1.2, 2.4)
    scene.add(fill)
    const rim = new THREE.DirectionalLight(0xfff0d6, 1.25)
    rim.position.set(-1.2, 2.6, -3.0)
    scene.add(rim)

    camera = new THREE.PerspectiveCamera(26, 1, 0.05, 30)
    return true
  } catch {
    initFailed = true
    renderer = null
    return false
  }
}

function avatarKey(a: OfficeAvatar): string {
  return JSON.stringify(a)
}

export type PortraitMode = 'head' | 'hair' | 'facePreset' | 'bust'

/**
 * 渲染角色的 3D 透明背景头像/发型缩略图 dataURL（同步、带缓存；失败返回 ''）。
 */
export function get3DPortraitUrl(input: Partial<OfficeAvatar>, mode: PortraitMode = 'head', mood: SpriteMood = 'idle', yaw = 0): string {
  if (!ensureStudio() || !renderer || !scene || !camera) return ''
  const a = normalizeOfficeAvatar(input)
  const key = `${avatarKey(a)}|${mode}|${mood}|${yaw.toFixed(2)}`
  const hit = cache.get(key)
  if (hit) return hit

  const rig = createMiiRig(a, { hideHair: mode === 'facePreset' })
  if (rig.isReady && !rig.isReady()) {
    rig.dispose()
    return ''
  }
  try {
    // 摆成标准站姿取景
    rig.pose({ mode: 'stand', time: 0, headYaw: 0 })
    rig.redrawFace(mood)
    const dims = computeHeadDims(a)
    // 头中心世界坐标：站姿骨盆在 pelvisY 附近，headPivot 在 torsoGroup 内
    const headWorld = new THREE.Vector3()
    rig.root.updateMatrixWorld(true)
    // headPivot 的局部 Y=0 是颈枢轴，头中心在 headAnchor 偏移处：直接取 headMesh 位置更稳
    const headObj = rig.root.getObjectByName('mii-head') || rig.headPivot
    headObj.getWorldPosition(headWorld)

    scene.add(rig.root)
    rig.root.rotation.y = yaw

    if (mode === 'hair') {
      // 发型缩略图：微侧 3/4 角度展示发型体积与刘海
      rig.root.rotation.y = yaw || -0.22
      const dist = 2.3
      camera.position.set(0, headWorld.y + 0.14, headWorld.z + dist)
      camera.lookAt(0, headWorld.y + 0.08, headWorld.z)
    } else if (mode === 'facePreset') {
      const dist = 1.78 + (dims.scale - 1) * 0.6
      camera.position.set(0, headWorld.y + 0.03, headWorld.z + dist)
      camera.lookAt(0, headWorld.y + 0.03, headWorld.z)
    } else if (mode === 'bust') {
      const dist = 3.1
      camera.position.set(0.2, headWorld.y - 0.35, headWorld.z + dist)
      camera.lookAt(0, headWorld.y - 0.32, headWorld.z)
    } else {
      // 默认头像：大头 + 一点肩部，头顶丸子/发髻留足余量
      const dist = 2.16
      camera.position.set(0, headWorld.y + 0.1, headWorld.z + dist)
      camera.lookAt(0, headWorld.y + 0.03, headWorld.z)
    }

    renderer.render(scene, camera)
    const url = renderer.domElement.toDataURL('image/png')
    if (cache.size >= MAX_CACHE) {
      const first = cache.keys().next().value
      if (first) cache.delete(first)
    }
    cache.set(key, url)
    return url
  } finally {
    scene.remove(rig.root)
    rig.dispose()
    renderer.renderLists.dispose()
  }
}

export function clearPortraitCache(): void {
  cache.clear()
}
