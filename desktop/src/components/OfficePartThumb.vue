<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import type { OfficeAvatar } from '../lib/officeTypes'
import { drawMiiThumb, preloadMiiThumbAssets, type MiiThumbPart } from '../lib/officeMiiFaceTexture'

type PartKind = MiiThumbPart | 'hair3d' | 'face3d' | 'outfit3d' | 'glasses' | 'beard'

const props = withDefaults(defineProps<{
  part: PartKind
  value: number
  avatar: Partial<OfficeAvatar>
  size?: number
}>(), { size: 64 })

const cv = ref<HTMLCanvasElement | null>(null)
const imgUrl = ref('')
let seq = 0

const is3D = () => props.part === 'hair3d' || props.part === 'face3d' || props.part === 'outfit3d' || props.part === 'glasses' || props.part === 'beard'

function draw2D() {
  const el = cv.value
  if (!el || is3D()) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const bw = Math.round(props.size * dpr)
  if (el.width !== bw || el.height !== bw) { el.width = bw; el.height = bw }
  const ctx = el.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, props.size, props.size)
  drawMiiThumb(ctx, props.avatar, props.part as MiiThumbPart, props.value, 0, 0, props.size)
}

async function draw2DAsync() {
  const my = ++seq
  draw2D()
  try {
    await preloadMiiThumbAssets(props.part as MiiThumbPart, props.avatar, props.value)
  } catch { /* ignore */ }
  if (my === seq) draw2D()
}

async function draw3D() {
  if (!is3D()) return
  const my = ++seq
  try {
    const m = await import('../lib/officePortrait3D')
    if (my !== seq) return
    let variant: Partial<OfficeAvatar> = { ...props.avatar }
    let mode: 'hair' | 'facePreset' | 'bust' | 'head' = 'head'
    if (props.part === 'hair3d') { variant = { ...props.avatar, hair: props.value }; mode = 'hair' }
    else if (props.part === 'face3d') { variant = { ...props.avatar, face: props.value, glasses: 0, beard: 0 }; mode = 'facePreset' }
    else if (props.part === 'outfit3d') { variant = { ...props.avatar, outfit: props.value }; mode = 'bust' }
    else if (props.part === 'glasses') { variant = { ...props.avatar, glasses: props.value }; mode = 'head' }
    else if (props.part === 'beard') { variant = { ...props.avatar, beard: props.value }; mode = 'head' }
    await m.ensureRigAssetsForAvatar(variant, 'idle')
    if (my !== seq) return
    const url = m.get3DPortraitUrl(variant, mode, 'idle')
    if (my === seq) imgUrl.value = url
  } catch {
    if (my === seq) imgUrl.value = ''
  }
}

function redraw() {
  if (is3D()) void draw3D()
  else void draw2DAsync()
}

onMounted(redraw)
watch(() => [props.part, props.value, props.size, props.avatar], redraw, { deep: true })
</script>

<template>
  <img v-if="is3D() && imgUrl" :src="imgUrl" class="opt-img" :style="{ width: size + 'px', height: size + 'px' }" draggable="false" alt="" />
  <div v-else-if="is3D()" class="opt-loading" :style="{ width: size + 'px', height: size + 'px' }"></div>
  <canvas v-show="!is3D()" ref="cv" class="opt-cv" :style="{ width: size + 'px', height: size + 'px' }" />
</template>

<style scoped>
.opt-img, .opt-cv { display: block; pointer-events: none; object-fit: contain; }
.opt-img { border-radius: 12px; background: radial-gradient(circle at 50% 45%, #faf8f4, #e8e2d7); }
.opt-loading { border-radius: 12px; background: rgba(140, 155, 185, 0.12); animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 0.45; } 50% { opacity: 0.9; } }
</style>
