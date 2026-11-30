<script setup lang="ts">
import { computed, ref } from 'vue'
import { toast } from '../lib/state'
import { saveModelMeta } from '../lib/api'
import { activeModel, activeModelMeta, THINK_INFO, THINK_LEVELS } from '../lib/models'

/**
 * 思考强度滑条（ZCode 式活水渐变：绿→青→蓝匀速流动 + 白色圆点同向漂流）。
 * 自包含：直接读写当前模型的 meta.thinking；放在模型选择弹层底部（Kimi Code 同款位置）。
 */
const level = computed(() => activeModelMeta().thinking || 'auto')
const showIdx = computed(() => Math.max(0, (THINK_LEVELS as readonly string[]).indexOf(level.value)))
const label = computed(() => THINK_INFO[level.value]?.label || '自动')

const track = ref<HTMLDivElement | null>(null)
const dragging = ref(false)
const draft = ref(-1)
const pend = ref('')

const shownIdx = computed(() => (dragging.value && draft.value >= 0 ? draft.value : showIdx.value))
const shownLevel = computed(() => THINK_LEVELS[shownIdx.value] || 'auto')
const shownLabel = computed(() => THINK_INFO[shownLevel.value]?.label || '自动')
const shownLeft = computed(
  () => `calc(14px + (100% - 28px) * ${shownIdx.value / (THINK_LEVELS.length - 1)})`,
)

function idxFromEvent(e: PointerEvent) {
  const el = track.value
  if (!el) return 0
  const r = el.getBoundingClientRect()
  const x = Math.min(Math.max(e.clientX - r.left, 0), r.width)
  const idx = Math.round(((x - 14) / (r.width - 28)) * (THINK_LEVELS.length - 1))
  return Math.min(Math.max(idx, 0), THINK_LEVELS.length - 1)
}

function down(e: PointerEvent) {
  const el = track.value
  if (!el) return
  dragging.value = true
  draft.value = idxFromEvent(e)
  el.setPointerCapture(e.pointerId)
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', up)
}
function move(e: PointerEvent) {
  if (dragging.value) draft.value = idxFromEvent(e)
}
async function up(e: PointerEvent) {
  const el = track.value
  if (!el) return
  el.removeEventListener('pointermove', move)
  el.removeEventListener('pointerup', up)
  el.removeEventListener('pointercancel', up)
  const idx = idxFromEvent(e)
  dragging.value = false
  draft.value = -1
  await commit(idx)
}
async function commit(idx: number) {
  const lv = THINK_LEVELS[idx] || 'auto'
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
function tapLevel(i: number) {
  void commit(i)
}
</script>

<template>
  <div class="ts-root">
    <div class="ts-head">
      <span class="ts-t">思考强度</span>
      <b class="ts-cur">{{ dragging ? shownLabel : label }}</b>
    </div>
    <div
      ref="track"
      class="ts-track"
      :class="['lv-' + (dragging ? shownLevel : level), { dragging }]"
      @pointerdown="down"
      @pointermove="move"
      @pointerup="up"
      @pointercancel="up"
    >
      <div class="ts-fill" :style="{ width: shownLeft }">
        <i class="fl f1"></i><i class="fl f2"></i>
        <i class="sp s1"></i><i class="sp s2"></i><i class="sp s3"></i>
      </div>
      <div class="ts-knob" :style="{ left: shownLeft }"></div>
    </div>
    <div class="ts-scale">
      <span v-for="(lv, i) in THINK_LEVELS" :key="lv" :class="{ on: i === shownIdx }" @click="tapLevel(i)">{{ THINK_INFO[lv].label }}</span>
    </div>
  </div>
</template>

<style scoped>
.ts-root {
  padding: 12px 14px 14px;
  border-top: 1px solid var(--line);
}
.ts-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 10px;
}
.ts-t {
  font-size: 13px;
  font-weight: 600;
  color: var(--txt);
}
.ts-cur {
  font-size: 12px;
  color: var(--accent-text);
}
.ts-track {
  position: relative;
  height: 30px;
  border-radius: 15px;
  touch-action: none;
  cursor: pointer;
  user-select: none;
  background: #0d0f14;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.08);
}
.ts-fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 15px;
  overflow: hidden;
  transition: width 0.18s cubic-bezier(0.3, 0.85, 0.3, 1);
  box-shadow: inset 0 0 8px rgba(255, 255, 255, 0.22);
}
/* 流动层（ZCode 式）：绿→青→蓝主色流 + 白色圆点同向匀速流动，translateX(-50%)
   配合 200% 宽 repeating 图无缝循环，linear 不停顿 */
