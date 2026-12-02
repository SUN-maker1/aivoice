<script setup lang="ts">
/** SCODE 品牌标：渐变圆角方块 + 手绘 S 描边（与应用图标同一套造型）。
 *  标题栏、侧栏、关于面板共用，尺寸走 size，圆角按比例缩放。 */
const props = withDefaults(defineProps<{ size?: number; plain?: boolean }>(), { size: 22, plain: false })
</script>

<template>
  <span
    class="logo"
    :class="{ plain }"
    :style="{ width: props.size + 'px', height: props.size + 'px', borderRadius: Math.round(props.size * 0.3) + 'px' }"
  >
    <svg viewBox="0 0 24 24" :width="Math.round(props.size * 0.72)" :height="Math.round(props.size * 0.72)" aria-hidden="true">
      <path
        d="M16.9 7.5C16.1 5.9 14.2 4.9 12 4.9c-2.8 0-4.8 1.6-4.8 3.7 0 2.2 2 3 4.8 3.6 2.8.6 4.8 1.5 4.8 3.7 0 2.1-2 3.7-4.8 3.7-2.2 0-4-1-4.8-2.6"
        fill="none"
        stroke="#fff"
        stroke-width="2.5"
        stroke-linecap="round"
      />
    </svg>
  </span>
</template>

<style scoped>
.logo {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(140deg, var(--accent) 0%, #8b5cf6 100%);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.18);
  overflow: hidden;
}
.logo.plain {
  background: transparent;
  box-shadow: none;
}
</style>
