<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { state, ui, activeConv, toast, WS_PERM_OPTS, wsPermLabel, type WsPerm } from '../lib/state'
import { sendMessage, scrollToBottom } from '../lib/chat'
import { openToolSheet, openModelSheet, openWsSheet, saveModelMeta, setWsPerm, cancelChat } from '../lib/api'
import { openVoice, startVoiceTurn } from '../lib/recorder'
import { isTouch } from '../lib/state'
import { stopSpeaking } from '../lib/tts'
import { fmtTokens, messagesTokens } from '../lib/context'
import { activeModelMeta, activeModel, fmtCtx, THINK_INFO, THINK_LEVELS } from '../lib/models'

const text = ref('')
const ta = ref<HTMLTextAreaElement | null>(null)
const modelName = computed(() => state.cfg.model || '未配置模型')

/* 上下文用量：历史消息 + 正在输入的这段，按字符类别粗估 token */
const ctxUsed = computed(() => {
  const conv = activeConv()
  const msgs = conv ? [...conv.messages] : []
  const draft = text.value.trim()
  if (draft) msgs.push({ role: 'user', content: draft, ts: 0 })
  return messagesTokens(msgs, state.cfg.system_prompt || '')
})
const ctxLimit = computed(() => activeModelMeta().ctx || 128_000)
const ctxPct = computed(() => Math.min(1, ctxUsed.value / ctxLimit.value))
const ctxLeft = computed(() => Math.max(0, ctxLimit.value - ctxUsed.value))
/* 思考强度：ChatGPT 桌面版式渐变滑条，直接改当前模型的 meta.thinking（与「模型 ⋯」「工具面板」同一数据源） */
const thinkOpen = ref(false)
const thinkPill = ref<HTMLButtonElement | null>(null)
const thinkPopStyle = ref<Record<string, string>>({})
const thinkDragging = ref(false)
const thinkDraft = ref(0)
const thinkPend = ref('') // 松手后、保存确认前的乐观档位：期间 UI 停在目标档，绝不弹回旧档
const thinkTrack = ref<HTMLDivElement | null>(null)
const thinkLevel = computed(() => activeModelMeta().thinking || 'auto')
const thinkShow = computed(() =>
  thinkDragging.value ? THINK_LEVELS[thinkDraft.value] || 'auto' : thinkPend.value || thinkLevel.value,
)
const thinkShowIdx = computed(() => Math.max(0, (THINK_LEVELS as readonly string[]).indexOf(thinkShow.value)))
const thinkShowLabel = computed(() => THINK_INFO[thinkShow.value]?.label || '自动')
const thinkSuffix = computed(() => (thinkShow.value === 'auto' ? '' : '·' + (THINK_INFO[thinkShow.value]?.label || '')))
/* 圆钮位置：两端留出半个钮宽，保证不出界 */
const knobLeft = computed(() => `calc(14px + (100% - 28px) * ${thinkShowIdx.value / (THINK_LEVELS.length - 1)})`)

