<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { state, ui, activeConv, toast, sendQueue, liveFor, WS_PERM_OPTS, type WsPerm } from '../lib/state'
import { sendMessage, scrollToBottom } from '../lib/chat'
import { setPanelTab } from '../lib/shell'
import { openToolSheet, setWsPerm, cancelChat } from '../lib/api'
import { addImageFiles } from '../lib/images'
import { openVoice, startVoiceTurn } from '../lib/recorder'
import { stopSpeaking } from '../lib/tts'
import { fmtTokens, messagesTokens } from '../lib/context'
import { activeModelMeta, fmtCtx, THINK_INFO } from '../lib/models'
import { mascot, cheer as cheerMascot, pet as petMascot, poke as pokeMascot, setTyping } from '../lib/mascot'
import Icon from './Icon.vue'
import Mascot from './Mascot.vue'
import ModelPickPop from './ModelPickPop.vue'
import ChoiceCard from './ChoiceCard.vue'

/** 桌面输入卡片：附件条 → 输入框 → 工具行（左：附件/联网/思考；右：上下文/模型/语音/发送）；
 *  工作区 / 写入权限在卡片下方一行（WorkBuddy 式），窄窗口也不挤工具行 */

const text = ref('')
const ta = ref<HTMLTextAreaElement | null>(null)
const modelName = computed(() => state.cfg.model || '未配置模型')
const modelOpen = ref(false)
/** 模型胶囊：弹层贴着它向上展开（位置由 ModelPickPop 自己算） */
const modelBtn = ref<HTMLElement | null>(null)

/* ---------------- 空会话首屏：吉祥物 + 快捷建议（Kimi Code 式） ---------------- */
const live = computed(() => liveFor(state.activeId))
const isEmpty = computed(() => !(activeConv()?.messages?.length) && !live.value.active)

/* 首字延迟 / 输出速度（DeepSeek Harness 式）：流式中用实时估算，空闲时显示上次回答的定格值 */
const perfStats = computed(() => {
  const lv = live.value
  if (lv.active) {
    if (lv.ttftMs == null) return '等待首字…'
    const tps = Math.round(lv.tps || 0)
    return `首字 ${(lv.ttftMs / 1000).toFixed(1)}s · ${tps > 0 ? `${tps} tok/s` : '生成中…'}`
  }
  const msgs = activeConv()?.messages || []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m.role === 'assistant' && m.tps) {
      return `上次回答：首字 ${((m.ttft || 0) / 1000).toFixed(1)}s · ${m.tps} tok/s`
    }
  }
  return ''
})
/* 小助手的表情走全局情绪总线：标题栏/关于面板/输入卡三处同步，
   打字=思考、跑工具=干活、报错=难过、忙完或被点=开心、久不动=犯困 */
watch(text, () => setTyping(!!text.value.trim()), { immediate: true })

type Sugg = { icon: string; label: string; prompt: string }
const suggestions = computed<Sugg[]>(() =>
  activeConv()?.ws
    ? [
        { icon: 'layers', label: '熟悉这个项目', prompt: '请先浏览工作区的目录结构，找出入口文件和主要模块，用一段话讲清楚这个项目是做什么的、怎么组织的。' },
        { icon: 'search', label: '定位一段实现', prompt: '我想找一段实现：' },
        { icon: 'bug', label: '修复一个问题', prompt: '遇到了一个问题：' },
        { icon: 'code', label: '写个脚本', prompt: '帮我在工作区里写一个脚本：' },
      ]
    : [
        { icon: 'clock', label: '安排今天的工作', prompt: '帮我安排今天的工作，先问我几个问题再给方案。' },
        { icon: 'translate', label: '润色一段文字', prompt: '帮我把下面这段话润色一下，更专业：' },
        { icon: 'code', label: '写一段代码', prompt: '用 Python 写一个' },
        { icon: 'sparkle', label: '解释一个概念', prompt: '用三句话解释量子纠缠' },
      ],
)
function pickSugg(s: Sugg) {
  // 半句话的建议：填进输入框让用户接着说，而不是直接发出去
  if (s.prompt.endsWith('：') || s.prompt.endsWith('一个')) {
    text.value = s.prompt
    nextTick(() => {
      autoResize()
      const el = ta.value
      if (!el) return
      el.focus()
      el.setSelectionRange(s.prompt.length, s.prompt.length)
    })
    return
  }
  sendMessage(s.prompt)
  cheerMascot()
}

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

