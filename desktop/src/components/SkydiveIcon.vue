<script setup lang="ts">
import { SKYDIVE_FLOWER_D } from '../lib/skydiveShape'

withDefaults(defineProps<{ size?: number; active?: boolean }>(), { size: 22, active: false })
</script>

<template>
  <svg
    :width="size" :height="size" viewBox="0 0 24 24"
    :class="['skydive-flower-icon', { active }]" aria-hidden="true"
  >
    <path :d="SKYDIVE_FLOWER_D" fill="currentColor" fill-rule="evenodd" />
  </svg>
</template>

<style scoped>
.skydive-flower-icon { display: block; flex: none; transition: color .2s ease, transform .2s ease; }
.skydive-flower-icon.active { color: #2f9bff; }
</style>
