<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { state, live, ui, codeView, loadStore, saveStore, newConv, activeConv, syncToServer, toast } from './lib/state'
import { loadConfig, closeAll, saveToken, openWsSheet, startPairHeartbeat, openSettings, answerConfirm } from './lib/api'
import { sendMessage, scrollToBottom, updateJumpLatest, isProgrammaticScroll } from './lib/chat'
import { ensureTtsCtx } from './lib/tts'
import { openVoice, beginHold, endHold } from './lib/recorder'
import { palette, closePalette, togglePalette, toggleSidebar, togglePanel, shell } from './lib/shell'
import { startPairWatch } from './lib/pairwatch'
import { startMascot, stopMascot } from './lib/mascot'

import TitleBar from './components/TitleBar.vue'
import Sidebar from './components/Sidebar.vue'
import ConvHeader from './components/ConvHeader.vue'
import Welcome from './components/Welcome.vue'
import MessageRow from './components/MessageRow.vue'
import Composer from './components/Composer.vue'
import RightPanel from './components/RightPanel.vue'
import CommandPalette from './components/CommandPalette.vue'
import PairModal from './components/PairModal.vue'
import SettingsSheet from './components/SettingsSheet.vue'
import ModelSheet from './components/ModelSheet.vue'
import ToolSheet from './components/ToolSheet.vue'
import KbSheet from './components/KbSheet.vue'
import FsSheet from './components/FsSheet.vue'
import WsSheet from './components/WsSheet.vue'
import PairSheet from './components/PairSheet.vue'
import SkillSheet from './components/SkillSheet.vue'
import CodeViewer from './components/CodeViewer.vue'
import VoiceOverlay from './components/VoiceOverlay.vue'
import ToastHost from './components/ToastHost.vue'
import EditSheet from './components/EditSheet.vue'
import CodeBlock from './components/CodeBlock.vue'
import RemotePage from './components/RemotePage.vue'

/**
 * 桌面壳层：侧栏 ｜ 对话区（头部 / 消息流 / 输入卡） ｜ 右面板
 * 业务逻辑（会话同步、分支、确认卡、断流续跑）原样沿用手机端实现。
 */

const conv = computed(() => activeConv())
const messages = computed(() => conv.value?.messages || [])
const hasMessages = computed(() => messages.value.length > 0)
/** 空会话：欢迎 + 输入框居中成一组（WorkBuddy 式），头部也减到最简 */
const isEmpty = computed(() => !hasMessages.value && !live.active)
/* 流式状态只属于发起它的那个对话：切到别的对话时，实时输出/确认卡/选择卡不再跟着显示 */
const liveHere = computed(() => live.active && state.streamingConvId === (activeConv()?.id || ''))
const cardHere = computed(() => !!state.pendingConfirm && state.streamingConvId === (activeConv()?.id || ''))

/* ---------------- 访问口令弹窗 ---------------- */
const tokenInput = ref('')
const tokenError = ref('')
async function submitToken() {
  const t = tokenInput.value.trim()
  if (!t) return
  saveToken(t)
  tokenError.value = ''
  await loadConfig()
  if (!ui.tokenPrompt) {
    tokenInput.value = ''
  } else {
    tokenError.value = '口令不对，请再试一次'
  }
}

let lastScrollTop = 0
let lastScrollHeight = 0
function onScroll(e: Event) {
  const sc = e.target as HTMLElement
  const sh = sc.scrollHeight
  // 两类「假上滑」必须忽略，否则流式输出会被它们解除贴底（焦点不跟输出走）：
  // 1. 程序自己打的滚动（scrollToBottom 打了时间戳）
  // 2. 内容回缩——流式 markdown 重排/代码块闭合会让 scrollHeight 变小，
  //    浏览器把 scrollTop 钳小，数值上跟「用户往上滚」一模一样
  const shrink = lastScrollHeight > 0 && sh < lastScrollHeight - 1
  lastScrollHeight = sh
  if (isProgrammaticScroll() || shrink) {
    lastScrollTop = sc.scrollTop
    updateJumpLatest()
    return
  }
  const near = sh - sc.scrollTop - sc.clientHeight < 90
  const goingUp = sc.scrollTop < lastScrollTop - 2 && !near
  // 只有「用户往上滚」才解除跟随并留时间戳；程序钉底产生的滚动事件（向下）绝不误关
  if (goingUp) {
    ui.stick = false
    ui.lastUserScrollAt = Date.now()
  } else if (near) {
    ui.stick = true
  }
  lastScrollTop = sc.scrollTop
  updateJumpLatest()
}
function onWheel(e: WheelEvent) {
  // 代码块等内层滚动区里的上滑交给内层容器，别误解除主贴底
  if ((e.target as HTMLElement | null)?.closest?.('.code-body')) return
  // 滚轮向上 = 用户明确想离开底部
  if (e.deltaY < 0) {
    ui.stick = false
    ui.lastUserScrollAt = Date.now()
  }
}

