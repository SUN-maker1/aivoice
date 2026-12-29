<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { state, toast, activeConv } from '../lib/state'
import { answerChoice } from '../lib/api'
import { t } from '../lib/i18n'
import Icon from './Icon.vue'

/**
 * 方案选择卡（WorkBuddy 式）：模型给出 2~6 个方案，推荐项带「推荐」标记，
 * 用户点选后继续跑，也可以自己写一段回答。卡片贴在输入窗上方，服务端同时挂起等应答。
 * 单击选中 / 双击直接采用 / 自定义输入后点「继续」。
 */
/* 只有发起等待的那个对话是当前对话时才弹卡：防止 A 对话的选择卡串到 B 对话。
 * 旧判断是「当前对话在流式列表里」——多个对话同时流式时就会误显示别人的卡；
 * 现在严格比对 card.convId（服务端随事件下发）。老事件没带 convId 时按保守策略不显示。 */
const data = computed(() => {
  const card = state.pendingChoice
  const cur = activeConv()?.id || ''
  return card && cur && card.convId === cur ? card : null
})
const picked = ref('')
const customOpen = ref(false)
const custom = ref('')
const busy = ref(false)
const ta = ref<HTMLTextAreaElement | null>(null)

watch(
  () => data.value?.id,
  () => {
    picked.value = data.value?.options.find((o) => o.recommended)?.id || ''
    customOpen.value = false
    custom.value = ''
    busy.value = false
  },
  { immediate: true },
)

async function submit(optionId = picked.value, customText = '') {
  const c = data.value
  if (!c || busy.value) return
  if (!optionId && !customText.trim()) {
    toast(t('先选一个方案，或者直接写下你的想法'))
    return
  }
  busy.value = true
  await answerChoice(c.id, optionId, customText.trim())
  busy.value = false
}

async function submitCustom() {
  const v = custom.value.trim()
  if (!v) {
    toast(t('写点你的想法再发'))
    return
  }
  await submit('', v)
}

function openCustom() {
  customOpen.value = true
  picked.value = '' // 写了自己的答案就别再沿用预设方案，避免误发
  nextTick(() => ta.value?.focus({ preventScroll: true }))
}

function cancel() {
  const c = data.value
  if (!c) return
  state.pendingChoice = null
  void answerChoice(c.id, '', '')
}

/** Esc 逐层退出：只应答自己这张卡 */
function onDecline(e: Event) {
  const id = (e as CustomEvent).detail?.id
  if (data.value && id === data.value.id) cancel()
}
onMounted(() => window.addEventListener('aivoice-decline-choice', onDecline))
onUnmounted(() => window.removeEventListener('aivoice-decline-choice', onDecline))
</script>

<template>
  <Transition name="choice">
    <div v-if="data" class="choice-wrap" @pointerdown.stop>
      <div class="choice-card">
        <div class="ch-head">
          <span class="ch-icon">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="6" cy="5" r="2" /><circle cx="18" cy="12" r="2" /><circle cx="6" cy="19" r="2" />
              <path d="M8 5h4a4 4 0 0 1 4 4v1M8 19h4a4 4 0 0 0 4-4v-1" />
            </svg>
          </span>
          <div class="ch-headtxt">
            <div class="ch-title">{{ data.question }}</div>
            <div v-if="data.context" class="ch-ctx">{{ data.context }}</div>
          </div>
          <button class="ch-x" :title="t('取消选择')" :aria-label="t('取消选择')" @click="cancel">
            <Icon name="close" :size="13" />
          </button>
        </div>

        <div class="ch-hint">{{ t('选一个方案继续，也可以自己写') }}</div>
        <div class="ch-options">
          <button
            v-for="(o, i) in data.options"
            :key="o.id"
            class="ch-opt"
            :class="{ on: picked === o.id }"
            :title="t('单击选中 · 双击直接采用方案 {n}', { n: String(i + 1) })"
            @click="picked = o.id"
            @dblclick="submit(o.id)"
          >
            <span class="ch-key">{{ i + 1 }}</span>
            <span class="ch-body">
              <span class="ch-opt-title">
                {{ o.title }}<em v-if="o.recommended" class="ch-rec">{{ t('推荐') }}</em>
              </span>
              <span v-if="o.detail" class="ch-opt-detail">{{ o.detail }}</span>
            </span>
            <span class="ch-check" :class="{ on: picked === o.id }">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 6 9 17l-5-5" />
              </svg>
            </span>
          </button>
        </div>

        <div class="ch-bottom">
          <template v-if="data.allow_custom !== false">
            <input
              v-if="!customOpen"
              class="ch-custom-trigger"
              readonly
              :placeholder="t('都不合适？点这里写你自己的想法…')"
              @click="openCustom"
            />
            <textarea
              v-else
              ref="ta"
              v-model="custom"
              class="ch-custom-input"
              rows="2"
              :placeholder="t('描述你想要的方案…（Ctrl+Enter 发送）')"
              @keydown.ctrl.enter.prevent="submitCustom"
            />
          </template>
          <span v-else class="ch-custom-off">{{ t('请选择一个方案') }}</span>
          <button
            class="ch-send"
            :disabled="busy || (!picked && !custom.trim())"
            @click="custom.trim() ? submitCustom() : submit()"
          >
            {{ busy ? t('已发送') : t('继续') }}
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.choice-wrap {
  /* 与输入卡同宽、同一中心线（变量定义在 #composer，继承至此） */
  max-width: var(--composer-w, 800px);
  margin: 0 auto 8px;
  padding: 0 4px;
}
.choice-card {
  padding: 12px 13px 11px;
  border-radius: 14px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-pop);
  animation: ch-in 0.18s var(--ease, cubic-bezier(0.2, 0.8, 0.2, 1)) both;
}
@keyframes ch-in {
  from {
    opacity: 0;
    transform: translateY(7px) scale(0.985);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.choice-leave-active {
  transition: opacity 0.14s ease, transform 0.14s ease;
}
.choice-leave-to {
  opacity: 0;
  transform: translateY(5px);
}

.ch-head {
  display: flex;
  align-items: flex-start;
  gap: 9px;
}
.ch-icon {
  flex: none;
  width: 25px;
  height: 25px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.12);
}
.ch-headtxt {
  flex: 1;
  min-width: 0;
}
.ch-title {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--txt);
  line-height: 1.5;
}
.ch-ctx {
  margin-top: 2px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--txt-dim);
}
.ch-x {
  flex: none;
  width: 23px;
  height: 23px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  color: var(--txt-faint);
}
.ch-x:hover {
  background: rgba(var(--accent-rgb), 0.08);
  color: var(--txt);
}
.ch-hint {
  margin: 9px 0 6px;
  font-size: 11px;
  color: var(--txt-faint);
}

