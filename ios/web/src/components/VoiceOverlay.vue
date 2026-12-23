<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { state, ui, toast } from '../lib/state'
import { closeVoice, beginHold, endHold, sendVoiceDraft, toggleVoiceMute, voiceQueue } from '../lib/recorder'
import { stopSpeaking } from '../lib/tts'

const expanded = ref(true)
const statusText = computed(
  () =>
    ({ idle: ui.voiceMuted ? '麦克风已静音' : '按住麦克风说话', listening: ui.voiceMuted ? '麦克风已静音' : '正在听…', thinking: '思考中…', speaking: '正在回答…' } as Record<string, string>)[
      ui.phase
    ] || '',
)
const modelName = computed(() => state.cfg.model || '语音模式')
const queueCount = computed(() => voiceQueue.filter((q) => q.convId === ui.voiceConvId).length)

function toggleSpeaker() {
  state.speakOn = !state.speakOn
  if (!state.speakOn) stopSpeaking()
  toast(state.speakOn ? '已开启播报' : '已关闭播报')
}
function onKeydown(e: KeyboardEvent) {
  if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) beginHold(e)
}
function onKeyup(e: KeyboardEvent) {
  if (e.key === ' ' || e.key === 'Enter') endHold()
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
  <section id="voice" :class="[{ show: ui.voiceOpen, collapsed: !expanded }, 'state-' + ui.phase]" aria-label="语音对话">
    <div class="voice-top">
      <div class="voice-heading">
        <button class="voice-collapse" :aria-expanded="expanded" aria-label="收起或展开语音面板" @click="expanded = !expanded">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path :d="expanded ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'" /></svg>
        </button>
        <span class="m">{{ modelName }}</span>
        <span class="voice-status">{{ statusText }}</span>
      </div>
      <div class="voice-actions">
        <button class="voice-action" :class="{ active: ui.voiceMuted }" :aria-pressed="ui.voiceMuted" @click="toggleVoiceMute">{{ ui.voiceMuted ? '取消静音' : '静音麦克风' }}</button>
        <button class="icon-btn" :aria-label="state.speakOn ? '关闭播报' : '开启播报'" @click="toggleSpeaker">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M18.5 5.5a9 9 0 0 1 0 13" /></svg>
        </button>
        <button class="icon-btn" aria-label="结束对话" @click="closeVoice">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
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
          <textarea v-model="ui.voiceDraft" rows="2" placeholder="语音进行中可打字补充…" aria-label="语音文字补充" @keydown.enter.exact.prevent="sendVoiceDraft"></textarea>
          <button class="voice-send" :disabled="!ui.voiceDraft.trim()" aria-label="发送文字补充" @click="sendVoiceDraft">发送</button>
        </div>
        <div class="voice-meta">
          <span>{{ state.realtimeMode ? '实时对话中，可直接说话' : '按住说话，松开即发送' }}</span>
          <span v-if="queueCount">排队 {{ queueCount }} · 答完自动发</span>
        </div>
      </div>
    </div>

    <div class="voice-bottom">
      <button id="voiceBtn" :class="{ holding: ui.holding, rec: ui.phase === 'listening' && !ui.voiceMuted }" :aria-label="state.realtimeMode ? '实时麦克风状态' : '按住说话'" @pointerdown.prevent="beginHold($event)" @keydown="onKeydown" @keyup="onKeyup">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5a3.3 3.3 0 0 0-3.3 3.3v6a3.3 3.3 0 0 0 6.6 0v-6A3.3 3.3 0 0 0 12 2.5z" /><path d="M19 11a7 7 0 0 1-14 0M12 18.2V21.5" /></svg>
      </button>
      <button class="voice-end" @click="closeVoice">结束对话</button>
    </div>
  </section>
</template>
