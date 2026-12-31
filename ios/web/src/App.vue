<script setup lang="ts">

import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'

import { state, live, ui, loadStore, saveStore, newConv, activeConv, isTouch, syncToServer, toast } from './lib/state'
import { loadConfig, closeAll, saveToken, openWsSheet, startPairHeartbeat } from './lib/api'

import { resumeStoredTasks, sendMessage, scrollToBottom, pauseFollowBottom, updateJumpLatest, applyScrollPlan, compactConversationNow } from './lib/chat'
import { bottomGap, innerScrollConsumesWheel, isScrollUpKey, nextStickAfterScroll, planAnchorKeepScroll } from './lib/scrollFollow'
import { cancelDisclosureScroll, handleDisclosureClick } from './lib/disclosureScroll'

import { ensureTtsCtx } from './lib/tts'



import TopBar from './components/TopBar.vue'

import EmptyState from './components/EmptyState.vue'

import MessageRow from './components/MessageRow.vue'
import { MESSAGE_WINDOW_CAP, windowMessages, createMessageKeys } from './lib/messageWindow'

import Composer from './components/Composer.vue'

import GoalBar from './components/GoalBar.vue'

import PlanCard from './components/PlanCard.vue'

import AppDrawer from './components/AppDrawer.vue'

import SettingsSheet from './components/SettingsSheet.vue'

import ModelSheet from './components/ModelSheet.vue'

import ToolSheet from './components/ToolSheet.vue'

import KbSheet from './components/KbSheet.vue'

import FsSheet from './components/FsSheet.vue'

import WsSheet from './components/WsSheet.vue'


import PluginCenter from './components/PluginCenter.vue'

import PairSheet from './components/PairSheet.vue'

import PairJoin from './components/PairJoin.vue'

import CodeViewer from './components/CodeViewer.vue'

import VoiceOverlay from './components/VoiceOverlay.vue'

import QaRail from './components/QaRail.vue'

import ToastHost from './components/ToastHost.vue'

import EditSheet from './components/EditSheet.vue'

import CodeBlock from './components/CodeBlock.vue'

import { answerConfirm, answerChoice } from './lib/api'

import { startEvents } from './lib/events'



const conv = computed(() => activeConv())

const messages = computed(() => conv.value?.messages || [])

/* 长会话窗口化：与桌面端同一套算法，DOM 里最多挂 60 条；realIndex 保留原数组下标 */
const windowExpanded = ref(0)
const windowStart = computed(() => windowMessages(messages.value, windowExpanded.value).start)
const visibleMessages = computed(() => messages.value.slice(windowStart.value))
const hasEarlier = computed(() => windowStart.value > 0)
const msgKey = createMessageKeys<object>()
const realIndex = (i: number) => windowStart.value + i
function loadEarlier() {
  const sc = document.getElementById('scroller')
  // 与桌面一致：前插历史后保持当前第一条消息在屏幕上的位置不动，不往底部跳
  const anchor = document.querySelector<HTMLElement>('#messages .msg')
  const prevTop = sc?.scrollTop ?? 0
  const prevAnchorY = anchor?.getBoundingClientRect().top ?? 0
  windowExpanded.value += MESSAGE_WINDOW_CAP
  const restore = () => {
    if (!sc || !anchor) return
    const plan = planAnchorKeepScroll({
      prevScrollTop: prevTop,
      prevAnchorScreenTop: prevAnchorY,
      nextAnchorScreenTop: anchor.getBoundingClientRect().top,
      clientHeight: sc.clientHeight,
      scrollHeight: sc.scrollHeight,
      wasStick: false,
    })
    applyScrollPlan(plan.top, plan.stick)
    lastScrollTop = sc.scrollTop
  }
  nextTick(() => {
    restore()
    requestAnimationFrame(restore)
  })
}

const hasMessages = computed(() => messages.value.length > 0)

/* 流式中的临时消息只挂在发起它的那个会话上，切到别的会话不显示 */

const liveHere = computed(() => live.active && state.streamingConvId === (activeConv()?.id || ''))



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

    startEvents() // 口令就绪，立刻接上电脑端实时事件，不用等退避重连

  } else {

    tokenError.value = '口令不对，请再试一次'

  }

}



let lastScrollTop = 0
let userGestureUntil = 0
let wheelDownUntil = 0
let touchDownUntil = 0
let blockResumeUntil = 0
let scrollbarDragging = false
let touchY: number | null = null