watch(
  () => state.activeId,
  () => nextTick(() => scrollToBottom(true)),
)

function onEdit(index: number, content: string, images?: string[]) {
  ui.editIndex = index
  ui.editText = content
  ui.editImages = images || []
  ui.scrim = true
}

function regenerate() {
  const c = activeConv()
  if (!c || state.streaming) return
  let i = c.messages.length - 1
  while (i >= 0 && c.messages[i].role !== 'user') i--
  if (i < 0) return
  const um = c.messages[i]
  if (i + 1 < c.messages.length && c.messages[i + 1].role === 'assistant') {
    const cur = c.messages[i + 1]
    if (!um.branches) um.branches = []
    if (!um.branches.includes(cur)) um.branches.push(cur)
    um.activeBranch = um.branches.indexOf(cur)
  }
  c.messages.splice(i + 1)
  saveStore()
  sendMessage('', { resume: true })
}

function branchInfo(i: number) {
  const um = messages.value[i - 1]
  if (!um || um.role !== 'user' || !um.branches || !um.branches.length) return null
  return {
    count: um.branches.length,
    active: um.activeBranch ?? um.branches.length - 1,
    previews: um.branches.map((b) => {
      const t = (b.content || '').replace(/\s+/g, ' ').trim()
      return t ? t.slice(0, 46) : b.images?.length ? '（图片）' : '（空）'
    }),
  }
}

function switchBranch(userIdx: number, idx: number) {
  const c = activeConv()
  if (!c || state.streaming) return
  const um = c.messages[userIdx]
  if (!um?.branches || idx < 0 || idx >= um.branches.length) return
  um.activeBranch = idx
  c.messages.splice(userIdx + 1, 1, um.branches[idx])
  saveStore(true)
  nextTick(() => scrollToBottom(false))
}

/* 切后台断流后自动续跑 */
function tryResumeStream() {
  const info = state.resumeTask
  if (!info || !info.taskId || state.streaming) return
  if (document.visibilityState === 'hidden') return
  state.resumeTask = null
  if (info.convId !== state.activeId) return
  setTimeout(() => sendMessage('', { resume: true, taskId: info.taskId }), 200)
}

/* AI 写文件 / 执行命令确认卡 */
function approveConfirm() {
  const c = state.pendingConfirm
  if (!c) return
  void answerConfirm(c.id, true)
  if (live.active) live.note = c.cmd ? '已批准，正在执行命令…' : '已批准，正在写入文件…'
}
function denyConfirm() {
  const c = state.pendingConfirm
  if (!c) return
  void answerConfirm(c.id, false)
}

function onVisible() {
  if (document.visibilityState === 'visible') {
    tryResumeStream()
    void syncToServer()
  }
}

function flushStore() {
  saveStore(true)
}

/* ---------------- 全局快捷键 ---------------- */
function isTyping(t: EventTarget | null) {
  const el = t as HTMLElement | null
  if (!el || !el.tagName) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}
function anyOverlay() {
  return (
    ui.settings || ui.modelSheet || ui.toolSheet || ui.kbSheet || ui.fsSheet || ui.wsSheet || ui.pair ||
    ui.editIndex >= 0 || !!state.pendingConfirm || !!state.pendingChoice || codeView.open
  )
}
function newChat() {
  if (state.streaming) state.abort?.abort()
  const ff = state.folderFilter
  newConv(ff && ff !== '__ungrouped__' ? ff : undefined)
}

