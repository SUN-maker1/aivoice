<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

/** 表情种类（原全局情绪总线已拆，类型就地定义；目前只有「工作中」指示条在用） */
export type MascotMood =
  | 'idle' | 'curious' | 'thinking' | 'working' | 'listening' | 'speaking'
  | 'happy' | 'celebrate' | 'sad' | 'error' | 'sleepy' | 'love' | 'surprised' | 'wink'

/**
 * SCODE 小助手 2.0：球形机器人头（NOMI / Kimi Code 的调性）。
 *
 * 表情（14 种）：
 *   idle       发呆：眨眼、轻微呼吸、偶尔四处张望
 *   curious    好奇：歪头、眼睛睁大、飘一个问号（悬停）
 *   thinking   思考：眼睛缩成小点脉冲 + 省略号（打字 / 等模型）
 *   working    干活：眼睛左右扫、天线转圈、面罩扫光（跑工具）
 *   listening  聆听：面罩变青、声波涟漪、天线急促呼吸（录音）
 *   speaking   说话：面罩底部声波条、眼睛微动（TTS 播报）
 *   happy      开心：眯眼笑 + 蹦一下
 *   celebrate  庆祝：星星眼 + 撒彩带 + 连蹦（任务完成）
 *   sad        失落：眼睛下垂 + 一滴眼泪
 *   error      出错：X 眼 + 面罩泛红 + 抖动
 *   sleepy     犯困：眼睛眯成线 + 飘 z
 *   love       被摸：爱心眼 + 脸红 + 冒心（长按抚摸）
 *   surprised  惊讶：眼睛放大 + 感叹号（需要你确认）
 *   wink       眨眼卖萌：单眼一闭
 *
 * 交互：单击 poke、双击撒星星、长按 pet、拖拽（draggable 时向父级发 grab/move/release）。
 * 纯 SVG + CSS，无外部资源；跟随指针用 rAF 节流。
 */
const props = withDefaults(
  defineProps<{
    size?: number
    state?: MascotMood
    follow?: boolean
    /** 0~1 的语音电平，驱动聆听涟漪与说话声波 */
    level?: number
    interactive?: boolean
    /** true 时按下拖动会把位移抛给父级（悬浮宠物用） */
    draggable?: boolean
  }>(),
  { size: 64, state: 'idle', follow: true, level: 0, interactive: true, draggable: false },
)

const emit = defineEmits<{
  (e: 'poke'): void
  (e: 'pet'): void
  (e: 'grab'): void
  (e: 'move', dx: number, dy: number): void
  (e: 'release'): void
}>()

const root = ref<HTMLElement | null>(null)
const hovered = ref(false)
const petting = ref(false)
const pressed = ref(false)
const burst = ref(0)
const look = ref({ x: 0, y: 0 })
const glance = ref({ x: 0, y: 0 })

let raf = 0
let px = 0
let py = 0
let glanceTimer: ReturnType<typeof setInterval> | undefined
let petTimer: ReturnType<typeof setTimeout> | undefined
let pressTimer: ReturnType<typeof setTimeout> | undefined
let downX = 0
let downY = 0
let moved = false
let longFired = false
let lastClickAt = 0

/** 悬停只在发呆时切「好奇」，别盖住思考/干活/出错这些真实状态 */
const shown = computed<MascotMood>(() => (props.state === 'idle' && hovered.value ? 'curious' : props.state))

/** 眼睛最终的偏移：跟指针 + 发呆时随机张望 */
const eyeOffset = computed(() => {
  const x = Math.max(-1, Math.min(1, look.value.x + glance.value.x))
  const y = Math.max(-1, Math.min(1, look.value.y + glance.value.y))
  return { x, y }
})
const pupilStyle = computed(() => ({
  transform: `translate(${(eyeOffset.value.x * 2.6).toFixed(2)}px, ${(eyeOffset.value.y * 2).toFixed(2)}px)`,
}))

function apply() {
  raf = 0
  const el = root.value
  if (!el) return
  const r = el.getBoundingClientRect()
  if (!r.width) return
  const cx = r.left + r.width / 2
  const cy = r.top + r.height * 0.48
  const dx = Math.max(-1, Math.min(1, (px - cx) / 300))
  const dy = Math.max(-1, Math.min(1, (py - cy) / 300))
  look.value = { x: dx, y: dy }
}
function onMove(e: PointerEvent) {
  if (!props.follow) return
  px = e.clientX
  py = e.clientY
  if (!raf) raf = requestAnimationFrame(apply)
}

/* 发呆时会自己四处看看：每隔几秒挑一个方向瞟一眼，再回正 */
function scheduleGlance() {
  clearInterval(glanceTimer)
  glanceTimer = setInterval(() => {
    if (props.state !== 'idle' || hovered.value) {
      glance.value = { x: 0, y: 0 }
      return
    }
    glance.value = { x: (Math.random() * 2 - 1) * 0.75, y: (Math.random() * 2 - 1) * 0.5 }
    setTimeout(() => (glance.value = { x: 0, y: 0 }), 1100 + Math.random() * 700)
  }, 3800 + Math.random() * 1800)
}

