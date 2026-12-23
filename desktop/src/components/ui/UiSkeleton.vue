<script setup lang="ts">
/** 骨架屏：加载中的占位条，带一道流光。
 *  - lines 条数；widths 每条宽度（%），不够就从头循环；h / radius / gap 控制条形
 *  - 整块 aria-hidden：读屏器不念占位，等真内容出来再念 */
withDefaults(
  defineProps<{ lines?: number; widths?: number[]; h?: number; radius?: number; gap?: number }>(),
  { lines: 1, widths: () => [100], h: 12, radius: 6, gap: 10 },
)
</script>

<template>
  <div class="ui-skel" :style="{ '--ui-skel-gap': `${gap}px` }" aria-hidden="true">
    <i
      v-for="n in lines"
      :key="n"
      :style="{ width: `${widths[(n - 1) % widths.length]}%`, height: `${h}px`, borderRadius: `${radius}px` }"
    ></i>
  </div>
</template>

<style scoped>
.ui-skel {
  display: flex;
  flex-direction: column;
  gap: var(--ui-skel-gap, 10px);
}
.ui-skel i {
  display: block;
  max-width: 100%;
  background: linear-gradient(
    90deg,
    rgba(var(--w-rgb), 0.07) 25%,
    rgba(var(--w-rgb), 0.16) 50%,
    rgba(var(--w-rgb), 0.07) 75%
  );
  background-size: 200% 100%;
  animation: ui-skel-shimmer 1.4s linear infinite;
}
@keyframes ui-skel-shimmer {
  from {
    background-position: 200% 0;
  }
  to {
    background-position: -200% 0;
  }
}
</style>
