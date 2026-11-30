<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { state, live, ui, activeConv, toast, sendQueue, WS_PERM_OPTS, type WsPerm } from '../lib/state'
import { sendMessage, scrollToBottom } from '../lib/chat'
import { openToolSheet, openModelSheet, openWsSheet, saveModelMeta, setWsPerm } from '../lib/api'
import { openVoice, startVoiceTurn } from '../lib/recorder'
import { stopSpeaking } from '../lib/tts'
import { fmtTokens, messagesTokens } from '../lib/context'
import { activeModelMeta, activeModel, fmtCtx, THINK_INFO, THINK_LEVELS } from '../lib/models'
import Icon from './Icon.vue'

/** 桌面输入卡片：附件条 → 输入框 → 工具行（左：附件/联网/思考；右：上下文/模型/语音/发送）；
 *  工作区 / 写入权限在卡片下方一行（WorkBuddy 式），窄窗口也不挤工具行 */

const text = ref('')
const ta = ref<HTMLTextAreaElement | null>(null)
const modelName = computed(() => state.cfg.model || '未配置模型')

/* ---------------- 上下文用量 ---------------- */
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
const ctxOpen = ref(false)

/* ---------------- 思考强度（渐变滑条，改当前模型 meta.thinking） ---------------- */
const thinkOpen = ref(false)
const thinkPill = ref<HTMLButtonElement | null>(null)
const thinkPopStyle = ref<Record<string, string>>({})
const thinkDragging = ref(false)
const thinkDraft = ref(0)
const thinkPend = ref('') // 松手后、保存确认前的乐观档位
const thinkTrack = ref<HTMLDivElement | null>(null)
const thinkLevel = computed(() => activeModelMeta().thinking || 'auto')
const thinkShow = computed(() =>
  thinkDragging.value ? THINK_LEVELS[thinkDraft.value] || 'auto' : thinkPend.value || thinkLevel.value,
)
const thinkShowIdx = computed(() => Math.max(0, (THINK_LEVELS as readonly string[]).indexOf(thinkShow.value)))
const thinkShowLabel = computed(() => THINK_INFO[thinkShow.value]?.label || '自动')
const thinkSuffix = computed(() => (thinkShow.value === 'auto' ? '' : '·' + (THINK_INFO[thinkShow.value]?.label || '')))
const knobLeft = computed(() => `calc(14px + (100% - 28px) * ${thinkShowIdx.value / (THINK_LEVELS.length - 1)})`)

function toggleThink() {
  if (!thinkOpen.value) {
    const el = thinkPill.value
    if (el) {
      const r = el.getBoundingClientRect()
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
  if (thinkDraft.value !== i) thinkDraft.value = i
}
function thinkDown(e: PointerEvent) {
  thinkTrack.value?.setPointerCapture?.(e.pointerId)
  thinkDraft.value = thinkShowIdx.value
  thinkDragging.value = true
  thinkPoint(e)
}
function thinkMove(e: PointerEvent) {
  if (!thinkDragging.value) return
  thinkPoint(e)
}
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
  } catch (e: any) {
    toast(e?.message || '保存失败，稍后再试')
  } finally {
    if (thinkPend.value === level) thinkPend.value = ''
  }
}
async function thinkUp() {
  if (!thinkDragging.value) return
  thinkDragging.value = false
  thinkCommit(thinkDraft.value)
}
function thinkTapLevel(i: number) {
  thinkCommit(i)
}

/* ---------------- 草稿：切换会话不丢 ---------------- */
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

/* ---------------- 输入框自适应高度 ---------------- */
function autoResize() {
  const el = ta.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(220, el.scrollHeight) + 'px'
}
watch(text, () => nextTick(autoResize))