onMounted(() => {
  window.addEventListener('pointermove', onMove, { passive: true })
  scheduleGlance()
})
onBeforeUnmount(() => {
  window.removeEventListener('pointermove', onMove)
  if (raf) cancelAnimationFrame(raf)
  clearInterval(glanceTimer)
  clearTimeout(petTimer)
  clearTimeout(pressTimer)
})

function onDown(e: PointerEvent) {
  if (!props.interactive) return
  pressed.value = true
  moved = false
  longFired = false
  downX = e.clientX
  downY = e.clientY
  if (props.draggable) {
    root.value?.setPointerCapture?.(e.pointerId)
    emit('grab')
  }
  clearTimeout(pressTimer)
  pressTimer = setTimeout(() => {
    longFired = true
    petting.value = true
    emit('pet')
    clearTimeout(petTimer)
    petTimer = setTimeout(() => (petting.value = false), 1600)
  }, 520)
}

function onPointerMove(e: PointerEvent) {
  if (!pressed.value) return
  const dx = e.clientX - downX
  const dy = e.clientY - downY
  if (!moved && Math.hypot(dx, dy) > 5) {
    moved = true
    clearTimeout(pressTimer)
  }
  if (props.draggable && moved) emit('move', dx, dy)
}

function onUp(e: PointerEvent) {
  if (!pressed.value) return
  pressed.value = false
  clearTimeout(pressTimer)
  if (props.draggable) {
    root.value?.releasePointerCapture?.(e.pointerId)
    emit('release')
  }
  if (longFired || moved) return
  const now = Date.now()
  if (now - lastClickAt < 300) burst.value++
  emit('poke')
  lastClickAt = now
}

/* 双击撒星星：8 颗小光点沿不同方向散开 */
const sparks = [
  { tx: -28, ty: -24, d: 0, r: 2.2 },
  { tx: -38, ty: 2, d: 40, r: 1.7 },
  { tx: -20, ty: 28, d: 80, r: 2.6 },
  { tx: 26, ty: 26, d: 30, r: 2.1 },
  { tx: 38, ty: -4, d: 70, r: 1.6 },
  { tx: 18, ty: -32, d: 10, r: 2.5 },
  { tx: -6, ty: -38, d: 55, r: 1.8 },
  { tx: 8, ty: 36, d: 95, r: 1.9 },
]

/** 庆祝彩带 */
const confetti = [
  { tx: -34, ty: -30, c: '#ffd166', d: 0 },
  { tx: -20, ty: -42, c: '#8b5cf6', d: 40 },
  { tx: 0, ty: -46, c: '#9df4ff', d: 20 },
  { tx: 22, ty: -40, c: '#ff9ecd', d: 60 },
  { tx: 36, ty: -26, c: '#7cf0b0', d: 10 },
  { tx: -40, ty: -10, c: '#9df4ff', d: 80 },
  { tx: 42, ty: -8, c: '#ffd166', d: 50 },
  { tx: -28, ty: 8, c: '#ff9ecd', d: 100 },
  { tx: 30, ty: 10, c: '#8b5cf6', d: 70 },
]

/* 同一页面可能同时出现多个吉祥物（欢迎页 + 标题栏 + 悬浮宠物），渐变 id 必须唯一 */
const uid = Math.random().toString(36).slice(2, 8)
const headFill = `url(#m-head-${uid})`
const visorFill = `url(#m-visor-${uid})`
const glowFill = `url(#m-glow-${uid})`
const blushFill = `url(#m-blush-${uid})`

/** 面罩配色随情绪变：青=听、红=错、粉=被摸 */
const visorStops = computed<[string, string, string]>(() => {
  switch (shown.value) {
    case 'listening':
      return ['#052330', '#0a3846', '#0f5266']
    case 'speaking':
      return ['#08182c', '#0f2748', '#163a6a']
    case 'error':
      return ['#2b0a13', '#3f1022', '#5c1733']
    case 'love':
      return ['#280a1f', '#3d1032', '#571944']
    case 'celebrate':
    case 'happy':
      return ['#0a1230', '#132052', '#1e2f72']
    default:
      return ['#0b1228', '#111a3a', '#1d2750']
  }
})
const eyeColor = computed(() => {
  if (shown.value === 'error') return '#ffc2ce'
  if (shown.value === 'love') return '#ffd9ef'
  if (shown.value === 'listening') return '#c8fbff'
  return '#eaf9ff'
})
const rootStyle = computed(() => ({
  width: props.size + 'px',
  height: props.size + 'px',
  '--lvl': Math.max(0, Math.min(1, props.level)).toFixed(3),
}))

const hearts = [
  { x: 24, y: 30, d: 0, s: 0.9 },
  { x: 92, y: 24, d: 520, s: 1.1 },
  { x: 16, y: 62, d: 1000, s: 0.75 },
]
</script>

