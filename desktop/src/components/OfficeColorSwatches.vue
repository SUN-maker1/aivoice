<script setup lang="ts">
withDefaults(defineProps<{
  colors: string[]
  value?: string
  allowInherit?: boolean
  inheritLabel?: string
  label?: string
}>(), { allowInherit: false, inheritLabel: '跟随发色', label: '' })

const emit = defineEmits<{
  change: [val: string]
}>()

function onCustom(e: Event) {
  const v = (e.target as HTMLInputElement).value
  if (v) emit('change', v)
}
</script>

<template>
  <div class="ocs-wrap">
    <div v-if="label" class="ocs-label">{{ label }}</div>
    <div class="ocs-row">
      <button
        v-if="allowInherit"
        type="button"
        class="ocs-inherit"
        :class="{ on: !value }"
        title="颜色自动跟随发色变化"
        @click="emit('change', '')"
      >{{ inheritLabel }}</button>
      <button
        v-for="c in colors"
        :key="c"
        type="button"
        class="ocs-dot"
        :class="{ on: (value || '').toLowerCase() === c.toLowerCase() }"
        :style="{ background: c }"
        :title="c"
        @click="emit('change', c)"
      ></button>
      <label class="ocs-dot ocs-custom" title="自定义颜色">
        <input type="color" :value="value || colors[0] || '#ffffff'" @input="onCustom" />
        <span>+</span>
      </label>
    </div>
  </div>
</template>

<style scoped>
.ocs-wrap { display: flex; flex-direction: column; gap: 7px; }
.ocs-label { font-size: 12px; font-weight: 600; color: var(--txt); }
.ocs-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ocs-dot {
  position: relative; width: 27px; height: 27px; border-radius: 50%; padding: 0;
  border: 2px solid rgba(0, 0, 0, 0.12); cursor: pointer; transition: transform 0.12s;
}
.ocs-dot:hover { transform: scale(1.12); }
.ocs-dot.on { box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--accent); }
.ocs-custom {
  display: inline-flex; align-items: center; justify-content: center;
  background: conic-gradient(#ff8fab, #ffd166, #6bcb77, #9ad1ff, #c7b8ff, #ff8fab);
  color: #fff; font-weight: 700; font-size: 15px; text-shadow: 0 1px 2px rgba(0,0,0,0.35); cursor: pointer;
}
.ocs-custom input { position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; cursor: pointer; }
.ocs-inherit {
  height: 27px; padding: 0 10px; border-radius: 999px; font-size: 11px; cursor: pointer;
  border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim);
}
.ocs-inherit.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.12); color: var(--accent); font-weight: 600; }
</style>
