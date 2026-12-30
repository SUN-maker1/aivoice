<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type {
  ContextPreviewData, DeliverableCard, OfficeBlackboardEntry, OfficeCharacter, OfficeGroup, OfficeMeeting, OfficeMeta, OfficeRoutine, OfficeSettings, OfficeState, OfficeTask,
} from '../lib/officeTypes'
import {
  connectOfficeEvents, officeImportCharacters, officeGenerateBriefing,
  fetchOfficeMeta, fetchOfficeState, officeDispatch, officeStopAll,
  previewOfficeDispatch, updateOfficeCharacter, updateOfficeSettings,
  answerOfficeConfirm, answerOfficeChoice, officeAckCard, officeClearTasks, officeDeleteTask,
} from '../lib/officeApi'
import { shell, persistShell } from '../lib/shell'
import { toast, ui } from '../lib/state'
import { mentionQueryAt, applyMentionToPrompt, toggleTarget } from '../lib/officeRouting'
import { mdToHtml } from '../lib/md'
import { officeApplyTeamPreset } from '../lib/officeApi'
import { buildTeamRecipe, safeRecipeFilename } from '../lib/officePhase3'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'
import OfficeScene from './OfficeScene.vue'
import OfficeMemberStrip from './OfficeMemberStrip.vue'
import OfficeTaskDrawer from './OfficeTaskDrawer.vue'
import OfficeTasksView from './OfficeTasksView.vue'
import OfficeDeliverablesView from './OfficeDeliverablesView.vue'
import OfficeCharacterModal from './OfficeCharacterModal.vue'
import OfficeBoardDrawer from './OfficeBoardDrawer.vue'
import OfficeArtifactModal from './OfficeArtifactModal.vue'
import OfficeMeetingModal from './OfficeMeetingModal.vue'
import OfficeMeetingPanel from './OfficeMeetingPanel.vue'

const loading = ref(true)
const loadError = ref('')
const sseOnline = ref(false)
const characters = ref<OfficeCharacter[]>([])
const tasks = ref<OfficeTask[]>([])
const groups = ref<OfficeGroup[]>([])
const deliverables = ref<DeliverableCard[]>([])
const meetings = ref<OfficeMeeting[]>([])
const routines = ref<OfficeRoutine[]>([])
const blackboard = ref<OfficeBlackboardEntry[]>([])
const presetApplying = ref('')
const settings = reactive<OfficeSettings>({ teamName: '星河产品工坊', bulletin: '', ambient: true, lighting: 'day', concurrency: 6, peerAssist: true })
const usageToday = reactive({ cost: 0, tokens: 0 })
const meta = ref<OfficeMeta>({
  ok: true, capabilities: [], templates: [], tools: [], providers: [], models: [], defaultModel: '', workspaces: [],
})

const targetIds = ref<string[]>([])
const inspectId = ref('')
const inspectorOpen = ref(false)
const drawerTaskId = ref('')
const chatDrawerOpen = ref(false)
const bossOptOpen = ref(false)
const bossFlash = ref(false)
const queuedCount = computed(() => tasks.value.filter((t) => t.status === 'queued').length)


const drawerOpen = ref(false)
const topView = ref<'office' | 'tasks' | 'outbox'>('office')
type BoardTab = 'tasks' | 'groups' | 'brain' | 'outbox' | 'routines'
const drawerTab = ref<BoardTab>('tasks')
const activeGroupId = ref('')

const prompt = ref('')
const mode = ref<'auto' | 'direct' | 'broadcast' | 'manager'>('auto')
const wsId = ref(localStorage.getItem('aivoice.office.wsId') || '')
const confirmPlan = ref(localStorage.getItem('aivoice.office.confirmPlan') === '1')
const useWorktree = ref(localStorage.getItem('aivoice.office.useWorktree') === '1')
const meetingModalOpen = ref(false)
const meetingPanelOpen = ref(false)
const activeMeetingId = ref('')
const currentMeeting = computed(() => meetings.value.find((m) => m.id === activeMeetingId.value) || meetings.value.find((m) => m.status === 'running') || null)
const runningMeeting = computed(() => meetings.value.find((m) => m.status === 'running') || null)
const dispatching = ref(false)
const taEl = ref<HTMLTextAreaElement | null>(null)
const routePreview = ref<{ ok: boolean; mode: string; label: string; managerId: string; targetIds: string[]; candidates: Array<{ id: string; name: string; role: string; model: string }>; contextPreview?: ContextPreviewData | null; error?: string } | null>(null)

const pickPopOpen = ref(false)
const ctxPopOpen = ref(false)
const morePopOpen = ref(false)
const optionsPopOpen = ref(false)
const attBusyId = ref('')
const attentionPopOpen = ref(false)
const briefingPopOpen = ref(false)
const briefingPolish = ref(false)
const briefingBusy = ref(false)
const recipeFileRef = ref<HTMLInputElement | null>(null)
const recipeImporting = ref(false)
const soundOn = ref(localStorage.getItem('aivoice.office.sound') === '1')

const sceneRef = ref<InstanceType<typeof OfficeScene> | null>(null)

const charModal = reactive({
  open: false,
  mode: 'create' as 'create' | 'edit',
  initial: null as OfficeCharacter | null,
  deskIndex: null as number | null,
  initialStep: 0,
  lookTab: 'face' as 'face' | 'outfit' | 'info',
})
const facePickerOpen = ref(false)
const artifactModal = reactive({ open: false, taskId: '', index: 0, name: '' })
const teamModalOpen = ref(false)
const teamDraft = reactive({ teamName: '', bulletin: '', concurrency: 6, managerId: '' })
const teamSaving = ref(false)

const charMap = computed(() => new Map(characters.value.map((c) => [c.id, c])))
const inspectChar = computed(() => (inspectId.value ? charMap.value.get(inspectId.value) || null : null))


const activeRunCount = computed(() => tasks.value.filter((t) => t.status === 'running' || t.status === 'queued').length)
const pendingGroupsCount = computed(() => groups.value.filter((g) => g.status === 'planning' || g.status === 'awaiting_plan').length)


const attentionList = computed(() => characters.value.filter((c) => c.runtime?.pendingCard))

const targetChips = computed(() => targetIds.value.map((id) => charMap.value.get(id)).filter((c): c is OfficeCharacter => !!c))
const enabledRoutineCount = computed(() => routines.value.filter((r) => r.enabled).length)

const mentionInfo = computed(() => {
  const el = taEl.value
  const caret = el && document.activeElement === el ? (el.selectionStart ?? prompt.value.length) : prompt.value.length
  const info = mentionQueryAt(prompt.value, caret)
  if (!info) return null
  const q = info.query.toLowerCase()
  const list = characters.value.filter((c) => !q || c.name.toLowerCase().includes(q) || c.role.toLowerCase().includes(q)).slice(0, 5)
  return list.length ? { ...info, list } : null
})

watch(wsId, (v) => { try { localStorage.setItem('aivoice.office.wsId', v) } catch { /* ignore */ } })
watch(confirmPlan, (v) => { try { localStorage.setItem('aivoice.office.confirmPlan', v ? '1' : '0') } catch { /* ignore */ } })
watch(useWorktree, (v) => { try { localStorage.setItem('aivoice.office.useWorktree', v ? '1' : '0') } catch { /* ignore */ } })

const autoPreviewResult = ref(localStorage.getItem('aivoice.office.autoPreviewResult') !== '0')
const uiDispatchIntents: Array<{ prompt: string; ts: number; taskId?: string; single: boolean; consumed?: boolean }> = []
watch(autoPreviewResult, (v) => { try { localStorage.setItem('aivoice.office.autoPreviewResult', v ? '1' : '0') } catch {} })
const composerActive = ref(false)
let previewTimer = 0
let previewSeq = 0
watch(
  () => [composerActive.value, prompt.value, mode.value, targetIds.value.join(','), wsId.value],
  () => {
    clearTimeout(previewTimer)
    if (!composerActive.value) return
    const seq = ++previewSeq
    previewTimer = window.setTimeout(async () => {
      try {
        const r = await previewOfficeDispatch({ prompt: prompt.value || '示例任务', mode: mode.value, targetIds: targetIds.value, wsId: wsId.value })
        if (r.ok && seq === previewSeq) routePreview.value = r
      } catch { /* 预览失败不打断输入 */ }
    }, 320)
  },
)

// —— 状态合并与 SSE ——
function mergeTaskLists(incoming: OfficeTask[], local: OfficeTask[]): OfficeTask[] {
  const localMap = new Map<string, OfficeTask>()
  for (const t of local) localMap.set(t.id, t)
  return incoming.map((inc) => {
    const prev = localMap.get(inc.id)
    if (!prev) return { ...inc, liveText: '' }
    return {
      ...inc,
      report: (prev.report?.length || 0) > (inc.report?.length || 0) && prev.updatedAt >= inc.updatedAt ? prev.report : inc.report || prev.report,
      steps: (inc.steps?.length || 0) >= (prev.steps?.length || 0) ? inc.steps : prev.steps,
      liveText: String(prev.liveText || '').slice(-4000),
    }
  }).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 120)
}

let effectsReady = false
const taskStatusMap = new Map<string, string>()
const groupStatusMap = new Map<string, string>()
const seenCards = new Set<string>()

function applySnapshot(s: OfficeState, silent = true) {
  characters.value = s.characters
  tasks.value = mergeTaskLists(s.tasks, tasks.value)
  groups.value = s.groups
  deliverables.value = s.deliverables
  if (Array.isArray(s.meetings)) meetings.value = s.meetings
  if (Array.isArray(s.routines)) routines.value = s.routines
  if (Array.isArray(s.blackboard)) blackboard.value = s.blackboard
  Object.assign(settings, s.settings)
  Object.assign(usageToday, s.usageToday)
  if (silent || !effectsReady) {
    for (const t of tasks.value) taskStatusMap.set(t.id, t.status)
    for (const g of groups.value) groupStatusMap.set(g.id, g.status)
  }
}

const streamPending = new Map<string, { liveText: string; phase?: string }>()
let streamFlushTimer = 0
function flushStreamBatch() {
  streamFlushTimer = 0
  if (!streamPending.size) return
  const batch = [...streamPending.entries()]
  streamPending.clear()
  for (const [id, v] of batch) {
    const t = tasks.value.find((x) => x.id === id)
    if (!t || ['done', 'failed', 'stopped', 'skipped'].includes(t.status)) continue
    t.liveText = String(v.liveText || '').slice(-4000)
    if (v.phase && t.phase !== v.phase) t.phase = v.phase
  }
}

const recentDeletedIds = new Map<string, number>()
function dropTaskLocally(id: string) {
  recentDeletedIds.set(id, Date.now())
  tasks.value = tasks.value.filter((x) => x.id !== id)
  streamPending.delete(id)
  expandedTasks.delete(id)
}

let refreshTimer = 0
function scheduleQuietRefresh(ms = 1200) {
  clearTimeout(refreshTimer)
  refreshTimer = window.setTimeout(async () => {
    try { applySnapshot(await fetchOfficeState(), true) } catch { /* ignore */ }
  }, ms)
}

function handleSseEvent(ev: any) {
  switch (ev.type) {
    case 'snapshot':
      applySnapshot(ev.state, !effectsReady)
      effectsReady = true
      loading.value = false
      return
    case 'character': {
      const c = characters.value.find((x) => x.id === ev.characterId)
      if (c) c.runtime = ev.runtime
      return
    }
    case 'character_full': {
      const idx = characters.value.findIndex((x) => x.id === ev.character.id)
      if (idx >= 0) characters.value.splice(idx, 1, ev.character)
      else characters.value.push(ev.character)
      return
    }
    case 'character_deleted': {
      characters.value = characters.value.filter((x) => x.id !== ev.characterId)
      targetIds.value = targetIds.value.filter((id) => id !== ev.characterId)
      if (inspectId.value === ev.characterId) { inspectorOpen.value = false; inspectId.value = '' }
      return
    }
    case 'settings':
      Object.assign(settings, ev.settings)
      return
    case 'meeting': {
      const m = ev.meeting as OfficeMeeting
      const prev = meetings.value.find((x) => x.id === m.id)
      const idx = meetings.value.findIndex((x) => x.id === m.id)
      if (idx >= 0) meetings.value.splice(idx, 1, m)
      else meetings.value.unshift(m)
      meetings.value = [...meetings.value].sort((a, b) => b.updatedAt - a.updatedAt)
      if (m.status === 'running' && prev?.status !== 'running') {
        activeMeetingId.value = m.id
        meetingPanelOpen.value = true
        inspectorOpen.value = false
      } else if (meetingPanelOpen.value && (!activeMeetingId.value || activeMeetingId.value === m.id)) {
        activeMeetingId.value = m.id
      }
      return
    }
    case 'handoff': {
      if (effectsReady) sceneRef.value?.envelope(ev.fromCharId, ev.toCharId, 'handoff')
      return
    }
    case 'routine': {
      const r = ev.routine as OfficeRoutine
      const i = routines.value.findIndex((x) => x.id === r.id)
      if (i >= 0) routines.value.splice(i, 1, r)
      else routines.value.unshift(r)
      return
    }
    case 'routine_deleted': {
      routines.value = routines.value.filter((x) => x.id !== ev.routineId)
      return
    }
    case 'blackboard': {
      const item = ev.entry as OfficeBlackboardEntry
      const idx = blackboard.value.findIndex((x) => x.id === item.id)
      if (idx >= 0) blackboard.value.splice(idx, 1, item)
      else blackboard.value.unshift(item)
      blackboard.value = [...blackboard.value].sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.ts - a.ts))
      return
    }
    case 'blackboard_deleted': {
      blackboard.value = blackboard.value.filter((x) => x.id !== ev.boardId)
      return
    }
    case 'auto_review': {
      if (ev.pass) toast(`质量审阅通过：${ev.summary || '进入主管汇总'}`, { kind: 'success' })
      else toast(`质量审阅退回 ${ev.count || ''} 项，已带意见自动返工：${ev.summary || ''}`, { kind: 'info' })
      scheduleQuietRefresh(600)
      return
    }
    case 'rework': {
      if (effectsReady && ev.characterId) sceneRef.value?.envelope(null, ev.characterId, 'task')
      return
    }
    case 'peer_assist': {
      if (!effectsReady) return
      const helper = String(ev.helperName || '同事'), reqName = String(ev.requesterName || '同事')
      if (ev.phase === 'start') { toast(`${reqName} 发来协作求助，${helper} 已接单在工位帮办`, { kind: 'info' }); scheduleQuietRefresh(300) }
      else if (ev.phase === 'done') { toast(`${helper} 完成帮办，成果已同步到共享黑板`, { kind: 'success' }); scheduleQuietRefresh(300) }
      else if (ev.phase === 'failed') toast(`${helper} 的协作帮办未完成，可在任务看板查看详情`, { kind: 'info' })
      return
    }
    case 'task_deleted': {
      dropTaskLocally(String(ev.taskId || ''))
      return
    }
    case 'tasks_cleared': {
      const ids = Array.isArray(ev.taskIds) ? ev.taskIds.map(String) : []
      for (const id of ids) recentDeletedIds.set(id, Date.now())
      const set = new Set(ids)
      tasks.value = tasks.value.filter((x) => !set.has(x.id))
      for (const id of ids) { streamPending.delete(id); expandedTasks.delete(id) }
      return
    }
    case 'task': {
      const t = ev.task as OfficeTask
      if (Date.now() - (recentDeletedIds.get(t.id) || 0) < 10_000) return
      const prev = taskStatusMap.get(t.id)
      const merged = tasks.value.find((x) => x.id === t.id)
        ? tasks.value.map((x) => x.id === t.id ? { ...t, liveText: String(t.liveText || x.liveText || '').slice(-4000) } : x)
        : [t, ...tasks.value]
      tasks.value = merged.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 120)
      taskStatusMap.set(t.id, t.status)
      const nowTs = Date.now()
      for (let i = uiDispatchIntents.length - 1; i >= 0; i--) if (uiDispatchIntents[i]!.consumed || nowTs - uiDispatchIntents[i]!.ts > 60_000) uiDispatchIntents.splice(i, 1)
      const hitIntent = !t.groupId && t.status === 'done'
        ? uiDispatchIntents.find((it) => !it.consumed && it.single && (it.taskId === t.id || (!it.taskId && it.prompt === String(t.prompt || '').trim() && (t.createdAt || 0) >= it.ts - 5000)))
        : undefined
      if (hitIntent) {
        hitIntent.consumed = true
        if (autoPreviewResult.value && effectsReady) {
          window.setTimeout(() => {
            if (!artifactModal.open && !charModal.open && !teamModalOpen.value && !meetingModalOpen.value) openDeliverable({ taskId: t.id, index: -1, name: '' })
          }, 500)
        }
      }
      if (effectsReady) {
        if (t.status === 'running' && prev !== 'running' && prev !== 'done') {
          const g = t.groupId ? groups.value.find((x) => x.id === t.groupId) : null
          let fromId: string | null = g?.managerId || null
          if (t.dependsOn?.length) {
            const dep = tasks.value.find((x) => x.id === t.dependsOn[0])
            if (dep) fromId = dep.characterId
          }
          window.setTimeout(() => sceneRef.value?.envelope(fromId, t.characterId, 'task'), 120)
        }
        if (prev === 'running' && t.status === 'done') {
          window.setTimeout(() => {
            sceneRef.value?.celebrate(t.characterId)
            const g = t.groupId ? groups.value.find((x) => x.id === t.groupId) : null
            sceneRef.value?.envelope(t.characterId, g && g.managerId !== t.characterId ? g.managerId : 'outbox', 'report')
          }, 200)
          scheduleQuietRefresh(1400)
        } else if (['failed', 'stopped', 'skipped'].includes(t.status) && prev === 'running') {
          scheduleQuietRefresh(1200)
        }
      }
      return
    }
    case 'task_stream': {
      streamPending.set(String(ev.taskId), { liveText: ev.liveText || '', phase: ev.phase })
      if (!streamFlushTimer) streamFlushTimer = window.setTimeout(flushStreamBatch, 220)
      return
    }
    case 'task_meta': {
      const t = tasks.value.find((x) => x.id === ev.taskId)
      if (t) t.model = ev.model
      return
    }
    case 'group': {
      const g = ev.group as OfficeGroup
      const prev = groupStatusMap.get(g.id)
      groupStatusMap.set(g.id, g.status)
      const i = groups.value.findIndex((x) => x.id === g.id)
      if (i >= 0) groups.value.splice(i, 1, { ...groups.value[i], ...g })
      else groups.value.unshift(g)
      if (effectsReady && g.status === 'awaiting_plan' && prev !== 'awaiting_plan') {
        openAdminModal('groups', g.id)
        toast('主管拟好协同单了，确认或修改后点开工', { kind: 'info' })
      }
      if (effectsReady && (g.status === 'done' || g.status === 'failed') && prev !== g.status) scheduleQuietRefresh(1500)
      return
    }
  }
}