<template>
  <span
    ref="root"
    class="mascot"
    :class="[shown, { petting, pressed, interactive }]"
    :style="rootStyle"
    role="img"
    :aria-label="t('SCODE 小助手（{state}）', { state: shown })"
    @pointerenter="hovered = true"
    @pointerleave="hovered = false"
    @pointerdown="onDown"
    @pointermove="onPointerMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @contextmenu.prevent
  >
    <svg viewBox="0 0 120 120" width="100%" height="100%">
      <defs>
        <radialGradient :id="`m-head-${uid}`" cx="0.34" cy="0.24" r="0.92">
          <stop offset="0" stop-color="#c3d1ff" />
          <stop offset="0.32" stop-color="#7f97ff" />
          <stop offset="0.68" stop-color="#4d6bfe" />
          <stop offset="1" stop-color="#28339c" />
        </radialGradient>
        <linearGradient :id="`m-visor-${uid}`" x1="60" y1="38" x2="60" y2="78" gradientUnits="userSpaceOnUse">
          <stop offset="0" :stop-color="visorStops[0]" />
          <stop offset="0.6" :stop-color="visorStops[1]" />
          <stop offset="1" :stop-color="visorStops[2]" />
        </linearGradient>
        <radialGradient :id="`m-glow-${uid}`" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stop-color="#93f2ff" stop-opacity="0.7" />
          <stop offset="0.55" stop-color="#6fd8ff" stop-opacity="0.22" />
          <stop offset="1" stop-color="#6fd8ff" stop-opacity="0" />
        </radialGradient>
        <radialGradient :id="`m-blush-${uid}`" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stop-color="#ff9ecd" stop-opacity="0.75" />
          <stop offset="1" stop-color="#ff9ecd" stop-opacity="0" />
        </radialGradient>
      </defs>

      <!-- 地面投影 -->
      <ellipse class="shadow" cx="60" cy="105" rx="23" ry="4.2" fill="#4d6bfe" opacity="0.22" />

      <!-- 聆听 / 说话：从身体扩散的声波（画在头部之前，只露出外圈） -->
      <g v-if="shown === 'listening' || shown === 'speaking'" class="ripples">
        <circle class="rp rp1" cx="60" cy="57" r="44" fill="none" stroke="#7ce9ff" stroke-width="1.5" />
        <circle class="rp rp2" cx="60" cy="57" r="44" fill="none" stroke="#7ce9ff" stroke-width="1.2" />
      </g>

      <!-- 天线小灯 -->
      <g class="antenna">
        <circle cx="94" cy="16" r="12" :fill="glowFill" opacity="0.75" />
        <circle cx="94" cy="16" r="4.4" fill="#9df4ff" />
        <circle cx="92.4" cy="14.4" r="1.3" fill="#fff" opacity="0.9" />
        <circle
          v-if="shown === 'working'"
          class="spin-ring"
          cx="94" cy="16" r="9.5"
          fill="none" stroke="#9df4ff" stroke-width="1.5" stroke-dasharray="3 7" opacity="0.9"
        />
        <circle
          v-if="shown === 'listening'"
          class="pulse-ring"
          cx="94" cy="16" r="7"
          fill="none" stroke="#9df4ff" stroke-width="1.4" opacity="0.8"
        />
      </g>

      <!-- 聆听：左侧两道声波弧线，跟「惊讶」区分开 -->
      <g v-if="shown === 'listening'" class="snd" fill="none" stroke="#9df4ff" stroke-linecap="round">
        <path d="M15.5 47a15 15 0 0 0 0 20" stroke-width="1.6" />
        <path d="M9.5 41.5a23 23 0 0 0 0 31" stroke-width="1.3" opacity="0.7" />
      </g>

      <!-- 头 -->
      <g class="head">
        <g class="body">
          <circle cx="60" cy="57" r="40" :fill="headFill" />
          <!-- 底部反光边，增加球体感 -->
          <path d="M26 71a40 40 0 0 0 68 0" fill="none" stroke="#a9bdff" stroke-opacity="0.2" stroke-width="1.6" />
          <!-- 高光 -->
          <ellipse class="spec" cx="43" cy="31" rx="12.5" ry="7" fill="#fff" opacity="0.45" transform="rotate(-24 43 31)" />

          <!-- 面罩 -->
          <rect class="visor" x="27" y="38" width="66" height="38" rx="19" :fill="visorFill" />
          <rect
            class="visor-edge"
            x="27.6" y="38.6" width="64.8" height="36.8" rx="18.4"
            fill="none" stroke="#8fa6ff" stroke-opacity="0.26" stroke-width="1"
          />
          <path d="M36 43h48" stroke="#d7e4ff" stroke-opacity="0.15" stroke-width="1.3" stroke-linecap="round" />
          <!-- 干活时的扫光 -->
          <rect v-if="shown === 'working'" class="scanbar" x="30" y="41" width="10" height="32" rx="5" fill="#9df4ff" opacity="0.16" />

          <!-- ============ 眼睛 ============ -->
          <!-- 思考：缩成小点脉冲 -->
          <g v-if="shown === 'thinking'" class="think-eyes">
            <circle cx="47" cy="56" r="4" />
            <circle cx="73" cy="56" r="4" />
          </g>

          <!-- 开心 / 庆祝：眯眼笑 -->
          <g v-else-if="shown === 'happy'" class="arc-eyes" fill="none" :stroke="eyeColor" stroke-width="3.2" stroke-linecap="round">
            <path d="M40 57.5c2.4-4.8 5.2-7 7.4-7s5 2.2 7.4 7" />
            <path d="M65 57.5c2.4-4.8 5.2-7 7.4-7s5 2.2 7.4 7" />
          </g>

          <!-- 失落：眼睛下垂 -->
          <g v-else-if="shown === 'sad'" class="sad-eyes" fill="none" :stroke="eyeColor" stroke-width="3.1" stroke-linecap="round" opacity="0.92">
            <path d="M40 53.5c2.4 4.6 5.2 6.8 7.4 6.8s5-2.2 7.4-6.8" />
            <path d="M65 53.5c2.4 4.6 5.2 6.8 7.4 6.8s5-2.2 7.4-6.8" />
          </g>

          <!-- 出错：X 眼 -->
          <g v-else-if="shown === 'error'" class="x-eyes" fill="none" :stroke="eyeColor" stroke-width="3.4" stroke-linecap="round">
            <path d="M42 51l10 10M52 51l-10 10" />
            <path d="M68 51l10 10M78 51l-10 10" />
          </g>

          <!-- 犯困：一条线 -->
          <g v-else-if="shown === 'sleepy'" class="sleepy-eyes" :stroke="eyeColor" stroke-width="3.2" stroke-linecap="round" opacity="0.75">
            <path d="M40 57.5h13" />
            <path d="M67 57.5h13" />
          </g>

          <!-- 被摸：爱心眼 -->
          <g v-else-if="shown === 'love'" class="love-eyes" :fill="eyeColor">
            <path d="M47 62c-6.4-4.4-8-7.9-6.4-10.5 1.3-2.2 4.3-2.5 5.7-.6l.7 1 .7-1c1.4-1.9 4.4-1.6 5.7.6 1.6 2.6 0 6.1-6.4 10.5z" />
            <path d="M73 62c-6.4-4.4-8-7.9-6.4-10.5 1.3-2.2 4.3-2.5 5.7-.6l.7 1 .7-1c1.4-1.9 4.4-1.6 5.7.6 1.6 2.6 0 6.1-6.4 10.5z" />
          </g>

          <!-- 庆祝：星星眼 -->
          <g v-else-if="shown === 'celebrate'" :fill="eyeColor">
            <path d="M47 46.5l2.6 6.2 6.7.5-5.1 4.4 1.6 6.5-5.8-3.5-5.8 3.5 1.6-6.5-5.1-4.4 6.7-.5z" />
            <path d="M73 46.5l2.6 6.2 6.7.5-5.1 4.4 1.6 6.5-5.8-3.5-5.8 3.5 1.6-6.5-5.1-4.4 6.7-.5z" />
          </g>

          <!-- 眨眼卖萌：一只眼闭着 -->
          <g v-else-if="shown === 'wink'" class="wink-eyes">
            <ellipse cx="47" cy="56" rx="7" ry="8.4" :fill="eyeColor" />
            <path d="M66 57c3-2.2 6.4-2.2 9.4 0" fill="none" :stroke="eyeColor" stroke-width="3.2" stroke-linecap="round" />
          </g>

          <!-- 惊讶：睁大 -->
          <g v-else-if="shown === 'surprised'" class="wide-eyes">
            <ellipse cx="47" cy="56" rx="15" ry="13" :fill="glowFill" opacity="0.85" />
            <ellipse cx="73" cy="56" rx="15" ry="13" :fill="glowFill" opacity="0.85" />
            <ellipse cx="47" cy="56" rx="7.8" ry="9.6" :fill="eyeColor" />
            <ellipse cx="73" cy="56" rx="7.8" ry="9.6" :fill="eyeColor" />
            <circle cx="44.4" cy="52.4" r="1.5" fill="#fff" opacity="0.85" />
            <circle cx="70.4" cy="52.4" r="1.5" fill="#fff" opacity="0.85" />
          </g>

          <!-- 默认 / 好奇 / 干活 / 说话 -->
          <g v-else class="eyes" :class="{ scanning: shown === 'working', talking: shown === 'speaking' }">
            <ellipse cx="47" cy="56" rx="14.5" ry="12" :fill="glowFill" />
            <ellipse cx="73" cy="56" rx="14.5" ry="12" :fill="glowFill" />
            <g class="pupils" :style="pupilStyle">
              <ellipse cx="47" cy="56" rx="7" ry="8.6" :fill="eyeColor" />
              <ellipse cx="73" cy="56" rx="7" ry="8.6" :fill="eyeColor" />
              <circle cx="44.6" cy="52.8" r="1.6" fill="#fff" opacity="0.9" />
              <circle cx="70.6" cy="52.8" r="1.6" fill="#fff" opacity="0.9" />
            </g>
          </g>

          <!-- 说话：会开合的嘴（scaleY 随语音电平放大） -->
          <g v-if="shown === 'speaking'" class="mouth">
            <ellipse cx="60" cy="69" rx="7.4" ry="4.4" />
          </g>

          <!-- 脸红 -->
          <g v-if="shown === 'love' || shown === 'happy' || shown === 'celebrate'" class="blush">
            <ellipse cx="36" cy="67" rx="6" ry="3.6" :fill="blushFill" />
            <ellipse cx="84" cy="67" rx="6" ry="3.6" :fill="blushFill" />
          </g>

          <!-- 难过时的一滴小眼泪 -->
          <path
            v-if="shown === 'sad'"
            class="tear"
            d="M82 66c0 0 2.2 3.2 2.2 4.8a2.2 2.2 0 0 1-4.4 0c0-1.6 2.2-4.8 2.2-4.8z"
            fill="#9df4ff" opacity="0.85"
          />
        </g>
      </g>

      <!-- 思考：头顶省略号 -->
      <g class="think-dots" v-if="shown === 'thinking'">
        <circle cx="28" cy="12" r="2.8" />
        <circle cx="38" cy="7.5" r="3.3" />
        <circle cx="49" cy="4.5" r="3.8" />
      </g>

      <!-- 好奇：飘一个问号 -->
      <text v-if="shown === 'curious'" class="qmark" x="6" y="24" font-size="17" font-weight="700">?</text>

      <!-- 惊讶：感叹号 -->
      <text v-if="shown === 'surprised'" class="emark" x="99" y="23" font-size="19" font-weight="800">!</text>

      <!-- 犯困：飘 z -->
      <g class="zzz" v-if="shown === 'sleepy'">
        <text x="36" y="24" font-size="10">z</text>
        <text x="26" y="16" font-size="12">z</text>
        <text x="15" y="8" font-size="14">z</text>
      </g>

      <!-- 被摸：冒心 -->
      <g class="hearts" v-if="shown === 'love' || petting">
        <path
          v-for="(h, i) in hearts" :key="i"
          d="M0 2.4C-2.6 .6-3.3-.9-2.6-2.1c.5-.9 1.8-1 2.4-.2l.2.4.2-.4c.6-.8 1.9-.7 2.4.2.7 1.2 0 2.7-2.6 4.5z"
          :style="{ '--hx': h.x + 'px', '--hy': h.y + 'px', '--hs': h.s, animationDelay: h.d + 'ms' }"
        />
      </g>

      <!-- 完成：撒彩带 -->
      <g class="confetti" v-if="shown === 'celebrate'">
        <rect
          v-for="(c, i) in confetti" :key="i"
          x="-1.6" y="-3" width="3.2" height="6" rx="1"
          :fill="c.c"
          :style="{ '--tx': c.tx + 'px', '--ty': c.ty + 'px', animationDelay: c.d + 'ms' }"
        />
      </g>

      <!-- 双击：撒星星 -->
      <g class="sparkles" v-if="burst" :key="burst">
        <circle
          v-for="(sp, i) in sparks" :key="i"
          cx="60" cy="57" :r="sp.r"
          :style="{ '--tx': sp.tx + 'px', '--ty': sp.ty + 'px', animationDelay: sp.d + 'ms' }"
        />
      </g>
    </svg>
  </span>
