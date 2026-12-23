<script setup lang="ts">
import { ref } from 'vue'
import UiButton from './UiButton.vue'

/** 纯图标按钮：没有文字，label 同时作为 aria-label 和默认提示。 */
withDefaults(
  defineProps<{
    label: string
    tooltip?: string
    variant?: 'ghost' | 'soft' | 'solid' | 'danger'
    shape?: 'icon' | 'circle'
    size?: 'sm' | 'md' | 'lg'
    active?: boolean
    open?: boolean
    disabled?: boolean
    tipSide?: 'top' | 'bottom'
    enter?: boolean
  }>(),
  { shape: 'icon', size: 'md', tipSide: 'top' },
)

const btn = ref<InstanceType<typeof UiButton> | null>(null)
/** 父组件要拿真实 DOM 做定位（弹层锚点）时用：xxx.value?.el */
defineExpose({
  get el() {
    return btn.value?.el ?? null
  },
})
</script>

<template>
  <UiButton
    ref="btn"
    :variant="variant"
    :shape="shape"
    :size="size"
    :active="active"
    :open="open"
    :disabled="disabled"
    :tooltip="tooltip || label"
    :tip-side="tipSide"
    :enter="enter"
    :aria-label="label"
  >
    <slot />
  </UiButton>
</template>
