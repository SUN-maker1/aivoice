<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { toast } from '../lib/state'
import { saveModelMeta } from '../lib/api'
import { activeModel, activeModelMeta, THINK_DRAG_LEVELS } from '../lib/models'
import { t } from '../lib/i18n'

/**
 * 思考强度滑条（Codex 式）。
 *   头部：左上 Off 开关 + 居中档位名/当前模型 › + 右上 ↺ 重置回自动
 *   轨道：可拖 4 档（轻/中/高/超高），档位刻度点 + 流光填充 + 粒子漂移（canvas）
 *   ∞ 按钮：独立切换「持续」（Persistent）——拖不到它，防误触；开启后整轨紫色满灌、
 *   思考恒为最高预算且跨轮保持推理链（服务端语义）
 * 自包含：直接读写当前模型的 meta.thinking。
 */
const level = computed(() => activeModelMeta().thinking || 'auto')

const track = ref<HTMLDivElement | null>(null)
const dragging = ref(false)
/** 拖动中的连续位置（0~1 分数，-1 = 未拖动） */
const draft = ref(-1)
const pend = ref('')

/** 目标档位：乐观值优先——点击/松手瞬间就锁定动画终点，不等异步保存返回，由 CSS transition 丝滑滑过去 */
const curIdx = computed(() => {
  const lv = pend.value || level.value
  if (lv === 'persistent') return THINK_DRAG_LEVELS.length - 1
  return Math.max(0, THINK_DRAG_LEVELS.indexOf(lv as (typeof THINK_DRAG_LEVELS)[number]))
})
const dragIdx = computed(() => (dragging.value && draft.value >= 0 ? Math.round(draft.value * (THINK_DRAG_LEVELS.length - 1)) : curIdx.value))
const dragLevel = computed(() => THINK_DRAG_LEVELS[Math.min(dragIdx.value, THINK_DRAG_LEVELS.length - 1)] || 'high')
const displayLevel = computed(() => (dragging.value && draft.value >= 0 ? dragLevel.value : pend.value || level.value))
const isPersistent = computed(() => displayLevel.value === 'persistent')
const displayLabel = computed(() => t(`think.${displayLevel.value}`))
/** 连续跟手位置（0~1 分数）：拖动中逐帧 1:1 跟随手指；松手退回档位分数，由 CSS transition 弹簧归位 */
const shownFrac = computed(() => (dragging.value && draft.value >= 0 ? draft.value : dragIdx.value / (THINK_DRAG_LEVELS.length - 1)))
const STOP_INSET = 16
const shownLeft = computed(
  () => `calc(${STOP_INSET}px + (100% - ${STOP_INSET * 2}px) * ${shownFrac.value})`,
)
const stopLeft = (i: number) => `calc(${STOP_INSET}px + (100% - ${STOP_INSET * 2}px) * ${i / (THINK_DRAG_LEVELS.length - 1)})`

/** 手指位置 → 连续分数（不取整：跟手的关键；吸附只在松手时发生） */
function fracFromX(clientX: number) {
  const r = trackRect
  if (!r || !r.width) return 0
  return Math.min(Math.max((clientX - r.left - STOP_INSET) / (r.width - STOP_INSET * 2), 0), 1)
}
/* 按下时缓存轨道矩形：拖动中每帧都 getBoundingClientRect 会反复触发布局计算，是卡顿主因之一 */
let trackRect: { left: number; width: number } | null = null
function down(e: PointerEvent) {
  const el = track.value
  if (!el) return
  dragging.value = true
  const r = el.getBoundingClientRect()
  trackRect = { left: r.left, width: r.width }
  draft.value = fracFromX(e.clientX)
  el.setPointerCapture(e.pointerId)
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', up)
}
let moveRaf = 0
let pendingX = 0
function move(e: PointerEvent) {
  // rAF 节流：pointermove 频率高于刷新率，一帧最多改一次位置，其余事件合并丢弃
  if (!dragging.value) return
  pendingX = e.clientX
  if (moveRaf) return
  moveRaf = requestAnimationFrame(() => {
    moveRaf = 0
    if (dragging.value) draft.value = fracFromX(pendingX)
  })
}
async function up(e: PointerEvent) {
  const el = track.value
  if (!el) return
  el.removeEventListener('pointermove', move)
  el.removeEventListener('pointerup', up)
  el.removeEventListener('pointercancel', up)
  if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0 }
  const idx = Math.round(fracFromX(e.clientX) * (THINK_DRAG_LEVELS.length - 1))
  dragging.value = false
  draft.value = -1
  trackRect = null
  // 松手吸附：dragging 变 false → shownFrac 退回档位分数，CSS transition 接管做归位动画
  await commit(THINK_DRAG_LEVELS[Math.min(Math.max(idx, 0), THINK_DRAG_LEVELS.length - 1)] || 'high')
}
async function commit(lv: string) {
  if (lv === level.value) return
  const { provider, model } = activeModel()
  if (!provider || !model) {
    toast('先在「模型」里选好模型再设置思考强度')
    return
  }
  pend.value = lv
  try {
    await saveModelMeta(provider, model, { thinking: lv })
  } catch (e: any) {
    toast(e?.message || '保存失败，稍后再试')
  } finally {
    pend.value = ''
  }
}
/** ∞：独立切换持续档（再点退回「高」） */
function togglePersistent() {
  void commit(isPersistent.value ? 'high' : 'persistent')
}
/** ↺：重置回自动（跟随模型默认） */
function resetAuto() {
  void commit('auto')
}
function onTrackKey(e: KeyboardEvent) {
  let next = ''
  const cur = THINK_DRAG_LEVELS.indexOf(displayLevel.value as (typeof THINK_DRAG_LEVELS)[number])
  if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = THINK_DRAG_LEVELS[Math.min(cur + 1, THINK_DRAG_LEVELS.length - 1)] || 'low'
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = cur <= 0 ? 'off' : THINK_DRAG_LEVELS[cur - 1] || 'off'
  else if (e.key === 'Home') next = 'low'
  else if (e.key === 'End') next = 'xhigh'
  if (!next) return
  e.preventDefault()
  void commit(next)
}
const modelLabel = computed(() => activeModel().model || '')

