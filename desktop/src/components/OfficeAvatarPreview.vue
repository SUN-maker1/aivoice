<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { OfficeAvatar } from '../lib/officeTypes'
import { drawAvatarPreview, type SpriteMood } from '../lib/officeSprites'

const props = withDefaults(defineProps<{
  avatar: OfficeAvatar
  mood?: SpriteMood
  walking?: boolean
}>(), { mood: 'idle', walking: false })

const cv = ref<HTMLCanvasElement | null>(null)
let raf = 0

onMounted(() => {
  const tick = (now: number) => {
    if (cv.value) drawAvatarPreview(cv.value, props.avatar, now, props.mood, props.walking)
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)
})

onBeforeUnmount(() => cancelAnimationFrame(raf))
</script>

<template>
  <canvas ref="cv" class="oap-canvas" />
</template>

<style scoped>
.oap-canvas {
  display: block;
  width: 100%;
  height: 172px;
  image-rendering: pixelated;
}
</style>
