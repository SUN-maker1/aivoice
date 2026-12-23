<script setup lang="ts">
import { t } from '../lib/i18n'

/** 空对话首屏（Codex 式）：只剩一句「想让我做什么？」，紧贴输入卡上方。
 *  品牌标和副说明都拿掉了——首屏信息只留一个焦点。 */
</script>

<template>
  <div class="welcome">
    <h1 class="greet">{{ t('welcome.greeting') }}</h1>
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
/* 问候语：首屏唯一的一句，紧贴输入卡上方（Codex 式，仅留 1-2px） */
.greet {
  margin: 0 0 2px;
  font-size: 26px;
  font-weight: 500;
  line-height: 1.35;
  letter-spacing: -0.01em;
  color: var(--txt);
}
</style>