/* ---------------- 思考强度：只读标签（滑条本体在模型弹层 ModelPickPop → ThinkSlider） ---------------- */
const thinkShow = computed(() => activeModelMeta().thinking || 'auto')
const thinkShowLabel = computed(() => THINK_INFO[thinkShow.value]?.label || '自动')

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
    sendQueue.push({ text: t, images, files, convId: activeConv()?.id })
    return
  }
  sendMessage(t, { images, files })
  cheerMascot()
}
function jumpQueue(i: number) {
  // 插队：把这条挪到队首，当前回答一结束它就是下一条
  if (i <= 0) {
    toast('这条已经是下一条，不用插队')
    return
  }
  const [q] = sendQueue.splice(i, 1)
  sendQueue.unshift(q)
  toast('已挪到队首，答完当前就发')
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
  // 只显示当前对话自己的任务清单：别的对话在跑时不串台
  if (state.streaming) return live.value.todo?.length ? live.value.todo : null
  return lastTodo.value
})
const taskDone = computed(() => (taskTodo.value || []).filter((t) => t.done).length)
const taskAllDone = computed(() => !!taskTodo.value && taskDone.value === taskTodo.value.length)
const taskOpen = ref(false)
/* 不自动展开：清单到达时只亮出胶囊（tips），点开看详情由用户决定。
   只在清单消失时收起，避免弹层空挂着 */
watch(
  () => taskTodo.value?.length || 0,
  (n) => {
    if (n === 0) taskOpen.value = false
  },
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
  // 同上：流式命令列表只属于发起它的那个对话，切走不串台
  if (state.streaming) return live.value.activity.filter((a) => a.kind === '命令').map((a) => ({ label: a.label, ok: a.ok }))
  return lastBash.value
})
const bashOpen = ref(false)
watch(
  () => bashActs.value.length,
  (n) => {
    if (n === 0) bashOpen.value = false
  },
)
function openBashPanel() {
  setPanelTab('terminal')
}
function toggleBash() {
  bashOpen.value = !bashOpen.value
}

function stop() {
  // 断本地连接 + 通知服务端取消任务：原来只 abort fetch，服务端还在继续烧 token
  cancelChat(state.activeTask, activeConv()?.id || null)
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

/* ---------------- Ctrl+V 粘贴 / 拖拽图片进输入框 ---------------- */
function onPaste(e: ClipboardEvent) {
  const cd = e.clipboardData
  if (!cd) return
  const files: File[] = []
  // 优先取图片文件项；截图（PrintScreen）在剪贴板里就是 image/png 的 File
  for (const item of Array.from(cd.items || [])) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
    const f = item.getAsFile()
    if (f) files.push(f)
  }
  if (!files.length) return // 纯文本粘贴交给 textarea 自己处理
  e.preventDefault()
  void addImageFiles(files)
}
const dragOver = ref(false)
function onDragOver(e: DragEvent) {
  if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
  e.preventDefault()
  dragOver.value = true
}
function onDragLeave(e: DragEvent) {
  // 只有真正离开卡片才收起高亮，移过子元素不闪
  if ((e.currentTarget as HTMLElement)?.contains(e.relatedTarget as Node)) return
  dragOver.value = false
}
function onDrop(e: DragEvent) {
  dragOver.value = false
  const files = Array.from(e.dataTransfer?.files || []).filter((f) => f.type.startsWith('image/'))
  if (!files.length) return
  e.preventDefault()
  void addImageFiles(files)
}
function onMic() {
  openVoice()
  startVoiceTurn()
}

/* ---------------- 工具行状态 ---------------- */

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
  permOpen.value = false
  modelOpen.value = false
}

