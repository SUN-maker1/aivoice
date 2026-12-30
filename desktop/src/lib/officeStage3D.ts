// AI 工作台 3D 办公室主舞台（Three.js）：
// 斜后 3/4 默认视角同时看清「坐在工位背对镜头办公」与「亮着的电脑屏幕内容实时变化」。
// 角色坐姿由 IK 保证大腿贴椅面、小腿垂地、双手在键盘上敲击；点击角色可旋转椅子转身看你并挥手。
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import type { OfficeCharacter, OfficeSettings } from './officeTypes'
import { createMiiRig, type MiiRig } from './officeMii3D'
import { shadeColor } from './officeMiiFaceTexture'
import { drawScreenContent, drawSideScreenContent } from './officeScreens'
import { normalizeOfficeAvatar } from './officeAvatarParts'
import type { SpriteMood } from './officeSprites'
import type { SafeInsets } from './officePanelLayout'
import { OFFICE_PIVOT_BOUNDS, clampPivotOnFloor, computeSafeFocusPosition, computeTopView, interpolateOffsetOnSphere } from './officeCamera'

export interface OfficeStage3DCallbacks {
  onSelect?: (charId: string, opts?: { additive?: boolean; double?: boolean }) => void
  onOpenChat?: (charId: string) => void
  onContextMenu?: (clientX: number, clientY: number, charId: string | null) => void
  onDeskClick?: (deskIndex: number) => void
  onOutboxClick?: () => void
  onMeetingClick?: () => void
  onWhiteboardClick?: () => void
  onMoveCharacter?: (charId: string, deskIndex: number) => void
  onDropTaskOnChar?: (charId: string, payload: { title?: string; prompt: string }) => void
  onPoke?: (charId: string) => void
}

/** 工位桌面中心（z 较小为北/显示器侧，人物坐在 +z 南侧背对南镜头） */
export const DESK_3D_SLOTS = [
  { x: -6.3, z: -3.1 }, { x: -2.1, z: -3.1 }, { x: 2.1, z: -3.1 }, { x: 6.3, z: -3.1 },
  { x: -6.3, z: 1.9 }, { x: -2.1, z: 1.9 }, { x: 2.1, z: 1.9 }, { x: 6.3, z: 1.9 },
]
export const CHAIR_OFFSET_Z = 0.88
export const SEAT_HEIGHT = 0.46
export const DESKTOP_Y = 0.78

function srgbMat(color: string, opts?: { roughness?: number; metalness?: number; map?: THREE.Texture; emissive?: string; emissiveIntensity?: number; side?: THREE.Side }) {
  return new THREE.MeshStandardMaterial({
    color: new THREE.Color(color),
    roughness: opts?.roughness ?? 0.7,
    metalness: opts?.metalness ?? 0.02,
    map: opts?.map,
    emissive: opts?.emissive ? new THREE.Color(opts.emissive) : new THREE.Color(0),
    emissiveIntensity: opts?.emissiveIntensity ?? 0,
    side: opts?.side,
  })
}

function rbox(w: number, h: number, d: number, r: number, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 3, r), mat)
  m.position.set(x, y, z)
  m.castShadow = true
  m.receiveShadow = true
  return m
}

function cyl(rt: number, rb: number, h: number, mat: THREE.Material, x = 0, y = 0, z = 0, seg = 24): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg), mat)
  m.position.set(x, y, z)
  m.castShadow = true
  m.receiveShadow = true
  return m
}

// —— 程序化纹理 ——
function makeWoodTexture(theme: string): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = 1024; c.height = 1024
  const ctx = c.getContext('2d')!
  const palettes: Record<string, [string, string, string]> = {
    cream: ['#d7b288', '#c7a078', '#b48d64'],
    mint: ['#cbbda2', '#beae92', '#ab9c82'],
    cafe: ['#b98c5e', '#a97b4f', '#936640'],
    cyber: ['#434e63', '#384256', '#2d3648'],
  }
  const [base, mid, line] = palettes[theme] || palettes.cream!
  ctx.fillStyle = base
  ctx.fillRect(0, 0, 1024, 1024)
  const rows = 16
  const rowH = 1024 / rows
  for (let r = 0; r < rows; r++) {
    const y = r * rowH
    const offset = (r % 3) * 170
    // 每块地板略微色差
    for (let k = -1; k < 4; k++) {
      const x = k * 340 + offset
      const shade = ((r * 13 + k * 7) % 11 - 5) * 2.2
      ctx.fillStyle = shade > 0 ? `rgba(255,245,225,${shade / 40})` : `rgba(90,60,30,${-shade / 45})`
      ctx.fillRect(x + 1, y + 1, 338, rowH - 2)
    }
    ctx.fillStyle = line
    ctx.fillRect(0, y, 1024, 2)
    ctx.fillRect(0, y, 1024, 1)
    for (let k = -1; k < 4; k++) ctx.fillRect(k * 340 + offset, y, 2, rowH)
    // 淡淡木纹
    ctx.strokeStyle = 'rgba(120,85,50,0.07)'
    ctx.lineWidth = 1.2
    for (let g = 0; g < 4; g++) {
      const gy = y + 10 + g * 15 + ((r * 3 + g) % 5)
      ctx.beginPath(); ctx.moveTo(0, gy)
      for (let x = 0; x <= 1024; x += 64) ctx.lineTo(x, gy + Math.sin(x / 90 + r) * 2.5)
      ctx.stroke()
    }
    void mid
  }
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  tex.repeat.set(4.5, 3.2)
  tex.anisotropy = 8
  return tex
}

function makeKeyboardTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = 512; c.height = 180
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#e9e7e1'; ctx.fillRect(0, 0, 512, 180)
  ctx.fillStyle = '#c4c0b8'
  for (let r = 0; r < 4; r++) {
    for (let k = 0; k < 14; k++) {
      ctx.beginPath(); ctx.roundRect(12 + k * 35, 14 + r * 34, 29, 27, 4); ctx.fill()
    }
  }
  ctx.fillStyle = '#d6d2ca'
  ctx.beginPath(); ctx.roundRect(120, 14 + 4 * 34 - 4, 210, 26, 4); ctx.fill()
  // 空格键
  ctx.fillStyle = '#c4c0b8'
  ctx.beginPath(); ctx.roundRect(130, 14 + 3 * 34, 250, 27, 4); ctx.fill()
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  t.anisotropy = 4
  return t
}

function makeSkyWindowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = 256; c.height = 384
  const ctx = c.getContext('2d')!
  const g = ctx.createLinearGradient(0, 0, 0, 384)
  g.addColorStop(0, '#9fd3ff')
  g.addColorStop(0.65, '#d8efff')
  g.addColorStop(1, '#f6fbff')
  ctx.fillStyle = g; ctx.fillRect(0, 0, 256, 384)
  ctx.fillStyle = 'rgba(255,255,255,0.8)'
  for (const [x, y, rx] of [[60, 95, 42], [95, 88, 34], [175, 170, 48], [205, 165, 32]] as Array<[number, number, number]>) {
    ctx.beginPath(); ctx.ellipse(x, y, rx, rx * 0.42, 0, 0, Math.PI * 2); ctx.fill()
  }
  // 远景城市天际线
  ctx.fillStyle = 'rgba(150,185,215,0.5)'
  for (let i = 0; i < 9; i++) {
    const bh = 60 + ((i * 37) % 90)
    ctx.fillRect(i * 30, 384 - bh - 40, 26, bh)
  }
  ctx.fillStyle = 'rgba(130,165,195,0.45)'
  ctx.fillRect(0, 344, 256, 40)
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  return t
}

/** 单个显示器的动态屏幕画布（主屏/副屏各自独立纹理，按岗位与任务绘制） */
class DeskScreen {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  texture: THREE.CanvasTexture
  lastDraw = -1
  private tickSeed: number
  private index: number
  private kind: 'main' | 'side'

  constructor(index: number, kind: 'main' | 'side' = 'main') {
    this.index = index
    this.kind = kind
    this.canvas = document.createElement('canvas')
    this.canvas.width = kind === 'side' ? 384 : 512
    this.canvas.height = kind === 'side' ? 240 : 320
    this.ctx = this.canvas.getContext('2d')!
    this.texture = new THREE.CanvasTexture(this.canvas)
    this.texture.colorSpace = THREE.SRGBColorSpace
    this.texture.anisotropy = 4
    this.tickSeed = index * 1.7 + (kind === 'side' ? 0.63 : 0)
  }

  update(c: OfficeCharacter | undefined, now: number, force = false) {
    if (!force && now - this.lastDraw < 100 + this.index * 9 + (this.kind === 'side' ? 25 : 0)) return
    this.lastDraw = now
    const t = now / 1000 + this.tickSeed
    if (this.kind === 'side') drawSideScreenContent(this.ctx, c, t, this.index)
    else drawScreenContent(this.ctx, c, t, this.index)
    this.texture.needsUpdate = true
  }
}

type PoseKind = Parameters<MiiRig['pose']>[0]['mode']
type ActivityKind = 'workDesk' | 'coffee' | 'sofa' | 'read' | 'chat' | 'garden' | 'gym' | 'arcade' | 'window' | 'stroll'

interface ActivitySpot {
  x: number; z: number; yaw: number
  durMin: number; durMax: number
  pose: PoseKind
  seatY?: number
  bubbles: string[]
}

interface ChatSession {
  id: string
  idA: string; idB: string
  lines: string[]
  startAt: number
  nextTurnAt: number
  step: number
  until: number
}

interface Actor3D {
  id: string
  rig: MiiRig
  avatarKey: string
  mood: SpriteMood
  rigLastMood?: SpriteMood
  labelSprite: THREE.Sprite
  labelKey: string
  bubbleSprite: THREE.Sprite
  bubbleKey: string
  bubbleText: string
  bubbleUntil: number
  ring: THREE.Mesh
  rootPos: THREE.Vector3
  curYaw: number
  lookAtUntil: number
  waveUntil: number
  confettiCooldown: number
  state: 'idleDesk' | 'work' | 'walk' | 'activity' | 'alert'
  afterWalk: 'work' | 'activity' | 'idle'
  activity: ActivityKind
  activityTarget: THREE.Vector3
  activityYaw: number
  activityUntil: number
  nextDecisionAt: number
  route: THREE.Vector3[]
  walkSpeed: number
  animTime: number
  chatId: string
  waterAt: number
  durSec: number
  arriveBubble: string
  poseKind: PoseKind
  poseSeatY?: number
}

// 过道航点格网：避开所有工位、椅子、家具，直线段全在畅通走道上
const NAV_XS = [-8.9, -4.2, 0, 4.2, 8.9]
const NAV_ZS = [-6.2, -0.3, 3.9]

function buildRoute(from: { x: number; z: number }, to: { x: number; z: number }): THREE.Vector3[] {
  const W = NAV_XS.length
  const idx = (ix: number, iz: number) => iz * W + ix
  const nearestNode = (x: number, z: number) => {
    let best = 0, bd = Infinity
    for (let iz = 0; iz < NAV_ZS.length; iz++) {
      for (let ix = 0; ix < NAV_XS.length; ix++) {
        const d = Math.hypot(NAV_XS[ix]! - x, NAV_ZS[iz]! - z)
        if (d < bd) { bd = d; best = idx(ix, iz) }
      }
    }
    return best
  }
  const s = nearestNode(from.x, from.z), g = nearestNode(to.x, to.z)
  // BFS 最短路径
  const prev = new Map<number, number>()
  const visited = new Set<number>([s])
  const q = [s]
  while (q.length) {
    const cur = q.shift()!
    if (cur === g) break
    const cx = cur % W, cz = Math.floor(cur / W)
    const nbrs = [[cx - 1, cz], [cx + 1, cz], [cx, cz - 1], [cx, cz + 1]]
    for (const [nx, nz] of nbrs) {
      if (nx < 0 || nx >= W || nz < 0 || nz >= NAV_ZS.length) continue
      const ni = idx(nx!, nz!)
      if (!visited.has(ni)) { visited.add(ni); prev.set(ni, cur); q.push(ni) }
    }
  }
  const chain: number[] = []
  let cur: number | undefined = g
  while (cur !== undefined) { chain.unshift(cur); if (cur === s) break; cur = prev.get(cur) }
  const pts: THREE.Vector3[] = []
  const pushPt = (x: number, z: number) => {
    const last = pts[pts.length - 1]
    if (!last || Math.hypot(last.x - x, last.z - z) > 0.25) pts.push(new THREE.Vector3(x, 0, z))
  }
  for (const n of chain) pushPt(NAV_XS[n % W]!, NAV_ZS[Math.floor(n / W)]!)
  pushPt(to.x, to.z)
  return pts
}

const CHAT_PAIR_SPOTS: Array<[{ x: number; z: number; yaw: number }, { x: number; z: number; yaw: number }]> = [
  [{ x: -4.2, z: -0.6, yaw: 0 }, { x: -4.2, z: 0.35, yaw: Math.PI }],
  [{ x: 0, z: -0.6, yaw: 0 }, { x: 0, z: 0.35, yaw: Math.PI }],
  [{ x: 4.2, z: -0.6, yaw: 0 }, { x: 4.2, z: 0.35, yaw: Math.PI }],
  [{ x: -4.2, z: -6.4, yaw: Math.PI / 2 }, { x: -3.1, z: -6.4, yaw: -Math.PI / 2 }],
]

const CHAT_SCRIPTS: string[][] = [
  ['嗨，忙完啦？', '刚歇一会儿～', '今天进度还顺利吗？', '挺顺的，晚上喝一杯去！'],
  ['这个新功能好棒', '我也觉得！颜值拉满了', '走，去咖啡吧坐坐？', '等我五分钟！'],
  ['你听说了吗，隔壁组出新方案了', '真的假的？回头一起看看', '好啊，我整理一份给你', '谢啦！'],
  ['中午吃什么好呢', '要不要点那家轻食', '行，再加杯冰美式', '哈哈走起！'],
]