function upsertCharacterLocal(c: OfficeCharacter) {
  const idx = characters.value.findIndex((x) => x.id === c.id)
  const curRt = idx >= 0 ? characters.value[idx]?.runtime : undefined
  const next = { ...c, runtime: c.runtime || curRt }
  if (idx >= 0) characters.value.splice(idx, 1, next)
  else characters.value.push(next)
}

// 新待处理卡：提示一次 + 可选提示音
watch(
  () => characters.value.map((c) => c.runtime?.pendingCard?.id || '').filter(Boolean).join('|'),
  () => {
    for (const c of characters.value) {
      const pc = c.runtime?.pendingCard
      if (pc && !seenCards.has(pc.id)) {
        seenCards.add(pc.id)
        if (effectsReady) {
          toast(`${c.name} 在等你确认：${String(pc.card?.path || pc.card?.question || '操作申请').slice(0, 40)}`, { kind: 'info' })
          if (soundOn.value) playChime()
        }
      }
    }
  },
)

let audioCtx: AudioContext | null = null
function playChime() {
  try {
    const Ctx = window.AudioContext || (window as any).webkitAudioContext
    if (!Ctx) return
    audioCtx = audioCtx || new Ctx()
    const now = audioCtx.currentTime
    for (const [freq, offset] of [[784, 0], [1046.5, 0.11]] as Array<[number, number]>) {
      const osc = audioCtx.createOscillator()
      const gain = audioCtx.createGain()
      osc.type = 'sine'; osc.frequency.value = freq
      gain.gain.setValueAtTime(0.001, now + offset)
      gain.gain.exponentialRampToValueAtTime(0.06, now + offset + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0008, now + offset + 0.32)
      osc.connect(gain); gain.connect(audioCtx.destination)
      osc.start(now + offset); osc.stop(now + offset + 0.34)
    }
  } catch { /* ignore */ }
}


let disconnectSse: (() => void) | null = null

async function loadInitial() {
  loading.value = true
  loadError.value = ''
  try {
    if (!meta.value.models.length && !meta.value.capabilities.length) meta.value = await fetchOfficeMeta()
    applySnapshot(await fetchOfficeState(), true)
    loading.value = false
    window.setTimeout(() => { effectsReady = true }, 800)
  } catch (e: any) {
    loadError.value = e?.message || '加载办公室失败'
    loading.value = false
  }
}

onMounted(async () => {
  ui.scrim = false
  await loadInitial()
  disconnectSse = connectOfficeEvents({
    onEvent: handleSseEvent,
    onStatus: (online) => { sseOnline.value = online },
  })
  window.addEventListener('keydown', onKeydown)
  document.addEventListener('mousedown', onGlobalMouseDown)
})

onBeforeUnmount(() => {
  disconnectSse?.()
  clearTimeout(previewTimer)
  clearTimeout(refreshTimer)
  clearTimeout(streamFlushTimer)
  clearTimeout(clearConfirmTimer)
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('mousedown', onGlobalMouseDown)
})

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (artifactModal.open) artifactModal.open = false
    else if (charModal.open) charModal.open = false
    else if (meetingModalOpen.value) meetingModalOpen.value = false
    else if (teamModalOpen.value) teamModalOpen.value = false
    else if (morePopOpen.value || optionsPopOpen.value || bossOptOpen.value || briefingPopOpen.value || pickPopOpen.value || ctxPopOpen.value || attentionPopOpen.value || facePickerOpen.value) {
      morePopOpen.value = false; optionsPopOpen.value = false; bossOptOpen.value = false; briefingPopOpen.value = false; pickPopOpen.value = false; ctxPopOpen.value = false; attentionPopOpen.value = false; facePickerOpen.value = false
    } else if (chatDrawerOpen.value) chatDrawerOpen.value = false
    else if (drawerOpen.value) drawerOpen.value = false
    else if (inspectorOpen.value) inspectorOpen.value = false
    return
  }
  if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault()
    const pool = [...characters.value].sort((a, b) => {
      const ap = a.runtime?.pendingCard ? 0 : a.runtime?.taskId ? 1 : 2
      const bp = b.runtime?.pendingCard ? 0 : b.runtime?.taskId ? 1 : 2
      return ap - bp || (a.ord || 0) - (b.ord || 0)
    })
    if (!pool.length) return
    const cur = pool.findIndex((c) => c.id === inspectId.value)
    const next = e.key === 'ArrowDown' ? (cur + 1) % pool.length : (cur - 1 + pool.length) % pool.length
    const id = pool[next]!.id
    inspectId.value = id
    targetIds.value = [id]
    inspectorOpen.value = true
    sceneRef.value?.focusChar(id)
  }
}

function backToChat() {
  shell.page = 'chat'
  persistShell()
}

function onGlobalMouseDown(e: MouseEvent) {
  const el = e.target as HTMLElement | null
  if (!el) return
  if (!el.closest('.of-pop-anchor')) { pickPopOpen.value = false; ctxPopOpen.value = false }
  if (!el.closest('.of-brief-anchor')) briefingPopOpen.value = false
  if (!el.closest('.of-att-wrap')) attentionPopOpen.value = false
  if (!el.closest('.of-more-anchor')) morePopOpen.value = false
  if (!el.closest('.of-options-anchor')) optionsPopOpen.value = false
  if (!el.closest('.of-face-anchor')) facePickerOpen.value = false
}

// —— 交互动作 ——
function onSelectChar(id: string, opts?: { additive?: boolean; detail?: boolean }) {
  meetingPanelOpen.value = false
  if (!id) { inspectId.value = ''; inspectorOpen.value = false; return }
  if (opts?.additive) {
    targetIds.value = toggleTarget(targetIds.value, id, true)
    return
  }
  const changed = inspectId.value !== id
  const c = charMap.value.get(id)
  targetIds.value = [id]
  inspectId.value = id
  // 单击只选人派活，不自动弹出大面板遮挡办公室；有待批卡或明确要求详情时才打开右侧停靠栏
  if (opts?.detail || c?.runtime?.pendingCard) {
    inspectorOpen.value = true
    if (changed) drawerTaskId.value = primaryTaskIdOf(id)
  }
}

function primaryTaskIdOf(charId: string): string {
  const list = tasks.value.filter((t) => t.characterId === charId)
  const active = list.find((t) => t.status === 'running' || t.status === 'queued')
  return (active || list[0])?.id || ''
}

function openChat(id: string) {
  meetingPanelOpen.value = false
  mode.value = 'direct'
  targetIds.value = [id]
  inspectId.value = id
  drawerTaskId.value = primaryTaskIdOf(id)
  inspectorOpen.value = true
  nextTick(() => { taEl.value?.focus() })
}

function openBrain(id: string) {
  // 大脑/模型参数编辑统一打开角色工坊「大脑模型」步骤（Inspector 内大脑 tab 负责共享黑板与提示词预览）
  const c = charMap.value.get(id)
  if (c) openEditModal(c, { step: 2 })
  else {
    meetingPanelOpen.value = false
    inspectId.value = id
    drawerTaskId.value = primaryTaskIdOf(id)
    inspectorOpen.value = true
  }
}

function openCharInspector(id: string) {
  meetingPanelOpen.value = false
  inspectId.value = id
  drawerTaskId.value = primaryTaskIdOf(id)
  inspectorOpen.value = true
}

function onMeetingEntryClick() {
  if (runningMeeting.value && !meetingPanelOpen.value) {
    activeMeetingId.value = runningMeeting.value.id
    meetingPanelOpen.value = true
    inspectorOpen.value = false
    return
  }
  meetingModalOpen.value = true
}

function onMeetingStarted(m: OfficeMeeting) {
  const idx = meetings.value.findIndex((x) => x.id === m.id)
  if (idx >= 0) meetings.value.splice(idx, 1, m)
  else meetings.value.unshift(m)
  activeMeetingId.value = m.id
  meetingPanelOpen.value = true
  inspectorOpen.value = false
  window.setTimeout(() => {
    if (m.participantIds[0]) sceneRef.value?.focusMeeting()
  }, 450)
}

function openGroupFromMeeting(groupId: string) {
  openAdminModal('groups', groupId)
}

function closeMeetingPanel() {
  meetingPanelOpen.value = false
  if (inspectChar.value) inspectorOpen.value = true
}

function openEditModal(c: OfficeCharacter, opts?: { step?: number; lookTab?: 'face' | 'outfit' | 'info' }) {
  ui.scrim = false
  meetingPanelOpen.value = false
  charModal.mode = 'edit'
  charModal.initial = c
  charModal.deskIndex = c.deskIndex
  charModal.initialStep = opts?.step ?? 0
  charModal.lookTab = opts?.lookTab ?? 'face'
  charModal.open = true
}

function openFaceMaker(id: string) {
  const c = charMap.value.get(id)
  if (c) openEditModal(c, { step: 0, lookTab: 'face' })
}

function openStudioFor(id: string) {
  const c = charMap.value.get(id)
  if (c) openEditModal(c, { step: 0, lookTab: 'outfit' })
}

function openCreateModal(deskIndex: number | null = null) {
  ui.scrim = false
  if (characters.value.length >= 8 && deskIndex === null) {
    toast('8 个工位都有同事啦，可以先点角色换个工位或移除一位成员', { kind: 'info' })
  }
  charModal.mode = 'create'
  charModal.initial = null
  charModal.deskIndex = deskIndex
  charModal.initialStep = 0
  charModal.lookTab = 'face'
  charModal.open = true
}

function onSavedCharacter(c: OfficeCharacter, isCreate: boolean) {
  upsertCharacterLocal(c)
  charModal.open = false
  targetIds.value = [c.id]
  inspectId.value = c.id
  if (isCreate) {
    window.setTimeout(() => sceneRef.value?.celebrate(c.id), 350)
    toast(`${c.name} 已入驻办公室${c.deskIndex !== null ? `（${(c.deskIndex ?? 0) + 1} 号工位）` : ''}`, { kind: 'success' })
  } else {
    toast(`${c.name} 的设定已更新`, { kind: 'success' })
  }
}


function onSceneDeskClick(deskIndex: number) {
  const occ = characters.value.find((c) => c.deskIndex === deskIndex)
  if (occ) onSelectChar(occ.id)
  else openCreateModal(deskIndex)
}

async function onMoveCharacter(charId: string, deskIndex: number) {
  try {
    const c = await updateOfficeCharacter(charId, { deskIndex })
    upsertCharacterLocal(c)
    toast(`工位已调整（若目标工位有人会自动互换）`, { kind: 'success' })
  } catch (e: any) { toast(e.message || '换工位失败', { kind: 'error' }) }
}

async function onDropTaskOnChar(charId: string, payload: { title?: string; prompt: string }) {
  try {
    await officeDispatch({ mode: 'direct', targetIds: [charId], prompt: payload.prompt })
    inspectId.value = charId
    targetIds.value = [charId]
    inspectorOpen.value = true
    drawerTaskId.value = ''
    toast(`已派给 ${charMap.value.get(charId)?.name || '成员'}`, { kind: 'success' })
  } catch (e: any) { toast(e.message, { kind: 'error' }) }
}

async function sendDispatch() {
  const text = prompt.value.trim()
  if (!text || dispatching.value) return
  dispatching.value = true
  pickPopOpen.value = false
  ctxPopOpen.value = false
  const uiIntent: { prompt: string; ts: number; taskId?: string; single: boolean; consumed?: boolean } = { prompt: text, ts: Date.now(), single: mode.value !== 'manager' && targetIds.value.length <= 1 }
  uiDispatchIntents.push(uiIntent)
  try {
    const r = await officeDispatch({
      mode: mode.value, targetIds: targetIds.value, prompt: text, wsId: wsId.value,
      confirmPlan: confirmPlan.value, useWorktree: useWorktree.value,
    })
    prompt.value = ''
    if (mentionInfo.value) { /* computed will recalc */ }
    if (r.mode === 'direct' && r.taskId) {
      uiIntent.taskId = r.taskId
      // 单发时若未选特定人，找到刚建任务的负责人打开进度面板
      const task = tasks.value.find((t) => t.id === r.taskId)
      const cid = task?.characterId || targetIds.value[0] || routePreview.value?.targetIds?.[0] || ''
      if (cid) {
        inspectId.value = cid
        drawerTaskId.value = r.taskId || ''
        inspectorOpen.value = true
      }
    } else if (r.groupId) {
      if (mode.value !== 'manager' && !confirmPlan.value) toast('任务已下发，大家已离开休息位开始办公', { kind: 'success' })
      if (mode.value === 'manager' && !confirmPlan.value) {
        openAdminModal('groups', r.groupId)
      }
    }
  } catch (e: any) {
    toast(e?.message || '下发失败', { kind: 'error' })
  } finally {
    dispatching.value = false
  }
}

function selectMention(c: OfficeCharacter) {
  const el = taEl.value
  const caret = el?.selectionStart ?? prompt.value.length
  const m = mentionQueryAt(prompt.value, caret)
  prompt.value = m ? applyMentionToPrompt(prompt.value, m.start, caret) : prompt.value
  targetIds.value = targetIds.value.includes(c.id) ? targetIds.value : [...targetIds.value, c.id]
  nextTick(() => { taEl.value?.focus() })
}

function chooseRecipient(id: string) {
  targetIds.value = targetIds.value.includes(id)
    ? targetIds.value.filter((x) => x !== id)
    : [...targetIds.value, id]
}

function selectAllTargets() {
  targetIds.value = characters.value.map((c) => c.id)
}

function setTopView(v: 'office' | 'tasks' | 'outbox') {
  topView.value = v
  chatDrawerOpen.value = false
  inspectorOpen.value = false
  meetingPanelOpen.value = false
  facePickerOpen.value = false
}

function openAdminModal(tab: 'groups' | 'brain' | 'routines', groupId?: string) {
  activeGroupId.value = ''
  if (groupId) nextTick(() => { activeGroupId.value = groupId })
  drawerTab.value = tab
  drawerOpen.value = true
  morePopOpen.value = false
  inspectorOpen.value = false
  meetingPanelOpen.value = false
  chatDrawerOpen.value = false
}

const bossTargetLabel = computed(() => {
  if (!targetChips.value.length) return mode.value === 'manager' ? '主管统筹' : '自动选人'
  const names = targetChips.value.map((c) => c.name)
  return names.slice(0, 2).join('、') + (names.length > 2 ? ` 等${names.length}人` : '')
})
const bossPreviewText = computed(() => {
  const r = routePreview.value
  if (!r || !prompt.value.trim() || !r.candidates?.length) return ''
  return `→ ${r.label}：${r.candidates.map((c) => c.name).slice(0, 3).join('、')}`
})


async function answerAttCard(c: OfficeCharacter, ok: boolean, session = false, optId?: string) {
  const pc = c.runtime?.pendingCard
  if (!pc || attBusyId.value) return
  attBusyId.value = pc.id
  try {
    if (pc.kind === 'confirm') await answerOfficeConfirm(pc.id, ok, session)
    else {
      const option = optId || (ok ? 'ok' : '')
      const custom = optId ? '' : (ok ? '' : '暂不这样处理')
      await answerOfficeChoice(pc.id, option, custom)
    }
    await officeAckCard(pc.taskId, pc.id).catch(() => null)
    if (c.runtime) c.runtime = { ...c.runtime, pendingCard: null, phase: c.runtime.taskId ? 'thinking' : 'idle', activityText: c.runtime.taskId ? '继续执行中…' : '待命中' }
  } catch (e: any) {
    toast(e?.message || '处理失败，卡片可能已超时', { kind: 'error' })
  } finally {
    attBusyId.value = ''
  }
}


const selectedSceneChar = computed(() => (inspectId.value ? charMap.value.get(inspectId.value) || null : null))

function openBoardFromMenu(t: BoardTab) {
  openAdminModal(t === 'brain' || t === 'routines' ? t : 'groups')
}

function onInspectorTaskUpdated(t: OfficeTask) {
  const i = tasks.value.findIndex((x) => x.id === t.id)
  if (i >= 0) tasks.value.splice(i, 1, t)
  else tasks.value.unshift(t)
}

function onRoutinesSettingsUpdated(s: OfficeSettings) {
  Object.assign(settings, s)
}


async function generateBriefingNow() {
  if (briefingBusy.value) return
  briefingBusy.value = true
  try {
    const r = await officeGenerateBriefing({ polish: briefingPolish.value })
    briefingPopOpen.value = false
    toast(r.polished ? '主管润色版今日站报已生成并放入成果收发台' : '今日站报已生成（本地实时统计，0 token）并放入成果收发台', { kind: 'success' })
    scheduleQuietRefresh(200)
    openDeliverable({ taskId: r.taskId, index: r.htmlIndex, name: '站报海报.html' })
  } catch (e: any) {
    toast(e?.message || '生成站报失败', { kind: 'error' })
  } finally { briefingBusy.value = false }
}