let spaceHeld = false
function onKeydown(e: KeyboardEvent) {
  const mod = e.ctrlKey || e.metaKey
  const k = e.key
  if (mod && !e.shiftKey && !e.altKey && (k === 'k' || k === 'K')) {
    e.preventDefault()
    togglePalette()
    return
  }
  if (mod && e.shiftKey && !e.altKey && (k === 'O' || k === 'o')) {
    e.preventDefault()
    if (!anyOverlay()) newChat()
    return
  }
  if (mod && !e.shiftKey && !e.altKey && (k === 'b' || k === 'B')) {
    e.preventDefault()
    toggleSidebar()
    return
  }
  if (mod && e.shiftKey && !e.altKey && (k === 'E' || k === 'e')) {
    e.preventDefault()
    togglePanel()
    return
  }
  if (mod && !e.shiftKey && !e.altKey && k === ',') {
    e.preventDefault()
    openSettings(false)
    return
  }
  if (k === 'Escape') {
    if (palette.open) {
      e.preventDefault()
      closePalette()
    }
    return
  }
  // 按住 Space 说话（输入框外、无弹层、非实时语音模式）
  if (k === ' ' && !mod && !e.shiftKey && !e.altKey && !isTyping(e.target) && !palette.open && !ui.voiceOpen && !anyOverlay() && !state.realtimeMode && shell.page !== 'remote') {
    e.preventDefault()
    if (e.repeat || spaceHeld) return
    spaceHeld = true
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    openVoice()
    beginHold()
  }
}
function onKeyup(e: KeyboardEvent) {
  if (e.key === ' ' && spaceHeld) {
    spaceHeld = false
    endHold()
  }
}
function releaseSpace() {
  if (spaceHeld) {
    spaceHeld = false
    endHold()
  }
}

/* ---------------- 生命周期 ---------------- */
let composerRO: ResizeObserver | null = null
let messagesRO: ResizeObserver | null = null

onMounted(async () => {
  loadStore()
  await loadConfig()
  // 先等同步回来再决定要不要新建：否则新设备首开会在会话到达前先建一个空「新对话」并同步上去
  await syncToServer()
  if (!state.convs.length) newConv()
  nextTick(() => scrollToBottom(true))

  startPairHeartbeat()
  startPairWatch()
  startMascot()
  if (sessionStorage.getItem('aivoice.paired')) {
    sessionStorage.removeItem('aivoice.paired')
    toast('已连接电脑端服务：访问口令已自动同步', 4200)
  }
  if (sessionStorage.getItem('aivoice.openws')) {
    sessionStorage.removeItem('aivoice.openws')
    setTimeout(() => openWsSheet(), 600)
  }

  document.addEventListener('pointerdown', () => ensureTtsCtx(), { once: true, passive: true })
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('online', tryResumeStream)
  window.addEventListener('focus', tryResumeStream)
  window.addEventListener('beforeunload', flushStore)
  window.addEventListener('pagehide', flushStore)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('keyup', onKeyup)
  window.addEventListener('blur', releaseSpace)

  const composerEl = document.getElementById('composer')
  if (composerEl && typeof ResizeObserver !== 'undefined') {
    let prevH = composerEl.offsetHeight
    composerRO = new ResizeObserver(() => {
      const h = composerEl.offsetHeight
      if (Math.abs(h - prevH) < 1) return
      prevH = h
      if (ui.stick) requestAnimationFrame(() => scrollToBottom(false))
    })
    composerRO.observe(composerEl)
  }

  // 消息区内容增高时贴底钉住：流式输出/思考链/任务清单的增长不触发 scroll 事件，
  // 只靠 scrollToBottom 的调用点会漏，内容一长 stick 就被甩出 90px 阈值而失效。
  const scrollerEl = document.getElementById('scroller')
  if (scrollerEl) scrollerEl.addEventListener('wheel', onWheel, { passive: true })

  const messagesEl = document.getElementById('messages')
  if (messagesEl && typeof ResizeObserver !== 'undefined') {
    messagesRO = new ResizeObserver(() => {
      if (state.streaming && ui.stick) scrollToBottom(false)
    })
    messagesRO.observe(messagesEl)
  }
})

