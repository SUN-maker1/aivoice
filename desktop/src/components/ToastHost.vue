<script setup lang="ts">
import { toasts, dismissToast, ui } from '../lib/state'
</script>

<template>
  <div id="toast" :class="{ top: ui.toastTop }">
    <TransitionGroup name="ui-toast">
      <div v-for="t in toasts" :key="t.id" class="toast" :class="`k-${t.kind}`" role="status">
        <i v-if="t.kind !== 'info'" class="toast-dot" />
        <span class="toast-msg">{{ t.msg }}</span>
        <button v-if="t.action" type="button" class="toast-act" @click="t.action.run(); dismissToast(t.id)">
          {{ t.action.label }}
        </button>
      </div>
    </TransitionGroup>
  </div>
</template>
