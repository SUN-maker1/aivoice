<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { OfficeAvatar } from '../lib/officeTypes'
import type { SpriteMood } from '../lib/officeSprites'
import type { MiiRig } from '../lib/officeMii3D'

export type AvatarPreviewMode = 'front' | 'face' | 'desk'

const props = withDefaults(defineProps<{
  avatar: OfficeAvatar
  mood?: SpriteMood
  mode?: AvatarPreviewMode
  hideGlasses?: boolean
  autoRotate?: boolean
}>(), { mood: 'idle', mode: 'front', hideGlasses: false, autoRotate: false })

const hostEl = ref<HTMLDivElement | null>(null)
const loading = ref(true)
const failed = ref(false)
const dragging = ref(false)

let cleanupFn: (() => void) | null = null
let dirtyAvatar = false
let dirtyMood = false

watch(() => props.avatar, () => { dirtyAvatar = true }, { deep: true })
watch(() => props.mood, () => { dirtyMood = true })

function onDown(e: PointerEvent) {
  const el = hostEl.value
  if (!el || !ctrl) return
  dragging.value = true
  ctrl.down = true
  ctrl.lx = e.clientX
  ctrl.ly = e.clientY
  el.setPointerCapture?.(e.pointerId)
}

function onMove(e: PointerEvent) {
  if (!ctrl || !ctrl.down) return
  const dx = e.clientX - ctrl.lx
  const dy = e.clientY - ctrl.ly
  ctrl.lx = e.clientX
  ctrl.ly = e.clientY
  ctrl.targetYaw -= dx * 0.012
  ctrl.targetPitch = Math.max(-0.55, Math.min(0.6, ctrl.targetPitch + dy * 0.008))
}

function onUp() {
  if (ctrl) ctrl.down = false
  dragging.value = false
}

function onWheel(e: WheelEvent) {
  if (!ctrl) return
  ctrl.zoom = Math.max(0.62, Math.min(1.65, ctrl.zoom * (e.deltaY > 0 ? 1.08 : 0.92)))
}

let ctrl: { down: boolean; lx: number; ly: number; targetYaw: number; targetPitch: number; curYaw: number; curPitch: number; zoom: number } | null = null