/* ---------------- 粒子层（canvas）：紫色调星光微粒在填充区里向左漂移 ----------------
   用 canvas 而不用 DOM 粒子：每帧只重画一块 30px 高的小画布，
   不碰 DOM、不触发 layout/paint，拖动时照样丝滑。 */
const fx = ref<HTMLCanvasElement | null>(null)
let fxRaf = 0
let fxLast = 0
type P = { x: number; y: number; r: number; vx: number; ph: number; star: boolean; tint: string }
let parts: P[] = []
const TINTS_BLUE = ['255,255,255', '190,220,255', '150,195,255', '220,238,255']
const TINTS_PURPLE = ['255,255,255', '216,200,255', '188,160,255', '236,214,255']

function fxSpawn(w: number, h: number, atRight = false): P {
  return {
    x: atRight ? w + 6 : Math.random() * w,
    y: 4 + Math.random() * Math.max(4, h - 8),
    r: 0.8 + Math.random() * 1.5,
    vx: -(8 + Math.random() * 14),
    ph: Math.random() * Math.PI * 2,
    star: Math.random() < 0.35,
    tint: (isPersistent.value ? TINTS_PURPLE : TINTS_BLUE)[(Math.random() * 4) | 0],
  }
}
function fxLoop(t: number) {
  fxRaf = requestAnimationFrame(fxLoop)
  const c = fx.value
  if (!c) return
  const dt = Math.min(0.05, (t - fxLast) / 1000 || 0.016)
  fxLast = t
  const ctx = c.getContext('2d')
  if (!ctx) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const w = c.clientWidth
  const h = c.clientHeight
  if (!w || !h) return
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr)
    c.height = Math.round(h * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  if (displayLevel.value === 'off') return
  // 档位越高：粒子越多、漂得越快（思考的「浓度」）；持续档满槽加量
  const speed = isPersistent.value ? 1.8 : dragIdx.value >= 4 ? 1.6 : dragIdx.value >= 3 ? 1.3 : 1
  const target = isPersistent.value ? 20 : dragIdx.value >= 3 ? 14 : dragIdx.value >= 2 ? 10 : 7
  while (parts.length < target) parts.push(fxSpawn(w, h))
  if (parts.length > target) parts.length = target
  for (const p of parts) {
    p.x += p.vx * speed * dt
    p.ph += dt * 3
    if (p.x < -6) Object.assign(p, fxSpawn(w, h, true))
    const a = 0.22 + 0.55 * (0.5 + 0.5 * Math.sin(p.ph))
    ctx.fillStyle = `rgba(${p.tint},${a.toFixed(3)})`
    if (p.star) {
      // 四角星（sparkle 简化形）
      const s = p.r * 2.2
      ctx.beginPath()
      ctx.moveTo(p.x, p.y - s)
      ctx.quadraticCurveTo(p.x, p.y, p.x + s, p.y)
      ctx.quadraticCurveTo(p.x, p.y, p.x, p.y + s)
      ctx.quadraticCurveTo(p.x, p.y, p.x - s, p.y)
      ctx.quadraticCurveTo(p.x, p.y, p.x, p.y - s)
      ctx.fill()
    } else {
      ctx.beginPath()
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2)
      ctx.fill()
    }
  }
}
onMounted(() => {
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    fxRaf = requestAnimationFrame(fxLoop)
  }
})
onUnmounted(() => cancelAnimationFrame(fxRaf))
</script>

