<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import type { OfficeAvatar } from '../lib/officeTypes'
import { getSpriteCanvas, moodForPhase, SPRITE_H, SPRITE_W, type SpriteMood } from '../lib/officeSprites'

const props = withDefaults(defineProps<{
  avatar: OfficeAvatar
  size?: number
  mood?: SpriteMood | ''
  phase?: string
}>(), { size: 36, mood: '', phase: '' })

const cv = ref<HTMLCanvasElement | null>(null)

function draw() {
  const el = cv.value
  if (!el) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  el.width = Math.round(props.size * dpr)
  el.height = Math.round(props.size * dpr)
  const ctx = el.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, props.size, props.size)
  const mood = props.mood || (props.phase ? moodForPhase(props.phase) : 'idle')
  const sp = getSpriteCanvas(props.avatar, 'down', 0, mood, false)
  if (!sp) return
  ctx.imageSmoothingEnabled = false
  const scale = Math.min((props.size * 0.94) / SPRITE_W, (props.size * 0.96) / SPRITE_H)
  const dw = SPRITE_W * scale
  const dh = SPRITE_H * scale
  ctx.drawImage(sp, (props.size - dw) / 2, props.size - dh - props.size * 0.02, dw, dh)
}

onMounted(draw)
watch(() => [props.avatar, props.size, props.mood, props.phase], draw, { deep: true })
</script>

<template>
  <span
    class="oab-wrap"
    :style="{ width: size + 'px', height: size + 'px', background: `radial-gradient(circle at 50% 62%, ${avatar.shirt}2e, ${avatar.shirt}12 68%, transparent 100%)` }"
  >
    <canvas ref="cv" :style="{ width: size + 'px', height: size + 'px' }" />
  </span>
</template>

<style scoped>
.oab-wrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  border-radius: 10px;
}
.oab-wrap canvas {
  image-rendering: pixelated;
  display: block;
}
</style>