function markUserGesture(ms = 700) { userGestureUntil = Date.now() + ms }
function hasUserGesture() { return scrollbarDragging || Date.now() < userGestureUntil }
function markScrollUpIntent() {
  const now = Date.now()
  blockResumeUntil = now + 800
  wheelDownUntil = 0
  touchDownUntil = 0
}
function stopOuterFollow() {
  pauseFollowBottom()
  lastScrollTop = document.getElementById('scroller')?.scrollTop ?? lastScrollTop
  updateJumpLatest()
}

function onScroll(e: Event) {
  const sc = e.target as HTMLElement
  if (!sc) return
  const top = sc.scrollTop
  const delta = top - lastScrollTop
  const now = Date.now()
  const next = nextStickAfterScroll({
    stick: ui.stick,
    gap: bottomGap({ scrollTop: top, scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight }),
    delta,
    userGesture: hasUserGesture(),
    downIntent: now < wheelDownUntil || now < touchDownUntil || scrollbarDragging,
    blockResume: now < blockResumeUntil,
  })
  if (next !== ui.stick) {
    if (!next) pauseFollowBottom()
    else { ui.stick = true; ui.lastUserScrollAt = 0 }
  }
  lastScrollTop = top
  ui.topbarScrolled = top > 4
  updateJumpLatest()
}

function onWheel(e: WheelEvent) {
  markUserGesture()
  cancelDisclosureScroll()
  if (e.deltaY === 0) return
  const sc = document.getElementById('scroller')
  // 滚轮上滚：即使鼠标停在内层可滚动区域上也先解除外层贴底跟随（passive 不拦截内层原生滚动），防流式期间外层被拉回底部
  if (e.deltaY < 0) {
    markScrollUpIntent()
    stopOuterFollow()
    return
  }
  if (innerScrollConsumesWheel(e.target, sc, e.deltaY)) return
  wheelDownUntil = Date.now() + 350
}

/** 点开/收起操作明细时的视口规则（桌面与手机一致）：
 *  - 点最底部（消息流末尾）的展开 → 视角往最下面走并贴底跟随；
 *  - 点中部的展开 → 只向下滚到能看清展开详情，不把标题顶出视口，也不拽到全篇底部；
 *  - 点不可展开行 / summary 内的复制预览按钮 → 不动滚动也不停跟随；
 *  - 「显示更早」类上方前插 → 锚点元素在屏幕上原地不动；
 *  - 高度过渡期间平滑跟滚，用户一滚轮/触摸立即停。 */
function onMessagesClick(e: MouseEvent) {
  handleDisclosureClick(e)
}

