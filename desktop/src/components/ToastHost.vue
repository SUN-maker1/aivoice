<script setup lang="ts">
import { ui } from '../lib/state'
</script>

<template>
  <div id="toast" :class="{ show: ui.toastShow, top: ui.toastTop }">{{ ui.toastMsg }}</div>
</template>