</template>

<style scoped>
.mascot {
  display: inline-block;
  position: relative;
  animation: m-float 5.6s ease-in-out infinite;
  will-change: transform;
  user-select: none;
  touch-action: none;
  cursor: default;
  /* 一点点辉光，让它在深色卡片上方浮起来 */
  filter: drop-shadow(0 8px 16px rgba(77, 107, 254, 0.3));
}
.mascot.interactive {
  cursor: pointer;
}
.head {
  transform-box: view-box;
  transform-origin: 60px 96px;
  animation: m-tilt 7.2s ease-in-out infinite;
}
.body {
  transform-box: view-box;
  transform-origin: 60px 96px;
  animation: m-breathe 4.2s ease-in-out infinite;
}
.eyes {
  transform-box: fill-box;
  transform-origin: center;
  animation: m-blink 5.8s infinite;
}
.pupils {
  transition: transform 0.32s var(--ease-press);
}
/* 干活：眼睛左右扫（动画优先级高于内联的跟随位移，切走状态后自动恢复） */
.eyes.scanning .pupils {
  animation: m-scan 1.5s ease-in-out infinite;
}
.eyes.talking .pupils {
  animation: m-gaze 2.4s ease-in-out infinite;
}
.think-eyes circle {
  fill: #b7f6ff;
  animation: m-eye-pulse 1.05s ease-in-out infinite;
  transform-box: fill-box;
  transform-origin: center;
}
.think-eyes circle:nth-child(2) {
  animation-delay: 0.18s;
}
.arc-eyes {
  animation: m-bounce-eyes 2.6s ease-in-out infinite;
  transform-box: fill-box;
  transform-origin: center;
}
.sad-eyes {
  animation: m-droop 3.4s ease-in-out infinite;
  transform-box: fill-box;
  transform-origin: center;
}
.x-eyes {
  animation: m-twitch 0.5s ease-in-out infinite;
  transform-box: fill-box;
  transform-origin: center;
}
.love-eyes path {
  animation: m-heartbeat 1.1s ease-in-out infinite;
  transform-box: fill-box;
  transform-origin: center;
}
.love-eyes path:nth-child(2) {
  animation-delay: 0.12s;
}
.wide-eyes {
  animation: m-widen 3s ease-in-out infinite;
  transform-box: fill-box;
  transform-origin: center;
}
.antenna {
  transform-box: fill-box;
  transform-origin: center;
  animation: m-bob 3.2s ease-in-out infinite;
}
.spin-ring {
  transform-box: view-box;
  transform-origin: 94px 16px;
  animation: m-spin 1.1s linear infinite;
}
.pulse-ring {
  transform-box: view-box;
  transform-origin: 94px 16px;
  animation: m-pulse 1.4s ease-out infinite;
}
.shadow {
  transform-box: fill-box;
  transform-origin: center;
  animation: m-shadow 4.2s ease-in-out infinite;
}
.spec {
  animation: m-spec 4.2s ease-in-out infinite;
}
.scanbar {
  transform-box: view-box;
  animation: m-sweep 1.9s ease-in-out infinite;
}
.think-dots circle {
  fill: #9df4ff;
  animation: m-dot 1.05s ease-in-out infinite;
}
.think-dots circle:nth-child(2) {
  animation-delay: 0.14s;
}
.think-dots circle:nth-child(3) {
  animation-delay: 0.28s;
}
.zzz text {
  fill: #9df4ff;
  font-family: "Segoe UI", system-ui, sans-serif;
  font-weight: 700;
  opacity: 0;
  animation: m-zzz 2.6s ease-in-out infinite;
}
.zzz text:nth-child(2) {
  animation-delay: 0.5s;
}
.zzz text:nth-child(3) {
  animation-delay: 1s;
}
.tear {
  animation: m-tear 2.2s ease-in-out infinite;
}
.sparkles circle {
  fill: #9df4ff;
  opacity: 0;
  animation: m-spark 0.8s ease-out both;
}
.qmark,
.emark {
  font-family: "Segoe UI", system-ui, sans-serif;
  fill: #9df4ff;
  paint-order: stroke;
  stroke: #0d1322;
  stroke-width: 3px;
  stroke-linejoin: round;
  animation: m-mark 2.4s ease-in-out infinite;
}
.emark {
  fill: #ffd166;
}
.snd path {
  animation: m-snd 1.6s ease-in-out infinite;
  transform-box: fill-box;
  transform-origin: right center;
}
.snd path:nth-child(2) {
  animation-delay: 0.22s;
}
.ripples .rp {
  transform-box: view-box;
  transform-origin: 60px 57px;
  animation: m-ripple 2.1s ease-out infinite;
}
.ripples .rp2 {
  animation-delay: 0.9s;
}
.blush ellipse {
  animation: m-blush 2.2s ease-in-out infinite;
}
/* 说话：嘴一张一合，整体幅度跟随 --lvl */
.mouth {
  transform-box: view-box;
  transform-origin: 60px 69px;
  transform: scaleY(calc(0.45 + var(--lvl, 0) * 0.85));
}
.mouth ellipse {
  fill: #9df4ff;
  opacity: 0.9;
  transform-box: fill-box;
  transform-origin: center;
  animation: m-talk 0.46s ease-in-out infinite;
}
.hearts path {
  fill: #ff9ecd;
  opacity: 0;
  animation: m-heart 1.9s ease-out infinite;
}
.confetti rect {
  opacity: 0;
  animation: m-confetti 1.15s ease-out both;
}

