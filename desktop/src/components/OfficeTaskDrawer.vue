<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { OfficeCharacter, OfficeResultItem, OfficeTask } from '../lib/officeTypes'
import { shortModelName, taskStatusMeta } from '../lib/officeTypes'
import {
  fetchCharacterMessages, fetchOfficeTask, fetchOfficeTaskResult,
  officeCancelTask, officeRetryTask, revealOfficePath,
} from '../lib/officeApi'
import { buildWorkspacePreviewPath } from '../lib/officeResultView'
import { previewUrl } from '../lib/api'
import { mdToHtml } from '../lib/md'
import { toast } from '../lib/state'
import Icon from './Icon.vue'

const props = defineProps<{
  character: OfficeCharacter
  tasks: OfficeTask[]
  taskId?: string
  clearConfirm?: boolean
}>()

const emit = defineEmits<{
  close: []
  focusChar: [charId: string]
  openEdit: [char: OfficeCharacter]
  openDeliverable: [payload: { taskId: string; index: number; name: string }]
  quickAnswer: [ok: boolean]
  taskUpdated: [task: OfficeTask]
  deleteTask: [taskId: string]
  clearEnded: []
  targetComposer: [charId: string]
}>()

const fullTasks = reactive<Record<string, OfficeTask>>({})
const selectedTaskId = ref('')
const charTasks = computed(() => {
  const rank = (t: OfficeTask) => (t.status === 'running' || t.phase === 'waiting_human' ? 0 : t.status === 'queued' ? 1 : 2)
  return props.tasks
    .filter((t) => t.characterId === props.character.id)
    .slice()
    .sort((a, b) => rank(a) - rank(b) || (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
})
const activeTask = computed(() => charTasks.value.find((t) => t.status === 'running' || t.status === 'queued') || charTasks.value[0] || null)
const shownTask = computed<OfficeTask | null>(() => {
  const id = selectedTaskId.value || activeTask.value?.id || ''
  const live = charTasks.value.find((t) => t.id === id) || activeTask.value
  if (!live) return null
  const base = fullTasks[live.id]
  if (!base) return live
  return {
    ...base,
    ...live,
    report: (live.report?.length || 0) >= (base.report?.length || 0) ? live.report : base.report,
    steps: (live.steps?.length || 0) >= (base.steps?.length || 0) ? live.steps : base.steps,
    liveText: live.liveText || base.liveText || '',
    runLogs: (live.runLogs?.length || 0) >= (base.runLogs?.length || 0) ? live.runLogs : base.runLogs,
    files: (live.files?.length || 0) >= (base.files?.length || 0) ? live.files : base.files,
    deliverables: live.deliverables?.length ? live.deliverables : base.deliverables,
  }
})

async function loadFullTask(id: string) {
  if (!id) return
  try { fullTasks[id] = await fetchOfficeTask(id) } catch { /* SSE 数据兜底 */ }
}

function syncSelection() {
  const want = props.taskId && charTasks.value.some((t) => t.id === props.taskId) ? props.taskId : (activeTask.value?.id || '')
  selectedTaskId.value = want
  if (want) void loadFullTask(want)
}
watch(() => [props.character.id, props.taskId], () => syncSelection(), { immediate: true })
watch(() => shownTask.value?.id, (id) => { if (id) void loadFullTask(id) })
function statusLabelOf(s: string): string {
  return taskStatusMeta(s).label
}
const statusMeta = computed(() => {
  const t = shownTask.value
  if (!t) return { label: '待命中' }
  if (t.phase === 'waiting_human') return { label: '待你批准' }
  return { label: statusLabelOf(t.status) }
})

const now = ref(Date.now())
let timer = 0
const taskMenuOpen = ref(false)
const confirmDelId = ref('')
const previewNonce = ref(0)
function closeTaskMenu(ev: MouseEvent) {
  const el = ev.target as HTMLElement | null
  if (!el?.closest('.otd-task-menu')) { taskMenuOpen.value = false; confirmDelId.value = '' }
}
onMounted(() => {
  timer = window.setInterval(() => { now.value = Date.now() }, 1000)
  document.addEventListener('mousedown', closeTaskMenu)
})
onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer)
  document.removeEventListener('mousedown', closeTaskMenu)
})

