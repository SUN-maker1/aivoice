<script setup lang="ts">


import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'


import { state, ui, codeView, loadStore, saveStore, newConv, startNewChat, activeConv, syncToServer, toast, liveFor } from './lib/state'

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


import PairSheet from './components/PairSheet.vue'


import PluginCenter from './components/PluginCenter.vue'


import CodeViewer from './components/CodeViewer.vue'


import VoiceOverlay from './components/VoiceOverlay.vue'


import ToastHost from './components/ToastHost.vue'


import EditSheet from './components/EditSheet.vue'


import CodeBlock from './components/CodeBlock.vue'


import RemotePage from './components/RemotePage.vue'


import FindBar from './components/FindBar.vue'





/**


 * 桌面壳层：侧栏 ｜ 对话区（头部 / 消息流 / 输入卡） ｜ 右面板


 * 业务逻辑（会话同步、分支、确认卡、断流续跑）原样沿用手机端实现。


 */





const conv = computed(() => activeConv())


const messages = computed(() => conv.value?.messages || [])


const hasMessages = computed(() => messages.value.length > 0)


/** 当前对话的流式状态（每个对话一份，别的对话在后台并行生成不影响这里） */


const live = computed(() => liveFor(state.activeId))


/** 空会话：欢迎 + 输入框居中成一组（WorkBuddy 式），头部也减到最简 */


const isEmpty = computed(() => !hasMessages.value && !live.value.active)


/* 流式状态只属于发起它的那个对话：切到别的对话时，实时输出/确认卡/选择卡不再跟着显示 */


const liveHere = computed(() => live.value.active && state.streamingConvIds.includes(state.activeId))


/* 确认卡按发起对话严格隔离：streamingConvIds 里可能有多个对话同时流式，


 * 只用它判断会把 A 的确认卡显示在 B 上。convId 由服务端随 confirm 事件下发。 */


const cardHere = computed(() => {


  const card = state.pendingConfirm


  return !!card && !!state.activeId && card.convId === state.activeId


})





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


  if (!info || !info.taskId || liveFor(info.convId).streaming) return


  if (document.visibilityState === 'hidden') return


  state.resumeTask = null


  if (info.convId !== state.activeId) return


  setTimeout(() => sendMessage('', { resume: true, taskId: info.taskId, convId: info.convId }), 200)


}





/* AI 写文件 / 执行命令确认卡 */