const SOLO_SPOTS: Record<string, ActivitySpot[]> = {
  coffee: [
    { x: -8.9, z: -1.5, yaw: -Math.PI / 2, durMin: 8, durMax: 14, pose: 'drink', bubbles: ['来杯咖啡提提神', '泡杯热拿铁～', '咖啡因补给中'] },
    { x: -8.9, z: -0.6, yaw: -Math.PI / 2, durMin: 8, durMax: 14, pose: 'drink', bubbles: ['喝点东西休息一下', '手冲一杯瑰夏'] },
    { x: -8.9, z: 0.25, yaw: -Math.PI / 2, durMin: 7, durMax: 12, pose: 'drink', bubbles: ['热茶一杯～', '补充点能量'] },
  ],
  read: [
    { x: -8.9, z: -4.9, yaw: -Math.PI / 2, durMin: 10, durMax: 16, pose: 'read', bubbles: ['看会儿技术书', '这本书写得不错', '安静充会儿电'] },
    { x: -8.9, z: -3.9, yaw: -Math.PI / 2, durMin: 10, durMax: 16, pose: 'read', bubbles: ['翻几页书看看', '查点设计灵感'] },
  ],
  sofa: [
    { x: -8.45, z: 6.95, yaw: Math.PI, durMin: 10, durMax: 18, pose: 'sitIdle', seatY: 0.38, bubbles: ['沙发瘫一会儿', '歇口气发会儿呆', '这里好舒服～'] },
    { x: -7.6, z: 6.95, yaw: Math.PI, durMin: 10, durMax: 18, pose: 'sitIdle', seatY: 0.38, bubbles: ['眯一小会儿', '放空一下大脑'] },
    { x: -6.75, z: 6.95, yaw: Math.PI, durMin: 10, durMax: 18, pose: 'sitIdle', seatY: 0.38, bubbles: ['休息一下再干', '沙发好软呀'] },
  ],
  garden: [
    { x: 8.9, z: -2.2, yaw: Math.PI / 2, durMin: 8, durMax: 13, pose: 'water', bubbles: ['给小花浇浇水', '花儿长高了吗'] },
    { x: 8.9, z: -1.2, yaw: Math.PI / 2, durMin: 8, durMax: 13, pose: 'water', bubbles: ['浇浇水心情好', '花房逛逛～'] },
    { x: 8.9, z: -0.2, yaw: Math.PI / 2, durMin: 8, durMax: 13, pose: 'water', bubbles: ['给绿植加点水', '绿意盎然呀'] },
    { x: 8.9, z: 0.8, yaw: Math.PI / 2, durMin: 8, durMax: 13, pose: 'water', bubbles: ['照看我的小花园', '花开得真好'] },
  ],
  gym: [
    { x: -4.2, z: 4.7, yaw: Math.PI, durMin: 8, durMax: 13, pose: 'stretch', bubbles: ['拉伸一下筋骨', '久坐起来活动下'] },
    { x: 0, z: 4.7, yaw: Math.PI, durMin: 8, durMax: 13, pose: 'stretch', bubbles: ['做做伸展运动', '扭扭腰放松肩'] },
    { x: 4.2, z: 4.7, yaw: Math.PI, durMin: 8, durMax: 13, pose: 'stretch', bubbles: ['舒展一下～', '活动活动手脚'] },
  ],
  arcade: [
    { x: -8.9, z: 3.55, yaw: -Math.PI / 2, durMin: 9, durMax: 14, pose: 'play', bubbles: ['来一局街机！', '放松一下手速', '看我必杀技！'] },
    { x: -8.9, z: 4.25, yaw: -Math.PI / 2, durMin: 9, durMax: 14, pose: 'play', bubbles: ['玩两把放松一下', '这关一定过！'] },
  ],
  window: [
    { x: -4.2, z: -6.2, yaw: Math.PI, durMin: 7, durMax: 12, pose: 'stand', bubbles: ['看看窗外的云', '晒晒太阳发会儿呆'] },
    { x: 0, z: -6.2, yaw: Math.PI, durMin: 7, durMax: 12, pose: 'stand', bubbles: ['窗外风景真好', '让眼睛休息一下'] },
    { x: 4.2, z: -6.2, yaw: Math.PI, durMin: 7, durMax: 12, pose: 'stand', bubbles: ['看看远处的风景', '深呼吸～'] },
  ],
  stroll: [
    { x: -4.2, z: -0.3, yaw: 0.6, durMin: 4, durMax: 7, pose: 'chat', bubbles: ['随便走走～', '逛一圈办公室'] },
    { x: 4.2, z: -0.3, yaw: -0.6, durMin: 4, durMax: 7, pose: 'chat', bubbles: ['溜达一下', '走一走更健康'] },
    { x: 0, z: 3.9, yaw: Math.PI * 0.5, durMin: 4, durMax: 7, pose: 'stand', bubbles: ['散步消食～'] },
    { x: 8.9, z: -3.0, yaw: -Math.PI * 0.5, durMin: 4, durMax: 7, pose: 'stand', bubbles: ['四处看看'] },
  ],
}

interface Particle3D {
  mesh: THREE.Mesh
  vel: THREE.Vector3
  born: number
  life: number
  spin: THREE.Vector3
  gravity?: number // 默认按彩纸重力；水滴用大重力快速下落
}

interface FlyCard {
  mesh: THREE.Mesh
  from: THREE.Vector3
  to: THREE.Vector3
  born: number
  dur: number
}

export class OfficeStage3D {
  private container: HTMLElement
  private cb: OfficeStage3DCallbacks
  private renderer: THREE.WebGLRenderer
  private scene: THREE.Scene
  private camera: THREE.PerspectiveCamera
  private controls: OrbitControls
  private sun!: THREE.DirectionalLight
  private hemi!: THREE.HemisphereLight
  private floorMesh!: THREE.Mesh
  private floorTheme = ''

  private actors = new Map<string, Actor3D>()
  private chars: OfficeCharacter[] = []
  private settings: OfficeSettings = { teamName: 'AI 办公室', bulletin: '', ambient: true, lighting: 'day', concurrency: 3 }
  private selected = new Set<string>()
  private hoveredId = ''

  private screens = new Map<number, DeskScreen>()
  private screenGlowLights = new Map<number, THREE.PointLight>()
  private deskChairs: THREE.Group[] = []
  private mainMonitorGroups: THREE.Group[] = []
  private deskPickMeshes: Array<{ mesh: THREE.Object3D; deskIndex: number }> = []
  private specialPickMeshes: Array<{ mesh: THREE.Object3D; kind: 'whiteboard' | 'meeting' | 'outbox' }> = []
  private confetti: Particle3D[] = []
  private flyCards: FlyCard[] = []
  private chatSessions = new Map<string, ChatSession>()
  private sideScreens = new Map<number, DeskScreen>()
  private arcadeCanvas: HTMLCanvasElement | null = null
  private arcadeTex: THREE.CanvasTexture | null = null
  private arcadeAt = 0
  private clockHands: { hour: THREE.Object3D; minute: THREE.Object3D } | null = null
  private cat: { group: THREE.Group; legs: THREE.Object3D[]; tail: THREE.Object3D; route: THREE.Vector3[]; pauseUntil: number; pos: THREE.Vector3; yaw: number } | null = null
  private catLoop = [new THREE.Vector3(-4.2, 0, -0.3), new THREE.Vector3(4.2, 0, -0.3), new THREE.Vector3(4.2, 0, 3.9), new THREE.Vector3(-4.2, 0, 3.9)]

  private raf = 0
  private started = false
  private lastFrame = 0
  private ro: ResizeObserver | null = null

  private camTween: { fromOffset: THREE.Vector3; toOffset: THREE.Vector3; fromTarget: THREE.Vector3; toTarget: THREE.Vector3; start: number; dur: number } | null = null
  private pointerDown = { x: 0, y: 0, t: 0 }
  private raycaster = new THREE.Raycaster()
  private disposed = false