/* ---------------- 发送 / 停止 / 排队 ---------------- */
function doSend() {
  const t = text.value.trim()
  const images = state.pendingImages.slice()
  const files = state.pendingFiles.slice()
  if (!t && !images.length && !files.length) return
  text.value = ''
  state.pendingImages = []
  state.pendingFiles = []
  if (state.activeId) delete state.drafts[state.activeId]
  nextTick(autoResize)
  if (state.streaming) {
    // 流式中：排队不覆盖，当前回答一结束自动发出；队列本身有提示，不再弹 toast
    sendQueue.push({ text: t, images, files })
    return
  }
  sendMessage(t, { images, files })
}
function jumpQueue(i: number) {
  // 插队：把这条挪到队首，当前回答一结束它就是下一条
  if (i <= 0) return
  const [q] = sendQueue.splice(i, 1)
  sendQueue.unshift(q)
}
function editQueue(i: number) {
  // 编辑：放回输入框（连同图片/附件），从队列移除
  const q = sendQueue.splice(i, 1)[0]
  text.value = q.text
  state.pendingImages = q.images ? [...q.images] : []
  state.pendingFiles = q.files ? [...q.files] : []
  nextTick(autoResize)
}
/* ---------------- 任务清单：输入栏上方的紧凑进度胶囊 ---------------- */
type TaskItem = { text: string; done: boolean }
const lastTodo = computed<TaskItem[] | null>(() => {
  const c = activeConv()
  if (!c) return null
  for (let i = c.messages.length - 1; i >= 0; i--) {
    const t = c.messages[i].todo
    if (t?.length) return t
  }
  return null
})
/** 流式中只显示本轮的实时清单；结束后保留最后一轮的清单，直到下一条消息发出 */
const taskTodo = computed<TaskItem[] | null>(() => {
  if (state.streaming) return live.todo?.length ? live.todo : null
  return lastTodo.value
})
const taskDone = computed(() => (taskTodo.value || []).filter((t) => t.done).length)
const taskAllDone = computed(() => !!taskTodo.value && taskDone.value === taskTodo.value.length)
const taskOpen = ref(false)
watch(
  () => taskTodo.value?.length || 0,
  (n) => {
    if (n > 0) taskOpen.value = true
    else taskOpen.value = false
  },
  { immediate: true },
)
watch(taskAllDone, (done) => {
  if (!done) return
  setTimeout(() => {
    if (taskAllDone.value) taskOpen.value = false
  }, 1100)
})
function toggleTask() {
  taskOpen.value = !taskOpen.value
}

/* ---------------- 后台 Bash：Kimi Code 式芯片 + 命令列表面板 ---------------- */
type BashAct = { label: string; ok: boolean }
const lastBash = computed<BashAct[]>(() => {
  const c = activeConv()
  if (!c) return []
  for (let i = c.messages.length - 1; i >= 0; i--) {
    const acts = (c.messages[i].activity || []).filter((a) => a.kind === '命令')
    if (acts.length) return acts.map((a) => ({ label: a.label, ok: a.ok }))
  }
  return []
})
/** 流式中显示本轮实时命令；结束后保留最后一轮的，跟任务清单同一策略 */
const bashActs = computed<BashAct[]>(() => {
  if (state.streaming) return live.activity.filter((a) => a.kind === '命令').map((a) => ({ label: a.label, ok: a.ok }))
  return lastBash.value
})
const bashOpen = ref(false)
watch(
  () => bashActs.value.length,
  (n) => {
    if (n === 0) bashOpen.value = false
  },
)
function toggleBash() {
  bashOpen.value = !bashOpen.value
}

