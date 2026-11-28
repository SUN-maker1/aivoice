<script setup lang="ts">
import { computed, onMounted, onUnmounted } from 'vue'
import { state, ui, toast } from '../lib/state'
import { closeVoice, beginHold, endHold } from '../lib/recorder'
import { stopSpeaking } from '../lib/tts'

const statusText = computed(
  () =>
    ({ idle: '按住麦克风说话', listening: '正在听…', thinking: '思考中…', speaking: '正在回答…' } as Record<string, string>)[
      ui.phase
    ] || '',
)

const modelName = computed(() => state.cfg.model || '语音模式')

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
  <div id="voice" :class="[{ show: ui.voiceOpen }, 'state-' + ui.phase]">
    <div class="voice-top">
      <button class="icon-btn" aria-label="关闭" @click="closeVoice">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <span class="m">{{ modelName }}</span>
      <button class="icon-btn" aria-label="播报开关" @click="toggleSpeaker">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M18.5 5.5a9 9 0 0 1 0 13" /></svg>
      </button>
    </div>

    <div class="orb-wrap" :style="{ '--lvl': ui.level.toFixed(3) }">
      <div class="orb">
        <div class="halo"></div>
        <div class="arc"></div>
        <div class="ring r1"></div>
        <div class="ring r2"></div>
        <div class="core"></div>
      </div>
    </div>

    <div class="voice-status">{{ statusText }}</div>
    <div v-show="ui.voiceText" class="voice-text" :class="{ dim: ui.voiceDim }">{{ ui.voiceText }}</div>

    <div class="voice-bottom">
      <button
        id="voiceBtn"
        :class="{ holding: ui.holding, rec: ui.phase === 'listening' }"
        aria-label="录音"
        @pointerdown.prevent="beginHold($event)"
        @keydown="onKeydown"
        @keyup="onKeyup"
      >
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5a3.3 3.3 0 0 0-3.3 3.3v6a3.3 3.3 0 0 0 6.6 0v-6A3.3 3.3 0 0 0 12 2.5z" /><path d="M19 11a7 7 0 0 1-14 0M12 18.2V21.5" /></svg>
      </button>
      <div class="voice-hint">{{ state.realtimeMode ? '实时对话中：直接说话即可，回答可随时打断 · 点麦克风结束' : '按住说话，松开即发送 · 播报中按下可打断' }}</div>
    </div>
  </div>
</template>