function toggleThink() {
  if (!thinkOpen.value) {
    const el = thinkPill.value
    if (el) {
      const r = el.getBoundingClientRect()
      // 面板宽 250，对齐药丸左边且不超出屏幕；Teleport 到 body 后用 fixed 定位，不受 strip 滚动容器裁剪
      const left = Math.max(10, Math.min(r.left, window.innerWidth - 264))
      thinkPopStyle.value = { left: left + 'px', bottom: window.innerHeight - r.top + 8 + 'px' }
    }
  }
  thinkOpen.value = !thinkOpen.value
}
function thinkPoint(e: PointerEvent) {
  const el = thinkTrack.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const x = Math.min(Math.max(e.clientX - rect.left, 0), rect.width)
  const i = Math.round((x / rect.width) * (THINK_LEVELS.length - 1))
  if (thinkDraft.value !== i) {
    thinkDraft.value = i
    navigator.vibrate?.(6)
  }
}
function thinkDown(e: PointerEvent) {
  thinkTrack.value?.setPointerCapture?.(e.pointerId)
  // 先记当前显示档再置拖动态：thinkShow 依赖 thinkDraft，顺序反了会读到上一次的旧 draft
  thinkDraft.value = thinkShowIdx.value
  thinkDragging.value = true
  thinkPoint(e)
}
function thinkMove(e: PointerEvent) {
  if (!thinkDragging.value) return
  thinkPoint(e)
}
/** 提交档位：乐观 UI——立即停在目标档并保持到保存完成，失败才回退并提示 */
async function thinkCommit(i: number) {
  const level = THINK_LEVELS[i] || 'auto'
  if (level === (thinkPend.value || thinkLevel.value)) return
  const { provider, model } = activeModel()
  if (!provider || !model) {
    toast('先在「模型」里选好模型再设置思考强度')
    return
  }
  thinkPend.value = level
  try {
    await saveModelMeta(provider, model, { thinking: level })
    navigator.vibrate?.(10)
  } catch (e: any) {
    toast(e?.message || '保存失败，稍后再试')
  } finally {
    // 只清自己设的 pend：连续拖两档时，第一个请求完成不能冲掉第二个的乐观值
    if (thinkPend.value === level) thinkPend.value = ''
  }
}
async function thinkUp() {
  if (!thinkDragging.value) return
  thinkDragging.value = false
  thinkCommit(thinkDraft.value)
}
/** 点轨道下方的档位文字（关/自动/低/中/高）直接跳档 */
function thinkTapLevel(i: number) {
  thinkCommit(i)
}
const ctxOpen = ref(false)
// iOS 上 :active 有时不会自己恢复，用 JS 控制按压态并兜底清除
const chipDown = ref(false)
let chipTimer: ReturnType<typeof setTimeout> | undefined
function chipPress() {
  chipDown.value = true
  clearTimeout(chipTimer)
  chipTimer = setTimeout(() => (chipDown.value = false), 260)
}
function chipRelease() {
  clearTimeout(chipTimer)
  chipDown.value = false
}

/** 把当前输入存进所属会话的草稿，切换会话时再取回来 */
function saveDraft() {
  if (!state.activeId) return
  const t = text.value
  const imgs = state.pendingImages.slice()
  const fls = state.pendingFiles.slice()
  if (!t && !imgs.length && !fls.length) delete state.drafts[state.activeId]
  else state.drafts[state.activeId] = { text: t, images: imgs, files: fls }
}

function loadDraft() {
  const d = state.activeId ? state.drafts[state.activeId] : undefined
  text.value = d?.text || ''
  state.pendingImages = d?.images ? [...d.images] : []
  state.pendingFiles = d?.files ? [...d.files] : []
  nextTick(autoResize)
}

watch(
  () => state.activeId,
  (id, prev) => {
    // 先存旧的，再读新的
    if (prev) {
      const t = text.value
      const imgs = state.pendingImages.slice()
      const fls = state.pendingFiles.slice()
      if (!t && !imgs.length && !fls.length) delete state.drafts[prev]
      else state.drafts[prev] = { text: t, images: imgs, files: fls }
    }
    loadDraft()
    void id
  },
)
watch([text, () => state.pendingImages.length, () => state.pendingFiles.length], () => saveDraft())

function autoResize() {
  const el = ta.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(132, el.scrollHeight) + 'px'
}

watch(text, () => nextTick(autoResize))

/* 插件中心「引用到对话 / 问一问」：引用标识出现即聚焦输入框；预填文本填进输入框 */
watch(
  () => state.pendingSkill,
  (v) => {
    if (v) nextTick(() => ta.value?.focus())
  },
)
watch(
  () => state.prefill?.seq,
  (n) => {
    const p = state.prefill
    if (n && p) {
      text.value = p.text + (text.value ? ' ' : '')
      nextTick(() => ta.value?.focus())
    }
  },
)

function doSend() {
  if (state.streaming) return
  const t = text.value.trim()
  const images = state.pendingImages.slice()
  const files = state.pendingFiles.slice()
  if (!t && !images.length && !files.length) return
  text.value = ''
  state.pendingImages = []
  state.pendingFiles = []
  if (state.activeId) delete state.drafts[state.activeId]
  nextTick(autoResize)
  sendMessage(t, { images, files })
  // 手机端发完就收键盘：输入区回弹到原位，刚发的消息不会被输入框压住半截
  if (isTouch) ta.value?.blur()
}

function stop() {
  // 断本地连接 + 通知服务端取消任务：原来只 abort fetch，服务端还在继续烧 token
  cancelChat(state.activeTask, activeConv()?.id || null)
  state.abort?.abort()
  stopSpeaking()
}

function onSendClick() {
  if (state.streaming) stop()
  else doSend()
}