function stop() {
  state.abort?.abort()
  stopSpeaking()
}
function onSendClick() {
  // 发送按钮在流式中显示为「停止」：点击=打断；Enter 则排队不打断
  if (state.streaming) stop()
  else doSend()
}
function onFocus() {
  ui.stick = true
  scrollToBottom(true, true)
}
function onEnter(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    doSend()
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

/* ---------------- 工具行状态 ---------------- */
function cycleSearch() {
  const order = ['auto', 'on', 'off'] as const
  state.searchMode = order[(order.indexOf(state.searchMode) + 1) % 3]
  localStorage.setItem('aivoice.search', state.searchMode)
}

/* 工作区：chip 显示当前会话绑定的文件夹 */
const wsName = computed(() => {
  const c = activeConv()
  const id = c?.ws
  if (!id) return ''
  const w = state.workspaces.find((x) => x.id === id)
  if (w) return w.name
  return c?.wsName ? `${c.wsName} · 已移除` : '已移除'
})

/* 写入权限：跟随当前会话绑定的工作区 */
const permOpen = ref(false)
const permPill = ref<HTMLButtonElement | null>(null)
const permPopStyle = ref<Record<string, string>>({})
const wsPerm = computed<WsPerm>(() => {
  const id = activeConv()?.ws
  if (!id) return 'ask'
  return state.workspaces.find((w) => w.id === id)?.perm || 'ask'
})
const permInfo = computed(() => WS_PERM_OPTS.find((o) => o.v === wsPerm.value))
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

function closePops() {
  ctxOpen.value = false
  thinkOpen.value = false
  permOpen.value = false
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
      <Icon name="arrow-up" :size="14" />
      <span>回到最新</span>
    </button>

    <!-- 任务清单 + 后台 Bash：输入栏上方的状态条（参考 Kimi Code 的进度胶囊） -->
    <div v-if="(taskTodo && taskTodo.length) || bashActs.length" class="task-strip">
      <div class="task-wrap">
        <div class="strip-row">
          <!-- 后台 Bash 芯片：命令执行期间亮「运行中」脉冲 -->
          <div v-if="bashActs.length" class="bash-wrap">
            <button class="task-pill bash" :class="{ running: live.bashRunning }" :aria-expanded="bashOpen" @click="toggleBash">
              <span class="tp-check bash-ico">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9l4 4-4 4" /><path d="M11 15h6" /><rect x="2" y="4" width="20" height="16" rx="3" /></svg>
              </span>
              <span class="tp-label">后台 Bash</span>
              <span v-if="live.bashRunning" class="bash-run"><i class="pulse"></i>运行中</span>
              <span v-else class="tp-count">{{ bashActs.length }}</span>
              <svg class="tp-chev" :class="{ open: bashOpen }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
            </button>
            <Transition name="task">
              <div v-if="bashOpen" class="task-list bash-list">
                <div v-for="(b, i) in bashActs" :key="i" class="task-row done">
                  <span class="tr-mark">
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                  </span>
                  <span class="tr-text mono">{{ b.label }}</span>
                </div>
              </div>
            </Transition>
          </div>
          <!-- 任务进度胶囊：Kimi Code 式「当前进度 n/m」，面板向上展开不盖输入框 -->
          <div v-if="taskTodo && taskTodo.length" class="pill-wrap">
            <button
              class="task-pill"
              :class="{ done: taskAllDone }"
              :aria-expanded="taskOpen"
              @click="toggleTask"
            >
              <span class="tp-check">
                <svg v-if="taskAllDone" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                <svg v-else width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14" /></svg>
              </span>
              <span class="tp-label">{{ taskAllDone ? '已完成' : '当前进度' }}</span>
              <span class="tp-count">{{ taskDone }}/{{ taskTodo.length }}</span>
              <svg class="tp-chev" :class="{ open: taskOpen }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
            </button>
            <Transition name="task">
              <div v-if="taskOpen" class="task-list">
                <div v-for="(t, i) in taskTodo" :key="i" class="task-row" :class="{ done: t.done, current: !t.done && i === taskDone }">
                  <span class="tr-mark">
                    <svg v-if="t.done" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                    <i v-else></i>
                  </span>
                  <span class="tr-text">{{ t.text }}</span>
                </div>
              </div>
            </Transition>
          </div>
        </div>
      </div>
    </div>

    <div class="cp-card" @pointerdown="closePops">
      <!-- 附件条 -->
      <div v-if="state.pendingImages.length" class="cp-attach">
        <div v-for="(src, i) in state.pendingImages" :key="i" class="cp-thumb">
          <img :src="src" alt="" />
          <button aria-label="移除" @click.stop="removeImage(i)"><Icon name="close" :size="12" /></button>
        </div>
      </div>
      <div v-if="state.pendingFiles.length" class="cp-attach">
        <span v-for="(f, i) in state.pendingFiles" :key="f.name + i" class="cp-filechip">
          <Icon name="file" :size="13" />
          <span class="n">{{ f.name }}</span>
          <span class="c">{{ f.chars }} 字{{ f.truncated ? '（截断）' : '' }}</span>
          <button aria-label="移除" @click.stop="removeFile(i)"><Icon name="close" :size="12" /></button>
        </span>
      </div>

      <!-- 输入框 -->
      <textarea
        ref="ta"
        id="cpInput"
        class="cp-input"
        v-model="text"
        rows="1"
        placeholder="发消息…"
        autocomplete="off"
        autocorrect="off"
        autocapitalize="off"
        spellcheck="false"
        @input="autoResize"
        @keydown="onEnter"
        @focus="onFocus"
      ></textarea>

      <!-- 工具行：左 = 附件 / 工作区 / 权限 / 联网 / 思考；右 = 上下文 / 模型 / 语音 / 发送 -->
      <div class="cp-bar">
        <div class="cp-left">
          <button id="btnTools" class="cp-icon" :class="{ open: ui.toolSheet }" title="附件 / 工具 / 知识库 / 文件" @click="openToolSheet">
            <Icon name="plus" :size="17" />
          </button>
          <button
            class="cp-chip"
            :class="{ on: state.searchMode === 'on', dim: state.searchMode === 'off' }"
            title="联网搜索：自动 / 开 / 关（点击切换）"
            @click="cycleSearch"
          >
            <Icon name="globe" :size="14" />
            <span>联网</span>
          </button>
          <button ref="thinkPill" class="cp-chip" :class="{ on: thinkShow !== 'auto' }" :title="`思考强度：${thinkShowLabel}（点击调整）`" @pointerdown.stop @click="toggleThink">
            <Icon name="brain" :size="14" />
            <span>思考{{ thinkSuffix }}</span>
          </button>
          <button v-if="state.toolsMode" class="cp-chip on" title="工具调用已开（在 + 菜单里关）" @click="openToolSheet">
            <Icon name="wrench" :size="13" /><span>工具</span>
          </button>
          <button v-if="state.realtimeMode" class="cp-chip on" title="实时语音已开（在 + 菜单里关）" @click="openToolSheet">
            <Icon name="mic" :size="13" /><span>实时</span>
          </button>
          <button
            class="cp-chip"
            :class="{ on: !!wsName }"
            :title="wsName ? `工作区：${wsName}（点击更换）` : '绑定工作区后，AI 可读写这个文件夹'"
            @click="openWsSheet"
          >
            <Icon name="folder" :size="14" />
            <span>{{ wsName || '工作区' }}</span>
          </button>
          <button
            v-if="wsName"
            ref="permPill"
            class="cp-chip perm"
            :class="`p-${wsPerm}`"
            :title="`写入权限：${permInfo?.d || ''}（跟随工作区，点击更换）`"
            @pointerdown.stop
            @click="togglePerm"
          >
            <Icon name="shield" :size="13" />
            <span>{{ permInfo?.n || '默认权限' }}</span>
          </button>
        </div>

        <div class="cp-right">
          <button
            class="cp-ctx"
            :class="{ warn: ctxPct >= 0.7 && ctxPct < 0.9, danger: ctxPct >= 0.9 }"
            :title="`上下文约 ${fmtTokens(ctxUsed)} / ${fmtCtx(ctxLimit)} tokens`"
            @pointerdown.stop
            @click.stop="ctxOpen = !ctxOpen; thinkOpen = false; permOpen = false"
          >
            <span class="ctx-bar"><i :style="{ width: Math.max(3, ctxPct * 100) + '%' }"></i></span>
            <span class="ctx-num">{{ fmtTokens(ctxUsed) }}/{{ fmtCtx(ctxLimit) }}</span>
          </button>
          <button class="cp-chip model" :title="modelName" @click="openModelSheet()">
            <Icon name="cpu" :size="13" />
            <span>{{ modelName }}</span>
            <Icon name="chevron-down" :size="11" class="chev" />
          </button>
          <button
            v-if="!state.streaming && !text.trim() && !state.pendingImages.length && !state.pendingFiles.length"
            id="btnMic"
            class="cp-icon"
            title="语音输入（点击开始 / 再点结束）"
            @click="onMic"
          >
            <Icon name="mic" :size="18" />
          </button>
          <button
            v-else
            id="btnSend"
            :class="{ stopping: state.streaming }"
            :aria-label="state.streaming ? '停止生成' : '发送'"
            :title="state.streaming ? '停止生成' : '发送  Enter'"
            @click="onSendClick"
          >
            <Icon :name="state.streaming ? 'stop' : 'arrow-up'" :size="16" />
          </button>
        </div>
      </div>

      <!-- 上下文用量弹层（卡片内，向上） -->
      <div v-if="ctxOpen" class="cp-pop" @pointerdown.stop>
        <div class="cp-pop-title">上下文用量</div>
        <div class="cp-pop-row"><span>已用</span><b>{{ fmtTokens(ctxUsed) }} tokens</b></div>
        <div class="cp-pop-row"><span>上限</span><b>{{ fmtCtx(ctxLimit) }}</b></div>
        <div class="cp-pop-row"><span>剩余</span><b>{{ fmtTokens(ctxLeft) }}</b></div>
        <p>上限是该模型的上下文窗口，可在「模型 → ⋯ → 上下文」里改；快满了就新建对话。</p>
      </div>
    </div>

    <!-- 卡片下方：排队指示 / 生成状态（排队时不占额外高度，仅显示） -->
    <div class="cp-under" v-if="sendQueue.length">
      <div class="cp-queue">
        <span class="q-label">排队 {{ sendQueue.length }} · 答完自动发</span>
        <div class="q-items">
          <span v-for="(q, i) in sendQueue" :key="i" class="q-item" :class="{ head: i === 0 }">
            <span class="q-text">{{ q.text || (q.images?.length ? '图片' : '文件') }}</span>
            <span class="q-acts">
              <button
                class="q-act bolt"
                :disabled="i === 0"
                :title="i === 0 ? '下一条就发它' : '插队：挪到队首，答完当前就发'"
                @click="jumpQueue(i)"
              >
                <Icon name="bolt" :size="12" /><span>插队</span>
              </button>
              <button class="q-act edit" title="放回输入框编辑" @click="editQueue(i)">
                <Icon name="edit" :size="12" /><span>编辑</span>
              </button>
              <button class="q-x" title="取消这条" @click="sendQueue.splice(i, 1)">
                <Icon name="close" :size="11" />
              </button>
            </span>
          </span>
        </div>
      </div>
    </div>

    <!-- 思考强度 / 写入权限：Teleport 到 body 用 fixed 定位，不被卡片裁剪 -->
    <Teleport to="body">
      <div v-if="thinkOpen" class="cp-backdrop" @click="thinkOpen = false"></div>
      <div v-if="thinkOpen" class="cp-pop fixed think" :style="thinkPopStyle">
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
        <p class="cp-pop-p">{{ THINK_INFO[thinkShow]?.hint }} · 拖动圆点或点击档位，对当前模型的所有对话生效</p>
      </div>

      <div v-if="permOpen" class="cp-backdrop" @click="permOpen = false"></div>
      <div v-if="permOpen" class="cp-pop fixed" :style="permPopStyle">
        <div class="cp-pop-title">写入权限 · {{ wsName }}</div>
        <button v-for="p in WS_PERM_OPTS" :key="p.v" class="perm-row" :class="{ cur: wsPerm === p.v }" @click="pickPerm(p.v)">
          <span class="pr-dot"></span>
          <span class="pr-txt"><b>{{ p.n }}</b><small>{{ p.d }}</small></span>
        </button>
        <p class="cp-pop-p">权限跟随工作区，对绑定它的所有对话生效。</p>
      </div>
    </Teleport>
  </footer>
</template>

<style scoped>
#composer {
  width: 100%;
}
.cp-card {
  position: relative;
  max-width: 800px;
  margin: 0;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.06);
  transition: border-color 0.15s, box-shadow 0.2s;
}
.cp-card:focus-within {
  border-color: rgba(var(--accent-rgb), 0.5);
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.1), 0 0 0 3px rgba(var(--accent-rgb), 0.08);
}

