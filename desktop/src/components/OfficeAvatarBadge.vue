<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import type { OfficeAvatar } from '../lib/officeTypes'
import { AVATAR_H, AVATAR_W, drawAvatarHd } from '../lib/officeAvatarHd'
import { moodForPhase, type SpriteMood } from '../lib/officeSprites'

const props = withDefaults(defineProps<{
  avatar: OfficeAvatar
  size?: number
  mood?: SpriteMood | ''
  phase?: string
}>(), { size: 36, mood: '', phase: '' })

const cv = ref<HTMLCanvasElement | null>(null)
const url = ref('')
let seq = 0

function drawFallback() {
  const el = cv.value
  if (!el || url.value) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  el.width = Math.round(props.size * dpr)
  el.height = Math.round(props.size * dpr)
  const ctx = el.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, props.size, props.size)
  const mood = props.mood || (props.phase ? moodForPhase(props.phase) : 'idle')
  const scale = Math.min((props.size * 0.92) / AVATAR_W, (props.size * 0.94) / AVATAR_H)
  const dw = AVATAR_W * scale
  const dh = AVATAR_H * scale
  drawAvatarHd(ctx, props.avatar, 'down', 0, mood, false, (props.size - dw) / 2, props.size - dh - props.size * 0.02, dw, dh)
}

async function update() {
  const my = ++seq
  const mood = props.mood || (props.phase ? moodForPhase(props.phase) : 'idle')
  try {
    const m = await import('../lib/officePortrait3D')
    if (my !== seq) return
    const effMood = mood === 'work' ? 'idle' : mood
    await m.ensureRigAssetsForAvatar(props.avatar, effMood)
    if (my !== seq) return
    const u = m.get3DPortraitUrl(props.avatar, 'head', effMood)
    url.value = u
  } catch {
    url.value = ''
  }
  drawFallback()
}

onMounted(update)
watch(() => [props.avatar, props.size, props.mood, props.phase], update, { deep: true })
</script>

<template>
  <span
    class="oab-wrap"
    :style="{ width: size + 'px', height: size + 'px', background: `radial-gradient(circle at 50% 58%, ${avatar.shirt}38, ${avatar.shirt}14 72%, transparent 100%)` }"
  >
    <img v-if="url" :src="url" class="oab-img" :style="{ width: size + 'px', height: size + 'px' }" draggable="false" alt="" />
    <canvas v-show="!url" ref="cv" :style="{ width: size + 'px', height: size + 'px' }" />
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
.oab-wrap canvas, .oab-img { display: block; object-fit: contain; }
</style>
