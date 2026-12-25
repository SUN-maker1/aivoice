<script setup lang="ts">
import { computed } from 'vue'
import { fileIconSvg, folderIconSvg } from '../lib/fileIcons'

const props = withDefaults(
  defineProps<{
    name: string
    dir?: boolean
    open?: boolean
    size?: number
  }>(),
  { size: 16 },
)

const svg = computed(() => (props.dir ? folderIconSvg(props.name, props.open) : fileIconSvg(props.name)))
</script>

<template>
  <span class="file-svg-icon" :style="{ width: size + 'px', height: size + 'px' }" v-html="svg" aria-hidden="true"></span>
</template>

<style scoped>
.file-svg-icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  vertical-align: middle;
}
.file-svg-icon :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}
</style>
