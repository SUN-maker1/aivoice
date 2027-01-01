<script setup lang="ts">


import { t } from './lib/i18n'
import { computed, nextTick, onBeforeUpdate, onMounted, onUnmounted, onUpdated, ref, watch } from 'vue'


import { state, ui, codeView, loadStore, saveStore, newConv, activeConv, syncToServer, toast, liveFor, type Msg } from './lib/state'

import { loadConfig, closeAll, saveToken, openWsSheet, startPairHeartbeat } from './lib/api'


import { sendMessage, scrollToBottom, pinBottomImmediate, pauseFollowBottom, updateJumpLatest, applyScrollPlan, resumeStoredTasks, compactConversationNow, isProgrammaticScroll } from './lib/chat'
import { bottomGap, innerScrollConsumesWheel, isScrollUpKey, nextStickAfterScroll, planAnchorKeepScroll } from './lib/scrollFollow'
import { cancelDisclosureScroll, handleDisclosureClick } from './lib/disclosureScroll'
import { loadArtifacts, addArtifact } from './lib/artifacts'


import { ensureTtsCtx } from './lib/tts'


import { openVoice, beginHold, endHold } from './lib/recorder'


import { palette, shell, togglePanel } from './lib/shell'

import { handleHotkey } from './lib/hotkeys'

import { flipCapture, flipPlay } from './lib/flip'


import { startPairWatch } from './lib/pairwatch'





import TitleBar from './components/TitleBar.vue'


import Sidebar from './components/Sidebar.vue'
import SkydiveInlineOverlay from './components/SkydiveInlineOverlay.vue'
import { initSkydiveBridge } from './lib/skydiveBus'


import ConvHeader from './components/ConvHeader.vue'




import ConvOutline from './components/ConvOutline.vue'


import Welcome from './components/Welcome.vue'


import MessageRow from './components/MessageRow.vue'
import { MESSAGE_WINDOW_CAP, windowMessages, createMessageKeys, setFixedMessageKey, fixedMessageKeyOf } from './lib/messageWindow'
import QueueStack from './components/QueueStack.vue'


import Composer from './components/Composer.vue'
import StatusBar from './components/StatusBar.vue'
import CheckpointMenu from './components/CheckpointMenu.vue'

import GoalBar from './components/GoalBar.vue'


import PlanCard from './components/PlanCard.vue'

import RightPanel from './components/RightPanel.vue'


import CommandPalette from './components/CommandPalette.vue'


import PairModal from './components/PairModal.vue'


import SettingsSheet from './components/SettingsSheet.vue'


import ModelSheet from './components/ModelSheet.vue'


import ToolSheet from './components/ToolSheet.vue'


import KbSheet from './components/KbSheet.vue'


import FsSheet from './components/FsSheet.vue'


import WsSheet from './components/WsSheet.vue'


import PluginCenter from './components/PluginCenter.vue'


import CodeViewer from './components/CodeViewer.vue'


import VoiceOverlay from './components/VoiceOverlay.vue'


import ToastHost from './components/ToastHost.vue'
import UpdateDialog from './components/UpdateDialog.vue'



import EditSheet from './components/EditSheet.vue'


import InboxSheet from './components/InboxSheet.vue'


import RemotePage from './components/RemotePage.vue'
import BotPage from './components/BotPage.vue'

import OfficePage from './components/OfficePage.vue'


import FindBar from './components/FindBar.vue'

import UiSkeleton from './components/ui/UiSkeleton.vue'





/**


 * 桌面壳层：侧栏 ｜ 对话区（头部 / 消息流 / 输入卡） ｜ 右面板


 * 业务逻辑（会话同步、分支、确认卡、断流续跑）原样沿用手机端实现。


 */





const conv = computed(() => activeConv())


const messages = computed(() => conv.value?.messages || [])

/** 长会话窗口化：只渲染尾部一段，realIndex 仍是原数组下标，rewind/branch/regenerate 不受影响。
 *  算法与稳定 key 抽到 lib/messageWindow.ts，桌面的 Vitest 直接覆盖。 */