  constructor(container: HTMLElement, cb: OfficeStage3DCallbacks = {}) {
    this.container = container
    this.cb = cb
    const w = Math.max(200, container.clientWidth || 900)
    const h = Math.max(180, container.clientHeight || 540)

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1))
    this.renderer.setSize(w, h, false)
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1.05
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this.renderer.domElement.style.cssText = 'display:block;width:100%;height:100%;outline:none;cursor:grab'
    container.appendChild(this.renderer.domElement)

    this.scene = new THREE.Scene()
    this.scene.background = new THREE.Color('#e9eef6')
    const pmrem = new THREE.PMREMGenerator(this.renderer)
    const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04)
    this.scene.environment = envRT.texture
    this.scene.environmentIntensity = 0.24
    pmrem.dispose()

    this.camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 120)
    this.controls = new OrbitControls(this.camera, this.renderer.domElement)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.12
    this.controls.rotateSpeed = 0.75
    this.controls.panSpeed = 0.85
    this.controls.zoomSpeed = 0.9
    this.controls.minDistance = 3.2
    this.controls.maxDistance = 34
    this.controls.maxPolarAngle = Math.PI * 0.46 // 不允许钻到地板下
    this.controls.minPolarAngle = Math.PI * 0.1
    this.controls.screenSpacePanning = false // 贴地平移：支点不往半空飘
    this.controls.addEventListener('start', () => this.cancelCamTween())

    this.buildLights()
    this.buildRoom()
    this.resetView(true)
    this.bindInput()

    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => this.resize())
      this.ro.observe(container)
    }
    this.resize()
  }

  private buildLights() {
    this.hemi = new THREE.HemisphereLight(0xfff5e6, 0x5f554c, 0.85)
    this.scene.add(this.hemi)
    this.sun = new THREE.DirectionalLight(0xfff1dc, 2.25)
    this.sun.position.set(8, 16, 7)
    this.sun.castShadow = true
    this.sun.shadow.mapSize.set(2048, 2048)
    this.sun.shadow.camera.left = -16
    this.sun.shadow.camera.right = 16
    this.sun.shadow.camera.top = 14
    this.sun.shadow.camera.bottom = -14
    this.sun.shadow.camera.near = 1
    this.sun.shadow.camera.far = 45
    this.sun.shadow.bias = -0.0005
    this.sun.shadow.normalBias = 0.02
    this.scene.add(this.sun)
    const fill = new THREE.DirectionalLight(0xcfe2ff, 0.45)
    fill.position.set(-10, 8, 6)
    this.scene.add(fill)
    // 后方轮廓光（打在角色后脑发丝与肩膀，头发有柔亮光泽层次）
    const rim = new THREE.DirectionalLight(0xfff0d8, 1.15)
    rim.position.set(3, 9, 14)
    this.scene.add(rim)
  }

  private buildRoom() {
    const root = new THREE.Group()
    root.name = 'office-room'
    this.scene.add(root)

    // 木地板
    const floorTex = makeWoodTexture('cream')
    this.floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(26, 19), srgbMat('#ffffff', { map: floorTex, roughness: 0.76 }))
    this.floorMesh.rotation.x = -Math.PI / 2
    this.floorMesh.receiveShadow = true
    root.add(this.floorMesh)

    // 办公区低饱和灰蓝地毯（衬托彩色角色与暖木桌，不抢视觉）
    const rug = rbox(19.4, 0.024, 11.4, 0.12, srgbMat('#bccbd4', { roughness: 0.95 }), 0, 0.012, -0.6)
    rug.receiveShadow = true
    root.add(rug)
    const rugInner = rbox(18.9, 0.026, 10.9, 0.12, srgbMat('#cfdbe2', { roughness: 0.95 }), 0, 0.014, -0.6)
    rugInner.receiveShadow = true
    root.add(rugInner)

    // 切面北墙（z=-8.5）与西墙（x=-11.2）：只建在远离镜头两侧，绝不挡视线
    const wallMat = srgbMat('#e9e1d3', { roughness: 0.88 })
    const trimMat = srgbMat('#ffffff', { roughness: 0.6 })
    const northWall = rbox(22.8, 3.6, 0.24, 0.03, wallMat, 0, 1.8, -8.5)
    root.add(northWall)
    const westWall = rbox(0.24, 3.6, 17.2, 0.03, wallMat, -11.3, 1.8, 0)
    root.add(westWall)
    // 踢脚线与护墙腰线
    root.add(rbox(22.8, 0.14, 0.05, 0.01, trimMat, 0, 0.07, -8.35))
    root.add(rbox(0.05, 0.14, 17.2, 0.01, trimMat, -11.15, 0.07, 0))

    // 北墙大窗户 ×3
    const winTex = makeSkyWindowTexture()
    for (const wx of [-6.4, -0.2, 5.8]) {
      root.add(rbox(3.4, 2.1, 0.12, 0.04, trimMat, wx, 2.05, -8.34))
      const glass = new THREE.Mesh(new THREE.PlaneGeometry(3.16, 1.86), new THREE.MeshBasicMaterial({ map: winTex }))
      glass.position.set(wx, 2.05, -8.27)
      root.add(glass)
      root.add(rbox(0.06, 1.9, 0.06, 0.01, trimMat, wx, 2.05, -8.25))
      root.add(rbox(3.2, 0.06, 0.06, 0.01, trimMat, wx, 2.05, -8.25))
      root.add(rbox(3.55, 0.08, 0.24, 0.02, trimMat, wx, 0.97, -8.28))
    }

    // 品牌木牌 / 团队铭牌（可更新 teamName）
    root.add(this.makeWallBanner())

    // 协同白板（北墙右侧，可点击打开看板）
    const wbCanvas = document.createElement('canvas')
    wbCanvas.width = 768; wbCanvas.height = 432
    const wctx = wbCanvas.getContext('2d')!
    wctx.fillStyle = '#ffffff'; wctx.fillRect(0, 0, 768, 432)
    wctx.fillStyle = '#3b5b8c'; wctx.font = '700 32px sans-serif'; wctx.fillText('团队协同白板 · 点击查看看板', 32, 54)
    const notes = [['#fde68a', '需求拆解'], ['#fbcfe8', 'UI 视觉稿'], ['#bbf7d0', '后端联调'], ['#bfdbfe', '验收测试'], ['#fed7aa', '发布复盘'], ['#e9d5ff', '用户反馈']]
    notes.forEach(([col, txt], i) => {
      const nx = 36 + (i % 3) * 240, ny = 96 + Math.floor(i / 3) * 150
      wctx.fillStyle = col!; wctx.fillRect(nx, ny, 210, 118)
      wctx.fillStyle = '#4a3f35'; wctx.font = '600 24px sans-serif'; wctx.fillText(txt!, nx + 24, ny + 62)
    })
    const wbTex = new THREE.CanvasTexture(wbCanvas)
    wbTex.colorSpace = THREE.SRGBColorSpace
    root.add(rbox(4.3, 2.45, 0.08, 0.04, trimMat, 9.4, 2.0, -8.34))
    const wbMesh = new THREE.Mesh(new THREE.PlaneGeometry(4.1, 2.25), srgbMat('#ffffff', { map: wbTex, roughness: 0.4 }))
    wbMesh.position.set(9.4, 2.0, -8.28)
    root.add(wbMesh)
    this.specialPickMeshes.push({ mesh: wbMesh, kind: 'whiteboard' })

    // 西墙咖啡吧 + 书架 + 绿植
    this.buildCoffeeBar(root)
    this.buildBookshelf(root, -10.8, -4.2)
    this.buildLoungeCorner(root)
    this.buildMeetingCorner(root)
    for (const [px, pz] of [[-10.3, -7.4], [10.3, -7.4], [-10.2, 7.4], [10.5, 7.4], [0.1, -7.5]] as Array<[number, number]>) {
      root.add(this.makePlant(px, pz, 1.1))
    }

    // 8 个完整工位（桌子、显示器、键盘、鼠标、水杯、台灯、铭牌、椅子、屏幕冷光）
    const kbTex = makeKeyboardTexture()
    const woodTopMat = srgbMat('#d6a46e', { roughness: 0.55 })
    const woodEdgeMat = srgbMat('#b9844e', { roughness: 0.62 })
    const legMetal = srgbMat('#e2e6ee', { roughness: 0.35, metalness: 0.45 })
    const darkBezel = srgbMat('#222a38', { roughness: 0.42 })
    const standMat = srgbMat('#4b5568', { roughness: 0.4, metalness: 0.5 })

    for (let i = 0; i < 8; i++) {
      const slot = DESK_3D_SLOTS[i]!
      const g = new THREE.Group()
      g.position.set(slot.x, 0, slot.z)
      root.add(g)

      // 桌面板 + 前沿封边
      g.add(rbox(2.32, 0.06, 1.08, 0.025, woodTopMat, 0, DESKTOP_Y - 0.03, 0))
      g.add(rbox(2.32, 0.018, 1.08, 0.006, woodEdgeMat, 0, DESKTOP_Y - 0.062, 0))
      for (const lx of [-1.08, 1.08]) for (const lz of [-0.46, 0.46]) {
        g.add(rbox(0.055, DESKTOP_Y - 0.06, 0.055, 0.012, legMetal, lx, (DESKTOP_Y - 0.06) / 2, lz))
      }
      // 桌下走线槽横梁
      g.add(rbox(2.1, 0.06, 0.08, 0.015, srgbMat('#c8ccd4'), 0, DESKTOP_Y - 0.14, -0.36))

      // 主显示器：抬高支架让屏幕下沿高于坐姿肩膀
      const mw = 1.16, mh = 0.72, my = 1.42
      const monGroup = new THREE.Group()
      monGroup.position.set(0.04, my, -0.3)
      monGroup.rotation.x = -0.07 // 屏幕略微后仰，正面上方镜头看得更全
      g.add(monGroup)
      this.mainMonitorGroups.push(monGroup)
      monGroup.add(rbox(mw + 0.04, mh + 0.04, 0.045, 0.016, darkBezel, 0, 0, -0.022))

      const scr = new DeskScreen(i)
      scr.update(undefined, performance.now(), true)
      const scrMesh = new THREE.Mesh(new THREE.PlaneGeometry(mw, mh), new THREE.MeshBasicMaterial({ map: scr.texture, toneMapped: false }))
      scrMesh.position.set(0, 0, 0.002)
      monGroup.add(scrMesh)
      this.screens.set(i, scr)
      this.deskPickMeshes.push({ mesh: scrMesh, deskIndex: i })

      // 支架（金属立柱 + 椭圆底座）
      g.add(rbox(0.065, my - mh / 2 - DESKTOP_Y, 0.04, 0.012, standMat, 0.04, (my - mh / 2 + DESKTOP_Y) / 2, -0.32))
      g.add(cyl(0.15, 0.17, 0.025, standMat, 0.04, DESKTOP_Y + 0.012, -0.28))

      // 键盘 + 鼠标垫 + 鼠标
      const matPad = rbox(0.86, 0.01, 0.34, 0.02, srgbMat('#4a5262', { roughness: 0.85 }), 0, DESKTOP_Y + 0.005, 0.12)
      g.add(matPad)
      const kbGeo = new THREE.BoxGeometry(0.62, 0.022, 0.21)
      const kbMats = [srgbMat('#e8e6e0'), srgbMat('#e8e6e0'), srgbMat('#ffffff', { map: kbTex }), srgbMat('#e8e6e0'), srgbMat('#e8e6e0'), srgbMat('#e8e6e0')]
      const kbMesh = new THREE.Mesh(kbGeo, kbMats)
      kbMesh.position.set(-0.02, DESKTOP_Y + 0.02, 0.12)
      kbMesh.castShadow = true; kbMesh.receiveShadow = true
      g.add(kbMesh)
      g.add(rbox(0.08, 0.035, 0.12, 0.03, srgbMat('#f3f1ec', { roughness: 0.4 }), 0.28, DESKTOP_Y + 0.025, 0.12))

      // 水杯（带把手）
      const mugMat = srgbMat('#e06d53', { roughness: 0.4 })
      const mug = cyl(0.055, 0.05, 0.11, mugMat, -0.78, DESKTOP_Y + 0.055, 0.16)
      g.add(mug)
      g.add(cyl(0.048, 0.048, 0.005, srgbMat('#6b4226'), -0.78, DESKTOP_Y + 0.108, 0.16))
      const handle = new THREE.Mesh(new THREE.TorusGeometry(0.032, 0.009, 8, 16, Math.PI), mugMat)
      handle.rotation.z = -Math.PI / 2
      handle.position.set(-0.83, DESKTOP_Y + 0.055, 0.16)
      g.add(handle)

      // 桌角小绿植 / 便利贴
      const potMat = srgbMat('#d98462', { roughness: 0.7 })
      g.add(cyl(0.055, 0.042, 0.09, potMat, 0.88, DESKTOP_Y + 0.045, -0.32))
      const leafMat = srgbMat('#4d9a62', { roughness: 0.6 })
      for (let l = 0; l < 4; l++) {
        const leaf = new THREE.Mesh(new THREE.SphereGeometry(0.045, 12, 10), leafMat)
        leaf.scale.set(0.5, 1.3, 0.5)
        leaf.position.set(0.88 + Math.cos(l * 1.6) * 0.03, DESKTOP_Y + 0.12, -0.32 + Math.sin(l * 1.6) * 0.03)
        leaf.rotation.z = Math.cos(l * 1.6) * 0.45
        g.add(leaf)
      }

      // 小台灯（可发光暖罩）
      const lampX = 0.94, lampZ = 0.28
      g.add(cyl(0.07, 0.08, 0.025, standMat, lampX, DESKTOP_Y + 0.012, lampZ))
      const arm = rbox(0.018, 0.3, 0.018, 0.006, standMat, lampX + 0.05, DESKTOP_Y + 0.15, lampZ)
      arm.rotation.z = -0.35
      g.add(arm)
      const shade = cyl(0.045, 0.075, 0.09, srgbMat('#ffd166', { emissive: '#ffd166', emissiveIntensity: 0.35 }), lampX + 0.1, DESKTOP_Y + 0.29, lampZ)
      g.add(shade)

      // 工位编号小立牌
      const deskHit = new THREE.Mesh(new THREE.BoxGeometry(2.34, 0.85, 1.1), new THREE.MeshBasicMaterial({ visible: false }))
      deskHit.position.set(0, DESKTOP_Y / 2, 0)
      g.add(deskHit)
      this.deskPickMeshes.push({ mesh: deskHit, deskIndex: i })

      // 屏幕前冷光（照在角色头发/肩膀上，增强正对屏幕氛围）
      const glow = new THREE.PointLight('#7cc4ff', 0.0, 2.6, 2)
      glow.position.set(slot.x, 1.32, slot.z + 0.16)
      this.scene.add(glow)
      this.screenGlowLights.set(i, glow)

      // 人体工学转椅（底座五星脚固定不动，上半椅身可旋转）
      const chairGroup = this.buildChair()
      chairGroup.position.set(slot.x, 0, slot.z + CHAIR_OFFSET_Z)
      root.add(chairGroup)
      this.deskChairs.push(chairGroup)
    }

    this.buildRichDecor(root, kbTex)
  }

  private makeWallBanner(): THREE.Group {
    const g = new THREE.Group()
    const c = document.createElement('canvas')
    c.width = 768; c.height = 160
    const ctx = c.getContext('2d')!
    ctx.fillStyle = '#2d3b52'
    ctx.beginPath(); ctx.roundRect(0, 0, 768, 160, 28); ctx.fill()
    ctx.fillStyle = '#ffd166'; ctx.font = '700 44px sans-serif'; ctx.fillText('AI VOICE', 44, 72)
    ctx.fillStyle = '#e8eefb'; ctx.font = '700 38px "PingFang SC", sans-serif'; ctx.fillText('人森风 AI 工作台', 44, 128)
    ctx.fillStyle = '#7fd4c1'; ctx.beginPath(); ctx.arc(690, 80, 34, 0, Math.PI * 2); ctx.fill()
    const tex = new THREE.CanvasTexture(c)
    tex.colorSpace = THREE.SRGBColorSpace
    const m = new THREE.Mesh(new THREE.PlaneGeometry(3.8, 0.8), new THREE.MeshBasicMaterial({ map: tex }))
    m.position.set(0, 3.18, -8.34)
    g.add(m)
    return g
  }

  private buildCoffeeBar(root: THREE.Group) {
    const g = new THREE.Group()
    const counterMat = srgbMat('#e9dcc8', { roughness: 0.7 })
    const topMat = srgbMat('#8c5e3c', { roughness: 0.5 })
    g.add(rbox(0.85, 0.92, 4.2, 0.06, counterMat, -10.3, 0.46, -0.4))
    g.add(rbox(0.98, 0.06, 4.35, 0.025, topMat, -10.28, 0.95, -0.4))
    // 意式咖啡机
    const steel = srgbMat('#cfd6e0', { metalness: 0.6, roughness: 0.3 })
    g.add(rbox(0.46, 0.46, 0.62, 0.04, srgbMat('#3b4558', { metalness: 0.35, roughness: 0.4 }), -10.22, 1.21, -1.4))
    g.add(rbox(0.04, 0.22, 0.5, 0.01, steel, -9.98, 1.12, -1.4))
    g.add(cyl(0.06, 0.05, 0.09, srgbMat('#ffffff'), -9.92, 1.03, -1.4))
    // 一排咖啡杯
    for (let i = 0; i < 5; i++) {
      const cols = ['#e06d53', '#4f86c6', '#4db6a3', '#ffd166', '#9b72cf']
      g.add(cyl(0.05, 0.045, 0.1, srgbMat(cols[i]!), -10.2, 1.03, -0.4 + i * 0.32))
    }
    // 墙上菜单板
    g.add(rbox(0.06, 1.0, 1.7, 0.03, srgbMat('#36415a'), -11.1, 2.3, -0.4))
    root.add(g)
  }

  private buildBookshelf(root: THREE.Group, x: number, z: number) {
    const wood = srgbMat('#c49363', { roughness: 0.65 })
    const g = new THREE.Group()
    g.add(rbox(0.42, 2.4, 2.3, 0.03, wood, x, 1.2, z))
    const cols = ['#e06d53', '#4f86c6', '#4db6a3', '#f4d35e', '#9b72cf', '#e05d8f', '#6bcb77']
    for (let s = 0; s < 4; s++) {
      const sy = 0.32 + s * 0.55
      for (let b = 0; b < 11; b++) {
        const bh = 0.28 + ((b * 7 + s * 3) % 12) * 0.012
        const book = rbox(0.26, bh, 0.12, 0.01, srgbMat(cols[(b + s) % cols.length]!), x + 0.08, sy + bh / 2, z - 0.95 + b * 0.185)
        g.add(book)
      }
    }
    root.add(g)
  }

  private buildLoungeCorner(root: THREE.Group) {
    // 西南角休闲区：地毯 + L 沙发 + 圆茶几
    const rug = rbox(4.4, 0.03, 3.6, 0.14, srgbMat('#e8d8c8', { roughness: 0.95 }), -7.6, 0.02, 5.8)
    root.add(rug)
    const sofaMat = srgbMat('#5da8a0', { roughness: 0.85 })
    const pillowA = srgbMat('#f4b95e', { roughness: 0.8 })
    const pillowB = srgbMat('#ef7d68', { roughness: 0.8 })
    root.add(rbox(3.4, 0.38, 1.05, 0.14, sofaMat, -7.6, 0.22, 7.05))
    root.add(rbox(3.4, 0.62, 0.26, 0.12, sofaMat, -7.6, 0.62, 7.5))
    for (const ax of [-9.15, -6.05]) root.add(rbox(0.26, 0.56, 1.05, 0.1, sofaMat, ax, 0.48, 7.05))
    root.add(rbox(0.5, 0.45, 0.16, 0.08, pillowA, -8.7, 0.62, 7.28))
    root.add(rbox(0.5, 0.45, 0.16, 0.08, pillowB, -6.6, 0.62, 7.28))
    root.children.slice(-2).forEach((m) => { m.rotation.x = -0.25 })

    // 边几移到沙发西侧，留出沙发正前方的走动通道
    const tableMat = srgbMat('#f5efe6', { roughness: 0.5 })
    root.add(cyl(0.42, 0.42, 0.05, tableMat, -9.95, 0.42, 6.2))
    root.add(cyl(0.05, 0.07, 0.4, srgbMat('#b8884e'), -9.95, 0.2, 6.2))
    root.add(rbox(0.28, 0.05, 0.22, 0.01, srgbMat('#4f86c6'), -9.95, 0.47, 6.2))
    root.add(cyl(0.05, 0.045, 0.1, srgbMat('#e06d53'), -9.82, 0.5, 6.35))

    // 落地灯
    root.add(cyl(0.2, 0.22, 0.03, srgbMat('#4b5568'), -5.4, 0.015, 7.3))
    root.add(cyl(0.018, 0.018, 1.65, srgbMat('#4b5568'), -5.4, 0.85, 7.3))
    root.add(cyl(0.18, 0.28, 0.32, srgbMat('#ffe3a3', { emissive: '#ffd166', emissiveIntensity: 0.4 }), -5.4, 1.7, 7.3))
  }

  private buildMeetingCorner(root: THREE.Group) {
    // 东南角圆桌会议区 + 立式会议大屏（放在桌子北侧 x=9.0 避开 7 号工位）
    const g = new THREE.Group()
    const MX = 8.6, MZ = 6.2
    const tableMat = srgbMat('#e0b882', { roughness: 0.58 })
    g.add(cyl(1.25, 1.25, 0.07, tableMat, MX, 0.74, MZ, 40))
    g.add(cyl(0.22, 0.42, 0.7, srgbMat('#d8dde6'), MX, 0.35, MZ))
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + 0.6
      const cx = MX + Math.cos(a) * 1.68, cz = MZ + Math.sin(a) * 1.68
      const ch = this.buildChair('#6f948f')
      ch.position.set(cx, 0, cz)
      ch.rotation.y = Math.atan2(MX - cx, MZ - cz) // 面向圆心
      g.add(ch)
    }
    // 立式移动会议屏放在圆桌东侧朝西（远离所有走道）
    const standMat = srgbMat('#39445a', { metalness: 0.4, roughness: 0.4 })
    g.add(rbox(0.6, 0.06, 1.5, 0.03, standMat, 10.85, 0.03, MZ))
    g.add(rbox(0.08, 1.1, 0.08, 0.02, standMat, 10.85, 0.55, MZ))
    g.add(rbox(0.07, 1.06, 1.8, 0.04, standMat, 10.85, 1.4, MZ))

    const mc = document.createElement('canvas'); mc.width = 512; mc.height = 300
    const mctx = mc.getContext('2d')!
    mctx.fillStyle = '#1e2b44'; mctx.fillRect(0, 0, 512, 300)
    mctx.fillStyle = '#8fb8ff'; mctx.font = '700 24px sans-serif'; mctx.fillText('团队数据驾驶舱', 26, 44)
    for (let i = 0; i < 7; i++) {
      const bh = 40 + ((i * 31) % 120)
      mctx.fillStyle = i % 2 ? '#4db6a3' : '#5b8def'
      mctx.fillRect(34 + i * 66, 265 - bh, 38, bh)
    }
    const mtex = new THREE.CanvasTexture(mc); mtex.colorSpace = THREE.SRGBColorSpace
    const ms = new THREE.Mesh(new THREE.PlaneGeometry(1.68, 0.96), new THREE.MeshBasicMaterial({ map: mtex, toneMapped: false }))
    ms.rotation.y = -Math.PI / 2
    ms.position.set(10.81, 1.4, MZ)
    g.add(ms)
    this.specialPickMeshes.push({ mesh: ms, kind: 'meeting' })
    root.add(g)
  }

  private buildRichDecor(root: THREE.Group, _kbTex: THREE.CanvasTexture) {
    // 1) 工位副屏（每工位独立画布与纹理，按入住同事岗位/聊天/看板显示）+ 显示器便利贴 + 笔筒
    const monMat = srgbMat('#252e3e', { roughness: 0.42 })
    const metalMat = srgbMat('#4e586b', { metalness: 0.45, roughness: 0.4 })
    const stickyCols = ['#ffe07d', '#ffb3c7', '#a8e6cf']
    const penCols = ['#e06d53', '#4f86c6', '#f4d35e', '#3b4458']
    this.deskByLoop(root, (g, i, slot) => {
      const leftSide = i % 2 === 0
      const sx = leftSide ? -0.82 : 0.82
      const side = new THREE.Group()
      side.position.set(sx, 0, -0.2)
      side.rotation.y = leftSide ? 0.42 : -0.42
      g.add(side)
      side.add(rbox(0.56, 0.38, 0.04, 0.014, monMat, 0, 1.24, 0))
      const sideScr = new DeskScreen(i, 'side')
      sideScr.update(undefined, performance.now(), true)
      this.sideScreens.set(i, sideScr)
      const sp = new THREE.Mesh(new THREE.PlaneGeometry(0.51, 0.33), new THREE.MeshBasicMaterial({ map: sideScr.texture, toneMapped: false }))
      sp.position.set(0, 1.24, 0.022)
      side.add(sp)
      side.add(rbox(0.035, 0.28, 0.03, 0.008, metalMat, 0, 0.98, -0.02))
      side.add(cyl(0.09, 0.11, 0.02, metalMat, 0, DESKTOP_Y + 0.01, -0.02))

      // 笔筒与笔
      const cupX = leftSide ? 0.62 : -0.62
      g.add(cyl(0.045, 0.04, 0.1, srgbMat('#e8eef7'), cupX, DESKTOP_Y + 0.05, -0.14))
      for (let k = 0; k < 4; k++) {
        const pen = cyl(0.007, 0.007, 0.14, srgbMat(penCols[k]!), cupX - 0.02 + k * 0.013, DESKTOP_Y + 0.1, -0.14 + (k % 2) * 0.015, 8)
        pen.rotation.z = (k - 1.5) * 0.12
        g.add(pen)
      }
      // 显示器边框下沿的便利贴
      const mg = this.mainMonitorGroups[i]
      if (mg) {
        for (let k = 0; k < 2; k++) {
          const st = new THREE.Mesh(new THREE.PlaneGeometry(0.085, 0.085), srgbMat(stickyCols[(i + k) % stickyCols.length]!))
          st.position.set(0.42 - k * 0.1, -0.32, 0.004)
          mg.add(st)
        }
      }
      void slot
    })

    // 2) 咖啡吧丰富细节：上柜、三盏暖光吊灯、玻璃点心柜、吧台凳、菜单文字
    const cabMat = srgbMat('#efe6d8', { roughness: 0.65 })
    for (const cz of [-1.7, -0.4, 0.9]) {
      root.add(rbox(0.42, 0.62, 1.15, 0.03, cabMat, -11.0, 2.55, cz))
      root.add(rbox(0.03, 0.12, 0.025, 0.008, metalMat, -10.78, 2.42, cz - 0.42))
    }
    const shadeMat = srgbMat('#d97b57', { roughness: 0.45 })
    const bulbMat = new THREE.MeshBasicMaterial({ color: '#ffe6ad' })
    for (const pz of [-1.6, -0.4, 0.8]) {
      root.add(cyl(0.008, 0.008, 1.6, srgbMat('#3b3f4a'), -10.15, 3.35, pz))
      root.add(cyl(0.065, 0.2, 0.22, shadeMat, -10.15, 2.45, pz))
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.06, 12, 10), bulbMat)
      bulb.position.set(-10.15, 2.34, pz)
      root.add(bulb)
    }
    const warmBar = new THREE.PointLight('#ffcf87', 3.2, 6.5, 2)
    warmBar.position.set(-9.7, 2.15, -0.4)
    root.add(warmBar)
    // 点心展示柜
    const glass = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.32, 0.75), new THREE.MeshStandardMaterial({ color: '#ffffff', transparent: true, opacity: 0.24, roughness: 0.08 }))
    glass.position.set(-10.18, 1.15, 0.75)
    root.add(glass)
    const breadMat = srgbMat('#d99b3d', { roughness: 0.6 })
    for (let b = 0; b < 3; b++) {
      const cro = new THREE.Mesh(new THREE.TorusGeometry(0.055, 0.024, 8, 14, Math.PI), breadMat)
      cro.position.set(-10.18, 1.03, 0.52 + b * 0.22)
      cro.rotation.x = Math.PI / 2
      root.add(cro)
    }
    // 吧台凳（放在柜台南端，避开喝咖啡站立位）
    for (const sz of [1.32, 1.78]) {
      const stoolCol = sz < 1.5 ? '#e06d53' : '#4db6a3'
      root.add(cyl(0.19, 0.19, 0.06, srgbMat(stoolCol), -9.42, 0.62, sz))
      root.add(cyl(0.025, 0.025, 0.58, metalMat, -9.42, 0.31, sz))
      root.add(cyl(0.15, 0.17, 0.025, metalMat, -9.42, 0.02, sz))
    }

    // 3) 阅读角：圆地毯 + 扶手沙发椅 + 阅读灯 + 书堆
    root.add(cyl(1.05, 1.05, 0.018, srgbMat('#d6cce8', { roughness: 0.95 }), -9.85, 0.01, 2.2, 36))
    const armchairMat = srgbMat('#e59a62', { roughness: 0.82 })
    const armG = new THREE.Group()
    armG.position.set(-10.2, 0, 2.2)
    armG.rotation.y = Math.PI / 2
    armG.add(rbox(0.85, 0.34, 0.8, 0.1, armchairMat, 0, 0.24, 0))
    armG.add(rbox(0.85, 0.56, 0.2, 0.08, armchairMat, 0, 0.58, -0.34))
    for (const ax of [-0.38, 0.38]) armG.add(rbox(0.16, 0.32, 0.78, 0.06, armchairMat, ax, 0.44, 0))
    root.add(armG)
    root.add(cyl(0.12, 0.14, 0.025, metalMat, -10.45, 0.012, 1.3))
    root.add(cyl(0.016, 0.016, 1.4, metalMat, -10.45, 0.72, 1.3))
    root.add(cyl(0.12, 0.19, 0.22, srgbMat('#ffe3a3', { emissive: '#ffd166', emissiveIntensity: 0.35 }), -10.45, 1.45, 1.3))
    for (let b = 0; b < 3; b++) root.add(rbox(0.26, 0.045, 0.2, 0.01, srgbMat(penCols[b]!), -10.5, 0.03 + b * 0.048, 3.05))

    // 4) 复古街机（面朝 +X 东侧走道，屏幕实时像素动画）
    const arcG = new THREE.Group()
    arcG.position.set(-10.25, 0, 3.9)
    arcG.rotation.y = Math.PI / 2
    const arcBody = srgbMat('#354078', { roughness: 0.5 })
    arcG.add(rbox(0.8, 1.02, 0.72, 0.04, arcBody, 0, 0.51, 0))
    arcG.add(rbox(0.8, 0.72, 0.6, 0.04, arcBody, 0, 1.36, -0.06))
    arcG.add(rbox(0.86, 0.22, 0.72, 0.04, srgbMat('#e05d8f', { emissive: '#e05d8f', emissiveIntensity: 0.25 }), 0, 1.83, -0.02))
    arcG.add(rbox(0.84, 0.1, 0.82, 0.03, srgbMat('#252c48'), 0, 1.03, 0.08))
    const joy = cyl(0.01, 0.01, 0.09, metalMat, -0.2, 1.12, 0.36, 10)
    arcG.add(joy)
    const jball = new THREE.Mesh(new THREE.SphereGeometry(0.03, 12, 10), srgbMat('#e63946'))
    jball.position.set(-0.2, 1.17, 0.36); arcG.add(jball)
    for (let b = 0; b < 3; b++) arcG.add(cyl(0.022, 0.022, 0.02, srgbMat(['#ffd166', '#4db6a3', '#ff6b6b'][b]!), 0.06 + b * 0.08, 1.09, 0.36))
    this.arcadeCanvas = document.createElement('canvas')
    this.arcadeCanvas.width = 256; this.arcadeCanvas.height = 200
    this.arcadeTex = new THREE.CanvasTexture(this.arcadeCanvas)
    this.arcadeTex.colorSpace = THREE.SRGBColorSpace
    const arcScr = new THREE.Mesh(new THREE.PlaneGeometry(0.6, 0.48), new THREE.MeshBasicMaterial({ map: this.arcadeTex, toneMapped: false }))
    arcScr.position.set(0, 1.42, 0.252)
    arcScr.rotation.x = -0.14
    arcG.add(arcScr)
    root.add(arcG)

    // 5) 阳光花圃：东侧一排木质花箱 + 缤纷花朵 + 小木长椅
    const planterWood = srgbMat('#b9844e', { roughness: 0.68 })
    const soilMat = srgbMat('#5b4332', { roughness: 0.95 })
    const flowerCols = ['#fa7597', '#ffd820', '#c5ace6', '#ff6e19', '#fff3d6', '#f54868']
    const stemMat = srgbMat('#3f8c53', { roughness: 0.7 })
    for (const pz of [-2.2, -1.2, -0.2, 0.8]) {
      root.add(rbox(0.58, 0.38, 0.95, 0.04, planterWood, 10.4, 0.19, pz))
      root.add(rbox(0.5, 0.03, 0.88, 0.02, soilMat, 10.4, 0.38, pz))
      for (let f = 0; f < 5; f++) {
        const fx = 10.4 + ((f % 2) ? 0.1 : -0.1)
        const fz = pz - 0.32 + f * 0.16
        const fh = 0.14 + (f % 3) * 0.05
        root.add(cyl(0.01, 0.012, fh, stemMat, fx, 0.4 + fh / 2, fz, 8))
        const blossom = new THREE.Mesh(new THREE.SphereGeometry(0.062, 12, 10), srgbMat(flowerCols[(f + Math.round(pz * 3) + 12) % flowerCols.length]!))
        blossom.scale.set(1, 0.72, 1)
        blossom.position.set(fx, 0.42 + fh, fz)
        blossom.castShadow = true
        root.add(blossom)
      }
    }
    // 木质小长椅
    const benchMat = srgbMat('#c89b68', { roughness: 0.65 })
    root.add(rbox(0.42, 0.05, 1.5, 0.02, benchMat, 10.45, 0.42, 2.5))
    root.add(rbox(0.05, 0.4, 1.5, 0.02, benchMat, 10.66, 0.62, 2.5))
    for (const lz of [1.85, 3.15]) root.add(rbox(0.36, 0.4, 0.06, 0.015, metalMat, 10.45, 0.2, lz))

    // 6) 健身瑜伽垫与哑铃架
    const matCols = ['#6cd4c2', '#f27d98', '#b79ced']
    for (let m = 0; m < 3; m++) {
      const mx = [-4.2, 0, 4.2][m]!
      root.add(rbox(0.68, 0.016, 1.38, 0.008, srgbMat(matCols[m]!, { roughness: 0.9 }), mx, 0.028, 4.7))
    }
    // 哑铃架放南侧远处不挡道
    root.add(rbox(1.3, 0.55, 0.35, 0.03, metalMat, 2.9, 0.28, 8.2))
    for (let d = 0; d < 4; d++) {
      const dx = 2.45 + d * 0.3
      const bar = cyl(0.018, 0.018, 0.22, metalMat, dx, 0.6, 8.2, 10)
      bar.rotation.z = Math.PI / 2
      root.add(bar)
      for (const sx of [-0.1, 0.1]) root.add(rbox(0.06, 0.12, 0.12, 0.015, srgbMat('#2e3648'), dx + sx, 0.6, 8.2))
    }

    // 7) 墙面挂画（原创小插画）+ 走时挂钟 + 暖色串灯
    const posterArts = [
      (c: CanvasRenderingContext2D) => {
        const g = c.createLinearGradient(0, 0, 0, 360); g.addColorStop(0, '#ffb37b'); g.addColorStop(1, '#ffe3b8')
        c.fillStyle = g; c.fillRect(0, 0, 256, 360)
        c.fillStyle = '#ff784f'; c.beginPath(); c.arc(128, 165, 52, 0, Math.PI * 2); c.fill()
        c.fillStyle = '#6c4d79'; c.beginPath(); c.moveTo(0, 290); c.lineTo(95, 190); c.lineTo(180, 275); c.lineTo(256, 210); c.lineTo(256, 360); c.lineTo(0, 360); c.fill()
      },
      (c: CanvasRenderingContext2D) => {
        c.fillStyle = '#d8f3dc'; c.fillRect(0, 0, 256, 360)
        c.fillStyle = '#f4a261'; c.beginPath(); c.arc(128, 195, 66, 0, Math.PI * 2); c.fill()
        c.beginPath(); c.moveTo(72, 160); c.lineTo(80, 98); c.lineTo(112, 138); c.fill()
        c.beginPath(); c.moveTo(184, 160); c.lineTo(176, 98); c.lineTo(144, 138); c.fill()
        c.fillStyle = '#2b2d42'; c.beginPath(); c.arc(104, 192, 8, 0, Math.PI * 2); c.arc(152, 192, 8, 0, Math.PI * 2); c.fill()
        c.fillStyle = '#e76f51'; c.beginPath(); c.arc(128, 212, 6, 0, Math.PI * 2); c.fill()
      },
      (c: CanvasRenderingContext2D) => {
        c.fillStyle = '#2b3a67'; c.fillRect(0, 0, 256, 360)
        c.fillStyle = '#ffd166'; c.fillRect(30, 40, 90, 90)
        c.fillStyle = '#ef476f'; c.beginPath(); c.arc(175, 170, 55, 0, Math.PI * 2); c.fill()
        c.fillStyle = '#06d6a0'; c.fillRect(50, 230, 150, 45)
      },
    ]
    const frameMat = srgbMat('#f7f3eb', { roughness: 0.5 })
    const addPoster = (art: (c: CanvasRenderingContext2D) => void, x: number, y: number, z: number, ry: number) => {
      const cv = document.createElement('canvas'); cv.width = 256; cv.height = 360
      art(cv.getContext('2d')!)
      const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace
      const pg = new THREE.Group()
      pg.position.set(x, y, z); pg.rotation.y = ry
      pg.add(rbox(1.02, 1.42, 0.05, 0.02, frameMat, 0, 0, 0))
      const pm = new THREE.Mesh(new THREE.PlaneGeometry(0.88, 1.24), new THREE.MeshBasicMaterial({ map: t }))
      pm.position.z = 0.028; pg.add(pm)
      root.add(pg)
    }
    addPoster(posterArts[0]!, -3.3, 2.1, -8.34, 0)
    addPoster(posterArts[1]!, -11.15, 2.05, 5.9, Math.PI / 2)
    addPoster(posterArts[2]!, -11.15, 2.05, -6.8, Math.PI / 2)

    // 挂钟（西墙菜单板上方）
    const clockG = new THREE.Group()
    clockG.position.set(-11.14, 3.25, -0.4)
    clockG.rotation.y = Math.PI / 2
    const face = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.05, 32), srgbMat('#ffffff'))
    face.rotation.x = Math.PI / 2; clockG.add(face)
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.025, 10, 32), srgbMat('#3b4458'))
    clockG.add(rim)
    const hour = new THREE.Group(), minute = new THREE.Group()
    hour.add(rbox(0.028, 0.16, 0.015, 0.006, srgbMat('#2b3445'), 0, 0.06, 0.035))
    minute.add(rbox(0.018, 0.24, 0.015, 0.006, srgbMat('#d21e14'), 0, 0.1, 0.045))
    clockG.add(hour, minute)
    root.add(clockG)
    this.clockHands = { hour, minute }

    // 北墙暖色串灯
    const pts: THREE.Vector3[] = []
    for (let k = 0; k <= 40; k++) {
      const x = -10.5 + (k / 40) * 21
      const sag = Math.abs(Math.sin((x + 10.5) / 2.8 * Math.PI)) * 0.22
      pts.push(new THREE.Vector3(x, 3.65 - sag, -8.22))
    }
    const wireCurve = new THREE.CatmullRomCurve3(pts)
    const wire = new THREE.Mesh(new THREE.TubeGeometry(wireCurve, 120, 0.006, 6, false), srgbMat('#3b3f4a'))
    root.add(wire)
    const fairyBulbMat = new THREE.MeshBasicMaterial({ color: '#ffe09a' })
    for (let i = 0; i < 34; i++) {
      const b = new THREE.Mesh(new THREE.SphereGeometry(0.034, 8, 8), fairyBulbMat)
      b.position.copy(wireCurve.getPointAt(i / 33))
      b.position.y -= 0.04
      root.add(b)
    }

    // 8) 小橘猫（沿着办公室中轴过道慢慢溜达）
    this.cat = this.buildOfficeCat()
    root.add(this.cat.group)
  }

  private deskByLoop(root: THREE.Group, fn: (g: THREE.Group, i: number, slot: { x: number; z: number }) => void) {
    // 8 个工位组是 root 的直接子 Group 中带 userData.deskGroup 标记的；按位置精确匹配
    let idx = 0
    for (const slot of DESK_3D_SLOTS) {
      const g = root.children.find((c) => c instanceof THREE.Group && Math.abs(c.position.x - slot.x) < 0.01 && Math.abs(c.position.z - slot.z) < 0.01 && c.children.length > 10) as THREE.Group | undefined
      if (g) fn(g, idx, slot)
      idx++
    }
  }

  private buildOfficeCat(): NonNullable<OfficeStage3D['cat']> {
    const g = new THREE.Group()
    const fur = srgbMat('#f4a259', { roughness: 0.7 })
    const cream = srgbMat('#fff3e0', { roughness: 0.75 })
    const dark = srgbMat('#2d2636')
    const body = new THREE.Mesh(new THREE.SphereGeometry(0.14, 18, 14), fur)
    body.scale.set(1, 0.92, 1.65); body.position.set(0, 0.21, 0); body.castShadow = true
    g.add(body)
    const belly = new THREE.Mesh(new THREE.SphereGeometry(0.11, 14, 10), cream)
    belly.scale.set(0.9, 0.7, 1.3); belly.position.set(0, 0.17, 0.05)
    g.add(belly)
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.115, 20, 16), fur)
    head.position.set(0, 0.33, 0.2); head.castShadow = true
    g.add(head)
    for (const sx of [-1, 1]) {
      const ear = new THREE.Mesh(new THREE.ConeGeometry(0.045, 0.09, 4), fur)
      ear.position.set(sx * 0.065, 0.43, 0.2); ear.rotation.z = -sx * 0.2
      g.add(ear)
      const eye = new THREE.Mesh(new THREE.SphereGeometry(0.016, 10, 8), dark)
      eye.position.set(sx * 0.045, 0.34, 0.305)
      g.add(eye)
    }
    const nose = new THREE.Mesh(new THREE.SphereGeometry(0.013, 8, 8), srgbMat('#f48498'))
    nose.position.set(0, 0.315, 0.312); g.add(nose)
    const tailCurve = new THREE.CatmullRomCurve3([new THREE.Vector3(0, 0.22, -0.2), new THREE.Vector3(0, 0.34, -0.34), new THREE.Vector3(0.04, 0.46, -0.3)])
    const tail = new THREE.Mesh(new THREE.TubeGeometry(tailCurve, 12, 0.024, 8, false), fur)
    g.add(tail)
    const legs: THREE.Object3D[] = []
    for (const [lx, lz] of [[-0.075, 0.13], [0.075, 0.13], [-0.075, -0.13], [0.075, -0.13]]) {
      const leg = cyl(0.028, 0.03, 0.17, fur, lx!, 0.085, lz!, 10)
      g.add(leg)
      legs.push(leg)
    }
    const p0 = this.catLoop[0]!
    g.position.copy(p0)
    return { group: g, legs, tail, route: [this.catLoop[1]!.clone()], pauseUntil: 0, pos: p0.clone(), yaw: 0 }
  }

  private makePlant(x: number, z: number, scale = 1): THREE.Group {
    const g = new THREE.Group()
    g.position.set(x, 0, z)
    g.scale.setScalar(scale)
    g.add(cyl(0.28, 0.2, 0.48, srgbMat('#d97b57', { roughness: 0.75 }), 0, 0.24, 0))
    g.add(cyl(0.25, 0.25, 0.03, srgbMat('#5b4636'), 0, 0.47, 0))
    const leafMat = srgbMat('#4e9b62', { roughness: 0.6 })
    const leafDark = srgbMat('#3b8050', { roughness: 0.6 })
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * Math.PI * 2
      const leaf = new THREE.Mesh(new THREE.SphereGeometry(0.26, 16, 12), i % 2 ? leafMat : leafDark)
      leaf.scale.set(0.42, 1.1, 0.24)
      leaf.position.set(Math.cos(a) * 0.18, 0.82 + (i % 3) * 0.12, Math.sin(a) * 0.18)
      leaf.rotation.z = -Math.cos(a) * 0.45
      leaf.rotation.x = Math.sin(a) * 0.45
      leaf.castShadow = true
      g.add(leaf)
    }
    return g
  }

  private buildChair(col = '#5b7c99'): THREE.Group {
    const outer = new THREE.Group()
    // 五星脚爪（不随椅面转动）
    const baseMat = srgbMat('#4e586b', { metalness: 0.5, roughness: 0.4 })
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2
      const spoke = rbox(0.05, 0.035, 0.32, 0.015, baseMat, Math.sin(a) * 0.14, 0.05, Math.cos(a) * 0.14)
      spoke.rotation.y = a
      outer.add(spoke)
      outer.add(cyl(0.03, 0.03, 0.05, srgbMat('#2b303c'), Math.sin(a) * 0.29, 0.028, Math.cos(a) * 0.29, 12))
    }
    outer.add(cyl(0.032, 0.032, 0.34, baseMat, 0, 0.22, 0))

    // 可旋转椅身上半部分：局部 +Z 为坐者面朝方向，靠背在 -z 侧
    const swivel = new THREE.Group()
    outer.add(swivel)
    outer.userData.swivel = swivel
    const seatMat = srgbMat(col, { roughness: 0.72 })
    const seatDark = srgbMat(shadeColor(col, -22), { roughness: 0.75 })
    swivel.add(rbox(0.58, 0.085, 0.54, 0.04, seatMat, 0, SEAT_HEIGHT - 0.03, 0))
    // 中腰人体工学靠背：上沿低于角色肩膀，让背部与双肩完整露在椅背之上
    const back = rbox(0.54, 0.34, 0.075, 0.04, seatMat, 0, SEAT_HEIGHT + 0.15, -0.27)
    back.rotation.x = -0.12
    swivel.add(back)
    swivel.add(rbox(0.48, 0.27, 0.03, 0.02, seatDark, 0, SEAT_HEIGHT + 0.15, -0.232))
    // 扶手
    for (const sx of [-1, 1]) {
      swivel.add(rbox(0.045, 0.04, 0.36, 0.018, seatDark, sx * 0.31, SEAT_HEIGHT + 0.18, -0.02))
      swivel.add(rbox(0.03, 0.18, 0.03, 0.01, baseMat, sx * 0.31, SEAT_HEIGHT + 0.08, -0.08))
    }
    swivel.rotation.y = 0
    outer.rotation.y = Math.PI // 默认面朝 -Z 电脑屏幕
    return outer
  }

  // —— 名牌 Sprite ——
  private makeLabelSprite(c: OfficeCharacter): { sprite: THREE.Sprite; key: string } {
    const phase = c.runtime?.phase || 'idle'
    const dot = c.runtime?.pendingCard ? '#f59e0b' : phase === 'error' ? '#ef4444' : phase === 'idle' ? '#94a3b8' : '#22c55e'
    const key = `${c.name}|${c.isManager}|${dot}|${c.role.slice(0, 6)}`
    const cv = document.createElement('canvas')
    cv.width = 512; cv.height = 128
    const ctx = cv.getContext('2d')!
    ctx.fillStyle = 'rgba(255,253,249,0.95)'
    ctx.strokeStyle = c.isManager ? '#f0b94d' : 'rgba(80,95,120,0.25)'
    ctx.lineWidth = 4
    ctx.beginPath(); ctx.roundRect(8, 14, 496, 96, 48); ctx.fill(); ctx.stroke()
    ctx.fillStyle = dot
    ctx.beginPath(); ctx.arc(48, 62, 14, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#2b3445'
    ctx.font = '700 42px "PingFang SC", "Microsoft YaHei", sans-serif'
    ctx.fillText(c.name.slice(0, 6), 76, 78)
    ctx.fillStyle = '#6b778c'
    ctx.font = '500 26px "PingFang SC", sans-serif'
    const nw = ctx.measureText(c.name.slice(0, 6)).width
    ctx.fillText(c.role.replace(/\s+/g, '').slice(0, 5), 92 + nw + 14, 76)
    const tex = new THREE.CanvasTexture(cv)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.anisotropy = 4
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false })
    const sp = new THREE.Sprite(mat)
    sp.scale.set(1.38, 0.345, 1)
    sp.renderOrder = 20
    return { sprite: sp, key }
  }

  private disposeLabel(sp: THREE.Sprite) {
    sp.material.map?.dispose()
    sp.material.dispose()
  }

  setData(opts: { characters: OfficeCharacter[]; tasks: unknown[]; groups: unknown[]; settings: OfficeSettings; selectedIds: string[]; showLinks?: boolean; meetings?: unknown[] }): void {
    this.chars = opts.characters
    this.settings = opts.settings
    this.selected = new Set(opts.selectedIds)

    // 地板主题切换
    const theme = opts.settings.floorTheme || 'cream'
    if (theme !== this.floorTheme) {
      this.floorTheme = theme
      const old = (this.floorMesh.material as THREE.MeshStandardMaterial).map
      ;(this.floorMesh.material as THREE.MeshStandardMaterial).map = makeWoodTexture(theme)
      ;(this.floorMesh.material as THREE.MeshStandardMaterial).needsUpdate = true
      old?.dispose()
    }
    // 昼夜光照切换
    this.applyLighting(this.settings.lighting || 'day')

    const seen = new Set<string>()
    for (const c of opts.characters) {
      seen.add(c.id)
      let a = this.actors.get(c.id)
      const avKey = JSON.stringify(normalizeOfficeAvatar(c.avatar))
      if (!a) {
        const rig = createMiiRig(c.avatar)
        rig.root.traverse((o) => { o.userData.charId = c.id })
        const slotIdx = c.deskIndex ?? 0
        const slot = DESK_3D_SLOTS[slotIdx] || DESK_3D_SLOTS[0]!
        const startPos = new THREE.Vector3(slot.x, 0, slot.z + CHAIR_OFFSET_Z)
        rig.root.position.copy(startPos)
        rig.root.rotation.y = Math.PI
        this.scene.add(rig.root)

        const label = this.makeLabelSprite(c)
        this.scene.add(label.sprite)
        const bub = this.makeBubbleSprite()
        this.scene.add(bub.sprite)

        // 脚下选中光环
        const ring = new THREE.Mesh(new THREE.RingGeometry(0.44, 0.53, 40), new THREE.MeshBasicMaterial({ color: '#4f8df7', transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }))
        ring.rotation.x = -Math.PI / 2
        ring.position.set(startPos.x, 0.045, startPos.z)
        this.scene.add(ring)

        const now0 = performance.now()
        a = {
          id: c.id, rig, avatarKey: avKey, mood: 'idle',
          labelSprite: label.sprite, labelKey: label.key,
          bubbleSprite: bub.sprite, bubbleKey: '', bubbleText: '', bubbleUntil: 0,
          ring,
          rootPos: startPos.clone(), curYaw: Math.PI, lookAtUntil: 0, waveUntil: 0, confettiCooldown: 0,
          state: 'idleDesk', afterWalk: 'idle', activity: 'workDesk',
          activityTarget: startPos.clone(), activityYaw: Math.PI, activityUntil: 0,
          nextDecisionAt: now0 + 2200 + (c.deskIndex !== null && c.deskIndex !== undefined ? c.deskIndex : 0) * 1450,
          route: [], walkSpeed: 2.3, animTime: Math.random() * 10, chatId: '', waterAt: 0,
          durSec: 10, arriveBubble: '', poseKind: 'sitIdle', poseSeatY: SEAT_HEIGHT,
        }
        this.actors.set(c.id, a)
      } else {
        if (a.avatarKey !== avKey) {
          a.rig.setAvatar(c.avatar)
          a.rig.root.traverse((o) => { o.userData.charId = c.id })
          a.avatarKey = avKey
          a.rigLastMood = 'idle'
        }
        // 工位变了换椅子（清理旧非公共椅避免重复）
        a.labelKey = '' // 强制刷新名牌状态点
      }

      const labelPhase = c.runtime?.phase || 'idle'
      const dot = c.runtime?.pendingCard ? '#f59e0b' : labelPhase === 'error' ? '#ef4444' : labelPhase === 'idle' ? '#94a3b8' : '#22c55e'
      const labelKey = `${c.name}|${c.isManager}|${dot}|${c.role.slice(0, 6)}`
      if (a.labelKey !== labelKey) {
        this.scene.remove(a.labelSprite)
        this.disposeLabel(a.labelSprite)
        const nl = this.makeLabelSprite(c)
        a.labelSprite = nl.sprite
        a.labelKey = nl.key
        this.scene.add(a.labelSprite)
      }

      // 状态环与庆祝触发
      const phase = c.runtime?.phase || 'idle'
      if (phase === 'celebrate' && a.mood !== 'celebrate' && performance.now() - a.confettiCooldown > 6000) {
        this.triggerConfetti(c.id)
        a.confettiCooldown = performance.now()
      }
      a.mood = this.moodFor(c)
    }

    for (const [id, a] of [...this.actors.entries()]) {
      if (!seen.has(id)) {
        this.scene.remove(a.rig.root)
        a.rig.dispose()
        this.scene.remove(a.labelSprite)
        this.disposeLabel(a.labelSprite)
        this.scene.remove(a.bubbleSprite)
        this.disposeLabel(a.bubbleSprite)
        if (a.chatId) this.chatSessions.delete(a.chatId)
        this.scene.remove(a.ring)
        a.ring.geometry.dispose()
        ;(a.ring.material as THREE.Material).dispose()
        // 若椅子是专属的（不在 8 个工位位置），清理掉
        this.actors.delete(id)
      }
    }

    // 屏幕内容全部立即同步一次（避免切页签回来旧画面）
    for (let i = 0; i < 8; i++) {
      const occ = this.chars.find((c) => c.deskIndex === i)
      const nowMs = performance.now()
      this.screens.get(i)?.update(occ, nowMs, true)
      this.sideScreens.get(i)?.update(occ, nowMs, true)
    }
  }

  private moodFor(c: OfficeCharacter): SpriteMood {
    const p = c.runtime?.phase || 'idle'
    if (p === 'error') return 'error'
    if (p === 'celebrate') return 'love'
    if (p === 'waiting') return 'thinking'
    if (p === 'thinking' || p === 'research') return 'idle'
    return 'idle'
  }

  private applyLighting(lighting: string) {
    if (lighting === 'night') {
      this.scene.background = new THREE.Color('#1d2942')
      this.hemi.intensity = 0.55
      this.sun.intensity = 0.65
      this.sun.color.set('#9bb8ff')
      this.renderer.toneMappingExposure = 0.95
    } else if (lighting === 'sunset') {
      this.scene.background = new THREE.Color('#f3d6bc')
      this.hemi.intensity = 1.1
      this.sun.intensity = 2.4
      this.sun.color.set('#ffbe86')
      this.renderer.toneMappingExposure = 1.04
    } else {
      this.scene.background = new THREE.Color('#dce7f2')
      this.hemi.intensity = 0.85
      this.sun.intensity = 2.25
      this.sun.color.set('#fff1dc')
      this.renderer.toneMappingExposure = 0.98
    }
  }

  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.lastFrame = performance.now()
    const loop = (now: number) => {
      if (!this.started || this.disposed) return
      const dt = Math.min(0.06, Math.max(0.001, (now - this.lastFrame) / 1000))
      this.lastFrame = now
      this.update(dt, now)
      if (!document.hidden) this.renderer.render(this.scene, this.camera)
      this.raf = requestAnimationFrame(loop)
    }
    this.raf = requestAnimationFrame(loop)
  }

  private update(dt: number, now: number) {
    const t = now / 1000
    // 相机平滑补间：球面插值 + 补间期间关阻尼避免残余惯性拉扯，结束后恢复阻尼
    if (this.camTween) {
      const k = Math.min(1, (now - this.camTween.start) / this.camTween.dur)
      const ease = 1 - Math.pow(1 - k, 3)
      this.controls.target.lerpVectors(this.camTween.fromTarget, this.camTween.toTarget, ease)
      const off = interpolateOffsetOnSphere(this.camTween.fromOffset, this.camTween.toOffset, ease)
      this.camera.position.copy(this.controls.target).add(off)
      if (k >= 1) {
        this.camTween = null
        this.controls.enableDamping = true
      } else {
        this.controls.enableDamping = false
      }
    } else if (!this.controls.enableDamping) {
      this.controls.enableDamping = true
    }
    this.controls.update()
    clampPivotOnFloor(this.controls.target, this.camera.position, OFFICE_PIVOT_BOUNDS)

    const alpha = 1 - Math.pow(0.002, dt)
    const camPos = this.camera.position
    const chairYawTargets = this.deskChairs.map(() => Math.PI)

    // 先推进聊天会话剧本
    this.updateChats(now)

    for (const c of this.chars) {
      const a = this.actors.get(c.id)
      if (!a) continue
      const slotIdx = c.deskIndex !== null && c.deskIndex !== undefined && c.deskIndex >= 0 && c.deskIndex < 8 ? c.deskIndex : 0
      const slot = DESK_3D_SLOTS[slotIdx]!
      const seatX = slot.x, seatZ = slot.z + CHAIR_OFFSET_Z
      const phase = c.runtime?.phase || 'idle'
      const busy = this.isBusyChar(c)
      const standAlert = phase === 'waiting' || phase === 'error'
      const dxCam = camPos.x - a.rig.root.position.x, dzCam = camPos.z - a.rig.root.position.z
      const yawToCam = Math.atan2(dxCam, dzCam)
      a.animTime += dt

      let poseKind: PoseKind = 'sitIdle'
      let seatYForPose: number | undefined = SEAT_HEIGHT
      let headYaw = 0
      const pos = a.rig.root.position

      // 优先级 1：被你叫住 / 打招呼挥手（暂停当前活动时间，结束后接着干）
      if (now < a.waveUntil || phase === 'celebrate' || now < a.lookAtUntil) {
        a.activityUntil += dt * 1000
        const waving = now < a.waveUntil || phase === 'celebrate'
        if (a.state === 'work' || a.state === 'idleDesk') {
          // 坐在自己工位上时连人带椅转过来
          pos.lerp(new THREE.Vector3(seatX, 0, seatZ + 0.05), alpha)
          a.curYaw = lerpAngle(a.curYaw, Math.PI, alpha)
          chairYawTargets[slotIdx] = yawToCam
          poseKind = waving ? 'wave' : 'lookAt'
          seatYForPose = SEAT_HEIGHT
          a.rig.root.rotation.y = a.curYaw
        } else {
          // 在外面活动时原地转身看镜头挥手
          a.curYaw = lerpAngle(a.curYaw, yawToCam, alpha)
          a.rig.root.rotation.y = a.curYaw
          poseKind = waving ? 'wave' : 'lookAt'
          seatYForPose = undefined
        }
      } else if (standAlert) {
        // 优先级 2：等待确认或报错 → 放下手头活动起身到你面前
        if (a.chatId) this.dissolveChat(a.chatId)
        a.state = 'alert'
        a.route = []
        pos.lerp(new THREE.Vector3(seatX + 0.52, 0, seatZ + 0.5), alpha)
        a.curYaw = lerpAngle(a.curYaw, yawToCam, alpha)
        a.rig.root.rotation.y = a.curYaw
        poseKind = 'stand'
        seatYForPose = undefined
      } else if (busy || this.settings.ambient === false) {
        // 优先级 3：有真实任务 / 关闭生活态 → 走回工位坐下面对电脑工作
        if (a.state !== 'work') {
          a.bubbleText = ''; a.bubbleUntil = 0
          if (a.chatId) this.dissolveChat(a.chatId)
          if (a.state !== 'walk' || a.afterWalk !== 'work') {
            a.route = buildRoute(pos, { x: seatX, z: seatZ })
            a.state = 'walk'
            a.afterWalk = 'work'
            a.walkSpeed = 3.1
            if (!a.route.length) { a.state = 'work'; a.activity = 'workDesk' }
          }
        }
        if (a.state === 'walk') {
          this.advanceRoute(a, dt)
          poseKind = 'walk'
          seatYForPose = undefined
          if (!a.route.length) { a.state = 'work'; a.activity = 'workDesk' }
        }
        if (a.state === 'work') {
          pos.lerp(new THREE.Vector3(seatX, 0, seatZ), alpha)
          a.curYaw = lerpAngle(a.curYaw, Math.PI, alpha)
          a.rig.root.rotation.y = a.curYaw
          chairYawTargets[slotIdx] = Math.PI
          poseKind = phase === 'idle' ? 'sitIdle' : 'sitWork'
          seatYForPose = SEAT_HEIGHT
        }
      } else {
        // 优先级 4：自由生活时间（没任务且开启生活态）→ 自主去喝咖啡/看书/聊天/沙发/浇花/街机/健身/散步
        if (a.state === 'walk') {
          const arrived = this.advanceRoute(a, dt)
          poseKind = 'walk'
          seatYForPose = undefined
          if (arrived) {
            if (a.afterWalk === 'activity') {
              a.state = 'activity'
              a.activityUntil = now + a.durSec * 1000
              if (a.arriveBubble && !a.chatId) {
                a.bubbleText = a.arriveBubble
                a.bubbleUntil = now + 3600
              }
            } else if (a.afterWalk === 'work') {
              a.state = 'work'
              a.activity = 'workDesk'
            } else {
              a.state = 'idleDesk'
              a.nextDecisionAt = now + (6 + Math.random() * 7) * 1000
            }
          }
        } else if (a.state === 'activity') {
          pos.lerp(a.activityTarget, alpha * 0.6)
          a.curYaw = lerpAngle(a.curYaw, a.activityYaw, alpha)
          a.rig.root.rotation.y = a.curYaw
          poseKind = a.poseKind
          seatYForPose = a.poseSeatY
          // 浇水时撒出小水滴
          if (a.activity === 'garden' && now - a.waterAt > 135) {
            a.waterAt = now
            this.spawnWaterDrops(pos, a.curYaw)
          }
          if (now >= a.activityUntil && !a.chatId) this.pickIdleActivity(a, c, now)
        } else if (a.state === 'idleDesk') {
          // 在自己工位上坐着歇一会儿，过一会起来活动
          pos.lerp(new THREE.Vector3(seatX, 0, seatZ), alpha)
          a.curYaw = lerpAngle(a.curYaw, Math.PI, alpha)
          a.rig.root.rotation.y = a.curYaw
          chairYawTargets[slotIdx] = Math.PI
          poseKind = 'sitIdle'
          seatYForPose = SEAT_HEIGHT
          if (now >= a.nextDecisionAt) this.pickIdleActivity(a, c, now)
        } else {
          // alert 解除后回归工位或活动
          a.state = 'idleDesk'
          a.nextDecisionAt = now + 1500
        }
      }

      a.rig.root.position.y = 0
      a.rig.root.rotation.y = a.curYaw

      // 走路步速与步伐动画速度同步，避免滑步
      const animT = poseKind === 'walk' ? a.animTime * (a.walkSpeed / 2.3) : t + slotIdx * 0.73
      a.rig.pose({
        mode: poseKind,
        time: animT,
        seatHeight: seatYForPose,
        deskHeight: 0.855,
        reachZ: CHAIR_OFFSET_Z - 0.12,
        headYaw,
      })

      // 面部表情：工作中按 phase，聊天冒泡时开心
      let faceMood = this.moodFor(c)
      if (poseKind === 'chat' || poseKind === 'drink' || (a.bubbleUntil > now && a.bubbleText)) faceMood = 'happy'
      if (poseKind === 'walk') faceMood = 'idle'
      a.mood = faceMood
      if (a.mood !== a.rigLastMood) {
        a.rig.redrawFace(a.mood)
        a.rigLastMood = a.mood
      }

      // 名牌、气泡与选中环
      const isSittingPose = poseKind === 'sitWork' || poseKind === 'sitIdle' || poseKind === 'lookAt'
      const headWorldY = isSittingPose ? (seatYForPose ?? SEAT_HEIGHT) + 0.92 : 1.48
      a.labelSprite.position.set(pos.x, headWorldY + 0.36, pos.z)
      this.updateBubble(a, now, headWorldY, t)

      a.ring.position.set(pos.x, 0.05, pos.z)
      const sel = this.selected.has(c.id)
      a.ring.visible = sel || this.hoveredId === c.id
      ;(a.ring.material as THREE.MeshBasicMaterial).color.set(sel ? '#4f8df7' : '#7cc4ff')
      a.ring.scale.setScalar(sel ? 1 + Math.sin(t * 4) * 0.04 : 0.95)

      // 屏幕前冷光：坐在电脑前的人越多越亮
      const glow = this.screenGlowLights.get(slotIdx)
      if (glow) {
        const seatedHere = (a.state === 'work' || a.state === 'idleDesk') && Math.hypot(pos.x - seatX, pos.z - seatZ) < 0.3
        glow.intensity = seatedHere ? (phase !== 'idle' ? 1.5 : 0.7) : 0.25
      }
    }

    // 工位椅子平滑旋转
    this.deskChairs.forEach((ch, i) => {
      ch.rotation.y = lerpAngle(ch.rotation.y, chairYawTargets[i] ?? Math.PI, alpha)
    })

    // 屏幕内容节流更新
    for (let i = 0; i < 8; i++) {
      const occ = this.chars.find((c) => c.deskIndex === i)
      this.screens.get(i)?.update(occ, now)
      this.sideScreens.get(i)?.update(occ, now)
    }

    this.updateLifeProps(dt, now, t)

    // 粒子与飞行信封更新
    this.updateEffects(dt, now)
  }

  private isBusyChar(c: OfficeCharacter): boolean {
    const rt = c.runtime
    if (!rt) return false
    if (rt.taskId) return true
    return ['thinking', 'research', 'writing', 'command', 'executing', 'meeting'].includes(rt.phase)
  }

  private makeBubbleSprite(): { sprite: THREE.Sprite } {
    const cv = document.createElement('canvas')
    cv.width = 512; cv.height = 128
    const tex = new THREE.CanvasTexture(cv)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.anisotropy = 4
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }))
    sp.scale.set(2.15, 0.54, 1)
    sp.renderOrder = 25
    sp.visible = false
    return { sprite: sp }
  }

  private updateBubble(a: Actor3D, now: number, headWorldY: number, t: number) {
    const show = now < a.bubbleUntil && !!a.bubbleText
    a.bubbleSprite.visible = show
    if (!show) return
    const pos = a.rig.root.position
    a.bubbleSprite.position.set(pos.x, headWorldY + 0.92 + Math.sin(t * 2.4) * 0.025, pos.z)
    if (a.bubbleKey !== a.bubbleText) {
      a.bubbleKey = a.bubbleText
      const cv = a.bubbleSprite.material.map!.image as HTMLCanvasElement
      const ctx = cv.getContext('2d')!
      ctx.clearRect(0, 0, cv.width, cv.height)
      ctx.font = '600 34px "PingFang SC", "Microsoft YaHei", sans-serif'
      const txt = a.bubbleText.slice(0, 11)
      const tw = Math.min(460, ctx.measureText(txt).width)
      const bw = tw + 58, bx = (512 - bw) / 2
      ctx.fillStyle = 'rgba(255,253,250,0.97)'
      ctx.strokeStyle = 'rgba(90,110,150,0.32)'
      ctx.lineWidth = 3
      ctx.beginPath(); ctx.roundRect(bx, 10, bw, 88, 32); ctx.fill(); ctx.stroke()
      // 小尾巴
      ctx.beginPath(); ctx.moveTo(244, 96); ctx.lineTo(256, 120); ctx.lineTo(268, 96); ctx.closePath()
      ctx.fillStyle = 'rgba(255,253,250,0.97)'; ctx.fill()
      ctx.fillStyle = '#2d384d'
      ctx.textAlign = 'center'
      ctx.fillText(txt, 256, 68)
      ctx.textAlign = 'left'
      a.bubbleSprite.material.map!.needsUpdate = true
      // 文本太长时按实际宽度缩放气泡框宽度
      const aspectW = Math.min(2.6, Math.max(1.2, (tw + 80) / 34))
      a.bubbleSprite.scale.set(aspectW, aspectW / 4, 1)
    }
  }

  private advanceRoute(a: Actor3D, dt: number): boolean {
    let budget = a.walkSpeed * dt
    const pos = a.rig.root.position
    while (budget > 0 && a.route.length) {
      const wp = a.route[0]!
      const dx = wp.x - pos.x, dz = wp.z - pos.z
      const dist = Math.hypot(dx, dz)
      if (dist < 0.1) { a.route.shift(); continue }
      const step = Math.min(dist, budget)
      pos.x += (dx / dist) * step
      pos.z += (dz / dist) * step
      a.curYaw = lerpAngle(a.curYaw, Math.atan2(dx, dz), Math.min(1, dt * 11))
      a.rig.root.rotation.y = a.curYaw
      budget -= step
    }
    if (!a.route.length) {
      // 到点后落定目标点，避免停在几厘米外
      return true
    }
    return false
  }

  private dissolveChat(chatId: string) {
    const s = this.chatSessions.get(chatId)
    if (!s) return
    this.chatSessions.delete(chatId)
    for (const id of [s.idA, s.idB]) {
      const other = this.actors.get(id)
      if (other) {
        other.chatId = ''
        other.bubbleText = ''
        other.bubbleUntil = 0
        if (other.state === 'activity') { other.activityUntil = performance.now() + 500; other.nextDecisionAt = performance.now() + 1200 }
        else other.nextDecisionAt = performance.now() + 1500
      }
    }
  }

  private updateChats(now: number) {
    for (const [cid, s] of [...this.chatSessions.entries()]) {
      const a = this.actors.get(s.idA), b = this.actors.get(s.idB)
      const ca = this.chars.find((x) => x.id === s.idA), cb = this.chars.find((x) => x.id === s.idB)
      if (!a || !b || !ca || !cb || this.isBusyChar(ca) || this.isBusyChar(cb) || a.state === 'alert' || b.state === 'alert') {
        this.dissolveChat(cid)
        continue
      }
      // 若其中一方已转身看镜头，聊天稍等不推进台词
      if (now < a.lookAtUntil || now < b.lookAtUntil) { s.nextTurnAt = Math.max(s.nextTurnAt, now + 800); continue }
      if (a.state === 'activity' && b.state === 'activity' && a.activity === 'chat' && b.activity === 'chat') {
        if (s.startAt === 0) {
          s.startAt = now
          s.nextTurnAt = now + 500
          s.until = now + 23000
          s.step = 0
        }
        if (now >= s.nextTurnAt) {
          const speaker = s.step % 2 === 0 ? a : b
          speaker.bubbleText = s.lines[s.step % s.lines.length] || '哈哈～'
          speaker.bubbleUntil = now + 2450
          s.nextTurnAt = now + 2600
          s.step++
        }
        if (now >= s.until) {
          this.chatSessions.delete(cid)
          for (const o of [a, b]) {
            o.chatId = ''
            o.bubbleText = ''
            o.bubbleUntil = 0
            o.nextDecisionAt = now + 1800
            o.activityUntil = now + 1500
          }
        }
      }
    }
  }

  private startWalkToActivity(a: Actor3D, kind: ActivityKind, sp: ActivitySpot, now: number) {
    a.activity = kind
    a.activityTarget.set(sp.x, 0, sp.z)
    a.activityYaw = sp.yaw
    a.poseKind = sp.pose
    a.poseSeatY = sp.seatY
    a.durSec = sp.durMin + Math.random() * (sp.durMax - sp.durMin)
    a.arriveBubble = sp.bubbles[Math.floor(Math.random() * sp.bubbles.length)] || ''
    a.route = buildRoute(a.rig.root.position, { x: sp.x, z: sp.z })
    a.walkSpeed = 2.3 + Math.random() * 0.3
    if (a.route.length) {
      a.state = 'walk'
      a.afterWalk = 'activity'
      if (Math.random() < 0.45 && a.arriveBubble) { a.bubbleText = a.arriveBubble; a.bubbleUntil = now + 2200 }
    } else {
      a.state = 'activity'
      a.activityUntil = now + a.durSec * 1000
      if (a.arriveBubble) { a.bubbleText = a.arriveBubble; a.bubbleUntil = now + 3600 }
    }
  }

  private pickIdleActivity(a: Actor3D, c: OfficeCharacter, now: number) {
    a.bubbleText = ''; a.bubbleUntil = 0
    // 已占用的活动位置集合（避免两个人去同一个点）
    const used: Array<[number, number]> = []
    for (const o of this.actors.values()) {
      if (o.id === a.id) continue
      if (o.state === 'activity' || (o.state === 'walk' && o.afterWalk === 'activity')) used.push([o.activityTarget.x, o.activityTarget.z])
    }
    const spotFree = (sp: { x: number; z: number }) => !used.some(([x, z]) => Math.hypot(x - sp.x, z - sp.z) < 0.65)

    const weights: Array<[string, number]> = [
      ['chat', 0.22], ['coffee', 0.14], ['sofa', 0.12], ['read', 0.11], ['garden', 0.1],
      ['arcade', 0.08], ['gym', 0.07], ['window', 0.06], ['deskRelax', 0.05], ['stroll', 0.05],
    ]
    let r = Math.random(), kind = 'coffee'
    for (const [k, w] of weights) { r -= w; if (r <= 0) { kind = k; break } }

    if (kind === 'chat') {
      // 找一个当前不在忙碌/走路/聊天的同事一起去聊两句
      const candidates = this.chars.filter((o) => {
        if (o.id === a.id || this.isBusyChar(o)) return false
        if (o.runtime?.phase === 'waiting' || o.runtime?.phase === 'error') return false
        const oa = this.actors.get(o.id)
        return oa && !oa.chatId && oa.state !== 'walk' && oa.state !== 'alert' && now >= oa.lookAtUntil && now >= oa.waveUntil
      })
      const freePairs = CHAT_PAIR_SPOTS.filter(([s1, s2]) => spotFree(s1) && spotFree(s2))
      if (candidates.length && freePairs.length) {
        const partnerChar = candidates[Math.floor(Math.random() * candidates.length)]!
        const oa = this.actors.get(partnerChar.id)!
        const pair = freePairs[Math.floor(Math.random() * freePairs.length)]!
        const chatId = `chat_${now.toFixed(0)}_${Math.floor(Math.random() * 9999)}`
        const script = CHAT_SCRIPTS[Math.floor(Math.random() * CHAT_SCRIPTS.length)]!.slice()
        if (c.catchphrase && c.catchphrase.length && Math.random() < 0.4) script[0] = c.catchphrase[0]!
        this.chatSessions.set(chatId, { id: chatId, idA: a.id, idB: oa.id, lines: script, startAt: 0, nextTurnAt: 0, step: 0, until: 0 })

        const setupOne = (actor: Actor3D, sp: { x: number; z: number; yaw: number }) => {
          actor.chatId = chatId
          actor.activity = 'chat'
          actor.activityTarget.set(sp.x, 0, sp.z)
          actor.activityYaw = sp.yaw
          actor.poseKind = 'chat'
          actor.poseSeatY = undefined
          actor.durSec = 22
          actor.arriveBubble = ''
          actor.route = buildRoute(actor.rig.root.position, { x: sp.x, z: sp.z })
          actor.walkSpeed = 2.5
          if (actor.route.length) { actor.state = 'walk'; actor.afterWalk = 'activity' }
          else { actor.state = 'activity'; actor.activityUntil = now + 22000 }
        }
        setupOne(a, pair[0])
        setupOne(oa, pair[1])
        return
      }
      kind = 'coffee'
    }

    if (kind === 'deskRelax') {
      // 回自己工位坐一会儿
      a.activity = 'workDesk'
      a.poseKind = 'sitIdle'
      a.poseSeatY = SEAT_HEIGHT
      a.activityTarget.set(a.rig.root.position.x, 0, a.rig.root.position.z)
      const slotIdx = c.deskIndex !== null && c.deskIndex !== undefined && c.deskIndex >= 0 && c.deskIndex < 8 ? c.deskIndex : 0
      const slot = DESK_3D_SLOTS[slotIdx]!
      const tx = slot.x, tz = slot.z + CHAIR_OFFSET_Z
      a.route = buildRoute(a.rig.root.position, { x: tx, z: tz })
      a.walkSpeed = 2.4
      a.activityTarget.set(tx, 0, tz)
      if (a.route.length) { a.state = 'walk'; a.afterWalk = 'idle' }
      else { a.state = 'idleDesk'; a.nextDecisionAt = now + 9000 }
      return
    }

    const list = (SOLO_SPOTS[kind] || SOLO_SPOTS.stroll!).filter(spotFree)
    const pool = list.length ? list : SOLO_SPOTS.stroll!
    const sp = pool[Math.floor(Math.random() * pool.length)]!
    this.startWalkToActivity(a, (kind in SOLO_SPOTS ? kind : 'stroll') as ActivityKind, sp, now)
  }

  private spawnWaterDrops(origin: THREE.Vector3, yaw: number) {
    if (this.confetti.length > 220) return
    const fx = Math.sin(yaw), fz = Math.cos(yaw)
    for (let k = 0; k < 2; k++) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(0.02, 8, 6), new THREE.MeshBasicMaterial({ color: '#64c8ff', transparent: true }))
      m.position.set(origin.x + fx * 0.42 + (Math.random() - 0.5) * 0.08, 0.78 + Math.random() * 0.06, origin.z + fz * 0.42 + (Math.random() - 0.5) * 0.08)
      this.scene.add(m)
      this.confetti.push({
        mesh: m,
        vel: new THREE.Vector3(fx * 0.9 + (Math.random() - 0.5) * 0.3, 0.9 + Math.random() * 0.4, fz * 0.9 + (Math.random() - 0.5) * 0.3),
        born: performance.now(), life: 750, spin: new THREE.Vector3(), gravity: -5.5,
      })
    }
  }

  private updateLifeProps(dt: number, now: number, t: number) {
    // 街机屏幕复古打砖块像素动画
    if (this.arcadeCanvas && this.arcadeTex && now - this.arcadeAt > 110) {
      this.arcadeAt = now
      const ctx = this.arcadeCanvas.getContext('2d')!
      ctx.fillStyle = '#14172e'; ctx.fillRect(0, 0, 256, 200)
      const bc = ['#ff6b6b', '#ffd166', '#4ecdc4', '#a5b4fc']
      for (let r = 0; r < 4; r++) for (let k = 0; k < 8; k++) {
        if ((k + r + Math.floor(t * 0.8)) % 7 === 0) continue
        ctx.fillStyle = bc[r]!; ctx.fillRect(12 + k * 30, 18 + r * 18, 25, 12)
      }
      const bx = 128 + Math.sin(t * 4.5) * 95, by = 110 + Math.cos(t * 6) * 35
      ctx.fillStyle = '#ffffff'; ctx.fillRect(bx - 5, by - 5, 10, 10)
      const px = 128 + Math.sin(t * 4.5 + 0.4) * 90
      ctx.fillStyle = '#4ecdc4'; ctx.fillRect(px - 26, 180, 52, 8)
      ctx.fillStyle = '#ffd166'; ctx.font = 'bold 12px monospace'; ctx.fillText('SCORE ' + (Math.floor(t * 10) % 9999), 12, 194)
      this.arcadeTex.needsUpdate = true
    }
    // 挂钟指针转动
    if (this.clockHands) {
      this.clockHands.minute.rotation.z = -(t / 60) * Math.PI * 2
      this.clockHands.hour.rotation.z = -(t / 720) * Math.PI * 2
    }
    // 小橘猫沿过道慢慢溜达、偶尔停下来坐坐
    const cat = this.cat
    if (cat) {
      const cp = cat.group.position
      if (now < cat.pauseUntil) {
        // 坐下舔爪/摇尾巴
        cat.legs.forEach((l) => { l.rotation.x = 0 })
        cp.y = -0.03
        cat.tail.rotation.y = Math.sin(t * 4) * 0.35
      } else {
        if (!cat.route.length) {
          // 随机挑下一个过道点
          const next = this.catLoop[Math.floor(Math.random() * this.catLoop.length)]!
          if (Math.hypot(next.x - cp.x, next.z - cp.z) > 1.2) cat.route = buildRoute(cp, next)
          if (!cat.route.length || Math.random() < 0.45) {
            cat.pauseUntil = now + 4000 + Math.random() * 6000
          }
        }
        if (cat.route.length) {
          cp.y = 0
          const wp = cat.route[0]!
          const dx = wp.x - cp.x, dz = wp.z - cp.z
          const dist = Math.hypot(dx, dz)
          const step = Math.min(dist, 0.78 * dt)
          if (dist < 0.1) cat.route.shift()
          else { cp.x += (dx / dist) * step; cp.z += (dz / dist) * step }
          cat.yaw = lerpAngle(cat.yaw, Math.atan2(dx, dz), Math.min(1, dt * 6))
          cat.group.rotation.y = cat.yaw
          cat.legs.forEach((l, i) => { l.rotation.x = Math.sin(t * 14 + (i % 2) * Math.PI) * 0.55 })
          cat.tail.rotation.y = Math.sin(t * 5) * 0.2
          if (!cat.route.length) cat.pauseUntil = now + 3500 + Math.random() * 5000
        }
      }
    }
  }

  private updateEffects(dt: number, now: number) {
    for (let i = this.confetti.length - 1; i >= 0; i--) {
      const p = this.confetti[i]!
      const age = (now - p.born) / p.life
      if (age >= 1) {
        this.scene.remove(p.mesh)
        p.mesh.geometry.dispose()
        ;(p.mesh.material as THREE.Material).dispose()
        this.confetti.splice(i, 1)
        continue
      }
      const isHeart = (p.mesh.geometry as THREE.BufferGeometry).type === 'ExtrudeGeometry'
      p.vel.y += (p.gravity ?? (isHeart ? 0.4 : -4.2)) * dt
      p.mesh.position.addScaledVector(p.vel, dt)
      if (p.mesh.position.y < 0.06) { p.mesh.position.y = 0.06; p.vel.set(0, 0, 0) }
      p.mesh.rotation.x += p.spin.x * dt
      p.mesh.rotation.y += p.spin.y * dt
      p.mesh.rotation.z += p.spin.z * dt
      ;(p.mesh.material as THREE.MeshStandardMaterial).opacity = 1 - Math.pow(age, 3)
    }
    for (let i = this.flyCards.length - 1; i >= 0; i--) {
      const f = this.flyCards[i]!
      const k = (now - f.born) / f.dur
      if (k >= 1) {
        this.scene.remove(f.mesh)
        f.mesh.geometry.dispose()
        ;(f.mesh.material as THREE.Material).dispose()
        this.flyCards.splice(i, 1)
        continue
      }
      const ease = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2
      f.mesh.position.lerpVectors(f.from, f.to, ease)
      f.mesh.position.y += Math.sin(k * Math.PI) * 2.2
      f.mesh.rotation.y += dt * 3
      ;(f.mesh.material as THREE.MeshStandardMaterial).opacity = 1 - Math.max(0, (k - 0.8) / 0.2)
    }
  }

  private resize() {
    const w = Math.max(160, this.container.clientWidth || 800)
    const h = Math.max(160, this.container.clientHeight || 520)
    this.renderer.setSize(w, h, false)
    this.camera.aspect = w / h
    this.applySafeInsets()
    this.camera.updateProjectionMatrix()
  }

  private applySafeInsets() {
    // 不再用 setViewOffset 做偏心投影（会让画面中心与旋转支点错位），屏幕中心即旋转中心
    this.camera.clearViewOffset()
  }

  setSafeInsets(_insets: Partial<SafeInsets>): void {
    this.applySafeInsets()
  }

  private cancelCamTween() {
    this.camTween = null
    this.controls.enableDamping = true
  }

  // —— 对外相机与特效 API（与 2D OfficeStage 对齐） ——
  private tweenCamera(toPos: THREE.Vector3, toTarget: THREE.Vector3, dur = 750) {
    const fromTarget = this.controls.target.clone()
    const tTarget = toTarget.clone()
    clampPivotOnFloor(tTarget, toPos, OFFICE_PIVOT_BOUNDS)
    this.controls.enableDamping = false
    this.camTween = {
      fromOffset: this.camera.position.clone().sub(fromTarget),
      toOffset: toPos.clone().sub(tTarget),
      fromTarget,
      toTarget: tTarget,
      start: performance.now(), dur,
    }
  }

  resetView(instant = false): void {
    // 斜后 3/4 视角：看到工位后背 + 大片显示器屏幕 + 房间全貌
    const toPos = new THREE.Vector3(9.8, 11.6, 15.4)
    const toTarget = new THREE.Vector3(0, 1.0, -0.5)
    if (instant) {
      this.cancelCamTween()
      this.camera.position.copy(toPos)
      this.controls.target.copy(toTarget)
      this.controls.update()
    } else {
      this.tweenCamera(toPos, toTarget, 700)
    }
  }

  topView(): void {
    const v = computeTopView()
    this.tweenCamera(v.position, v.target, 700)
  }

  zoomBy(factor: number): void {
    const target = this.controls.target.clone()
    const offset = this.camera.position.clone().sub(target)
    const newLen = Math.max(this.controls.minDistance, Math.min(this.controls.maxDistance, offset.length() * factor))
    offset.setLength(newLen)
    this.tweenCamera(target.clone().add(offset), target, 320)
  }

  focusCharacter(charId: string): void {
    const a = this.actors.get(charId)
    if (!a) return
    const p = a.rig.root.position.clone()
    const safe = computeSafeFocusPosition(p, this.camera.position)
    this.tweenCamera(safe.position, safe.target, 700)
  }

  focusMeeting(): void {
    this.tweenCamera(new THREE.Vector3(11.6, 4.4, 10.4), new THREE.Vector3(8.9, 1.2, 5.2), 800)
  }

  lookAtUser(charId: string, ms = 3000): void {
    const a = this.actors.get(charId)
    if (!a) return
    const now = performance.now()
    a.lookAtUntil = Math.max(a.lookAtUntil, now + ms)
  }

  pokeCharacter(charId: string): void {
    const a = this.actors.get(charId)
    if (!a) return
    const now = performance.now()
    this.lookAtUser(charId, 3200)
    a.waveUntil = now + 2400
    this.spawnHearts(new THREE.Vector3(a.rig.root.position.x, 1.75, a.rig.root.position.z))
    this.cb.onPoke?.(charId)
  }

  triggerConfetti(charId?: string): void {
    const a = charId ? this.actors.get(charId) : null
    const center = a ? a.rig.root.position.clone().add(new THREE.Vector3(0, 2.0, 0)) : new THREE.Vector3(0, 3.5, -0.5)
    const colors = ['#ff7b89', '#ffd166', '#6bcb77', '#4ecdc4', '#8b7cf6', '#ff9f68']
    for (let i = 0; i < 48; i++) {
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(0.1, 0.14),
        new THREE.MeshStandardMaterial({ color: colors[i % colors.length], side: THREE.DoubleSide, transparent: true, roughness: 0.5 }),
      )
      m.position.copy(center).add(new THREE.Vector3((Math.random() - 0.5) * 1.2, Math.random() * 0.6, (Math.random() - 0.5) * 1.2))
      this.scene.add(m)
      this.confetti.push({
        mesh: m,
        vel: new THREE.Vector3((Math.random() - 0.5) * 3.2, 1.5 + Math.random() * 3.2, (Math.random() - 0.5) * 3.2),
        born: performance.now(), life: 2200 + Math.random() * 900,
        spin: new THREE.Vector3(Math.random() * 8, Math.random() * 8, Math.random() * 8),
      })
    }
    if (a) a.waveUntil = performance.now() + 2000
  }

  private spawnHearts(origin: THREE.Vector3) {
    const heartShape = new THREE.Shape()
    heartShape.moveTo(0, -0.08)
    heartShape.bezierCurveTo(-0.18, 0.06, -0.12, 0.18, 0, 0.09)
    heartShape.bezierCurveTo(0.12, 0.18, 0.18, 0.06, 0, -0.08)
    for (let i = 0; i < 8; i++) {
      const geo = new THREE.ExtrudeGeometry(heartShape, { depth: 0.02, bevelEnabled: false })
      const mat = new THREE.MeshStandardMaterial({ color: i % 2 ? '#ff7fa2' : '#ffb3c6', transparent: true, roughness: 0.4 })
      const m = new THREE.Mesh(geo, mat)
      m.position.copy(origin).add(new THREE.Vector3((Math.random() - 0.5) * 0.7, Math.random() * 0.3, (Math.random() - 0.5) * 0.7))
      this.scene.add(m)
      this.confetti.push({
        mesh: m,
        vel: new THREE.Vector3((Math.random() - 0.5) * 0.4, 0.9 + Math.random() * 0.6, (Math.random() - 0.5) * 0.4),
        born: performance.now(), life: 1500 + Math.random() * 500,
        spin: new THREE.Vector3(0, 1.5, 0),
      })
    }
    // 爱心向上飘而非受重力落地：临时给一个负重力标记（velocity.y 持续为正）
    for (const p of this.confetti.slice(-8)) p.vel.y = Math.abs(p.vel.y)
  }

  triggerEnvelope(fromCharId: string | null, toCharId: string | 'outbox' | 'command', kind: 'task' | 'report' | 'chat' | 'handoff' = 'task'): void {
    const posOf = (id: string | null, fallback: THREE.Vector3) => {
      if (!id) return fallback
      const a = this.actors.get(id)
      return a ? a.rig.root.position.clone().add(new THREE.Vector3(0, 1.6, 0)) : fallback
    }
    const from = posOf(fromCharId, new THREE.Vector3(0, 2, 6))
    const to = toCharId === 'outbox'
      ? new THREE.Vector3(9.8, 1.2, -5.5)
      : toCharId === 'command'
        ? new THREE.Vector3(0, 1.5, 7)
        : posOf(toCharId, new THREE.Vector3(0, 1.8, -3))
    const col = kind === 'report' ? '#7ae2b8' : kind === 'chat' ? '#9ad1ff' : '#ffd166'
    const m = new THREE.Mesh(
      new RoundedBoxGeometry(0.36, 0.26, 0.04, 2, 0.03),
      new THREE.MeshStandardMaterial({ color: col, transparent: true, roughness: 0.4, emissive: col, emissiveIntensity: 0.25 }),
    )
    m.position.copy(from)
    this.scene.add(m)
    this.flyCards.push({ mesh: m, from, to, born: performance.now(), dur: 1100 })
  }

  // —— 鼠标交互：点击/双击/右键/悬停/拖放文件任务 ——
  private pick(clientX: number, clientY: number): { charId?: string; deskIndex?: number; special?: 'whiteboard' | 'meeting' | 'outbox' } {
    const rect = this.renderer.domElement.getBoundingClientRect()
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1
    const ny = -((clientY - rect.top) / rect.height) * 2 + 1
    this.raycaster.setFromCamera(new THREE.Vector2(nx, ny), this.camera)

    // 1. 优先命中角色（仅可见网格）
    const charRoots: THREE.Object3D[] = []
    for (const a of this.actors.values()) charRoots.push(a.rig.root)
    const hitsChar = this.raycaster.intersectObjects(charRoots, true)
    if (hitsChar.length) {
      let obj: THREE.Object3D | null = hitsChar[0]!.object
      while (obj && !obj.userData?.charId) obj = obj.parent
      if (obj?.userData?.charId) return { charId: String(obj.userData.charId) }
    }
    // 2. 特殊家具
    const hitsSpecial = this.raycaster.intersectObjects(this.specialPickMeshes.map((x) => x.mesh), false)
    if (hitsSpecial.length) {
      const found = this.specialPickMeshes.find((x) => x.mesh === hitsSpecial[0]!.object)
      if (found) return { special: found.kind }
    }
    // 3. 工位
    const hitsDesk = this.raycaster.intersectObjects(this.deskPickMeshes.map((x) => x.mesh), false)
    if (hitsDesk.length) {
      const found = this.deskPickMeshes.find((x) => x.mesh === hitsDesk[0]!.object)
      if (found) return { deskIndex: found.deskIndex }
    }
    return {}
  }

  private bindInput() {
    const el = this.renderer.domElement
    el.addEventListener('pointerdown', (e) => {
      this.pointerDown = { x: e.clientX, y: e.clientY, t: performance.now() }
      el.style.cursor = 'grabbing'
      this.cancelCamTween() // 用户手动接管相机（同时恢复阻尼）
    })
    el.addEventListener('pointermove', (e) => {
      if (e.buttons) return
      const p = this.pick(e.clientX, e.clientY)
      this.hoveredId = p.charId || ''
      el.style.cursor = p.charId ? 'pointer' : p.deskIndex !== undefined || p.special ? 'pointer' : 'grab'
    })
    el.addEventListener('pointerleave', () => { this.hoveredId = '' })
    el.addEventListener('pointerup', (e) => {
      el.style.cursor = 'grab'
      const moved = Math.hypot(e.clientX - this.pointerDown.x, e.clientY - this.pointerDown.y)
      if (moved > 6 || e.button !== 0) return
      const p = this.pick(e.clientX, e.clientY)
      if (p.charId) {
        if (this.selected.has(p.charId)) this.pokeCharacter(p.charId)
        else this.lookAtUser(p.charId, 3000)
        this.cb.onSelect?.(p.charId, { additive: e.shiftKey })
        return
      }
      if (p.deskIndex !== undefined) { this.cb.onDeskClick?.(p.deskIndex); return }
      if (p.special === 'whiteboard') { this.cb.onWhiteboardClick?.(); return }
      if (p.special === 'meeting') { this.cb.onMeetingClick?.(); return }
      this.cb.onSelect?.('', {})
    })
    el.addEventListener('dblclick', (e) => {
      const p = this.pick(e.clientX, e.clientY)
      if (p.charId) {
        this.focusCharacter(p.charId)
        this.cb.onOpenChat?.(p.charId)
      }
    })
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      const p = this.pick(e.clientX, e.clientY)
      this.cb.onContextMenu?.(e.clientX, e.clientY, p.charId || null)
    })
    el.addEventListener('dragover', (e) => e.preventDefault())
    el.addEventListener('drop', (e) => {
      e.preventDefault()
      const p = this.pick(e.clientX, e.clientY)
      const targetChar = p.charId || (p.deskIndex !== undefined ? this.chars.find((c) => c.deskIndex === p.deskIndex)?.id : undefined)
      if (!targetChar) return
      const raw = e.dataTransfer?.getData('application/x-office-task') || e.dataTransfer?.getData('text/plain')
      if (!raw) return
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed.prompt === 'string') { this.cb.onDropTaskOnChar?.(targetChar, parsed); return }
      } catch { /* ignore */ }
      this.cb.onDropTaskOnChar?.(targetChar, { prompt: raw })
    })
  }

  /** 立即推进一帧并同步渲染（供自动化截图与无 rAF 场景测试） */
  renderOnce(dt = 1 / 60): void {
    const now = performance.now()
    this.lastFrame = now
    this.update(dt, now)
    this.renderer.render(this.scene, this.camera)
  }

  /** 读取所有工位显示器当前 CanvasTexture 内容快照（供测试验证屏幕随时间变化） */
  debugScreenDataUrls(): string[] {
    return Array.from(this.screens.values()).map((s) => s.canvas.toDataURL('image/png'))
  }

  /** 供自动化验收使用：返回场景与屏幕状态快照 */
  debugSnapshot() {
    const out: Array<{ id: string; modeSitting: boolean; yaw: number; headRotY: number }> = []
    for (const [id, a] of this.actors) {
      out.push({ id, modeSitting: a.rig.root.position.distanceTo(new THREE.Vector3(a.rig.root.position.x, 0, a.rig.root.position.z)) < 1, yaw: a.curYaw, headRotY: a.rig.headPivot.rotation.y })
    }
    return { actors: out.length, detail: out, screens: this.screens.size, webgl: true }
  }

  destroy(): void {
    this.disposed = true
    this.started = false
    cancelAnimationFrame(this.raf)
    this.ro?.disconnect()
    this.controls.dispose()
    this.chatSessions.clear()
    for (const a of this.actors.values()) {
      a.rig.dispose()
      this.disposeLabel(a.labelSprite)
      this.disposeLabel(a.bubbleSprite)
      a.ring.geometry.dispose()
      ;(a.ring.material as THREE.Material).dispose()
    }
    this.actors.clear()
    this.scene.traverse((obj) => {
      const m = obj as THREE.Mesh
      if (m.isMesh) {
        m.geometry?.dispose()
        const mats = Array.isArray(m.material) ? m.material : [m.material]
        for (const mat of mats) {
          const sm = mat as THREE.MeshStandardMaterial
          sm.map?.dispose()
          mat.dispose()
        }
      }
    })
    for (const s of this.screens.values()) s.texture.dispose()
    for (const s of this.sideScreens.values()) s.texture.dispose()
    this.renderer.renderLists.dispose()
    this.renderer.dispose()
    this.renderer.domElement.remove()
  }
}

function lerpAngle(a: number, b: number, t: number): number {
  let d = ((b - a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI
  if (d < -Math.PI) d += Math.PI * 2
  return a + d * Math.min(1, Math.max(0, t))
}