.ch-options {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
/* 每个选项都清晰可见：明确的边框 + 亮文字，不再只有选中项「活着」 */
.ch-opt {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 10px;
  border-radius: 10px;
  border: 1px solid var(--border-strong);
  background: var(--bg);
  text-align: left;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
.ch-opt:hover {
  border-color: rgba(var(--accent-rgb), 0.45);
  background: rgba(var(--accent-rgb), 0.07);
}
.ch-opt.on {
  border-color: var(--accent);
  background: rgba(var(--accent-rgb), 0.13);
  box-shadow: 0 0 0 1px var(--accent), 0 4px 14px -6px rgba(var(--accent-rgb), 0.55);
}
.ch-key {
  flex: none;
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--txt-dim);
  background: rgba(var(--w-rgb), 0.1);
  border: 1px solid var(--line);
}
.ch-opt:hover .ch-key {
  color: var(--txt);
  border-color: rgba(var(--accent-rgb), 0.4);
}
.ch-opt.on .ch-key {
  color: #fff;
  background: linear-gradient(100deg, #6c7bff, #9a6cff);
  border-color: transparent;
}
.ch-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ch-opt-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 650;
  color: var(--txt);
}
.ch-rec {
  flex: none;
  padding: 1px 5px;
  border-radius: 5px;
  font-size: 10px;
  font-style: normal;
  font-weight: 700;
  line-height: 1.5;
  color: #fff;
  background: linear-gradient(100deg, #6c7bff, #9a6cff);
}
.ch-opt-detail {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--txt-dim);
}
.ch-check {
  flex: none;
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  border: 1px solid var(--border-strong);
  color: transparent;
}
.ch-check.on {
  border-color: var(--accent-text);
  background: var(--accent-text);
  color: var(--surface);
}

.ch-bottom {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  margin-top: 9px;
}
.ch-custom-trigger,
.ch-custom-input {
  flex: 1;
  min-width: 0;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: rgba(var(--accent-rgb), 0.03);
  color: var(--txt);
  font-size: 12px;
  padding: 7px 9px;
  outline: none;
  resize: none;
  font-family: inherit;
}
.ch-custom-trigger {
  cursor: text;
  height: 32px;
  color: var(--txt-faint);
}
.ch-custom-input:focus {
  border-color: rgba(var(--accent-rgb), 0.6);
}
.ch-custom-off {
  flex: 1;
  font-size: 11.5px;
  color: var(--txt-faint);
  padding-bottom: 8px;
}
.ch-send {
  flex: none;
  height: 32px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 700;
  color: #fff;
  background: linear-gradient(100deg, #6678ff, #8f6bff);
  transition: opacity 0.15s, transform 0.12s;
}
.ch-send:hover:not(:disabled) {
  opacity: 0.9;
}
.ch-send:active:not(:disabled) {
  transform: scale(0.97);
}
.ch-send:disabled {
  opacity: 0.42;
  cursor: default;
}
</style>
