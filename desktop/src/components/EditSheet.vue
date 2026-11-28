<script setup lang="ts">
import { ref, watch } from 'vue'
import { ui, toast } from '../lib/state'
import { editAndResend } from '../lib/chat'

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
  const t = text.value.trim()
  if (!t) {
    toast('内容不能为空')
    return
  }
  const i = ui.editIndex
  const imgs = ui.editImages?.length ? ui.editImages : undefined
  close()
  editAndResend(i, t, imgs)
}
</script>

<template>
  <div id="editSheet" class="sheet" :class="{ open: ui.editIndex >= 0 }" :inert="ui.editIndex < 0">
    <div class="sheet-head">
      <button class="icon-btn" aria-label="关闭" @click="close">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <h2>编辑消息</h2>
      <button class="save" @click="submit">重新发送</button>
    </div>
    <div class="sheet-body">
      <div class="hint">修改后会从这条消息重新生成，之后的回答会被覆盖。</div>
      <textarea ref="ta" v-model="text" rows="3" @input="autoResize"></textarea>
    </div>
  </div>
</template>

<style scoped>
#editSheet {
  z-index: 54;
}
.sheet-body {
  padding: 16px 18px calc(22px + var(--safe-b));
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
