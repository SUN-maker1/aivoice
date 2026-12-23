<script setup lang="ts">
import { computed } from 'vue'
import { state, liveFor } from '../lib/state'
import { t } from '../lib/i18n'

/**
 * 底部状态栏：只显示本轮生成速度——首字延迟 + tok/s，不生成时整条消失。
 *
 * 之前这里是 Codex 式信息条：连接状态 · 工作区 · 权限 · 后台任务 · 速度 · 上下文 · 模型，
 * 后来又保留过「生成中」「上次 N tok/s」「上下文用量」——全是重复或噪音：
 *   - 工作区名 —— 顶部面包屑已经写着「工作区 / 对话标题」
 *   - 权限 —— 输入卡左侧的模式胶囊已经显示当前授权
 *   - 模型 —— 输入卡右侧的模型胶囊就在同一屏
 *   - 「已连接」—— 这个应用本来就是本地进程内后端，永远连着，没有信息量
 *   - 「生成中」—— 输入卡的光标/流式正文本身就是生成中，纯占位文字
 *   - 「上次 N tok/s」—— 历史消息的速度徽标已随消息归档，底栏再写一遍是重复
 * 只留两个有信息量的数：首字多快、吐字多快。生成一停，底栏消失。
 * 后台任务挪到输入框上方的胶囊（见 App.vue 的 work-dock）。
 */
const live = computed(() => liveFor(state.activeId))
const speed = computed(() => {
  const lv = live.value
  if (!lv.active) return ''
  const tps = Math.round(lv.tps || 0)
  const ttft = lv.ttftMs != null ? t('首字 {n}s', { n: (lv.ttftMs / 1000).toFixed(1) }) : ''
  if (ttft && tps > 0) return `${ttft} · ${tps} tok/s`
  return ttft || (tps > 0 ? `${tps} tok/s` : '')
})
const visible = computed(() => !!speed.value)
</script>

<template>
  <div v-if="visible" class="statusbar" :aria-label="t('状态栏')">
    <span class="sb-item sb-speed">{{ speed }}</span>
  </div>
</template>

<style scoped>
.statusbar {
  flex: none;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 0 12px;
  background: var(--bg);
  font-size: 10.5px;
  color: var(--txt-faint);
  user-select: none;
}
.sb-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt-faint);
}
.sb-speed {
  font-family: var(--font-ui);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.01em;
}
</style>