.ts-fill .fl {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 200%;
  pointer-events: none;
}
.ts-fill .f1 {
  /* 丝滑液体渐变（GPT/Claude 式）：无硬色块，一整条绿→青→蓝匀速流过 */
  background: linear-gradient(90deg, #10b981 0%, #14b8a6 30%, #0ea5e9 55%, #3b82f6 75%, #14b8a6 92%, #10b981 100%);
  animation: flmove 5s linear infinite;
}
.ts-fill .f2 {
  background-image:
    radial-gradient(circle 2.4px at 14px 8px, rgba(255, 255, 255, 0.95) 98%, transparent),
    radial-gradient(circle 1.7px at 52px 20px, rgba(255, 255, 255, 0.7) 98%, transparent),
    radial-gradient(circle 2px at 96px 12px, rgba(255, 255, 255, 0.85) 98%, transparent),
    radial-gradient(circle 1.4px at 140px 22px, rgba(255, 255, 255, 0.6) 98%, transparent);
  background-size: 168px 30px;
  background-repeat: repeat;
  animation: flmove 5s linear infinite;
  opacity: 0.85;
}
@keyframes flmove {
  from {
    transform: translateX(0);
  }
  to {
    transform: translateX(-50%);
  }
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
  animation: tsshine 1.9s linear infinite;
  pointer-events: none;
}
.ts-track.lv-off .ts-fill::after {
  content: none;
}
@keyframes tsshine {
  0% {
    transform: translateX(-160%) skewX(-16deg);
  }
  100% {
    transform: translateX(320%) skewX(-16deg);
  }
}
/* 档位配色：开着的档位都是绿→蓝活水（ZCode 同款），仅关=灰 */
.ts-track.lv-off .ts-fill {
  background-image: linear-gradient(90deg, #3d434d, #565e6b);
}
.ts-track.lv-off .ts-fill .fl {
  display: none;
}
/* 档位越高色域越宽：低档只有绿家族，最高档绿→青→蓝→主题色→紫（适配主题 accent） */
.ts-track.lv-auto .ts-fill {
  background: linear-gradient(90deg, #134e4a, #155e75);
}
.ts-track.lv-low .ts-fill {
  background: linear-gradient(90deg, #065f46, #059669);
}
.ts-track.lv-medium .ts-fill {
  background: linear-gradient(90deg, #065f46, #0d9488, #0284c7);
}
.ts-track.lv-high .ts-fill {
  background: linear-gradient(90deg, #065f46, #0d9488, #2563eb, var(--accent), #7c3aed);
}
.ts-fill .sp {
  position: absolute;
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.95);
  animation: tsspark 2.4s ease-in-out infinite;
  pointer-events: none;
}
.ts-fill .s1 {
  left: 20%;
  top: 28%;
}
.ts-fill .s2 {
  left: 47%;
  top: 62%;
  animation-delay: 0.8s;
}
.ts-fill .s3 {
  left: 73%;
  top: 30%;
  animation-delay: 1.5s;
}
@keyframes tsspark {
  0%,
  100% {
    opacity: 0.12;
    transform: scale(0.7);
  }
  50% {
    opacity: 1;
    transform: scale(1.25);
  }
}
.ts-knob {
  position: absolute;
  top: 50%;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(0, 0, 0, 0.06);
  transform: translate(-50%, -50%);
  transition: left 0.18s cubic-bezier(0.3, 0.85, 0.3, 1);
  pointer-events: none;
}
.ts-track.dragging .ts-knob,
.ts-track.dragging .ts-fill {
  transition: none;
}
.ts-scale {
  display: flex;
  justify-content: space-between;
  margin-top: 8px;
  padding: 0 6px;
  font-size: 11px;
  color: var(--txt-faint);
}
.ts-scale span {
  cursor: pointer;
}
.ts-scale span.on {
  color: var(--txt);
  font-weight: 600;
}
</style>