/* 上下文弹层点外面就收起：开着时挂 document 捕获监听，点弹层/圆环以外的地方关掉 */
let ctxDocHandler: ((e: Event) => void) | null = null
watch(ctxOpen, (v) => {
  if (v && !ctxDocHandler) {
    ctxDocHandler = (e: Event) => {
      const t = e.target as HTMLElement | null
      if (!t?.closest('.cp-pop') && !t?.closest('.cp-ctxring')) closePops()
    }
    document.addEventListener('pointerdown', ctxDocHandler, true)
  } else if (!v && ctxDocHandler) {
    document.removeEventListener('pointerdown', ctxDocHandler, true)
    ctxDocHandler = null
  }
})
onUnmounted(() => {
  if (ctxDocHandler) document.removeEventListener('pointerdown', ctxDocHandler, true)
})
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
            <div class="task-pill bash" :class="{ running: live.bashRunning }">
              <button class="bash-main" title="在右视图「终端」查看命令与输出" @click="openBashPanel">
                <span class="tp-check bash-ico">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9l4 4-4 4" /><path d="M11 15h6" /><rect x="2" y="4" width="20" height="16" rx="3" /></svg>
                </span>
                <span class="tp-label">后台 Bash</span>
                <span v-if="live.bashRunning" class="bash-run"><i class="pulse"></i>运行中</span>
                <span v-else class="tp-count">{{ bashActs.length }}</span>
              </button>
              <button class="bash-chev" :aria-expanded="bashOpen" title="快捷看命令列表" @click="toggleBash">
                <svg class="tp-chev" :class="{ open: bashOpen }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
              </button>
            </div>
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

    <!-- 排队指示放在输入卡上方；闪电黄色实心，首条点击给反馈 -->
    <div class="cp-under" v-if="sendQueue.length">
      <div class="cp-queue">
        <span class="q-label">排队 {{ sendQueue.length }} · 答完自动发</span>
        <div class="q-items">
          <span v-for="(q, i) in sendQueue" :key="i" class="q-item" :class="{ head: i === 0 }">
            <span class="q-text" :title="q.text">{{ q.text || (q.images?.length ? '图片' : '文件') }}</span>
            <span class="q-acts">
              <button
                class="q-act bolt"
                :title="i === 0 ? '已经是下一条' : '插队：挪到队首，答完当前就发'"
                @click="jumpQueue(i)"
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="#f6c945" aria-hidden="true"><path d="M13 2 4.5 13.5H11L9.8 22l8.7-11.5H12L13 2z" /></svg>
                <span>插队</span>
              </button>
              <button class="q-act edit" title="放回输入框编辑" @click="editQueue(i)">
                <Icon name="edit" :size="12" /><span>编辑</span>
              </button>
            </span>
          </span>
        </div>
      </div>
    </div>

    <!-- AI 的方案选择卡：贴着输入窗上方弹出，服务端挂起等用户拍板 -->
    <ChoiceCard />

    <div
      class="cp-card"
      :class="{ empty: isEmpty, dragover: dragOver }"
      @pointerdown="closePops"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
    >
      <!-- 全应用唯一的吉祥物：趴在输入卡右上角，首屏和对话中都在 -->
      <Mascot
        v-if="state.mascotOn"
        :class="['cp-mascot', { duck: !!state.pendingChoice || !!state.pendingConfirm }]"
        :size="64"
        :state="mascot.mood"
        :level="mascot.level"
        title="点我一下 · 长按摸摸头 · 双击撒星星"
        @poke="pokeMascot"
        @pet="petMascot"
      />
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
      <div v-if="state.pendingSkill" class="cp-attach">
        <span class="cp-filechip refchip" :class="{ plugin: state.pendingSkill.kind === 'plugin' }">
          <span class="rf-ico">{{ state.pendingSkill.icon || (state.pendingSkill.kind === 'plugin' ? '🧩' : '📘') }}</span>
          <span class="rf-label">{{ state.pendingSkill.kind === 'plugin' ? '插件' : '技能' }}</span>
          <span class="n">{{ state.pendingSkill.name }}</span>
          <button aria-label="移除引用" @click.stop="state.pendingSkill = null"><Icon name="close" :size="12" /></button>
        </span>
      </div>

      <!-- 输入框 -->
      <textarea
        ref="ta"
        id="cpInput"
        class="cp-input"
        v-model="text"
        rows="1"
        :placeholder="isEmpty ? '输入消息…' : '发消息…'"
        autocomplete="off"
        autocorrect="off"
        autocapitalize="off"
        spellcheck="false"
        @input="autoResize"
        @keydown="onEnter"
        @focus="onFocus"
        @paste="onPaste"
      ></textarea>

      <!-- 工具行（图4 式极简）：左 = ＋ / 写入权限；右 = 上下文圆环 / 模型 / 语音 / 发送。联网/工具/实时在 ＋ 菜单，思考强度在模型弹层 -->
      <div class="cp-bar">
        <div class="cp-left">
          <button id="btnTools" class="cp-icon" :class="{ open: ui.toolSheet }" title="附件 / 工具 / 知识库 / 文件" @click="openToolSheet">
            <Icon name="plus" :size="17" />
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
            class="cp-ctxring"
            :class="{ warn: ctxPct >= 0.7 && ctxPct < 0.9, danger: ctxPct >= 0.9 }"
            :title="`上下文 ${(ctxUsed / 1e6).toFixed(2)}M / ${(ctxLimit / 1e6).toFixed(1)}M`"
            @pointerdown.stop
            @click.stop="ctxOpen = !ctxOpen; permOpen = false; modelOpen = false"
          >
            <svg viewBox="0 0 24 24" width="22" height="22">
              <circle cx="12" cy="12" r="9" fill="none" stroke="rgba(var(--w-rgb),0.14)" stroke-width="2.6" />
              <circle
                cx="12" cy="12" r="9" fill="none"
                :stroke="ctxPct >= 0.9 ? '#e06c75' : ctxPct >= 0.7 ? '#e5c07b' : 'var(--accent)'"
                stroke-width="2.6" stroke-linecap="round"
                :stroke-dasharray="`${ctxPct * 56.5} 99`"
                transform="rotate(-90 12 12)"
              />
            </svg>
          </button>
          <button
            ref="modelBtn"
            class="cp-chip model"
            :title="modelName"
            @pointerdown.stop
            @click.stop="modelOpen = !modelOpen; ctxOpen = false; permOpen = false"
          >
            <Icon name="cpu" :size="13" />
            <span>{{ modelName }}</span>
            <span v-if="thinkShow !== 'auto'" class="cp-think-lv">{{ thinkShowLabel }}</span>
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
        <p>上限是该模型的上下文窗口，可在「模型 → ⋯ → 上下文」里改；超出的早期对话会自动压缩成摘要接着用，太满了再新建对话。</p>
      </div>
    </div>

    <!-- 速度指标（DeepSeek Harness 式）：流式中实时跳动，结束后定格为上次回答的数据 -->
    <div v-if="perfStats" class="cp-perf">
      <span class="cp-perf-dot" :class="{ live: live.active }"></span>{{ perfStats }}
    </div>

    <!-- 空会话：输入卡下方一行轻量建议（点一下直接开工） -->
    <div v-if="isEmpty" class="cp-suggest">
      <button v-for="s in suggestions" :key="s.label" class="sugg" @click="pickSugg(s)">
        <Icon :name="s.icon" :size="13" />
        <span>{{ s.label }}</span>
      </button>
    </div>


    <!-- 写入权限：Teleport 到 body 用 fixed 定位，不被卡片裁剪 -->
    <Teleport to="body">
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
    <ModelPickPop v-if="modelOpen" :anchor="modelBtn" @close="modelOpen = false" />
  </footer>
