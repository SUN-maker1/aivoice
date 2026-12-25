<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type {
  ContextPreviewData, DeliverableCard, OfficeCharacter, OfficeGroup, OfficeMeeting, OfficeMeta, OfficeSettings, OfficeState, OfficeTask,
} from '../lib/officeTypes'
import { OFFICE_PHASE_META, shortModelName } from '../lib/officeTypes'
import {
  connectOfficeEvents, createOfficeFromTemplate,
  fetchOfficeMeta, fetchOfficeState, officeDispatch, officeStopAll,
  previewOfficeDispatch, updateOfficeCharacter, updateOfficeSettings,
} from '../lib/officeApi'
import { createWorkspace, pickFolderNative } from '../lib/api'
import { shell, persistShell } from '../lib/shell'
import { toast, ui } from '../lib/state'
import { mentionQueryAt, applyMentionToPrompt, toggleTarget } from '../lib/officeRouting'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'
import OfficeScene from './OfficeScene.vue'
import OfficeInspector from './OfficeInspector.vue'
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
const settings = reactive<OfficeSettings>({ teamName: '星河产品工坊', bulletin: '', ambient: true, lighting: 'day', concurrency: 3 })
const usageToday = reactive({ cost: 0, tokens: 0 })
const meta = ref<OfficeMeta>({
  ok: true, capabilities: [], templates: [], tools: [], providers: [], models: [], defaultModel: '', workspaces: [],
})

const targetIds = ref<string[]>([])
const inspectId = ref('')
const inspectorOpen = ref(false)
const inspectorTab = ref<'chat' | 'tasks' | 'brain' | 'memory'>('chat')
const inspectorSeq = ref(0)

const rosterFilter = ref<'all' | 'working' | 'needsYou' | 'idle'>('all')
const rosterQuery = ref('')
const rosterCollapsed = ref(false)
try { rosterCollapsed.value = localStorage.getItem('aivoice.office.rosterCollapsed') === '1' } catch { /* ignore */ }

const drawerOpen = ref(false)
const drawerTab = ref<'tasks' | 'groups' | 'outbox'>('tasks')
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
const attentionPopOpen = ref(false)
const soundOn = ref(localStorage.getItem('aivoice.office.sound') === '1')

const sceneRef = ref<InstanceType<typeof OfficeScene> | null>(null)

const charModal = reactive({ open: false, mode: 'create' as 'create' | 'edit', initial: null as OfficeCharacter | null, deskIndex: null as number | null })
const artifactModal = reactive({ open: false, taskId: '', index: 0, name: '' })
const teamModalOpen = ref(false)
const teamDraft = reactive({ teamName: '', bulletin: '', concurrency: 3, managerId: '' })
const teamSaving = ref(false)
const teamWsLoading = ref(false)

const charMap = computed(() => new Map(characters.value.map((c) => [c.id, c])))
const inspectChar = computed(() => (inspectId.value ? charMap.value.get(inspectId.value) || null : null))

const counts = computed(() => {
  let working = 0, needsYou = 0, idle = 0
  for (const c of characters.value) {
    if (c.runtime?.pendingCard) needsYou++
    else if (c.runtime?.taskId || ['thinking', 'research', 'writing', 'command', 'executing'].includes(c.runtime?.phase || '')) working++
    else idle++
  }
  return { working, needsYou, idle }
})

const activeRunCount = computed(() => tasks.value.filter((t) => t.status === 'running' || t.status === 'queued').length)
const pendingGroupsCount = computed(() => groups.value.filter((g) => g.status === 'planning' || g.status === 'awaiting_plan').length)
const freeDesks = computed(() => Math.max(0, 8 - characters.value.length))

const filteredRoster = computed(() => {
  const q = rosterQuery.value.trim().toLowerCase()
  const rank = (c: OfficeCharacter) => (c.runtime?.pendingCard ? 0 : c.runtime?.taskId ? 1 : 2)
  return characters.value
    .filter((c) => {
      if (rosterFilter.value === 'working' && !(c.runtime?.taskId && !c.runtime?.pendingCard)) return false
      if (rosterFilter.value === 'needsYou' && !c.runtime?.pendingCard) return false
      if (rosterFilter.value === 'idle' && (c.runtime?.taskId || c.runtime?.pendingCard)) return false
      if (q && !(`${c.name} ${c.role} ${c.specialty}`.toLowerCase().includes(q))) return false
      return true
    })
    .sort((a, b) => rank(a) - rank(b) || (a.ord || 0) - (b.ord || 0))
})

const attentionList = computed(() => characters.value.filter((c) => c.runtime?.pendingCard))

const targetChips = computed(() => targetIds.value.map((id) => charMap.value.get(id)).filter((c): c is OfficeCharacter => !!c))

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
watch(rosterCollapsed, (v) => { try { localStorage.setItem('aivoice.office.rosterCollapsed', v ? '1' : '0') } catch { /* ignore */ } })

let previewTimer = 0
watch(
  () => [prompt.value, mode.value, targetIds.value.join(','), wsId.value],
  () => {
    clearTimeout(previewTimer)
    previewTimer = window.setTimeout(async () => {
      try {
        const r = await previewOfficeDispatch({ prompt: prompt.value || '示例任务', mode: mode.value, targetIds: targetIds.value, wsId: wsId.value })
        if (r.ok) routePreview.value = r
      } catch { /* 预览失败不打断输入 */ }
    }, 260)
  },
  { immediate: true },
)

// —— 状态合并与 SSE ——
function mergeTaskLists(incoming: OfficeTask[], local: OfficeTask[]): OfficeTask[] {
  const map = new Map<string, OfficeTask>()
  for (const t of local) map.set(t.id, t)
  for (const inc of incoming) {
    const prev = map.get(inc.id)
    if (!prev) map.set(inc.id, { ...inc, liveText: '' })
    else {
      map.set(inc.id, {
        ...inc,
        report: (prev.report?.length || 0) > (inc.report?.length || 0) && prev.updatedAt >= inc.updatedAt ? prev.report : inc.report || prev.report,
        steps: (inc.steps?.length || 0) >= (prev.steps?.length || 0) ? inc.steps : prev.steps,
        liveText: prev.liveText || '',
      })
    }
  }
  return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 120)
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
  Object.assign(settings, s.settings)
  Object.assign(usageToday, s.usageToday)
  if (silent || !effectsReady) {
    for (const t of tasks.value) taskStatusMap.set(t.id, t.status)
    for (const g of groups.value) groupStatusMap.set(g.id, g.status)
  }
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
    case 'task': {
      const t = ev.task as OfficeTask
      const prev = taskStatusMap.get(t.id)
      const merged = tasks.value.find((x) => x.id === t.id)
        ? tasks.value.map((x) => x.id === t.id ? { ...t, liveText: (t.liveText || x.liveText || '') } : x)
        : [t, ...tasks.value]
      tasks.value = merged.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 120)
      taskStatusMap.set(t.id, t.status)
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
      const t = tasks.value.find((x) => x.id === ev.taskId)
      if (t) { t.liveText = ev.liveText; if (ev.phase) t.phase = ev.phase }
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
        drawerOpen.value = true
        drawerTab.value = 'groups'
        activeGroupId.value = g.id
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