/* ---------- 情绪特写 ---------- */
.mascot.curious .head {
  animation: m-tilt-curious 2.4s ease-in-out infinite;
}
.mascot.curious .antenna {
  animation: m-bob 1.2s ease-in-out infinite;
}
.mascot.sad .head {
  animation: m-tilt-sad 5s ease-in-out infinite;
}
.mascot.sad .visor {
  opacity: 0.86;
}
.mascot.sad {
  animation: m-float 7s ease-in-out infinite;
}
.mascot.error {
  animation: m-shake 0.42s ease-in-out infinite;
  filter: drop-shadow(0 8px 18px rgba(255, 77, 109, 0.36));
}
.mascot.error .visor-edge {
  stroke: #ff8fa3;
  stroke-opacity: 0.6;
}
.mascot.working .antenna {
  animation: m-bob 0.9s ease-in-out infinite;
}
.mascot.listening .antenna {
  animation: m-bob 0.62s ease-in-out infinite;
}
.mascot.listening .visor-edge {
  stroke: #7ce9ff;
  stroke-opacity: 0.55;
}
.mascot.listening {
  filter: drop-shadow(0 8px 20px rgba(124, 233, 255, 0.4));
}
.mascot.speaking .head {
  animation: m-nod 1.6s ease-in-out infinite;
}
.mascot.thinking .head {
  animation: m-tilt 3.6s ease-in-out infinite;
}
.mascot.thinking .antenna {
  animation: m-bob 0.85s ease-in-out infinite;
}
.mascot.happy {
  animation: m-hop 0.72s cubic-bezier(0.3, 0.9, 0.3, 1) 1;
}
.mascot.celebrate {
  animation: m-hop-big 1.05s cubic-bezier(0.3, 0.9, 0.3, 1) 2;
}
.mascot.surprised {
  animation: m-startle 0.55s cubic-bezier(0.3, 0.9, 0.3, 1) 1;
}
.mascot.love {
  animation: m-float 3.4s ease-in-out infinite;
  filter: drop-shadow(0 8px 20px rgba(255, 158, 205, 0.38));
}
.mascot.sleepy {
  animation: m-float 8.5s ease-in-out infinite;
}
.mascot.sleepy .body {
  animation: m-breathe 7s ease-in-out infinite;
}
.mascot.petting {
  animation: m-pet 1.6s ease-in-out infinite;
}