onMounted(async () => {
  const host = hostEl.value
  if (!host) return
  try {
    const THREE = await import('three')
    const { RoundedBoxGeometry } = await import('three/examples/jsm/geometries/RoundedBoxGeometry.js')
    const { RoomEnvironment } = await import('three/examples/jsm/environments/RoomEnvironment.js')
    const { createMiiRig } = await import('../lib/officeMii3D')

    const w = Math.max(180, host.clientWidth || 240)
    const h = Math.max(180, host.clientHeight || 240)
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1))
    renderer.setSize(w, h, false)
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = THREE.PCFSoftShadowMap
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.06
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.domElement.style.cssText = 'width:100%;height:100%;display:block;touch-action:none'
    host.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    const pmrem = new THREE.PMREMGenerator(renderer)
    const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04)
    scene.environment = envRT.texture
    scene.environmentIntensity = 0.4
    pmrem.dispose()

    scene.add(new THREE.HemisphereLight(0xfff7ec, 0x6f6575, 1.15))
    const key = new THREE.DirectionalLight(0xffffff, 2.1)
    key.position.set(1.8, 3.5, 4.2)
    key.castShadow = true
    key.shadow.mapSize.set(1024, 1024)
    scene.add(key)
    const fill = new THREE.DirectionalLight(0xdbe8ff, 0.8)
    fill.position.set(-2.5, 1.5, 2.0)
    scene.add(fill)
    const rim = new THREE.DirectionalLight(0xfff0d6, 1.2)
    rim.position.set(-1.5, 3, -3)
    scene.add(rim)

    const camera = new THREE.PerspectiveCamera(28, w / h, 0.05, 40)
    const spin = new THREE.Group()
    scene.add(spin)

    let rig: MiiRig = createMiiRig(props.avatar)
    spin.add(rig.root)

    // 圆盘底座（正面/特写模式）
    const pedestal = new THREE.Group()
    const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.72, 0.78, 0.06, 48), new THREE.MeshStandardMaterial({ color: '#e3e9f4', roughness: 0.6, metalness: 0.05 }))
    disc.position.y = -0.03
    disc.receiveShadow = true
    pedestal.add(disc)
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.73, 0.012, 10, 64), new THREE.MeshStandardMaterial({ color: new THREE.Color(props.avatar.accent || '#ffd166'), roughness: 0.4 }))
    ring.rotation.x = Math.PI / 2
    ring.position.y = 0.004
    pedestal.add(ring)
    spin.add(pedestal)

    // 工位背影场景（小桌子 + 实时屏幕显示器 + 键盘 + 转椅），仅在 desk 模式显示
    const deskGroup = new THREE.Group()
    {
      const wood = new THREE.MeshStandardMaterial({ color: '#d8a86f', roughness: 0.55 })
      const metal = new THREE.MeshStandardMaterial({ color: '#5d6675', metalness: 0.4, roughness: 0.4 })
      const top = new THREE.Mesh(new RoundedBoxGeometry(2.2, 0.06, 1.06, 3, 0.02), wood)
      top.position.set(0, 0.78 - 0.03, -0.86); top.castShadow = true; top.receiveShadow = true
      deskGroup.add(top)
      for (const lx of [-1.02, 1.02]) for (const lz of [-1.3, -0.42]) {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.75, 0.05), metal)
        leg.position.set(lx, 0.375, lz); leg.castShadow = true
        deskGroup.add(leg)
      }
      // 显示器
      const mon = new THREE.Mesh(new RoundedBoxGeometry(1.18, 0.74, 0.05, 3, 0.018), new THREE.MeshStandardMaterial({ color: '#222b3a', roughness: 0.4 }))
      mon.position.set(0, 1.42, -1.12); mon.castShadow = true
      deskGroup.add(mon)
      const sc = document.createElement('canvas'); sc.width = 512; sc.height = 320
      const sctx = sc.getContext('2d')!
      const wg = sctx.createLinearGradient(0, 0, 512, 320)
      wg.addColorStop(0, '#2c4368'); wg.addColorStop(1, '#2b6f6b')
      sctx.fillStyle = wg; sctx.fillRect(0, 0, 512, 320)
      sctx.fillStyle = 'rgba(255,255,255,0.95)'; sctx.beginPath(); sctx.roundRect(42, 42, 320, 224, 14); sctx.fill()
      sctx.fillStyle = '#eef3fb'; sctx.fillRect(42, 42, 320, 32)
      sctx.fillStyle = '#3c5a86'; sctx.font = 'bold 15px sans-serif'; sctx.fillText('工作台 · 今日概览', 58, 63)
      const cols = ['#5b8def', '#4db6a3', '#f4b95a', '#b072d1']
      for (let i = 0; i < 4; i++) { sctx.fillStyle = cols[i]!; sctx.beginPath(); sctx.roundRect(64, 92 + i * 40, 14, 14, 4); sctx.fill(); sctx.fillStyle = '#c8d4e6'; sctx.beginPath(); sctx.roundRect(88, 95 + i * 40, 210 - i * 26, 8, 4); sctx.fill() }
      sctx.fillStyle = 'rgba(255,255,255,0.2)'; sctx.beginPath(); sctx.arc(424, 140, 48, 0, Math.PI * 2); sctx.fill()
      const stex = new THREE.CanvasTexture(sc); stex.colorSpace = THREE.SRGBColorSpace
      const sp = new THREE.Mesh(new THREE.PlaneGeometry(1.08, 0.66), new THREE.MeshBasicMaterial({ map: stex, toneMapped: false }))
      sp.position.set(0, 1.42, -1.092)
      deskGroup.add(sp)
      const standNeck = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.3, 0.04), metal)
      standNeck.position.set(0, 0.96, -1.12)
      deskGroup.add(standNeck)
      // 键盘
      const kb = new THREE.Mesh(new RoundedBoxGeometry(0.62, 0.024, 0.22, 2, 0.008), new THREE.MeshStandardMaterial({ color: '#f3f1ec', roughness: 0.5 }))
      kb.position.set(0, 0.79, -0.76)
      deskGroup.add(kb)
      // 转椅坐垫与椅背（角色 root 在 (0,0,0)，背朝 +Z）
      const chairMat = new THREE.MeshStandardMaterial({ color: '#5b7c99', roughness: 0.7 })
      const seat = new THREE.Mesh(new RoundedBoxGeometry(0.58, 0.085, 0.54, 3, 0.04), chairMat)
      seat.position.set(0, 0.44, 0); seat.castShadow = true
      deskGroup.add(seat)
      const back = new THREE.Mesh(new RoundedBoxGeometry(0.54, 0.34, 0.075, 3, 0.04), chairMat)
      back.position.set(0, 0.61, 0.27); back.rotation.x = 0.12; back.castShadow = true
      deskGroup.add(back)
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.38, 16), metal)
      post.position.set(0, 0.2, 0)
      deskGroup.add(post)
      deskGroup.visible = false
    }
    spin.add(deskGroup)

    const state = {
      down: false, lx: 0, ly: 0,
      targetYaw: 0, targetPitch: 0,
      curYaw: 0, curPitch: 0, zoom: 1,
      lastMode: '' as string,
    }
    ctrl = state

    let disposedLocal = false
    let raf = 0
    const start = performance.now()

    const applyModeLayout = (mode: AvatarPreviewMode, t: number) => {
      const a = rig
      if (mode !== state.lastMode) {
        state.lastMode = mode
        state.curYaw = 0; state.targetYaw = 0
        state.curPitch = 0; state.targetPitch = 0
        if (mode === 'desk') {
          rig.root.rotation.set(0, Math.PI, 0)
          state.targetYaw = -0.52
          state.curYaw = -0.52
          state.zoom = 1.0
        } else if (mode === 'face') {
          state.zoom = 1.0
        } else {
          state.targetYaw = 0
          state.curYaw = 0
          state.zoom = 1.0
        }
      }
      spin.rotation.set(0, 0, 0)
      rig.root.rotation.x = 0
      rig.root.rotation.z = 0
      pedestal.visible = mode !== 'desk'
      deskGroup.visible = mode === 'desk'

      if (mode === 'desk') {
        // 坐姿背对镜头：rig.root 转 π，再由外层 spin 旋转整个工位组方便环绕查看
        rig.root.position.set(0, 0, 0)
        rig.root.rotation.y = Math.PI
        a.pose({ mode: 'sitWork', time: t, seatHeight: 0.46, deskHeight: 0.85, reachZ: 0.76 })
        spin.rotation.y = state.curYaw
        spin.rotation.x = state.curPitch * 0.4
        camera.position.set(2.0, 2.45, 3.4).multiplyScalar(state.zoom)
        camera.lookAt(0, 1.06, -0.42)
      } else if (mode === 'face') {
        rig.root.position.set(0, 0, 0)
        rig.root.rotation.y = 0
        a.pose({ mode: 'stand', time: t, headYaw: 0, headPitch: 0 })
        // 头部中心世界位置
        const headObj = rig.root.getObjectByName('mii-head') || rig.headPivot
        rig.root.updateMatrixWorld(true)
        const hp = new THREE.Vector3()
        headObj.getWorldPosition(hp)
        spin.rotation.y = state.curYaw
        spin.rotation.x = state.curPitch
        const dist = 1.78 * state.zoom
        camera.position.set(0, hp.y + 0.1 + state.curPitch * 0.3, hp.z + dist)
        camera.lookAt(0, hp.y + 0.08, hp.z)
      } else {
        rig.root.position.set(0, 0, 0)
        rig.root.rotation.y = 0
        a.pose({ mode: 'stand', time: t, headYaw: Math.sin(t * 0.8) * 0.06 })
        spin.rotation.y = state.curYaw
        spin.rotation.x = state.curPitch * 0.35
        camera.position.set(0, 1.22 * state.zoom + 0.2, 3.55 * state.zoom)
        camera.lookAt(0, 0.82, 0)
      }
    }

    const tick = (now: number) => {
      if (disposedLocal) return
      const t = (now - start) / 1000
      const eff: OfficeAvatar = props.hideGlasses ? { ...props.avatar, glasses: 0 } : props.avatar
      const mode: AvatarPreviewMode = props.mode || 'front'
      if (props.hideGlasses !== lastHideGlasses) {
        lastHideGlasses = props.hideGlasses
        dirtyAvatar = true
      }
      if (dirtyAvatar) {
        dirtyAvatar = false
        rig.setAvatar(eff)
        currentMood = '__force' as SpriteMood
      }
      if (props.autoRotate && !state.down) state.targetYaw += 0.006
      state.curYaw += (state.targetYaw - state.curYaw) * 0.22
      state.curPitch += (state.targetPitch - state.curPitch) * 0.22

      applyModeLayout(mode, t)

      // 应用情绪表情（脸部特写自然/开心/思考切换）
      const mood: SpriteMood = props.mood || 'idle'
      if (mood !== currentMood || dirtyMood) {
        currentMood = mood
        dirtyMood = false
        rig.redrawFace(mood === 'thinking' ? 'idle' : mood)
      }

      renderer.render(scene, camera)
      raf = requestAnimationFrame(tick)
    }

    let lastHideGlasses = props.hideGlasses
    let currentMood: SpriteMood = '__init' as SpriteMood

    raf = requestAnimationFrame(tick)
    loading.value = false
    ;(window as any).__previewReady = true

    const ro = new ResizeObserver(() => {
      const cw = Math.max(120, host.clientWidth || 240), ch = Math.max(120, host.clientHeight || 240)
      renderer.setSize(cw, ch, false)
      camera.aspect = cw / ch
      camera.updateProjectionMatrix()
    })
    ro.observe(host)

    cleanupFn = () => {
      disposedLocal = true
      cancelAnimationFrame(raf)
      ro.disconnect()
      rig.dispose()
      renderer.dispose()
      renderer.domElement.remove()
    }
  } catch (e) {
    console.warn('[OfficeAvatarPreview] 3D 预览初始化失败', e)
    loading.value = false
    failed.value = true
  }
})