function onFocus() {
  // 在历史消息里点输入框时，回到最新消息（带缓动），避免卡在半截
  ui.stick = true
  scrollToBottom(true, true)
}

function onEnter(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    if (isTouch) return
    e.preventDefault()
    onSendClick()
  }
}

function removeImage(i: number) {
  state.pendingImages.splice(i, 1)
}

function removeFile(i: number) {
  state.pendingFiles.splice(i, 1)
}

function onMic() {
  openVoice()
  startVoiceTurn()
}

/* 输入区上方工具状态条：随时看清当前激活的工具 */
const searchLabel = computed(() => ({ auto: '·自动', on: '·开', off: '·关' })[state.searchMode] || '·自动')
function cycleSearch() {
  const order = ['auto', 'on', 'off'] as const
  state.searchMode = order[(order.indexOf(state.searchMode) + 1) % 3]
  localStorage.setItem('aivoice.search', state.searchMode)
}
/* 工作区：chip 显示当前会话绑定的文件夹；点击上拉工作区面板（一级工作区/二级对话） */
const wsName = computed(() => {
  const id = activeConv()?.ws
  if (!id) return ''
  return state.workspaces.find((w) => w.id === id)?.name || activeConv()?.wsName || '已绑定'
})
function toggleRealtime() {
  state.realtimeMode = !state.realtimeMode
  localStorage.setItem('aivoice.rt', state.realtimeMode ? '1' : '0')
}

/* 写入权限：跟随当前会话绑定的工作区（ask=默认 / auto=自动审核 / full=完全访问）。
   弹层 Teleport 到 body 用 fixed 定位——工具条是 overflow 滚动容器，absolute 弹层会被裁掉导致点不开/卡住 */
const permOpen = ref(false)
const permPill = ref<HTMLButtonElement | null>(null)
const permPopStyle = ref<Record<string, string>>({})
const wsPerm = computed<WsPerm>(() => {
  const id = activeConv()?.ws
  if (!id) return 'ask'
  return state.workspaces.find((w) => w.id === id)?.perm || 'ask'
})
function togglePerm() {
  if (!permOpen.value) {
    const el = permPill.value
    if (el) {
      const r = el.getBoundingClientRect()
      const left = Math.max(10, Math.min(r.left, window.innerWidth - 262))
      permPopStyle.value = { left: left + 'px', bottom: window.innerHeight - r.top + 8 + 'px' }
    }
  }
  permOpen.value = !permOpen.value
}
async function pickPerm(v: WsPerm) {
  permOpen.value = false
  const id = activeConv()?.ws
  if (!id) return
  try {
    await setWsPerm(id, v)
    toast('写入权限：' + (WS_PERM_OPTS.find((o) => o.v === v)?.n || v))
  } catch (e: any) {
    toast(e?.message || '设置失败')
  }
}

</script>