function downloadJsonFile(data: unknown, filename: string) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
}

function exportWholeTeamRecipe() {
  if (!characters.value.length) { toast('办公室还没有成员可导出', { kind: 'info' }); return }
  downloadJsonFile(buildTeamRecipe(characters.value, settings.teamName), safeRecipeFilename(settings.teamName + '-团队'))
  toast(`已导出 ${characters.value.length} 位成员的完整角色配方`, { kind: 'success' })
}

async function onRecipeFileChange(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file || recipeImporting.value) return
  recipeImporting.value = true
  try {
    const parsed = JSON.parse(await file.text())
    const added = await officeImportCharacters(parsed)
    toast(`成功导入 ${added.length} 位新成员，已自动分配空闲工位`, { kind: 'success' })
    scheduleQuietRefresh(120)
  } catch (e: any) {
    toast(e?.message || '导入失败：请确认是有效的角色配方 JSON 文件', { kind: 'error' })
  } finally {
    recipeImporting.value = false
    input.value = ''
  }
}

async function applySopPreset(key: string) {
  if (presetApplying.value) return
  presetApplying.value = key
  try {
    const r = await officeApplyTeamPreset(key)
    teamModalOpen.value = false
    toast(`已应用「${r.preset.name}」：新增 ${r.created.length} 人、复用 ${r.reused.length} 人${r.skipped.length ? `、满员跳过 ${r.skipped.length} 人` : ''}；SOP 公约已置顶到共享大脑`, { kind: 'success' })
    openAdminModal('brain')
    scheduleQuietRefresh(120)
  } catch (e: any) { toast(e?.message || '应用团队模板失败', { kind: 'error' }) } finally { presetApplying.value = '' }
}

function openBrainDrawer() {
  openAdminModal('brain')
}

function openTeamModal() {
  ui.scrim = false
  teamDraft.teamName = settings.teamName
  teamDraft.bulletin = settings.bulletin
  teamDraft.concurrency = settings.concurrency
  teamDraft.managerId = settings.managerId || characters.value.find((c) => c.isManager)?.id || characters.value[0]?.id || ''
  teamModalOpen.value = true
}

async function saveTeamSettings() {
  teamSaving.value = true
  try {
    await updateOfficeSettings({
      teamName: teamDraft.teamName, bulletin: teamDraft.bulletin, concurrency: Number(teamDraft.concurrency), managerId: teamDraft.managerId,
    })
    teamModalOpen.value = false
    toast('办公室简报与主管设置已保存', { kind: 'success' })
  } catch (e: any) { toast(e.message, { kind: 'error' }) } finally { teamSaving.value = false }
}


function openDeliverable(p: { taskId: string; index: number; name: string }) {
  Object.assign(artifactModal, { open: true, ...p })
}

const SOP_PRESETS = [
  { key: 'software', name: '全栈软件研发队', icon: 'code', color: '#5b8def', desc: '先定接口契约再并行编码，QA 挑刺返工后再汇总交付', roles: '主管 · 后端 · 前端 · UI · 质量' },
  { key: 'research', name: '深度调研委员会', icon: 'search', color: '#3fa7d6', desc: '多源交叉验证与事实核查，产出带来源口径的深度报告', roles: '研究主管 · 行业 · 数据 · 核查 · 主笔' },
  { key: 'content', name: '品牌内容工作室', icon: 'pen', color: '#e06d53', desc: '创意到成稿多角色接力，文案视觉统一、审校合规兜底', roles: '创意总监 · 文案 · 视觉 · 编导 · 审校' },
]


const rosterModalOpen = ref(false)
const expandedTasks = reactive(new Set<string>())








function bestDeliverableIndex(t: OfficeTask): number {
  const arr = t.deliverables || []
  const html = arr.find((d) => d.kind === 'html') || arr.find((d) => d.kind !== 'report') || arr[0]
  return html ? html.index : -1
}

const defaultCharAvatar: OfficeCharacter['avatar'] = { robot: false, hair: 0, outfit: 0, skin: '#f3cdb0', hairColor: '#2b262b', shirt: '#5b8def', accent: '#ffd166', accessory: 0 }
const hasFinishedTasks = computed(() => tasks.value.some((t) => ['done', 'failed', 'stopped', 'skipped'].includes(t.status)))


const SCENE_THEMES = [
  { key: 'cream', label: '暖白原木' },
  { key: 'mint', label: '雾灰绿' },
  { key: 'cafe', label: '浅燕麦' },
  { key: 'cyber', label: '极简暗色' },
] as const
async function pickSceneTheme(k: string) {
  morePopOpen.value = false
  try { await updateOfficeSettings({ floorTheme: k as any }) } catch { /* ignore */ }
}
async function toggleAmbientSetting() {
  try { await updateOfficeSettings({ ambient: settings.ambient === false }) } catch { /* ignore */ }
}
const rightPanelOpen = computed(() => (meetingPanelOpen.value && !!currentMeeting.value) || (inspectorOpen.value && !!inspectChar.value))
function toggleRightChatPanel() {
  if (rightPanelOpen.value) {
    inspectorOpen.value = false
    meetingPanelOpen.value = false
    return
  }
  const id = inspectId.value || targetIds.value[0] || characters.value.find((c) => c.isManager)?.id || characters.value[0]?.id || ""
  if (id) openCharInspector(id)
}

const confirmClearTasks = ref(false)
let clearConfirmTimer = 0
async function clickClearEndedTasks() {
  if (!confirmClearTasks.value) {
    confirmClearTasks.value = true
    clearTimeout(clearConfirmTimer)
    clearConfirmTimer = window.setTimeout(() => { confirmClearTasks.value = false }, 3000)
    return
  }
  clearTimeout(clearConfirmTimer)
  confirmClearTasks.value = false
  const removable = new Set(tasks.value.filter((t) => ['done', 'failed', 'stopped', 'skipped'].includes(t.status)).map((t) => t.id))
  for (const id of removable) recentDeletedIds.set(id, Date.now())
  tasks.value = tasks.value.filter((t) => !removable.has(t.id))
  try {
    const r = await officeClearTasks('finished')
    toast(`已清理 ${r.removed} 条已结束任务`, { kind: 'success' })
  } catch (e: any) { toast(e?.message || '清理失败', { kind: 'error' }); scheduleQuietRefresh(300) }
}

// —— 左侧群聊对话流（紧凑 Markdown + 超长折叠） ——
const expandedChatMsgs = reactive(new Set<string>())
const chatHtmlCache = new Map<string, string>()
function msgHtml(text: string): string {
  const key = text.slice(0, 1600)
  const hit = chatHtmlCache.get(key)
  if (hit) return hit
  let html = ''
  try { html = mdToHtml(text.slice(0, 1600)) } catch { html = `<p>${escapeHtmlSafe(text.slice(0, 1600))}</p>` }
  if (chatHtmlCache.size > 200) chatHtmlCache.clear()
  chatHtmlCache.set(key, html)
  return html
}
function escapeHtmlSafe(t: string): string {
  return t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] || c))
}
function isLongMsg(text: string): boolean { return String(text || '').length > 220 }

interface ChatRow {
  key: string
  role: 'user' | 'agent'
  char?: OfficeCharacter
  text: string
  html: string
  long: boolean
  task?: OfficeTask
  statusText?: string
}

const chatFeed = computed<ChatRow[]>(() => {
  const list = [...tasks.value].sort((a, b) => (a.createdAt || a.updatedAt) - (b.createdAt || b.updatedAt)).slice(-22)
  const out: ChatRow[] = []
  const seenGroups = new Set<string>()
  let lastUp = '', lastUt = 0
  for (const t of list) {
    const c = charMap.value.get(t.characterId)
    if (t.groupId && !seenGroups.has(t.groupId)) {
      seenGroups.add(t.groupId)
      const g = groups.value.find((x) => x.id === t.groupId)
      out.push({ key: 'gu_' + t.groupId, role: 'user', text: (g?.prompt || t.prompt).slice(0, 500), html: msgHtml((g?.prompt || t.prompt).slice(0, 500)), long: false })
    } else if (!t.groupId && t.kind === 'work' && !t.isAssist) {
      const prompt = String(t.prompt || '').trim()
      const ts = t.createdAt || t.updatedAt
      if (prompt && !(prompt === lastUp && ts - lastUt < 8000)) {
        out.push({ key: 'u_' + t.id, role: 'user', text: prompt, html: msgHtml(prompt), long: isLongMsg(prompt) })
        lastUp = prompt; lastUt = ts
      }
    }
    if (t.status === 'queued' || t.status === 'skipped') continue
    if (t.kind === 'review' && t.status === 'done' && !t.report.startsWith('pass')) {
      // 审阅 JSON 不在群聊里裸铺，只在任务页签中查看
      if (t.report.trim().startsWith('{')) continue
    }
    const running = t.status === 'running'
    const text = running && t.liveText ? t.liveText.slice(-900) : (t.report || t.error || (running ? '正在处理中…' : ''))
    if (!text) continue
    const stLabel = running ? '执行中' : t.status === 'done' ? (t.kind === 'summary' ? '汇总完成' : '已完成') : t.status === 'failed' ? '失败' : '已停止'
    out.push({
      key: 'a_' + t.id, role: 'agent', char: c, text, html: msgHtml(text),
      long: isLongMsg(text), task: t, statusText: stLabel,
    })
  }
  return out
})
function toggleChatMsg(key: string) {
  if (expandedChatMsgs.has(key)) expandedChatMsgs.delete(key)
  else expandedChatMsgs.add(key)
}

function fillPrompt(text: string) {
  prompt.value = text
  composerActive.value = true
  nextTick(() => { taEl.value?.focus() })
}



function onStripSelect(charId: string, taskId?: string) {
  meetingPanelOpen.value = false
  inspectId.value = charId
  drawerTaskId.value = taskId || primaryTaskIdOf(charId)
  inspectorOpen.value = true
}

async function deleteTaskById(id: string) {
  const t = tasks.value.find((x) => x.id === id)
  if (t && (t.status === 'running' || t.status === 'queued')) {
    toast('任务还在运行或排队，请先停止再删除', { kind: 'info' })
    return
  }
  recentDeletedIds.set(id, Date.now())
  tasks.value = tasks.value.filter((x) => x.id !== id)
  try { await officeDeleteTask(id) }
  catch (e: any) { toast(e?.message || '删除失败', { kind: 'error' }); scheduleQuietRefresh(300) }
}

function targetComposerFor(charId: string) {
  mode.value = 'direct'
  targetIds.value = [charId]
  nextTick(() => {
    taEl.value?.focus()
    bossFlash.value = true
    window.setTimeout(() => { bossFlash.value = false }, 1100)
  })
}

function pendingTitle(c: OfficeCharacter): string {
  const pc = c.runtime?.pendingCard
  if (!pc) return ''
  if (pc.kind === 'choice') return String(pc.card.question || pc.card.title || '请选一个方案')
  return String(pc.card.path || pc.card.title || pc.card.note || '写操作申请')
}

const modePlaceholder = computed(() => {
  if (mode.value === 'broadcast') return '同一段话发给选中成员，各自独立回答…'
  if (mode.value === 'manager') return '把目标交给主管：拆解子任务、分工派活并汇总…'
  if (mode.value === 'direct') return '对选中的成员交代任务；同一成员按队列顺序执行…'
  return '请输入任务，交给团队帮你完成（@名字 可点名）…'
})

function ctxRatio(): number {
  const rt = inspectChar.value?.runtime
  if (!rt?.contextUsed) return 0
  return Math.min(100, Math.round((rt.contextUsed / Math.max(1, rt.contextWindow)) * 100))
}
void ctxRatio
</script>