const windowExpanded = ref(0)
const visibleMessages = computed(() => windowMessages(messages.value, windowExpanded.value).items)
const hasEarlier = computed(() => windowMessages(messages.value, windowExpanded.value).hasEarlier)
function loadEarlier() {
  const sc = document.getElementById('scroller')
  // 锚定当前第一条已渲染消息（Vue key 稳定，前插后同一 DOM 节点只是位置下移），保持它在屏幕上的位置不动
  const anchor = document.querySelector<HTMLElement>('#messages .msg')
  const prevTop = sc?.scrollTop ?? 0
  const prevAnchorY = anchor?.getBoundingClientRect().top ?? 0
  // 前插内容会让旧行整体下移：本次跳过 FLIP（否则 transform 过渡会把旧行往下推一遍再瞬移）
  flipSkip = true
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
const rawMsgKey = createMessageKeys<object>()
const msgKey = (m: object): string | number => fixedMessageKeyOf(m) ?? rawMsgKey(m)

/** 消息落位：只有行的集合变了（加载更早 / 切换分支 / 删消息）才量位置，
 *  流式输出每来一段文字都会重渲染，量了也是白量。 */
let flipSig = ''
let flipPending = false
/** 切会话时整列内容全换，FLIP 没有意义：一旦有两条会话共用同一批消息对象
 *  （分支 / 回退会复用），行会从上一段会话的位置滑过来，又是一次「内容压住顶栏」。 */
let flipSkip = false
onBeforeUpdate(() => {
  const sig = visibleMessages.value.map((v) => msgKey(v.m)).join(',')
  if (flipSkip) {
    flipSkip = false
    flipPending = false
    flipSig = sig
    return
  }
  flipPending = sig !== flipSig
  flipSig = sig
  if (flipPending) flipCapture(document.getElementById('messages'))
})
onUpdated(() => {
  if (!flipPending) return
  flipPending = false
  flipPlay(document.getElementById('messages'))
})
// 切换会话 / 新对话：渲染窗口重置到尾部，并给消息区一个轻量淡入（不重挂载、不打断流式）
const convFading = ref(false)
let convFadeTimer = 0
watch(() => state.activeId, () => {
  windowExpanded.value = 0
  flipSkip = true
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  convFading.value = false
  nextTick(() => {
    convFading.value = true
    if (convFadeTimer) window.clearTimeout(convFadeTimer)
    convFadeTimer = window.setTimeout(() => { convFading.value = false }, 240)
  })
})
/** 大纲跳转：目标消息若在窗口外，先把渲染窗口扩到能容纳它 */
function onRevealMsg(e: Event) {
  const idx = Number((e as CustomEvent).detail?.index || 0)
  const hidden = messages.value.length - idx
  if (hidden > MESSAGE_WINDOW_CAP + windowExpanded.value) {
    windowExpanded.value = Math.max(0, hidden - MESSAGE_WINDOW_CAP + 4)
  }
}


const hasMessages = computed(() => messages.value.length > 0)


/** 当前对话的流式状态（每个对话一份，别的对话在后台并行生成不影响这里） */


const live = computed(() => liveFor(state.activeId))


/** 空会话：欢迎 + 输入框居中成一组（WorkBuddy 式），头部也减到最简 */


const isEmpty = computed(() => !hasMessages.value && !live.value.active)


/* 流式状态只属于发起它的那个对话：切到别的对话时，实时输出/确认卡/选择卡不再跟着显示 */


const liveHere = computed(() => live.value.active && state.streamingConvIds.includes(state.activeId))

let liveVmCache: { key: string; m: Msg } | null = null
const liveVm = computed<Msg | null>(() => {
  if (!liveHere.value) return null
  const l = live.value
  const k = l.turnKey || `lv:${state.activeId}`
  if (!liveVmCache || liveVmCache.key !== k) {
    const m: Msg = { role: 'assistant', content: '', ts: Date.now() }
    setFixedMessageKey(m, k)
    liveVmCache = { key: k, m }
  }
  return liveVmCache.m
})
type ChatRenderItem = { key: string | number; m: Msg; realIndex: number; isLive: boolean }
const renderItems = computed<ChatRenderItem[]>(() => {
  const out: ChatRenderItem[] = visibleMessages.value.map((v) => ({ key: msgKey(v.m), m: v.m, realIndex: v.realIndex, isLive: false }))
  const lm = liveVm.value
  if (lm) out.push({ key: msgKey(lm), m: lm, realIndex: messages.value.length - 1, isLive: true })
  return out
})

/** 阻塞型浮层（带全窗遮罩的 Sheet / 收件箱 / 代码阅读器 / 面板）开着时，
 *  把顶栏 + 主内容区设成 inert：鼠标本就点不到（scrim 盖着），补上的是辅助技术口径——
 *  背景和浮层同时暴露给读屏/Tab 焦点，聚焦会掉进遮罩后面的输入框。
 *  侧栏刻意不 inert：它在 scrim 之上，开着浮层也能点入口直接切换（互斥中枢设计）。
 *  确认卡 / 方案卡不算：它们渲染在主内容区内部（Composer 上方），inert 会把「允许/拒绝」一起锁死。
 *  ui.scrim 由互斥中枢统一结算且不含 skills（中视图插件中心不遮挡主内容）。 */
const blockingLayer = computed(
  () => ui.scrim || ui.inbox || codeView.open || palette.open || ui.findOpen || ui.voiceOpen,
)

const currentResume = computed(() => {
  const list = activeConv()?.resumeTasks || []
  return list.filter((t) => t.status === 'reconnecting' || t.status === 'running').sort((a, b) => b.startedAt - a.startedAt)[0] || null
})








/* ---------------- 访问口令弹窗 ---------------- */


const tokenInput = ref('')


const tokenError = ref('')


async function submitToken() {


  const tk = tokenInput.value.trim()


  if (!tk) return


  saveToken(tk)


  tokenError.value = ''


  await loadConfig()


  if (!ui.tokenPrompt) {


    tokenInput.value = ''


  } else {


    tokenError.value = t('口令不对，请再试一次')


  }


}





let lastScrollTop = 0
let userGestureUntil = 0
let wheelDownUntil = 0
let touchDownUntil = 0
let blockResumeUntil = 0
let scrollbarDragging = false
let touchY: number | null = null

function markUserGesture(ms = 700) {
  userGestureUntil = Date.now() + ms
}

function hasUserGesture() {
  return scrollbarDragging || Date.now() < userGestureUntil
}

/** 明确向上意图：立刻解除贴底，并在冷却期内禁止任何向下 delta 把 stick 误恢复 */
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
  const gap = bottomGap({ scrollTop: top, scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight })
  // 上滚脱离判定不依赖 onWheel/onTouch 是否命中（拖滚动条、触控板惯性、键盘都靠这里的真实 delta）：
  // 旧版在流式输出期间用 isProgrammaticScroll() 整体跳过 onScroll，结果自动贴底的 160ms 窗口几乎常亮，
  // 用户往上滚/拖滚动条产生的位置变化全被吞掉 → stick 仍是 true → 下一帧输出又把画面拉回底部，反复拉扯。
  // 程序化贴底只会向下滚，绝不会产生「位置往上走」的 delta，所以上滚判定无需程序化窗口保护；
  // 程序化标记只用于阻止自动贴底的向下 delta 把已脱离的用户重新粘回底部。
  const next = nextStickAfterScroll({
    stick: ui.stick,
    gap,
    delta,
    userGesture: hasUserGesture(),
    downIntent: now < wheelDownUntil || now < touchDownUntil || scrollbarDragging,
    blockResume: now < blockResumeUntil,
    programmatic: isProgrammaticScroll(),
  })
  if (next !== ui.stick) {
    if (!next) {
      markScrollUpIntent()
      pauseFollowBottom()
    } else {
      ui.stick = true
      ui.lastUserScrollAt = 0
    }
  }
  lastScrollTop = top
  updateJumpLatest()
}