<template>
  <footer id="composer">
    <button
      type="button"
      id="jumpLatest"
      :class="{ show: ui.jumpLatest }"
      aria-label="回到最新消息"
      :aria-hidden="!ui.jumpLatest"
      :tabindex="ui.jumpLatest ? 0 : -1"
      @click="scrollToBottom(true, true)"
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12l7 7 7-7" /></svg>
      <span>回到最新</span>
    </button>

    <div v-if="state.pendingFiles.length" id="fileBar">
      <div v-for="(f, i) in state.pendingFiles" :key="f.name + i" class="file-chip-att">
        <span class="fc-name">📄 {{ f.name }} · {{ f.chars }} 字{{ f.truncated ? '（截断）' : '' }}</span>
        <button aria-label="移除" @click.stop="removeFile(i)">×</button>
      </div>
    </div>

    <div v-if="state.streaming" class="gen-status">
      <i></i><i></i><i></i>
      <span>正在生成回答…</span>
    </div>

    <div v-if="state.pendingImages.length" id="attachBar">
      <div v-for="(src, i) in state.pendingImages" :key="i" class="thumb">
        <img :src="src" alt="" />
        <button aria-label="移除" @click.stop="removeImage(i)">×</button>
      </div>
    </div>

    <div v-if="state.pendingSkill" id="skillBar">
      <span class="skilchip" :class="{ plugin: state.pendingSkill.kind === 'plugin' }">
        {{ state.pendingSkill.icon || (state.pendingSkill.kind === 'plugin' ? '🧩' : '📘') }}
        {{ state.pendingSkill.kind === 'plugin' ? '插件' : '技能' }}：{{ state.pendingSkill.name }}<button aria-label="移除引用" @click="state.pendingSkill = null">×</button>
      </span>
    </div>

    <div class="model-row">
      <button
        class="model-chip"
        :class="{ down: chipDown }"
        :title="modelName"
        @pointerdown="chipPress"
        @pointerup="chipRelease"
        @pointercancel="chipRelease"
        @pointerleave="chipRelease"
        @click="openModelSheet(); chipRelease()"
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="18" height="12" rx="3" /><path d="M8 3.5v3.5M16 3.5v3.5M7.5 13h.01M12 13h.01M16.5 13h.01" /></svg>
        <span>{{ modelName }}</span>
        <svg class="chev" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
      </button>
      <div class="ctx-wrap">
        <button
          class="ctx-chip"
          :class="{ warn: ctxPct >= 0.7 && ctxPct < 0.9, danger: ctxPct >= 0.9 }"
          :title="`上下文约 ${fmtTokens(ctxUsed)} / ${fmtCtx(ctxLimit)} tokens`"
          @click="ctxOpen = !ctxOpen"
        >
          <span class="ctx-bar"><i :style="{ width: Math.max(3, ctxPct * 100) + '%' }"></i></span>
          <span class="ctx-num">{{ fmtTokens(ctxUsed) }}/{{ fmtCtx(ctxLimit) }}</span>
        </button>

        <div v-if="ctxOpen" class="ctx-backdrop" @click="ctxOpen = false"></div>
        <div v-if="ctxOpen" class="ctx-pop">
          <div class="ctx-pop-title">上下文用量</div>
          <div class="ctx-pop-row"><span>已用</span><b>{{ fmtTokens(ctxUsed) }} tokens</b></div>
          <div class="ctx-pop-row"><span>上限</span><b>{{ fmtCtx(ctxLimit) }}</b></div>
          <div class="ctx-pop-row"><span>剩余</span><b>{{ fmtTokens(ctxLeft) }}</b></div>
          <p>上限就是该模型能容纳的上下文窗口，可在「模型 → ⋯ → 上下文」里改；满了就新建对话。</p>
        </div>
      </div>
    </div>

    <div class="tools-strip">
      <button class="ts-pill" :class="{ on: !!wsName }" @click="openWsSheet()">工作区{{ wsName ? '·' + wsName : '' }}</button>
      <button v-if="wsName" ref="permPill" class="ts-pill" :class="{ on: wsPerm !== 'ask' }" @click="togglePerm">权限·{{ wsPermLabel(wsPerm) }}</button>
      <button class="ts-pill" :class="{ on: state.searchMode === 'on', dim: state.searchMode === 'off' }" @click="cycleSearch">联网{{ searchLabel }}</button>
      <button ref="thinkPill" class="ts-pill" :class="{ on: thinkShow !== 'auto' }" @click="toggleThink">思考{{ thinkSuffix }}</button>
      <button class="ts-pill" :class="{ on: state.toolsMode }" @click="state.toolsMode = !state.toolsMode">工具{{ state.toolsMode ? '·开' : '' }}</button>
      <button class="ts-pill" :class="{ on: state.realtimeMode }" @click="toggleRealtime">实时{{ state.realtimeMode ? '·开' : '' }}</button>
    </div>

    <div class="composer-inner">
      <button id="btnTools" :class="{ open: ui.toolSheet }" aria-label="更多工具" @click="openToolSheet">
        <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
      </button>

      <textarea ref="ta" id="input" v-model="text" rows="1" placeholder="给 AI 发消息…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" @input="autoResize" @keydown="onEnter" @focus="onFocus"></textarea>

      <!-- 和 GPT 一样：空输入时右侧是麦克风，一有文字就变成发送键 -->
      <button v-if="!state.streaming && !text.trim() && !state.pendingImages.length" id="btnMic" aria-label="语音" @click="onMic">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5a3.3 3.3 0 0 0-3.3 3.3v6a3.3 3.3 0 0 0 6.6 0v-6A3.3 3.3 0 0 0 12 2.5z" /><path d="M19 11a7 7 0 0 1-14 0M12 18.2V21.5" /></svg>
      </button>

      <button
        v-else
        id="btnSend"
        :class="{ stopping: state.streaming }"
        :aria-label="state.streaming ? '停止生成' : '发送'"
        @click="onSendClick"
      >
        <svg v-if="state.streaming" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
        <svg v-else width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
      </button>
    </div>

    <Teleport to="body">
      <div v-if="thinkOpen" class="think-backdrop" @click="thinkOpen = false"></div>
      <div v-if="thinkOpen" class="think-pop" :style="thinkPopStyle">
        <div class="think-head">
          <span class="think-t">思考强度</span>
          <b class="think-cur">{{ thinkShowLabel }}</b>
        </div>
        <div
          ref="thinkTrack"
          class="think-track"
          :class="['lv-' + thinkShow, { dragging: thinkDragging }]"
          @pointerdown="thinkDown"
          @pointermove="thinkMove"
          @pointerup="thinkUp"
          @pointercancel="thinkUp"
        >
          <div class="think-fill" :style="{ width: knobLeft }">
            <i class="sp s1"></i><i class="sp s2"></i><i class="sp s3"></i>
          </div>
          <div class="think-knob" :style="{ left: knobLeft }"></div>
        </div>
        <div class="think-scale">
          <span v-for="(lv, i) in THINK_LEVELS" :key="lv" :class="{ on: lv === thinkShow }" @click="thinkTapLevel(i)">{{ THINK_INFO[lv].label }}</span>
        </div>
        <p class="think-hint">{{ THINK_INFO[thinkShow]?.hint }} · 拖动圆点或点击轨道调整，对当前模型的所有对话生效</p>
      </div>
    </Teleport>

    <!-- 写入权限：Teleport 到 body + fixed 定位，避免被工具条滚动容器裁剪 -->
    <Teleport to="body">
      <div v-if="permOpen" class="perm-backdrop" @click="permOpen = false"></div>
      <div v-if="permOpen" class="perm-pop" :style="permPopStyle">
        <div class="perm-pop-title">写入权限 · {{ wsName }}</div>
        <button v-for="p in WS_PERM_OPTS" :key="p.v" class="perm-row" :class="{ cur: wsPerm === p.v }" @click="pickPerm(p.v)">
          <span class="pr-dot"></span>
          <span class="pr-txt"><b>{{ p.n }}</b><small>{{ p.d }}</small></span>
        </button>
        <p class="perm-note">权限跟随工作区，对绑定它的所有对话生效。</p>
      </div>
    </Teleport>
  </footer>
