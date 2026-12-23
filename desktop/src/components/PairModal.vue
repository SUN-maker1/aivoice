<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { pairWatch, pairPanelVisible, approveWatched, denyWatched, type WatchedReq } from '../lib/pairwatch'
import UiModal from './ui/UiModal.vue'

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
  return t('{m}:{s} 后自动关闭', { m: String(Math.floor(s / 60)), s: String(s % 60).padStart(2, '0') })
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
  <UiModal
    :open="show && !!req"
    :width="460"
    :title="t('允许「{name}」连接这台电脑？', { name: req?.name || '' })"
    :label="t('允许 {name} 连接', { name: req?.name || '' })"
    @close="deny"
  >
    <p class="pw-sub">{{ t('请核对手机屏幕上显示的确认码与下面一致，再点允许。') }}</p>

    <div class="pw-coderow">
      <span class="pw-label">{{ t('确认码') }}</span>
      <b class="pw-code">{{ confirmText }}</b>
      <span class="pw-left" :class="{ stale: leftSec <= 30 }">{{ leftText }}</span>
    </div>

    <template #footer>
      <button class="pw-deny" :disabled="pairWatch.busy" @click="deny">{{ t('拒绝') }}</button>
      <button class="pw-allow" :disabled="pairWatch.busy" @click="allow">{{ t('允许') }}</button>
    </template>
  </UiModal>
</template>

<style scoped>
/* 遮罩 / 卡片 / 进退场 / Esc 都交给 UiModal，这里只管确认码和两个按钮 */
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
.pw-deny,
.pw-allow {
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
.pw-deny:disabled,
.pw-allow:disabled {
  opacity: 0.55;
  pointer-events: none;
}
</style>
