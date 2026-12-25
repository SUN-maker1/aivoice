<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { t } from '../lib/i18n'

/** 输入框右上角几何 AI 星灵桌宠：非动物形象，以 Gemini 四芒星 / Claude 星芒这类几何符号为原型的像素小精灵 */
type PetMood = 'idle' | 'curious' | 'thinking' | 'working' | 'happy' | 'celebrate' | 'love' | 'sleepy'
type StarVariant = 'star4' | 'burst8'
type StarTone = 'gemini' | 'claude'

const props = withDefaults(
  defineProps<{
    streaming?: boolean
    text?: string
    variant?: StarVariant
    tone?: StarTone
    previewMood?: PetMood | ''
  }>(),
  { streaming: false, text: '', variant: 'star4', tone: 'gemini', previewMood: '' },
)

const LS_KEY = 'aivoice.starPet'
let saved = '1'
try { saved = localStorage.getItem(LS_KEY) || '1' } catch { /* ignore */ }
const visible = ref(saved !== '0')

const overrideMood = ref<PetMood | null>(null)
const bubbleText = ref('')
const lookDx = ref(0)
let moodTimer: ReturnType<typeof setTimeout> | undefined
let bubbleTimer: ReturnType<typeof setTimeout> | undefined
let sleepTimer: ReturnType<typeof setTimeout> | undefined
const isSleepy = ref(false)
let lastPokeAt = 0
let lastBubbleAt = 0
let pokeIdx = 0

function resetSleepClock() {
  isSleepy.value = false
  clearTimeout(sleepTimer)
  sleepTimer = setTimeout(() => { if (!props.streaming) isSleepy.value = true }, 80_000)
}
resetSleepClock()

function setTempMood(m: PetMood, ms: number) {
  clearTimeout(moodTimer)
  overrideMood.value = m
  moodTimer = setTimeout(() => { overrideMood.value = null }, ms)
}
function say(text: string, ms = 2100) {
  clearTimeout(bubbleTimer)
  bubbleText.value = text
  bubbleTimer = setTimeout(() => { bubbleText.value = '' }, ms)
}
function sayOccasionally(text: string, chance: number) {
  const now = Date.now()
  if (now - lastBubbleAt < 9000) return
  if (Math.random() > chance) return
  lastBubbleAt = now
  say(text, 2000)
}

const mood = computed<PetMood>(() => (props.previewMood as PetMood) || overrideMood.value || (props.streaming ? 'working' : isSleepy.value ? 'sleepy' : 'idle'))

const blinking = ref(false)
let blinkTimeout: ReturnType<typeof setTimeout> | undefined
function scheduleBlink() {
  blinkTimeout = setTimeout(() => {
    blinking.value = true
    setTimeout(() => { blinking.value = false; scheduleBlink() }, 150)
  }, 2800 + Math.random() * 2600)
}
scheduleBlink()

const rootEl = ref<HTMLElement | null>(null)
function onPointerMove(e: PointerEvent) {
  const el = rootEl.value
  if (!el) return
  const r = el.getBoundingClientRect()
  const cx = r.left + r.width / 2
  lookDx.value = Math.abs(e.clientX - cx) < 20 ? 0 : e.clientX > cx ? 1 : -1
}
onMounted(() => window.addEventListener('pointermove', onPointerMove, { passive: true }))

/* 几何星形像素剪影：四芒星（内凹四角星）与八芒星团（8 向圆角星爆） */
type Cell = { x: number; y: number; c: string }
const THEMES: Record<StarTone, { outline: string; bands: string[]; eye: string; spark: string; accent: string }> = {
  gemini: {
    outline: '#1e2356',
    bands: ['#69d2ff', '#4ea4ff', '#5d86ff', '#7371ff', '#8b67f2', '#a66ae8'],
    eye: '#f4fcff',
    spark: '#d9f7ff',
    accent: '#6ee7ff',
  },
  claude: {
    outline: '#4c221a',
    bands: ['#ffb37e', '#ff9766', '#fb8158', '#f26d49', '#e65c3d', '#d84f33'],
    eye: '#fffaf3',
    spark: '#ffe6c7',
    accent: '#ffd166',
  },
}