</template>

<style scoped>
/* 后台 Bash 芯片：左半开右视图终端，右半箭头开内联列表 */
.task-pill.bash {
  display: inline-flex;
  align-items: center;
  padding: 0 4px 0 8px;
  cursor: default;
}
.task-pill.bash .bash-main {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 27px;
  padding: 0;
  background: transparent;
  border: none;
  color: inherit;
  font-size: inherit;
  cursor: pointer;
}
.task-pill.bash .bash-chev {
  width: 20px;
  height: 20px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: none;
  color: var(--txt-faint);
  cursor: pointer;
}
.task-pill.bash .bash-chev:hover {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}

/* 上下文圆环：hover 看 M 单位用量，点击弹明细 */
.cp-ctxring {
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--accent);
}
.cp-ctxring.warn {
  color: #e5c07b;
}
.cp-ctxring.danger {
  color: #e06c75;
}
.cp-ctxring svg {
  display: block;
}
/* 模型 pill 的思考强度后缀：固定不缩，限宽时只省略模型名（图1 被裁掉的修复） */
.cp-chip.model .cp-think-lv {
  flex: none;
  color: var(--accent-text);
  font-weight: 600;
}

#composer {
  width: 100%;
  /* 容器查询基准：主视图（而非窗口）宽度，侧栏/右面板挤压时也能正确响应 */
  container-type: inline-size;
}