function toggleSound() {
  soundOn.value = !soundOn.value
  try { localStorage.setItem('aivoice.office.sound', soundOn.value ? '1' : '0') } catch { /* ignore */ }
  if (soundOn.value) playChime()
}

let disconnectSse: (() => void) | null = null

onMounted(async () => {
  ui.scrim = false
  try {
    meta.value = await fetchOfficeMeta()
    applySnapshot(await fetchOfficeState(), true)
    loading.value = false
    window.setTimeout(() => { effectsReady = true }, 800)
  } catch (e: any) {
    loadError.value = e?.message || '加载办公室失败'
    loading.value = false
  }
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
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('mousedown', onGlobalMouseDown)
})

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (artifactModal.open) artifactModal.open = false
    else if (charModal.open) charModal.open = false
    else if (teamModalOpen.value) teamModalOpen.value = false
    else if (pickPopOpen.value || ctxPopOpen.value || attentionPopOpen.value) { pickPopOpen.value = false; ctxPopOpen.value = false; attentionPopOpen.value = false }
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
  if (!el.closest('.of-att-wrap')) attentionPopOpen.value = false
}

// —— 交互动作 ——
function onSelectChar(id: string, opts?: { additive?: boolean }) {
  meetingPanelOpen.value = false
  if (!id) return
  if (opts?.additive) {
    targetIds.value = toggleTarget(targetIds.value, id, true)
    return
  }
  const changed = inspectId.value !== id
  targetIds.value = [id]
  inspectId.value = id
  inspectorOpen.value = true
  if (changed) { inspectorTab.value = 'chat'; inspectorSeq.value++ }
}

function openChat(id: string) {
  meetingPanelOpen.value = false
  targetIds.value = [id]
  inspectId.value = id
  inspectorOpen.value = true
  inspectorTab.value = 'chat'
  inspectorSeq.value++
}

function openBrain(id: string) {
  meetingPanelOpen.value = false
  inspectId.value = id
  inspectorOpen.value = true
  inspectorTab.value = 'brain'
  inspectorSeq.value++
}

function openCharInspector(id: string) {
  meetingPanelOpen.value = false
  inspectId.value = id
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
  activeGroupId.value = groupId
  drawerOpen.value = true
  drawerTab.value = 'groups'
  meetingPanelOpen.value = false
}

function closeMeetingPanel() {
  meetingPanelOpen.value = false
  if (inspectChar.value) inspectorOpen.value = true
}

function openEditModal(c: OfficeCharacter) {
  ui.scrim = false
  charModal.mode = 'edit'
  charModal.initial = c
  charModal.deskIndex = c.deskIndex
  charModal.open = true
}

function openCreateModal(deskIndex: number | null = null) {
  ui.scrim = false
  if (characters.value.length >= 8 && deskIndex === null) {
    toast('8 个工位都有同事啦，可以先点角色换个工位或移除一位成员', { kind: 'info' })
  }
  charModal.mode = 'create'
  charModal.initial = null
  charModal.deskIndex = deskIndex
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

async function quickSpawn(tplKey: string) {
  try {
    const c = await createOfficeFromTemplate(tplKey)
    upsertCharacterLocal(c)
    targetIds.value = [c.id]
    window.setTimeout(() => sceneRef.value?.celebrate(c.id), 350)
    toast(`新同事「${c.name} · ${c.role}」入职啦`, { kind: 'success' })
  } catch (e: any) { toast(e.message, { kind: 'error' }) }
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
    inspectorTab.value = 'tasks'
    inspectorSeq.value++
    toast(`已派给 ${charMap.value.get(charId)?.name || '成员'}`, { kind: 'success' })
  } catch (e: any) { toast(e.message, { kind: 'error' }) }
}