<template>
  <div class="of-page">
    <!-- 顶栏：极简（返回、面板开关、更多菜单、加成员） -->
    <header class="of-topbar">
      <div class="of-mv-left">
        <button class="of-back" title="回到对话主区（恢复左侧主栏）" @click="backToChat">
          <Icon name="back" :size="15" /><span>返回对话</span>
        </button>
        <span class="of-conn-text" :class="{ off: !sseOnline }" :title="sseOnline ? '实时已连接' : '正在重连'"><i class="of-conn" :class="{ off: !sseOnline }"></i></span>
        <span class="of-top-team">{{ settings.teamName || 'AI 办公室' }}</span>
      </div>

      <nav class="of-view-tabs" aria-label="工作台主视图">
        <button type="button" :class="{ on: topView === 'office' }" @click="setTopView('office')">办公室</button>
        <button type="button" :class="{ on: topView === 'tasks' }" @click="setTopView('tasks')">任务进度 <em v-if="activeRunCount" class="of-nav-em">{{ activeRunCount }}</em></button>
        <button type="button" :class="{ on: topView === 'outbox' }" @click="setTopView('outbox')">交付成果</button>
      </nav>

      <div class="of-top-actions">
        <span v-if="queuedCount" class="of-top-text-btn" style="cursor:default;opacity:0.85" title="排队中的任务数">排队 {{ queuedCount }}</span>
        <button v-if="attentionList.length" class="of-top-att-pill" title="有成员等你批准操作，点击查看处理" @click="chatDrawerOpen = true">待你批 {{ attentionList.length }}</button>
        <button class="of-top-text-btn" :class="{ on: chatDrawerOpen }" title="打开团队对话记录浮层（发送统一走底部指挥台）" @click="chatDrawerOpen = !chatDrawerOpen">对话记录</button>
        <button class="of-icon-top" :class="{ on: rightPanelOpen }" title="打开成员 / 任务详情抽屉" @click="toggleRightChatPanel">
          <Icon name="panel-right" :size="15" />
        </button>

        <div class="of-more-anchor of-brief-anchor">
          <button class="of-icon-top" title="更多：共享大脑、定时排班、会议室、站报、配色与团队设置" :class="{ on: morePopOpen || briefingPopOpen }" @click="morePopOpen = !morePopOpen; briefingPopOpen = false">
            <Icon name="more" :size="16" />
          </button>
          <div v-if="morePopOpen" class="of-more-pop" @mousedown.stop>
            <button class="of-menu-item" @click="openBoardFromMenu('brain')"><Icon name="brain" :size="14" /><span>共享大脑</span></button>
            <button class="of-menu-item" @click="openBoardFromMenu('routines')"><Icon name="clock" :size="14" /><span>定时排班</span><em class="badge">{{ enabledRoutineCount || '' }}</em></button>
            <button class="of-menu-item" @click="morePopOpen = false; onMeetingEntryClick()"><Icon name="users" :size="14" /><span>会议室</span><em v-if="runningMeeting" class="badge live">讨论中</em></button>
            <button class="of-menu-item" @click="briefingPopOpen = true; morePopOpen = false"><Icon name="file" :size="14" /><span>今日站报</span></button>
            <div class="of-menu-sep"></div>
            <div class="of-theme-row"><span>配色</span><div>
              <button v-for="th in SCENE_THEMES" :key="th.key" type="button" :title="th.label" :class="{ on: (settings.floorTheme || 'cream') === th.key }" @click="pickSceneTheme(th.key)"></button>
            </div></div>
            <button class="of-menu-item" @click="toggleAmbientSetting"><Icon name="heart" :size="14" /><span>生活动画（0 token）</span><em class="badge">{{ settings.ambient !== false ? '开' : '关' }}</em></button>
            <button v-if="hasFinishedTasks" class="of-menu-item" :class="{ warn: confirmClearTasks }" @click="clickClearEndedTasks"><Icon name="trash" :size="14" /><span>{{ confirmClearTasks ? '再次点击确认清理已结束任务' : '清理已结束任务记录' }}</span></button>
            <button class="of-menu-item" @click="morePopOpen = false; openTeamModal()"><Icon name="settings" :size="14" /><span>团队设置</span></button>
          </div>
          <div v-if="briefingPopOpen" class="of-brief-pop" @mousedown.stop>
            <div class="of-pop-head"><b>今日团队站报</b><button class="of-mini-x" @click="briefingPopOpen = false">×</button></div>
            <p class="of-brief-desc">汇总今日交付与开销，生成报告放进成果收发台。</p>
            <button type="button" class="of-brief-pill" :class="{ on: briefingPolish }" @click="briefingPolish = !briefingPolish">{{ briefingPolish ? '主管润色：开' : '纯本地生成（0 token）' }}</button>
            <button type="button" class="of-brief-go" :disabled="briefingBusy || !characters.length" @click="generateBriefingNow">{{ briefingBusy ? '生成中…' : '生成今日站报' }}</button>
          </div>
        </div>

        <button class="of-btn-primary" title="招募新成员" @click="openCreateModal(null)">
          <Icon name="plus" :size="13" /><span>成员</span>
        </button>
      </div>
    </header>

    <!-- 单屏驾驶舱：全宽 3D 主区 + 悬浮抽屉（不占布局） + 底部成员进度带 + 底部唯一老板指挥台 -->
    <div class="of-body of-cockpit-body">
      <div class="of-main-view">
      <main v-show="topView === 'office'" class="of-stage-col of-mv-stage">
        <div class="of-mv-stage-head">
          <button v-if="pendingGroupsCount" class="of-mv-plan-tip" @click="openAdminModal('groups')">
            有 {{ pendingGroupsCount }} 份协同单等你确认开工 →
          </button>
          <div class="of-mv-title-wrap">
            <span class="of-scene-mini-cap">{{ characters.length }} 位成员</span>
          </div>

          <div class="of-face-anchor of-face-head-right">
            <span class="of-face-tip">点同事让 TA 转身看你 · 右键可捏脸</span>
            <button type="button" class="of-face-entry-btn" :class="{ on: facePickerOpen }" @click.stop="facePickerOpen = !facePickerOpen">
              <Icon name="sparkle" :size="12" /> 捏脸造型
            </button>
            <div v-if="facePickerOpen" class="of-face-pop" @mousedown.stop>
              <div class="of-face-pop-head">选择要捏脸的同事</div>
              <button v-for="c in characters" :key="c.id" type="button" class="of-face-item" @click="facePickerOpen = false; openFaceMaker(c.id)">
                <OfficeAvatarBadge :avatar="c.avatar" :size="32" />
                <div><b>{{ c.name }}</b><small>{{ c.role }}</small></div>
              </button>
              <button v-if="characters.length < 8" type="button" class="of-face-new" @click="facePickerOpen = false; openCreateModal()">
                <Icon name="plus" :size="13" /> 新建角色并捏脸
              </button>
            </div>
          </div>
        </div>

        <div class="of-scene-area">
          <div class="of-scene-box">
            <OfficeScene
              ref="sceneRef"
              :characters="characters"
              :tasks="tasks"
              :groups="groups"
              :settings="settings"
              :selected-ids="targetIds"
              :meetings="meetings"
              @whiteboard-click="openBrainDrawer"
              @select="onSelectChar"
              @open-chat="openChat"
              @open-brain="openBrain"
              @open-face="openFaceMaker"
              @open-studio="openStudioFor"
              @desk-click="onSceneDeskClick"
              @outbox-click="setTopView('outbox')"
              @meeting-click="onMeetingEntryClick"
              @move-character="onMoveCharacter"
              @drop-task="onDropTaskOnChar"
            />

            <div v-if="selectedSceneChar && !inspectorOpen && !meetingPanelOpen" class="of-sel-bar" @mousedown.stop>
              <button class="of-sel-av" title="让 TA 转身面向你" @click="sceneRef?.lookAtUser(selectedSceneChar.id)">
                <OfficeAvatarBadge :avatar="selectedSceneChar.avatar" :size="40" />
              </button>
              <div class="of-sel-txt">
                <b>{{ selectedSceneChar.name }}</b>
                <small>{{ selectedSceneChar.role }}</small>
              </div>
              <button class="of-sel-face" type="button" @click="openFaceMaker(selectedSceneChar.id)">捏脸</button>
              <button type="button" @click="openChat(selectedSceneChar.id)">私聊</button>
              <button type="button" @click="onSelectChar(selectedSceneChar.id, { detail: true })">详情</button>
            </div>
          </div>

        </div>
      </main>

        <OfficeTasksView
          v-if="topView === 'tasks'"
          :tasks="tasks"
          :groups="groups"
          :characters="characters"
          :clear-confirm="confirmClearTasks"
          @open-task="(t) => onStripSelect(t.characterId, t.id)"
          @open-group="(g) => openAdminModal('groups', g?.id)"
          @open-deliverable="openDeliverable"
          @delete-task="deleteTaskById"
          @clear-ended="clickClearEndedTasks"
        />

        <OfficeDeliverablesView
          v-if="topView === 'outbox'"
          :deliverables="deliverables"
          :characters="characters"
          @open-deliverable="openDeliverable"
          @open-task="(taskId) => { const t = tasks.find((x) => x.id === taskId); if (t) onStripSelect(t.characterId, t.id) }"
        />

      <aside v-if="chatDrawerOpen" class="of-float-left">
        <div class="of-simple-head">
          <b style="font-size:12.5px;padding:0 4px">团队对话记录</b>
          <div class="of-simple-head-r">
            <button v-if="hasFinishedTasks" type="button" class="of-mini-clean-btn" :class="{ warn: confirmClearTasks }" title="清理已结束的任务记录" @click="clickClearEndedTasks">{{ confirmClearTasks ? '确认清理' : '清理已结束' }}</button>
            <button type="button" class="of-overlay-x" title="收起对话记录" @click="chatDrawerOpen = false">×</button>
          </div>
        </div>
        <div class="of-chat-flat of-float-chat-scroll">
          <div v-if="!chatFeed.length" class="of-min-empty">
            <b>还没有对话记录</b>
            <p>在页面底部的老板指挥台输入目标发送任务；点「+」或选人按钮可指定成员。</p>
            <div class="of-empty-tips"><button @click="chatDrawerOpen = false; fillPrompt('帮我整理一份本周工作计划')">整理本周计划</button><button @click="chatDrawerOpen = false; fillPrompt('帮我做一个单文件待办网页')">做个待办网页</button></div>
          </div>
          <div v-for="m in chatFeed" :key="m.key" class="of-msg-row" :class="{ user: m.role === 'user' }">
            <div v-if="m.role === 'user'" class="of-u-wrap">
              <div class="of-u-bubble md" :class="{ clamp: m.long && !expandedChatMsgs.has(m.key) }" v-html="m.html" />
              <button v-if="m.long" class="of-link-btn" @click="toggleChatMsg(m.key)">{{ expandedChatMsgs.has(m.key) ? '收起' : '展开' }}</button>
            </div>
            <template v-else>
              <OfficeAvatarBadge :avatar="m.char?.avatar || defaultCharAvatar" :size="24" :phase="m.char?.runtime?.phase" />
              <div class="of-m-body">
                <div class="of-m-head"><b>{{ m.char?.name || '成员' }}</b><span v-if="m.task?.status === 'running'" class="run">执行中</span></div>
                <div class="of-m-text md" :class="{ clamp: m.long && !expandedChatMsgs.has(m.key) }" v-html="m.html" />
                <div v-if="m.long || m.task?.deliverables?.length" class="of-m-foot">
                  <button v-if="m.long" class="of-link-btn" @click="toggleChatMsg(m.key)">{{ expandedChatMsgs.has(m.key) ? '收起' : '展开' }}</button>
                  <button v-if="m.task?.deliverables?.length" class="of-link-btn accent" @click="m.task && openDeliverable({ taskId: m.task.id, index: bestDeliverableIndex(m.task), name: '' })">看成果</button>
                </div>
              </div>
            </template>
          </div>

          <div v-for="c in attentionList" :key="'att_' + c.id" class="of-chat-att-line">
            <div class="of-m-head"><b>{{ c.name }}</b><span style="color:var(--warn)">等你批准</span></div>
            <p>{{ pendingTitle(c).slice(0, 48) }}</p>
            <div class="of-gc-att-btns" v-if="c.runtime?.pendingCard?.kind === 'confirm'">
              <button class="ok" :disabled="!!attBusyId" @click="answerAttCard(c, true, false)">批准</button>
              <button class="no" :disabled="!!attBusyId" @click="answerAttCard(c, false, false)">拒绝</button>
            </div>
          </div>
        </div>
        <div class="of-float-left-foot">发送新指令统一用页面底部的老板指挥台</div>
      </aside>

        <div v-if="meetingPanelOpen && currentMeeting" class="of-float-right">
          <OfficeMeetingPanel
            :meeting="currentMeeting"
            :characters="characters"
            @close="closeMeetingPanel"
            @open-group="openGroupFromMeeting"
          />
        </div>
      <OfficeTaskDrawer
        v-else-if="inspectorOpen && inspectChar"
        :key="inspectChar.id"
        class="of-float-right"
        :character="inspectChar"
        :tasks="tasks"
        :task-id="drawerTaskId"
        :clear-confirm="confirmClearTasks"
        @close="inspectorOpen = false"
        @focus-char="(id) => sceneRef?.focusChar(id)"
        @open-edit="openEditModal"
        @open-deliverable="openDeliverable"
        @quick-answer="(ok) => answerAttCard(inspectChar!, ok, false)"
        @task-updated="onInspectorTaskUpdated"
        @delete-task="deleteTaskById"
        @clear-ended="clickClearEndedTasks"
        @target-composer="targetComposerFor"
      />

        </div>

      <OfficeMemberStrip
        :characters="characters"
        :tasks="tasks"
        :selected-char-id="inspectorOpen ? inspectId : ''"
        @select="onStripSelect"
        @quick-answer="(c, ok) => answerAttCard(c, ok, false)"
      />

      <div class="of-boss-bar" :class="{ flash: bossFlash }" @mousedown.stop>
        <div class="of-boss-left">
          <div class="of-pop-anchor">
            <button type="button" class="of-boss-target-btn" :class="{ on: targetIds.length > 0 }" @click="pickPopOpen = !pickPopOpen" title="选择接收成员（可多选）">
              发给：{{ bossTargetLabel }} <span class="of-boss-caret">▾</span>
            </button>
            <div v-if="pickPopOpen" class="of-pop of-boss-pop" @mousedown.stop>
              <div class="of-pop-head"><span>发给谁</span><div><button class="of-mini-link" @click="selectAllTargets">全员</button><button class="of-mini-link" @click="targetIds = []">自动/清空</button></div></div>
              <div class="of-pick-list">
                <button v-for="c in characters" :key="c.id" class="of-pick-item" :class="{ on: targetIds.includes(c.id) }" @click="chooseRecipient(c.id)">
                  <OfficeAvatarBadge :avatar="c.avatar" :size="26" />
                  <div><b>{{ c.name }}</b><small>{{ c.role }}</small></div>
                  <span class="of-check">{{ targetIds.includes(c.id) ? '✓' : '' }}</span>
                </button>
              </div>
            </div>
          </div>
          <div class="of-pop-anchor of-options-anchor">
            <button type="button" class="of-plus-btn" title="高级选项：先审协同单 / 独立工作树 / 广播 / 工作目录" @click="bossOptOpen = !bossOptOpen; morePopOpen = false"><Icon name="plus" :size="15" /></button>
            <div v-if="bossOptOpen" class="of-pop of-boss-opt-pop" @mousedown.stop>
              <div class="of-plus-opts">
                <div class="of-plus-opt-line"><span>方式</span><select v-model="mode" class="of-ws-select"><option value="auto">自动分流（推荐）</option><option value="direct">定向指派</option><option value="manager">主管协同（拆单分工）</option><option value="broadcast">同文广播（多人各答）</option></select></div>
                <label class="of-opt-row" :class="{ on: confirmPlan }"><input v-model="confirmPlan" type="checkbox" /> 先审协同单（协同模式下先确认计划再开工）</label>
                <label class="of-opt-row" :class="{ on: useWorktree }"><input v-model="useWorktree" type="checkbox" /> 独立工作树（Git worktree 隔离执行）</label>
                <div class="of-plus-opt-line"><span>工作区</span>
                  <select v-model="wsId" class="of-ws-select">
                    <option value="">成员默认工作区</option>
                    <option v-for="w in meta.workspaces" :key="w.id" :value="w.id">{{ w.name || w.path }}</option>
                  </select>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="of-boss-mid">
          <textarea
            ref="taEl" v-model="prompt" rows="1" :placeholder="modePlaceholder"
            @focus="composerActive = true"
            @keydown.enter.exact="!$event.shiftKey && !$event.isComposing ? ( $event.preventDefault(), sendDispatch() ) : null"
          />
          <div v-if="mentionInfo" class="of-mention-pop of-boss-mention-pop">
            <button v-for="c in mentionInfo.list" :key="c.id" @mousedown.prevent="selectMention(c)">
              <OfficeAvatarBadge :avatar="c.avatar" :size="26" />
              <b>{{ c.name }}</b><small>{{ c.role }}</small>
            </button>
          </div>
        </div>

        <div class="of-boss-right">
          <span v-if="bossPreviewText" class="of-boss-preview" :title="bossPreviewText">{{ bossPreviewText }}</span>
          <button v-if="activeRunCount" class="of-boss-stop-all" title="停止全部正在运行的任务" @click="officeStopAll().then(() => toast('已发出全部停止指令'))"><Icon name="stop" :size="12" /></button>
          <button class="of-boss-send" :disabled="dispatching || !prompt.trim()" title="下达任务（Enter）" @click="sendDispatch">{{ dispatching ? '下发中…' : '下达' }} <Icon name="arrow-up" :size="13" /></button>
        </div>
      </div>
    </div>


    <!-- 低频复杂编辑（协同单改计划/共享大脑/定时排班）：独立全屏不透明管理弹窗，不叠在 3D 或列表上 -->
    <Teleport to="body">
      <Transition name="of-modal">
        <div v-if="drawerOpen" class="of-admin-modal-mask" @mousedown.self="drawerOpen = false">
          <div class="of-admin-modal" role="dialog" aria-label="工作台管理窗口">
            <div class="of-admin-modal-head">
              <div class="of-admin-modal-tabs">
                <button type="button" :class="{ on: drawerTab === 'groups' }" @click="drawerTab = 'groups'">协同单管理 <em v-if="pendingGroupsCount">{{ pendingGroupsCount }}</em></button>
                <button type="button" :class="{ on: drawerTab === 'brain' }" @click="drawerTab = 'brain'">共享大脑</button>
                <button type="button" :class="{ on: drawerTab === 'routines' }" @click="drawerTab = 'routines'">定时排班</button>
              </div>
              <button type="button" class="of-admin-close" title="关闭管理窗口（Esc）" @click="drawerOpen = false">×</button>
            </div>
            <div class="of-admin-modal-body">
              <OfficeBoardDrawer
                :open="drawerOpen"
                :embedded="true"
                :tab="drawerTab"
                :tasks="tasks"
                :groups="groups"
                :characters="characters"
                :deliverables="deliverables"
                :active-group-id="activeGroupId"
                :routines="routines"
                :workspaces="meta.workspaces"
                :routines-enabled="settings.routinesEnabled !== false"
                :blackboard="blackboard"
                :auto-review="settings.autoReview === true"
                :peer-assist="settings.peerAssist !== false"
                @close="drawerOpen = false"
                @settings-updated="onRoutinesSettingsUpdated"
                @update:tab="(t) => { if (t === 'groups' || t === 'brain' || t === 'routines') drawerTab = t }"
                @open-deliverable="openDeliverable"
                @open-character="(id) => { drawerOpen = false; openCharInspector(id) }"
                @open-task="(t) => { drawerOpen = false; onStripSelect(t.characterId, t.id) }"
              />
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- 成员总览弹窗 -->
    <Teleport to="body">
      <div v-if="rosterModalOpen" class="of-roster-mask" @mousedown.self="rosterModalOpen = false">
        <div class="of-roster-modal">
          <div class="of-pop-head"><b>团队成员（{{ characters.length }}/8）</b><button class="of-mini-x" @click="rosterModalOpen = false">×</button></div>
          <div class="of-roster-grid">
            <div v-for="c in characters" :key="c.id" class="of-rm-card" :class="{ on: targetIds.includes(c.id) }" @click="onSelectChar(c.id); rosterModalOpen = false">
              <OfficeAvatarBadge :avatar="c.avatar" :size="44" />
              <div><b>{{ c.name }} <em v-if="c.isManager">主管</em></b><small>{{ c.role }} · {{ c.runtime?.pendingCard ? '等你处理' : (c.runtime?.activityText || '待命') }}</small></div>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 初次加载提示（超时会给出重试与返回入口，绝不锁死页面） -->
    <div v-if="loading || loadError" class="of-loading-mask">
      <div class="of-loading-card">
        <Icon name="office" :size="28" />
        <b>{{ loadError || '正在叫醒你的团队…' }}</b>
        <p v-if="loadError">{{ loadError }}</p>
        <div v-if="loadError" class="of-loading-btns">
          <button class="of-load-retry" @click="loadInitial">重试连接</button>
          <button class="of-load-back" @click="backToChat">返回对话</button>
        </div>
      </div>
    </div>

    <!-- 弹窗们 -->
    <OfficeMeetingModal
      :open="meetingModalOpen"
      :characters="characters"
      :default-host-id="settings.managerId"
      :meetings="meetings"
      @close="meetingModalOpen = false"
      @started="onMeetingStarted"
      @view-meeting="(id) => { activeMeetingId = id; meetingPanelOpen = true; inspectorOpen = false }"
    />

    <OfficeCharacterModal
      v-if="charModal.open"
      :mode="charModal.mode"
      :initial="charModal.initial"
      :default-desk="charModal.deskIndex"
      :initial-step="charModal.initialStep"
      :initial-look-tab="charModal.lookTab"
      :meta="meta"
      :existing="characters"
      @close="charModal.open = false"
      @saved="onSavedCharacter"
    />
    <OfficeArtifactModal
      v-if="artifactModal.open"
      :task-id="artifactModal.taskId"
      :index="artifactModal.index"
      :name="artifactModal.name"
      @close="artifactModal.open = false"
    />

    <!-- 团队设置弹窗 -->
    <Teleport to="body">
    <div v-if="teamModalOpen" class="oftm-mask" @mousedown.self="teamModalOpen = false">
      <div class="oftm-card">
        <div class="oftm-head"><b>团队与办公室设置</b><button @click="teamModalOpen = false"><Icon name="close" :size="15" /></button></div>
        <div class="oftm-body">
          <div class="oftm-field oftm-sop-sec">
            <span>一键组建专业团队（SOP 流程模板）</span>
            <small class="oftm-sop-lead">按成熟协作流程补齐团队角色、写入置顶团队公约到共享大脑，并默认开启质量审阅回环；不会覆盖你已有的同名成员。</small>
            <div class="oftm-sop-grid">
              <div v-for="p in SOP_PRESETS" :key="p.key" class="oftm-sop-card" :style="{ borderColor: presetApplying === p.key ? p.color : undefined }">
                <div class="oftm-sop-head">
                  <span class="oftm-sop-ico" :style="{ background: p.color + '22', color: p.color }"><Icon :name="p.icon" :size="15" /></span>
                  <b>{{ p.name }}</b>
                </div>
                <p>{{ p.desc }}</p>
                <div class="oftm-sop-roles">{{ p.roles }}</div>
                <button type="button" class="oftm-sop-btn" :disabled="!!presetApplying" :style="{ background: p.color }" @click="applySopPreset(p.key)">{{ presetApplying === p.key ? '正在组建…' : '一键组建 / 补齐' }}</button>
              </div>
            </div>
          </div>
          <label class="oftm-field"><span>办公室名称</span><input v-model="teamDraft.teamName" maxlength="40" /></label>
          <label class="oftm-field">
            <span>团队项目简报（注入每位开启该来源的角色上下文）</span>
            <textarea v-model="teamDraft.bulletin" rows="5" placeholder="写清团队共同目标、代码/审美规范、沟通约定与交付标准…" />
          </label>
          <div class="oftm-field">
            <span>跨成员最大并发执行数：<b>{{ teamDraft.concurrency }}</b></span>
            <input v-model.number="teamDraft.concurrency" type="range" min="1" max="8" class="oftm-range" />
            <small>同一位成员串行；不同成员最多并发此数（默认 6，可调至 8 加快多角色并行交付；模型 RPM 限流紧张时调小）。402 额度不足会自动停止。</small>
          </div>
          <div class="oftm-field">
            <span>做完直接看效果</span>
            <button type="button" class="oftm-toggle-pill" :class="{ on: autoPreviewResult }" @click="autoPreviewResult = !autoPreviewResult">{{ autoPreviewResult ? '✓ 任务完成后自动弹出成果预览（网页/结果报告/表格）' : '完成后自动弹出成果预览：已关闭' }}</button>
            <small>开启后：用指挥台单发一个任务做完时，直接弹出该任务的成果速览窗，可切换查看 HTML 实时效果、运行报告、CSV 表格和代码文件，无需翻收发台。</small>
          </div>
          <label class="oftm-field"><span>默认主管</span>
            <select v-model="teamDraft.managerId">
              <option v-for="c in characters" :key="c.id" :value="c.id">{{ c.name }} · {{ c.role }}</option>
            </select>
          </label>
          <div class="oftm-field oftm-recipe-sec">
            <span>角色与团队配方分享（可把自己捏的人分享或备份）</span>
            <div class="oftm-recipe-btns">
              <button type="button" class="oftm-recipe-btn" @click="exportWholeTeamRecipe"><Icon name="download" :size="12" /> 导出团队全部角色配方</button>
              <button type="button" class="oftm-recipe-btn" :disabled="recipeImporting" @click="recipeFileRef?.click()"><Icon name="upload" :size="12" /> {{ recipeImporting ? '导入中…' : '从 JSON 导入角色配方' }}</button>
            </div>
            <small>单个角色的配方可在「角色工坊编辑页」底部点「导出配方」获得。导入会自动分配空闲工位、避开重名，不会替换你现在的主管。</small>
            <input ref="recipeFileRef" type="file" accept=".json,application/json" style="display:none" @change="onRecipeFileChange" />
          </div>
        </div>
        <div class="oftm-foot">
          <button class="oftm-cancel" @click="teamModalOpen = false">取消</button>
          <button class="oftm-save" :disabled="teamSaving" @click="saveTeamSettings">{{ teamSaving ? '保存中…' : '保存设置' }}</button>
        </div>
      </div>
    </div>
    </Teleport>
  </div>
