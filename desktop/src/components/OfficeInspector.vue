<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue'
import type { ContextPreviewData, OfficeCharacter, OfficeMeta, OfficeTask } from '../lib/officeTypes'
import { OFFICE_PHASE_META, shortModelName, taskStatusMeta } from '../lib/officeTypes'
import {
  addOfficeMemory, answerOfficeChoice, answerOfficeConfirm, clearOfficeHistory,
  fetchCharacterMessages, fetchOfficeTask, officeAckCard, officeCancelTask, officeDispatch,
  officeInjectTask, officeRetryTask, officeContextPreview, removeOfficeMemory, updateOfficeCharacter,
} from '../lib/officeApi'
import { toast } from '../lib/state'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'
import OfficeWorktreeCard from './OfficeWorktreeCard.vue'
import OfficeHandoffBar from './OfficeHandoffBar.vue'
import { formatScopeText, parseScopeText } from '../lib/officeCollab'

const props = defineProps<{
  character: OfficeCharacter
  tasks: OfficeTask[]
  meta: OfficeMeta
  allCharacters: OfficeCharacter[]
  focusTab?: string
  focusSeq?: number
}>()

const emit = defineEmits<{
  close: []
  focus: []
  edit: []
  characterUpdated: [c: OfficeCharacter]
  openDeliverable: [payload: { taskId: string; index: number; name: string }]
  jumpToChar: [id: string]
}>()

const tab = ref<'chat' | 'tasks' | 'brain' | 'memory'>('chat')
const msgs = ref<Array<{ id: string; role: string; content: string; ts: number }>>([])
const msgLoading = ref(false)
const chatInput = ref('')
const chatSending = ref(false)
const msgBox = ref<HTMLElement | null>(null)
const selectedTaskId = ref('')
const fullTasks = reactive<Record<string, OfficeTask>>({})
const injectText = ref('')
const answering = ref(false)
const customChoice = ref('')
const brainSaving = ref(false)
const previewLoading = ref(false)
const previewData = ref<ContextPreviewData | null>(null)
const previewPrompt = ref('帮我整理当前项目进展并给出下一步建议')
const newMemory = ref('')
const confirmClear = ref(false)

watch(
  () => [props.focusTab, props.focusSeq],
  () => {
    if (props.focusTab === 'chat' || props.focusTab === 'tasks' || props.focusTab === 'brain' || props.focusTab === 'memory') {
      tab.value = props.focusTab
    }
  },
)

const phase = computed(() => props.character.runtime?.phase || 'idle')
const phaseMeta = computed(() => OFFICE_PHASE_META[phase.value] || OFFICE_PHASE_META.idle)
const pending = computed(() => props.character.runtime?.pendingCard || null)
const otherAttention = computed(() => props.allCharacters.filter((c) => c.id !== props.character.id && c.runtime?.pendingCard))

const charTasks = computed(() => props.tasks.filter((t) => t.characterId === props.character.id).slice(0, 20))
const activeTask = computed(() => charTasks.value.find((t) => t.status === 'running') || charTasks.value.find((t) => t.status === 'queued') || null)
const shownTask = computed(() => {
  const id = selectedTaskId.value || activeTask.value?.id || charTasks.value[0]?.id || ''
  const base = fullTasks[id]
  const live = charTasks.value.find((t) => t.id === id)
  if (!live) return base || null
  if (!base) return live
  return {
    ...base, ...live,
    report: !base.report || (live.report?.length || 0) >= (base.report?.length || 0) ? live.report : base.report,
    steps: (live.steps?.length || 0) >= (base.steps?.length || 0) ? live.steps : base.steps,
    liveText: live.liveText || base.liveText || '',
    deliverables: live.deliverables?.length ? live.deliverables : base.deliverables,
  }
})

const brain = reactive<Record<string, any>>({})
function resetBrainForm() {
  const c = props.character
  Object.assign(brain, {
    model: c.model || '', thinking: c.thinking || 'auto', permission: c.permission,
    contextTurns: c.contextTurns, contextMaxTokens: c.contextMaxTokens, maxRounds: c.maxRounds,
    lockModel: !!c.lockModel, wsId: c.wsId || '',
    contextSources: { ...c.contextSources }, capabilities: [...(c.capabilities || [])], writeScopesText: formatScopeText(c.writeScopes),
  })
}

watch(
  () => props.character.id,
  async () => {
    selectedTaskId.value = ''
    previewData.value = null
    confirmClear.value = false
    resetBrainForm()
    await loadMessages()
    scrollChatBottom()
    if (activeTask.value) void loadFullTask(activeTask.value.id)
  },
  { immediate: true },
)

watch(
  () => charTasks.value.map((t) => t.status).join(','),
  () => {
    if (shownTask.value) void loadFullTask(shownTask.value.id)
  },
)

watch(
  () => [charTasks.value.filter((t) => t.status === 'running').length, charTasks.value[0]?.updatedAt],
  (now, prev) => {
    if (prev && now[0] === 0 && prev[0] !== undefined) {
      window.setTimeout(() => void loadMessages(), 350)
    }
  },
)

watch(
  () => shownTask.value?.updatedAt,
  () => { void nextTick() },
)

async function loadMessages() {
  msgLoading.value = true
  try {
    msgs.value = await fetchCharacterMessages(props.character.id)
    await nextTick()
    scrollChatBottom()
  } catch { /* 保留当前 */ } finally {
    msgLoading.value = false
  }
}

function scrollChatBottom() {
  if (msgBox.value) msgBox.value.scrollTop = msgBox.value.scrollHeight
}

