<script setup lang="ts">
import { sendMessage } from '../lib/chat'

const chips = ['帮我安排今天的工作', '用三句话解释量子纠缠', '练习一段英语口语对话']
</script>

<template>
  <div id="empty">
    <div class="logo">
      <svg width="34" height="34" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.2l2 6.3 6.3 2-6.3 2-2 6.3-2-6.3-6.3-2 6.3-2z" /></svg>
    </div>
    <h1>有什么可以帮你？</h1>
    <p>点右下角麦克风，直接对着手机说话</p>
    <div class="chips">
      <button v-for="c in chips" :key="c" class="chip" @click="sendMessage(c)">{{ c }}</button>
    </div>
  </div>
</template>