/* 附件条 */
.cp-attach {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px 0;
}
.cp-attach:empty {
  display: none;
}
.cp-thumb {
  position: relative;
  width: 60px;
  height: 60px;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--line);
  animation: attachIn 0.2s var(--ease) both;
}
@keyframes attachIn {
  from {
    opacity: 0;
    transform: scale(0.9);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.cp-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.cp-thumb button {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.7);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
}
.cp-filechip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px 0 9px;
  border-radius: 8px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  font-size: 12px;
  color: var(--txt-dim);
  max-width: 280px;
  animation: attachIn 0.2s var(--ease) both;
}
.cp-filechip .n {
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-filechip .c {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
.cp-filechip button {
  display: flex;
  color: var(--txt-faint);
  margin-left: 2px;
}
.cp-filechip button:hover {
  color: var(--danger);
}

/* 输入框 */
.cp-input {
  display: block;
  width: 100%;
  min-height: 24px;
  max-height: 220px;
  padding: 10px 14px 2px;
  resize: none;
  font-size: 14.5px;
  line-height: 1.55;
  color: var(--txt);
  background: transparent;
  border: 0;
  outline: none;
  caret-color: var(--accent);
}
.cp-input::placeholder {
  color: var(--txt-faint);
}

/* 工具行：固定单行排版——不管右面板/窗口怎么挤压，按钮顺序和位置永远一致，
   放不下时靠 chip 文字省略号收缩，绝不换行、绝不裁掉右侧发送按钮 */
.cp-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px 8px;
  padding: 5px 8px 7px 10px;
  min-height: 38px;
  flex-wrap: nowrap;
}
.cp-left,
.cp-right {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex-wrap: nowrap;
}
.cp-left {
  flex: 1 1 200px;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 2px 4px;
}
.cp-right {
  flex: none;
}
.cp-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: 8px;
  color: var(--txt-dim);
  font-size: 12.5px;
  white-space: nowrap;
  min-width: 0;
  max-width: 200px;
  transition: background 0.15s, color 0.15s;
}
.cp-chip span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.cp-chip:hover {
  background: rgba(var(--w-rgb), 0.07);
  color: var(--txt);
}
.cp-chip.on {
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.12);
}
.cp-chip.on:hover {
  background: rgba(var(--accent-rgb), 0.18);
}
.cp-chip.dim {
  opacity: 0.6;
}
.cp-chip .chev {
  color: var(--txt-faint);
}
.cp-chip.model {
  max-width: 220px;
  color: var(--txt);
  font-weight: 500;
}
.cp-icon {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-dim);
  flex: none;
  transition: background 0.15s, color 0.15s, transform 0.2s var(--ease);
}
.cp-icon:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.cp-icon:active {
  transform: scale(0.92);
}
#btnTools.open {
  transform: rotate(45deg);
  color: var(--txt);
}
#btnMic {
  color: var(--txt);
}
#btnSend {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
  background: var(--btn-bg);
  color: var(--btn-fg);
  transition: background 0.15s, transform 0.15s var(--ease), opacity 0.15s;
  animation: sendReady 0.18s var(--ease);
}
@keyframes sendReady {
  from {
    transform: scale(0.78);
    opacity: 0.5;
  }
  to {
    transform: scale(1);
    opacity: 1;
  }
}
#btnSend:hover {
  opacity: 0.88;
}
#btnSend:active {
  transform: scale(0.9);
}
#btnSend.stopping {
  background: var(--danger);
  color: #fff;
  box-shadow: 0 0 0 4px rgba(var(--danger-rgb), 0.16);
}