@keyframes m-float {
  0%,
  100% {
    transform: translateY(0);
  }
  50% {
    transform: translateY(-3.5px);
  }
}
@keyframes m-tilt {
  0%,
  100% {
    transform: rotate(-1.6deg);
  }
  50% {
    transform: rotate(1.6deg);
  }
}
@keyframes m-tilt-curious {
  0%,
  100% {
    transform: rotate(-6deg);
  }
  50% {
    transform: rotate(6deg);
  }
}
@keyframes m-tilt-sad {
  0%,
  100% {
    transform: rotate(-0.8deg) translateY(1.5px);
  }
  50% {
    transform: rotate(0.8deg) translateY(1.5px);
  }
}
@keyframes m-breathe {
  0%,
  100% {
    transform: scale(1, 1);
  }
  50% {
    transform: scale(1.014, 0.988);
  }
}
@keyframes m-blink {
  0%,
  90%,
  100% {
    transform: scaleY(1);
  }
  92.5%,
  95% {
    transform: scaleY(0.08);
  }
}
@keyframes m-scan {
  0%,
  100% {
    transform: translateX(-2.6px);
  }
  50% {
    transform: translateX(2.6px);
  }
}
@keyframes m-gaze {
  0%,
  100% {
    transform: translateX(-1.4px) translateY(0.6px);
  }
  50% {
    transform: translateX(1.6px) translateY(-0.8px);
  }
}
@keyframes m-eye-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.72);
  }
}
@keyframes m-bounce-eyes {
  0%,
  100% {
    transform: translateY(0);
  }
  50% {
    transform: translateY(-1.4px);
  }
}
@keyframes m-droop {
  0%,
  100% {
    transform: translateY(0);
  }
  50% {
    transform: translateY(1.6px);
  }
}
@keyframes m-twitch {
  0%,
  100% {
    transform: translate(0, 0);
  }
  50% {
    transform: translate(0.7px, -0.4px);
  }
}
@keyframes m-heartbeat {
  0%,
  100% {
    transform: scale(1);
  }
  45% {
    transform: scale(1.12);
  }
}
@keyframes m-widen {
  0%,
  100% {
    transform: scale(1);
  }
  50% {
    transform: scale(1.05);
  }
}
@keyframes m-bob {
  0%,
  100% {
    transform: translateY(0);
  }
  50% {
    transform: translateY(-2.6px);
  }
}
@keyframes m-spin {
  to {
    transform: rotate(360deg);
  }
}
@keyframes m-pulse {
  0% {
    transform: scale(0.6);
    opacity: 0.8;
  }
  100% {
    transform: scale(1.6);
    opacity: 0;
  }
}
@keyframes m-shadow {
  0%,
  100% {
    transform: scaleX(1);
    opacity: 0.22;
  }
  50% {
    transform: scaleX(0.9);
    opacity: 0.15;
  }
}
@keyframes m-spec {
  0%,
  100% {
    opacity: 0.45;
  }
  50% {
    opacity: 0.3;
  }
}
@keyframes m-sweep {
  0%,
  100% {
    transform: translateX(-2px);
    opacity: 0.06;
  }
  50% {
    transform: translateX(52px);
    opacity: 0.2;
  }
}
@keyframes m-dot {
  0%,
  100% {
    transform: translateY(0);
    opacity: 0.4;
  }
  40% {
    transform: translateY(-3px);
    opacity: 1;
  }
}
@keyframes m-zzz {
  0% {
    opacity: 0;
    transform: translate(0, 4px) scale(0.8);
  }
  35% {
    opacity: 0.9;
  }
  100% {
    opacity: 0;
    transform: translate(6px, -10px) scale(1.05);
  }
}
@keyframes m-tear {
  0%,
  60% {
    opacity: 0;
    transform: translateY(-2px) scale(0.8);
  }
  75% {
    opacity: 0.9;
  }
  100% {
    opacity: 0;
    transform: translateY(9px) scale(1);
  }
}
@keyframes m-spark {
  0% {
    opacity: 0;
    transform: translate(0, 0) scale(0.3);
  }
  25% {
    opacity: 1;
  }
  100% {
    opacity: 0;
    transform: translate(var(--tx), var(--ty)) scale(1);
  }
}
@keyframes m-mark {
  0%,
  100% {
    opacity: 0.85;
    transform: translateY(0) scale(1);
  }
  50% {
    opacity: 1;
    transform: translateY(-3px) scale(1.06);
  }
}
@keyframes m-snd {
  0%,
  100% {
    opacity: 0.35;
    transform: scaleX(0.9);
  }
  50% {
    opacity: 1;
    transform: scaleX(1.05);
  }
}
@keyframes m-ripple {
  0% {
    transform: scale(0.82);
    opacity: 0;
  }
  30% {
    opacity: 0.5;
  }
  100% {
    transform: scale(1.35);
    opacity: 0;
  }
}
@keyframes m-blush {
  0%,
  100% {
    opacity: 0.55;
  }
  50% {
    opacity: 0.85;
  }
}
@keyframes m-talk {
  0%,
  100% {
    transform: scaleY(0.35);
  }
  50% {
    transform: scaleY(1);
  }
}
@keyframes m-heart {
  0% {
    opacity: 0;
    transform: translate(var(--hx), var(--hy)) scale(0.4);
  }
  25% {
    opacity: 0.95;
  }
  100% {
    opacity: 0;
    transform: translate(calc(var(--hx) + 6px), calc(var(--hy) - 26px)) scale(var(--hs));
  }
}
@keyframes m-confetti {
  0% {
    opacity: 0;
    transform: translate(0, 0) rotate(0deg) scale(0.5);
  }
  25% {
    opacity: 1;
  }
  100% {
    opacity: 0;
    transform: translate(var(--tx), var(--ty)) rotate(220deg) scale(1);
  }
}
@keyframes m-hop {
  0% {
    transform: translateY(0) scale(1, 1);
  }
  28% {
    transform: translateY(-12px) scale(0.96, 1.05);
  }
  58% {
    transform: translateY(0) scale(1.05, 0.95);
  }
  78% {
    transform: translateY(-3px) scale(1, 1);
  }
  100% {
    transform: translateY(0) scale(1, 1);
  }
}
@keyframes m-hop-big {
  0% {
    transform: translateY(0) scale(1, 1) rotate(0deg);
  }
  26% {
    transform: translateY(-16px) scale(0.95, 1.07) rotate(-7deg);
  }
  56% {
    transform: translateY(0) scale(1.06, 0.94) rotate(5deg);
  }
  76% {
    transform: translateY(-8px) scale(0.98, 1.02) rotate(-3deg);
  }
  100% {
    transform: translateY(0) scale(1, 1) rotate(0deg);
  }
}
@keyframes m-startle {
  0% {
    transform: translateY(0) scale(1, 1);
  }
  35% {
    transform: translateY(-9px) scale(0.92, 1.08);
  }
  100% {
    transform: translateY(0) scale(1, 1);
  }
}
@keyframes m-shake {
  0%,
  100% {
    transform: translateX(-1.6px);
  }
  50% {
    transform: translateX(1.6px);
  }
}
@keyframes m-nod {
  0%,
  100% {
    transform: rotate(-1.2deg) translateY(0);
  }
  50% {
    transform: rotate(1.2deg) translateY(-1.4px);
  }
}
@keyframes m-pet {
  0%,
  100% {
    transform: translateY(0) scale(1, 1);
  }
  40% {
    transform: translateY(-2px) scale(1.03, 0.97);
  }
  70% {
    transform: translateY(0) scale(0.98, 1.02);
  }
}

@media (prefers-reduced-motion: reduce) {
  .mascot,
  .head,
  .body,
  .eyes,
  .eyes .pupils,
  .antenna,
  .shadow,
  .spec,
  .tear,
  .think-dots circle,
  .think-eyes circle,
  .zzz text,
  .spin-ring,
  .pulse-ring,
  .scanbar,
  .ripples .rp,
  .sparkles circle,
  .hearts path,
  .confetti rect,
  .blush ellipse,
  .mouth ellipse,
  .snd path,
  .qmark,
  .emark {
    animation: none !important;
  }
}
</style>