const cells = computed<Cell[]>(() => {
  const t = THEMES[props.tone]
  const inner = new Map<string, string>()
  const C = 13 // 27×27 网格中心
  const S = 27
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const dx = Math.abs(x - C)
      const dy = Math.abs(y - C)
      let inside = false
      if (props.variant === 'star4') {
        // 内凹四芒星：(|dx|/L)^p + (|dy|/L)^p <= 1
        const p = 0.64
        const L = 12.8
        inside = Math.pow(dx / L, p) + Math.pow(dy / L, p) <= 1.02
      } else {
        // 八芒星团：8 个圆角放射瓣
        const dxr = x - C
        const dyr = y - C
        const r = Math.hypot(dxr, dyr)
        const theta = Math.atan2(dyr, dxr)
        const rMax = 6.4 + 5.6 * Math.pow(Math.abs(Math.cos(4 * theta)), 1.3)
        inside = r <= rMax
      }
      if (inside) {
        // 斜向蓝→紫渐变，离散 6 色阶像素风
        const proj = Math.max(0, Math.min(1, (x - y + 22) / 44))
        const band = Math.min(t.bands.length - 1, Math.floor(proj * t.bands.length))
        inner.set(`${x},${y}`, t.bands[band])
      }
    }
  }

  // 顶部与左上内高光点（晶体切面感）
  const shadeCell = (x: number, y: number, col: string) => { if (inner.has(`${x},${y}`)) inner.set(`${x},${y}`, col) }
  if (props.variant === 'star4') {
    shadeCell(12, 4, t.bands[0]); shadeCell(12, 5, t.bands[0]); shadeCell(11, 6, t.bands[0])
    shadeCell(6, 12, t.bands[0]); shadeCell(7, 12, t.bands[0])
  } else {
    shadeCell(12, 3, t.bands[0]); shadeCell(13, 3, t.bands[0]); shadeCell(7, 11, t.bands[0])
  }

  // 极简几何发光眼（无鼻/嘴/动物特征，眼睛形态表达全部情绪）
  const ox = lookDx.value
  const place = (x: number, y: number, c: string) => { inner.set(`${x},${y}`, c) }
  const m = mood.value
  const eyeOpen = (lx: number) => {
    for (let dx = 0; dx < 2; dx++) for (let dy = 0; dy < 3; dy++) place(lx + dx + ox, 11 + dy, t.eye)
  }
  const eyeHappy = (lx: number) => {
    place(lx, 13, t.eye); place(lx + 1, 12, t.eye); place(lx + 2, 13, t.eye)
  }
  const eyeSpark = (lx: number) => {
    // 3x3 十字星芒眼（摸头/庆祝时的几何闪光眼，两只之间留足间距）
    place(lx + 1, 10, t.accent)
    place(lx, 11, t.accent); place(lx + 1, 11, '#ffffff'); place(lx + 2, 11, t.accent)
    place(lx + 1, 12, t.accent)
  }
  const eyeDot = (lx: number) => {
    place(lx, 11, t.eye); place(lx + 1, 11, t.eye); place(lx, 12, t.eye); place(lx + 1, 12, t.eye)
  }

  if (m === 'love' || m === 'celebrate') {
    eyeSpark(10); eyeSpark(15)
  } else if (m === 'happy') {
    eyeHappy(10); eyeHappy(15)
  } else if (m === 'sleepy') {
    place(10, 13, t.eye); place(11, 13, t.eye); place(16, 13, t.eye); place(17, 13, t.eye)
  } else if (m === 'thinking' || m === 'working') {
    eyeDot(10); eyeDot(15)
  } else {
    const openKind = m === 'curious' ? 'open' : blinking.value ? 'blink' : 'open'
    if (openKind === 'blink') {
      place(10, 13, t.eye); place(11, 13, t.eye); place(16, 13, t.eye); place(17, 13, t.eye)
    } else {
      eyeOpen(10); eyeOpen(15)
    }
  }

  // 自动 1px 外描边（先描边后内部，8 邻域外扩后仅保留与内部正交相邻的像素让轮廓利落）
  const outline: Cell[] = []
  const outSet = new Set<string>()
  inner.forEach((_v, k) => {
    const [x, y] = k.split(',').map(Number)
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const nx = x + dx
      const ny = y + dy
      if (nx < 0 || ny < 0 || nx >= S || ny >= S) continue
      const nk = `${nx},${ny}`
      if (!inner.has(nk) && !outSet.has(nk)) {
        outSet.add(nk)
        outline.push({ x: nx, y: ny, c: t.outline })
      }
    }
  })
  const cleanOutline = outline.filter((o) => inner.has(`${o.x - 1},${o.y}`) || inner.has(`${o.x + 1},${o.y}`) || inner.has(`${o.x},${o.y - 1}`) || inner.has(`${o.x},${o.y + 1}`))
  const innerCells: Cell[] = []
  inner.forEach((c, k) => { const [x, y] = k.split(',').map(Number); innerCells.push({ x, y, c }) })
  return [...cleanOutline, ...innerCells]
})

