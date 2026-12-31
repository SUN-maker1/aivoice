<script setup lang="ts">
import { computed, onMounted, onUnmounted, onUpdated, ref, watch } from 'vue'
import { prepRevealStep, revealTailWindow } from '../lib/prepReveal'

const props = withDefaults(defineProps<{
  tail: string
  chars: number
  fieldKey: string
  maxLines?: number
}>(), { maxLines: 80 })

const preEl = ref<HTMLElement | null>(null)
const shownChars = ref(Math.min(props.chars, 120))
const stick = ref(true)
const viewText = computed(() => revealTailWindow(props.tail, props.chars, shownChars.value, props.maxLines))

let raf = 0
let lastTs = 0
function wake() {
  if (!raf && shownChars.value < props.chars) raf = requestAnimationFrame(step)
}
function step(ts: number) {
  raf = 0
  const dt = lastTs ? ts - lastTs : 16.7
  lastTs = ts
  const backlog = Math.max(0, props.chars - shownChars.value)
  if (backlog <= 0) { lastTs = 0; return }
  shownChars.value = Math.min(props.chars, shownChars.value + prepRevealStep(backlog, dt))
  wake()
}

watch(() => props.fieldKey, () => {
  shownChars.value = 0
  lastTs = 0
  wake()
})
watch(() => props.chars, () => {
  if (shownChars.value > props.chars) shownChars.value = props.chars
  wake()
})
onMounted(wake)
onUpdated(() => {
  if (stick.value && preEl.value) preEl.value.scrollTop = preEl.value.scrollHeight
})
onUnmounted(() => {
  if (raf) cancelAnimationFrame(raf)
  raf = 0
})

function onScroll() {
  const el = preEl.value
  if (el) stick.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 32
}
function onWheel(e: WheelEvent) {
  if (e.deltaY < 0) stick.value = false
}
</script>

<template>
  <pre ref="preEl" class="wp-body prep-stream-body" @scroll.passive="onScroll" @wheel.passive="onWheel"><code>{{ viewText }}</code></pre>
</template>

<style scoped>
.wp-body {
  margin: 0;
  padding: 8px 10px;
  max-height: 220px;
  overflow: auto;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.62;
  color: #cdd6e4;
  white-space: pre;
  tab-size: 2;
  scrollbar-width: thin;
  scrollbar-color: rgba(128, 128, 128, 0.32) transparent;
}
.wp-body code {
  font-family: inherit;
}
</style>
