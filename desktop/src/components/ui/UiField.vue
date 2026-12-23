<script setup lang="ts">
/** 表单项：标题 + 控件 + 说明文字。控件放默认槽，说明放 hint（或 #hint 槽）。
 *  结构沿用全局 .field / .hint 的样式，所以和还没迁移的老表单项长得一模一样。 */
withDefaults(defineProps<{ label?: string; hint?: string }>(), {})
</script>

<template>
  <div class="field ui-field">
    <label v-if="label || $slots.label"><slot name="label">{{ label }}</slot></label>
    <slot />
    <div v-if="hint || $slots.hint" class="hint"><slot name="hint">{{ hint }}</slot></div>
  </div>
</template>

<style scoped>
.ui-field {
  min-width: 0;
}
</style>