</template>

<style scoped>
.model-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 0 4px 5px; }
.model-chip {
  display: inline-flex; align-items: center; gap: 5px;
  max-width: 80%; height: 24px; padding: 0 9px;
  border-radius: 12px; background: var(--surface); border: 1px solid var(--line);
  font-size: 11.5px; color: var(--txt-dim);
}
.model-chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-chip .chev { color: var(--txt-faint); flex: none; }
.model-chip.down { background: var(--surface-2); }
.model-chip.on {
  background: var(--accent);
  color: #fff;
  border-color: transparent;
  font-weight: 600;
}
.tools-strip {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 0 6px 6px;
  overflow-x: auto;
  scrollbar-width: none;
}
.tools-strip::-webkit-scrollbar {
  display: none;
}
.ts-pill {
  flex: none;
  height: 22px;
  padding: 0 9px;
  border-radius: 11px;
  font-size: 11px;
  color: var(--txt-dim);
  background: var(--surface);
  border: 1px solid var(--line);
  max-width: 36vw;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ts-pill.on {
  background: rgba(var(--accent-rgb), 0.16);
  color: var(--accent-text);
  border-color: transparent;
  font-weight: 600;
}
.ts-pill.dim {
  opacity: 0.55;
}
.model-chip:focus { outline: none; }
.model-chip:focus-visible { outline: none; }

/* 上下文用量：一条细进度条 + 数字，超 70% 变橙、超 90% 变红 */
.ctx-wrap { position: relative; flex: none; display: flex; align-items: center; }
.ctx-backdrop { position: fixed; inset: 0; z-index: 40; }
.ctx-pop {
  position: absolute; right: 0; bottom: calc(100% + 10px); z-index: 41;
  width: 216px; padding: 11px 13px 10px;
  background: var(--surface); border: 1px solid var(--line); border-radius: 14px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, .3);
  animation: ctxpop .16s cubic-bezier(.2, .9, .3, 1) both;
}
@keyframes ctxpop { from { opacity: 0; transform: translateY(6px) scale(.97); } to { opacity: 1; transform: none; } }
.ctx-pop-title { font-size: 11.5px; color: var(--txt-faint); margin-bottom: 7px; letter-spacing: .2px; }
.ctx-pop-row { display: flex; align-items: baseline; justify-content: space-between; font-size: 13px; color: var(--txt-dim); padding: 2.5px 0; }
.ctx-pop-row b { color: var(--txt); font-variant-numeric: tabular-nums; font-weight: 600; }