async function loadFullTask(id: string) {
  try {
    fullTasks[id] = await fetchOfficeTask(id)
  } catch { /* 忽略 */ }
}

function selectTask(id: string) {
  selectedTaskId.value = id
  void loadFullTask(id)
}

async function sendChat() {
  const text = chatInput.value.trim()
  if (!text || chatSending.value) return
  chatSending.value = true
  try {
    const r = await officeDispatch({ mode: 'direct', targetIds: [props.character.id], prompt: text })
    chatInput.value = ''
    msgs.value.push({ id: 'local_' + Date.now(), role: 'user', content: text, ts: Date.now() })
    selectedTaskId.value = r.taskId || ''
    tab.value = 'chat'
    await nextTick()
    scrollChatBottom()
  } catch (e: any) {
    toast(e?.message || '发送失败', { kind: 'error' })
  } finally {
    chatSending.value = false
  }
}

async function stopTask(t: OfficeTask) {
  await officeCancelTask(t.id).catch(() => {})
}

async function retryTask(t: OfficeTask) {
  await officeRetryTask(t.id).then((nt) => { fullTasks[nt.id] = nt; selectedTaskId.value = nt.id }).catch((e) => toast(e.message, { kind: 'error' }))
}

async function inject(t: OfficeTask) {
  const text = injectText.value.trim()
  if (!text) return
  const r = await officeInjectTask(t.id, text)
  if (!r.ok) { toast(r.error || '插话失败', { kind: 'error' }); return }
  injectText.value = ''
  toast(r.injected ? '已现场补充给正在执行的角色' : '已追加到排队任务中', { kind: 'success' })
}

async function answerPending(ok: boolean, session = false) {
  const p = pending.value
  if (!p || answering.value) return
  answering.value = true
  try {
    if (p.kind === 'confirm') await answerOfficeConfirm(p.id, ok, session)
    else await answerOfficeChoice(p.id, ok ? 'ok' : '', customChoice.value || (ok ? '' : '暂不这样处理'))
    await officeAckCard(p.taskId, p.id)
    customChoice.value = ''
  } catch (e: any) {
    toast(e?.message || '操作失败', { kind: 'error' })
  } finally {
    answering.value = false
  }
}

async function pickChoice(optId: string) {
  const p = pending.value
  if (!p || answering.value) return
  answering.value = true
  try {
    await answerOfficeChoice(p.id, optId, '')
    await officeAckCard(p.taskId, p.id)
  } finally {
    answering.value = false
  }
}

// —— 大脑配置草稿 ——

async function saveBrain() {
  brainSaving.value = true
  try {
    const updated = await updateOfficeCharacter(props.character.id, {
      model: brain.model, thinking: brain.thinking, permission: brain.permission,
      contextTurns: Number(brain.contextTurns), contextMaxTokens: Number(brain.contextMaxTokens),
      maxRounds: Number(brain.maxRounds), lockModel: !!brain.lockModel, wsId: brain.wsId || '',
      contextSources: { ...brain.contextSources }, capabilities: [...brain.capabilities], writeScopes: parseScopeText(brain.writeScopesText || ''),
    })
    emit('characterUpdated', updated)
    toast(`${props.character.name} 的大脑配置已保存`, { kind: 'success' })
  } catch (e: any) {
    toast(e?.message || '保存失败', { kind: 'error' })
  } finally {
    brainSaving.value = false
  }
}

async function runContextPreview() {
  previewLoading.value = true
  try {
    previewData.value = await officeContextPreview({ characterId: props.character.id, prompt: previewPrompt.value })
  } catch (e: any) {
    toast(e?.message || '预览失败', { kind: 'error' })
  } finally {
    previewLoading.value = false
  }
}

async function addNote() {
  const t = newMemory.value.trim()
  if (!t) return
  try {
    const c = await addOfficeMemory(props.character.id, t)
    newMemory.value = ''
    emit('characterUpdated', c)
  } catch (e: any) { toast(e.message, { kind: 'error' }) }
}

async function saveReportMemory(t: OfficeTask) {
  const summary = `${t.title}：${(t.report || '').replace(/\s+/g, ' ').slice(0, 220)}`
  const c = await addOfficeMemory(props.character.id, summary)
  emit('characterUpdated', c)
  toast('已记入该角色的长期记忆', { kind: 'success' })
}

async function delNote(id: string) {
  try {
    await removeOfficeMemory(props.character.id, id)
    const next = { ...props.character, memoryNotes: props.character.memoryNotes.filter((n) => n.id !== id) }
    emit('characterUpdated', next)
  } catch (e: any) { toast(e.message, { kind: 'error' }) }
}

async function clearContext() {
  if (!confirmClear.value) { confirmClear.value = true; setTimeout(() => { confirmClear.value = false }, 3500); return }
  await clearOfficeHistory(props.character.id)
  msgs.value = []
  confirmClear.value = false
  toast('已清空该角色的工作对话上下文（记忆保留）', { kind: 'success' })
}