/* 上下文用量 */
.cp-ctx {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 7px;
  border-radius: 7px;
  color: var(--txt-faint);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  flex: none;
}
.cp-ctx:hover {
  background: rgba(var(--w-rgb), 0.06);
}
.ctx-bar {
  width: 34px;
  height: 3px;
  border-radius: 2px;
  background: rgba(var(--w-rgb), 0.12);
  overflow: hidden;
}
.ctx-bar i {
  display: block;
  height: 100%;
  border-radius: 2px;
  background: var(--txt-faint);
  transition: width 0.25s ease;
}
.cp-ctx.warn {
  color: #c98a2e;
}
.cp-ctx.warn .ctx-bar i {
  background: #c98a2e;
}
.cp-ctx.danger {
  color: #d9534f;
}
.cp-ctx.danger .ctx-bar i {
  background: #d9534f;
}

/* 弹层（卡片内 / fixed 两种） */
.cp-pop {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: var(--shadow-pop);
  animation: ctxpop 0.15s var(--ease) both;
}
.cp-pop.fixed {
  position: fixed;
  z-index: 191;
  width: 252px;
  padding: 11px 12px 9px;
}
.cp-pop.fixed.think {
  width: 260px;
  padding: 12px 14px 11px;
}
.cp-card > .cp-pop {
  position: absolute;
  right: 10px;
  bottom: calc(100% + 8px);
  z-index: 40;
  width: 232px;
  padding: 11px 13px 10px;
}
@keyframes ctxpop {
  from {
    opacity: 0;
    transform: translateY(6px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.cp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 190;
}
.cp-pop-title {
  font-size: 11.5px;
  color: var(--txt-faint);
  margin-bottom: 7px;
  letter-spacing: 0.2px;
}
.cp-pop-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 13px;
  color: var(--txt-dim);
  padding: 2.5px 0;
}
.cp-pop-row b {
  color: var(--txt);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
.cp-pop-p {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
  font-size: 11px;
  line-height: 1.6;
  color: var(--txt-faint);
}
.cp-card > .cp-pop p {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
  font-size: 11px;
  line-height: 1.6;
  color: var(--txt-faint);
}

/* 写入权限 */
.perm-row {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 6px;
  border-radius: 10px;
  text-align: left;
}
.perm-row:hover {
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
  color: var(--txt);
}
.pr-txt small {
  display: block;
  font-size: 10.5px;
  color: var(--txt-faint);
  line-height: 1.45;
  margin-top: 1px;
}

/* 思考强度：渐变轨道 + 圆钮 */
.think-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 10px;
}
.think-t {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--txt);
}
.think-cur {
  font-size: 12px;
  color: var(--accent-text);
  font-weight: 600;
}
.think-track {
  position: relative;
  height: 30px;
  border-radius: 15px;
  touch-action: none;
  cursor: pointer;
  user-select: none;
  background: #0d0f14;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.08);
}
.think-fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 15px;
  overflow: hidden;
  transition: width 0.18s cubic-bezier(0.3, 0.85, 0.3, 1);
  background-size: 260% 100%;
  animation: thinkflow 5.5s ease-in-out infinite alternate;
  box-shadow: inset 0 0 8px rgba(255, 255, 255, 0.22);
}
.think-fill::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 60%;
  background: linear-gradient(
    100deg,
    rgba(255, 255, 255, 0) 0%,
    rgba(255, 255, 255, 0.3) 45%,
    rgba(255, 255, 255, 0.5) 50%,
    rgba(255, 255, 255, 0.3) 55%,
    rgba(255, 255, 255, 0) 100%
  );
  transform: translateX(-170%) skewX(-16deg);
  animation: thinkshine 2.8s ease-in-out infinite;
  pointer-events: none;
}
.think-track.lv-off .think-fill::after {
  content: none;
}
@keyframes thinkshine {
  0% {
    transform: translateX(-170%) skewX(-16deg);
  }
  55% {
    transform: translateX(300%) skewX(-16deg);
  }
  100% {
    transform: translateX(300%) skewX(-16deg);
  }
}
.think-track.lv-off .think-fill {
  background-image: linear-gradient(90deg, #3d434d, #565e6b);
}
.think-track.lv-auto .think-fill {
  background-image: linear-gradient(90deg, #475569, #64748b);
}
.think-track.lv-low .think-fill {
  background-image: linear-gradient(90deg, #35c26e, #2fd39a);
}
.think-track.lv-medium .think-fill {
  background-image: linear-gradient(90deg, #22c1dc, #3b82f6);
}
.think-track.lv-high .think-fill {
  background-image: linear-gradient(90deg, #8b5cf6, #d946ef);
}
@keyframes thinkflow {
  from {
    background-position: 0% 50%;
  }
  to {
    background-position: 100% 50%;
  }
}
.think-track .sp {
  position: absolute;
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.95);
  animation: thinkspark 2.4s ease-in-out infinite;
  pointer-events: none;
}
.think-track .s1 {
  left: 20%;
  top: 28%;
}
.think-track .s2 {
  left: 47%;
  top: 62%;
  animation-delay: 0.8s;
}
.think-track .s3 {
  left: 73%;
  top: 30%;
  animation-delay: 1.5s;
}
@keyframes thinkspark {
  0%,
  100% {
    opacity: 0.12;
    transform: scale(0.7);
  }
  50% {
    opacity: 1;
    transform: scale(1.2);
  }
}
.think-knob {
  position: absolute;
  top: 50%;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  background: #fff;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4);
  transition: left 0.18s cubic-bezier(0.3, 0.85, 0.3, 1);
  pointer-events: none;
}
.think-track.dragging .think-fill,
.think-track.dragging .think-knob {
  transition: none;
}
.think-scale {
  display: flex;
  justify-content: space-between;
  margin-top: 8px;
}
.think-scale span {
  font-size: 10.5px;
  color: var(--txt-faint);
  cursor: pointer;
  padding: 3px 4px;
  margin: -3px 0;
}
.think-scale span.on {
  color: var(--txt);
  font-weight: 700;
}
@media (prefers-reduced-motion: reduce) {
  .think-fill,
  .think-fill::after {
    animation: none;
  }
  .think-fill::after {
    content: none;
  }
  .think-track .sp {
    animation: none;
    opacity: 0.6;
  }
}

/* 卡片下方：左 = 工作区 / 写入权限（WorkBuddy 式扁胶囊），右 = 生成状态 */
.cp-under {
  max-width: 800px;
  margin: 2px 0 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 4px;
}
.cp-ws {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}
.cp-ws-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: 12px;
  color: var(--txt-faint);
  white-space: nowrap;
  min-width: 0;
  max-width: 260px;
  transition: background 0.15s, color 0.15s;
}
.cp-ws-pill span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.cp-ws-pill:hover {
  background: rgba(var(--w-rgb), 0.06);
  color: var(--txt);
}
.cp-ws-pill.set {
  color: var(--txt-dim);
}
.cp-ws-pill .chev {
  opacity: 0.75;
}
/* 权限状态色：默认灰、自动审核绿、完全访问红（对齐 WorkBuddy 的「允许全访问」警示色） */
.cp-ws-pill.perm {
  color: var(--txt-dim);
}
.cp-ws-pill.perm.p-auto,
.cp-chip.perm.p-auto {
  color: var(--accent-text);
}
.cp-ws-pill.perm.p-full,
.cp-chip.perm.p-full {
  color: var(--danger);
}
.cp-ws-pill.perm.p-full:hover,
.cp-chip.perm.p-full:hover {
  background: rgba(var(--danger-rgb), 0.08);
  color: var(--danger);
}
.cp-hint {
  min-height: 16px;
  display: flex;
  justify-content: flex-end;
  align-items: center;
  font-size: 11.5px;
  color: var(--txt-faint);
  text-align: right;
}

/* ---------------- 任务清单：输入栏上方的紧凑进度胶囊 ---------------- */
.task-strip {
  display: flex;
  justify-content: center;
  margin: 0 0 9px;
}
.task-wrap {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.strip-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.pill-wrap,
.bash-wrap {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.task-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 29px;
  padding: 0 12px 0 8px;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--txt-dim);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  transition: background 0.16s, border-color 0.16s, color 0.16s;
}
.task-pill:hover {
  background: var(--surface-3);
  color: var(--txt);
}
.task-pill .tp-check {
  flex: none;
  width: 17px;
  height: 17px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(var(--accent-rgb), 0.14);
  color: var(--accent);
}
.task-pill.done .tp-check {
  background: var(--accent);
  color: #fff;
}
.task-pill.done {
  border-color: rgba(var(--accent-rgb), 0.32);
  color: var(--txt);
}
.task-pill .tp-count {
  color: var(--accent);
  font-weight: 600;
}
.task-pill .tp-chev {
  color: var(--txt-faint);
  transition: transform 0.18s var(--ease);
}
.task-pill .tp-chev.open {
  transform: rotate(180deg);
}
.task-list {
  position: absolute;
  /* 向上展开（Kimi Code 式）：面板出现在胶囊上方，不再盖住输入框 */
  bottom: calc(100% + 8px);
  left: 50%;
  transform: translateX(-50%);
  z-index: 30;
  width: min(340px, 88vw);
  padding: 7px 10px;
  border-radius: 13px;
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
/* 命令列表更宽一点，等宽字体展示命令原文 */
.bash-list {
  width: min(420px, 92vw);
}
.bash-list .tr-text.mono {
  font-family: var(--font-mono);
  font-size: 11.5px;
}
/* 后台 Bash 芯片：运行中亮绿色脉冲点（Kimi Code 的 ⏻ 质感） */
.task-pill.bash {
  background: var(--surface-2);
  font-variant-numeric: tabular-nums;
}
.task-pill.bash.running {
  border-color: rgba(var(--accent-rgb), 0.4);
  color: var(--txt);
}
.task-pill.bash .bash-ico {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt-dim);
}
.task-pill.bash.running .bash-ico {
  background: rgba(var(--accent-rgb), 0.16);
  color: var(--accent);
}
.bash-run {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--accent);
}
.bash-run .pulse {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: bashpulse 1.1s ease-in-out infinite;
}
@keyframes bashpulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.35;
    transform: scale(0.78);
  }
}
.task-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 25px;
  font-size: 12px;
  color: var(--txt-dim);
}
.task-row .tr-mark {
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--line);
  color: var(--accent);
}
.task-row.done .tr-mark {
  background: rgba(var(--accent-rgb), 0.14);
  border-color: rgba(var(--accent-rgb), 0.3);
}
.task-row .tr-mark i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--txt-faint);
}
.task-row.current .tr-mark {
  border-color: var(--accent);
}
.task-row.current .tr-mark i {
  background: var(--accent);
}
.task-row.done .tr-text {
  color: var(--txt-faint);
  text-decoration: line-through;
  text-decoration-color: var(--line);
}
.task-row.current .tr-text {
  color: var(--txt);
  font-weight: 500;
}
.task-row .tr-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.task-enter-active,
.task-leave-active {
  transition: opacity 0.16s ease;
}
.task-enter-from,
.task-leave-to {
  opacity: 0;
}

