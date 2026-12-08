<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { activeConv } from '../lib/state'
import { shell, closePanel, persistShell, setPanelW } from '../lib/shell'
import Icon from './Icon.vue'
import PanelFiles from './PanelFiles.vue'
import PanelChanges from './PanelChanges.vue'
import PanelGit from './PanelGit.vue'
import PanelBash from './PanelBash.vue'
import PanelPreview from './PanelPreview.vue'

/** 右面板：文件 / 变更（本对话 AI 读写过）/ 源代码管理（真 git）/ 终端 / 预览 */

const changeCount = computed(() => {
  const c = activeConv()
  if (!c) return 0
  const set = new Set<string>()
  for (const m of c.messages) for (const f of m.wsFiles || []) set.add(f.path)
  return set.size
})

function setTab(t: 'files' | 'changes' | 'git' | 'terminal' | 'preview') {
  shell.tab = t
  persistShell()
}

/** 模型调用 ws_preview 时：切到预览页并传地址（组件按需挂载，监听必须放在常驻的这里） */
const previewRequest = ref<{ url: string; content?: string; convId?: string; seq: number } | null>(null)
let previewSeq = 0
function openPreview() {
  shell.panel = true
  shell.tab = 'preview'
  persistShell()
}
function onPreviewEvent(e: Event) {
  const url = String((e as CustomEvent).detail?.url || '').trim()
  if (!url) return
  openPreview()
  previewRequest.value = {
    url,
    content: String((e as CustomEvent).detail?.content || ''),
    convId: String((e as CustomEvent).detail?.convId || ''),
    seq: ++previewSeq,
  }
}
/** ws_browser：模型驱动右视图预览页。PanelPreview 按需挂载，监听放常驻的这里。 */
const browserRequest = ref<Record<string, any> | null>(null)
let browserSeq = 0
function onBrowserEvent(e: Event) {
  const d = (e as CustomEvent).detail
  if (!d || !d.action) return
  openPreview()
  browserRequest.value = { ...d, seq: ++browserSeq }
}
onMounted(() => {
  window.addEventListener('aivoice-preview', onPreviewEvent)
  window.addEventListener('aivoice-browser', onBrowserEvent)
})
onUnmounted(() => {
  window.removeEventListener('aivoice-preview', onPreviewEvent)
  window.removeEventListener('aivoice-browser', onBrowserEvent)
})

/* 左边缘拖拽调宽：双击复位 372 */
function startResize(e: PointerEvent) {
  const el = e.currentTarget as HTMLElement
  el.setPointerCapture(e.pointerId)
  // rAF 节流：pointermove 频率高于屏幕刷新率，每帧最多改一次布局；
  // 拖拽期间不写 localStorage（同步 JSON 落盘是卡顿主因），松手时补一次
  let rafId = 0
  let pendingW = 0
  const flush = () => {
    rafId = 0
    setPanelW(pendingW, false)
  }
  const move = (ev: PointerEvent) => {
    pendingW = window.innerWidth - ev.clientX
    if (!rafId) rafId = requestAnimationFrame(flush)
  }
  const up = () => {
    el.removeEventListener('pointermove', move)
    el.removeEventListener('pointerup', up)
    el.removeEventListener('pointercancel', up)
    if (rafId) cancelAnimationFrame(rafId)
    setPanelW(pendingW) // persist=true：松手落盘
  }
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', up)
}
function resetW() {
  setPanelW(340)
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
        <button :class="{ on: shell.tab === 'git' }" @click="setTab('git')" title="源代码管理（真 Git 状态 / 提交 / 分支）">
          <Icon name="bolt" :size="14" /><span>源代码</span>
        </button>
        <button :class="{ on: shell.tab === 'terminal' }" @click="setTab('terminal')">
          <Icon name="terminal" :size="14" /><span>终端</span>
        </button>
        <button :class="{ on: shell.tab === 'preview' }" @click="setTab('preview')" title="在右视图直接打开网页 / 工作区 HTML 看效果">
          <Icon name="globe" :size="14" /><span>预览</span>
        </button>
      </div>
      <button class="icon-btn" title="收起面板  Ctrl+Shift+E" @click="closePanel"><Icon name="close" :size="16" /></button>
    </div>
    <div class="rp-body">
      <PanelFiles v-if="shell.tab === 'files'" />
      <PanelChanges v-else-if="shell.tab === 'changes'" />
      <PanelGit v-else-if="shell.tab === 'git'" />
      <PanelBash v-else-if="shell.tab === 'terminal'" />
      <PanelPreview v-else :request="previewRequest" :browser="browserRequest" />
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
  min-width: 0; /* 面板窄时绝不撑破头部（原生窗口按钮区还要占右侧） */
  display: flex;
  gap: 2px;
  overflow: hidden;
}
.rp-tabs button {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 8px;
  border-radius: 8px;
  color: var(--txt-dim);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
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