function onWheel(e: WheelEvent) {
  markUserGesture()
  cancelDisclosureScroll()
  if (e.deltaY === 0) return
  const sc = document.getElementById('scroller')
  // 滚轮上滚：即使鼠标停在代码块/思考框/命令输出等内层可滚动区域上，也先解除外层贴底跟随
  //（本监听器是 passive 不 preventDefault，内层原生上滚照常）。否则内层滚到头前 ui.stick 一直为 true，
  // 外层会被流式输出持续拉回底部，表现为「上滚不了/被锁住」。内层到头继续下滚交还外层逻辑不变。
  if (e.deltaY < 0) {
    markScrollUpIntent()
    stopOuterFollow()
    return
  }
  if (innerScrollConsumesWheel(e.target, sc, e.deltaY)) return
  // 只有明确向下滚轮才记录「回到底部意图」
  wheelDownUntil = Date.now() + 350
}

/** 点开/收起操作明细时的视口规则（桌面与手机一致）：
 *  - 点最底部（消息流末尾）的展开 → 视角往最下面走并贴底跟随；
 *  - 点中部的展开 → 平滑滚到露出展开详情底边，不把标题顶出视口，也不拽到全篇底部；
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
  if (e.clientX >= r.right - 16) {
    scrollbarDragging = true
    markUserGesture(1500)
  }
}

function onPointerRelease() {
  if (scrollbarDragging) markUserGesture(500)
  scrollbarDragging = false
}
function onScrollbarPointerMove(e: PointerEvent) {
  // 原生滚动条拖拽在部分环境不向 window 发 pointerup：任何无按键移动/blur 都立即复位，防 downIntent 永久卡在 true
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
  if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return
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
  const copy = { ...c, id, title: c.title + t(' · 分叉'), ts: Date.now(), messages: c.messages.map((m) => ({ ...m })) }
  state.convs.unshift(copy)
  state.activeId = id
  saveStore()
  toast(t('已分叉会话：') + copy.title)
}
function rewind(idx: number) {
  const c = activeConv()
  if (!c || state.streaming) return
  // 回退到这条消息：截断 idx 之后的所有消息，保留 idx 本身作为上下文
  c.messages.splice(idx + 1)
  saveStore()
  nextTick(() => scrollToBottom(true))
  toast(t('已回退到这条消息，可重新提问'))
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




function continueGeneration(index: number) {
  const c = activeConv()
  if (!c || state.streaming || index !== c.messages.length - 1) return
  const msg = c.messages[index]
  if (!msg || msg.role !== 'assistant' || !msg.error) return
  // 保留已输出内容，清掉错误标记后作为上下文继续生成。
  msg.error = undefined
  saveStore()
  sendMessage('', { resume: true })
}




const NO_BRANCH_PREVIEWS: string[] = []
const branchInfoCache = new WeakMap<object, { branches: any; active: any; salt: string; info: { count: number; active: number; previews: string[] } }>()
function branchInfo(i: number) {
  const um = messages.value[i - 1]
  if (!um || um.role !== 'user' || !um.branches || !um.branches.length) return null
  const salt = t('（空）')
  const hit = branchInfoCache.get(um)
  if (hit && hit.branches === um.branches && hit.active === um.activeBranch && hit.salt === salt) return hit.info
  const info = {
    count: um.branches.length,
    active: um.activeBranch ?? um.branches.length - 1,
    previews: um.branches.map((b: any) => {
      const txt = (b.content || '').replace(/\s+/g, ' ').trim()
      return txt ? txt.slice(0, 46) : b.images?.length ? t('（图片）') : salt
    }),
  }
  branchInfoCache.set(um, { branches: um.branches, active: um.activeBranch, salt, info })
  return info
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
  if (document.visibilityState === 'hidden') return
  void resumeStoredTasks()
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


    ui.settings || ui.modelSheet || ui.toolSheet || ui.kbSheet || ui.fsSheet || ui.wsSheet ||


    ui.editIndex >= 0 || !!state.pendingConfirm || !!state.pendingChoice || codeView.open


  )


}



let spaceHeld = false


function onKeydown(e: KeyboardEvent) {


  // 组合键全在 lib/hotkeys.ts 的注册表里；这里只剩「按住 Space 说话」这种要配对 keyup 的


  if (handleHotkey(e)) return


  const mod = e.ctrlKey || e.metaKey


  const k = e.key


  // 按住 Space 说话（输入框外、无弹层、非实时语音模式）


  if (k === ' ' && !mod && !e.shiftKey && !e.altKey && !isTyping(e.target) && !palette.open && !ui.voiceOpen && !anyOverlay() && !state.realtimeMode && shell.page === 'chat') {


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

  window.addEventListener('aivoice-reveal-msg', onRevealMsg)
  initSkydiveBridge()

  loadStore()
  loadArtifacts()


  await loadConfig()


  // 先等同步回来再决定要不要新建：否则新设备首开会在会话到达前先建一个空「新对话」并同步上去


  await syncToServer()


  if (!state.convs.length) newConv()

  // 刷新或重开应用后，先接回仍有效的后台任务，再恢复普通滚动位置。
  setTimeout(tryResumeStream, 250)

  nextTick(() => scrollToBottom(true))





  startPairHeartbeat()


  startPairWatch()


  if (sessionStorage.getItem('aivoice.paired')) {


    sessionStorage.removeItem('aivoice.paired')


    toast(t('已连接电脑端服务：访问口令已自动同步'), 4200)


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
  window.addEventListener('aivoice-compact', () => {
    if (!state.activeId || state.streaming) return
    void compactConversationNow(state.activeId)
  })
  window.addEventListener('aivoice-inbox', () => { ui.inbox = true })
  window.addEventListener('aivoice-plan-approved', (e: Event) => {
    const cid = String((e as CustomEvent).detail?.conv_id || "")
    if (!cid || cid !== state.activeId) return
    // 把批准的计划归档成产物（Artifacts）：不占正文、点开能看、能基于它继续追问
    const p = state.plan
    if (p && p.conv_id === cid) {
      const lines = (p.steps || []).map((s, i) => `${i + 1}. ${s}`).join('\n')
      addArtifact({
        convId: cid,
        task: state.convs.find((c) => c.id === cid)?.title || t('实施计划'),
        kind: 'plan',
        title: p.goal ? p.goal.slice(0, 60) : t('实施计划'),
        text: t('目标：{goal}\n\n{lines}{risk}', { goal: p.goal || '—', lines, risk: p.risk ? t('\n\n风险：{risk}', { risk: p.risk }) : '' }),
      })
    }
    setTimeout(() => {
      // 计划卡挂起等待（新一轮）：回合还活着时批准会在同一轮里继续执行，不用补发；
      // 只有回合已结束（挂起超时等）才走老的「补发一条」兜底
      if (!state.streamingConvIds.includes(cid)) {
        sendMessage(t('计划已批准，请按计划开始执行。'))
      }
    }, 150)
  })


  window.addEventListener('keyup', onKeyup)


  window.addEventListener('blur', releaseSpace)





  const composerEl = document.getElementById('composer')


  if (composerEl && typeof ResizeObserver !== 'undefined') {


    let prevH = composerEl.offsetHeight


    composerRO = new ResizeObserver(() => {


      const h = composerEl.offsetHeight


      if (Math.abs(h - prevH) < 1) return


      prevH = h


      if (ui.stick) pinBottomImmediate()


    })


    composerRO.observe(composerEl)


  }





  // 消息区内容增高时贴底钉住：流式输出/思考链/任务清单的增长不触发 scroll 事件，


  // 只靠 scrollToBottom 的调用点会漏，内容一长 stick 就被甩出 90px 阈值而失效。


  // 滚轮/触摸/滚动条拖拽监听改由模板直接绑在 #scroller 上：挂载时若不在对话页（#scroller 尚未渲染）
  // 也不会漏绑；window 级释放/键盘监听仍在下面挂
  window.addEventListener('pointerup', onPointerRelease, { passive: true, capture: true })
  window.addEventListener('pointercancel', onPointerRelease, { passive: true, capture: true })
  window.addEventListener('pointermove', onScrollbarPointerMove, { passive: true, capture: true })
  window.addEventListener('blur', onScrollbarWindowBlur)
  window.addEventListener('keydown', onFollowKeydown)





  const messagesEl = document.getElementById('messages')


  if (messagesEl && typeof ResizeObserver !== 'undefined') {


    messagesRO = new ResizeObserver(() => {


      if (liveHere.value && ui.stick) pinBottomImmediate(state.activeId)


    })


    messagesRO.observe(messagesEl)


  }


})





onUnmounted(() => {

  window.removeEventListener('aivoice-reveal-msg', onRevealMsg)

  document.removeEventListener('visibilitychange', onVisible)


  window.removeEventListener('online', tryResumeStream)


  window.removeEventListener('focus', tryResumeStream)


  window.removeEventListener('beforeunload', flushStore)


  window.removeEventListener('pagehide', flushStore)


  window.removeEventListener('keydown', onKeydown)


  window.removeEventListener('keyup', onKeyup)


  window.removeEventListener('blur', releaseSpace)


  window.removeEventListener('pointerup', onPointerRelease, true)
  window.removeEventListener('pointercancel', onPointerRelease, true)
  window.removeEventListener('pointermove', onScrollbarPointerMove, true)
  window.removeEventListener('blur', onScrollbarWindowBlur)
  window.removeEventListener('keydown', onFollowKeydown)


  composerRO?.disconnect()


  composerRO = null


  messagesRO?.disconnect()


  messagesRO = null


})


</script>





<template>


  <TitleBar :inert="blockingLayer" />





  <div class="app-body">


  <Sidebar v-if="shell.page !== 'office'" />
  <SkydiveInlineOverlay />





  <div class="main-col" :inert="blockingLayer">


    <template v-if="shell.page === 'remote'">


      <RemotePage class="page-swap-in" />


    </template>


    <template v-else-if="shell.page === 'bot'">


      <BotPage class="page-swap-in" />


    </template>


    <template v-else-if="shell.page === 'plugins'">


      <PluginCenter class="as-fullpage page-swap-in" />


    </template>


    <template v-else-if="shell.page === 'office'">


      <OfficePage class="page-swap-in" />


    </template>


    <template v-else>


    <ConvHeader v-if="!isEmpty" :empty="false" />


    <div class="main-row" :class="{ 'has-panel': shell.panel }">


    <div class="center" :class="{ 'is-empty': isEmpty }">


    <ConvOutline />

    <!-- 空会话时右上角：展开右侧视图（原顶部工具条在空会话隐藏，这里补一个入口） -->
    <button
      v-if="isEmpty && !shell.panel"
      class="empty-panel-toggle"
      :title="shell.panel ? t('收起右视图  Ctrl+Shift+E') : t('展开右视图  Ctrl+Shift+E')"
      :aria-label="t('展开右视图')"
      @click="togglePanel('files')"
    >
      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="4" width="18" height="16" rx="2.5" />
        <path d="M15 4v16" />
      </svg>
    </button>

    <main id="scroller" @scroll.passive="onScroll" @wheel.capture.passive="onWheel" @pointerdown.passive="onScrollerPointerDown" @touchstart.passive="onScrollerTouchStart" @touchmove.passive="onScrollerTouchMove">


      <Welcome v-if="!hasMessages && !liveHere" />


      <div id="messages" :class="{ 'conv-fade': convFading }" @click.passive="onMessagesClick">

        <!-- 长会话窗口化：更早的消息按需加载，避免一次挂载几百条把界面拖卡 -->
        <button v-if="hasEarlier" class="load-earlier" @click="loadEarlier">{{ t('加载更早的消息') }}</button>

        <!-- 流式占位与最终落库消息合并进同一个 v-for、共用固定 key：结束时原地复用同一个 MessageRow 实例与全部 DOM，不再卸载重建 -->
        <MessageRow
          v-for="it in renderItems"
          :key="it.key"
          :data-flip="it.isLive ? undefined : it.key"
          :role="it.m.role"
          :ts="it.isLive ? undefined : it.m.ts"
          :content="it.isLive ? live.text : it.m.content"
          :images="it.isLive ? undefined : it.m.images"
          :files="it.isLive ? undefined : it.m.files"
          :skill="it.isLive ? undefined : it.m.skill"
          :sources="it.isLive ? live.sources : it.m.sources"
          :ws-files="it.isLive ? (live.wsFiles || undefined) : it.m.wsFiles"
          :error="it.isLive ? live.error : it.m.error"
          :reasoning="it.isLive ? live.reasoning : it.m.reasoning"
          :think-segs="it.isLive ? live.thinkSegs : it.m.thinkSegs"
          :reasoning-live="it.isLive ? live.reasoningLive : undefined"
          :reasoning-seg-at="it.isLive ? live.reasoningSegAt : undefined"
          :reasoning-seg-tl="it.isLive ? live.reasoningSegTl : undefined"
          :reasoning-seg-offset="it.isLive ? live.reasoningSegOffset : undefined"
          :reasoning-dur="it.isLive ? live.reasoningDur : it.m.reasoningDur"
          :reasoning-sec="it.isLive ? live.reasoningSec : undefined"
          :todo="it.isLive ? live.todo : it.m.todo"
          :activity="it.isLive ? live.activity : it.m.activity"
          :widgets="it.isLive ? (live.widgets || undefined) : it.m.widgets"
          :usage="it.isLive ? (live.streaming ? null : live.usage) : it.m.usage"
          :elapsed="it.isLive ? undefined : it.m.elapsed"
          :ttft="it.isLive ? undefined : it.m.ttft"
          :tps="it.isLive ? undefined : it.m.tps"
          :actions="!it.isLive && it.m.role === 'assistant' && !!it.m.content"
          :index="it.isLive ? undefined : it.realIndex"
          :branch-count="it.isLive ? 0 : branchInfo(it.realIndex)?.count || 0"
          :branch-active="it.isLive ? -1 : (branchInfo(it.realIndex)?.active ?? -1)"
          :branch-previews="it.isLive ? NO_BRANCH_PREVIEWS : (branchInfo(it.realIndex)?.previews || NO_BRANCH_PREVIEWS)"
          :can-regen="!it.isLive && it.m.role === 'assistant' && it.realIndex === messages.length - 1 && !state.streaming"
          :note="it.isLive ? live.note : undefined"
          :thinking="it.isLive ? live.thinking : undefined"
          :running-tool="it.isLive ? live.runningTool : undefined"
          :prep="it.isLive ? live.prep : undefined"
          :live-sec="it.isLive ? live.elapsedSec : undefined"
          :streaming="it.isLive ? live.streaming : false"
          @regenerate="regenerate"
          @continue="continueGeneration"
          @rewind="rewind"
          @fork="forkConv"
          @switchBranch="switchBranch(it.realIndex - 1, $event)"
          @edit="onEdit"
        />

        <!-- 排队队列：渲染在对话流里、与用户消息同一右侧对齐（Kimi Code 式气泡堆叠） -->
        <QueueStack />


      </div>


    </main>





    <GoalBar :goal="state.goal" @update="state.goal = $event" />


    <!-- 工作坞（WorkBuddy/Gemini 式）：所有「进行中」状态贴着输入框上方。
         自上而下：后台任务胶囊 → 工作状态（请求中/工作中）→ 计划卡/计划进度 → 输入框；
         有当前进度时，本坞整体在它的上面。 -->
    <div
      v-if="liveHere || (state.plan && !state.plan.approved && state.plan.conv_id === state.activeId && (state.plan.goal || state.plan.steps.length))"
      class="work-dock"
    >
      <!-- 「N 项后台 / N 项待恢复」胶囊已移除：后台任务看输入栏的「后台 Bash / 后台 Agent」芯片，
           待恢复任务看「收件箱」的红点，不再重复占位 -->
      <div v-if="liveHere && live.planPrep && !state.plan" class="plan-skel" aria-hidden="true">
        <div class="psk-head">
          <span class="psk-spark">✦</span>
          <span class="psk-title">{{ t('实施计划 · 生成中') }}</span>
          <span class="psk-badge"></span>
        </div>
        <UiSkeleton :lines="4" :widths="[90, 70, 80, 55]" />
        <div class="psk-actions"><i></i><i></i></div>
      </div>
      <PlanCard
        v-if="state.plan && !state.plan.approved && state.plan.conv_id === state.activeId && (state.plan.goal || state.plan.steps.length)"
        :plan="state.plan"
        @done="state.plan = null"
        @approved="state.plan && (state.plan.approved = true)"
      />
    </div>

    <div v-if="currentResume && !state.streaming" class="resume-banner">
      <span>{{ t('上次回答连接中断，任务已保存。') }}</span>
      <button @click="resumeStoredTasks(state.activeId)">{{ t('继续生成') }}</button>
    </div>
    <Composer />
    <StatusBar />

    <!-- 命令面板：占据中间列（插件中心已改为整页，见上方整页分支） -->


    <CommandPalette class="as-page" />


    <FindBar />


    </div>


    <RightPanel />


    </div>


    </template>


  </div>


  </div>





  <div id="scrim" :class="{ show: ui.scrim }" @click="closeAll" />





  <div v-if="ui.tokenPrompt" class="token-gate">


    <div class="token-card">


      <h3>{{ t('请输入访问口令') }}</h3>


      <p>


        {{ t('本服务已开启访问保护。口令在电脑端启动时的控制台里（[鉴权] 访问口令：开头那行），或在「设置 → 通用 → 访问口令」里查看。') }}


      </p>


      <input


        v-model="tokenInput"


        type="text"


        :placeholder="t('访问口令')"


        autocapitalize="off"


        autocorrect="off"


        spellcheck="false"


        @keydown.enter="submitToken"


      />


      <button :disabled="!tokenInput.trim()" @click="submitToken">{{ t('进入') }}</button>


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


  <CodeViewer />


  <VoiceOverlay />


  <EditSheet />


  <InboxSheet />


  <ToastHost />


  <!-- 更新弹窗：发现新版 / 下载中 / 已就绪，统一在这里 -->
  <UpdateDialog />

  <!-- 连按两次 Esc：代码检查点回滚菜单 -->
  <CheckpointMenu />




</template>


<style scoped>
/* 空会话右上角的右视图展开按钮：贴着顶栏下方，低调的幽灵按钮 */
.empty-panel-toggle {
  position: absolute;
  top: 14px;
  right: 18px;
  z-index: 6;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: var(--txt-dim);
  cursor: pointer;
  transition: background 0.14s, color 0.14s;
}
.empty-panel-toggle:hover {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
.resume-banner {
  flex: 0 0 auto;
  margin: 0 20px 8px;
  padding: 9px 12px;
  border: 1px solid rgba(var(--accent-rgb), .3);
  border-radius: 10px;
  background: rgba(var(--accent-rgb), .08);
  color: var(--txt-dim);
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.resume-banner button {
  flex: none;
  padding: 5px 10px;
  border-radius: 7px;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), .12);
}
/* 工作状态行（Kimi Code 式状态栏）：细 spinner + 动作 + 速度，无吉祥物 */
/* 工作坞：贴着输入框上方的「进行中」状态堆栈，宽度与消息列/输入卡对齐（768px） */
.work-dock {
  flex: 0 0 auto;
  max-width: 768px;
  width: 100%;
  margin: 0 auto;
  padding: 2px 20px 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
/* 后台任务胶囊：贴在输入卡上方，和 ChangesStrip 同一套胶囊语言（高度/圆角/字号），
   两者都在「输入框正上方」这一条视线上，风格必须一致 */
.dock-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  height: var(--pill-h, 29px);
  padding: 0 11px 0 9px;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--pill-fg, #c9c9c9);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition:
    background var(--dur-2) var(--ease-out),
    border-color var(--dur-2) var(--ease-out);
}
.dock-pill:hover {
  background: var(--surface-3);
  border-color: var(--border-strong);
}
.dock-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: dockPulse 1.8s ease-in-out infinite;
}
@keyframes dockPulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.3;
  }
}
.dock-sep {
  color: var(--txt-faint);
}
@media (prefers-reduced-motion: reduce) {
  .dock-dot {
    animation: none;
  }
}
.work-line {
  display: flex;
  align-items: center;
  gap: 9px;
  width: fit-content;
  max-width: 100%;
  margin: 0;
  padding: 6px 12px;
  border-radius: 20px;
  background: var(--surface-2, rgba(var(--accent-rgb), 0.05));
  border: 1px solid var(--line);
  color: var(--txt-dim);
  font-size: 12px;
}
.wl-spin {
  width: 13px;
  height: 13px;
  flex: none;
  border: 2px solid rgba(var(--accent-rgb), 0.25);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: wl-spin 0.8s linear infinite;
}
@keyframes wl-spin { to { transform: rotate(360deg); } }
.wl-main {
  color: var(--txt);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 280px;
}
.wl-stat {
  flex: none;
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  color: var(--txt-faint);
  padding-left: 8px;
  border-left: 1px solid var(--line);
}
.wl-dots { display: inline-flex; gap: 3px; flex: none; margin-left: 2px; }
.wl-dots i {
  width: 3px; height: 3px; border-radius: 50%;
  background: var(--accent); opacity: 0.4;
  animation: wl-blink 1.2s ease-in-out infinite;
}
.wl-dots i:nth-child(2) { animation-delay: 0.2s; }
.wl-dots i:nth-child(3) { animation-delay: 0.4s; }
@keyframes wl-blink { 0%, 60%, 100% { opacity: 0.25; } 30% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .wl-spin, .wl-dots i { animation: none; }
}

