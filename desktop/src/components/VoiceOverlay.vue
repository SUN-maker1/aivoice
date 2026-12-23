<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { state, ui, toast, sendQueue } from '../lib/state'
import { closeVoice, beginHold, endHold, sendVoiceDraft, toggleVoiceMute } from '../lib/recorder'
import { stopSpeaking } from '../lib/tts'
import UiIconButton from './ui/UiIconButton.vue'

const expanded = ref(true)
const statusText = computed(
  () =>
    ({ idle: ui.voiceMuted ? t('麦克风已静音') : t('按住麦克风说话'), listening: ui.voiceMuted ? t('麦克风已静音') : t('正在听…'), thinking: t('思考中…'), speaking: t('正在回答…') } as Record<string, string>)[
      ui.phase
    ] || '',
)
const modelName = computed(() => state.cfg.model || t('语音模式'))
const queueCount = computed(() => sendQueue.filter((q) => q.convId === ui.voiceConvId).length)

function toggleSpeaker() {
  state.speakOn = !state.speakOn
  if (!state.speakOn) stopSpeaking()
  toast(state.speakOn ? t('已开启播报') : t('已关闭播报'))
}
function onKeydown(e: KeyboardEvent) {
  if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) beginHold(e)
}
function onKeyup(e: KeyboardEvent) {
  if (e.key === ' ' || e.key === 'Enter') endHold()
}
function endConversation() {
  closeVoice()
}
onMounted(() => {
  window.addEventListener('pointerup', endHold)
  window.addEventListener('pointercancel', endHold)
})
onUnmounted(() => {
  window.removeEventListener('pointerup', endHold)
  window.removeEventListener('pointercancel', endHold)
})
</script>

<template>
  <section id="voice" :class="[{ show: ui.voiceOpen, collapsed: !expanded }, 'state-' + ui.phase]" :aria-label="t('语音对话')">
    <div class="voice-top">
      <div class="voice-heading">
        <button class="voice-collapse" :aria-expanded="expanded" :aria-label="t('收起或展开语音面板')" @click="expanded = !expanded">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path :d="expanded ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'" /></svg>
        </button>
        <span class="m">{{ modelName }}</span>
        <span class="voice-status">{{ statusText }}</span>
      </div>
      <div class="voice-actions">
        <button class="voice-action" :class="{ active: ui.voiceMuted }" :aria-pressed="ui.voiceMuted" @click="toggleVoiceMute">{{ ui.voiceMuted ? t('取消静音') : t('静音麦克风') }}</button>
        <UiIconButton :label="state.speakOn ? t('关闭播报') : t('开启播报')" @click="toggleSpeaker">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M18.5 5.5a9 9 0 0 1 0 13" /></svg>
        </UiIconButton>
        <UiIconButton :label="t('结束对话')" @click="endConversation">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </UiIconButton>
      </div>
    </div>

    <div v-show="expanded" class="voice-body">
      <div class="orb-wrap" :style="{ '--lvl': ui.level.toFixed(3) }">
        <div class="orb">
          <div class="halo"></div><div class="arc"></div><div class="ring r1"></div><div class="ring r2"></div><div class="core"></div>
        </div>
      </div>
      <div class="voice-conversation">
        <div v-show="ui.voiceText" class="voice-text" :class="{ dim: ui.voiceDim }">{{ ui.voiceText }}</div>
        <div class="voice-compose">
          <textarea v-model="ui.voiceDraft" rows="2" :placeholder="t('语音进行中可打字补充…')" :aria-label="t('语音文字补充')" @keydown.enter.exact.prevent="sendVoiceDraft"></textarea>
          <button class="voice-send" :disabled="!ui.voiceDraft.trim()" :aria-label="t('发送文字补充')" @click="sendVoiceDraft">{{ t('发送') }}</button>
        </div>
        <div class="voice-meta">
          <span>{{ state.realtimeMode ? t('实时对话中，可直接说话') : t('按住说话，松开即发送') }}</span>
          <span v-if="queueCount">{{ t('排队 {n} · 答完自动发', { n: String(queueCount) }) }}</span>
        </div>
      </div>
    </div>

    <div class="voice-bottom">
      <button id="voiceBtn" :class="{ holding: ui.holding, rec: ui.phase === 'listening' && !ui.voiceMuted }" :aria-label="state.realtimeMode ? t('实时麦克风状态') : t('按住说话')" @pointerdown.prevent="beginHold($event)" @keydown="onKeydown" @keyup="onKeyup">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5a3.3 3.3 0 0 0-3.3 3.3v6a3.3 3.3 0 0 0 6.6 0v-6A3.3 3.3 0 0 0 12 2.5z" /><path d="M19 11a7 7 0 0 1-14 0M12 18.2V21.5" /></svg>
      </button>
      <button class="voice-end" @click="endConversation">{{ t('结束对话') }}</button>
    </div>
  </section>
</template>