function approveConfirm() {


  const c = state.pendingConfirm


  if (!c) return


  void answerConfirm(c.id, true)


  if (live.value.active) live.value.note = c.cmd ? '已批准，正在执行命令…' : '已批准，正在写入文件…'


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


  // 不中止当前生成：别的对话在后台继续跑，新对话可以并行开聊


  startNewChat(state.folderFilter)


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


  if (mod && !e.shiftKey && !e.altKey && (k === 'f' || k === 'F')) {


    e.preventDefault()


    // 代码阅读器打开时交给它自己的查找栏（通过事件触发），否则搜对话


    if (codeView.open) {


      window.dispatchEvent(new CustomEvent('aivoice-code-find'))


    } else if (shell.page !== 'remote' && !ui.tokenPrompt) {


      ui.findOpen = true


    }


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


      return


    }


    if (ui.findOpen) {


      e.preventDefault()


      ui.findOpen = false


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
  window.addEventListener('aivoice-compact', () => {
    if (!state.activeId || state.streaming) return
    sendMessage('压缩当前会话上下文：保留最近 6 轮原文，其余摘要成前情提要，重点保留关键决策、已改文件、验证结果。')
  })
  window.addEventListener('aivoice-plan-approved', (e: Event) => {
    const cid = String((e as CustomEvent).detail?.conv_id || "")
    if (!cid || cid !== state.activeId) return
    setTimeout(() => sendMessage("计划已批准，请按计划开始执行。"), 150)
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


    <ConvHeader v-if="!isEmpty" :empty="false" />


    <div class="main-row" :class="{ 'has-panel': shell.panel }">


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


          :ttft="m.ttft"


          :tps="m.tps"


          :actions="m.role === 'assistant' && !!m.content"


          :index="i"


          :branch-count="branchInfo(i)?.count || 0"


          :branch-active="branchInfo(i)?.active ?? -1"


          :branch-previews="branchInfo(i)?.previews || []"


          :can-regen="m.role === 'assistant' && i === messages.length - 1 && !state.streaming"


          @regenerate="regenerate"
          @rewind="rewind"
          @fork="forkConv"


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

    <PlanCard
      v-if="state.plan && state.plan.conv_id === state.activeId"
      :plan="state.plan"
      @done="state.plan = null"
      @approved="state.plan && (state.plan.approved = true)"
    />

    <Composer />





    <!-- 中视图面板：不再盖全窗的弹窗，而是占据中间列（「手机连接」页同款体验） -->


    <PluginCenter class="as-page" />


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


        <b>{{ state.pendingConfirm.cmd ? 'AI 请求执行命令' : state.pendingConfirm.batch ? 'AI 请求批量替换' : 'AI 请求写入文件' }}</b>


      </div>


      <div class="cf-row"><span>工作区</span><i>{{ state.pendingConfirm.ws }}</i></div>


      <template v-if="state.pendingConfirm.cmd">


        <div class="cf-row"><span>命令</span><i class="cf-path">{{ state.pendingConfirm.cmd }}</i></div>


        <CodeBlock :text="state.pendingConfirm.preview" path="命令" :max-h="220" />


      </template>


      <template v-else-if="state.pendingConfirm.batch">


        <div class="cf-row"><span>范围</span><i>{{ state.pendingConfirm.path }} · 共 {{ state.pendingConfirm.chars }} 处替换</i></div>


        <CodeBlock :text="state.pendingConfirm.preview" path="命中清单" :max-h="260" />


      </template>


      <template v-else>


        <div class="cf-row"><span>文件</span><i class="cf-path">{{ state.pendingConfirm.path }}</i></div>


        <div class="cf-row">


          <span>方式</span>


          <i>{{ state.pendingConfirm.exists ? `覆盖已有文件（原 ${state.pendingConfirm.old_size} 字节）` : '新建文件' }} · {{ state.pendingConfirm.chars }} 字</i>


        </div>


        <!-- 落盘前改动预览：服务端算好的行级 diff，批准前就看到改了哪几行；没有 diff（新建/内容未变）退回全文预览 -->


        <template v-if="state.pendingConfirm.diff">


          <div class="cf-diff-head">


            <span>改动预览</span>


            <span class="cf-diff-stat"><i v-if="state.pendingConfirm.diff.added" class="d-add">+{{ state.pendingConfirm.diff.added }}</i><i v-if="state.pendingConfirm.diff.removed" class="d-rem">-{{ state.pendingConfirm.diff.removed }}</i></span>


          </div>


          <div class="cf-diff">


            <div v-for="(ln, j) in state.pendingConfirm.diff.lines" :key="j" class="dl" :class="{ add: ln.t === '+', del: ln.t === '-', ctx: ln.t === ' ' }">


              <span class="dl-sign">{{ ln.t === '+' ? '+' : ln.t === '-' ? '-' : '' }}</span>


              <span class="dl-code">{{ ln.s }}</span>


            </div>


            <div v-if="state.pendingConfirm.diff.truncated" class="dl more">… 改动较多已截断，批准后可在「变更」面板看完整 diff</div>


          </div>


        </template>


        <CodeBlock v-else :text="state.pendingConfirm.preview" :path="state.pendingConfirm.path" :max-h="220" />


      </template>


            <div class="cf-btns">


        <button class="cf-deny" @click="denyConfirm">拒绝</button>


        <button class="cf-ok" @click="approveConfirm">{{ state.pendingConfirm.cmd ? '批准执行' : state.pendingConfirm.batch ? '批准替换' : '批准写入' }}</button>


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


/* 确认卡改动预览（行级 diff）：批准前就看到改了哪几行 */


.cf-diff-head {


  display: flex;


  align-items: center;


  justify-content: space-between;


  margin: 10px 0 4px;


  font-size: 12px;


  color: var(--txt-faint);


}


.cf-diff-stat i {


  font-style: normal;


  font-family: var(--font-mono);


  font-size: 11.5px;


  margin-left: 6px;


}


.d-add {


  color: #3fb950;


}


.d-rem {


  color: #f85149;


}


.cf-diff {


  max-height: 260px;


  overflow: auto;


  border: 1px solid var(--line);


  border-radius: var(--radius);


  background: var(--surface-2);


  padding: 6px 0;


  font-family: var(--font-mono);


  font-size: 12px;


  line-height: 1.55;


  scrollbar-width: thin;


}


.cf-diff .dl {


  display: flex;


  padding: 0 10px;


  white-space: pre;


}


.cf-diff .dl-sign {


  flex: none;


  width: 14px;


  color: var(--txt-faint);


  user-select: none;


}


.cf-diff .dl-code {


  flex: 1;


  min-width: 0;


  overflow: hidden;


  text-overflow: ellipsis;


}


.cf-diff .dl.add {


  background: rgba(63, 185, 80, 0.12);


  color: #3fb950;


}


.cf-diff .dl.del {


  background: rgba(248, 81, 73, 0.1);


  color: #f85149;


}


.cf-diff .dl.ctx {


  color: var(--txt-faint);


}


.cf-diff .dl.more {


  padding: 4px 10px;


  color: var(--txt-faint);


  font-size: 11px;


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