<template>
  <div class="ts-root" :class="{ persistent: isPersistent }">
    <div class="ts-head">
      <button
        type="button"
        class="ts-off"
        :class="{ on: displayLevel === 'off' }"
        :title="t('关闭当前模型思考（DeepSeek 映射为 reasoning_effort=none，千问/GLM 映射为 enable_thinking=false）；只记在当前模型上，再点一次恢复自动')"
        @click="commit(displayLevel === 'off' ? 'auto' : 'off')"
      >{{ t('think.off') }}</button>
      <div class="ts-head-center">
        <span class="ts-t">{{ displayLabel }}</span>
        <span class="ts-model" :title="modelLabel">{{ modelLabel }} ›</span>
      </div>
      <button type="button" class="ts-reset" :title="t('重置回自动')" @click="resetAuto">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /></svg>
      </button>
    </div>
    <div class="ts-track-row">
      <div
        ref="track"
        class="ts-track"
        :class="['lv-' + (isPersistent ? 'persistent' : displayLevel), { dragging }]"
        role="slider"
        tabindex="0"
        :aria-label="t('思考强度')"
        :aria-valuenow="isPersistent ? THINK_DRAG_LEVELS.length : dragIdx + 1"
        :aria-valuetext="displayLabel"
        @keydown="onTrackKey"
        @pointerdown="down"
        @pointermove="move"
        @pointerup="up"
        @pointercancel="up"
      >
        <div class="ts-fill" :style="{ width: isPersistent ? '100%' : shownLeft }">
          <i class="fl f1"></i>
          <canvas ref="fx" class="ts-fx"></canvas>
        </div>
        <div class="ts-dots">
          <i v-for="(_, i) in THINK_DRAG_LEVELS" :key="i" :style="{ left: stopLeft(i) }"></i>
        </div>
        <div class="ts-knob" :style="{ left: shownLeft }"></div>
      </div>
      <button
        type="button"
        class="ts-inf"
        :class="{ on: isPersistent }"
        :title="t('think.hint.persistent')"
        @click="togglePersistent"
      >∞</button>
    </div>
  </div>
</template>