/* 坞内覆写：计划迷你丸/骨架不再自带消息流边距，堆栈间距统一由 work-dock 的 gap 管 */
.work-dock .pc-mini {
  margin: 0;
}
/* 计划骨架卡片容器（原本没定义，骨架 children 直接裸排在消息流里） */
.plan-skel {
  padding: 12px 14px 12px;
  border-radius: 14px;
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
  display: flex;
  flex-direction: column;
}
.plan-skel .psk-head {
  margin-bottom: 6px;
}
.plan-skel .psk-actions {
  margin-top: 10px;
}
.psk-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}
.psk-spark {
  color: var(--accent);
  font-size: 13px;
  animation: psk-pulse 1.4s ease-in-out infinite;
}
.psk-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--txt-dim);
}
.psk-badge {
  margin-left: auto;
  width: 52px;
  height: 18px;
  border-radius: 999px;
  background: rgba(var(--w-rgb), 0.08);
}
.psk-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
  padding-top: 11px;
  border-top: 1px solid var(--line);
}
.psk-actions i {
  width: 88px;
  height: 30px;
  border-radius: 999px;
  background: rgba(var(--w-rgb), 0.08);
}
.psk-actions i:last-child {
  background: rgba(var(--accent-rgb), 0.25);
}
@keyframes psk-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}


/* 访问口令弹窗 */


.token-gate {


  position: fixed;


  inset: 0;


  z-index: var(--z-modal);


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





/* Ctrl+F 搜索跳转后的消息闪烁高亮（MessageRow 根元素带父级 scope，可直接命中） */


.msg.find-flash {


  animation: findflash 1.4s ease;


  border-radius: var(--radius);


}


@keyframes findflash {


  0%,


  100% {


    background: transparent;


  }


  18% {


    background: rgba(var(--accent-rgb), 0.18);


  }


}






/* 长会话窗口化：加载更早消息的入口，低调居中 */
.load-earlier { display:block; margin:0 auto 20px; padding:6px 14px; border-radius:999px; border:1px solid var(--line); background:transparent; color:var(--txt-dim); font-size:12px; cursor:pointer; transition:background .15s,color .15s; }
.load-earlier:hover { background:rgba(var(--w-rgb),.06); color:var(--txt); }
</style>


