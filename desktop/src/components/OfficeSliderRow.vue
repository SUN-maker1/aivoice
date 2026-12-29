<script setup lang="ts">
import type { SliderDef } from '../lib/officeAvatarParts'

defineProps<{
  spec: SliderDef
  value: number
}>()
const emit = defineEmits<{
  change: [val: number]
}>()

function onInput(e: Event) {
  emit('change', Number((e.target as HTMLInputElement).value))
}
</script>

<template>
  <div class="osr-row" :title="spec.label + '（双击标签复位）'">
    <div class="osr-top">
      <span @dblclick="emit('change', spec.def)">{{ spec.label }}</span>
      <b>{{ value }}</b>
    </div>
    <input type="range" min="0" max="100" step="1" :value="value" @input="onInput" @dblclick="emit('change', spec.def)" />
    <div v-if="spec.leftHint || spec.rightHint" class="osr-hints">
      <small>{{ spec.leftHint || '' }}</small>
      <small>{{ spec.rightHint || '' }}</small>
    </div>
  </div>
</template>

<style scoped>
.osr-row { display: flex; flex-direction: column; gap: 3px; padding: 6px 9px 5px; border-radius: 10px; background: var(--surface); border: 1px solid var(--line); }
.osr-top { display: flex; align-items: center; justify-content: space-between; font-size: 11.5px; color: var(--txt); }
.osr-top span { font-weight: 500; cursor: default; user-select: none; }
.osr-top b { font-size: 10.5px; color: var(--accent); font-variant-numeric: tabular-nums; font-weight: 600; }
.osr-row input[type='range'] { width: 100%; height: 16px; margin: 0; accent-color: var(--accent); cursor: pointer; }
.osr-hints { display: flex; justify-content: space-between; font-size: 9.5px; color: var(--txt-faint, var(--txt-dim)); margin-top: -2px; }
.osr-hints small { font-size: 9.5px; }
</style>
