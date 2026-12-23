<script setup lang="ts">
import UiModal from './UiModal.vue'
import { t } from '../../lib/i18n'

/** 二次确认对话框：标题 + 说明 + 取消 / 确认。danger = 红色确认按钮；busy = 确认按钮禁用。
 *  点遮罩 / Esc 等同取消。说明文字走默认槽或 message。 */
withDefaults(
  defineProps<{
    open: boolean
    title: string
    message?: string
    confirmLabel?: string
    cancelLabel?: string
    danger?: boolean
    busy?: boolean
    width?: number
    z?: string
  }>(),
  { width: 340 },
)
const emit = defineEmits<{ (e: 'confirm'): void; (e: 'cancel'): void }>()
</script>

<template>
  <UiModal :open="open" :title="title" :width="width" :z="z" @close="emit('cancel')">
    <p v-if="message || $slots.default" class="ui-confirm-msg"><slot>{{ message }}</slot></p>
    <template #footer>
      <button type="button" class="ui-confirm-btn ghost" @click="emit('cancel')">{{ cancelLabel || t('取消') }}</button>
      <button type="button" class="ui-confirm-btn" :class="{ danger }" :disabled="busy" @click="emit('confirm')">
        {{ confirmLabel || t('确定') }}
      </button>
    </template>
  </UiModal>
</template>

<style scoped>
.ui-confirm-msg {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--txt-dim);
}
.ui-confirm-btn {
  height: 30px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 600;
  background: var(--accent);
  color: #fff;
  transition:
    filter var(--dur-1) var(--ease-out),
    transform var(--dur-2) var(--ease-spring);
}
.ui-confirm-btn.ghost {
  background: rgba(var(--w-rgb), 0.07);
  color: var(--txt-dim);
}
.ui-confirm-btn.danger {
  background: var(--danger);
}
.ui-confirm-btn:hover:not(:disabled) {
  filter: brightness(1.1);
}
.ui-confirm-btn:active:not(:disabled) {
  transform: scale(0.96);
  transition-duration: var(--dur-1);
  transition-timing-function: var(--ease-press);
}
.ui-confirm-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
