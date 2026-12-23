<script setup lang="ts">
import { t } from '../../lib/i18n'
/** 加载圈：一圈淡底 + 一段亮弧匀速转。size 走像素；tone=current 时跟文字颜色，否则用强调色。 */
withDefaults(defineProps<{ size?: number; tone?: 'accent' | 'current' }>(), { size: 12, tone: 'accent' })
</script>

<template>
  <span
    class="ui-spin"
    :class="`t-${tone}`"
    :style="{ '--_sz': `${size}px` }"
    role="status"
    :aria-label="t('加载中')"
  />
</template>

<style scoped>
.ui-spin {
  flex: none;
  display: inline-block;
  box-sizing: border-box;
  width: var(--_sz);
  height: var(--_sz);
  border-radius: 50%;
  border: calc(var(--_sz) * 0.14) solid rgba(var(--accent-rgb), 0.22);
  border-top-color: var(--accent);
  animation: ui-spin 0.8s linear infinite;
}
.ui-spin.t-current {
  border-color: rgba(var(--w-rgb), 0.2);
  border-top-color: currentColor;
}
@keyframes ui-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