async function sendDispatch() {
  const text = prompt.value.trim()
  if (!text || dispatching.value) return
  dispatching.value = true
  pickPopOpen.value = false
  ctxPopOpen.value = false
  try {
    const r = await officeDispatch({
      mode: mode.value, targetIds: targetIds.value, prompt: text, wsId: wsId.value,
      confirmPlan: confirmPlan.value, useWorktree: useWorktree.value,
    })
    prompt.value = ''
    if (mentionInfo.value) { /* computed will recalc */ }
    if (r.mode === 'direct' && r.taskId) {
      // 单发时若未选特定人，找到刚建任务的负责人打开进度面板
      const task = tasks.value.find((t) => t.id === r.taskId)
      const cid = task?.characterId || targetIds.value[0] || routePreview.value?.targetIds?.[0] || ''
      if (cid) {
        inspectId.value = cid
        inspectorOpen.value = true
        inspectorTab.value = 'tasks'
        inspectorSeq.value++
      }
    } else if (r.groupId) {
      if (mode.value !== 'manager' && !confirmPlan.value) toast('任务已下发，大家已离开休息位开始办公', { kind: 'success' })
      if (mode.value === 'manager' && !confirmPlan.value) {
        activeGroupId.value = r.groupId
        drawerOpen.value = true
        drawerTab.value = 'groups'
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

function toggleDrawer(t: 'tasks' | 'groups' | 'outbox') {
  if (drawerOpen.value && drawerTab.value === t) drawerOpen.value = false
  else { drawerOpen.value = true; drawerTab.value = t }
}

function openAttention(id: string) {
  attentionPopOpen.value = false
  inspectId.value = id
  targetIds.value = [id]
  inspectorOpen.value = true
  sceneRef.value?.focusChar(id)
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

async function bindTeamWorkspace() {
  if (teamWsLoading.value) return
  teamWsLoading.value = true
  try {
    const folder = await pickFolderNative()
    if (!folder) return
    const ws = await createWorkspace(folder)
    if (ws) {
      wsId.value = ws.id
      if (!meta.value.workspaces.some((w) => w.id === ws.id)) meta.value.workspaces.push({ id: ws.id, name: ws.name, path: ws.path })
      toast(`工作目录已绑定：${ws.name}`, { kind: 'success' })
    }
  } catch (e: any) { toast(e.message, { kind: 'error' }) } finally { teamWsLoading.value = false }
}

function openDeliverable(p: { taskId: string; index: number; name: string }) {
  Object.assign(artifactModal, { open: true, ...p })
}

const modeLabels: Record<'auto' | 'direct' | 'broadcast' | 'manager', { label: string; icon: string }> = {
  auto: { label: '自动分流', icon: 'sparkle' },
  direct: { label: '定向指派', icon: 'cursor' },
  broadcast: { label: '同文广播', icon: 'speaker' },
  manager: { label: '主管协同', icon: 'brain' },
}

const modePlaceholder = computed(() => {
  if (mode.value === 'broadcast') return '同一段话发给所有选中成员，各自独立理解并回答（适合晨会进度、规则通知、各自提方案）…'
  if (mode.value === 'manager') return '把目标交给主管：由主管拆解子任务、按专长分派、追踪依赖并汇总验收…'
  if (mode.value === 'direct') return '对选中成员直接交代任务或问题；同一成员按队列顺序执行…'
  return '说一句话给办公室：默认交给主管，输入 @名字 可点名；选中多人时智能判断单发/协同…'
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
    <!-- 顶栏 -->
    <header class="of-topbar">
      <button class="of-back" title="回到对话主区" @click="backToChat">
        <Icon name="back" :size="15" /><span>对话</span>
      </button>
      <div class="of-brand">
        <span class="of-brand-icon"><Icon name="office" :size="20" /></span>
        <div class="of-brand-text">
          <button class="of-team-title" :title="'团队名称：点击在「团队设置」里修改'" @click="openTeamModal">{{ settings.teamName }}</button>
          <small>AI 角色办公室 · <i class="of-conn" :class="{ off: !sseOnline }"></i>{{ sseOnline ? '实时已连接' : '正在重连…' }}</small>
        </div>
      </div>

      <div class="of-stat-pills">
        <button class="of-stat" :class="{ active: rosterFilter === 'working' }" title="点按过滤左侧花名册为工作中" @click="rosterFilter = rosterFilter === 'working' ? 'all' : 'working'; rosterCollapsed = false">
          <i :style="{ background: OFFICE_PHASE_META.writing.color }"></i>办公中 <b>{{ counts.working }}</b>
        </button>
        <div class="of-att-wrap">
          <button class="of-stat needs" :class="{ pulse: counts.needsYou > 0, active: attentionPopOpen }" @click="attentionPopOpen = !attentionPopOpen; pickPopOpen = false; ctxPopOpen = false">
            <i :style="{ background: OFFICE_PHASE_META.waiting.color }"></i>等你处理 <b>{{ counts.needsYou }}</b>
          </button>
          <div v-if="attentionPopOpen" class="of-att-pop" @mousedown.stop>
            <div class="of-att-head">谁在等你拍板</div>
            <div v-if="!attentionList.length" class="of-att-empty">现在没有等你确认的卡，大家都在顺畅干活。</div>
            <button v-for="c in attentionList" :key="c.id" class="of-att-item" @click="openAttention(c.id)">
              <OfficeAvatarBadge :avatar="c.avatar" :size="30" />
              <div>
                <b>{{ c.name }} · {{ c.role }}</b>
                <small>{{ String(c.runtime?.pendingCard?.card?.path || c.runtime?.pendingCard?.card?.question || '等你批准操作') }}</small>
              </div>
              <span>去处理 →</span>
            </button>
          </div>
        </div>
        <button class="of-stat" :class="{ active: rosterFilter === 'idle' }" title="点按过滤空闲成员" @click="rosterFilter = rosterFilter === 'idle' ? 'all' : 'idle'; rosterCollapsed = false">
          <i :style="{ background: OFFICE_PHASE_META.idle.color }"></i>空闲 <b>{{ counts.idle }}</b>
        </button>
      </div>

      <div class="of-top-actions">
        <div class="of-cost" :title="'今日全部模型调用的真实记账成本（含办公室与主对话）'">
          今日 ¥{{ usageToday.cost.toFixed(2) }}
        </div>
        <button class="of-top-btn board" :class="{ on: drawerOpen && drawerTab === 'tasks' }" @click="toggleDrawer('tasks')">
          <Icon name="layers" :size="14" /><span>看板</span><em v-if="activeRunCount">{{ activeRunCount }}</em>
        </button>
        <button class="of-top-btn board" :class="{ on: drawerOpen && drawerTab === 'groups', alert: pendingGroupsCount > 0 }" @click="toggleDrawer('groups')">
          <Icon name="share" :size="14" /><span>协同单</span><em v-if="pendingGroupsCount" class="warn">{{ pendingGroupsCount }}</em>
        </button>
        <button class="of-top-btn board" :class="{ on: drawerOpen && drawerTab === 'outbox' }" @click="toggleDrawer('outbox')">
          <Icon name="folder" :size="14" /><span>收发台</span><em v-if="deliverables.length">{{ deliverables.length }}</em>
        </button>
        <button class="of-icon-top" :title="soundOn ? '关闭提醒音' : '开启提醒音（有人等你确认时轻响一声）'" @click="toggleSound">
          <Icon :name="soundOn ? 'bell' : 'speaker'" :size="15" />
        </button>
        <button class="of-top-btn" :class="{ on: meetingPanelOpen || !!runningMeeting }" title="召集圆桌会议讨论问题，或查看正在进行的会议" @click="onMeetingEntryClick">
          <Icon name="users" :size="14" /><span>会议室</span><em v-if="runningMeeting" class="of-mtg-live">讨论中</em>
        </button>
        <button class="of-top-btn" title="团队简报（注入所有角色的上下文）、并发与主管设置" @click="openTeamModal">
          <Icon name="settings" :size="14" /><span>团队设置</span>
        </button>
        <button class="of-btn-primary" @click="openCreateModal(null)">
          <Icon name="plus" :size="14" /> 招募成员
        </button>
      </div>
    </header>

    <!-- 主体 -->
    <div class="of-body">
      <!-- 左：花名册 -->
      <aside v-if="!rosterCollapsed" class="of-roster">
        <div class="of-roster-head">
          <b>团队成员 <span>{{ characters.length }}/8</span></b>
          <button title="收起花名册" @click="rosterCollapsed = true"><Icon name="chevron-right" :size="13" class="rot180" /></button>
        </div>
        <div class="of-roster-search">
          <Icon name="search" :size="12" />
          <input v-model="rosterQuery" placeholder="搜名字 / 职务" />
        </div>
        <div class="of-roster-list">
          <article
            v-for="c in filteredRoster" :key="c.id"
            class="of-rcard" :class="{ on: targetIds.includes(c.id) }"
            @click="onSelectChar(c.id, { additive: $event.shiftKey })"
            @dblclick="openChat(c.id)"
            @contextmenu.prevent="onSelectChar(c.id); openEditModal(c)"
          >
            <div class="of-rc-avatar">
              <OfficeAvatarBadge :avatar="c.avatar" :size="38" :phase="c.runtime?.phase" />
              <i class="of-rc-dot" :style="{ background: OFFICE_PHASE_META[c.runtime?.phase || 'idle'].color }"></i>
            </div>
            <div class="of-rc-main">
              <div class="of-rc-line1">
                <b>{{ c.name }}</b>
                <span v-if="c.isManager" class="of-mgr-tag">主管</span>
                <em v-if="c.model" class="of-lock-tag" title="指定了独立模型">独立模型</em>
              </div>
              <div class="of-rc-status" :title="c.runtime?.activityText || c.role">
                {{ c.runtime?.pendingCard ? '等你确认操作' : (c.runtime?.activityText && c.runtime.activityText !== '待命中' ? c.runtime.activityText : (c.runtime?.phase && c.runtime.phase !== 'idle' ? OFFICE_PHASE_META[c.runtime.phase].label : c.role)) }}
              </div>
              <div class="of-rc-model">{{ shortModelName(c.runtime?.model || c.model) }}</div>
            </div>
            <div class="of-rc-quick" @click.stop>
              <button title="私聊 TA" @click="openChat(c.id)"><Icon name="message" :size="12" /></button>
              <button title="镜头定位到 TA" @click="sceneRef?.focusChar(c.id)"><Icon name="cursor" :size="12" /></button>
            </div>
          </article>
          <div v-if="!filteredRoster.length" class="of-roster-empty">没有匹配的成员</div>
        </div>

        <div class="of-roster-foot">
          <button class="of-new-char" :disabled="characters.length >= 8" @click="openCreateModal(null)">
            <Icon name="plus" :size="13" /> 新建角色 <span v-if="freeDesks">（剩 {{ freeDesks }} 个工位）</span>
          </button>
          <div v-if="freeDesks > 0 && meta.templates.length" class="of-tpl-row">
            <button v-for="t in meta.templates.slice(0, freeDesks)" :key="t.key" class="of-tpl-chip" :title="'一键入驻：' + t.role + ' · ' + t.specialty" @click="quickSpawn(t.key)">
              + {{ t.name }}<small>{{ t.role }}</small>
            </button>
          </div>
        </div>
      </aside>

      <!-- 收起态的窄条花名册 -->
      <aside v-else class="of-roster-mini">
        <button class="of-mini-expand" title="展开花名册" @click="rosterCollapsed = false"><Icon name="sidebar" :size="15" /></button>
        <button v-for="c in characters" :key="c.id" class="of-mini-av" :title="c.name + ' · ' + c.role" @click="onSelectChar(c.id)">
          <OfficeAvatarBadge :avatar="c.avatar" :size="32" :phase="c.runtime?.phase" />
          <i :style="{ background: OFFICE_PHASE_META[c.runtime?.phase || 'idle'].color }"></i>
        </button>
        <button class="of-mini-add" title="新建成员" @click="openCreateModal(null)"><Icon name="plus" :size="14" /></button>
      </aside>

      <!-- 中：办公室大画布 + 抽屉 + 指挥台 -->
      <main class="of-stage-col">
        <div class="of-scene-box">
          <OfficeScene
            ref="sceneRef"
            :characters="characters"
            :tasks="tasks"
            :groups="groups"
            :settings="settings"
            :selected-ids="targetIds"
            @select="onSelectChar"
            @open-chat="openChat"
            @open-brain="openBrain"
            @desk-click="onSceneDeskClick"
            @outbox-click="toggleDrawer('outbox'); drawerOpen = true"
            @meeting-click="onMeetingEntryClick"
            @move-character="onMoveCharacter"
            @drop-task="onDropTaskOnChar"
          />

          <!-- 悬浮角色检视面板 -->
          <Transition name="of-ins-slide">
            <div v-if="(meetingPanelOpen && currentMeeting) || (inspectorOpen && inspectChar)" class="of-inspector-float">
              <OfficeMeetingPanel
                v-if="meetingPanelOpen && currentMeeting"
                :meeting="currentMeeting"
                :characters="characters"
                @close="closeMeetingPanel"
                @open-group="openGroupFromMeeting"
              />
              <OfficeInspector
                v-else-if="inspectChar"
                :character="inspectChar"
                :tasks="tasks"
                :meta="meta"
                :all-characters="characters"
                :focus-tab="inspectorTab"
                :focus-seq="inspectorSeq"
                @close="inspectorOpen = false"
                @focus="sceneRef?.focusChar(inspectChar.id)"
                @edit="openEditModal(inspectChar)"
                @character-updated="upsertCharacterLocal"
                @open-deliverable="openDeliverable"
                @jump-to-char="openCharInspector"
              />
            </div>
          </Transition>
        </div>

        <OfficeBoardDrawer
          :open="drawerOpen"
          :tab="drawerTab"
          :tasks="tasks"
          :groups="groups"
          :characters="characters"
          :deliverables="deliverables"
          :active-group-id="activeGroupId"
          @close="drawerOpen = false"
          @update:tab="drawerTab = $event"
          @open-deliverable="openDeliverable"
          @open-character="openCharInspector"
        />

        <!-- 统一指挥台 -->
        <div class="of-dispatch">
          <!-- 选人与模式行 -->
          <div class="of-dp-top">
            <div class="of-targets">
              <span class="of-dp-label">发给</span>
              <div class="of-chips">
                <template v-if="targetChips.length">
                  <span v-for="c in targetChips" :key="c.id" class="of-tchip">
                    <OfficeAvatarBadge :avatar="c.avatar" :size="20" />
                    {{ c.name }}
                    <button @click="targetIds = targetIds.filter((x) => x !== c.id)">×</button>
                  </span>
                </template>
                <span v-else class="of-tchip auto" title="不指定人时默认发给主管，或由自动分流决定">主管/自动</span>
              </div>
              <div class="of-pop-anchor">
                <button class="of-add-target" @click="pickPopOpen = !pickPopOpen; ctxPopOpen = false">+ 选人</button>
                <div v-if="pickPopOpen" class="of-pop pick-pop" @mousedown.stop>
                  <div class="of-pop-head">
                    <span>选择接收人（可多选）</span>
                    <div><button class="of-mini-link" @click="selectAllTargets">全员</button><button class="of-mini-link" @click="targetIds = []">清空</button></div>
                  </div>
                  <div class="of-pick-list">
                    <button v-for="c in characters" :key="c.id" class="of-pick-item" :class="{ on: targetIds.includes(c.id) }" @click="chooseRecipient(c.id)">
                      <OfficeAvatarBadge :avatar="c.avatar" :size="26" />
                      <div><b>{{ c.name }}</b><small>{{ c.role }} · {{ shortModelName(c.model) }}</small></div>
                      <span class="of-check">{{ targetIds.includes(c.id) ? '✓' : '' }}</span>
                    </button>
                  </div>
                  <div class="of-pop-tip">小提示：在输入框打 @名字 也能直接点名</div>
                </div>
              </div>
            </div>

            <div class="of-modes">
              <button v-for="(m, key) in modeLabels" :key="key" :class="{ on: mode === key }" @click="mode = key">
                <Icon :name="m.icon" :size="13" /> {{ m.label }}
              </button>
            </div>

            <label v-if="mode === 'manager' || mode === 'auto'" class="of-review-toggle" :class="{ on: confirmPlan }" title="开启后，主管拆完计划先给你看，改完确认才正式派活">
              <input v-model="confirmPlan" type="checkbox" /> 先审协同单
            </label>
            <label class="of-review-toggle wt-toggle" :class="{ on: useWorktree }" title="开启后，任务在独立 Git worktree 分支里开发，不碰主工作区；完成后可在任务卡片一键查看 Diff 与合并">
              <input v-model="useWorktree" type="checkbox" /> 独立工作树
            </label>
          </div>

          <!-- 输入框与发送 -->
          <div class="of-dp-input-row">
            <div class="of-ta-wrap">
              <textarea
                ref="taEl" v-model="prompt" rows="2" :placeholder="modePlaceholder"
                @keydown.enter.exact="!$event.shiftKey && !$event.isComposing ? ( $event.preventDefault(), sendDispatch() ) : null"
              />
              <!-- @联想 -->
              <div v-if="mentionInfo" class="of-mention-pop">
                <button v-for="c in mentionInfo.list" :key="c.id" @mousedown.prevent="selectMention(c)">
                  <OfficeAvatarBadge :avatar="c.avatar" :size="26" />
                  <b>{{ c.name }}</b><small>{{ c.role }}</small>
                </button>
              </div>
            </div>
            <div class="of-send-col">
              <button v-if="activeRunCount" class="of-stop-all" title="停止所有排队与执行中的任务" @click="officeStopAll().then(() => toast('已发出全部停止指令'))">
                <Icon name="stop" :size="12" /> 全停
              </button>
              <button class="of-send-btn" :disabled="dispatching || !prompt.trim()" @click="sendDispatch">
                <Icon name="arrow-up" :size="16" /> {{ dispatching ? '下发中' : '下发' }}
              </button>
            </div>
          </div>

          <!-- 实时路由与上下文预览底栏 -->
          <div class="of-dp-foot">
            <div class="of-route-line" v-if="routePreview">
              <span class="of-route-dot" :class="routePreview.mode"></span>
              <span>{{ routePreview.label }}：</span>
              <b v-if="routePreview.mode === 'manager'">{{ charMap.get(routePreview.managerId)?.name || '主管' }}拆单 →</b>
              <span class="of-route-cands">
                {{ (routePreview.candidates || []).slice(0, 4).map((x) => x.name).join('、') }}
                <em v-if="routePreview.candidates && routePreview.candidates.length > 4">等 {{ routePreview.candidates.length }} 人</em>
              </span>
            </div>
            <div class="of-dp-foot-r">
              <div class="of-pop-anchor">
                <button class="of-ctx-pill" :disabled="!routePreview?.contextPreview" @click="ctxPopOpen = !ctxPopOpen; pickPopOpen = false">
                  <Icon name="layers" :size="11" />
                  上下文约 {{ ((routePreview?.contextPreview?.contextTokens || 0) / 1000).toFixed(1) }}k tok · 预览
                </button>
                <div v-if="ctxPopOpen && routePreview?.contextPreview" class="of-pop ctx-pop" @mousedown.stop>
                  <div class="of-pop-head"><b>{{ targetChips[0]?.name || routePreview.contextPreview.model }} · 他会看到什么</b></div>
                  <div class="of-ctxp-meta">
                    模型 {{ shortModelName(routePreview.contextPreview.model) }} · 思考 {{ routePreview.contextPreview.thinking }} · 权限 {{ routePreview.contextPreview.permission }}
                    <br />工作目录：{{ routePreview.contextPreview.wsName || '未绑定（文字/代码块交付）' }}
                  </div>
                  <div v-for="s in routePreview.contextPreview.segments" :key="s.key" class="of-ctxp-row">
                    <div><span>{{ s.label }}</span><b>{{ s.tokens }} tok</b></div>
                    <div class="bar"><i :style="{ width: Math.min(100, (s.tokens / Math.max(1, routePreview.contextPreview.contextTokens)) * 100) + '%' }"></i></div>
                  </div>
                </div>
              </div>
              <select v-model="wsId" class="of-ws-select" title="本次下发的工作目录（默认跟随角色自己的工作目录）">
                <option value="">目录：跟随角色设置</option>
                <option v-for="w in meta.workspaces" :key="w.id" :value="w.id">目录：{{ w.name }}</option>
              </select>
              <button class="of-ws-bind" title="绑定一个本机文件夹作为工作目录" @click="bindTeamWorkspace"><Icon name="folder-plus" :size="13" /></button>
              <span class="of-enter-hint">Enter 下发 · Shift+Enter 换行</span>
            </div>
          </div>
        </div>
      </main>
    </div>

    <!-- 初次加载失败提示 -->
    <div v-if="loading || loadError" class="of-loading-mask">
      <div class="of-loading-card">
        <Icon name="office" :size="28" />
        <b>{{ loadError || '正在叫醒你的团队…' }}</b>
        <p v-if="loadError">确认后端已更新并重启后重试：{{ loadError }}</p>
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
          <label class="oftm-field"><span>办公室名称</span><input v-model="teamDraft.teamName" maxlength="40" /></label>
          <label class="oftm-field">
            <span>团队项目简报（注入每位开启该来源的角色上下文）</span>
            <textarea v-model="teamDraft.bulletin" rows="5" placeholder="写清团队共同目标、代码/审美规范、沟通约定与交付标准…" />
          </label>
          <div class="oftm-field">
            <span>跨成员最大并发执行数：<b>{{ teamDraft.concurrency }}</b></span>
            <input v-model.number="teamDraft.concurrency" type="range" min="1" max="6" class="oftm-range" />
            <small>同一位成员身上的多个任务始终串行；不同成员之间最多并发这个数。遇到 402/额度不足会自动全组停止。</small>
          </div>
          <label class="oftm-field"><span>默认主管</span>
            <select v-model="teamDraft.managerId">
              <option v-for="c in characters" :key="c.id" :value="c.id">{{ c.name }} · {{ c.role }}</option>
            </select>
          </label>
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
.of-page {
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--txt);
  overflow: hidden;
}

/* —— 顶栏 —— */
.of-topbar {
  height: 56px; flex: none; display: flex; align-items: center; gap: 14px;
  padding: 0 14px; border-bottom: 1px solid var(--line);
}
.of-back {
  display: inline-flex; align-items: center; gap: 5px; padding: 6px 9px; border-radius: 8px;
  border: 1px solid var(--line); background: transparent; color: var(--txt-dim); font-size: 12px; cursor: pointer; flex: none;
}
.of-back:hover { background: var(--surface); color: var(--txt); }
.of-brand { display: flex; align-items: center; gap: 9px; min-width: 0; }
.of-brand-icon {
  width: 34px; height: 34px; border-radius: 10px; flex: none;
  background: linear-gradient(135deg, #f39b72, #d96b52); color: #fff;
  display: inline-flex; align-items: center; justify-content: center;
  box-shadow: 0 4px 12px rgba(217, 107, 82, 0.3);
}
.of-brand-text { display: flex; flex-direction: column; min-width: 0; }
.of-team-title {
  border: none; background: none; padding: 0; text-align: left;
  font-size: 14.5px; font-weight: 700; color: var(--txt); cursor: pointer;
  max-width: 210px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.of-team-title:hover { color: var(--accent); }
.of-brand-text small { display: flex; align-items: center; gap: 5px; font-size: 10px; color: var(--txt-dim); margin-top: 2px; }
.of-conn { width: 6px; height: 6px; border-radius: 50%; background: #6bcb77; display: inline-block; }
.of-conn.off { background: #f4a261; }

.of-stat-pills { display: flex; align-items: center; gap: 6px; }
.of-stat {
  display: inline-flex; align-items: center; gap: 5px; padding: 5px 10px; border-radius: 999px;
  border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11px; cursor: pointer; white-space: nowrap;
}
.of-stat i { width: 6px; height: 6px; border-radius: 50%; }
.of-stat b { color: var(--txt); font-size: 11.5px; }
.of-stat.active { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.1); }
.of-stat.needs.pulse { border-color: rgba(244, 162, 97, 0.65); background: rgba(244, 162, 97, 0.13); animation: of-att-pulse 1.6s ease-in-out infinite; }
@keyframes of-att-pulse { 0%, 100% { box-shadow: 0 0 0 0 rgba(244,162,97,0.18); } 50% { box-shadow: 0 0 0 5px rgba(244,162,97,0.03); } }

.of-att-wrap { position: relative; }
.of-att-pop {
  position: absolute; top: calc(100% + 10px); left: 0; z-index: 120;
  width: 320px; padding: 10px; border-radius: 14px;
  background: var(--bg); border: 1px solid var(--line); box-shadow: 0 18px 44px rgba(0,0,0,0.32);
}
.of-att-head { font-size: 12px; font-weight: 700; padding: 2px 4px 8px; }
.of-att-empty { font-size: 11.5px; color: var(--txt-dim); padding: 12px 4px; line-height: 1.5; }
.of-att-item {
  width: 100%; display: flex; align-items: center; gap: 8px; text-align: left;
  padding: 8px; border-radius: 10px; border: none; background: var(--surface); color: var(--txt); margin-bottom: 5px; cursor: pointer;
}
.of-att-item div { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.of-att-item b { font-size: 11.5px; }
.of-att-item small { font-size: 10.5px; color: var(--txt-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.of-att-item > span { font-size: 11px; color: #e88b3a; font-weight: 600; flex: none; }

.of-top-actions { margin-left: auto; display: flex; align-items: center; gap: 6px; min-width: 0; }
.of-cost { font-size: 11px; color: var(--txt-dim); margin-right: 4px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.of-top-btn {
  display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 9px;
  border-radius: 8px; border: 1px solid var(--line); background: transparent; color: var(--txt-dim); font-size: 11.5px; cursor: pointer; white-space: nowrap; flex: none;
}
.of-top-btn:hover, .of-top-btn.on { background: var(--surface); color: var(--txt); border-color: rgba(var(--accent-rgb), 0.45); }
.of-top-btn .of-mtg-live { background: rgba(233,180,76,0.2); color: #d48c1e; font-style: normal; font-size: 9.5px; padding: 1px 5px; border-radius: 5px; animation: of-att-pulse 2s infinite; }
.of-review-toggle.wt-toggle { border-color: rgba(155,93,229,0.35); }
.of-review-toggle.wt-toggle.on { background: rgba(155,93,229,0.1); color: #9b5de5; border-color: rgba(155,93,229,0.5); }
.of-top-btn.alert { border-color: rgba(244, 162, 97, 0.55); color: #e88b3a; }
.of-top-btn em { font-style: normal; font-size: 10px; background: var(--surface-2); padding: 0 5px; border-radius: 6px; color: var(--accent); }
.of-top-btn em.warn { background: #f4a26133; color: #f4a261; }
.of-icon-top { width: 30px; height: 30px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.of-btn-primary {
  display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 12px;
  border-radius: 9px; border: none; background: var(--accent); color: #fff; font-size: 12px; font-weight: 600; cursor: pointer; white-space: nowrap;
}
.of-btn-primary:hover { filter: brightness(1.08); }

/* —— 主体三栏 —— */
.of-body { flex: 1 1 auto; min-height: 0; display: flex; gap: 10px; padding: 10px 12px 0; }

.of-roster {
  width: 226px; flex: none; display: flex; flex-direction: column;
  background: var(--surface); border: 1px solid var(--line); border-radius: 15px; overflow: hidden;
}
.of-roster-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 11px 6px; font-size: 12px; }
.of-roster-head b span { font-size: 10.5px; color: var(--txt-dim); font-weight: 500; margin-left: 3px; }
.of-roster-head button { width: 22px; height: 22px; border-radius: 6px; border: none; background: transparent; color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.rot180 { transform: rotate(180deg); }
.of-roster-search {
  display: flex; align-items: center; gap: 6px; margin: 0 10px 8px; padding: 5px 8px;
  border-radius: 8px; background: var(--bg); border: 1px solid var(--line); color: var(--txt-dim);
}
.of-roster-search input { width: 100%; min-width: 0; border: none; background: none; outline: none; color: var(--txt); font-size: 11px; }
.of-roster-list { flex: 1; min-height: 0; overflow-y: auto; padding: 0 7px 6px; display: flex; flex-direction: column; gap: 5px; }

.of-rcard {
  position: relative; display: flex; align-items: center; gap: 8px;
  padding: 8px 8px; border-radius: 11px; border: 1px solid transparent; background: var(--bg);
  cursor: pointer; transition: border-color 0.15s, background 0.15s, transform 0.15s;
}
.of-rcard:hover { border-color: var(--line); transform: translateX(1px); }
.of-rcard.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.08); }
.of-rc-avatar { position: relative; flex: none; }
.of-rc-dot { position: absolute; right: -1px; bottom: -1px; width: 8px; height: 8px; border-radius: 50%; border: 2px solid var(--surface); }
.of-rc-main { flex: 1; min-width: 0; }
.of-rc-line1 { display: flex; align-items: center; gap: 4px; }
.of-rc-line1 b { font-size: 12.5px; }
.of-mgr-tag { font-size: 9px; padding: 0 4px; border-radius: 4px; background: rgba(255, 209, 102, 0.22); color: #d49b22; font-weight: 700; }
.of-lock-tag { font-style: normal; font-size: 9px; color: var(--accent); }
.of-rc-status { font-size: 10.5px; color: var(--txt); opacity: 0.86; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.of-rc-model { font-size: 9.5px; color: var(--txt-dim); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.of-rc-quick { position: absolute; right: 5px; top: 5px; display: none; gap: 2px; background: var(--bg); border-radius: 6px; padding: 2px; box-shadow: 0 2px 6px rgba(0,0,0,0.15); }
.of-rcard:hover .of-rc-quick { display: flex; }
.of-rc-quick button { width: 22px; height: 22px; border: none; border-radius: 5px; background: transparent; color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.of-rc-quick button:hover { background: var(--surface-2); color: var(--accent); }
.of-roster-empty { text-align: center; font-size: 11px; color: var(--txt-dim); padding: 20px 4px; }

.of-roster-foot { padding: 8px; border-top: 1px solid var(--line); background: var(--surface); }
.of-new-char {
  width: 100%; display: flex; align-items: center; justify-content: center; gap: 5px;
  padding: 7px; border-radius: 9px; border: 1px dashed var(--line); background: transparent; color: var(--txt); font-size: 11.5px; cursor: pointer;
}
.of-new-char span { color: var(--txt-dim); font-size: 10px; white-space: nowrap; }
.of-new-char:hover { border-color: var(--accent); }
.of-tpl-row { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.of-tpl-chip {
  flex: 1; display: flex; flex-direction: column; align-items: center;
  padding: 5px 4px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface-2); color: var(--txt); font-size: 10.5px; cursor: pointer;
}
.of-tpl-chip small { font-size: 9px; color: var(--txt-dim); }
.of-tpl-chip:hover { border-color: #4db6a3; }

.of-roster-mini {
  width: 46px; flex: none; display: flex; flex-direction: column; align-items: center; gap: 5px;
  padding: 7px 4px; border-radius: 14px; background: var(--surface); border: 1px solid var(--line); overflow-y: auto;
}
.of-roster-mini button { border: none; background: transparent; cursor: pointer; position: relative; padding: 2px; border-radius: 10px; color: var(--txt-dim); }
.of-roster-mini button:hover { background: var(--surface-3); }
.of-mini-av i { position: absolute; right: 2px; bottom: 2px; width: 7px; height: 7px; border-radius: 50%; border: 1.5px solid var(--surface); }
.of-mini-expand { margin-bottom: 4px; }

/* —— 场景列 —— */
.of-stage-col { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.of-scene-box { position: relative; flex: 1 1 auto; min-height: 170px; display: flex; }
.of-inspector-float {
  position: absolute; top: 10px; right: 10px; bottom: 10px; width: 356px; z-index: 30;
  border-radius: 15px; overflow: hidden; border: 1px solid var(--line);
  box-shadow: 0 20px 48px rgba(0, 0, 0, 0.38); background: var(--bg);
}
.of-ins-slide-enter-active, .of-ins-slide-leave-active { transition: opacity 0.2s, transform 0.24s cubic-bezier(0.2, 0.8, 0.2, 1); }
.of-ins-slide-enter-from, .of-ins-slide-leave-to { opacity: 0; transform: translateX(18px); }

/* —— 指挥台 —— */
.of-dispatch {
  position: relative; flex: none; margin-top: 8px; margin-bottom: 10px;
  padding: 10px 12px 8px; border-radius: 15px;
  background: var(--surface-2); border: 1px solid var(--line);
}
.of-dp-top { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 8px; }
.of-targets { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1 1 240px; }
.of-dp-label { font-size: 11px; color: var(--txt-dim); flex: none; }
.of-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; }
.of-tchip {
  display: inline-flex; align-items: center; gap: 3px; padding: 1px 6px 1px 2px; border-radius: 999px;
  background: var(--bg); border: 1px solid var(--line); font-size: 11px; font-weight: 600;
}
.of-tchip.auto { color: var(--txt-dim); font-weight: 500; padding: 4px 10px; border-style: dashed; }
.of-tchip button { border: none; background: none; color: var(--txt-dim); font-size: 13px; line-height: 1; cursor: pointer; padding: 0 2px; }
.of-tchip button:hover { color: #e76f51; }
.of-add-target {
  padding: 4px 9px; border-radius: 999px; border: 1px dashed var(--line); background: transparent; color: var(--txt-dim); font-size: 11px; cursor: pointer; flex: none;
}
.of-add-target:hover { color: var(--accent); border-color: var(--accent); }

.of-modes { display: flex; padding: 2px; border-radius: 10px; background: var(--surface); border: 1px solid var(--line); flex: none; }
.of-modes button {
  display: inline-flex; align-items: center; gap: 4px; padding: 5px 10px; border-radius: 8px;
  border: none; background: transparent; color: var(--txt-dim); font-size: 11.5px; cursor: pointer; white-space: nowrap;
}
.of-modes button.on { background: var(--bg); color: var(--txt); font-weight: 600; box-shadow: 0 1px 4px rgba(0,0,0,0.12); }
.of-review-toggle {
  display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--txt-dim);
  cursor: pointer; padding: 4px 8px; border-radius: 8px; border: 1px solid transparent; white-space: nowrap;
}
.of-review-toggle.on { color: #e88b3a; border-color: rgba(244,162,97,0.4); background: rgba(244,162,97,0.08); }
.of-review-toggle input { accent-color: #e88b3a; margin: 0; }

.of-dp-input-row { display: flex; gap: 8px; align-items: stretch; }
.of-ta-wrap { position: relative; flex: 1; min-width: 0; }
.of-ta-wrap textarea {
  width: 100%; box-sizing: border-box; resize: none; min-height: 54px; max-height: 150px;
  padding: 10px 12px; border-radius: 11px; border: 1px solid var(--line); background: var(--bg);
  color: var(--txt); font-size: 13px; line-height: 1.55; font-family: inherit; outline: none;
}
.of-ta-wrap textarea:focus { border-color: var(--accent); }
.of-send-col { display: flex; flex-direction: column; justify-content: space-between; gap: 4px; flex: none; }
.of-send-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  min-width: 86px; height: 38px; border-radius: 11px; border: none;
  background: linear-gradient(135deg, var(--accent), #6d5dfc); color: #fff; font-size: 13px; font-weight: 700; cursor: pointer;
}
.of-send-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.of-stop-all {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 22px;
  border-radius: 6px; border: 1px solid rgba(231,111,81,0.35); background: rgba(231,111,81,0.1); color: #e76f51; font-size: 10px; cursor: pointer;
}

.of-mention-pop {
  position: absolute; left: 8px; bottom: calc(100% + 6px); z-index: 80; width: 280px; padding: 5px;
  border-radius: 12px; background: var(--bg); border: 1px solid var(--line); box-shadow: 0 12px 30px rgba(0,0,0,0.3);
}
.of-mention-pop button {
  width: 100%; display: flex; align-items: center; gap: 8px; padding: 6px 7px; border: none; border-radius: 8px; background: transparent; color: var(--txt); cursor: pointer; text-align: left;
}
.of-mention-pop button:hover { background: var(--surface); }
.of-mention-pop small { color: var(--txt-dim); font-size: 10.5px; margin-left: auto; }

.of-dp-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 7px; min-height: 22px; }
.of-route-line { display: flex; align-items: center; gap: 4px; font-size: 11px; color: var(--txt-dim); min-width: 0; overflow: hidden; white-space: nowrap; }
.of-route-line b { color: var(--txt); font-weight: 600; }
.of-route-cands { color: var(--txt); font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
.of-route-cands em { font-style: normal; color: var(--accent); font-size: 10.5px; margin-left: 3px; }
.of-route-dot { width: 7px; height: 7px; border-radius: 50%; background: #6bcb77; flex: none; }
.of-route-dot.manager { background: #9b72cf; } .of-route-dot.broadcast { background: #4db6a3; }

.of-dp-foot-r { display: flex; align-items: center; gap: 6px; flex: none; }
.of-ctx-pill {
  display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px; border-radius: 7px;
  border: 1px solid var(--line); background: var(--bg); color: var(--txt-dim); font-size: 10.5px; cursor: pointer;
}
.of-ctx-pill:hover { color: var(--accent); border-color: var(--accent); }
.of-ws-select {
  max-width: 160px; padding: 3px 6px; border-radius: 7px; border: 1px solid var(--line);
  background: var(--bg); color: var(--txt-dim); font-size: 10.5px; outline: none;
}
.of-ws-bind { width: 24px; height: 24px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.of-enter-hint { font-size: 10px; color: var(--txt-dim); }

/* 下拉小弹层 */
.of-pop-anchor { position: relative; }
.of-pop {
  position: absolute; bottom: calc(100% + 8px); left: 0; z-index: 90;
  border-radius: 13px; background: var(--bg); border: 1px solid var(--line); box-shadow: 0 14px 36px rgba(0,0,0,0.3); padding: 8px;
}
.pick-pop { width: 290px; }
.of-pop-head { display: flex; justify-content: space-between; align-items: center; font-size: 11.5px; padding: 2px 4px 8px; }
.of-mini-link { border: none; background: none; color: var(--accent); font-size: 11px; cursor: pointer; margin-left: 8px; }
.of-pick-list { max-height: 240px; overflow-y: auto; display: flex; flex-direction: column; gap: 3px; }
.of-pick-item {
  display: flex; align-items: center; gap: 8px; padding: 6px; border-radius: 8px;
  border: 1px solid transparent; background: transparent; color: var(--txt); cursor: pointer; text-align: left;
}
.of-pick-item.on { background: rgba(var(--accent-rgb), 0.1); border-color: rgba(var(--accent-rgb), 0.25); }
.of-pick-item div { flex: 1; display: flex; flex-direction: column; min-width: 0; }
.of-pick-item b { font-size: 12px; }
.of-pick-item small { font-size: 10px; color: var(--txt-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.of-check { color: var(--accent); font-weight: 700; font-size: 12px; width: 16px; text-align: center; }
.of-pop-tip { font-size: 10px; color: var(--txt-dim); padding: 7px 4px 1px; }

.ctx-pop { right: 0; left: auto; width: 310px; }
.of-ctxp-meta { font-size: 10.5px; color: var(--txt-dim); line-height: 1.6; padding: 0 4px 8px; }
.of-ctxp-row { padding: 5px 4px; }
.of-ctxp-row > div:first-child { display: flex; justify-content: space-between; font-size: 11px; }
.of-ctxp-row b { color: var(--accent); font-weight: 600; font-size: 10.5px; }
.of-ctxp-row .bar { height: 5px; background: var(--surface-2); border-radius: 4px; overflow: hidden; margin-top: 4px; }
.of-ctxp-row .bar i { display: block; height: 100%; background: var(--accent); border-radius: 4px; }

/* 加载与团队设置 */
.of-loading-mask { position: fixed; inset: 0; z-index: 500; background: rgba(12,14,24,0.5); display: flex; align-items: center; justify-content: center; }
.of-loading-card { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 28px 34px; border-radius: 18px; background: var(--bg); color: var(--txt); border: 1px solid var(--line); }
.of-loading-card p { font-size: 12px; color: var(--txt-dim); margin: 0; }

.oftm-mask { position: fixed; inset: 0; z-index: 3000; background: rgba(8,10,20,0.62); display: flex; align-items: center; justify-content: center; }
.oftm-card { width: min(520px, 92vw); border-radius: 18px; background: var(--bg); border: 1px solid var(--line); color: var(--txt); overflow: hidden; }
.oftm-head { display: flex; justify-content: space-between; align-items: center; padding: 15px 18px; border-bottom: 1px solid var(--line); font-size: 14px; }
.oftm-head button { border: none; background: none; color: var(--txt-dim); cursor: pointer; }
.oftm-body { padding: 16px 18px; }
.oftm-field { display: block; margin-bottom: 13px; }
.oftm-field > span { display: block; font-size: 12px; font-weight: 600; color: var(--txt-dim); margin-bottom: 6px; }
.oftm-field input:not([type='range']), .oftm-field textarea, .oftm-field select {
  width: 100%; box-sizing: border-box; padding: 9px 11px; border-radius: 10px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 12.5px; font-family: inherit;
}
.oftm-field small { display: block; font-size: 10.5px; color: var(--txt-dim); margin-top: 5px; line-height: 1.5; }
.oftm-range { width: 100%; accent-color: var(--accent); }
.oftm-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 18px; border-top: 1px solid var(--line); }
.oftm-cancel, .oftm-save { padding: 7px 15px; border-radius: 9px; border: 1px solid var(--line); font-size: 12px; cursor: pointer; }
.oftm-cancel { background: transparent; color: var(--txt-dim); }
.oftm-save { background: var(--accent); color: #fff; border-color: var(--accent); }

@media (max-width: 1240px) {
  .of-top-btn.board span, .of-top-btn span, .of-enter-hint, .of-cost { display: none; }
  .of-roster { width: 204px; }
  .of-inspector-float { width: 330px; }
}
</style>
