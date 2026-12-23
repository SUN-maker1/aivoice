<script setup lang="ts">
// 全屏透明协作标注层：跟随 Skydive 悬浮球，鼠标全程穿透，且被 WDA_EXCLUDEFROMCAPTURE
// 排除在桌面截图之外（不污染 CU 模型视觉输入与增量指纹）。
// 动画只动 opacity / transform（合成层，零重排），淡入 130ms / 淡出 170ms。
import { onMounted, onUnmounted, ref } from 'vue'
import { onCuMark, type CuMarkCmd } from '../lib/cuMarkBus'

const q = new URLSearchParams(location.search)
const OX = Number(q.get('ox')) || 0
const OY = Number(q.get('oy')) || 0
const SCALE = Number(q.get('scale')) || 1

type Mark = { id: number; cmd: CuMarkCmd; born: number }
const marks = ref<Mark[]>([])
let seq = 0
let unsub: (() => void) | null = null

const local = (x: number, y: number) => ({ x: (x - OX) / SCALE, y: (y - OY) / SCALE })
const LIFE = 1400 // 标注停留时长，之后淡出移除

function receive(cmd: CuMarkCmd) {
  if (cmd.op === 'clear') { marks.value = []; return }
  const id = ++seq
  marks.value.push({ id, cmd, born: Date.now() })
  if (marks.value.length > 24) marks.value.splice(0, marks.value.length - 24)
  window.setTimeout(() => {
    const i = marks.value.findIndex((m) => m.id === id)
    if (i >= 0) marks.value.splice(i, 1)
  }, LIFE)
}

onMounted(() => { unsub = onCuMark(receive) })
onUnmounted(() => { unsub?.() })

function pulseStyle(m: Mark) {
  const c = m.cmd as Extract<CuMarkCmd, { op: 'pulse' | 'circle' | 'box' }>
  const p = local(c.x, c.y)
  return { left: `${p.x}px`, top: `${p.y}px` }
}
function textStyle(m: Mark) {
  const c = m.cmd as Extract<CuMarkCmd, { op: 'text' }>
  const p = local(c.x, c.y)
  return { left: `${p.x}px`, top: `${p.y}px` }
}
function arrowGeom(m: Mark) {
  const c = m.cmd as Extract<CuMarkCmd, { op: 'arrow' }>
  const a = local(c.x1, c.y1), b = local(c.x2, c.y2)
  return {
    left: `${a.x}px`, top: `${a.y}px`,
    width: `${Math.hypot(b.x - a.x, b.y - a.y)}px`,
    transform: `rotate(${Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI}deg)`,
  }
}
</script>

<template>
  <div class="cumark-root" aria-hidden="true">
    <template v-for="m in marks" :key="m.id">
      <div v-if="m.cmd.op === 'pulse'" class="cm-pulse" :style="pulseStyle(m)">
        <span class="cm-ring"></span>
        <span class="cm-dot"></span>
      </div>
      <div v-else-if="m.cmd.op === 'circle'" class="cm-circle" :style="pulseStyle(m)" />
      <div v-else-if="m.cmd.op === 'box'" class="cm-box" :style="pulseStyle(m)" />
      <div v-else-if="m.cmd.op === 'arrow'" class="cm-arrow" :style="arrowGeom(m)"><span class="cm-arrow-head"></span></div>
      <div v-else-if="m.cmd.op === 'text'" class="cm-text" :style="textStyle(m)">{{ m.cmd.text }}</div>
    </template>
  </div>
</template>

<style>
html.cumark-window, html.cumark-window body, html.cumark-window #app {
  background: transparent !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow: hidden !important;
  width: 100vw !important;
  height: 100vh !important;
}
</style>

<style scoped>
.cumark-root { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
.cm-pulse { position: absolute; width: 0; height: 0; animation: cm-fade 1.4s ease forwards; }
.cm-ring {
  position: absolute; left: -10px; top: -10px; width: 20px; height: 20px;
  border: 2.5px solid #ff5a3c; border-radius: 50%;
  animation: cm-ripple 0.55s cubic-bezier(.16, 1, .3, 1) forwards;
}
.cm-dot {
  position: absolute; left: -4px; top: -4px; width: 8px; height: 8px;
  background: #ff5a3c; border-radius: 50%; box-shadow: 0 0 0 2px rgba(255,255,255,.85);
}
.cm-circle {
  position: absolute; width: 84px; height: 84px; margin: -42px 0 0 -42px;
  border: 2.5px solid #4ca8ff; border-radius: 50%;
  background: rgba(76, 168, 255, .12);
  animation: cm-fade 1.4s ease forwards;
}
.cm-box {
  position: absolute; width: 160px; height: 48px; margin: -24px 0 0 -80px;
  border: 2.5px solid #4ca8ff; border-radius: 6px;
  background: rgba(76, 168, 255, .1);
  animation: cm-fade 1.4s ease forwards;
}
.cm-arrow {
  position: absolute; height: 2.5px; background: #4ca8ff; transform-origin: 0 50%;
  animation: cm-fade 1.4s ease forwards;
}
.cm-arrow-head {
  position: absolute; right: -2px; top: -4px; width: 0; height: 0;
  border-left: 10px solid #4ca8ff; border-top: 5px solid transparent; border-bottom: 5px solid transparent;
}
.cm-text {
  position: absolute; padding: 6px 11px; border-radius: 7px;
  background: rgba(24, 28, 38, .9); color: #fff; font: 13px/1.4 "Microsoft YaHei UI", "Segoe UI", sans-serif;
  white-space: nowrap; animation: cm-fade 1.4s ease forwards;
}
@keyframes cm-ripple {
  0% { transform: scale(.5); opacity: .95; }
  100% { transform: scale(2.6); opacity: 0; }
}
@keyframes cm-fade {
  0% { opacity: 0; }
  9% { opacity: 1; }
  78% { opacity: 1; }
  100% { opacity: 0; }
}
</style>
