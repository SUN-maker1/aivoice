<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Mascot from './Mascot.vue'
import { mascot, pet, poke, togglePet, type MascotMood } from '../lib/mascot'

/**
 * 桌面悬浮小助手：把吉祥物从「空对话首屏」解放出来，让它一直在场。
 *   - 拖到任意位置，松手自动吸回可视区，位置记在 localStorage
 *   - 单击说话、双击撒星星、长按摸摸头
 *   - 表情跟全局情绪总线同步：录音=聆听、跑工具=干活、播报=说话、报错= X 眼
 * 右上角 × 收起，可在标题栏「视图 → 桌面小助手」再打开。
 */
const SIZE = 96
const PAD = 10
const pos = ref({ x: 0, y: 0 })
const dragging = ref(false)
const hovered = ref(false)
let start = { mx: 0, my: 0, x: 0, y: 0 }

const MOOD_LABEL: Record<MascotMood, string> = {
  idle: '待命中',
  curious: '好奇',
  thinking: '想一想…',
  working: '干活中',
  listening: '在听你说',
  speaking: '正在说',
  happy: '开心',
  celebrate: '搞定！',
  sad: '有点失落',
  error: '出错了',
  sleepy: '困了…',
  love: '喜欢你',
  surprised: '需要你确认',
  wink: '眨眼',
}

const label = computed(() => MOOD_LABEL[mascot.mood] || '')

function clamp(p: { x: number; y: number }) {
  const maxX = Math.max(PAD, window.innerWidth - SIZE - PAD)
  const maxY = Math.max(PAD, window.innerHeight - SIZE - PAD)
  return { x: Math.min(maxX, Math.max(PAD, p.x)), y: Math.min(maxY, Math.max(PAD, p.y)) }
}

function save() {
  try {
    localStorage.setItem('aivoice.petpos', JSON.stringify(pos.value))
  } catch {
    /* 隐私模式下 localStorage 会抛，忽略即可 */
  }
}

onMounted(() => {
  let p: { x: number; y: number } | null = null
  try {
    const raw = localStorage.getItem('aivoice.petpos')
    if (raw) p = JSON.parse(raw)
  } catch {
    p = null
  }
  pos.value = clamp(
    p && typeof p.x === 'number' && typeof p.y === 'number'
      ? p
      : { x: window.innerWidth - SIZE - 34, y: window.innerHeight - SIZE - 190 },
  )
  window.addEventListener('resize', onResize)
})
onBeforeUnmount(() => window.removeEventListener('resize', onResize))

function onResize() {
  pos.value = clamp(pos.value)
}

function onGrab() {
  dragging.value = true
  start = { mx: 0, my: 0, x: pos.value.x, y: pos.value.y }
}
function onMove(dx: number, dy: number) {
  pos.value = clamp({ x: start.x + dx, y: start.y + dy })
}
function onRelease() {
  dragging.value = false
  pos.value = clamp(pos.value)
  save()
}

function onPoke() {
  poke()
}
function onPet() {
  pet()
}
function close() {
  togglePet(false)
}
</script>

<template>
  <div
    v-if="mascot.petOn"
    class="pet"
    :class="{ dragging, hovered }"
    :style="{ left: pos.x + 'px', top: pos.y + 'px', width: SIZE + 'px', height: SIZE + 'px' }"
    @pointerenter="hovered = true"
    @pointerleave="hovered = false"
  >
    <div class="pet-bubble" :class="{ show: hovered || mascot.mood === 'surprised' || mascot.mood === 'error' }">
      {{ label }}
    </div>
    <button class="pet-x" aria-label="收起小助手" title="收起（可在「视图」里再打开）" @pointerdown.stop @click.stop="close">
      <svg viewBox="0 0 12 12" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
        <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
      </svg>
    </button>
    <Mascot
      :size="SIZE"
      :state="mascot.mood"
      :level="mascot.level"
      draggable
      class="pet-body"
      @grab="onGrab"
      @move="onMove"
      @release="onRelease"
      @poke="onPoke"
      @pet="onPet"
    />
  </div>
</template>

<style scoped>
.pet {
  position: fixed;
  z-index: 42;
  transition: transform 0.18s var(--ease, cubic-bezier(0.2, 0.8, 0.2, 1));
  will-change: left, top;
}
.pet.dragging {
  transition: none;
  cursor: grabbing;
}
.pet-body {
  display: block;
  filter: drop-shadow(0 10px 22px rgba(0, 0, 0, 0.35));
}
.pet.dragging .pet-body {
  transform: scale(1.04);
}
.pet-bubble {
  position: absolute;
  left: 50%;
  bottom: calc(100% + 2px);
  transform: translate(-50%, 4px) scale(0.92);
  transform-origin: bottom center;
  padding: 4px 9px;
  border-radius: 10px;
  background: var(--bg-elev, #1b2233);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.1));
  color: var(--txt-dim, #c9d2e3);
  font-size: 11px;
  line-height: 1.3;
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.18s ease, transform 0.18s ease;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28);
}
.pet-bubble.show {
  opacity: 1;
  transform: translate(-50%, 0) scale(1);
}
.pet-x {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 17px;
  height: 17px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: rgba(20, 26, 40, 0.82);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.12));
  color: var(--txt-faint, #93a0b8);
  opacity: 0;
  transition: opacity 0.15s ease, color 0.15s ease;
}
.pet:hover .pet-x {
  opacity: 1;
}
.pet-x:hover {
  color: var(--txt, #eef2fa);
}
</style>