/* ---------------- 空会话首屏 ---------------- */
/* 小助手：趴在卡片右上角，一半在卡片外（Kimi Code 式） */
/* 有确认卡/选择卡弹出时吉祥物先躲开，别压住「继续」按钮 */
.cp-mascot.duck {
  opacity: 0;
  transform: translateY(12px) scale(0.92);
  pointer-events: none;
}
.cp-mascot {
  position: absolute;
  right: 20px;
  top: -46px;
  transition: opacity 0.22s var(--ease), transform 0.22s var(--ease);
  z-index: 3;
  pointer-events: auto;
  cursor: pointer;
}
.cp-card.empty {
  border-radius: 18px;
}
.cp-card.empty .cp-input {
  min-height: 48px;
  padding: 15px 16px 4px;
  font-size: 15px;
}
.cp-card.empty .cp-bar {
  padding: 6px 10px 9px 12px;
}
/* 建议行：输入卡下方，胶囊样式，低对比不抢焦点 */
/* 速度指标行：输入卡正下方，低调灰字；流式中小圆点呼吸 */
.cp-perf {
  max-width: 800px;
  margin: 6px auto 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 11px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.cp-perf-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--txt-faint);
  opacity: 0.5;
}
.cp-perf-dot.live {
  background: var(--accent);
  opacity: 1;
  animation: cpPerfPulse 1.2s ease-in-out infinite;
}
@keyframes cpPerfPulse {
  50% {
    opacity: 0.3;
  }
}
.cp-suggest {
  max-width: 800px;
  margin: 12px auto 0;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  animation: suggIn 0.4s var(--ease) both;
  animation-delay: 0.06s;
}
@keyframes suggIn {
  from {
    opacity: 0;
    transform: translateY(5px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.sugg {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--txt-dim);
  font-size: 12.5px;
  transition: background 0.15s, border-color 0.15s, color 0.15s, transform 0.15s var(--ease);
}
.sugg svg {
  color: var(--txt-faint);
  transition: color 0.15s;
}
.sugg:hover {
  background: rgba(var(--w-rgb), 0.05);
  border-color: var(--border-strong);
  color: var(--txt);
  transform: translateY(-1px);
}
.sugg:hover svg {
  color: var(--accent-text);
}
.sugg:active {
  transform: translateY(0) scale(0.985);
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
/* 拖图片进输入卡：虚线高亮，明确告诉用户松手就能收 */
.cp-card.dragover {
  border-color: var(--accent);
  border-style: dashed;
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.1), 0 0 0 3px rgba(var(--accent-rgb), 0.14);
}
.cp-card.dragover::after {
  content: '松开即可添加图片';
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: inherit;
  background: rgba(var(--accent-rgb), 0.08);
  color: var(--accent-text);
  font-size: 13px;
  font-weight: 500;
  pointer-events: none;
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
/* 技能 / 插件引用胶囊：图标 + 类型 + 名称（WorkBuddy 式，比纯文本更好认） */
.refchip {
  gap: 7px;
}
.refchip .rf-ico {
  flex: none;
  font-size: 14px;
  line-height: 1;
}
.refchip .rf-label {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
.refchip.plugin {
  border-color: rgba(var(--w-rgb), 0.22);
  background: rgba(var(--w-rgb), 0.07);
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
  flex: none;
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
  /* Kimi Code 式圆形发送键 */
  border-radius: 50%;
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
/* 卡片下方：左 = 工作区 / 写入权限（WorkBuddy 式扁胶囊），右 = 生成状态 */
.cp-under {
  max-width: 800px;
  margin: 0 0 7px;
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
  max-width: 200px;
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
  color: #f6c945;
}
.cp-queue .q-act.bolt:hover:not(:disabled) {
  background: rgba(246, 201, 69, 0.14);
  color: #ffd95e;
}
.cp-queue .q-act:hover:not(:disabled) {
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--accent);
}
.cp-queue .q-act:disabled {
  opacity: 0.4;
}

/* ---------------- 窄视图自适应（Kimi Code 式） ----------------
   主视图变窄时先收模型名（省略号），权限文字尽量保留；
   主视图有 400px 最小宽度兜底，权限 chip 几乎不会走到纯图标 */
@container (max-width: 640px) {
  .cp-chip.model {
    max-width: 150px;
  }
}
@container (max-width: 460px) {
  .cp-chip.model {
    max-width: 110px;
  }
  .cp-bar {
    padding: 5px 6px 7px 8px;
  }
  .cp-left,
  .cp-right {
    gap: 2px;
  }
}
@container (max-width: 360px) {
  .cp-chip.perm {
    padding: 0 7px;
    gap: 0;
  }
  .cp-chip.perm span {
    display: none;
  }
}
</style>