onUnmounted(() => {
  stopMascot()
  document.removeEventListener('visibilitychange', onVisible)
  window.removeEventListener('online', tryResumeStream)
  window.removeEventListener('focus', tryResumeStream)
  window.removeEventListener('beforeunload', flushStore)
  window.removeEventListener('pagehide', flushStore)
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('keyup', onKeyup)
  window.removeEventListener('blur', releaseSpace)
  const scrollerEl0 = document.getElementById('scroller')
  if (scrollerEl0) scrollerEl0.removeEventListener('wheel', onWheel)
  composerRO?.disconnect()
  composerRO = null
  messagesRO?.disconnect()
  messagesRO = null
})
</script>

<template>
  <TitleBar />

  <div class="app-body">
  <Sidebar />

  <div class="main-col">
    <template v-if="shell.page === 'remote'">
      <RemotePage />
    </template>
    <template v-else>
    <ConvHeader :empty="isEmpty" />
    <div class="main-row">
    <div class="center" :class="{ 'is-empty': isEmpty }">
    <main id="scroller" @scroll.passive="onScroll">
      <Welcome v-if="!hasMessages && !liveHere" />
      <div id="messages">
        <MessageRow
          v-for="(m, i) in messages"
          :key="i"
          :role="m.role"
          :ts="m.ts"
          :content="m.content"
          :images="m.images"
          :files="m.files"
          :sources="m.sources"
          :ws-files="m.wsFiles"
          :error="m.error"
          :reasoning="m.reasoning"
          :think-segs="m.thinkSegs"
          :reasoning-dur="m.reasoningDur"
          :todo="m.todo"
          :activity="m.activity"
          :usage="m.usage"
          :elapsed="m.elapsed"
          :actions="m.role === 'assistant' && !!m.content"
          :index="i"
          :branch-count="branchInfo(i)?.count || 0"
          :branch-active="branchInfo(i)?.active ?? -1"
          :branch-previews="branchInfo(i)?.previews || []"
          :can-regen="m.role === 'assistant' && i === messages.length - 1 && !state.streaming"
          @regenerate="regenerate"
          @switch-branch="switchBranch(i - 1, $event)"
          @edit="onEdit"
        />
        <MessageRow
          v-if="liveHere"
          role="assistant"
          :content="live.text"
          :sources="live.sources"
          :error="live.error"
          :reasoning="live.reasoning"
          :reasoning-dur="live.reasoningDur"
          :reasoning-sec="live.reasoningSec"
          :think-segs="live.thinkSegs"
          :ws-files="live.wsFiles || undefined"
          :todo="live.todo"
          :activity="live.activity"
          :note="live.note"
          :thinking="live.thinking"
          :running-tool="live.runningTool"
          :usage="live.streaming ? null : live.usage"
          :live-sec="live.elapsedSec"
          :streaming="live.streaming"
        />
      </div>
    </main>

    <Composer />

    <!-- 中视图面板：不再盖全窗的弹窗，而是占据中间列（「手机连接」页同款体验） -->
    <SkillSheet class="as-page" />
    <CommandPalette class="as-page" />
    </div>
    <RightPanel />
    </div>
    </template>
  </div>
  </div>

  <div id="scrim" :class="{ show: ui.scrim }" @click="closeAll" />

  <div v-if="ui.tokenPrompt" class="token-gate">
    <div class="token-card">
      <h3>请输入访问口令</h3>
      <p>
        本服务已开启访问保护。口令在电脑端启动时的控制台里（[鉴权] 访问口令：开头那行），或在「设置 → 通用 → 访问口令」里查看。
      </p>
      <input
        v-model="tokenInput"
        type="text"
        placeholder="访问口令"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        @keydown.enter="submitToken"
      />
      <button :disabled="!tokenInput.trim()" @click="submitToken">进入</button>
      <div v-if="tokenError" class="token-err">{{ tokenError }}</div>
    </div>
  </div>

  <PairModal />
  <SettingsSheet />
  <ModelSheet />
  <ToolSheet />
  <KbSheet />
  <FsSheet />
  <WsSheet />
  <PairSheet />
  <CodeViewer />
  <VoiceOverlay />
  <EditSheet />
  <ToastHost />

  <!-- AI 写文件确认卡：批准前服务端一直挂着等待，写入不会发生 -->
  <div v-if="state.pendingConfirm && cardHere" class="confirm-wrap">
    <div class="confirm-card">
      <div class="cf-head">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><path d="M12 18v-6M9.5 14.5L12 12l2.5 2.5" /></svg>
        <b>{{ state.pendingConfirm.cmd ? 'AI 请求执行命令' : 'AI 请求写入文件' }}</b>
      </div>
      <div class="cf-row"><span>工作区</span><i>{{ state.pendingConfirm.ws }}</i></div>
      <template v-if="state.pendingConfirm.cmd">
        <div class="cf-row"><span>命令</span><i class="cf-path">{{ state.pendingConfirm.cmd }}</i></div>
        <CodeBlock :text="state.pendingConfirm.preview" path="命令" :max-h="220" />
      </template>
      <template v-else>
        <div class="cf-row"><span>文件</span><i class="cf-path">{{ state.pendingConfirm.path }}</i></div>
        <div class="cf-row">
          <span>方式</span>
          <i>{{ state.pendingConfirm.exists ? `覆盖已有文件（原 ${state.pendingConfirm.old_size} 字节）` : '新建文件' }} · {{ state.pendingConfirm.chars }} 字</i>
        </div>
        <CodeBlock :text="state.pendingConfirm.preview" :path="state.pendingConfirm.path" :max-h="220" />
      </template>
            <div class="cf-btns">
        <button class="cf-deny" @click="denyConfirm">拒绝</button>
        <button class="cf-ok" @click="approveConfirm">{{ state.pendingConfirm.cmd ? '批准执行' : '批准写入' }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 访问口令弹窗 */
.token-gate {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--bg);
}
.token-card {
  width: min(380px, 100%);
  padding: 24px;
  border-radius: var(--radius-l);
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
}
.token-card h3 {
  margin: 0 0 8px;
  font-size: 16px;
}
.token-card p {
  margin: 0 0 14px;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--txt-dim);
}
.token-card input {
  width: 100%;
  height: 38px;
  padding: 0 12px;
  border-radius: var(--radius);
  border: 1px solid var(--border-strong);
  background: var(--surface-2);
  color: var(--txt);
  font-size: 14px;
  outline: none;
}
.token-card input:focus {
  border-color: rgba(var(--accent-rgb), 0.6);
}
.token-card button {
  width: 100%;
  height: 38px;
  margin-top: 10px;
  border-radius: var(--radius);
  background: var(--accent);
  color: #fff;
  font-size: 14px;
  font-weight: 600;
}
.token-card button:disabled {
  opacity: 0.45;
}
.token-err {
  margin-top: 8px;
  font-size: 12px;
  color: var(--danger);
}