</template>

<style scoped>
.of-page button:focus { outline: none; }
.of-page button:focus-visible { outline: 2px solid rgba(var(--accent-rgb), 0.55); outline-offset: 2px; }

/* 完全复用宿主主题令牌：深/浅色与强调色自动跟随主程序 */
.of-page {
  flex: 1 1 0; height: 100%; min-height: 0; max-height: 100%; min-width: 0;
  display: flex; flex-direction: column;
  background: var(--bg); color: var(--txt); overflow: hidden;
  container-type: inline-size; container-name: ofpage;
  position: relative;
}

/* —— 顶栏（与宿主顶栏同级） —— */
.of-topbar {
  height: 50px; flex: none; display: flex; align-items: center; justify-content: space-between;
  gap: 12px; padding: 0 16px; background: var(--bg); border-bottom: 1px solid var(--line); overflow: visible;
}
.of-mv-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.of-back {
  display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 10px; border-radius: 8px; flex: none;
  border: 1px solid var(--line); background: var(--bg-soft); color: var(--txt); font-size: 12.5px; font-weight: 500; cursor: pointer; white-space: nowrap;
}
.of-back:hover { background: var(--surface); border-color: var(--line-strong); }
.of-live-note { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--txt-dim); white-space: nowrap; }
.of-conn { width: 6px; height: 6px; border-radius: 50%; background: var(--diff-add); display: inline-block; flex: none; }
.of-conn.off { background: var(--warn); }

.of-top-actions { display: flex; align-items: center; gap: 6px; flex: none; }
.of-stat.needs {
  display: inline-flex; align-items: center; gap: 6px; height: 29px; padding: 0 10px; border-radius: 8px;
  border: 1px solid transparent; background: transparent; color: var(--txt-dim); font-size: 12px; cursor: pointer; white-space: nowrap;
}
.of-stat.needs i { width: 6px; height: 6px; border-radius: 50%; }
.of-stat.needs.pulse { background: rgba(229, 192, 123, 0.13); color: var(--warn); font-weight: 600; }
.of-stat.needs.active, .of-stat.needs:hover { background: var(--surface); color: var(--txt); }

