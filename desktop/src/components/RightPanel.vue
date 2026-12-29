<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { activeConv } from '../lib/state'
import { shell, closePanel, closePanelTab, resetPanelW, setPanelW, setPanelTab, toggleSidebar, type PanelTab } from '../lib/shell'
import { withViewTransition } from '../lib/motion'
import { uiSound } from '../lib/sound'
import Icon from './Icon.vue'
import UiIconButton from './ui/UiIconButton.vue'
import PanelFiles from './PanelFiles.vue'
import PanelCode from './PanelCode.vue'
import PanelBash from './PanelBash.vue'
import PanelTodo from './PanelTodo.vue'
import PanelPreview from './PanelPreview.vue'
import PanelAgents from './PanelAgents.vue'
import PanelArtifacts from './PanelArtifacts.vue'
import PanelComputer from './PanelComputer.vue'

/** 右面板：文件 / 代码（本轮变更 + Git 仓库）/ 终端 / 子代理 / 产物 / 预览 */

/** 每个可关闭标签的展示元数据；顺序固定，供「添加面板」菜单按此列出未打开的项。
 *  做成 computed：切换界面语言后标签文案实时更新。 */
const TAB_META = computed<{ key: PanelTab; label: string; icon: string; title: string }[]>(() => [
  { key: 'files', label: t('文件'), icon: 'folder', title: t('工作区文件') },
  { key: 'code', label: t('代码'), icon: 'diff', title: t('代码：本轮 AI 改动 + Git 仓库状态') },
  { key: 'terminal', label: t('终端'), icon: 'terminal', title: t('终端') },
  { key: 'todo', label: t('进度'), icon: 'check', title: t('当前进度：AI 维护的任务清单') },
  { key: 'agents', label: t('子代理'), icon: 'brain', title: t('子代理：看每个后台子任务做了什么') },
  { key: 'artifacts', label: t('产物'), icon: 'layers', title: t('产物：按任务归档计划 / 验收报告 / 截图证据') },
  { key: 'preview', label: t('预览'), icon: 'globe', title: t('在右视图直接打开网页 / 工作区 HTML 看效果') },
  { key: 'computer', label: t('电脑'), icon: 'monitor', title: t('Computer Use 实时监视：AI 每步操作画面、点击位置与一键急停') },
])
const metaOf = (tab: PanelTab) => TAB_META.value.find((m) => m.key === tab)!
/** Kimi Code 式「+」面板菜单：每个视图都列出来，标快捷键；已打开的打勾，点一下直接切过去 */
const PANEL_KEYS: Partial<Record<PanelTab, string>> = {
  code: 'Ctrl Shift G',
  preview: 'Ctrl T',
  terminal: 'Ctrl `',
  files: '',
  todo: '',
  agents: '',
  artifacts: '',
}
const addOpen = ref(false)
function addTab(t: PanelTab) {
  setPanelTab(t)
  addOpen.value = false
}
function addSidebar() {
  toggleSidebar()
  addOpen.value = false
}
/** 点菜单外 / Esc 收起。之前弹层挂在可横向滚动的 .rp-tabs 里，被 overflow 裁掉，看着像「+ 没用」 */
function onGlobalDown(e: PointerEvent) {
  if (!addOpen.value) return
  const t = e.target as HTMLElement
  if (t.closest('.rp-add-pop') || t.closest('.rp-add')) return
  addOpen.value = false
}
function onGlobalKey(e: KeyboardEvent) {
  if (addOpen.value && e.key === 'Escape') addOpen.value = false
}

const changeCount = computed(() => {
  const c = activeConv()
  if (!c) return 0
  const set = new Set<string>()
  for (const m of c.messages) for (const f of m.wsFiles || []) set.add(f.path)
  return set.size
})