function fmtTs(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
</script>

<template>
  <aside class="oi-panel">
    <header class="oi-head">
      <OfficeAvatarBadge :avatar="character.avatar" :size="42" :phase="phase" />
      <div class="oi-id">
        <div class="oi-name-row">
          <b>{{ character.name }}</b>
          <span class="oi-phase" :style="{ color: phaseMeta.color, background: phaseMeta.color + '1f' }">{{ phaseMeta.label }}</span>
        </div>
        <small>{{ character.role }} · {{ shortModelName(character.runtime?.model || character.model) }}</small>
      </div>
      <div class="oi-head-btns">
        <button title="镜头定位" @click="emit('focus')"><Icon name="cursor" :size="14" /></button>
        <button title="打开角色工坊完整编辑" @click="emit('edit')"><Icon name="edit" :size="14" /></button>
        <button title="收起面板" @click="emit('close')"><Icon name="close" :size="14" /></button>
      </div>
    </header>

    <!-- 其它同事也在等你时的跳转提示 -->
    <button v-if="otherAttention.length" class="oi-other-att" @click="emit('jumpToChar', otherAttention[0]!.id)">
      <Icon name="bell" :size="12" /> 另有 {{ otherAttention.length }} 位成员在等你处理 → {{ otherAttention[0]!.name }}
    </button>

    <!-- 当前角色的确认/选择卡永远置顶显示 -->
    <div v-if="pending" class="oi-pending-card">
      <div class="oi-pc-title">
        <Icon :name="pending.kind === 'confirm' ? 'shield' : 'layers'" :size="15" />
        <b>{{ pending.kind === 'confirm' ? '请确认这次操作' : '请帮忙选一个方案' }}</b>
      </div>
      <template v-if="pending.kind === 'confirm'">
        <div class="oi-pc-path">{{ pending.card.path || pending.card.title || pending.card.note || '写操作申请' }}</div>
        <pre v-if="pending.card.preview" class="oi-pc-pre">{{ String(pending.card.preview).slice(0, 700) }}</pre>
        <div class="oi-pc-btns">
          <button class="primary" :disabled="answering" @click="answerPending(true, false)">批准</button>
          <button class="soft" :disabled="answering" title="本次会话内同类工具自动放行" @click="answerPending(true, true)">同类放行</button>
          <button class="ghost" :disabled="answering" @click="answerPending(false, false)">拒绝</button>
        </div>
      </template>
      <template v-else>
        <div class="oi-pc-q">{{ pending.card.question || pending.card.title || '请选择下一步' }}</div>
        <div class="oi-choice-list">
          <button v-for="o in (pending.card.options || [])" :key="o.id || o.value || o.title" :disabled="answering" @click="pickChoice(o.id || o.value || o.title)">
            <b>{{ o.title || o.label || o.id }}</b>
            <small v-if="o.detail || o.description">{{ o.detail || o.description }}</small>
          </button>
        </div>
        <div class="oi-choice-custom">
          <input v-model="customChoice" placeholder="或者输入你的想法…" @keydown.enter="answerPending(true)" />
          <button :disabled="answering || !customChoice.trim()" @click="answerPending(true)">提交</button>
        </div>
      </template>
    </div>

    <nav class="oi-tabs">
      <button :class="{ on: tab === 'chat' }" @click="tab = 'chat'">私聊</button>
      <button :class="{ on: tab === 'tasks' }" @click="tab = 'tasks'">任务 <em v-if="activeTask">{{ charTasks.filter((t) => t.status === 'running').length }}</em></button>
      <button :class="{ on: tab === 'brain' }" @click="tab = 'brain'">大脑</button>
      <button :class="{ on: tab === 'memory' }" @click="tab = 'memory'">记忆</button>
    </nav>

    <!-- Tab 1：私聊 -->
    <div v-if="tab === 'chat'" class="oi-pane oi-chat-pane">
      <div ref="msgBox" class="oi-msg-list">
        <div v-if="msgLoading && !msgs.length" class="oi-muted">正在读取工作对话…</div>
        <div v-if="!msgs.length && !msgLoading" class="oi-empty-chat">
          <OfficeAvatarBadge :avatar="character.avatar" :size="52" />
          <b>和 {{ character.name }} 单独聊聊</b>
          <p>{{ character.specialty || '把任务直接交给 TA，成果与上下文只记在 TA 自己的工作线里。' }}</p>
          <div class="oi-sug-list">
            <button @click="chatInput = `介绍下你最擅长的事，并说说你准备怎么配合团队`">自我介绍与分工</button>
            <button @click="chatInput = `请检查一下你当前负责方向里最值得先做的三件事`">先列三件优先级</button>
          </div>
        </div>
        <div v-for="m in msgs" :key="m.id" class="oi-bubble-row" :class="{ user: m.role === 'user' }">
          <OfficeAvatarBadge v-if="m.role !== 'user'" :avatar="character.avatar" :size="26" />
          <div class="oi-bubble-body">
            <div class="oi-bubble" :class="{ user: m.role === 'user' }">{{ m.content }}</div>
            <div class="oi-bubble-meta">
              <span>{{ fmtTs(m.ts) }}</span>
              <button v-if="m.role !== 'user' && !m.id.startsWith('local_')" title="把这条结论存进该角色的长期记忆" @click="addOfficeMemory(character.id, m.content.slice(0, 400)).then(c => { emit('characterUpdated', c); toast('已记入长期记忆', { kind: 'success' }) })">+ 记进记忆</button>
            </div>
          </div>
        </div>
      </div>

      <!-- 若正忙，聊天页也给一个轻量当前进度条 -->
      <div v-if="activeTask" class="oi-mini-task" @click="tab = 'tasks'; selectTask(activeTask.id)">
        <i class="oi-spin"></i>
        <span>正在做：{{ activeTask.title }}</span>
        <em>{{ activeTask.liveText ? activeTask.liveText.slice(0, 24) : activeTask.phase === 'waiting_human' ? '等你确认中' : activeTask.phase === 'thinking' ? '正在思考…' : '执行中…' }}</em>
      </div>

      <div class="oi-chat-input">
        <textarea v-model="chatInput" rows="2" placeholder="单独交代给 TA…（Enter 发送，Shift+Enter 换行）" @keydown.enter.exact.prevent="sendChat" />
        <button class="oi-send" :disabled="chatSending || !chatInput.trim()" title="发送" @click="sendChat"><Icon name="send" :size="15" /></button>
      </div>
    </div>

    <!-- Tab 2：任务 -->
    <div v-else-if="tab === 'tasks'" class="oi-pane oi-tasks-pane">
      <div v-if="!charTasks.length" class="oi-empty-simple">
        <p>还没有任务记录。下方直接说一句，或在底部指挥台派活给 TA。</p>
        <button class="oi-btn-sm" @click="tab = 'chat'">去私聊派活</button>
      </div>
      <template v-else>
        <div class="oi-task-chips">
          <button v-for="t in charTasks.slice(0, 10)" :key="t.id" :class="{ on: shownTask?.id === t.id }" @click="selectTask(t.id)">
            <i :class="'st-' + t.status"></i><span>{{ t.title.slice(0, 12) }}</span>
          </button>
        </div>
        <div v-if="shownTask" class="oi-task-detail">
          <div class="oi-td-head">
            <span class="oi-task-status" :class="'st-' + shownTask.status">{{ taskStatusMeta(shownTask.status).label }}</span>
            <span class="oi-td-model">{{ shortModelName(shownTask.usage?.model || shownTask.model) }}</span>
            <div class="oi-td-actions">
              <button v-if="shownTask.status === 'running' || shownTask.status === 'queued'" class="danger" @click="stopTask(shownTask)">停止</button>
              <button v-else @click="retryTask(shownTask)">↻ 重试</button>
            </div>
          </div>
          <div class="oi-td-title">{{ shownTask.title }}</div>
          <div v-if="shownTask.expected" class="oi-td-expected">验收：{{ shownTask.expected }}</div>
          <div v-if="shownTask.waitingReason" class="oi-wait-reason">⏳ {{ shownTask.waitingReason }}</div>
          <div v-if="shownTask.error" class="oi-td-err">{{ shownTask.error }}</div>
          <div v-if="shownTask.writeScopes?.length" class="oi-scope-chips">
            <span class="cap">写入范围</span><code v-for="sc in shownTask.writeScopes" :key="sc">{{ sc }}</code>
            <em v-if="shownTask.useWorktree">独立工作树</em>
          </div>

          <div v-if="shownTask.status === 'running' && shownTask.liveText" class="oi-live-box">
            <div class="oi-live-label"><i class="oi-spin"></i> 正在输出…</div>
            <pre>{{ shownTask.liveText.slice(-1800) }}</pre>
          </div>

          <div class="oi-sec-cap">执行步骤 · {{ shownTask.steps?.length || 0 }}</div>
          <div v-if="shownTask.steps?.length" class="oi-steps">
            <div v-for="(s, i) in shownTask.steps.slice(-14)" :key="i" class="oi-step" :class="{ bad: s.ok === false }">
              <i>{{ s.done ? (s.ok === false ? '×' : '✓') : '•' }}</i>
              <span>{{ s.text }}</span>
            </div>
          </div>

          <template v-if="shownTask.report">
            <div class="oi-sec-cap">
              <span>{{ shownTask.kind === 'summary' ? '汇总汇报' : '任务汇报' }}</span>
              <button class="oi-link-btn" @click="saveReportMemory(shownTask)">+ 存入记忆</button>
            </div>
            <pre class="oi-report">{{ shownTask.report }}</pre>
          </template>

          <div v-if="shownTask.deliverables?.length" class="oi-deliverables">
            <div class="oi-sec-cap">交付物</div>
            <button v-for="d in shownTask.deliverables" :key="d.index" class="oi-del-item" @click="emit('openDeliverable', { taskId: shownTask.id, index: d.index, name: d.name })">
              <Icon :name="d.kind === 'html' ? 'globe' : 'file'" :size="13" />
              <span>{{ d.name }}</span>
              <Icon name="chevron-right" :size="12" />
            </button>
          </div>

          <OfficeWorktreeCard
            v-if="shownTask.worktree || shownTask.useWorktree"
            :task-id="shownTask.id"
            :worktree="shownTask.worktree"
            @updated="(w) => { fullTasks[shownTask.id] = { ...shownTask, worktree: w } }"
          />
          <OfficeHandoffBar
            :task="shownTask"
            :tasks="tasks"
            :characters="allCharacters"
            @select-task="selectTask($event.id)"
            @handoff-created="(t) => { fullTasks[t.id] = t; selectTask(t.id) }"
          />

          <div v-if="shownTask.status === 'running'" class="oi-inject-row">
            <input v-model="injectText" placeholder="现场补充指令（不打断当前步骤）…" @keydown.enter="inject(shownTask)" />
            <button :disabled="!injectText.trim()" @click="inject(shownTask)">补充</button>
          </div>
        </div>
      </template>
    </div>

    <!-- Tab 3：大脑 -->
    <div v-else-if="tab === 'brain'" class="oi-pane oi-brain-pane">
      <div class="oi-field">
        <span>模型</span>
        <select v-model="brain.model" class="oi-select">
          <option value="">跟随主模型（{{ meta.defaultModel }}）</option>
          <optgroup v-for="p in meta.providers" :key="p.id" :label="p.name">
            <option v-for="m in p.models" :key="m" :value="m">{{ m }}</option>
          </optgroup>
        </select>
        <label v-if="brain.model" class="oi-mini-check"><input v-model="brain.lockModel" type="checkbox" /> 锁定模型不 failover</label>
      </div>
      <div class="oi-field">
        <span>思考强度</span>
        <div class="oi-think-row">
          <button v-for="t in ['auto', 'off', 'low', 'medium', 'high', 'xhigh']" :key="t" :class="{ on: brain.thinking === t }" @click="brain.thinking = t">{{ t === 'auto' ? '自动' : t }}</button>
        </div>
      </div>
      <div class="oi-field">
        <span>权限</span>
        <div class="oi-think-row three">
          <button :class="{ on: brain.permission === 'readonly' }" @click="brain.permission = 'readonly'">只读</button>
          <button :class="{ on: brain.permission === 'ask' }" @click="brain.permission = 'ask'">每次问</button>
          <button :class="{ on: brain.permission === 'auto' }" @click="brain.permission = 'auto'">自主做</button>
        </div>
      </div>
      <div class="oi-field">
        <span>能力包</span>
        <div class="oi-cap-chips">
          <button v-for="cap in meta.capabilities" :key="cap.id" :class="{ on: brain.capabilities.includes(cap.id) }" @click="
            brain.capabilities.includes(cap.id) ? brain.capabilities.splice(brain.capabilities.indexOf(cap.id), 1) : brain.capabilities.push(cap.id)
          ">{{ cap.label }}</button>
        </div>
      </div>
      <div class="oi-field">
        <span>上下文轮数 {{ brain.contextTurns }} · 预算 {{ Math.round(brain.contextMaxTokens / 1000) }}k</span>
        <input v-model.number="brain.contextTurns" type="range" min="1" max="60" class="oi-range" />
        <input v-model.number="brain.contextMaxTokens" type="range" min="4000" max="64000" step="2000" class="oi-range" />
      </div>
      <div class="oi-field">
        <span>默认写入范围（越界写入自动拦截）</span>
        <input v-model="brain.writeScopesText" class="oi-select" placeholder="例如 src/ui/**, docs/*.md（逗号分隔，留空不限）" />
      </div>
      <button class="oi-save-brain" :disabled="brainSaving" @click="saveBrain">{{ brainSaving ? '保存中…' : '保存大脑与权限配置' }}</button>

      <div class="oi-ctx-preview">
        <div class="oi-sec-cap">他会看到什么 · 实时上下文预览</div>
        <div class="oi-cp-input">
          <input v-model="previewPrompt" placeholder="输入一个测试任务看看拼入内容" />
          <button :disabled="previewLoading" @click="runContextPreview">{{ previewLoading ? '…' : '预览' }}</button>
        </div>
        <template v-if="previewData">
          <div class="oi-cp-meta">
            模型 <b>{{ shortModelName(previewData.model) }}</b> · 思考 <b>{{ previewData.thinking }}</b> · 工具 <b>{{ previewData.toolCount }}</b>
          </div>
          <div class="oi-cp-bar">
            <i v-for="s in previewData.segments.filter((x) => x.tokens > 0)" :key="s.key" :style="{ flexGrow: s.tokens }" :title="`${s.label}: ${s.tokens} tokens`" />
          </div>
          <details v-for="s in previewData.segments" :key="s.key" class="oi-cp-seg">
            <summary><span>{{ s.label }}<em v-if="s.messageCount !== undefined"> ({{ s.messageCount }}条)</em></span><b>{{ s.tokens }} tok</b></summary>
            <pre>{{ s.content || '（未启用或暂无内容）' }}</pre>
          </details>
          <div class="oi-cp-total">上下文部分合计约 {{ previewData.contextTokens.toLocaleString() }} tokens（另含工具 schema 与工作区概览）</div>
        </template>
      </div>
    </div>

    <!-- Tab 4：记忆 -->
    <div v-else class="oi-pane oi-memory-pane">
      <div class="oi-stats-grid">
        <div><b>{{ character.stats?.done || 0 }}</b><small>完成任务</small></div>
        <div><b>{{ (character.stats?.tokens || 0) > 1000 ? ((character.stats?.tokens || 0) / 1000).toFixed(1) + 'k' : (character.stats?.tokens || 0) }}</b><small>累计 Token</small></div>
        <div><b>¥{{ (character.stats?.cost || 0).toFixed(2) }}</b><small>累计花费</small></div>
      </div>
      <div class="oi-field">
        <span>长期记忆（相关时会按任务检索注入）</span>
        <div class="oi-mem-add">
          <textarea v-model="newMemory" rows="2" placeholder="例如：我们产品的品牌主色是雾蓝 #4f86c6，用户喜欢简洁直给的汇报…" />
          <button class="oi-btn-sm" :disabled="!newMemory.trim()" @click="addNote">添加</button>
        </div>
      </div>
      <div v-if="!character.memoryNotes?.length" class="oi-muted center">还没有长期记忆，可以在私聊汇报里点「+ 记进记忆」。</div>
      <div v-for="n in character.memoryNotes" :key="n.id" class="oi-mem-item">
        <p>{{ n.text }}</p>
        <button title="删除这条记忆" @click="delNote(n.id)"><Icon name="trash" :size="12" /></button>
      </div>

      <div class="oi-clear-row">
        <button class="oi-clear-btn" :class="{ warn: confirmClear }" @click="clearContext">
          {{ confirmClear ? '再点一次确认清空工作对话' : '清空工作对话上下文' }}
        </button>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.oi-panel {
  display: flex; flex-direction: column;
  height: 100%; width: 100%;
  background: var(--bg);
  color: var(--txt);
  overflow: hidden;
}
.oi-head {
  display: flex; align-items: center; gap: 10px;
  padding: 13px 13px 11px; border-bottom: 1px solid var(--line); flex: none;
}
.oi-id { flex: 1; min-width: 0; }
.oi-name-row { display: flex; align-items: center; gap: 7px; }
.oi-name-row b { font-size: 14px; }
.oi-phase { font-size: 10px; padding: 2px 6px; border-radius: 6px; font-weight: 600; }
.oi-id small { display: block; font-size: 10.5px; color: var(--txt-dim); margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oi-head-btns { display: flex; gap: 2px; }
.oi-head-btns button {
  width: 26px; height: 26px; border-radius: 7px; border: none; background: transparent;
  color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
}
.oi-head-btns button:hover { background: var(--surface); color: var(--txt); }

.oi-other-att {
  margin: 8px 10px 0; padding: 7px 9px; border-radius: 9px;
  border: 1px solid rgba(244, 162, 97, 0.35); background: rgba(244, 162, 97, 0.1);
  color: #f4a261; font-size: 11px; cursor: pointer; text-align: left;
}

.oi-pending-card {
  margin: 10px 10px 0; padding: 11px 12px; border-radius: 13px;
  background: rgba(244, 162, 97, 0.12); border: 1.5px solid rgba(244, 162, 97, 0.55);
  flex: none;
}
.oi-pc-title { display: flex; align-items: center; gap: 6px; color: #f4a261; font-size: 12px; margin-bottom: 7px; }
.oi-pc-path { font-size: 12px; font-weight: 600; word-break: break-all; margin-bottom: 6px; }
.oi-pc-pre {
  margin: 0 0 9px; padding: 7px 8px; border-radius: 8px; background: rgba(0, 0, 0, 0.2);
  font-size: 10.5px; max-height: 120px; overflow: auto; white-space: pre-wrap; word-break: break-all; color: var(--txt-dim);
}
.oi-pc-btns { display: flex; gap: 6px; }
.oi-pc-btns button {
  flex: 1; padding: 6px 6px; border-radius: 8px; font-size: 11.5px; font-weight: 600; cursor: pointer;
  border: 1px solid transparent;
}
.oi-pc-btns .primary { background: #e88b3a; color: #fff; }
.oi-pc-btns .soft { background: rgba(232, 139, 58, 0.16); color: #e88b3a; }
.oi-pc-btns .ghost { background: transparent; border-color: var(--line); color: var(--txt-dim); flex: 0.7; }
.oi-pc-q { font-size: 12px; margin-bottom: 8px; line-height: 1.45; }
.oi-choice-list { display: flex; flex-direction: column; gap: 5px; max-height: 150px; overflow-y: auto; }
.oi-choice-list button {
  text-align: left; padding: 7px 9px; border-radius: 8px; border: 1px solid rgba(244, 162, 97, 0.3);
  background: rgba(0, 0, 0, 0.12); color: var(--txt); cursor: pointer; display: flex; flex-direction: column; gap: 2px;
}
.oi-choice-list small { font-size: 10px; color: var(--txt-dim); }
.oi-choice-custom { display: flex; gap: 5px; margin-top: 7px; }
.oi-choice-custom input { flex: 1; min-width: 0; padding: 6px 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; }
.oi-choice-custom button { border: none; border-radius: 7px; background: #e88b3a; color: #fff; padding: 0 10px; font-size: 11px; cursor: pointer; }

.oi-tabs { display: flex; gap: 4px; padding: 10px 12px 0; border-bottom: 1px solid var(--line); flex: none; }
.oi-tabs button {
  flex: 1; padding: 7px 4px; border: none; background: transparent; color: var(--txt-dim);
  font-size: 12px; cursor: pointer; border-bottom: 2px solid transparent;
}
.oi-tabs button.on { color: var(--txt); font-weight: 700; border-bottom-color: var(--accent); }
.oi-tabs em { font-style: normal; font-size: 10px; color: var(--accent); margin-left: 2px; }

.oi-pane { flex: 1 1 auto; min-height: 0; overflow-y: auto; }
.oi-chat-pane { display: flex; flex-direction: column; overflow: hidden; }
.oi-msg-list { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
.oi-muted { color: var(--txt-dim); font-size: 11px; text-align: center; padding: 12px 4px; }
.oi-muted.center { text-align: center; }
.oi-empty-chat { margin: auto; text-align: center; display: flex; flex-direction: column; align-items: center; padding: 10px; }
.oi-empty-chat b { font-size: 13px; margin-top: 8px; }
.oi-empty-chat p { font-size: 11px; color: var(--txt-dim); line-height: 1.6; max-width: 250px; }
.oi-sug-list { display: flex; flex-direction: column; gap: 5px; margin-top: 6px; width: 100%; }
.oi-sug-list button {
  padding: 7px 10px; border-radius: 9px; border: 1px solid var(--line); background: var(--surface);
  color: var(--txt-dim); font-size: 11px; cursor: pointer;
}
.oi-sug-list button:hover { border-color: var(--accent); color: var(--txt); }

.oi-bubble-row { display: flex; align-items: flex-start; gap: 7px; }
.oi-bubble-row.user { flex-direction: row-reverse; }
.oi-bubble-body { max-width: 82%; display: flex; flex-direction: column; }
.oi-bubble-row.user .oi-bubble-body { align-items: flex-end; }
.oi-bubble {
  padding: 8px 11px; border-radius: 12px; background: var(--surface);
  font-size: 12px; line-height: 1.6; white-space: pre-wrap; word-break: break-word;
}
.oi-bubble.user { background: rgba(var(--accent-rgb), 0.18); }
.oi-bubble-meta { display: flex; gap: 8px; font-size: 9.5px; color: var(--txt-dim); margin-top: 3px; padding: 0 2px; }
.oi-bubble-meta button { border: none; background: none; color: var(--accent); font-size: 9.5px; cursor: pointer; padding: 0; }

.oi-mini-task {
  display: flex; align-items: center; gap: 6px; padding: 7px 12px; margin: 0 10px 6px;
  border-radius: 9px; background: rgba(var(--accent-rgb), 0.09); font-size: 11px; cursor: pointer; flex: none;
}
.oi-mini-task span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oi-mini-task em { font-style: normal; font-size: 10px; color: var(--txt-dim); }
.oi-chat-input { display: flex; gap: 6px; padding: 8px 10px 10px; border-top: 1px solid var(--line); flex: none; }
.oi-chat-input textarea {
  flex: 1; min-width: 0; resize: none; padding: 8px 10px; border-radius: 10px;
  border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 12px; font-family: inherit; outline: none;
}
.oi-chat-input textarea:focus { border-color: var(--accent); }
.oi-send {
  width: 36px; border-radius: 10px; border: none; background: var(--accent); color: #fff;
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none;
}
.oi-send:disabled { opacity: 0.45; }

.oi-tasks-pane, .oi-brain-pane, .oi-memory-pane { padding: 12px; }
.oi-empty-simple { padding: 20px 8px; text-align: center; color: var(--txt-dim); font-size: 11.5px; line-height: 1.6; }
.oi-btn-sm { padding: 5px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; cursor: pointer; }
.oi-btn-sm:disabled { opacity: 0.5; }

.oi-task-chips { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 12px; }
.oi-task-chips button {
  display: inline-flex; align-items: center; gap: 5px; max-width: 100%;
  padding: 4px 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface);
  color: var(--txt-dim); font-size: 10.5px; cursor: pointer;
}
.oi-task-chips button.on { border-color: var(--accent); color: var(--txt); }
.oi-task-chips i, .oi-task-status { width: 6px; height: 6px; border-radius: 50%; }
.oi-task-chips i { flex: none; }
.st-running { background: #5b8def; }
.st-queued { background: #a0aec0; }
.st-done { background: #6bcb77; }
.st-failed { background: #e76f51; }
.st-stopped, .st-skipped { background: #8d99ae; }

.oi-task-detail { border-top: 1px solid var(--line); padding-top: 10px; }
.oi-td-head { display: flex; align-items: center; gap: 7px; }
.oi-task-status { padding: 2px 8px 2px 7px; font-size: 10px; border-radius: 6px; color: var(--txt); background: var(--surface-2); position: relative; padding-left: 12px; }
.oi-task-status.st-running { background: rgba(91, 141, 239, 0.16); color: #5b8def; }
.oi-task-status.st-done { background: rgba(107, 203, 119, 0.15); color: #6bcb77; }
.oi-task-status.st-failed { background: rgba(231, 111, 81, 0.15); color: #e76f51; }
.oi-td-model { font-size: 10px; color: var(--txt-dim); flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.oi-td-actions button {
  border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim);
  border-radius: 7px; padding: 3px 8px; font-size: 10.5px; cursor: pointer;
}
.oi-td-actions .danger { color: #e76f51; }
.oi-td-title { font-size: 13px; font-weight: 700; line-height: 1.5; margin-top: 8px; }
.oi-td-expected { font-size: 11px; color: var(--txt-dim); margin-top: 5px; }
.oi-td-err { margin-top: 8px; padding: 7px 9px; border-radius: 8px; background: rgba(231, 111, 81, 0.12); color: #e76f51; font-size: 11px; }

.oi-live-box { margin-top: 10px; border-radius: 9px; background: var(--surface); padding: 8px; }
.oi-live-label { font-size: 10px; color: var(--accent); display: flex; align-items: center; gap: 5px; }
.oi-live-box pre { margin: 5px 0 0; font-size: 11px; white-space: pre-wrap; word-break: break-word; max-height: 130px; overflow: auto; color: var(--txt); }

.oi-sec-cap { display: flex; justify-content: space-between; align-items: center; font-size: 11px; font-weight: 600; color: var(--txt-dim); margin: 12px 0 6px; }
.oi-steps { display: flex; flex-direction: column; gap: 4px; }
.oi-step { display: flex; align-items: flex-start; gap: 6px; font-size: 10.5px; color: var(--txt-dim); font-family: var(--font-mono); line-height: 1.45; }
.oi-step i { font-style: normal; color: #6bcb77; flex: none; width: 12px; }
.oi-step.bad i, .oi-step.bad { color: #e76f51; }
.oi-report {
  margin: 0; padding: 10px 11px; border-radius: 10px; background: var(--surface);
  font-size: 11.5px; line-height: 1.65; white-space: pre-wrap; word-break: break-word;
  max-height: 280px; overflow-y: auto; font-family: inherit; color: var(--txt);
}
.oi-link-btn { border: none; background: none; color: var(--accent); font-size: 10.5px; cursor: pointer; }
.oi-deliverables { margin-top: 4px; }
.oi-del-item {
  width: 100%; display: flex; align-items: center; gap: 7px; padding: 7px 9px; margin-bottom: 5px;
  border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; cursor: pointer;
}
.oi-del-item span { flex: 1; text-align: left; }
.oi-del-item:hover { border-color: var(--accent); }

.oi-inject-row { display: flex; gap: 5px; margin-top: 12px; }
.oi-inject-row input { flex: 1; min-width: 0; padding: 7px 9px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11px; }
.oi-inject-row button { border: none; border-radius: 8px; background: var(--accent); color: #fff; padding: 0 10px; font-size: 11px; cursor: pointer; }

.oi-field { margin-bottom: 12px; }
.oi-field > span { display: block; font-size: 11px; font-weight: 600; color: var(--txt-dim); margin-bottom: 6px; }
.oi-select { width: 100%; padding: 7px 9px; border-radius: 9px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 12px; }
.oi-mini-check { display: flex; align-items: center; gap: 5px; font-size: 10.5px; color: var(--txt-dim); margin-top: 5px; }
.oi-think-row { display: grid; grid-template-columns: repeat(6, 1fr); gap: 4px; }
.oi-think-row.three { grid-template-columns: repeat(3, 1fr); }
.oi-think-row button {
  padding: 6px 2px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface);
  color: var(--txt-dim); font-size: 10.5px; cursor: pointer;
}
.oi-think-row button.on { border-color: var(--accent); color: var(--txt); background: rgba(var(--accent-rgb), 0.12); font-weight: 600; }
.oi-cap-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.oi-cap-chips button { padding: 5px 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 10.5px; cursor: pointer; }
.oi-cap-chips button.on { border-color: var(--accent); color: var(--txt); background: rgba(var(--accent-rgb), 0.1); }
.oi-range { width: 100%; accent-color: var(--accent); margin-top: 3px; }
.oi-save-brain { width: 100%; padding: 8px; border-radius: 10px; border: none; background: var(--accent); color: #fff; font-size: 12px; font-weight: 600; cursor: pointer; }

.oi-ctx-preview { margin-top: 16px; border-top: 1px solid var(--line); padding-top: 4px; }
.oi-cp-input { display: flex; gap: 5px; }
.oi-cp-input input { flex: 1; min-width: 0; padding: 6px 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11px; }
.oi-cp-input button { border: none; border-radius: 8px; background: var(--surface-3); color: var(--txt); padding: 0 10px; font-size: 11px; cursor: pointer; }
.oi-cp-meta { font-size: 10.5px; color: var(--txt-dim); margin-top: 8px; }
.oi-cp-bar { display: flex; height: 7px; border-radius: 999px; overflow: hidden; gap: 2px; margin: 7px 0; }
.oi-cp-bar i:nth-child(1) { background: #8b7cf6; } .oi-cp-bar i:nth-child(2) { background: #4db6a3; }
.oi-cp-bar i:nth-child(3) { background: #5b8def; } .oi-cp-bar i:nth-child(4) { background: #f4a261; }
.oi-cp-seg { border-bottom: 1px solid var(--line); padding: 5px 0; }
.oi-cp-seg summary { display: flex; justify-content: space-between; font-size: 11px; cursor: pointer; color: var(--txt); }
.oi-cp-seg summary b { color: var(--accent); font-size: 10.5px; }
.oi-cp-seg summary em { font-style: normal; color: var(--txt-dim); font-size: 10px; }
.oi-cp-seg pre { margin: 6px 0 2px; font-size: 10px; color: var(--txt-dim); white-space: pre-wrap; word-break: break-word; max-height: 150px; overflow: auto; }
.oi-cp-total { font-size: 10px; color: var(--txt-dim); margin-top: 8px; line-height: 1.5; }

.oi-stats-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 7px; margin-bottom: 14px; }
.oi-stats-grid div { display: flex; flex-direction: column; align-items: center; padding: 10px 4px; border-radius: 10px; background: var(--surface); }
.oi-stats-grid b { font-size: 15px; color: var(--txt); }
.oi-stats-grid small { font-size: 10px; color: var(--txt-dim); margin-top: 3px; }
.oi-mem-add { display: flex; flex-direction: column; gap: 6px; align-items: flex-end; }
.oi-mem-add textarea { width: 100%; box-sizing: border-box; padding: 8px 9px; border-radius: 9px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; font-family: inherit; resize: vertical; }
.oi-mem-item { display: flex; align-items: flex-start; gap: 6px; padding: 8px 10px; border-radius: 9px; background: var(--surface); margin-bottom: 6px; }
.oi-mem-item p { flex: 1; margin: 0; font-size: 11.5px; line-height: 1.55; word-break: break-word; }
.oi-mem-item button { border: none; background: none; color: var(--txt-dim); cursor: pointer; padding: 2px; }
.oi-mem-item button:hover { color: #e76f51; }
.oi-clear-row { margin-top: 18px; border-top: 1px solid var(--line); padding-top: 12px; }
.oi-clear-btn { width: 100%; padding: 8px; border-radius: 9px; border: 1px solid var(--line); background: transparent; color: var(--txt-dim); font-size: 11.5px; cursor: pointer; }
.oi-clear-btn.warn { border-color: #e76f51; color: #e76f51; background: rgba(231, 111, 81, 0.1); }

.oi-spin { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); display: inline-block; flex: none; animation: oi-pulse 1.1s infinite; }
@keyframes oi-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }
.oi-wait-reason { margin-top: 6px; padding: 6px 9px; border-radius: 8px; background: rgba(224,159,62,0.12); border: 1px solid rgba(224,159,62,0.3); color: #d48c1e; font-size: 11px; line-height: 1.45; }
.oi-scope-chips { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.oi-scope-chips .cap { font-size: 10px; color: var(--txt-dim); margin-right: 2px; }
.oi-scope-chips code { font-size: 10px; padding: 1px 6px; border-radius: 5px; background: var(--surface); border: 1px solid var(--line); }
.oi-scope-chips em { font-size: 10px; font-style: normal; color: #9b5de5; padding: 1px 6px; border-radius: 5px; background: rgba(155,93,229,0.12); }
</style>
