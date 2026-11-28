<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { activeConv } from '../lib/state'
import { listTrustedDevices } from '../lib/api'
import { shell, closePanel, persistShell, setPanelW } from '../lib/shell'
import Icon from './Icon.vue'
import PanelFiles from './PanelFiles.vue'
import PanelChanges from './PanelChanges.vue'
import PairBox from './PairBox.vue'

/** 右面板：文件（工作区树 + 预览）/ 变更（本对话 AI 读写过的文件）/ 远程（配对与在线设备） */

const changeCount = computed(() => {
  const c = activeConv()
  if (!c) return 0
  const set = new Set<string>()
  for (const m of c.messages) for (const f of m.wsFiles || []) set.add(f.path)
  return set.size
})

const phoneOnline = ref(0)
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void poll()
  timer = setInterval(() => void poll(), 15000)
})
onUnmounted(() => {
  if (timer) clearInterval(timer)
})
async function poll() {
  try {
    const list = await listTrustedDevices()
    phoneOnline.value = list.filter((d) => d.online).length
  } catch {
    /* 静默 */
  }
}

function setTab(t: 'files' | 'changes' | 'phone') {
  shell.tab = t
  persistShell()
}

/* 左边缘拖拽调宽：双击复位 372 */
function startResize(e: PointerEvent) {
  const el = e.currentTarget as HTMLElement
  el.setPointerCapture(e.pointerId)
  const move = (ev: PointerEvent) => setPanelW(window.innerWidth - ev.clientX)
  const up = () => {
    el.removeEventListener('pointermove', move)
    el.removeEventListener('pointerup', up)
    el.removeEventListener('pointercancel', up)
  }
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', up)
}
function resetW() {
  setPanelW(372)
}
</script>

<template>
  <aside v-if="shell.panel" class="rp">
    <div class="rp-resizer" title="拖拽调宽 · 双击复位" @pointerdown="startResize" @dblclick="resetW"></div>
    <div class="rp-head">
      <div class="rp-tabs">
        <button :class="{ on: shell.tab === 'files' }" @click="setTab('files')">
          <Icon name="folder" :size="14" /><span>文件</span>
        </button>
        <button :class="{ on: shell.tab === 'changes' }" @click="setTab('changes')">
          <Icon name="diff" :size="14" /><span>变更</span>
          <em v-if="changeCount">{{ changeCount }}</em>
        </button>
        <button :class="{ on: shell.tab === 'phone' }" @click="setTab('phone')">
          <Icon name="globe" :size="14" /><span>远程</span>
          <em v-if="phoneOnline">{{ phoneOnline }}</em>
        </button>
      </div>
      <button class="icon-btn" title="收起面板  Ctrl+Shift+E" @click="closePanel"><Icon name="close" :size="16" /></button>
    </div>
    <div class="rp-body">
      <PanelFiles v-if="shell.tab === 'files'" />
      <PanelChanges v-else-if="shell.tab === 'changes'" />
      <div v-else class="rp-scroll"><PairBox /></div>
    </div>
  </aside>
</template>

<style scoped>
.rp {
  position: relative;
}
/* 左边缘拖拽把手：命中区 7px，hover 显示 2px 强调线 */
.rp-resizer {
  position: absolute;
  left: -3px;
  top: 0;
  bottom: 0;
  width: 7px;
  cursor: col-resize;
  z-index: 5;
}
.rp-resizer::after {
  content: '';
  position: absolute;
  left: 3px;
  top: 0;
  bottom: 0;
  width: 2px;
  background: transparent;
}
.rp-resizer:hover::after {
  background: rgba(var(--accent-rgb), 0.4);
}
.rp-head {
  flex: none;
  height: 48px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 8px 0 10px;
  border-bottom: 1px solid var(--line);
}
.rp-tabs {
  flex: 1;
  display: flex;
  gap: 2px;
}
.rp-tabs button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  color: var(--txt-dim);
  font-size: 12.5px;
  font-weight: 500;
}
.rp-tabs button:hover {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
.rp-tabs button.on {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
.rp-tabs em {
  font-style: normal;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 8px;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 16px;
  text-align: center;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.16);
}
.rp-body {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.rp-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
</style>
