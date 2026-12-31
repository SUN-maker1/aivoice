<script setup lang="ts">
import { t } from '../lib/i18n'
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { activeConv, state, ui } from '../lib/state'
import { withToken, apiHeaders } from '../lib/api'
import Icon from './Icon.vue'

/** /btw 旁问（Claude Code 同款）：问个快速问题，不写进主对话、不吃主上下文。 */
const open = ref(false)
const question = ref('')
const answer = ref('')
const busy = ref(false)
const inp = ref<HTMLInputElement | null>(null)
function show() {
  open.value = true
  question.value = ''
  answer.value = ''
  nextTick(() => inp.value?.focus())
}
defineExpose({ show })

function onEscKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && open.value && !e.isComposing) {
    e.preventDefault()
    e.stopImmediatePropagation()
    open.value = false
  }
}
watch(
  () => [ui.modelSheet, ui.settings, ui.toolSheet, ui.kbSheet, ui.fsSheet, ui.wsSheet],
  (vals) => { if (vals.some(Boolean)) open.value = false },
)
onMounted(() => window.addEventListener('keydown', onEscKey, true))
onUnmounted(() => window.removeEventListener('keydown', onEscKey, true))

async function ask() {
  const q = question.value.trim()
  if (!q || busy.value) return
  busy.value = true
  answer.value = ''
  try {
    const c = activeConv()
    const context = (c?.messages || []).slice(-6).map((m) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : '' }))
    const res = await fetch(withToken('/api/btw'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ question: q, context, model: state.nextModel?.model || undefined }),
    })
    const j = await res.json().catch(() => ({}))
    answer.value = j.ok ? (j.answer || t('（空回答）')) : t('出错：') + (j.error || t('未知错误'))
  } catch (e: any) {
    answer.value = t('出错：') + (e?.message || t('请求失败'))
  }
  busy.value = false
}
</script>

<template>
  <div v-if="open" class="btw-backdrop" @click="open = false">
      <div class="btw" @click.stop>
        <div class="btw-head">
          <Icon name="message" :size="14" />
          <b>{{ t('旁问 · 不写进对话') }}</b>
          <button @click="open = false">×</button>
        </div>
        <div class="btw-body">
          <div class="btw-in">
            <input ref="inp" v-model="question" type="text" :placeholder="t('问个快速问题，答完就走…')" @keydown.enter.prevent="ask" @keydown.esc.prevent="open = false" />
            <button :disabled="busy || !question.trim()" @click="ask">{{ busy ? '…' : t('问') }}</button>
          </div>
          <div v-if="answer" class="btw-answer" :class="{ bad: answer.startsWith(t('出错：')) }">{{ answer }}</div>
          <div v-else class="btw-tip">{{ t('这个问题不会加到主对话里，也不占它的上下文。回答仅用于当下的参考。') }}</div>
        </div>
      </div>
  </div>
</template>

<style scoped>
.btw-backdrop { position: fixed; inset: 0; z-index: var(--z-inbox); background: rgba(0,0,0,.35); display: flex; align-items: flex-start; justify-content: center; padding-top: 16vh; }
.btw { width: min(480px, calc(100vw - 40px)); border: 1px solid var(--line); border-radius: 14px; background: var(--sheet); box-shadow: var(--shadow-pop); overflow: hidden; }
.btw-head { display: flex; align-items: center; gap: 9px; padding: 10px 13px; border-bottom: 1px solid var(--line); }
.btw-head > svg { color: var(--accent); }
.btw-head b { font-size: 12.5px; font-weight: 500; color: var(--txt); }
.btw-head button { margin-left: auto; font-size: 18px; color: var(--txt-faint); background: transparent; }
.btw-body { padding: 12px; }
.btw-in { display: flex; gap: 7px; }
.btw-in input { flex: 1; min-width: 0; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--txt); font-size: 12.5px; outline: none; }
.btw-in input:focus { border-color: var(--accent); }
.btw-in button { flex: none; padding: 0 14px; border: 1px solid var(--accent); border-radius: 8px; background: rgba(var(--accent-rgb), .12); color: var(--accent-text); font-size: 12px; }
.btw-in button:disabled { opacity: .45; }
.btw-answer { margin-top: 11px; padding: 10px 11px; border-radius: 8px; background: var(--muted); color: var(--txt); font-size: 12.5px; line-height: 1.7; white-space: pre-wrap; user-select: text; max-height: 260px; overflow-y: auto; }
.btw-answer.bad { color: var(--diff-del); }
.btw-tip { margin-top: 11px; font-size: 10.5px; color: var(--txt-faint); }
</style>