<style scoped>
.ts-root {
  padding: 14px 16px 15px;
}
/* 持续档：整卡染一层极淡紫晕 */
.ts-root.persistent {
  background: radial-gradient(120% 90% at 50% 0%, rgba(150, 110, 255, 0.1), transparent 70%);
}
.ts-head {
  position: relative;
  display: flex;
  justify-content: center;
  min-height: 39px;
}
.ts-head-center {
  display: flex;
  flex-direction: column;
  align-items: center;
  min-width: 0;
  max-width: 100%;
  padding: 0 44px;
}
.ts-t {
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  /* 蓝彩渐变流动字（普通档，Codex High 同款蓝） */
  background: linear-gradient(90deg, #5ea4ff, #a8d0ff, #5ea4ff);
  background-size: 200% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: tstextflow 4s linear infinite;
}
/* 持续档：紫彩 */
.ts-root.persistent .ts-t {
  background: linear-gradient(90deg, #9a7bff, #d0b0ff, #9a7bff);
  background-size: 200% 100%;
  -webkit-background-clip: text;
  background-clip: text;
}
.ts-model {
  max-width: 100%;
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--txt-faint);
  cursor: default;
}
.ts-off {
  position: absolute;
  left: 0;
  top: 1px;
  height: 22px;
  padding: 0 9px;
  border: 1px solid rgba(var(--w-rgb), 0.15);
  border-radius: 999px;
  background: transparent;
  color: var(--txt-faint);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
}
.ts-off:hover { color: var(--txt); background: rgba(var(--w-rgb), 0.08); }
.ts-off.on {
  background: rgba(59, 130, 246, 0.14);
  border-color: rgba(59, 130, 246, 0.38);
  color: #4da3ff;
  font-weight: 600;
}
.ts-reset {
  position: absolute;
  right: -2px;
  top: 0;
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--txt-faint);
  cursor: pointer;
}
.ts-reset:hover {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
@keyframes tstextflow {
  from { background-position: 0% 0; }
  to { background-position: -200% 0; }
}
.ts-track-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 13px;
}
.ts-track {
  position: relative;
  flex: 1;
  height: 28px;
  border-radius: 14px;
  touch-action: none;
  cursor: pointer;
  user-select: none;
  background: #191b22;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.07);
}
.ts-track:focus-visible {
  outline: 2px solid rgba(94, 164, 255, 0.65);
  outline-offset: 3px;
}
.ts-fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 14px;
  overflow: hidden;
  transition: width var(--dur-3) var(--ease-out), opacity var(--dur-2) var(--ease-out);
  box-shadow: inset 0 0 8px rgba(255, 255, 255, 0.16);
}
/* 流动层：紫→粉紫渐变，200% 宽无缝循环缓慢流动 */
.ts-fill .fl {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 200%;
  pointer-events: none;
  will-change: transform;
}
.ts-fill .f1 {
  background: linear-gradient(90deg, #2f6bdf 0%, #3f8cff 22%, #5ea4ff 45%, #8cc0ff 62%, #5ea4ff 80%, #2f6bdf 92%, #2f6bdf 100%);
  animation: flmove 6s linear infinite;
}
/* 持续档：整轨紫色满灌 */
.ts-root.persistent .ts-fill .f1 {
  background: linear-gradient(90deg, #6d4de0 0%, #8f6bff 22%, #b48cff 45%, #d9a7ff 62%, #b48cff 80%, #6d4de0 92%, #6d4de0 100%);
}
@keyframes flmove {
  from { transform: translateX(0); }
  to { transform: translateX(-50%); }
}
.ts-fill::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 45%;
  background: linear-gradient(
    100deg,
    rgba(255, 255, 255, 0) 0%,
    rgba(255, 255, 255, 0.22) 42%,
    rgba(255, 255, 255, 0.5) 50%,
    rgba(255, 255, 255, 0.22) 58%,
    rgba(255, 255, 255, 0) 100%
  );
  transform: translateX(-160%) skewX(-16deg);
  animation: tsshine 2.2s linear infinite;
  pointer-events: none;
  will-change: transform;
}
.ts-track.lv-off .ts-fill::after {
  content: none;
}
@keyframes tsshine {
  0% { transform: translateX(-160%) skewX(-16deg); }
  100% { transform: translateX(320%) skewX(-16deg); }
}
/* 档位配色：开着的档位统一紫色流光（不跳色），仅「关」= 灰 */
.ts-track.lv-off .ts-fill {
  opacity: 0;
}
.ts-track.lv-off .ts-fill .fl {
  display: none;
}
/* 粒子画布：铺满填充层，随填充宽度被裁剪；不参与布局，纯绘制 */
.ts-fx {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.ts-dots {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.ts-dots i {
  position: absolute;
  top: 50%;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.3);
  transform: translate(-50%, -50%);
}
.ts-knob {
  position: absolute;
  z-index: 2;
  top: 50%;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: #fff;
  /* 旋钮辉光：柔和蓝晕 */
  box-shadow:
    0 2px 8px rgba(0, 0, 0, 0.38),
    0 0 0 1px rgba(0, 0, 0, 0.05),
    0 0 12px 2px rgba(110, 165, 255, 0.4);
  transform: translate(-50%, -50%);
  transition: left var(--dur-3) var(--ease-out);
  pointer-events: none;
}
/* 最高档：旋钮呼吸脉动（「活着」的感觉）；拖动中暂停——box-shadow 逐帧动画是拖动卡顿的另一主因 */
.ts-track.lv-xhigh .ts-knob {
  animation: tsknobpulse 1.8s ease-in-out infinite;
}
.ts-track.dragging .ts-knob {
  animation: none;
}
@keyframes tsknobpulse {
  0%, 100% {
    box-shadow:
      0 2px 8px rgba(0, 0, 0, 0.45),
      0 0 0 1px rgba(0, 0, 0, 0.06),
      0 0 10px 2px rgba(110, 165, 255, 0.45);
  }
  50% {
    box-shadow:
      0 2px 8px rgba(0, 0, 0, 0.45),
      0 0 0 1px rgba(0, 0, 0, 0.06),
      0 0 20px 6px rgba(140, 185, 255, 0.6);
  }
}
.ts-track.dragging .ts-knob,
.ts-track.dragging .ts-fill {
  transition: none;
}
/* ∞ 持续档按钮：独立于拖轨道，点按切换 */
.ts-inf {
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  border: 1px solid rgba(var(--w-rgb), 0.12);
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  transition:
    border-color var(--dur-1) var(--ease-out),
    color var(--dur-1) var(--ease-out),
    background var(--dur-1) var(--ease-out),
    box-shadow var(--dur-2) var(--ease-out);
}
.ts-inf:hover {
  border-color: #9a7bff;
  color: #c9b0ff;
}
.ts-inf.on {
  background: linear-gradient(135deg, #7a55f0, #b07cff);
  border-color: transparent;
  color: #fff;
  box-shadow: 0 0 14px rgba(150, 110, 255, 0.45);
}
</style>