/* 写入权限：Teleport 到 body 的上拉菜单（fixed 定位，不被工具条裁剪） */
.perm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 190;
}
.perm-pop {
  position: fixed;
  z-index: 191;
  width: 252px;
  padding: 11px 12px 9px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.3);
  animation: ctxpop 0.16s cubic-bezier(0.2, 0.9, 0.3, 1) both;
}
.perm-pop-title {
  font-size: 11.5px;
  color: var(--txt-faint);
  margin-bottom: 6px;
  letter-spacing: 0.2px;
}
.perm-row {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 6px;
  border-radius: 10px;
  text-align: left;
}
.perm-row:active {
  background: rgba(var(--w-rgb), 0.07);
}
.perm-row.cur {
  background: rgba(var(--accent-rgb), 0.12);
}
.pr-dot {
  flex: none;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 1.6px solid var(--line);
  margin-top: 2px;
}
.perm-row.cur .pr-dot {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 3px var(--accent);
}
.pr-txt {
  flex: 1;
  min-width: 0;
}
.pr-txt b {
  display: block;
  font-size: 13px;
}
.pr-txt small {
  display: block;
  font-size: 10.5px;
  color: var(--txt-faint);
  line-height: 1.45;
  margin-top: 1px;
}
.perm-note {
  font-size: 10px;
  color: var(--txt-faint);
  margin: 6px 4px 0;
}
.ctx-pop p { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--line); font-size: 11px; line-height: 1.6; color: var(--txt-faint); }
.ctx-chip {
  display: inline-flex; align-items: center; gap: 6px;
  height: 22px; padding: 0 8px; flex: none;
  border-radius: 11px; background: transparent; border: 1px solid transparent;
  font-size: 10.5px; color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.ctx-chip:active { background: var(--surface-2); }
.ctx-bar {
  width: 26px; height: 3px; border-radius: 2px;
  background: rgba(var(--w-rgb), .14); overflow: hidden;
}
.ctx-bar i { display: block; height: 100%; border-radius: 2px; background: var(--txt-faint); transition: width .25s ease; }
.ctx-chip.warn { color: #c98a2e; }
.ctx-chip.warn .ctx-bar i { background: #c98a2e; }
.ctx-chip.danger { color: #d9534f; }
.ctx-chip.danger .ctx-bar i { background: #d9534f; }

/* 思考强度：流动渐变轨道 + 星点闪烁 + 白色圆钮（桌面版 GPT 式） */
.think-backdrop { position: fixed; inset: 0; z-index: 190; }
.think-pop {
  position: fixed; z-index: 191;
  width: 250px; padding: 12px 14px 11px;
  background: var(--surface); border: 1px solid var(--line); border-radius: 16px;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.35);
  animation: ctxpop 0.16s cubic-bezier(0.2, 0.9, 0.3, 1) both;
}
.think-head { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 10px; }
.think-t { font-size: 12.5px; font-weight: 600; color: var(--txt); }
.think-cur { font-size: 12px; color: var(--accent-text); font-weight: 600; }
.think-track {
  position: relative; height: 30px; border-radius: 15px;
  touch-action: none; cursor: pointer; user-select: none;
  /* 右侧未填充段永远是黑的（GPT 同款） */
  background: #0d0f14;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.08);
}
/* 左侧填充段：宽度跟随圆钮，配色随档位变化 */
.think-fill {
  position: absolute; left: 0; top: 0; bottom: 0;
  border-radius: 15px; overflow: hidden;
  transition: width 0.18s cubic-bezier(0.3, 0.85, 0.3, 1);
  background-size: 260% 100%;
  animation: thinkflow 5.5s ease-in-out infinite alternate;
  box-shadow: inset 0 0 8px rgba(255, 255, 255, 0.22);
}
/* GPT 式流光：一道柔和高光斜着周期性扫过亮区 */
.think-fill::after {
  content: '';
  position: absolute; top: 0; bottom: 0; left: 0; width: 60%;
  background: linear-gradient(100deg, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, 0.3) 45%, rgba(255, 255, 255, 0.5) 50%, rgba(255, 255, 255, 0.3) 55%, rgba(255, 255, 255, 0) 100%);
  transform: translateX(-170%) skewX(-16deg);
  animation: thinkshine 2.8s ease-in-out infinite;
  pointer-events: none;
}
/* 关」档：完全静止，不流光 */
.think-track.lv-off .think-fill::after { content: none; }
@keyframes thinkshine {
  0% { transform: translateX(-170%) skewX(-16deg); }
  55% { transform: translateX(300%) skewX(-16deg); }
  100% { transform: translateX(300%) skewX(-16deg); }
}
.think-track.lv-off .think-fill { background-image: linear-gradient(90deg, #3d434d, #565e6b); }
.think-track.lv-auto .think-fill { background-image: linear-gradient(90deg, #475569, #64748b); }
.think-track.lv-low .think-fill { background-image: linear-gradient(90deg, #35c26e, #2fd39a); }
.think-track.lv-medium .think-fill { background-image: linear-gradient(90deg, #22c1dc, #3b82f6); }
.think-track.lv-high .think-fill { background-image: linear-gradient(90deg, #8b5cf6, #d946ef); }
@keyframes thinkflow { from { background-position: 0% 50%; } to { background-position: 100% 50%; } }
.think-track .sp {
  position: absolute; width: 3px; height: 3px; border-radius: 50%;
  background: rgba(255, 255, 255, 0.95);
  animation: thinkspark 2.4s ease-in-out infinite;
  pointer-events: none;
}
.think-track .s1 { left: 20%; top: 28%; animation-delay: 0s; }
.think-track .s2 { left: 47%; top: 62%; animation-delay: 0.8s; }
.think-track .s3 { left: 73%; top: 30%; animation-delay: 1.5s; }
@keyframes thinkspark { 0%, 100% { opacity: 0.12; transform: scale(0.7); } 50% { opacity: 1; transform: scale(1.2); } }
.think-knob {
  position: absolute; top: 50%; width: 28px; height: 28px; border-radius: 50%;
  transform: translate(-50%, -50%); background: #fff;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4);
  transition: left 0.18s cubic-bezier(0.3, 0.85, 0.3, 1);
  pointer-events: none;
}
/* 拖动中关掉过渡：圆钮/填充跟手不橡皮筋；松手归位时保留 0.18s 动画 */
.think-track.dragging .think-fill,
.think-track.dragging .think-knob { transition: none; }
.think-scale { display: flex; justify-content: space-between; margin-top: 8px; }
.think-scale span { font-size: 10px; color: var(--txt-faint); cursor: pointer; padding: 3px 4px; margin: -3px 0; }
.think-scale span.on { color: var(--txt); font-weight: 700; }
.think-hint { margin-top: 7px; font-size: 10.5px; line-height: 1.55; color: var(--txt-faint); }
@media (prefers-reduced-motion: reduce) {
  .think-fill, .think-fill::after { animation: none; }
  .think-fill::after { content: none; }
  .think-track .sp { animation: none; opacity: 0.6; }
}
#fileBar {
  display: flex;
  gap: 6px;
  padding: 0 4px 6px;
  overflow-x: auto;
  scrollbar-width: none;
}
#fileBar::-webkit-scrollbar {
  display: none;
}
.file-chip-att {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  max-width: 240px;
  height: 30px;
  padding: 0 10px;
  border-radius: 15px;
  background: var(--surface);
  border: 1px solid var(--line);
  font-size: 12px;
  color: var(--txt-dim);
}
.file-chip-att .fc-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-chip-att button {
  font-size: 15px;
  color: var(--txt-faint);
  flex: none;
}
.gen-status {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--txt-dim);
  padding: 0 0 6px;
}
.gen-status i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent);
  animation: genbounce 1.1s infinite;
}
.gen-status i:nth-child(2) { animation-delay: .15s; }
.gen-status i:nth-child(3) { animation-delay: .3s; }
@keyframes genbounce { 0%,60%,100% { opacity: .3; transform: translateY(0) } 30% { opacity: 1; transform: translateY(-3px) } }
</style>
