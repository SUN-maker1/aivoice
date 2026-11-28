<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { pairWatch, pairPanelVisible, approveWatched, denyWatched, type WatchedReq } from '../lib/pairwatch'

/**
 * 全局配对确认弹窗（AutoClaw 式）：手机扫码登记后，任何界面都会弹出——
 * 「允许『iPhone』连接这台电脑？」+ 大号确认码 + 自动关闭倒计时。
 * 用户正开着「手机连接」面板时不弹（那里已有内联确认卡）。
 */

const nowMs = ref(Date.now())
let tick: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  tick = setInterval(() => (nowMs.value = Date.now()), 1000)
})
onUnmounted(() => {
  if (tick) clearInterval(tick)
})

const show = computed(() => !pairPanelVisible() && pairWatch.pending.length > 0)
const req = computed<WatchedReq | null>(() => pairWatch.pending[0] || null)

const leftSec = computed(() => {
  if (!req.value) return 0
  return Math.max(0, Math.round((req.value.deadline - nowMs.value) / 1000))
})
const leftText = computed(() => {
  const s = leftSec.value
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} 后自动关闭`
})

/** 确认码 4 位数字拆成 2+2 展示（AutoClaw 是 1855 一组，这里保间距好核对） */
const confirmText = computed(() => (req.value?.confirm || '').padStart(4, '0').replace(/(\d{2})(\d{2})/, '$1 $2'))

async function allow() {
  if (req.value && !pairWatch.busy) void approveWatched(req.value)
}
async function deny() {
  if (req.value && !pairWatch.busy) void denyWatched(req.value)
}
</script>

<template>
  <Teleport to="body">
    <div v-if="show && req" class="pw-wrap">
      <div class="pw-backdrop" @click="deny"></div>
      <div class="pw-card" role="dialog" aria-modal="true" :aria-label="`允许 ${req.name} 连接`">
        <h3 class="pw-title">允许「{{ req.name }}」连接这台电脑？</h3>
        <p class="pw-sub">请核对手机屏幕上显示的确认码与下面一致，再点允许。</p>

        <div class="pw-coderow">
          <span class="pw-label">确认码</span>
          <b class="pw-code">{{ confirmText }}</b>
          <span class="pw-left" :class="{ stale: leftSec <= 30 }">{{ leftText }}</span>
        </div>

        <div class="pw-btns">
          <button class="pw-deny" :disabled="pairWatch.busy" @click="deny">拒绝</button>
          <button class="pw-allow" :disabled="pairWatch.busy" @click="allow">允许</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.pw-wrap {
  position: fixed;
  inset: 0;
  z-index: 240;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.pw-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  animation: pwfade 0.15s ease both;
}
@keyframes pwfade {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
.pw-card {
  position: relative;
  width: min(460px, 100%);
  padding: 26px 28px 22px;
  border-radius: 18px;
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
  animation: pwpop 0.18s var(--ease) both;
}
@keyframes pwpop {
  from {
    opacity: 0;
    transform: translateY(10px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.pw-title {
  margin: 0 0 8px;
  font-size: 17px;
  font-weight: 700;
  color: var(--txt);
  letter-spacing: -0.2px;
}
.pw-sub {
  margin: 0 0 18px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--txt-dim);
}
.pw-coderow {
  display: flex;
  align-items: baseline;
  gap: 12px;
  padding: 14px 4px 18px;
}
.pw-label {
  flex: none;
  font-size: 12.5px;
  color: var(--txt-faint);
}
.pw-code {
  flex: 1;
  font-size: 40px;
  font-weight: 800;
  letter-spacing: 0.14em;
  line-height: 1;
  color: var(--txt);
  font-variant-numeric: tabular-nums;
}
.pw-left {
  flex: none;
  font-size: 11.5px;
  color: var(--txt-faint);
}
.pw-left.stale {
  color: var(--danger);
}
.pw-btns {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}
.pw-btns button {
  height: 36px;
  min-width: 86px;
  padding: 0 18px;
  border-radius: 10px;
  font-size: 13.5px;
  font-weight: 600;
}
.pw-deny {
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--txt-dim);
}
.pw-deny:hover {
  background: var(--surface-3);
  color: var(--txt);
}
.pw-allow {
  background: var(--accent);
  color: #fff;
}
.pw-allow:hover {
  filter: brightness(1.08);
}
.pw-btns button:disabled {
  opacity: 0.55;
  pointer-events: none;
}
</style>
