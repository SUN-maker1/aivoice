<script setup lang="ts">
import { computed } from 'vue'
import { state, activeConv } from '../lib/state'
import { openWsSheet } from '../lib/api'

/** 空对话首屏（Kimi Code 式）：只留一个大字标 + 一句问候。
 *  输入卡和快捷建议在 Composer 里，二者靠 .center.is-empty 的 auto margin 作为一组居中。 */

const ws = computed(() => {
  const c = activeConv()
  if (!c?.ws) return null
  return state.workspaces.find((w) => w.id === c.ws) || null
})

const hour = new Date().getHours()
const greeting = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好'
</script>

<template>
  <div class="welcome">
    <div class="welcome-mark" aria-label="SCODE">
      <span class="wm-spark">✳</span><span class="wm-text">SCODE</span>
      <span class="wm-sub">本地编程搭子</span>
    </div>
    <p class="tagline">
      <template v-if="ws">
        {{ greeting }} · 已连接 <b>{{ ws.name }}</b>，可以让我直接读文件、改代码
      </template>
      <template v-else>
        {{ greeting }} · 说需求就行，也可以先<button class="lnk" @click="openWsSheet(true)">添加工作区</button>
      </template>
    </p>
  </div>
</template>

<style scoped>
.welcome {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: 0;
  animation: wm-in 0.42s var(--ease) both;
}
.hero {
  margin-bottom: 10px;
}
@keyframes wm-in {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.985);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.welcome-mark {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-family: var(--font-ui);
  user-select: none;
}
.wm-spark { color: var(--accent); font-size: 16px; }
.wm-text { font-size: 20px; font-weight: 500; letter-spacing: 0.4px; color: var(--txt); }
.wm-sub { font-size: 12px; color: var(--txt-faint); margin-left: 2px; }
.tagline {
  margin: 14px 0 0;
  max-width: 520px;
  font-size: 13px;
  line-height: 1.65;
  color: var(--txt-faint);
}
.tagline b {
  color: var(--txt-dim);
  font-weight: 600;
}
.lnk {
  color: var(--accent-text);
  padding: 0 3px;
}
.lnk:hover {
  text-decoration: underline;
}

@media (max-width: 720px) {
  .welcome-mark { gap: 6px; }
  .wm-text { font-size: 18px; }
}
</style>