function onScrollerPointerDown(e: PointerEvent) {
  const sc = document.getElementById('scroller')
  if (!sc) return
  const r = sc.getBoundingClientRect()
  if (e.clientX >= r.right - 16) { scrollbarDragging = true; markUserGesture(1500) }
}
function onPointerRelease() {
  if (scrollbarDragging) markUserGesture(500)
  scrollbarDragging = false
}
function onScrollbarPointerMove(e: PointerEvent) {
  if (scrollbarDragging && e.buttons === 0) onPointerRelease()
}
function onScrollbarWindowBlur() {
  scrollbarDragging = false
}
function onScrollerTouchStart(e: TouchEvent) {
  touchY = e.touches[0]?.clientY ?? null
  markUserGesture(1000)
}
function onScrollerTouchMove(e: TouchEvent) {
  cancelDisclosureScroll()
  const y = e.touches[0]?.clientY
  if (y === undefined || touchY === null) return
  markUserGesture(1000)
  if (y - touchY > 4) {
    markScrollUpIntent()
    stopOuterFollow()
  } else if (y - touchY < -4) {
    touchDownUntil = Date.now() + 450
  }
  touchY = y
}
function onFollowKeydown(e: KeyboardEvent) {
  cancelDisclosureScroll()
  if (e.ctrlKey || e.metaKey || e.altKey) return
  const editable = !!((e.target as HTMLElement | null)?.closest?.('input,textarea,select,[contenteditable=true]'))
  if (editable) return
  if (isScrollUpKey(e.key, e.shiftKey)) {
    markUserGesture(1000)
    markScrollUpIntent()
    stopOuterFollow()
    return
  }
  if (e.key === 'PageDown' || e.key === 'End' || e.key === 'ArrowDown' || e.key === ' ') {
    markUserGesture(1000)
    wheelDownUntil = Date.now() + 400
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



function forkConv() {
  const c = activeConv()
  if (!c) return
  const id = 'conv_' + Math.random().toString(36).slice(2, 10)
  const copy = { ...c, id, title: c.title + ' · 分叉', ts: Date.now(), messages: c.messages.map((m) => ({ ...m })) }
  state.convs.unshift(copy)
  state.activeId = id
  saveStore()
  toast('已分叉会话：' + copy.title)
}
function rewind(idx: number) {
  const c = activeConv()
  if (!c || state.streaming) return
  // 回退到这条消息：截断 idx 之后的所有消息，保留 idx 本身作为上下文
  c.messages.splice(idx + 1)
  saveStore()
  nextTick(() => scrollToBottom(true))
  toast('已回退到这条消息，可重新提问')
}
function regenerate() {

  const c = activeConv()

  if (!c || state.streaming) return

  let i = c.messages.length - 1

  while (i >= 0 && c.messages[i].role !== 'user') i--

  if (i < 0) return

  const um = c.messages[i]

  // 当前回答存为该提问的分支（可随时切回）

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

function continueGeneration() {
  const c = activeConv()
  if (!c || state.streaming) return
  const last = c.messages[c.messages.length - 1]
  if (!last || last.role !== 'assistant' || !last.error) return
  last.error = undefined
  saveStore()
  void sendMessage('', { resume: true, continue: true, convId: c.id })
}



/** 第 i 条（助手）消息的分支信息：数量/当前指针/预览文本；没有分支返回 null（不显示切换器） */

const NO_BRANCH_PREVIEWS: string[] = []
const branchInfoCache = new WeakMap<object, { branches: any; active: any; info: { count: number; active: number; previews: string[] } }>()
function branchInfo(i: number) {
  const um = messages.value[i - 1]
  if (!um || um.role !== 'user' || !um.branches || !um.branches.length) return null
  const hit = branchInfoCache.get(um)
  if (hit && hit.branches === um.branches && hit.active === um.activeBranch) return hit.info
  const info = {
    count: um.branches.length,
    active: um.activeBranch ?? um.branches.length - 1,
    previews: um.branches.map((b: any) => {
      const txt = (b.content || '').replace(/\s+/g, ' ').trim()
      return txt ? txt.slice(0, 46) : b.images?.length ? '（图片）' : '（空）'
    }),
  }
  branchInfoCache.set(um, { branches: um.branches, active: um.activeBranch, info })
  return info
}



/** 切换某条提问的分支：把对应版本的回答替换到当前路径上 */

function switchBranch(userIdx: number, idx: number) {

  const c = activeConv()

  if (!c || state.streaming) return

  const um = c.messages[userIdx]

  if (!um?.branches || idx < 0 || idx >= um.branches.length) return

  um.activeBranch = idx

  c.messages.splice(userIdx + 1, 1, um.branches[idx])

  saveStore(true)

  navigator.vibrate?.(8)

  nextTick(() => scrollToBottom(false))

}



/* 切后台断流后自动续跑 */

function tryResumeStream() {
  void resumeStoredTasks()
}



/* AI 写文件确认卡：批准了服务端才真正落盘（人在环） */

function approveConfirm(session = false) {

  const c = state.pendingConfirm

  if (!c) return

  void answerConfirm(c.id, true, session)

  if (live.active) live.note = session ? '本次会话同类操作已放行…' : c.cmd ? '已批准，正在执行命令…' : '已批准，正在写入文件…'

}

function denyConfirm() {

  const c = state.pendingConfirm

  if (!c) return

  const why = window.prompt('为什么拒绝？填了会把原因发给 AI，让它按反馈调整方案（留空就是单纯拒绝）') || ''

  void answerConfirm(c.id, false)

  if (why.trim()) {
    const scope = c.cmd ? `命令「${c.cmd}」` : `对「${c.path || c.ws || '文件'}」的写入`
    state.prefill = { text: `我拒绝了${scope}。原因：${why.trim()}。请按这个反馈调整方案。`, seq: Date.now() }
  }

}



/* 方案选择：手机也能替电脑拍板（后端挂起 300s 等这一个回答） */

const choicePicked = ref('')

const choiceCustom = ref('')

const choiceCustomOpen = ref(false)

const choiceBusy = ref(false)

watch(

  () => state.pendingChoice?.id,

  () => {

    choicePicked.value = state.pendingChoice?.options.find((o) => o.recommended)?.id || ''

    choiceCustom.value = ''

    choiceCustomOpen.value = false

    choiceBusy.value = false

  },

  { immediate: true },

)

async function submitChoice(optionId = choicePicked.value, custom = '') {

  const c = state.pendingChoice

  if (!c || choiceBusy.value) return

  if (!optionId && !custom.trim()) {

    toast('选一个方案，或直接写下你的想法')

    return

  }

  choiceBusy.value = true

  await answerChoice(c.id, optionId, custom.trim())

  choiceBusy.value = false

}

function cancelChoice() {

  const c = state.pendingChoice

  if (!c) return

  state.pendingChoice = null

  void answerChoice(c.id, '', '')

}



function onVisible() {

  if (document.visibilityState === 'visible') {

    tryResumeStream()

    void syncToServer() // 回到前台同步一次，接上其它设备的改动

  }

}



function flushStore() {

  saveStore(true)

}



/* iOS 首次点击解锁音频播放 */

let audioUnlocked = false

function unlockAudio() {

  if (audioUnlocked) return

  audioUnlocked = true

  try {

    const Ctx = window.AudioContext || (window as any).webkitAudioContext

    if (!Ctx) return

    const c = new Ctx()

    c.resume().catch(() => {})

    const buf = c.createBuffer(1, 1, 22050)

    const src = c.createBufferSource()

    src.buffer = buf

    src.connect(c.destination)

    src.start(0)

    setTimeout(() => c.close().catch(() => {}), 400)

  } catch {

    /* ignore */

  }

}



/** 让应用高度始终等于「当前真正可见」的高度：

 *  iOS Safari 底部工具栏收起时布局视口不会跟着变，用 100% 会在底部留一条空白；

 *  键盘弹出时也需要缩短，否则输入框会被挡住。 */

let kbTimer: ReturnType<typeof setTimeout> | undefined

let scrollTimer: ReturnType<typeof setTimeout> | undefined

let kbWasOpen = false

let composerRO: ResizeObserver | null = null
let messagesRO: ResizeObserver | null = null



/** iOS 在输入框聚焦时会把整个页面往上顶（把光标滚进视野），

 *  导致固定顶栏被推出屏幕、消息文字顶到状态栏底下。

 *  我们本来就把 #app 缩到可视高度了，所以这里把页面滚动强制归零即可。 */

function resetPageScroll() {

  if (window.scrollY) window.scrollTo(0, 0)

  const se = document.scrollingElement as HTMLElement | null

  if (se && se.scrollTop) se.scrollTop = 0

}



function syncViewport() {

  const vv = (window as any).visualViewport

  const root = document.documentElement

  const kbOpen = !!vv && vv.height < window.innerHeight - 100

  // 只有键盘真正弹出时才用 visualViewport 缩短；平时交给 100dvh，

  // 避免 visualViewport 偶尔少算一截（浏览器工具栏/安全区）而永久留白。

  if (kbOpen) {

    clearTimeout(kbTimer)

    // 先挂上 transition 所在 class，并强制一次样式计算，

    // 否则同一帧内改高度不会有过渡（浏览器只算最终值，等于瞬跳）

    root.classList.add('kb-open')

    void root.offsetHeight

    const h = Math.round(vv!.height) + 'px'

    root.style.setProperty('--app-h', h)

    document.body.style.height = h

    resetPageScroll()

    requestAnimationFrame(resetPageScroll)

  } else {

    // 收起时先让高度带着过渡回到 100dvh，过渡结束再撤掉 kb-open

    clearTimeout(kbTimer)

    root.style.removeProperty('--app-h')

    document.body.style.height = ''

    kbTimer = setTimeout(() => root.classList.remove('kb-open'), 260)

  }

  // 键盘动画期间 vv 会连续触发，只在新状态落定时滚一次，避免抖动；

  // 并且只有原本就贴底才滚，保持用户的阅读位置。

  if (kbOpen !== kbWasOpen) {

    kbWasOpen = kbOpen

    clearTimeout(scrollTimer)

    scrollTimer = setTimeout(() => {

      // 键盘弹起/收起：只有原本贴底才跟随，用户在上方读历史时不强行拉到底；

      // 收起：只有原本贴底才滚，避免把正在读的位置拉走

      if (kbOpen && ui.stick) scrollToBottom(false, true)

      else if (ui.stick) scrollToBottom(true)

    }, 240)

  }

}



window.addEventListener('aivoice-compact', () => {
  if (state.activeId) void compactConversationNow(state.activeId)
})

onMounted(async () => {

  loadStore()

  await loadConfig()

  void syncToServer() // 开机即同步：本地会话上云，其它设备的会话接回来

  if (!state.convs.length) newConv()

  void resumeStoredTasks()

  nextTick(() => scrollToBottom(true))



  // 手机扫码关联：设备心跳（电脑端「手机连接」面板显示在线状态）

  startPairHeartbeat()

  // 扫码进来的一次性引导：口令已由 boot.ts 自动带入

  if (sessionStorage.getItem('aivoice.paired')) {

    sessionStorage.removeItem('aivoice.paired')

    toast('已关联电脑端：访问口令已自动填好', 4200)

  }

  // 配对链接带 #ws：直达工作区面板（绑工作区 → 下发任务）

  if (sessionStorage.getItem('aivoice.openws')) {

    sessionStorage.removeItem('aivoice.openws')

    setTimeout(() => openWsSheet(), 600)

  }



  document.addEventListener('pointerdown', unlockAudio, { once: true, capture: true })

  document.addEventListener('pointerdown', () => ensureTtsCtx(), { once: true, passive: true })

  document.addEventListener('visibilitychange', onVisible)

  window.addEventListener('online', tryResumeStream)

  window.addEventListener('focus', tryResumeStream)

  window.addEventListener('aivoice-plan-approved', (e: Event) => {
    const cid = String((e as CustomEvent).detail?.conv_id || "")
    if (!cid || cid !== state.activeId) return
    setTimeout(() => sendMessage("计划已批准，请按计划开始执行。"), 150)
  })
  window.addEventListener('beforeunload', flushStore)

  window.addEventListener('pagehide', flushStore)

  const vv = (window as any).visualViewport

  syncViewport()

  if (vv) {

    vv.addEventListener('resize', syncViewport)

    vv.addEventListener('scroll', syncViewport)

  }

  window.addEventListener('resize', syncViewport)

  window.addEventListener('orientationchange', syncViewport)

  window.addEventListener('pageshow', syncViewport)



  // 输入框高度会变（换行、清空、附件栏、键盘），底部整体会跟着上下动；

  // 只要用户本来是贴底看最新消息的，就继续保持贴底，别让刚发的消息被压住。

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

  // 与桌面一致：当前会话流式中内容增高（工具卡/思考等）且贴底时持续钉底
  const messagesEl = document.getElementById('messages')
  if (messagesEl && typeof ResizeObserver !== 'undefined') {
    messagesRO = new ResizeObserver(() => {
      if (liveHere.value && ui.stick) scrollToBottom(false)
    })
    messagesRO.observe(messagesEl)
  }

  const scrollerEl = document.getElementById('scroller')
  if (scrollerEl) {
    scrollerEl.addEventListener('wheel', onWheel, { passive: true, capture: true })
    scrollerEl.addEventListener('pointerdown', onScrollerPointerDown, { passive: true })
    scrollerEl.addEventListener('touchstart', onScrollerTouchStart, { passive: true })
    scrollerEl.addEventListener('touchmove', onScrollerTouchMove, { passive: true })
  }
  window.addEventListener('pointerup', onPointerRelease, { passive: true, capture: true })
  window.addEventListener('pointercancel', onPointerRelease, { passive: true, capture: true })
  window.addEventListener('pointermove', onScrollbarPointerMove, { passive: true, capture: true })
  window.addEventListener('blur', onScrollbarWindowBlur)
  window.addEventListener('keydown', onFollowKeydown)

  void isTouch

})



onUnmounted(() => {

  document.removeEventListener('visibilitychange', onVisible)

  window.removeEventListener('online', tryResumeStream)

  window.removeEventListener('focus', tryResumeStream)

  window.removeEventListener('beforeunload', flushStore)

  window.removeEventListener('pagehide', flushStore)

  window.removeEventListener('resize', syncViewport)

  window.removeEventListener('orientationchange', syncViewport)

  window.removeEventListener('pageshow', syncViewport)

  const scrollerEl0 = document.getElementById('scroller')
  if (scrollerEl0) {
    scrollerEl0.removeEventListener('wheel', onWheel, true)
    scrollerEl0.removeEventListener('pointerdown', onScrollerPointerDown)
    scrollerEl0.removeEventListener('touchstart', onScrollerTouchStart)
    scrollerEl0.removeEventListener('touchmove', onScrollerTouchMove)
  }
  window.removeEventListener('pointerup', onPointerRelease, true)
  window.removeEventListener('pointercancel', onPointerRelease, true)
  window.removeEventListener('pointermove', onScrollbarPointerMove, true)
  window.removeEventListener('blur', onScrollbarWindowBlur)
  window.removeEventListener('keydown', onFollowKeydown)
  composerRO?.disconnect()

  composerRO = null
  messagesRO?.disconnect()

  messagesRO = null

  const vv = (window as any).visualViewport

  if (vv) {

    vv.removeEventListener('resize', syncViewport)

    vv.removeEventListener('scroll', syncViewport)

  }

})

</script>



<template>

  <TopBar />



  <main id="scroller" @scroll.passive="onScroll">

    <EmptyState v-show="!hasMessages && !liveHere" />

    <div id="messages" @click.passive="onMessagesClick">

      <button v-if="hasEarlier" class="load-earlier" @click="loadEarlier">加载更早的消息</button>

      <MessageRow

        v-for="(m, i) in visibleMessages"

        :key="msgKey(m)"

        :role="m.role"

        :ts="m.ts"

        :content="m.content"

        :images="m.images"

        :files="m.files"

        :skill="m.skill"

        :sources="m.sources"

        :ws-files="m.wsFiles"

        :error="m.error"

        :reasoning="m.reasoning"

        :think-segs="m.thinkSegs"

        :reasoning-dur="m.reasoningDur"

        :todo="m.todo"

        :activity="m.activity"


          :widgets="m.widgets"

        :usage="m.usage"

        :elapsed="m.elapsed"

        :actions="m.role === 'assistant' && !!m.content && !m.error"

        :index="realIndex(i)"

        :branch-count="branchInfo(realIndex(i))?.count || 0"

        :branch-active="branchInfo(realIndex(i))?.active ?? -1"

        :branch-previews="branchInfo(realIndex(i))?.previews || NO_BRANCH_PREVIEWS"

        :can-regen="m.role === 'assistant' && realIndex(i) === messages.length - 1 && !state.streaming"

        :can-retry="m.role === 'assistant' && !!m.error && realIndex(i) === messages.length - 1 && !state.streaming"

        :can-continue="m.role === 'assistant' && !!m.error && !!m.content && realIndex(i) === messages.length - 1 && !state.streaming"

        @regenerate="regenerate"
          @continue="continueGeneration"
          @rewind="rewind"
          @fork="forkConv"

        @switch-branch="switchBranch(realIndex(i) - 1, $event)"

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


          :widgets="live.widgets || undefined"

        :note="live.note"

        :thinking="live.thinking"

        :running-tool="live.runningTool"

        :prep="live.prep"

        :usage="live.streaming ? null : live.usage"

        :live-sec="live.elapsedSec"

        :streaming="live.streaming"

      />

    </div>

  </main>



  <GoalBar :goal="state.goal" @update="state.goal = $event" />

  <PlanCard v-if="state.plan && state.plan.conv_id === state.activeId" :plan="state.plan" @done="state.plan = null" />

  <Composer />



  <QaRail />



  <div id="scrim" :class="{ show: ui.scrim }" @click="closeAll" />



  <div v-if="ui.tokenPrompt" class="token-gate">

    <div class="token-card">

      <h3>请输入访问口令</h3>

      <p>本服务已开启访问保护。口令在电脑端启动窗口里（[鉴权] 访问口令：开头那行），或在电脑端打开本页面，在「设置 → 通用 → 访问口令」里复制。新电脑首次启动时可在启动窗口里自己设一个口令；也可以把旧电脑的 config.json 拷到工程目录后重启服务。</p>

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



  <AppDrawer />

  <SettingsSheet />

  <ModelSheet />

  <ToolSheet />

  <KbSheet />

  <FsSheet />

  <WsSheet />


  <PluginCenter />

  <PairSheet />

  <PairJoin />

  <CodeViewer />

  <VoiceOverlay />

  <EditSheet />

  <ToastHost />



  <!-- AI 写文件确认卡：批准前服务端一直挂着等待，写入不会发生 -->

  <div v-if="state.pendingConfirm && state.pendingConfirm.convId === state.activeId" class="confirm-wrap">

    <div class="confirm-card">

      <div class="cf-head">

        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><path d="M12 18v-6M9.5 14.5L12 12l2.5 2.5" /></svg>

        <b>{{ state.pendingConfirm.cmd ? 'AI 请求执行命令' : 'AI 请求写入文件' }}</b>

      </div>

      <div class="cf-row"><span>工作区</span><i>{{ state.pendingConfirm.ws }}</i></div>

      <template v-if="state.pendingConfirm.cmd">

        <div class="cf-row"><span>命令</span><i class="cf-path">{{ state.pendingConfirm.cmd }}</i></div>

        <CodeBlock :text="state.pendingConfirm.preview" path="命令" :max-h="200" />

        <p class="cf-hint">批准后这条命令会在你的电脑上运行；拒绝则 AI 会换方式。</p>

      </template>

      <template v-else>

        <div class="cf-row"><span>文件</span><i class="cf-path">{{ state.pendingConfirm.path }}</i></div>

        <div class="cf-row">

          <span>方式</span>

          <i>{{ state.pendingConfirm.exists ? `覆盖已有文件（原 ${state.pendingConfirm.old_size} 字节）` : '新建文件' }} · {{ state.pendingConfirm.chars }} 字</i>

        </div>

        <CodeBlock

          :text="state.pendingConfirm.preview"

          :path="state.pendingConfirm.path"

          :max-h="200"

        />

        <p class="cf-hint">批准后内容会写入电脑上这个文件；拒绝则 AI 会换方式跟你确认。</p>

      </template>

      <div class="cf-btns">

        <button class="cf-deny" @click="denyConfirm">拒绝</button>

        <button class="cf-always" title="本次会话同类操作不再询问" @click="approveConfirm(true)">本次都允许</button>

        <button class="cf-ok" @click="approveConfirm()">{{ state.pendingConfirm.cmd ? '批准执行' : '批准写入' }}</button>

      </div>

    </div>

  </div>



  <!-- 方案选择卡：电脑端给出多个方案，手机也能直接拍板，选完电脑继续干活 -->

  <div v-if="state.pendingChoice && state.pendingChoice.convId === state.activeId" class="confirm-wrap">

    <div class="confirm-card choice-card">

      <div class="cf-head">

        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="2" /><circle cx="18" cy="12" r="2" /><circle cx="6" cy="19" r="2" /><path d="M8 5h4a4 4 0 0 1 4 4v1M8 19h4a4 4 0 0 0 4-4v-1" /></svg>

        <b>{{ state.pendingChoice.question }}</b>

      </div>

      <p v-if="state.pendingChoice.context" class="ch-ctx">{{ state.pendingChoice.context }}</p>

      <div class="ch-options">

        <button

          v-for="(o, i) in state.pendingChoice.options"

          :key="o.id"

          class="ch-opt"

          :class="{ on: choicePicked === o.id }"

          @click="choicePicked = o.id"

        >

          <span class="ch-key">{{ i + 1 }}</span>

          <span class="ch-body">

            <span class="ch-title">{{ o.title }}<em v-if="o.recommended" class="ch-rec">推荐</em></span>

            <span v-if="o.detail" class="ch-detail">{{ o.detail }}</span>

          </span>

        </button>

      </div>

      <input

        v-if="state.pendingChoice.allow_custom !== false"

        v-model="choiceCustom"

        class="ch-custom"

        placeholder="都不合适？写下你的想法…"

      />

      <div class="cf-btns">

        <button class="cf-deny" @click="cancelChoice">取消</button>

        <button

          class="cf-ok"

          :disabled="choiceBusy || (!choicePicked && !choiceCustom.trim())"

          @click="choiceCustom.trim() ? submitChoice('', choiceCustom) : submitChoice()"

        >

          {{ choiceBusy ? '已发送' : '继续' }}

        </button>

      </div>

    </div>

  </div>

</template>



<style scoped>

/* 访问口令弹窗：全屏盖住，口令对不上不让进 */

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

  width: min(360px, 100%);

  padding: 22px;

  border-radius: 18px;

  background: var(--surface);

  border: 1px solid var(--line);

  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);

}

.token-card h3 {

  margin: 0 0 8px;

  font-size: 17px;

}

.token-card p {

  margin: 0 0 14px;

  font-size: 12.5px;

  line-height: 1.65;

  color: var(--txt-dim);

}

.token-card input {

  width: 100%;

  height: 42px;

  padding: 0 12px;

  border-radius: 12px;

  border: 1px solid var(--line);

  background: var(--surface-2);

  color: var(--txt);

  font-size: 15px;

}

.token-card button {

  width: 100%;

  height: 42px;

  margin-top: 10px;

  border-radius: 12px;

  background: var(--accent);

  color: #fff;

  font-size: 15px;

  font-weight: 600;

}

.token-card button:disabled {

  opacity: 0.45;

}

.token-err {

  margin-top: 8px;

  font-size: 12px;

  color: #d9534f;

}



/* 写文件确认卡 */

.confirm-wrap {

  position: fixed;

  inset: 0;

  z-index: 230;

  display: flex;

  align-items: flex-end;

  justify-content: center;

  padding: 18px;

  padding-bottom: calc(18px + var(--safe-b));

  background: rgba(0, 0, 0, 0.45);

}

.confirm-card {

  width: min(420px, 100%);

  max-height: 82vh;

  overflow-y: auto;

  padding: 18px;

  border-radius: 18px;

  background: var(--surface);

  border: 1px solid var(--line);

  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.4);

  animation: cfpop 0.22s cubic-bezier(0.2, 0.9, 0.3, 1) both;

}