onBeforeUnmount(() => {
  cleanupFn?.()
  cleanupFn = null
  ctrl = null
})
</script>

<template>
  <div
    ref="hostEl"
    class="oap-3d-host"
    :class="{ dragging, desk: mode === 'desk' }"
    title="按住拖动可 360° 旋转查看，滚轮缩放"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @pointerleave="onUp"
    @wheel.prevent="onWheel"
  >
    <div v-if="loading" class="oap-overlay-tip">3D 模型加载中…</div>
    <div v-else-if="failed" class="oap-overlay-tip">当前环境不支持 3D 预览，场景仍可切换 2D 查看</div>
    <div v-else class="oap-drag-hint">{{ mode === 'face' ? '拖动旋转 · 看侧面轮廓' : mode === 'desk' ? '工位坐姿 · 拖动环视' : '拖动 360° 旋转' }}</div>
  </div>
</template>

<style scoped>
.oap-3d-host {
  position: relative; width: 100%; height: 248px;
  border-radius: 14px; overflow: hidden;
  cursor: grab; user-select: none; touch-action: none;
  background: radial-gradient(circle at 50% 42%, rgba(255,255,255,0.9), rgba(225,233,246,0.6) 62%, rgba(205,216,235,0.4) 100%);
}
.oap-3d-host.desk { background: radial-gradient(circle at 50% 42%, #eef4fc, #d7e3f2 68%, #c8d6e8); }
.oap-3d-host.dragging { cursor: grabbing; }
.oap-overlay-tip { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 12px; color: #5c6a82; pointer-events: none; }
.oap-drag-hint {
  position: absolute; left: 50%; bottom: 6px; transform: translateX(-50%);
  font-size: 10px; color: #5a6780; background: rgba(255,255,255,0.72);
  padding: 2px 9px; border-radius: 999px; white-space: nowrap; pointer-events: none;
}
</style>
