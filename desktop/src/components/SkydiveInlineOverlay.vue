<script setup lang="ts">
import { onUnmounted, reactive } from 'vue'
import { skydiveState } from '../lib/skydiveBus'
import SkydiveWidget from './SkydiveWidget.vue'

const pos = reactive({ left: Math.round(window.innerWidth / 2), top: 8 })
let startPos = { left: pos.left, top: pos.top }

function onDragBegin() {
  startPos = { left: pos.left, top: pos.top }
}
function onDragTo(d: { dx: number; dy: number }) {
  pos.left = Math.min(window.innerWidth - 120, Math.max(120, startPos.left + d.dx))
  pos.top = Math.min(window.innerHeight - 60, Math.max(0, startPos.top + d.dy))
}
function onClose() {
  skydiveState.open = false
  skydiveState.native = false
}

onUnmounted(() => {
  skydiveState.open = false
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="skydiveState.open && !skydiveState.native"
      class="skw-inline-wrap"
      :style="{ left: pos.left + 'px', top: pos.top + 'px' }"
    >
      <SkydiveWidget
        :native="false"
        @close="onClose"
        @drag-begin="onDragBegin"
        @drag-to="onDragTo"
        @drag-end="() => {}"
      />
    </div>
  </Teleport>
</template>

<style scoped>
.skw-inline-wrap {
  position: fixed;
  transform: translateX(-50%);
  z-index: 950;
  padding: 14px 44px 28px;
  box-sizing: border-box;
  width: fit-content;
  background: transparent;
}
</style>
