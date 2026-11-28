<script setup lang="ts">
import { ui } from '../lib/state'
import { closePairSheet } from '../lib/api'
import { useSheetDrag } from '../lib/sheetDrag'
import PairBox from './PairBox.vue'

const sheetEl = () => document.getElementById('pairSheet')
const { down: onHeadDown } = useSheetDrag(sheetEl, closePairSheet)
</script>

<template>
  <div id="pairSheet" class="sheet" :class="{ open: ui.pair }" :inert="!ui.pair">
    <div class="sheet-head" @pointerdown="onHeadDown">
      <button class="icon-btn" aria-label="关闭" @click="closePairSheet">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <h2>手机连接</h2>
      <span style="width: 32px"></span>
    </div>
    <div class="pair-sheet-body">
      <PairBox />
    </div>
  </div>
</template>

<style scoped>
.pair-sheet-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
</style>