/* 写文件确认卡：居中对话框 */
.confirm-wrap {
  position: fixed;
  inset: 0;
  z-index: 230;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.45);
}
.confirm-card {
  width: min(520px, 100%);
  max-height: 82vh;
  overflow-y: auto;
  padding: 20px 22px;
  border-radius: var(--radius-l);
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
  animation: cfpop 0.2s var(--ease) both;
}
@keyframes cfpop {
  from {
    opacity: 0;
    transform: translateY(10px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.cf-head {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-bottom: 12px;
  color: var(--txt);
}
.cf-head b {
  font-size: 15px;
}
.cf-row {
  display: flex;
  gap: 10px;
  padding: 3px 0;
  font-size: 12.5px;
}
.cf-row span {
  flex: none;
  color: var(--txt-faint);
  width: 44px;
}
.cf-row i {
  flex: 1;
  min-width: 0;
  font-style: normal;
  color: var(--txt-dim);
  overflow: hidden;
  text-overflow: ellipsis;
}
.cf-row .cf-path {
  white-space: nowrap;
  direction: rtl;
  text-align: left;
  font-family: var(--font-mono);
}
.cf-hint {
  margin: 10px 0 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--txt-faint);
}
.cf-btns {
  display: flex;
  gap: 10px;
  margin-top: 14px;
}
.cf-btns button {
  flex: 1;
  height: 38px;
  border-radius: var(--radius);
  font-size: 14px;
  font-weight: 600;
}
.cf-deny {
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--txt-dim);
}
.cf-deny:hover {
  background: var(--surface-3);
  color: var(--txt);
}
.cf-ok {
  background: var(--accent);
  color: #fff;
}
.cf-ok:hover {
  filter: brightness(1.08);
}
</style>