const burst = ref(0)

function onPoke() {
  resetSleepClock()
  burst.value++
  const now = Date.now()
  if (now - lastPokeAt < 320) {
    setTempMood('celebrate', 1800)
    say(t('buddy.done'), 1800)
  } else {
    setTempMood('happy', 1100)
    pokeIdx++
    say(pokeIdx % 2 ? t('buddy.poke1') : t('buddy.poke2'), 1700)
  }
  lastPokeAt = now
}
function onPet() {
  resetSleepClock()
  setTempMood('love', 2200)
  say(t('buddy.pet'), 2100)
}

const pressed = ref(false)
let pressTimer: ReturnType<typeof setTimeout> | undefined
let longFired = false
function onDown(e: PointerEvent) {
  pressed.value = true
  longFired = false
  e.currentTarget && (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  clearTimeout(pressTimer)
  pressTimer = setTimeout(() => { longFired = true; onPet() }, 520)
}
function onUp() {
  pressed.value = false
  clearTimeout(pressTimer)
  if (!longFired) onPoke()
}

watch(() => props.streaming, (now, before) => {
  resetSleepClock()
  if (now && !before) sayOccasionally(t('buddy.working'), 0.55)
  else if (!now && before) { setTempMood('celebrate', 2200); say(t('buddy.done'), 2200) }
})
watch(() => props.text, (now, before) => {
  resetSleepClock()
  if (now.length === 1 && !before) {
    setTempMood('curious', 900)
    sayOccasionally(t('buddy.typing'), 0.25)
  }
})

function hideBuddy(ev: Event) {
  ev.stopPropagation()
  clearTimeout(pressTimer)
  visible.value = false
  try { localStorage.setItem(LS_KEY, '0') } catch { /* ignore */ }
}

onBeforeUnmount(() => {
  window.removeEventListener('pointermove', onPointerMove)
  clearTimeout(blinkTimeout)
  clearTimeout(moodTimer)
  clearTimeout(bubbleTimer)
  clearTimeout(sleepTimer)
  clearTimeout(pressTimer)
})
</script>

<template>
  <div v-if="visible" ref="rootEl" class="sp-root" :class="[mood, { pressed, streaming }]">
    <Transition name="sp-pop">
      <div v-if="bubbleText" class="sp-bubble">{{ bubbleText }}</div>
    </Transition>
    <div class="sp-hit" :title="t('buddy.tip')" @pointerdown="onDown" @pointerup="onUp" @pointercancel="pressed = false" @contextmenu.prevent>
      <!-- 几何卫星环（生成中慢速转动的两颗小星点，纯几何装饰） -->
      <span v-if="mood === 'working' || mood === 'thinking'" class="sp-orbit" aria-hidden="true"><i></i><i></i></span>
      <svg class="sp-svg" viewBox="0 0 27 27" width="52" height="52" shape-rendering="crispEdges" aria-hidden="true">
        <rect v-for="(c, i) in cells" :key="i" :x="c.x" :y="c.y" width="1" height="1" :fill="c.c" />
      </svg>
      <span v-if="mood === 'love' || mood === 'celebrate'" class="sp-sparks" aria-hidden="true">+ ✦ +</span>
      <span v-if="mood === 'sleepy'" class="sp-zzz" aria-hidden="true">z</span>
      <span v-if="burst" :key="burst" class="sp-burst" aria-hidden="true">✦ + ✦</span>
    </div>
    <button type="button" class="sp-close" :title="t('取消')" aria-label="hide pet" @click.stop="hideBuddy" @pointerdown.stop>
      <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
    </button>
  </div>
</template>

<style scoped>
.sp-root {
  position: absolute;
  right: 22px;
  bottom: calc(100% - 8px);
  width: 54px;
  height: 54px;
  z-index: 6;
  pointer-events: none;
}
.sp-hit {
  position: absolute;
  left: 0;
  bottom: 0;
  width: 54px;
  height: 54px;
  pointer-events: auto;
  cursor: pointer;
  user-select: none;
  touch-action: none;
  animation: sp-float 3.8s ease-in-out infinite;
}
.sp-svg {
  display: block;
  filter: drop-shadow(0 0 10px rgba(93, 134, 255, 0.38)) drop-shadow(0 3px 6px rgba(0, 0, 0, 0.28));
}
.sp-root.working .sp-hit {
  animation: sp-breathe 1.4s ease-in-out infinite;
}
.sp-root.celebrate .sp-hit {
  animation: sp-hop 0.65s cubic-bezier(0.3, 0.9, 0.3, 1) infinite;
}
.sp-root.happy .sp-hit {
  animation: sp-hop 0.85s cubic-bezier(0.3, 0.9, 0.3, 1) 2;
}
.sp-root.pressed .sp-hit {
  transform: scale(0.94);
}
.sp-orbit {
  position: absolute;
  inset: -5px;
  pointer-events: none;
  animation: sp-spin 3.2s linear infinite;
}
.sp-orbit i {
  position: absolute;
  left: 50%;
  top: 0;
  width: 4px;
  height: 4px;
  margin-left: -2px;
  background: #9df4ff;
  border-radius: 1px;
  box-shadow: 0 0 6px rgba(110, 231, 255, 0.8);
}
.sp-orbit i:nth-child(2) {
  top: auto;
  bottom: 0;
}
.sp-sparks,
.sp-burst,
.sp-zzz {
  position: absolute;
  top: -8px;
  left: 50%;
  transform: translateX(-50%);
  white-space: nowrap;
  pointer-events: none;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 1px;
}
.sp-sparks { color: #9df4ff; animation: sp-twinkle 1.4s ease-in-out infinite; }
.sp-burst { color: #ffd166; animation: sp-burst-out 0.9s ease-out both; }
.sp-zzz { color: #8fd8ff; left: 68%; animation: sp-twinkle 2.4s ease-in-out infinite; }
.sp-bubble {
  position: absolute;
  bottom: calc(100% - 2px);
  left: 50%;
  transform: translateX(-50%);
  max-width: 210px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 4px 10px;
  border-radius: 10px;
  background: rgba(20, 24, 42, 0.95);
  border: 1px solid rgba(110, 231, 255, 0.32);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.26);
  color: #e8f8ff;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.4;
  pointer-events: none;
  z-index: 10;
}
.sp-bubble::after {
  content: '';
  position: absolute;
  left: 50%;
  bottom: -5px;
  margin-left: -4.5px;
  width: 8px;
  height: 8px;
  transform: rotate(45deg);
  background: rgba(20, 24, 42, 0.95);
  border-right: 1px solid rgba(110, 231, 255, 0.32);
  border-bottom: 1px solid rgba(110, 231, 255, 0.32);
}
[data-theme='light'] .sp-bubble {
  background: rgba(248, 251, 255, 0.98);
  color: #24336e;
  border-color: rgba(93, 134, 255, 0.38);
}
[data-theme='light'] .sp-bubble::after {
  background: #f8fbff;
  border-right-color: rgba(93, 134, 255, 0.38);
  border-bottom-color: rgba(93, 134, 255, 0.38);
}
.sp-close {
  position: absolute;
  top: -2px;
  right: -3px;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.2);
  background: rgba(24, 28, 48, 0.88);
  color: #e5e8f2;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.2s ease;
  pointer-events: auto;
}
.sp-root:hover .sp-close { opacity: 0.88; }
.sp-pop-enter-active,
.sp-pop-leave-active {
  transition: opacity 0.22s ease, transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
}
.sp-pop-enter-from,
.sp-pop-leave-to {
  opacity: 0;
  transform: translate(-50%, 5px) scale(0.94);
}
@keyframes sp-float {
  0%, 100% { transform: translateY(0) rotate(-4deg); }
  50% { transform: translateY(-3px) rotate(4deg); }
}
@keyframes sp-breathe {
  0%, 100% { transform: scale(1) rotate(-3deg); }
  50% { transform: scale(1.07) rotate(3deg); }
}
@keyframes sp-hop {
  0%, 100% { transform: translateY(0) scale(1); }
  40% { transform: translateY(-8px) rotate(10deg) scale(1.06); }
  75% { transform: translateY(0) scale(0.96); }
}
@keyframes sp-spin {
  to { transform: rotate(360deg); }
}
@keyframes sp-twinkle {
  0%, 100% { opacity: 0.5; transform: translate(-50%, 0) scale(0.9); }
  50% { opacity: 1; transform: translate(-50%, -3px) scale(1.08); }
}
@keyframes sp-burst-out {
  0% { opacity: 1; transform: translate(-50%, 4px) scale(0.7); }
  100% { opacity: 0; transform: translate(-50%, -16px) scale(1.2); }
}
@media (prefers-reduced-motion: reduce) {
  .sp-hit, .sp-orbit, .sp-sparks, .sp-zzz { animation: none !important; }
}
</style>
