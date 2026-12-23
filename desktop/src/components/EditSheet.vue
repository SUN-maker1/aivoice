<script setup lang="ts">
import { t } from '../lib/i18n'
import { ref, watch } from 'vue'
import { ui, toast } from '../lib/state'
import { editAndResend } from '../lib/chat'
import UiSheet from './ui/UiSheet.vue'

const text = ref('')
const ta = ref<HTMLTextAreaElement | null>(null)

watch(
  () => ui.editIndex,
  (i) => {
    if (i >= 0) {
      text.value = ui.editText
      setTimeout(() => {
        ta.value?.focus()
        autoResize()
      }, 300)
    }
  },
)

function autoResize() {
  const el = ta.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(160, el.scrollHeight) + 'px'
}

function close() {
  ui.editIndex = -1
  ui.editText = ''
  ui.scrim = ui.drawer || ui.settings || ui.modelSheet || ui.toolSheet
}

function submit() {
  const txt = text.value.trim()
  if (!txt) {
    toast(t('内容不能为空'))
    return
  }
  const i = ui.editIndex
  const imgs = ui.editImages?.length ? ui.editImages : undefined
  close()
  editAndResend(i, txt, imgs)
}
</script>

<template>
  <UiSheet id="editSheet" :open="ui.editIndex >= 0" :title="t('编辑消息')" :draggable="false" @close="close">
    <template #head-right>
      <button class="save" @click="submit">{{ t('重新发送') }}</button>
    </template>
    <textarea ref="ta" v-model="text" rows="3" @input="autoResize"></textarea>
  </UiSheet>
</template>

<style scoped>
#editSheet {
  z-index: var(--z-edit);
}
.hint {
  font-size: 12.5px;
  color: var(--txt-faint);
  line-height: 1.6;
  margin-bottom: 12px;
}
textarea {
  width: 100%;
  min-height: 96px;
  resize: none;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 12px;
  font-size: 16px;
  line-height: 1.5;
  color: var(--txt);
  outline: none;
}
textarea:focus {
  border-color: var(--accent);
}
</style>