@keyframes cfpop {

  from {

    opacity: 0;

    transform: translateY(16px) scale(0.98);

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

  font-size: 15.5px;

}

.cf-row {

  display: flex;

  gap: 10px;

  padding: 3.5px 0;

  font-size: 12.5px;

}

.cf-row span {

  flex: none;

  color: var(--txt-faint);

  width: 40px;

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

}

.cf-code {

  margin: 10px 0 0;

}

.cf-hint {

  margin: 10px 0 0;

  font-size: 11px;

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

  height: 44px;

  border-radius: 13px;

  font-size: 15px;

  font-weight: 600;

}

.cf-deny {

  background: var(--surface-2);

  border: 1px solid var(--line);

  color: var(--txt-dim);

}

.cf-always {

  background: rgba(var(--accent-rgb), 0.12);

  border: 1px solid rgba(var(--accent-rgb), 0.4);

  color: var(--accent-text);

}

.cf-ok {

  background: var(--accent);

  color: #fff;

}

.cf-ok:disabled {

  opacity: 0.45;

}



/* 方案选择卡（手机底部浮层，沿用确认卡的壳） */

.ch-ctx {

  margin: -4px 0 12px;

  font-size: 12.5px;

  line-height: 1.6;

  color: var(--txt-faint);

}

.ch-options {

  display: flex;

  flex-direction: column;

  gap: 8px;

}

.ch-opt {

  display: flex;

  align-items: flex-start;

  gap: 10px;

  width: 100%;

  padding: 11px 12px;

  border-radius: 12px;

  border: 1px solid var(--line);

  background: rgba(var(--accent-rgb), 0.03);

  text-align: left;

}

.ch-opt.on {

  border-color: var(--accent);

  background: rgba(var(--accent-rgb), 0.11);

}

.ch-key {

  flex: none;

  width: 21px;

  height: 21px;

  display: inline-flex;

  align-items: center;

  justify-content: center;

  border-radius: 7px;

  font-size: 11px;

  font-weight: 700;

  color: var(--txt-faint);

  background: rgba(var(--accent-rgb), 0.1);

}

.ch-opt.on .ch-key {

  color: #fff;

  background: var(--accent);

}

.ch-body {

  flex: 1;

  min-width: 0;

  display: flex;

  flex-direction: column;

  gap: 3px;

}

.ch-title {

  font-size: 14px;

  font-weight: 650;

  color: var(--txt);

}

.ch-rec {

  margin-left: 7px;

  padding: 1px 6px;

  border-radius: 5px;

  font-size: 10px;

  font-style: normal;

  color: #fff;

  background: linear-gradient(100deg, #6c7bff, #9a6cff);

}

.ch-detail {

  font-size: 12px;

  line-height: 1.5;

  color: var(--txt-dim);

}

.ch-custom {

  width: 100%;

  height: 42px;

  margin-top: 10px;

  padding: 0 11px;

  border-radius: 11px;

  border: 1px solid var(--line);

  background: var(--surface-2);

  color: var(--txt);

  font-size: 13px;

  outline: none;

}

.ch-custom:focus {

  border-color: var(--accent);

}

.load-earlier {
  display: block;
  margin: 0 auto 14px;
  padding: 6px 14px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--txt-dim);
  font-size: 12px;
  cursor: pointer;
}

.load-earlier:active { background: rgba(var(--w-rgb), .08); }

</style>