.of-mv-ghost-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 29px; padding: 0 10px;
  border-radius: 8px; border: 1px solid transparent; background: transparent; color: var(--txt-dim); font-size: 12px; cursor: pointer; white-space: nowrap;
}
.of-mv-ghost-btn:hover, .of-mv-ghost-btn.on { background: var(--surface); color: var(--txt); }
.of-mini-badge { font-style: normal; font-size: 10.5px; color: var(--accent-text, var(--accent)); background: rgba(var(--accent-rgb), 0.14); border-radius: 6px; padding: 0 5px; line-height: 16px; }
.of-icon-top { width: 29px; height: 29px; border-radius: 8px; border: 1px solid transparent; background: transparent; color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.of-icon-top:hover { background: var(--surface); color: var(--txt); }
.of-btn-primary {
  display: inline-flex; align-items: center; gap: 4px; height: 29px; padding: 0 12px;
  border-radius: 8px; border: none; background: var(--btn-bg); color: var(--btn-fg); font-size: 12px; font-weight: 600; cursor: pointer; white-space: nowrap;
}
.of-btn-primary:hover { opacity: 0.88; }

/* 顶栏弹层 */
.of-att-wrap, .of-more-anchor, .of-pop-anchor { position: relative; }
.of-more-anchor { display: flex; align-items: center; }
.of-att-pop {
  position: absolute; top: calc(100% + 8px); right: 0; z-index: 220;
  width: 348px; max-height: min(70vh, 560px); overflow-y: auto; padding: 10px; border-radius: 12px;
  background: var(--panel); border: 1px solid var(--line-strong); box-shadow: 0 18px 44px rgba(0,0,0,0.35); color: var(--txt);
}
.of-att-head { display: flex; align-items: baseline; justify-content: space-between; padding: 2px 4px 10px; }
.of-att-head b { font-size: 13px; }
.of-att-head span { font-size: 11px; color: var(--txt-faint); }
.of-att-empty { font-size: 12px; color: var(--txt-dim); padding: 14px 4px; line-height: 1.5; }
.of-att-card { border: 1px solid rgba(229, 192, 123, 0.28); background: rgba(229, 192, 123, 0.05); border-radius: 10px; padding: 9px; margin-bottom: 7px; }
.of-att-item-top { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.of-att-who { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.of-att-who b { font-size: 12px; }
.of-att-who small { font-size: 11px; color: var(--txt-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.of-att-more { font-size: 11px; color: var(--accent-text, var(--accent)); flex: none; }
.of-att-pre { margin: 8px 0 0; max-height: 80px; overflow: hidden; white-space: pre-wrap; word-break: break-all; font-size: 11px; color: var(--txt-dim); background: var(--bg); border-radius: 7px; padding: 6px 8px; }
.of-att-btns, .of-att-opts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.of-att-btns button, .of-att-opts button { height: 28px; padding: 0 10px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface-2); color: var(--txt); font-size: 12px; cursor: pointer; }
.of-att-btns button.primary { background: var(--btn-bg); border-color: var(--btn-bg); color: var(--btn-fg); font-weight: 600; }
.of-att-btns button.ghost, .of-att-opts button.ghost { color: var(--txt-dim); background: transparent; }
.of-att-btns button:disabled, .of-att-opts button:disabled { opacity: 0.5; }

.of-more-pop {
  position: absolute; top: calc(100% + 8px); right: 0; z-index: 230; width: 236px; padding: 6px;
  border-radius: 12px; background: var(--panel); border: 1px solid var(--line-strong); box-shadow: 0 16px 40px rgba(0,0,0,0.35);
}
.of-menu-item { width: 100%; display: flex; align-items: center; gap: 9px; padding: 8px 9px; border-radius: 8px; border: none; background: transparent; color: var(--txt); font-size: 12.5px; cursor: pointer; text-align: left; }
.of-menu-item:hover { background: var(--surface); }
.of-menu-item > span { flex: 1; min-width: 0; }
.of-menu-item .badge { font-style: normal; font-size: 11px; color: var(--txt-faint); }
.of-menu-item .badge.warn { color: var(--warn); font-weight: 600; }
.of-menu-item .badge.live { color: var(--warn); font-weight: 600; }
.of-menu-sep { height: 1px; background: var(--line); margin: 4px; }
.of-menu-cost { padding: 6px 10px 4px; font-size: 11px; color: var(--txt-faint); }
.of-menu-cost b { color: var(--txt-dim); font-weight: 600; }

.of-brief-pop { position: absolute; top: calc(100% + 8px); right: 0; z-index: 240; width: 320px; padding: 12px; border-radius: 12px; background: var(--panel); border: 1px solid var(--line-strong); box-shadow: 0 16px 40px rgba(0,0,0,0.35); color: var(--txt); }
.of-brief-desc { margin: 0 0 10px; font-size: 12px; color: var(--txt-dim); line-height: 1.6; }
.of-brief-pill { width: 100%; box-sizing: border-box; display: flex; align-items: center; gap: 6px; height: 32px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 12px; cursor: pointer; margin-bottom: 9px; }
.of-brief-pill.on { border-color: rgba(229,192,123,0.45); color: var(--warn); }
.of-brief-go { width: 100%; height: 33px; border: none; border-radius: 8px; background: var(--btn-bg); color: var(--btn-fg); font-size: 12px; font-weight: 600; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 6px; }
.of-brief-go:disabled { opacity: 0.45; }
.of-pop-head { display: flex; justify-content: space-between; align-items: center; font-size: 12.5px; padding: 2px 4px 8px; }
.of-mini-x { border: none; background: none; font-size: 17px; line-height: 1; color: var(--txt-dim); cursor: pointer; }

/* —— 主体布局 —— */
.of-body { flex: 1 1 auto; min-height: 0; display: flex; gap: 12px; padding: 12px 14px 14px; overflow: hidden; position: relative; background: var(--bg); }

/* 左：任务时间线面板 */
.of-run-panel {
  width: 352px; flex: none; min-height: 0; display: flex; flex-direction: column;
  background: var(--panel); border: 1px solid var(--line); border-radius: 12px; overflow: hidden;
}
.of-rp-head { padding: 11px 12px 10px; border-bottom: 1px solid var(--line); flex: none; display: flex; flex-direction: column; gap: 9px; }
.of-rp-title-row { display: flex; align-items: baseline; justify-content: space-between; }
.of-rp-title-row b { font-size: 13px; font-weight: 600; color: var(--txt); }
.of-rp-sub { font-size: 11px; color: var(--txt-faint); }
.of-rp-seg { display: flex; background: var(--bg-soft); border-radius: 8px; padding: 2px; gap: 2px; }
.of-rp-seg button { flex: 1; height: 24px; border: none; border-radius: 6px; background: transparent; color: var(--txt-dim); font-size: 11.5px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 4px; }
.of-rp-seg button.on { background: var(--surface-2); color: var(--txt); font-weight: 500; box-shadow: 0 1px 3px rgba(0,0,0,0.2); }
.of-rp-seg em { font-style: normal; font-size: 10px; color: var(--warn); font-weight: 700; }

.of-rp-members { display: flex; align-items: flex-start; gap: 3px; padding: 8px 9px; border-bottom: 1px solid var(--line); overflow-x: auto; scrollbar-width: none; flex: none; }
.of-rp-members::-webkit-scrollbar { display: none; }
.of-rp-mb { flex: none; width: 39px; display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 3px 2px; border-radius: 8px; border: 1px solid transparent; background: transparent; cursor: pointer; }
.of-rp-mb:hover { background: var(--surface); }
.of-rp-mb.on { background: var(--surface-2); border-color: rgba(var(--accent-rgb), 0.45); }
.of-rp-mb.att .of-rp-mb-av { box-shadow: 0 0 0 1.5px var(--warn); border-radius: 10px; }
.of-rp-mb-av { position: relative; display: inline-flex; border-radius: 10px; }
.of-rp-mb-av i { position: absolute; right: -1px; bottom: -1px; width: 7px; height: 7px; border-radius: 50%; border: 1.5px solid var(--panel); }
.of-rp-mb small { font-size: 10px; color: var(--txt-dim); max-width: 36px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.of-rp-mb.on small { color: var(--txt); }
.of-rp-add { width: 28px; height: 28px; border-radius: 9px; border: 1px dashed var(--line-strong); display: inline-flex; align-items: center; justify-content: center; color: var(--txt-faint); }
.of-rp-plan-bar { display: flex; align-items: center; gap: 7px; margin: 8px 10px 0; padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(229,192,123,0.28); background: rgba(229,192,123,0.08); color: var(--warn); font-size: 11.5px; cursor: pointer; flex: none; }
.of-rp-plan-bar span { flex: 1; text-align: left; color: var(--txt); }
.of-rp-plan-bar b { font-weight: 600; }

/* 时间线列表：Subagent/Task 式一行折叠 */
.of-tl { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 6px 8px; display: flex; flex-direction: column; gap: 2px; }
.of-tl-empty { display: flex; flex-direction: column; align-items: center; text-align: center; padding: 32px 12px; color: var(--txt); }
.of-tl-empty-avs { display: flex; gap: 6px; margin-bottom: 12px; opacity: 0.9; }
.of-tl-empty b { font-size: 13.5px; font-weight: 600; }
.of-tl-empty p { margin: 6px 0 14px; font-size: 11.5px; color: var(--txt-faint); line-height: 1.5; }
.of-tl-sugs { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; }
.of-tl-sugs button { padding: 5px 10px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11.5px; cursor: pointer; }
.of-tl-sugs button:hover { color: var(--txt); background: var(--surface-2); }

.of-tl-item { border-radius: 9px; border: 1px solid transparent; transition: background 0.12s; flex: none; }
.of-tl-item:hover { background: rgba(var(--w-rgb), 0.03); }
.of-tl-item.open { background: var(--bg-soft); border-color: var(--line); margin-bottom: 4px; }
.of-tl-row { display: flex; align-items: flex-start; gap: 8px; padding: 8px 8px 7px; cursor: pointer; }
.of-tl-node { width: 18px; height: 18px; flex: none; margin-top: 1px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; }
.of-tl-node.st-done { background: rgba(63, 185, 80, 0.14); color: var(--diff-add); }
.of-tl-node.st-failed { background: rgba(var(--danger-rgb), 0.15); color: var(--danger); }
.of-tl-node.st-running { background: rgba(var(--accent-rgb), 0.12); }
.of-tl-node.st-queued, .of-tl-node.st-stopped, .of-tl-node.st-skipped { background: rgba(var(--w-rgb), 0.06); color: var(--txt-faint); }
.of-tl-dot { width: 4px; height: 4px; border-radius: 50%; background: currentColor; }
.of-tl-spin { width: 10px; height: 10px; border-radius: 50%; border: 1.8px solid rgba(var(--accent-rgb), 0.25); border-top-color: var(--accent); animation: of-spin 0.8s linear infinite; }
@keyframes of-spin { to { transform: rotate(360deg); } }
.of-tl-main { flex: 1; min-width: 0; }
.of-tl-line1 { display: flex; align-items: center; gap: 6px; min-width: 0; }
.of-tl-line1 b { font-size: 12.5px; font-weight: 600; color: var(--txt); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.of-tl-kind { font-style: normal; font-size: 10px; padding: 0 4px; border-radius: 4px; background: rgba(var(--accent-rgb), 0.14); color: var(--accent-text, var(--accent)); flex: none; }
.of-tl-dur { font-size: 10.5px; color: var(--txt-faint); font-variant-numeric: tabular-nums; flex: none; }
.of-tl-chev { color: var(--txt-faint); flex: none; transition: transform 0.15s; }
.of-tl-item.open .of-tl-chev { transform: rotate(180deg); }
.of-tl-line2 { display: flex; align-items: center; gap: 5px; margin-top: 3px; min-width: 0; font-size: 11px; color: var(--txt-faint); }
.of-tl-line2 .who { color: var(--txt-dim); flex: none; }
.of-tl-line2 .sep { flex: none; opacity: 0.6; }
.of-tl-line2 .sum { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }

.of-tl-detail { margin: 0 8px 8px 34px; padding: 8px 9px; border-radius: 8px; background: var(--bg); border: 1px solid var(--line); }
.of-tl-err { font-size: 11.5px; color: var(--danger-soft, var(--danger)); line-height: 1.5; margin-bottom: 6px; word-break: break-word; }
.of-tl-steps { display: flex; flex-direction: column; gap: 4px; margin-bottom: 6px; }
.of-tl-step { display: flex; align-items: flex-start; gap: 6px; font-size: 11px; color: var(--txt-dim); line-height: 1.45; }
.of-tl-step > span { color: var(--diff-add); flex: none; font-size: 10px; margin-top: 1px; }
.of-tl-step > span.bad { color: var(--danger); }
.of-tl-step p { margin: 0; word-break: break-word; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.of-tl-report { margin: 4px 0 6px; font-size: 11.5px; line-height: 1.55; color: var(--txt-dim); white-space: pre-wrap; word-break: break-word; max-height: 150px; overflow-y: auto; }
.of-tl-live { font-size: 11px; color: var(--accent-text, var(--accent)); line-height: 1.5; margin-bottom: 6px; }
.of-tl-inline-att { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 8px; border-radius: 7px; background: rgba(229,192,123,0.1); color: var(--warn); font-size: 11.5px; margin-bottom: 7px; }
.of-tl-inline-att div { display: flex; gap: 5px; }
.of-tl-inline-att button { padding: 3px 9px; border-radius: 6px; font-size: 11px; font-weight: 600; cursor: pointer; border: 1px solid var(--line); background: var(--surface); color: var(--txt); }
.of-tl-inline-att button.ok { background: var(--btn-bg); color: var(--btn-fg); border-color: var(--btn-bg); }
.of-tl-actions { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
.of-tl-actions button { height: 24px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11px; cursor: pointer; }
.of-tl-actions button:hover { color: var(--txt); background: var(--surface-2); }
.of-tl-actions button.hl { color: var(--accent-text, var(--accent)); border-color: rgba(var(--accent-rgb), 0.3); }
.of-tl-actions button.danger { color: var(--danger); }

.of-rp-att-hint { margin: 0 10px 8px; height: 28px; flex: none; display: flex; align-items: center; gap: 6px; padding: 0 10px; border-radius: 8px; border: 1px solid rgba(229,192,123,0.25); background: rgba(229,192,123,0.07); color: var(--warn); font-size: 11px; cursor: pointer; }
.of-rp-att-hint i { width: 6px; height: 6px; border-radius: 50%; background: var(--warn); flex: none; }

/* 指挥台输入卡（宿主 Composer 表面令牌） */
.of-mv-composer { padding: 0 10px 10px; flex: none; position: relative; }
.of-mv-input-card { border-radius: 12px; border: 1px solid var(--line-strong); background: var(--surface); padding: 8px 10px; transition: border-color 0.15s; }
.of-mv-input-card:focus-within { border-color: rgba(var(--accent-rgb), 0.6); }
.of-mv-target-row { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; padding-bottom: 4px; }
.of-mv-tchip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 999px; background: var(--surface-2); color: var(--txt); font-size: 11.5px; }
.of-mv-tchip button { border: none; background: none; color: var(--txt-faint); cursor: pointer; padding: 0 1px; font-size: 13px; }
.of-mv-clear-t { border: none; background: none; color: var(--txt-faint); font-size: 11px; cursor: pointer; }
.of-mv-ta-wrap { position: relative; }
.of-mv-ta-wrap textarea { width: 100%; box-sizing: border-box; border: none; background: transparent; resize: none; min-height: 44px; max-height: 130px; padding: 2px; outline: none; font-size: 13px; line-height: 1.5; font-family: inherit; color: var(--txt); }
.of-mv-ta-wrap textarea::placeholder { color: var(--txt-faint); }
.of-mv-composer-bar { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-top: 5px; }
.of-mv-cb-left { display: flex; align-items: center; gap: 4px; min-width: 0; }
.of-mv-mini-btn { display: inline-flex; align-items: center; gap: 3px; height: 26px; padding: 0 8px; border-radius: 7px; border: none; background: transparent; color: var(--txt-dim); font-size: 11.5px; cursor: pointer; white-space: nowrap; }
.of-mv-mini-btn:hover, .of-mv-mini-btn.on { background: var(--surface-2); color: var(--txt); }
.of-mv-mode-select { height: 26px; border: none; background: transparent; color: var(--txt-dim); font-size: 11.5px; cursor: pointer; outline: none; border-radius: 7px; padding: 0 4px; }
.of-mv-mode-select:hover { background: var(--surface-2); color: var(--txt); }
.of-mv-mode-select option { background: var(--panel); color: var(--txt); }
.of-mv-cb-right { display: flex; align-items: center; gap: 6px; flex: none; }
.of-mv-send { width: 30px; height: 30px; border-radius: 50%; border: none; background: var(--btn-bg); color: var(--btn-fg); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.of-mv-send:disabled { opacity: 0.3; cursor: default; }
.of-mv-stop-btn { width: 28px; height: 28px; border-radius: 50%; border: 1px solid rgba(var(--danger-rgb), 0.35); background: rgba(var(--danger-rgb), 0.12); color: var(--danger); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }

/* 右侧办公室舞台 */
.of-stage-col { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; position: relative; }
.of-mv-stage-head { position: relative; height: 38px; flex: none; display: flex; align-items: center; justify-content: space-between; padding: 0 4px; }
.of-mv-title-wrap h1 { margin: 0; font-size: 14px; font-weight: 600; letter-spacing: 0.2px; color: var(--txt); }
.of-mv-stats { display: flex; align-items: center; gap: 14px; font-size: 11.5px; color: var(--txt-faint); }
.of-mv-stats b { color: var(--txt); font-weight: 600; margin-left: 4px; font-variant-numeric: tabular-nums; }
.of-mv-plan-tip { position: absolute; left: 50%; transform: translateX(-50%); height: 26px; padding: 0 10px; border-radius: 999px; border: 1px solid rgba(229,192,123,0.35); background: rgba(229,192,123,0.1); color: var(--warn); font-size: 11px; cursor: pointer; white-space: nowrap; }

.of-scene-area { position: relative; flex: 1 1 auto; min-height: 220px; min-width: 0; display: flex; overflow: hidden; }
.of-scene-box { position: relative; flex: 1 1 auto; min-height: 220px; min-width: 0; display: flex; overflow: hidden; border-radius: 12px; border: 1px solid var(--line); background: var(--bg); }
.of-sel-bar { position: absolute; left: 10px; bottom: 10px; z-index: 6; display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 11px; background: var(--panel); border: 1px solid var(--line-strong); box-shadow: 0 8px 24px rgba(0,0,0,0.3); color: var(--txt); }
.of-sel-txt { display: flex; flex-direction: column; min-width: 0; max-width: 120px; margin-right: 4px; }
.of-sel-txt b { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.of-sel-txt small { font-size: 10.5px; color: var(--txt-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.of-sel-bar button { height: 26px; padding: 0 9px; border-radius: 7px; border: none; background: var(--surface-2); color: var(--txt); font-size: 11.5px; cursor: pointer; white-space: nowrap; }
.of-sel-bar button:hover { background: var(--surface-3); }
.of-sel-bar .of-sel-av { padding: 0; background: transparent; border: none; display: inline-flex; border-radius: 10px; }
.of-sel-bar .of-sel-av:hover { background: var(--surface); }
.of-sel-bar .of-sel-face { background: var(--accent); color: #fff; font-weight: 600; }
.of-sel-bar .of-sel-face:hover { background: var(--accent); opacity: 0.9; }

.of-face-head-right { margin-left: auto; position: relative; display: inline-flex; align-items: center; gap: 10px; z-index: 30; }
.of-face-tip { font-size: 10.5px; color: var(--txt-faint, var(--txt-dim)); white-space: nowrap; }
.of-face-entry-btn {
  display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 10px;
  border-radius: 7px; border: 1px solid rgba(var(--accent-rgb), 0.35);
  background: rgba(var(--accent-rgb), 0.09); color: var(--accent); font-size: 11px; font-weight: 600; cursor: pointer; white-space: nowrap;
}
.of-face-entry-btn:hover, .of-face-entry-btn.on { background: rgba(var(--accent-rgb), 0.18); }
.of-face-pop {
  position: absolute; top: calc(100% + 6px); right: 0; z-index: 250; width: 232px; max-height: 340px; overflow-y: auto;
  padding: 6px; border-radius: 12px; background: var(--panel); border: 1px solid var(--line-strong);
  box-shadow: 0 16px 40px rgba(0,0,0,0.32);
}
.of-face-pop-head { padding: 4px 8px 6px; font-size: 11px; color: var(--txt-dim); font-weight: 600; }
.of-face-item { width: 100%; display: flex; align-items: center; gap: 9px; padding: 6px 8px; border: none; border-radius: 8px; background: transparent; color: var(--txt); text-align: left; cursor: pointer; }
.of-face-item:hover { background: var(--surface); }
.of-face-item div { display: flex; flex-direction: column; min-width: 0; }
.of-face-item b { font-size: 12px; }
.of-face-item small { font-size: 10.5px; color: var(--txt-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.of-face-new { width: 100%; display: flex; align-items: center; justify-content: center; gap: 5px; margin-top: 4px; padding: 7px; border-radius: 8px; border: 1px dashed var(--line-strong); background: transparent; color: var(--accent); font-size: 11.5px; cursor: pointer; }

.of-board-overlay { position: absolute; inset: 6px; z-index: 25; height: auto; display: flex; }
.of-board-overlay :deep(.obd-root) { flex: 1 1 auto; width: 100%; height: 100% !important; max-height: 100%; margin: 0 !important; background: var(--panel); box-shadow: 0 18px 44px rgba(0,0,0,0.4); border-radius: 14px; border: 1px solid var(--line-strong); }
.of-board-overlay :deep(.obd-col) { background: var(--bg) !important; }

.of-detail-dock { position: relative; z-index: 8; width: 340px; flex: none; min-height: 0; border-radius: 12px; overflow: hidden; border: 1px solid var(--line); background: var(--panel); }

/* 成员总览弹窗 */
.of-roster-mask { position: fixed; inset: 0; z-index: 2900; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; }
.of-roster-modal { width: min(600px, 92vw); max-height: 80vh; overflow-y: auto; border-radius: 14px; background: var(--panel); color: var(--txt); border: 1px solid var(--line-strong); padding: 14px 16px; }
.of-roster-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 6px; }
.of-rm-card { display: flex; align-items: center; gap: 9px; padding: 9px 10px; border-radius: 10px; border: 1px solid var(--line); background: var(--bg-soft); cursor: pointer; }
.of-rm-card:hover, .of-rm-card.on { background: var(--surface); }
.of-rm-card > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.of-rm-card b { font-size: 12.5px; }
.of-rm-card b em { font-style: normal; font-size: 10px; color: var(--warn); margin-left: 4px; }
.of-rm-card small { font-size: 11px; color: var(--txt-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* 下拉与选项弹层 */
.of-pop { position: absolute; bottom: calc(100% + 8px); left: 0; z-index: 120; border-radius: 11px; background: var(--panel); border: 1px solid var(--line-strong); box-shadow: 0 14px 36px rgba(0,0,0,0.38); padding: 8px; color: var(--txt); }
.pick-pop { width: 286px; }
.of-mini-link { border: none; background: none; color: var(--accent-text, var(--accent)); font-size: 11.5px; cursor: pointer; margin-left: 8px; }
.of-pick-list { max-height: 240px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.of-pick-item { display: flex; align-items: center; gap: 8px; padding: 6px; border-radius: 8px; border: 1px solid transparent; background: transparent; color: var(--txt); cursor: pointer; text-align: left; }
.of-pick-item.on { background: rgba(var(--accent-rgb), 0.12); border-color: rgba(var(--accent-rgb), 0.3); }
.of-pick-item div { flex: 1; display: flex; flex-direction: column; min-width: 0; }
.of-pick-item b { font-size: 12px; }
.of-pick-item small { font-size: 11px; color: var(--txt-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.of-check { color: var(--accent); font-weight: 700; font-size: 12px; width: 16px; text-align: center; }
.of-dept-quick { padding: 7px 4px 2px; border-top: 1px solid var(--line); margin-top: 5px; }
.of-dept-quick-cap { font-size: 11px; color: var(--txt-faint); margin-bottom: 5px; }
.of-dept-quick-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.of-dept-quick-chips button { padding: 3px 8px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11px; cursor: pointer; }
.of-dept-quick-chips button.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.14); color: var(--accent-text, var(--accent)); }

.of-pop.of-opt-pop { width: 304px; padding: 11px; left: auto; right: 0; bottom: calc(100% + 10px); }
.of-opt-title { font-size: 12.5px; font-weight: 600; margin-bottom: 8px; }
.of-opt-row { display: flex; align-items: center; gap: 8px; padding: 7px 9px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); font-size: 12px; cursor: pointer; margin-bottom: 6px; }
.of-opt-row.on { border-color: rgba(var(--accent-rgb), 0.45); color: var(--accent-text, var(--accent)); }
.of-opt-row input { accent-color: var(--accent); margin: 0; }
.of-opt-ws { margin-top: 8px; }
.of-opt-ws > span { display: block; font-size: 11px; color: var(--txt-faint); margin-bottom: 4px; }
.of-opt-ws-ctrl { display: flex; gap: 6px; align-items: center; }
.of-ws-select { flex: 1; min-width: 0; padding: 6px 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 12px; outline: none; }
.of-ws-bind { width: 30px; height: 30px; flex: none; border-radius: 7px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.of-opt-ctx { margin-top: 8px; }
.of-ctx-pill { width: 100%; display: inline-flex; align-items: center; gap: 5px; padding: 6px 9px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11px; cursor: pointer; text-align: left; }
.of-ctx-inline { margin-top: 7px; }
.of-ctxp-meta { font-size: 11px; color: var(--txt-dim); line-height: 1.6; padding: 2px 2px 6px; }
.of-ctxp-row { padding: 4px 2px; }
.of-ctxp-row > div:first-child { display: flex; justify-content: space-between; font-size: 11px; }
.of-ctxp-row b { color: var(--accent-text, var(--accent)); font-weight: 600; font-size: 11px; }
.of-ctxp-row .bar { height: 4px; background: var(--surface-2); border-radius: 4px; overflow: hidden; margin-top: 4px; }
.of-ctxp-row .bar i { display: block; height: 100%; background: var(--accent); border-radius: 4px; }

.of-mention-pop { position: absolute; left: 0; bottom: calc(100% + 8px); z-index: 140; width: 256px; padding: 4px; border-radius: 10px; background: var(--panel); border: 1px solid var(--line-strong); box-shadow: 0 12px 30px rgba(0,0,0,0.35); }
.of-mention-pop button { width: 100%; display: flex; align-items: center; gap: 8px; padding: 6px 7px; border: none; border-radius: 7px; background: transparent; color: var(--txt); cursor: pointer; text-align: left; }
.of-mention-pop button:hover { background: var(--surface); }
.of-mention-pop b { font-size: 12px; }
.of-mention-pop small { color: var(--txt-faint); font-size: 11px; margin-left: auto; }

/* 加载与团队设置 */
.of-loading-mask { position: absolute; inset: 0; z-index: 500; background: rgba(var(--w-rgb), 0.05); display: flex; align-items: center; justify-content: center; }
.of-loading-card { display: flex; flex-direction: column; align-items: center; gap: 11px; max-width: 420px; padding: 22px 26px; border-radius: 14px; background: var(--panel); color: var(--txt); border: 1px solid var(--line-strong); text-align: center; }
.of-loading-card b { font-size: 13.5px; }
.of-loading-card p { font-size: 12px; color: var(--txt-dim); margin: 0; line-height: 1.5; }
.of-loading-btns { display: flex; gap: 8px; margin-top: 4px; }
.of-load-retry { padding: 7px 15px; border-radius: 8px; border: none; background: var(--btn-bg); color: var(--btn-fg); font-size: 12px; font-weight: 600; cursor: pointer; }
.of-load-back { padding: 7px 15px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 12px; cursor: pointer; }

.oftm-mask { position: fixed; inset: 0; z-index: 3000; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; }
.oftm-card { width: min(560px, 92vw); max-height: min(90vh, 820px); border-radius: 14px; background: var(--panel); border: 1px solid var(--line-strong); color: var(--txt); overflow: hidden; display: flex; flex-direction: column; box-shadow: 0 24px 60px rgba(0,0,0,0.4); }
.oftm-head { display: flex; justify-content: space-between; align-items: center; padding: 13px 16px; border-bottom: 1px solid var(--line); font-size: 14px; flex: none; }
.oftm-head button { border: none; background: none; color: var(--txt-dim); cursor: pointer; }
.oftm-body { padding: 14px 16px; overflow-y: auto; }
.oftm-field { display: block; margin-bottom: 12px; }
.oftm-field > span { display: block; font-size: 12px; font-weight: 600; color: var(--txt-dim); margin-bottom: 6px; }
.oftm-field input:not([type='range']), .oftm-field textarea, .oftm-field select { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg-soft); color: var(--txt); font-size: 12.5px; font-family: inherit; }
.oftm-field small { display: block; font-size: 11px; color: var(--txt-faint); margin-top: 5px; line-height: 1.5; }
.oftm-toggle-pill { padding: 8px 11px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg-soft); color: var(--txt); font-size: 12px; cursor: pointer; text-align: left; }
.oftm-toggle-pill.on { border-color: rgba(var(--accent-rgb), 0.45); background: rgba(var(--accent-rgb), 0.12); color: var(--accent-text, var(--accent)); }
.oftm-range { width: 100%; accent-color: var(--accent); }
.oftm-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 11px 16px; border-top: 1px solid var(--line); flex: none; }
.oftm-cancel, .oftm-save { padding: 7px 14px; border-radius: 8px; border: 1px solid var(--line); font-size: 12px; cursor: pointer; }
.oftm-cancel { background: var(--surface); color: var(--txt-dim); }
.oftm-save { background: var(--btn-bg); color: var(--btn-fg); border-color: var(--btn-bg); font-weight: 600; }
.oftm-recipe-sec { border-top: 1px solid var(--line); padding-top: 11px; }
.oftm-recipe-btns { display: flex; gap: 7px; margin: 6px 0; flex-wrap: wrap; }
.oftm-recipe-btn { display: inline-flex; align-items: center; gap: 5px; height: 29px; padding: 0 10px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; cursor: pointer; }
.oftm-sop-sec { background: var(--bg-soft); border: 1px solid var(--line); border-radius: 10px; padding: 11px; }
.oftm-sop-lead { display: block; font-size: 11px; color: var(--txt-dim); line-height: 1.5; margin: 4px 0 8px; }
.oftm-sop-grid { display: flex; flex-direction: column; gap: 7px; }
.oftm-sop-card { border: 1px solid var(--line); border-radius: 10px; padding: 9px 10px; background: var(--surface); }
.oftm-sop-head { display: flex; align-items: center; gap: 7px; }
.oftm-sop-head b { font-size: 12.5px; }
.oftm-sop-ico { width: 24px; height: 24px; border-radius: 7px; display: inline-flex; align-items: center; justify-content: center; }
.oftm-sop-card p { margin: 4px 0; font-size: 11.5px; color: var(--txt-dim); line-height: 1.5; }
.oftm-sop-roles { font-size: 11px; color: var(--txt-dim); margin-bottom: 7px; }
.oftm-sop-btn { height: 28px; padding: 0 12px; border: none; border-radius: 7px; color: #fff; font-size: 11.5px; font-weight: 600; cursor: pointer; }
.oftm-sop-btn:disabled { opacity: 0.5; }

/* 中性半透明细滚动条（深/浅主题均自然） */
.of-page ::-webkit-scrollbar { width: 6px; height: 6px; }
.of-page ::-webkit-scrollbar-track { background: transparent; }
.of-page ::-webkit-scrollbar-thumb { background: rgba(var(--w-rgb), 0.16); border-radius: 6px; }
.of-page ::-webkit-scrollbar-thumb:hover { background: rgba(var(--w-rgb), 0.28); }

@container ofpage (max-width: 1180px) {
  .of-run-panel { width: 320px; }
  .of-mv-stats { gap: 10px; }
  .of-live-note { display: none; }
}
@container ofpage (max-width: 900px) {
  .of-mv-stats { display: none; }
  .of-run-panel { width: 290px; }
  .of-detail-dock { position: absolute; right: 10px; top: 10px; bottom: 10px; width: min(340px, calc(100% - 40px)); z-index: 40; box-shadow: 0 16px 40px rgba(0,0,0,0.45); }
}


/* —— 原生通栏三栏（无悬浮卡片缝隙、可拖宽） —— */
.of-body { padding: 0 !important; gap: 0 !important; background: var(--bg-soft); }
.of-col { min-height: 0; display: flex; flex-direction: column; background: var(--bg-soft); overflow: hidden; flex: none; }
.of-col-left { border-right: none; }
.of-col-right { border-left: none; }
.of-col-right :deep(.oi-panel) { background: var(--bg-soft); }
.of-split { width: 5px; flex: none; cursor: col-resize; background: var(--line); transition: background 0.15s; position: relative; z-index: 30; }
.of-split:hover, .of-body.is-resizing .of-split { background: var(--accent); }
.of-body.is-resizing { cursor: col-resize; user-select: none; }
.of-body.is-resizing :deep(canvas) { pointer-events: none; }

.of-col-tabs { height: 40px; flex: none; display: flex; align-items: stretch; gap: 2px; padding: 0 10px; border-bottom: 1px solid var(--line); background: var(--bg-soft); }
.of-col-tabs > button:not(.of-clear-btn) { position: relative; display: inline-flex; align-items: center; gap: 5px; padding: 0 10px; border: none; background: transparent; color: var(--txt-dim); font-size: 12.5px; cursor: pointer; }
.of-col-tabs > button.on { color: var(--txt); font-weight: 600; }
.of-col-tabs > button.on::after { content: ''; position: absolute; left: 8px; right: 8px; bottom: -1px; height: 2px; background: var(--accent); border-radius: 2px; }
.of-col-tabs .cnt { font-style: normal; font-size: 10.5px; background: var(--surface); color: var(--txt-dim); padding: 0 5px; border-radius: 6px; }
.of-col-tabs-r { margin-left: auto; display: flex; align-items: center; }
.of-clear-btn { height: 24px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--line); background: transparent; color: var(--txt-faint); font-size: 11px; cursor: pointer; }
.of-clear-btn:hover { color: var(--txt); background: var(--surface); }
.of-clear-btn.warn { color: var(--danger); border-color: rgba(var(--danger-rgb), 0.45); background: rgba(var(--danger-rgb), 0.1); }

/* 群聊流 */
.of-chat-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 12px 11px; display: flex; flex-direction: column; gap: 12px; background: var(--bg-soft); }
.of-gc-row { display: flex; align-items: flex-start; gap: 8px; }
.of-gc-row.user { flex-direction: column; align-items: flex-end; gap: 2px; }
.of-gc-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.of-gc-head { display: flex; align-items: center; gap: 7px; min-height: 20px; }
.of-gc-head b { font-size: 12px; font-weight: 600; color: var(--txt-dim); }
.of-gc-st { font-size: 10.5px; color: var(--txt-faint); }
.of-gc-st.run { color: var(--accent-text, var(--accent)); }
.of-gc-st.err { color: var(--danger); }
.of-gc-bubble { max-width: 88%; padding: 8px 11px; border-radius: 12px; background: var(--surface); border: 1px solid var(--line); color: var(--txt); font-size: 12.5px; line-height: 1.6; word-break: break-word; }
.of-gc-bubble.user { background: rgba(var(--accent-rgb), 0.14); border-color: rgba(var(--accent-rgb), 0.2); }
.of-gc-bubble.md { white-space: normal; }
.of-gc-bubble.md :deep(h1), .of-gc-bubble.md :deep(h2), .of-gc-bubble.md :deep(h3), .of-gc-bubble.md :deep(h4) { font-size: 13px !important; font-weight: 700 !important; margin: 7px 0 4px !important; line-height: 1.4 !important; }
.of-gc-bubble.md :deep(h1:first-child), .of-gc-bubble.md :deep(h2:first-child), .of-gc-bubble.md :deep(p:first-child) { margin-top: 0 !important; }
.of-gc-bubble.md :deep(p) { margin: 0 0 6px; }
.of-gc-bubble.md :deep(p:last-child) { margin-bottom: 0; }
.of-gc-bubble.md :deep(ul), .of-gc-bubble.md :deep(ol) { margin: 4px 0; padding-left: 17px; }
.of-gc-bubble.md :deep(li) { margin: 2px 0; }
.of-gc-bubble.md :deep(pre) { font-size: 11px; max-height: 180px; overflow: auto; background: var(--code-bg, rgba(0,0,0,0.22)); border-radius: 7px; padding: 7px 9px; margin: 6px 0; white-space: pre; }
.of-gc-bubble.md :deep(code) { font-size: 11.5px; }
.of-gc-bubble.md :deep(table) { display: block; max-width: 100%; overflow-x: auto; font-size: 11px; border-collapse: collapse; }
.of-gc-bubble.md :deep(th), .of-gc-bubble.md :deep(td) { border: 1px solid var(--line); padding: 3px 6px; }
.of-gc-bubble.md.clamp { max-height: 170px; overflow: hidden; position: relative; }
.of-gc-bubble.md.clamp::after { content: ''; position: absolute; left: 0; right: 0; bottom: 0; height: 34px; background: linear-gradient(transparent, var(--surface)); pointer-events: none; }
.of-gc-foot { display: flex; align-items: center; gap: 10px; padding: 0 2px; }
.of-gc-more { border: none; background: none; padding: 0; color: var(--txt-faint); font-size: 11px; cursor: pointer; }
.of-gc-more:hover { color: var(--txt); }
.of-gc-more.hl { color: var(--accent-text, var(--accent)); }
.of-gc-att-card { padding: 9px 10px; border-radius: 11px; border: 1px solid rgba(229,192,123,0.3); background: rgba(229,192,123,0.08); }
.of-gc-att-title { display: flex; align-items: baseline; gap: 8px; }
.of-gc-att-title b { font-size: 12px; color: var(--txt); }
.of-gc-att-title span { font-size: 11px; color: var(--warn); }
.of-gc-att-card p { margin: 5px 0 8px; font-size: 11.5px; color: var(--txt-dim); word-break: break-all; }
.of-gc-att-btns { display: flex; gap: 6px; }
.of-gc-att-btns button { height: 27px; padding: 0 12px; border-radius: 7px; font-size: 11.5px; font-weight: 600; cursor: pointer; border: 1px solid var(--line); background: var(--surface); color: var(--txt); }
.of-gc-att-btns button.ok { background: var(--btn-bg); color: var(--btn-fg); border-color: var(--btn-bg); }

/* 任务删除按钮 */
.of-task-filter-row { padding: 8px 10px 6px; border-bottom: 1px solid var(--line); flex: none; background: var(--bg-soft); }
.of-tl { background: var(--bg-soft); }
.of-tl-row { position: relative; }
.of-tl-del { flex: none; width: 18px; height: 18px; padding: 0; border: none; border-radius: 5px; background: transparent; color: var(--txt-faint); font-size: 14px; line-height: 1; cursor: pointer; opacity: 0; display: inline-flex; align-items: center; justify-content: center; }
.of-tl-row:hover .of-tl-del, .of-tl-del.sure { opacity: 1; }
.of-tl-del:hover { background: rgba(var(--danger-rgb), 0.14); color: var(--danger); }
.of-tl-del.sure { width: auto; padding: 0 5px; font-size: 10px; color: #fff; background: var(--danger); font-weight: 600; }
.of-tl-actions button.del { color: var(--danger); }

/* 底部输入条（贴边栏原生样式） */
.of-left-composer { flex: none; padding: 8px 10px 10px; border-top: 1px solid var(--line); background: var(--bg-soft); position: relative; }
.of-left-comp-card { border-radius: 11px; border: 1px solid var(--line-strong); background: var(--surface); padding: 7px 9px; }
.of-left-comp-card:focus-within { border-color: rgba(var(--accent-rgb), 0.55); }
.of-left-comp-card .of-mv-input-card { border: none; padding: 0; background: transparent; }

/* 舞台通栏 */
.of-stage-col { background: var(--bg); padding: 6px 8px 8px; }
.of-mv-stage-head { height: 30px !important; padding: 0 4px !important; }
.of-mv-title-wrap h1 { font-size: 12.5px !important; font-weight: 600 !important; color: var(--txt-dim) !important; }

/* —— 严格对齐 chatcn Agents window / Task / Fleet：平铺行 + 分组小标题 + 纯文字状态 —— */
.of-agents-bar .of-rp-seg { width: 204px; flex: none; }
.of-agents-bar .of-rp-seg button { flex: 1 1 0; white-space: nowrap; min-width: 0; }
.of-agents-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px 8px; border-bottom: 1px solid var(--line); background: var(--bg-soft); flex: none; }
.of-agents-hint { font-size: 11.5px; color: var(--txt-faint); }
.of-rp-seg { flex: none; display: flex; background: rgba(var(--w-rgb), 0.05); border-radius: 8px; padding: 2px; gap: 1px; }
.of-rp-seg button { height: 22px; padding: 0 9px; font-size: 11.5px; color: var(--txt-dim); }
.of-rp-seg button.on { background: rgba(var(--w-rgb), 0.11); color: var(--txt); box-shadow: none; }
.of-rp-seg em { font-size: 10px; color: var(--warn); }

.of-agents-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; background: var(--bg-soft); padding-bottom: 8px; }
.of-agents-empty { padding: 28px 16px; text-align: center; font-size: 12px; color: var(--txt-faint); }
.of-ag-sec { padding-top: 2px; }
.of-ag-sec:not(.first) { border-top: 1px solid var(--line); margin-top: 6px; }
.of-ag-sec-head { display: flex; align-items: center; justify-content: space-between; padding: 9px 13px 5px; font-size: 11.5px; color: var(--txt-dim); font-weight: 500; }
.of-ag-sec-head em { font-style: normal; font-size: 11px; color: var(--txt-faint); font-variant-numeric: tabular-nums; }

.of-ag-row-wrap { border-left: 2px solid transparent; }
.of-ag-row-wrap.open { background: rgba(var(--w-rgb), 0.028); }
.of-ag-row { position: relative; display: flex; align-items: flex-start; gap: 9px; padding: 8px 10px 8px 12px; cursor: pointer; }
.of-ag-row:hover { background: rgba(var(--w-rgb), 0.035); }
.of-ag-row-wrap.open .of-ag-row { background: transparent; }
.of-ag-ico { width: 16px; height: 18px; flex: none; display: inline-flex; align-items: center; justify-content: center; margin-top: 1px; color: var(--txt-faint); }
.of-ag-ico.st-done { color: var(--diff-add); }
.of-ag-ico.st-failed { color: var(--danger); }
.of-ag-ico.st-running { color: var(--accent); }
.of-ring-spin { width: 13px; height: 13px; border-radius: 50%; border: 1.8px solid rgba(var(--accent-rgb), 0.22); border-top-color: var(--accent); animation: of-spin 0.75s linear infinite; display: block; }
.of-ag-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.of-ag-line1 { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.of-ag-line1 .title { font-size: 12.5px; font-weight: 600; color: var(--txt); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 0 1 auto; }
.of-ag-line1 .mono { font-family: var(--font-mono, ui-monospace, monospace); font-size: 10.5px; color: var(--txt-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: none; max-width: 92px; }
.of-ag-line2 { font-size: 11px; color: var(--txt-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.of-ag-right { flex: none; display: flex; align-items: center; gap: 7px; margin-top: 1px; position: relative; min-width: 34px; justify-content: flex-end; }
.of-ag-meta { font-size: 11px; color: var(--txt-faint); font-variant-numeric: tabular-nums; font-family: var(--font-mono, ui-monospace, monospace); }
.of-ag-meta.warn { color: var(--warn); font-family: inherit; font-size: 11px; font-weight: 600; }
.of-ag-meta.err { color: var(--danger); font-family: inherit; font-size: 11.5px; }
.of-ag-chev { color: var(--txt-faint); transition: transform 0.15s; }
.of-ag-row-wrap.open .of-ag-chev { transform: rotate(180deg); }
.of-ag-del { position: absolute; right: 18px; top: -3px; height: 24px; min-width: 24px; padding: 0 5px; border: none; border-radius: 6px; background: var(--surface-2); color: var(--txt-dim); cursor: pointer; display: none; align-items: center; justify-content: center; font-size: 10.5px; box-shadow: -10px 0 10px rgba(0,0,0,0.12); }
.of-ag-row:hover .of-ag-del { display: inline-flex; }
.of-ag-del:hover { color: var(--danger); }
.of-ag-del.sure { display: inline-flex !important; background: var(--danger); color: #fff; }

/* 展开轨迹：纯左轨道细线 + 图标行，不套盒 */
.of-queue-tip { margin: 6px 12px 8px; font-size: 11.5px; line-height: 1.5; color: var(--txt-dim); opacity: 0.85; }
.of-ag-trace { margin: 0 12px 10px 29px; padding: 2px 0 2px 12px; border-left: 1px solid var(--line-strong); background: transparent !important; border-top: none; }
.of-ag-steps { display: flex; flex-direction: column; gap: 6px; margin-bottom: 7px; }
.of-ag-step { display: flex; align-items: flex-start; gap: 7px; font-size: 12px; color: var(--txt-dim); line-height: 1.45; }
.of-ag-step .step-ico { font-size: 10px; color: var(--diff-add); flex: none; margin-top: 2px; }
.of-ag-step .step-ico.bad { color: var(--danger); }
.of-ag-step p { margin: 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
.of-ag-err { font-size: 12px; color: var(--danger); line-height: 1.55; margin: 4px 0 7px; word-break: break-word; }
.of-ag-report { margin: 4px 0 7px; font-size: 12px; color: var(--txt-dim); line-height: 1.62; white-space: pre-wrap; word-break: break-word; max-height: 180px; overflow-y: auto; }
.of-ag-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.of-ag-actions button { height: 25px; padding: 0 8px; border: none; border-radius: 6px; background: transparent; color: var(--txt-dim); font-size: 11.5px; cursor: pointer; }
.of-ag-actions button:hover { background: rgba(var(--w-rgb), 0.07); color: var(--txt); }
.of-ag-actions button.accent { color: var(--accent-text, var(--accent)); }
.of-ag-actions button.danger { color: var(--danger); }
.of-ag-att-inline { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 6px 0 8px; font-size: 11.5px; color: var(--warn); border-bottom: 1px dashed var(--line); margin-bottom: 8px; }
.of-ag-att-inline span { flex: 1; min-width: 100%; margin-bottom: 2px; color: var(--txt-dim); }
.of-ag-att-inline button { padding: 3px 10px; border-radius: 6px; font-size: 11px; font-weight: 600; border: 1px solid var(--line); background: var(--surface); color: var(--txt); cursor: pointer; }
.of-ag-att-inline button.ok { background: var(--btn-bg); color: var(--btn-fg); border-color: var(--btn-bg); }

/* 对话：Agent 正文无底色、用户走宿主 --bubble */
.of-chat-flat { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 12px 13px; display: flex; flex-direction: column; gap: 14px; background: var(--bg-soft); }
.of-msg-row { display: flex; align-items: flex-start; gap: 8px; }
.of-msg-row.user { justify-content: flex-end; }
.of-u-wrap { display: flex; flex-direction: column; align-items: flex-end; max-width: 88%; gap: 2px; }
.of-u-bubble { padding: 7px 11px; border-radius: 12px; background: var(--bubble); color: var(--txt); font-size: 12.5px; line-height: 1.6; word-break: break-word; }
.of-u-bubble.clamp, .of-m-text.clamp { max-height: 150px; overflow: hidden; position: relative; }
.of-m-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.of-m-head { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--txt-faint); }
.of-m-head b { color: var(--txt); font-size: 12px; font-weight: 600; }
.of-m-head span.run { color: var(--accent-text, var(--accent)); }
.of-m-head span.err { color: var(--danger); }
.of-m-text { font-size: 12.5px; line-height: 1.62; color: var(--txt); background: transparent; padding: 0; word-break: break-word; }
.of-m-text.md :deep(h1), .of-m-text.md :deep(h2), .of-m-text.md :deep(h3), .of-m-text.md :deep(h4),
.of-u-bubble.md :deep(h1), .of-u-bubble.md :deep(h2), .of-u-bubble.md :deep(h3) { font-size: 12.5px !important; font-weight: 700 !important; margin: 6px 0 3px !important; line-height: 1.4 !important; }
.of-m-text.md :deep(p), .of-u-bubble.md :deep(p) { margin: 0 0 5px; }
.of-m-text.md :deep(p:last-child), .of-u-bubble.md :deep(p:last-child) { margin-bottom: 0; }
.of-m-text.md :deep(pre), .of-u-bubble.md :deep(pre) { font-size: 11px; background: var(--code-bg); border-radius: 7px; padding: 7px 8px; margin: 5px 0; max-height: 160px; overflow: auto; white-space: pre; }
.of-m-text.md :deep(ul), .of-m-text.md :deep(ol) { margin: 3px 0; padding-left: 16px; }
.of-m-text.md :deep(table) { font-size: 11px; display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; }
.of-m-text.md :deep(td), .of-m-text.md :deep(th) { border: 1px solid var(--line); padding: 2px 5px; }
.of-m-text.clamp::after, .of-u-bubble.clamp::after { content: ''; position: absolute; left: 0; right: 0; bottom: 0; height: 26px; background: linear-gradient(transparent, var(--bg-soft)); pointer-events: none; }
.of-u-bubble.clamp::after { background: linear-gradient(transparent, var(--bubble)); }
.of-link-btn { border: none; background: none; padding: 0; font-size: 11px; color: var(--txt-faint); cursor: pointer; }
.of-link-btn:hover { color: var(--txt); }
.of-link-btn.accent { color: var(--accent-text, var(--accent)); }
.of-m-foot { display: flex; gap: 12px; margin-top: 3px; }
.of-chat-att-line { border-top: 1px solid rgba(229,192,123,0.25); padding-top: 8px; }
.of-chat-att-line p { margin: 4px 0 7px; font-size: 11.5px; color: var(--txt-dim); word-break: break-word; }

/* —— 极简工作台最终样式 —— */
.of-topbar { height: 44px !important; border-bottom: 1px solid var(--line); padding: 0 12px !important; }
.of-back { border: none !important; background: transparent !important; padding: 0 8px !important; font-size: 12.5px !important; }
.of-back:hover { background: var(--surface) !important; }
.of-conn-text { display: inline-flex; align-items: center; }
.of-conn { background: var(--diff-add); }
.of-conn.off { background: var(--warn); }
.of-icon-top.on { background: var(--surface); color: var(--txt); }
.of-simple-head { height: 36px; flex: none; display: flex; align-items: center; gap: 14px; padding: 0 12px; border-bottom: 1px solid var(--line); }
.of-simple-head > button { border: none; background: none; height: 100%; padding: 0 2px; color: var(--txt-faint); font-size: 12px; cursor: pointer; position: relative; display: inline-flex; align-items: center; gap: 5px; }
.of-simple-head > button.on { color: var(--txt); font-weight: 600; }
.of-simple-head > button.on::after { content: ''; position: absolute; bottom: -1px; left: 0; right: 0; height: 2px; background: var(--accent); }
.dot-run { width: 5px; height: 5px; border-radius: 50%; background: var(--accent); }
.of-simple-head-r { margin-left: auto; }
.of-mini-clean-btn { border: none; background: none; color: var(--txt-faint); font-size: 11px; cursor: pointer; padding: 3px 6px; border-radius: 5px; }
.of-mini-clean-btn:hover { background: var(--surface); color: var(--txt); }
.of-mini-clean-btn.warn { color: var(--danger); }

.of-chat-flat { padding: 12px 12px 14px !important; gap: 12px !important; }
.of-m-text.md.clamp { max-height: 130px; }
.of-u-bubble.md.clamp { max-height: 130px; }
.of-min-empty { text-align: center; color: var(--txt-faint); padding: 34px 14px; font-size: 12px; line-height: 1.6; }
.of-min-empty b { display: block; color: var(--txt-dim); font-size: 13px; margin-bottom: 4px; font-weight: 600; }
.of-min-empty p { margin: 0; }
.of-min-tasks { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 4px 0 10px; }
.of-left-composer { border-top: none !important; padding: 8px 10px 10px !important; }
.of-left-comp-card { border-radius: 12px !important; background: var(--surface) !important; }
.of-plus-btn { width: 28px; height: 28px; border-radius: 8px; border: none; background: transparent; color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.of-plus-btn:hover { background: var(--surface-2); color: var(--txt); }
.of-plus-pop { width: 268px; }
.of-plus-opts { border-top: 1px solid var(--line); margin-top: 6px; padding-top: 7px; }
.of-plus-opt-line { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: var(--txt-dim); margin-bottom: 6px; padding: 0 2px; }

.of-theme-row { display: flex; align-items: center; justify-content: space-between; padding: 6px 10px; font-size: 12px; color: var(--txt-dim); }
.of-theme-row > div { display: flex; gap: 7px; }
.of-theme-row button { width: 18px; height: 18px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0; }
.of-theme-row button:nth-child(1) { background: #f2f0ea; box-shadow: 0 0 0 1px rgba(0,0,0,0.15); }
.of-theme-row button:nth-child(2) { background: #d4e3da; }
.of-theme-row button:nth-child(3) { background: #e8d7be; }
.of-theme-row button:nth-child(4) { background: #2d323e; }
.of-theme-row button.on { border-color: var(--accent); }

.of-scene-mini-cap { font-size: 11.5px; color: var(--txt-faint); }
.of-mv-stage-head { justify-content: flex-start !important; height: 26px !important; }
.of-scene-box { border-radius: 12px !important; border: 1px solid var(--line) !important; background: transparent !important; }

/* 窄窗口悬浮抽屉：两侧视图覆盖在沙盘外沿，不再挤压中间横版画布 */
.of-body.overlay-panels > .of-col {
  position: absolute; top: 38px; bottom: 8px; z-index: 42;
  border: 1px solid var(--line-strong); border-radius: 12px;
  box-shadow: 0 18px 46px rgba(0, 0, 0, 0.38); background: var(--bg-soft);
}
.of-body.overlay-panels > .of-col-left { left: 8px; border-right: 1px solid var(--line-strong); }
.of-body.overlay-panels > .of-col-right { right: 8px; border-left: 1px solid var(--line-strong); }
.of-body.overlay-panels :deep(.oi-panel) { border-radius: 11px; }
.of-body.overlay-panels > .of-split {
  position: absolute; top: 40px; bottom: 10px; width: 7px; background: transparent; z-index: 46;
}
.of-body.overlay-panels > .of-split:hover, .of-body.overlay-panels.is-resizing > .of-split {
  background: rgba(var(--accent-rgb), 0.32); border-radius: 4px;
}
.of-simple-head-r { display: inline-flex; align-items: center; gap: 6px; }
.of-overlay-x {
  width: 22px; height: 22px; border: none; border-radius: 6px; background: transparent;
  color: var(--txt-dim); font-size: 16px; line-height: 1; cursor: pointer;
}
.of-overlay-x:hover { background: var(--surface); color: var(--txt); }
</style>

<style scoped>
.of-empty-tips { display: flex; justify-content: center; gap: 8px; margin-top: 12px; }
.of-empty-tips button { padding: 5px 10px; border-radius: 999px; border: 1px solid var(--line); background: transparent; color: var(--txt-dim); font-size: 11.5px; cursor: pointer; }
.of-empty-tips button:hover { background: var(--surface); color: var(--txt); }

/* 单屏驾驶舱骨架 */
.of-body.of-cockpit-body { flex-direction: column !important; gap: 0 !important; padding: 0 !important; background: var(--bg-soft) !important; }
.of-cockpit-stage { position: relative; flex: 1 1 auto; min-height: 0; display: flex; overflow: hidden; }
.of-cockpit-stage > .of-mv-stage { flex: 1 1 auto; width: 100%; min-width: 0; }
.of-float-left, .of-float-right { position: absolute; top: 10px; bottom: 10px; z-index: 38; border: 1px solid var(--line-strong); border-radius: 14px; background: var(--bg-soft); box-shadow: 0 18px 48px rgba(0, 0, 0, 0.36); overflow: hidden; display: flex; flex-direction: column; }
.of-float-left { left: 10px; width: 360px; max-width: calc(100% - 20px); }
.of-float-right { right: 10px; width: 500px; max-width: calc(100% - 20px); }
.of-float-left > .of-simple-head { justify-content: space-between; padding: 0 12px; flex: none; }
.of-float-chat-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 10px 12px; }
.of-float-left-foot { flex: none; padding: 7px 12px; border-top: 1px solid var(--line); font-size: 11px; color: var(--txt-dim); background: var(--panel); }
.of-float-right > :deep(.obd-root), .of-float-right > :deep(.oi-panel) { flex: 1 1 auto; min-height: 0; height: 100%; }

.of-view-tabs { display: flex; align-items: center; gap: 2px; padding: 3px; border-radius: 10px; background: var(--surface); border: 1px solid var(--line); }
.of-view-tabs button { border: none; background: transparent; color: var(--txt-dim); font-size: 12px; padding: 4px 11px; border-radius: 7px; cursor: pointer; white-space: nowrap; }
.of-view-tabs button:hover { color: var(--txt); }
.of-view-tabs button.on { background: var(--bg-soft); color: var(--txt); font-weight: 600; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12); }
.of-top-team { margin-left: 6px; font-size: 12px; color: var(--txt-dim); max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.of-top-att-pill { border: 1px solid rgba(217, 119, 6, 0.45); background: rgba(245, 158, 11, 0.14); color: #d97706; border-radius: 999px; padding: 4px 10px; font-size: 11.5px; font-weight: 600; cursor: pointer; }
.of-top-text-btn { border: 1px solid var(--line); background: transparent; color: var(--txt); border-radius: 8px; padding: 4px 10px; font-size: 12px; cursor: pointer; white-space: nowrap; }
.of-top-text-btn.on, .of-top-text-btn:hover { background: var(--surface); }

.of-boss-bar { flex: none; display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-top: 1px solid var(--line); background: var(--panel); position: relative; z-index: 30; }
.of-boss-left { flex: none; display: flex; align-items: center; gap: 6px; }
.of-boss-seg { display: flex; gap: 1px; padding: 2px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); }
.of-boss-seg button { border: none; background: transparent; color: var(--txt-dim); font-size: 11.5px; padding: 5px 9px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
.of-boss-seg button.on { background: var(--bg-soft); color: var(--accent); font-weight: 600; }
.of-boss-target-btn { padding: 6px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 12px; cursor: pointer; white-space: nowrap; max-width: 190px; overflow: hidden; text-overflow: ellipsis; }
.of-boss-target-btn.on { border-color: rgba(var(--accent-rgb), 0.45); color: var(--accent); }
.of-boss-caret { font-size: 10px; opacity: 0.7; }
.of-boss-pop { bottom: calc(100% + 10px); left: 0; width: 260px; max-height: 360px; overflow-y: auto; }
.of-boss-opt-pop { bottom: calc(100% + 10px); left: 0; width: 300px; padding: 10px; }
.of-boss-mid { flex: 1 1 auto; min-width: 120px; position: relative; }
.of-boss-mid textarea { width: 100%; box-sizing: border-box; min-height: 38px; max-height: 110px; resize: none; padding: 9px 12px; border-radius: 10px; border: 1px solid var(--line-strong); background: var(--bg-soft); color: var(--txt); font-size: 13px; line-height: 1.45; outline: none; font-family: inherit; }
.of-boss-mid textarea:focus { border-color: var(--accent); }
.of-boss-mention-pop { bottom: calc(100% + 8px); top: auto; }
.of-boss-right { flex: none; display: flex; align-items: center; gap: 8px; }
.of-boss-preview { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--txt-dim); }
.of-boss-stop-all { width: 30px; height: 32px; border-radius: 8px; border: 1px solid rgba(239, 68, 68, 0.3); background: rgba(239, 68, 68, 0.08); color: #dc2626; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.of-boss-send { display: inline-flex; align-items: center; gap: 5px; padding: 8px 15px; border: none; border-radius: 9px; background: var(--accent); color: #fff; font-size: 12.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
.of-boss-send:disabled { opacity: 0.45; cursor: default; }

.of-cockpit-stage > .of-board-mainview { inset: 0 !important; }
.of-board-enter-active, .of-board-leave-active { transition: opacity .18s ease, transform .18s ease; }
.of-board-enter-from, .of-board-leave-to { opacity: 0; transform: translateY(10px); }
.of-view-tabs button { transition: background .18s ease, color .18s ease, box-shadow .18s ease, transform .12s ease; }
.of-view-tabs button:active { transform: scale(.96); }
.of-boss-bar button { transition: background .16s ease, color .16s ease, transform .14s ease, box-shadow .16s ease, filter .16s ease; }
.of-boss-bar button:not(:disabled):active { transform: scale(.96); }
.of-boss-send:not(:disabled):hover { filter: brightness(1.08); transform: translateY(-1px); box-shadow: 0 4px 14px rgba(var(--accent-rgb), 0.28); }
.of-boss-bar.flash { animation: ofBossFlash 1.05s ease-out; }
@keyframes ofBossFlash { 0% { box-shadow: inset 0 0 0 2px var(--accent); background: rgba(var(--accent-rgb), 0.12); } 100% { box-shadow: inset 0 0 0 0 transparent; background: var(--panel); } }
.of-float-left { animation: ofFloatL .22s cubic-bezier(.2,.8,.2,1); }
.of-float-right { animation: ofFloatR .22s cubic-bezier(.2,.8,.2,1); }
@keyframes ofFloatL { from { opacity: 0; transform: translateX(-14px) scale(.99); } to { opacity: 1; transform: none; } }
@keyframes ofFloatR { from { opacity: 0; transform: translateX(14px) scale(.99); } to { opacity: 1; transform: none; } }

.of-main-view { position: relative; flex: 1 1 auto; min-height: 0; min-width: 0; display: flex; overflow: hidden; }
.of-main-view > .of-stage-col, .of-main-view > :deep(.otv-root), .of-main-view > :deep(.odv-root) { flex: 1 1 auto; width: 100%; min-width: 0; }
.of-main-view .of-float-left, .of-main-view .of-float-right { z-index: 50; background: var(--bg-soft) !important; }
.of-nav-em { font-style: normal; font-size: 10.5px; padding: 0 5px; border-radius: 999px; background: rgba(59, 130, 246, 0.18); color: #3b82f6; margin-left: 3px; }
.of-admin-modal-mask { position: fixed; inset: 0; z-index: 2200; background: rgba(0, 0, 0, 0.62); display: flex; align-items: center; justify-content: center; }
.of-admin-modal { width: min(1240px, calc(100vw - 64px)); height: min(82vh, 860px); background: var(--bg); border: 1px solid var(--line-strong); border-radius: 16px; box-shadow: 0 28px 80px rgba(0, 0, 0, 0.55); display: flex; flex-direction: column; overflow: hidden; animation: ofAdminPop .2s cubic-bezier(.2,.8,.2,1); }
.of-admin-modal-head { flex: none; display: flex; align-items: center; justify-content: space-between; padding: 8px 14px; border-bottom: 1px solid var(--line); background: var(--bg-soft); }
.of-admin-modal-tabs { display: flex; gap: 4px; padding: 3px; border-radius: 10px; background: var(--surface); border: 1px solid var(--line); }
.of-admin-modal-tabs button { border: none; background: transparent; color: var(--txt-dim); font-size: 12.5px; padding: 5px 14px; border-radius: 7px; cursor: pointer; transition: background .16s, color .16s, transform .12s; }
.of-admin-modal-tabs button.on { background: var(--bg-soft); color: var(--txt); font-weight: 600; box-shadow: 0 1px 3px rgba(0,0,0,0.15); }
.of-admin-modal-tabs button:active { transform: scale(.97); }
.of-admin-modal-tabs em { font-style: normal; font-size: 11px; color: #d97706; margin-left: 3px; }
.of-admin-close { width: 28px; height: 28px; border-radius: 8px; border: none; background: transparent; color: var(--txt-dim); font-size: 18px; cursor: pointer; }
.of-admin-close:hover { background: var(--surface); color: var(--txt); }
.of-admin-modal-body { flex: 1 1 auto; min-height: 0; display: flex; overflow: hidden; }
.of-admin-modal-body :deep(.obd-root) { flex: 1 1 auto !important; width: 100% !important; height: 100% !important; max-height: none !important; margin: 0 !important; border: none !important; border-radius: 0 !important; box-shadow: none !important; background: var(--bg) !important; }
.of-modal-enter-active, .of-modal-leave-active { transition: opacity .18s ease; }
.of-modal-enter-from, .of-modal-leave-to { opacity: 0; }

@container ofpage (max-width: 1100px) {
  .of-boss-preview { display: none; }
  .of-top-team { display: none; }
  .of-boss-seg button { padding: 5px 6px; }
}
@container ofpage (max-width: 860px) {
  .of-boss-bar { flex-wrap: wrap; }
  .of-boss-mid { order: -1; flex: 1 1 100%; }
  .of-float-left, .of-float-right { width: calc(100% - 20px); }
}
</style>