function fmtTaskTime(t: OfficeTask): string {
  const ms = Number(t.createdAt || t.startedAt || t.updatedAt || 0)
  if (!ms) return ''
  const d = new Date(ms)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const today = new Date()
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}
function selectTaskFromMenu(id: string) {
  selectedTaskId.value = id
  taskMenuOpen.value = false
  confirmDelId.value = ''
}
function requestDeleteTask(t: OfficeTask) {
  if (t.status === 'running' || t.status === 'queued') { toast('任务还在运行或排队，请先停止再删除', { kind: 'info' }); return }
  if (confirmDelId.value !== t.id) {
    confirmDelId.value = t.id
    window.setTimeout(() => { if (confirmDelId.value === t.id) confirmDelId.value = '' }, 2600)
    return
  }
  confirmDelId.value = ''
  emit('deleteTask', t.id)
}

const durText = computed(() => {
  const t = shownTask.value
  if (!t?.startedAt) return ''
  const end = t.status === 'running' ? now.value : Number(t.finishedAt || t.updatedAt || now.value)
  const s = Math.max(0, Math.floor((end - Number(t.startedAt)) / 1000))
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`
})

const recentSteps = computed(() => (shownTask.value?.steps || []).slice(-8))
const lastRun = computed(() => ((shownTask.value?.runLogs || []).slice(-1)[0] || null) as { cmd: string; output?: string; exit?: number | null } | null)
const reportHtml = computed(() => { try { return mdToHtml(shownTask.value?.report || '') } catch { return '' } })

const resultItems = ref<OfficeResultItem[]>([])
const resultWsId = ref('')
const loadingResult = ref(false)
const previewVisible = ref(false)
const activePreviewKey = ref('')

watch(
  () => `${shownTask.value?.id}|${shownTask.value?.status}`,
  () => {
    previewVisible.value = shownTask.value?.status === 'done'
    if (shownTask.value && shownTask.value.status !== 'running' && shownTask.value.status !== 'queued') void loadResult(shownTask.value.id)
  },
  { immediate: true },
)

async function loadResult(id: string) {
  if (!id) return
  loadingResult.value = true
  try {
    const r = await fetchOfficeTaskResult(id)
    if (shownTask.value?.id !== id) return
    resultItems.value = r.items || []
    resultWsId.value = r.wsId || ''
    const firstHtml = htmlItems.value[0]
    if (!activePreviewKey.value || !htmlItems.value.some((h) => h.key === activePreviewKey.value)) {
      activePreviewKey.value = firstHtml?.key || ''
    }
    if (shownTask.value?.status === 'done' && firstHtml) previewVisible.value = true
  } catch { /* 保留已有 */ } finally {
    loadingResult.value = false
  }
}

const htmlItems = computed(() => resultItems.value.filter((it) => it.kind === 'html' && !!it.relPath))
const activeHtmlItem = computed(() => htmlItems.value.find((h) => h.key === activePreviewKey.value) || htmlItems.value[0] || null)
const htmlFrameSrc = computed(() => {
  const it = activeHtmlItem.value
  if (!it || !it.relPath) return ''
  const ws = resultWsId.value || String(shownTask.value?.execWsId || shownTask.value?.wsId || props.character?.wsId || '')
  return previewUrl(buildWorkspacePreviewPath(ws, it.relPath))
})

function pickDeliverable(d: { index: number; kind: string; name: string }) {
  if (d.kind === 'html') {
    const hit = htmlItems.value.find((h) => h.index === d.index) || htmlItems.value.find((h) => h.name === d.name)
    if (hit) {
      activePreviewKey.value = hit.key
      previewVisible.value = true
      return
    }
  }
  const t = shownTask.value
  if (t) emit('openDeliverable', { taskId: t.id, index: d.index, name: d.name })
}

function openBigPreview() {
  const t = shownTask.value
  if (!t) return
  const h = activeHtmlItem.value
  if (h && h.index !== undefined) emit('openDeliverable', { taskId: t.id, index: h.index, name: h.name })
  else emit('openDeliverable', { taskId: t.id, index: -1, name: '' })
}

function bestIndex(): number {
  const t = shownTask.value
  if (!t?.deliverables?.length) return -1
  const arr = t.deliverables
  const h = arr.find((d) => d.kind === 'html') || arr.find((d) => d.kind !== 'report') || arr[0]
  return h ? h.index : -1
}

const shownWsId = computed(() => String(shownTask.value?.execWsId || shownTask.value?.wsId || resultWsId.value || props.character?.wsId || ''))
async function openFolder() {
  if (!shownWsId.value) { toast('本任务未绑定工作目录', { kind: 'info' }); return }
  try { await revealOfficePath(shownWsId.value, '') } catch (e: any) { toast(e?.message || '打开目录失败', { kind: 'error' }) }
}

const stopping = ref(false)
async function stopTask() {
  const t = shownTask.value
  if (!t || stopping.value) return
  stopping.value = true
  try { await officeCancelTask(t.id); toast('已发送停止指令', { kind: 'info' }) } catch (e: any) { toast(e?.message || '停止失败', { kind: 'error' }) } finally { stopping.value = false }
}

const retrying = ref(false)
async function retryTask() {
  const t = shownTask.value
  if (!t || retrying.value) return
  retrying.value = true
  try {
    const nt = await officeRetryTask(t.id)
    emit('taskUpdated', nt)
    toast('已重新派发任务', { kind: 'success' })
  } catch (e: any) { toast(e?.message || '重试失败', { kind: 'error' }) } finally { retrying.value = false }
}

const histOpen = ref(false)
const histLoaded = ref(false)
const histMsgs = ref<Array<{ id: string; role: string; content: string; ts?: number }>>([])
async function toggleHist(ev: Event) {
  const open = (ev.target as HTMLDetailsElement)?.open
  histOpen.value = !!open
  if (open && !histLoaded.value) {
    try {
      histMsgs.value = (await fetchCharacterMessages(props.character.id) || []).slice(-14)
      histLoaded.value = true
    } catch { /* ignore */ }
  }
}
watch(() => props.character.id, () => { histLoaded.value = false; histMsgs.value = []; histOpen.value = false })
</script>

<template>
  <aside class="otd-panel" @mousedown.stop @click.stop>
    <header class="otd-head">
      <div class="otd-head-txt">
        <b>{{ character.name }}</b>
        <span>{{ character.role }} · {{ shortModelName(shownTask?.usage?.model || character.model || '') }}</span>
      </div>
      <button v-if="shownTask && (shownTask.status === 'running' || shownTask.status === 'queued')" class="otd-btn danger" :disabled="stopping" @click="stopTask"><Icon name="stop" :size="11" /> 停止</button>
      <button class="otd-icon-btn" title="镜头聚焦该成员" @click="emit('focusChar', character.id)"><Icon name="cursor" :size="14" /></button>
      <button class="otd-icon-btn" title="角色设置 / 权限能力" @click="emit('openEdit', character)"><Icon name="settings" :size="14" /></button>
      <button class="otd-icon-btn" title="关闭抽屉（Esc）" @click="emit('close')"><Icon name="close" :size="14" /></button>
    </header>

    <div class="otd-body">
      <div class="otd-status-row">
        <span class="otd-status-pill" :class="shownTask ? 'st-' + shownTask.status : ''">{{ statusMeta.label || shownTask?.status }}</span>
        <span v-if="durText" class="otd-dur">{{ shownTask?.status === 'running' ? '已进行' : '用时' }} {{ durText }}</span>
        <span v-if="shownTask?.usage" class="otd-tok">token {{ shownTask.usage.prompt }}/{{ shownTask.usage.completion }}</span>
      </div>

      <div v-if="shownTask?.error || shownTask?.status === 'failed'" class="otd-error">{{ shownTask?.error || '任务未完成' }}</div>

      <div v-if="character.runtime?.pendingCard" class="otd-att-card">
        <div class="otd-att-title">TA 有一个操作在等你批准</div>
        <div class="otd-att-desc">{{ String(character.runtime.pendingCard.card?.path || character.runtime.pendingCard.card?.title || character.runtime.pendingCard.card?.question || '') }}</div>
        <div class="otd-att-btns">
          <button class="ok" @click="emit('quickAnswer', true)">✓ 批准执行</button>
          <button class="no" @click="emit('quickAnswer', false)">拒绝</button>
        </div>
      </div>

      <template v-if="shownTask">
        <div v-if="charTasks.length" class="otd-task-menu">
          <button type="button" class="otd-tk-btn" @click="taskMenuOpen = !taskMenuOpen">
            <span class="otd-tk-dot" :class="'st-' + (shownTask?.status || '')" />
            <span class="otd-tk-btn-title">{{ shownTask ? shownTask.title : '选择任务' }}</span>
            <span v-if="shownTask" class="otd-tk-time">{{ fmtTaskTime(shownTask) }}</span>
            <Icon name="chevron-down" :size="13" />
          </button>
          <Transition name="otd-pop">
            <div v-if="taskMenuOpen" class="otd-tk-drop" @mousedown.stop>
              <div class="otd-tk-drop-head"><span>该成员任务（{{ charTasks.length }}）</span><small>点右侧 × 删除旧记录</small></div>
              <div class="otd-tk-list">
                <div v-for="t in charTasks" :key="t.id" class="otd-tk-item" :class="{ on: shownTask?.id === t.id }" @click="selectTaskFromMenu(t.id)">
                  <div class="otd-tk-i-main">
                    <div class="otd-tk-i-title"><span class="otd-tk-st">{{ t.phase === 'waiting_human' ? '待批' : statusLabelOf(t.status) }}</span><b>{{ t.title }}</b></div>
                    <small>{{ fmtTaskTime(t) }} · {{ (t.steps || []).filter(s => s.done).length }} 步 · {{ shortModelName(t.usage?.model || t.model || '') }}</small>
                  </div>
                  <button v-if="t.status !== 'running' && t.status !== 'queued'" class="otd-tk-del" :class="{ sure: confirmDelId === t.id }" :title="confirmDelId === t.id ? '再次点击确认删除' : '删除这条记录'" @click.stop="requestDeleteTask(t)">{{ confirmDelId === t.id ? '确认' : '×' }}</button>
                </div>
              </div>
              <div class="otd-tk-foot">
                <button type="button" class="otd-link-btn" :class="{ strong: clearConfirm }" @click.stop="emit('clearEnded')">{{ clearConfirm ? '再次点击确认清理全部已结束任务' : '一键清理所有已结束任务' }}</button>
              </div>
            </div>
          </Transition>
        </div>

        <section class="otd-sec">
          <div class="otd-sec-title">
            <b>实时进度</b>
            <span v-if="shownTask.status === 'running'" class="otd-live-dot">LIVE</span>
            <span class="otd-sec-meta">{{ (shownTask.steps || []).filter((s) => s.done).length }} / {{ (shownTask.steps || []).length }} 步</span>
          </div>
          <div class="otd-cur-action">{{ character.runtime?.taskId === shownTask.id ? (character.runtime?.activityText || (shownTask as any).activityText) : (shownTask as any).activityText || (shownTask.status === 'done' ? '任务已完成' : '—') }}</div>
          <ul v-if="recentSteps.length" class="otd-steps">
            <li v-for="(st, idx) in recentSteps" :key="idx" :class="{ done: st.done, fail: st.ok === false }">
              <span class="otd-step-ico">{{ !st.done ? '⟳' : st.ok === false ? '✗' : '✓' }}</span>
              <span class="otd-step-txt" :title="st.text">{{ st.text }}</span>
            </li>
          </ul>
          <div v-else class="otd-muted">等待第一个工具调用或模型输出…</div>
          <div v-if="shownTask.status === 'running' && shownTask.liveText" class="otd-live-text">{{ shownTask.liveText.slice(-500) }}</div>
          <div v-if="lastRun" class="otd-run">
            <div class="otd-run-cmd">$ {{ lastRun.cmd }} <span :class="{ bad: lastRun.exit }">({{ lastRun.exit === undefined ? '运行中' : 'exit ' + lastRun.exit }})</span></div>
            <pre v-if="lastRun.output">{{ lastRun.output.slice(-500) }}</pre>
          </div>
          <div class="otd-inline-btns">
            <button v-if="['done', 'failed', 'stopped'].includes(shownTask.status)" class="otd-btn" :disabled="retrying" @click="retryTask">↻ 重试该任务</button>
          </div>
        </section>

        <section class="otd-sec">
          <div class="otd-sec-title">
            <b>交付成果</b>
            <span v-if="shownTask.files?.length" class="otd-ok-badge">✔ 已记录 {{ shownTask.files.length }} 个写入文件</span>
            <span v-else-if="shownTask.status === 'done'" class="otd-sec-meta">文本汇报交付</span>
          </div>

          <div v-if="shownTask.deliverables?.length" class="otd-del-chips">
            <button
              v-for="d in shownTask.deliverables"
              :key="d.index"
              class="otd-chip"
              :class="{ on: activeHtmlItem && htmlItems.some((h) => h.index === d.index && activeHtmlItem?.key === h.key), hl: d.kind === 'html' }"
              @click="pickDeliverable(d)"
            >
              <Icon :name="d.kind === 'html' ? 'globe' : 'file'" :size="12" />
              <span>{{ d.name }}</span>
            </button>
          </div>
          <div v-else class="otd-muted">{{ shownTask.status === 'running' ? '任务完成后自动汇总成果文件' : '暂无单独打包的交付物' }}</div>

          <div v-if="htmlItems.length" class="otd-pv-tabs">
            <button v-for="h in htmlItems.slice(0, 4)" :key="h.key" class="otd-pv-pill" :class="{ on: activeHtmlItem?.key === h.key }" :title="h.name" @click="activePreviewKey = h.key; previewVisible = true">
              {{ h.name.split('/').slice(-2).join('/') }}
            </button>
          </div>
          <div v-if="activeHtmlItem" class="otd-pv-box" :class="{ collapsed: !previewVisible }">
            <div class="otd-pv-bar">
              <span class="otd-pv-file" :title="activeHtmlItem.name">{{ activeHtmlItem.name }}</span>
              <div class="otd-pv-btns">
                <button v-if="previewVisible" class="otd-pv-btn" title="刷新预览画面（读取磁盘最新文件）" @click="previewNonce++">↻ 刷新</button>
                <button class="otd-pv-btn" @click="previewVisible = !previewVisible">{{ previewVisible ? '收起' : '预览' }}</button>
                <button class="otd-pv-btn accent" @click="openBigPreview">放大</button>
              </div>
            </div>
            <div v-if="previewVisible && htmlFrameSrc" class="otd-frame-wrap">
              <iframe :key="htmlFrameSrc + ':' + previewNonce" :src="htmlFrameSrc" class="otd-frame" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-same-origin" />
            </div>
          </div>

          <div class="otd-inline-btns">
            <button class="otd-btn primary-soft" @click="emit('openDeliverable', { taskId: shownTask.id, index: activeHtmlItem?.index ?? bestIndex(), name: '' })">打开完整成果窗口</button>
            <button class="otd-btn" @click="openFolder">打开文件夹</button>
          </div>
          <div v-if="loadingResult" class="otd-muted">正在同步成果清单…</div>
        </section>

        <section v-if="shownTask.report" class="otd-sec">
          <details>
            <summary class="otd-summary">任务汇报全文（点击展开，可拖选复制）</summary>
            <div class="otd-report md" v-html="reportHtml" />
          </details>
        </section>
      </template>
      <div v-else class="otd-min-empty">
        <p>{{ character.name }} 当前还没有任务记录</p>
      </div>

      <details class="otd-sec otd-hist" :open="histOpen" @toggle="toggleHist">
        <summary class="otd-summary">近期指令与回复记录（只读）</summary>
        <div class="otd-hist-list">
          <div v-for="m in histMsgs" :key="m.id" class="otd-hist-item" :class="{ user: m.role === 'user' }">
            <b>{{ m.role === 'user' ? '我的指令' : character.name }}</b>
            <p>{{ m.content.slice(0, 280) }}</p>
          </div>
          <div v-if="!histMsgs.length" class="otd-muted">暂无记录</div>
        </div>
      </details>
    </div>

    <footer class="otd-foot">
      <div class="otd-foot-btns">
        <button class="otd-btn" @click="emit('focusChar', character.id)">镜头聚焦</button>
        <button class="otd-btn primary-soft" @click="emit('targetComposer', character.id)">给 TA 派活</button>
      </div>
      <span class="otd-foot-tip" title="发送消息统一用页面底部的老板指挥台输入框">输入框在页面底部</span>
    </footer>
  </aside>
</template>

<style scoped>
.otd-panel { display: flex; flex-direction: column; height: 100%; background: var(--bg-soft); color: var(--txt); overflow: hidden; border-radius: 14px; }
.otd-head { flex: none; display: flex; align-items: center; gap: 6px; padding: 10px 12px; border-bottom: 1px solid var(--line); background: var(--panel); }
.otd-head-txt { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
.otd-head-txt b { font-size: 14px; }
.otd-head-txt span { font-size: 11px; color: var(--txt-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.otd-icon-btn { width: 28px; height: 28px; border: none; border-radius: 7px; background: transparent; color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.otd-icon-btn:hover { background: var(--surface); color: var(--txt); }
.otd-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 10px 12px 16px; }
.otd-status-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; color: var(--txt-dim); }
.otd-status-pill { padding: 2px 8px; border-radius: 999px; background: var(--surface); color: var(--txt); font-weight: 600; }
.otd-status-pill.st-running { background: rgba(59, 130, 246, 0.14); color: #2563eb; }
.otd-status-pill.st-done { background: rgba(34, 197, 94, 0.14); color: #16a34a; }
.otd-status-pill.st-failed { background: rgba(239, 68, 68, 0.14); color: #dc2626; }
.otd-status-pill.st-queued { background: rgba(234, 179, 8, 0.16); color: #ca8a04; }
.otd-error { margin-top: 8px; padding: 8px 10px; border-radius: 8px; background: rgba(239, 68, 68, 0.1); color: var(--danger, #dc2626); font-size: 12px; line-height: 1.5; }
.otd-att-card { margin-top: 10px; padding: 10px; border-radius: 10px; border: 1px solid rgba(217, 119, 6, 0.4); background: rgba(245, 158, 11, 0.08); }
.otd-att-title { font-weight: 600; font-size: 12.5px; color: #b45309; }
.otd-att-desc { font-size: 12px; margin: 4px 0 8px; color: var(--txt); word-break: break-all; }
.otd-att-btns { display: flex; gap: 8px; }
.otd-att-btns button { padding: 5px 12px; border-radius: 7px; border: none; font-weight: 600; cursor: pointer; }
.otd-att-btns .ok { background: #16a34a; color: #fff; }
.otd-att-btns .no { background: var(--surface); color: var(--txt-dim); }
.otd-task-switch { margin-top: 10px; display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--txt-dim); }
.otd-task-switch select { flex: 1; min-width: 0; padding: 5px 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--panel); color: var(--txt); font-size: 12px; }
.otd-sec { margin-top: 12px; padding: 10px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); }
.otd-sec-title { display: flex; align-items: center; gap: 8px; margin-bottom: 7px; font-size: 12.5px; }
.otd-sec-title b { color: var(--txt); }
.otd-sec-meta { margin-left: auto; font-size: 11px; color: var(--txt-dim); font-variant-numeric: tabular-nums; }
.otd-live-dot { font-size: 10px; font-weight: 700; color: #2563eb; letter-spacing: 0.06em; }
.otd-cur-action { font-size: 12.5px; font-weight: 600; color: var(--txt); line-height: 1.45; word-break: break-word; }
.otd-steps { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.otd-steps li { display: flex; gap: 6px; font-size: 11.5px; color: var(--txt-dim); align-items: flex-start; }
.otd-step-ico { flex: none; width: 14px; text-align: center; color: #2563eb; font-weight: 700; }
.otd-steps li.done .otd-step-ico { color: #16a34a; }
.otd-steps li.fail .otd-step-ico { color: #dc2626; }
.otd-step-txt { min-width: 0; line-height: 1.45; word-break: break-word; }
.otd-live-text { margin-top: 8px; max-height: 110px; overflow-y: auto; padding: 7px 8px; border-radius: 7px; background: var(--surface); font-size: 11.5px; color: var(--txt-dim); white-space: pre-wrap; }
.otd-run { margin-top: 8px; border-radius: 7px; background: rgba(15, 23, 42, 0.06); padding: 6px 8px; }
.otd-run-cmd { font-size: 11.5px; font-family: ui-monospace, Consolas, monospace; font-weight: 600; word-break: break-all; }
.otd-run-cmd .bad { color: #dc2626; }
.otd-run pre { margin: 4px 0 0; font-size: 11px; max-height: 90px; overflow: auto; white-space: pre-wrap; word-break: break-word; color: var(--txt-dim); }
.otd-muted { font-size: 11.5px; color: var(--txt-dim); padding: 3px 0; }
.otd-del-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.otd-chip { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 4px 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; cursor: pointer; }
.otd-chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 260px; }
.otd-chip.hl { border-color: rgba(var(--accent-rgb), 0.4); }
.otd-chip.on { background: rgba(var(--accent-rgb), 0.14); border-color: var(--accent); }
.otd-preview-bar { margin-top: 9px; display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
.otd-pv-pills { display: flex; gap: 4px; flex-wrap: wrap; min-width: 0; }
.otd-pv-pill { max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10.5px; padding: 3px 6px; border-radius: 5px; border: 1px solid var(--line); background: transparent; color: var(--txt-dim); cursor: pointer; }
.otd-pv-pill.on { border-color: var(--accent); color: var(--accent); background: rgba(var(--accent-rgb), 0.1); }
.otd-pv-actions { display: flex; gap: 8px; }
.otd-link-btn { border: none; background: transparent; color: var(--txt-dim); font-size: 11px; cursor: pointer; padding: 2px 4px; }
.otd-link-btn.strong { color: var(--accent); font-weight: 600; }
.otd-frame-wrap { margin-top: 8px; height: 300px; border-radius: 9px; overflow: hidden; border: 1px solid var(--line-strong); background: #0b0f14; }
.otd-frame { width: 100%; height: 100%; border: none; display: block; }
.otd-ok-badge { margin-left: auto; font-size: 10.5px; color: #16a34a; font-weight: 600; }
.otd-inline-btns { margin-top: 9px; display: flex; flex-wrap: wrap; gap: 6px; }
.otd-btn { display: inline-flex; align-items: center; gap: 4px; padding: 5px 10px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; cursor: pointer; }
.otd-btn.primary-soft { background: rgba(var(--accent-rgb), 0.12); border-color: rgba(var(--accent-rgb), 0.35); color: var(--accent); font-weight: 600; }
.otd-btn.danger { border-color: rgba(239, 68, 68, 0.35); color: #dc2626; background: rgba(239, 68, 68, 0.08); }
.otd-summary { font-size: 12px; font-weight: 600; cursor: pointer; color: var(--txt); user-select: none; }
.otd-report { margin-top: 8px; font-size: 12px; line-height: 1.65; color: var(--txt); word-break: break-word; }
.otd-min-empty { margin-top: 18px; text-align: center; color: var(--txt-dim); font-size: 12px; }
.otd-hist-list { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }
.otd-hist-item { padding: 6px 8px; border-radius: 7px; background: var(--surface); font-size: 11px; }
.otd-hist-item b { color: var(--txt-dim); font-weight: 600; font-size: 10.5px; }
.otd-hist-item p { margin: 3px 0 0; color: var(--txt); line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
.otd-foot { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-top: 1px solid var(--line); background: var(--panel); }
.otd-send-via-bar { border: none; background: transparent; color: var(--accent); font-size: 11.5px; font-weight: 600; cursor: pointer; }
.otd-foot-btns { display: flex; gap: 6px; flex: none; }
.otd-foot-tip { font-size: 10.5px; color: var(--txt-dim); min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.otd-task-menu { position: relative; margin-top: 10px; }
.otd-tk-btn { width: 100%; display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 9px; border: 1px solid var(--line); background: var(--panel); color: var(--txt); cursor: pointer; transition: border-color .16s ease, background .16s ease, transform .12s ease; }
.otd-tk-btn:hover { border-color: var(--line-strong); }
.otd-tk-btn:active { transform: scale(.99); }
.otd-tk-dot { width: 7px; height: 7px; border-radius: 50%; background: #94a3b8; flex: none; }
.otd-tk-dot.st-running { background: #3b82f6; }
.otd-tk-dot.st-done { background: #22c55e; }
.otd-tk-dot.st-failed { background: #ef4444; }
.otd-tk-dot.st-queued { background: #eab308; }
.otd-tk-btn-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 600; text-align: left; }
.otd-tk-time { font-size: 11px; color: var(--txt-dim); flex: none; font-variant-numeric: tabular-nums; }
.otd-tk-drop { position: absolute; top: calc(100% + 6px); left: 0; right: 0; z-index: 60; border-radius: 11px; border: 1px solid var(--line-strong); background: var(--panel); box-shadow: 0 16px 40px rgba(0,0,0,0.45); overflow: hidden; }
.otd-tk-drop-head { display: flex; justify-content: space-between; align-items: center; padding: 8px 10px; font-size: 11.5px; font-weight: 600; border-bottom: 1px solid var(--line); color: var(--txt); }
.otd-tk-drop-head small { font-weight: 400; color: var(--txt-dim); font-size: 10.5px; }
.otd-tk-list { max-height: 280px; overflow-y: auto; }
.otd-tk-item { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--line); cursor: pointer; transition: background .14s ease; }
.otd-tk-item:last-child { border-bottom: none; }
.otd-tk-item:hover { background: var(--surface); }
.otd-tk-item.on { background: rgba(var(--accent-rgb), 0.1); }
.otd-tk-i-main { flex: 1 1 auto; min-width: 0; }
.otd-tk-i-title { display: flex; align-items: center; gap: 6px; min-width: 0; }
.otd-tk-i-title b { font-size: 12px; font-weight: 600; color: var(--txt); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.otd-tk-st { flex: none; font-size: 10px; padding: 1px 5px; border-radius: 4px; background: var(--surface-2, var(--surface)); color: var(--txt-dim); }
.otd-tk-i-main small { display: block; margin-top: 3px; font-size: 10.5px; color: var(--txt-dim); font-variant-numeric: tabular-nums; }
.otd-tk-del { flex: none; min-width: 24px; height: 24px; padding: 0 5px; border: none; border-radius: 6px; background: transparent; color: var(--txt-dim); font-size: 13px; cursor: pointer; transition: background .15s, color .15s, transform .15s; }
.otd-tk-del:hover { background: rgba(239,68,68,0.12); color: #ef4444; }
.otd-tk-del.sure { background: #ef4444; color: #fff; font-size: 11px; font-weight: 600; }
.otd-tk-foot { padding: 7px 10px; border-top: 1px solid var(--line); display: flex; justify-content: flex-end; background: var(--surface); }
.otd-pop-enter-active, .otd-pop-leave-active { transition: opacity .16s ease, transform .16s ease; }
.otd-pop-enter-from, .otd-pop-leave-to { opacity: 0; transform: translateY(-6px); }
.otd-pv-tabs { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 5px; }
.otd-pv-box { margin-top: 8px; border: 1px solid var(--line-strong); border-radius: 10px; overflow: hidden; background: var(--surface); }
.otd-pv-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; background: var(--surface); border-bottom: 1px solid var(--line); }
.otd-pv-box.collapsed .otd-pv-bar { border-bottom: none; }
.otd-pv-file { font-size: 11px; font-family: ui-monospace, Consolas, monospace; color: var(--txt); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.otd-pv-btns { display: flex; gap: 4px; flex: none; }
.otd-pv-btn { padding: 3px 8px; border-radius: 6px; border: none; background: rgba(128,128,128,0.1); color: var(--txt-dim); font-size: 11px; cursor: pointer; transition: background .15s, color .15s, transform .12s; }
.otd-pv-btn:hover { color: var(--txt); background: rgba(128,128,128,0.18); }
.otd-pv-btn.accent { color: var(--accent); font-weight: 600; }
.otd-pv-btn:active { transform: scale(.94); }
.otd-pv-box .otd-frame-wrap { border-radius: 0; border: none; height: 320px; }
.otd-btn, .otd-chip, .otd-link-btn { transition: background .16s ease, border-color .16s ease, color .16s ease, transform .12s ease; }
.otd-btn:active, .otd-chip:active { transform: scale(.96); }
</style>