/* 排队队列：每条明确给出「插队 / 编辑」两个操作，图标跟随主题 currentColor */
.cp-queue {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 11.5px;
  color: var(--txt-faint);
}
.cp-queue .q-label {
  flex: none;
  color: var(--accent-text);
}
.q-items {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.q-items::-webkit-scrollbar {
  display: none;
}
.cp-queue .q-item {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 300px;
  padding: 3px 4px 3px 9px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.cp-queue .q-item.head {
  border-color: rgba(var(--accent-rgb), 0.35);
}
.cp-queue .q-text {
  max-width: 130px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt-dim);
}
.q-acts {
  display: inline-flex;
  align-items: center;
  gap: 1px;
}
.cp-queue .q-act {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 22px;
  padding: 0 6px;
  border-radius: 7px;
  color: var(--txt-faint);
  font-size: 11px;
  transition: background 0.14s, color 0.14s;
}
.cp-queue .q-act.bolt {
  color: var(--accent-text);
}
.cp-queue .q-act:hover:not(:disabled) {
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--accent);
}
.cp-queue .q-act:disabled {
  opacity: 0.4;
}
.cp-queue .q-x {
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
}
.cp-queue .q-x:hover {
  background: rgba(var(--danger-rgb), 0.12);
  color: var(--danger);
}
</style>
