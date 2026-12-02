<script setup lang="ts">
import { computed } from 'vue'
import { state, activeConv } from '../lib/state'
import { openWsSheet } from '../lib/api'
import { mascot, pet, poke } from '../lib/mascot'
import Mascot from './Mascot.vue'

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
    <!-- 首屏主角：表情跟全局情绪总线同步，点一下说话、长按摸摸头、双击撒星星 -->
    <Mascot
      class="hero"
      :size="104"
      :state="mascot.mood"
      :level="mascot.level"
      title="点我一下 · 长按摸摸头 · 双击撒星星"
      @poke="poke"
      @pet="pet"
    />
    <h1 class="wordmark" aria-label="SCODE">
      <span class="wm-s">S</span><span class="wm-code">CODE</span>
    </h1>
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
.wordmark {
  margin: 0;
  display: flex;
  align-items: baseline;
  font-family: var(--font-ui);
  font-size: 54px;
  line-height: 1.06;
  font-weight: 800;
  letter-spacing: -1.6px;
  user-select: none;
}
.wm-s {
  color: var(--txt);
}
.wm-code {
  color: var(--accent);
  background: linear-gradient(96deg, var(--accent) 8%, #8b5cf6 96%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}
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
  .wordmark {
    font-size: 42px;
  }
}
</style>