function setTab(t: PanelTab) {
  if (t === shell.tab) return
  uiSound('tap')
  // 切页走 View Transitions：面板内容区做共享元素补间
  withViewTransition(() => {
    setPanelTab(t)
  })
}
/** 业务事件（预览/子代理/产物/验收）打开某页时，确保该标签出现在可关闭标签栏里 */
function ensureTab(t: PanelTab) {
  if (!shell.openTabs.includes(t)) shell.openTabs.push(t)
}

/** 模型调用 ws_preview 时：切到预览页并传地址（组件按需挂载，监听必须放在常驻的这里） */
const previewRequest = ref<{ url: string; content?: string; convId?: string; seq: number } | null>(null)
let previewSeq = 0
function openPreview() {
  // 预览与其它页签共用统一宽度，点开不再改变面板大小；需要宽视口时点预览页内的放大按钮。
  setPanelTab('preview')
  ensureTab('preview')
}
function onPreviewEvent(e: Event) {
  const url = String((e as CustomEvent).detail?.url || '').trim()
  const content = String((e as CustomEvent).detail?.content || '')
  // 原来只认 url（if !url return），导致「无工作区、模型直接贴 HTML 代码块」自动预览被丢弃。
  // PanelPreview 支持纯 content（走 srcdoc），所以 url 或 content 有一个就该打开右视图。
  if (!url && !content.trim()) return
  openPreview()
  previewRequest.value = {
    url,
    content,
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
/** 点后台 Agent 胶囊里的某个子项：切到「子代理」页并定位到那一个（PanelAgents 按需挂载，监听放这里） */
const agentRequest = ref<{ id: string; seq: number } | null>(null)
let agentSeq = 0
function onAgentEvent(e: Event) {
  const id = String((e as CustomEvent).detail?.id || '').trim()
  if (!id) return
  setPanelTab('agents')
  ensureTab('agents')
  agentRequest.value = { id, seq: ++agentSeq }
}
/** 生成新产物（计划批准 / 验收报告 / 截图批注）：切到「产物」页并定位到那一条 */
const artifactRequest = ref<{ id: string; kind?: string; seq: number } | null>(null)
let artifactSeq = 0
function onArtifactEvent(e: Event) {
  const id = String((e as CustomEvent).detail?.id || '').trim()
  if (!id) return
  setPanelTab('artifacts')
  ensureTab('artifacts')
  artifactRequest.value = { id, kind: String((e as CustomEvent).detail?.kind || ''), seq: ++artifactSeq }
}
/** 用户说「验收一下」/点验收按钮：切到预览页让 PanelPreview 出带图报告 */
const verifyRequest = ref<{ seq: number; convId?: string } | null>(null)
let verifySeq = 0
function onVerifyEvent(e: Event) {
  openPreview()
  verifyRequest.value = { convId: String((e as CustomEvent).detail?.convId || ''), seq: ++verifySeq }
}
onMounted(() => {
  window.addEventListener('aivoice-preview', onPreviewEvent)
  window.addEventListener('aivoice-browser', onBrowserEvent)
  window.addEventListener('aivoice-agent', onAgentEvent)
  window.addEventListener('aivoice-artifact', onArtifactEvent)
  window.addEventListener('aivoice-verify', onVerifyEvent)
  window.addEventListener('pointerdown', onGlobalDown, true)
  window.addEventListener('keydown', onGlobalKey)
})
onUnmounted(() => {
  window.removeEventListener('aivoice-preview', onPreviewEvent)
  window.removeEventListener('aivoice-browser', onBrowserEvent)
  window.removeEventListener('aivoice-agent', onAgentEvent)
  window.removeEventListener('aivoice-artifact', onArtifactEvent)
  window.removeEventListener('aivoice-verify', onVerifyEvent)
  window.removeEventListener('pointerdown', onGlobalDown, true)
  window.removeEventListener('keydown', onGlobalKey)
})

/* 左边缘拖拽调宽：双击复位 372 */
function startResize(e: PointerEvent) {
  const el = e.currentTarget as HTMLElement
  el.setPointerCapture(e.pointerId)
  document.documentElement.classList.add('layout-dragging')
  // rAF 节流 + 非响应式 CSS 变量更新：pointermove 每帧只改宽度变量，松手才写回 Vue 状态与 localStorage
  let rafId = 0
  let pendingW = 0
  let moved = false
  const flush = () => {
    rafId = 0
    setPanelW(pendingW, false)
  }
  const move = (ev: PointerEvent) => {
    moved = true
    pendingW = window.innerWidth - ev.clientX
    if (!rafId) rafId = requestAnimationFrame(flush)
  }
  const up = () => {
    el.removeEventListener('pointermove', move)
    el.removeEventListener('pointerup', up)
    el.removeEventListener('pointercancel', up)
    document.documentElement.classList.remove('layout-dragging')
    if (!moved) return // 双击复位会连带两次空 pointerdown/up：不能把 pendingW=0 当成拖拽结果写回去
    if (rafId) cancelAnimationFrame(rafId)
    setPanelW(pendingW) // persist=true：松手提交状态并落盘
  }
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', up)
}
function resetW() {
  resetPanelW()
}
</script>

<template>
  <Transition name="rp-panel">
  <aside v-if="shell.panel" class="rp">
    <div class="rp-resizer" :title="t('拖拽调宽 · 双击复位')" @pointerdown="startResize" @dblclick="resetW"></div>
    <div class="rp-head">
      <div class="rp-tabs">
        <!-- Kimi Code 式：只渲染已打开的标签，每个都能单独 × 关掉 -->
        <div
          v-for="tab in shell.openTabs"
          :key="tab"
          class="rp-tab"
          :class="{ on: shell.tab === tab }"
          :title="metaOf(tab).title"
        >
          <button class="rp-tab-main" @click="setTab(tab)">
            <Icon :name="metaOf(tab).icon" :size="14" /><span>{{ metaOf(tab).label }}</span>
            <em v-if="tab === 'code' && changeCount">{{ changeCount }}</em>
          </button>
          <button class="rp-tab-x" :title="t('关闭 {name}', { name: metaOf(tab).label })" @click="closePanelTab(tab)">×</button>
        </div>
        <!-- 添加/切换面板：菜单挂在滚动容器外面，避免被 overflow-x 裁掉（原来点 + 没反应） -->
        <div class="rp-add-wrap">
          <button class="rp-add" :title="t('面板 / 视图（Kimi Code 式菜单）')" @click.stop="addOpen = !addOpen">+</button>
        </div>
      </div>
      <div v-if="addOpen" class="rp-add-pop" @pointerdown.stop @click.stop>
        <div class="rp-add-title">{{ t('面板 / 视图') }}</div>
        <button
          v-for="m in TAB_META"
          :key="m.key"
          :class="{ on: shell.panel && shell.tab === m.key }"
          @click="addTab(m.key)"
        >
          <Icon :name="m.icon" :size="13" />
          <span>{{ m.key === 'code' ? t('改动') : m.key === 'preview' ? t('浏览器') : m.label }}</span>
          <em v-if="m.key === 'code' && changeCount">{{ changeCount }}</em>
          <kbd v-if="PANEL_KEYS[m.key]">{{ PANEL_KEYS[m.key] }}</kbd>
          <Icon v-else-if="shell.panel && shell.tab === m.key" name="check" :size="12" class="rp-add-check" />
        </button>
        <div class="rp-add-sep"></div>
        <button @click="addSidebar">
          <Icon name="sidebar" :size="13" /><span>{{ t('侧边聊天') }}</span><kbd>Alt Ctrl B</kbd>
        </button>
        <button @click="closePanel(); addOpen = false">
          <Icon name="close" :size="13" /><span>{{ t('收起右面板') }}</span><kbd>Ctrl Shift E</kbd>
        </button>
      </div>
      <UiIconButton :label="t('收起面板  Ctrl+Shift+E')" @click="closePanel"><Icon name="close" :size="16" /></UiIconButton>
    </div>
    <div class="rp-body">
      <PanelFiles v-if="shell.tab === 'files'" />
      <PanelCode v-else-if="shell.tab === 'code'" />
      <PanelBash v-else-if="shell.tab === 'terminal'" />
      <PanelTodo v-else-if="shell.tab === 'todo'" />
      <PanelAgents v-else-if="shell.tab === 'agents'" :request="agentRequest" />
      <PanelArtifacts v-else-if="shell.tab === 'artifacts'" :request="artifactRequest" />
      <PanelComputer v-else-if="shell.tab === 'computer'" />
      <PanelPreview v-else :request="previewRequest" :browser="browserRequest" :verify="verifyRequest" />
    </div>
  </aside>
  </Transition>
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
  position: relative; /* 「+」菜单的定位锚点：绝不能放进 .rp-tabs 的 overflow 容器里 */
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
  /* 页签多了横向滚动，不再裁掉最后的页签（「产物」被 × 挡住的修复） */
  overflow-x: auto;
  scrollbar-width: none;
}
.rp-tabs::-webkit-scrollbar {
  display: none;
}
/* 可关闭标签：主体可点切换，右侧 × 单独关闭（hover 才显形，选中时常驻） */
.rp-tab {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 30px;
  border-radius: 8px;
  color: var(--txt-dim);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.rp-tab:hover {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
.rp-tab.on {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
.rp-tab-main {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 100%;
  padding: 0 4px 0 8px;
  color: inherit;
}
.rp-tab-x {
  width: 18px;
  height: 18px;
  margin: 0 4px 0 0;
  border-radius: 5px;
  color: var(--txt-faint);
  font-size: 14px;
  line-height: 1;
  opacity: 0;
  transition: opacity 0.15s, background 0.15s;
}
.rp-tab:hover .rp-tab-x,
.rp-tab.on .rp-tab-x {
  opacity: 1;
}
.rp-tab-x:hover {
  background: rgba(var(--w-rgb), 0.12);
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
/* 「+」添加面板 */
.rp-add-wrap { position: relative; flex: none; }
.rp-add {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  color: var(--txt-dim);
  font-size: 16px;
}
.rp-add:hover { background: rgba(var(--w-rgb), 0.08); color: var(--txt); }
.rp-add-pop {
  position: absolute;
  top: 42px;
  left: 10px;
  z-index: var(--z-modal);
  min-width: 230px;
  max-height: min(70vh, 460px);
  overflow-y: auto;
  padding: 6px;
  border-radius: 10px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-pop);
}
.rp-add-title {
  padding: 3px 8px 7px;
  color: var(--txt-faint);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
}
.rp-add-sep { height: 1px; margin: 5px 4px; background: var(--line); }
.rp-add-pop button.on { background: rgba(var(--accent-rgb), 0.1); color: var(--accent-text); }
.rp-add-pop kbd {
  margin-left: auto;
  padding: 2px 5px;
  border: 1px solid var(--line);
  border-radius: 4px;
  color: var(--txt-faint);
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  white-space: nowrap;
}
.rp-add-pop button.on kbd { border-color: rgba(var(--accent-rgb), 0.35); color: var(--accent-text); }
.rp-add-check { margin-left: auto; color: var(--accent); }
.rp-add-pop em {
  font-style: normal;
  min-width: 16px;
  padding: 0 5px;
  border-radius: 8px;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.16);
  font-size: 10.5px;
  text-align: center;
}
.rp-add-pop button {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 9px;
  border-radius: 7px;
  color: var(--txt);
  font-size: 12.5px;
  text-align: left;
  white-space: nowrap;
}
.rp-add-pop button:hover { background: rgba(var(--w-rgb), 0.08); }
.rp-body {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  /* 切页时作为共享元素参与 View Transitions 补间 */
  view-transition-name: rp-body;
}
.rp-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
</style>
