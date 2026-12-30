<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { DeliverableCard, OfficeBlackboardEntry, OfficeCharacter, OfficeGroup, OfficeRoutine, OfficeSettings, OfficeTask, PlanDraftItem } from '../lib/officeTypes'
import { shortModelName, taskStatusMeta } from '../lib/officeTypes'
import {
  fetchOfficeGroup, fetchOfficeTask, officeCancelGroup, officeCancelTask, officeDeleteTask, officeReplanGroup,
  officeRetryTask, officeStartGroup, officeUpdateGroupPlan, officeRetryGroupFailed, officeReviewGroup, officeReviewTask, officeUpdateGroupReviewConfig,
} from '../lib/officeApi'
import { toast } from '../lib/state'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'
import OfficeWorktreeCard from './OfficeWorktreeCard.vue'
import OfficeHandoffBar from './OfficeHandoffBar.vue'
import OfficeRoutinesPanel from './OfficeRoutinesPanel.vue'
import OfficeBlackboardPanel from './OfficeBlackboardPanel.vue'
import { formatScopeText, groupCanRetryFailed, parseScopeText } from '../lib/officeCollab'

type DrawerTab = 'tasks' | 'groups' | 'brain' | 'outbox' | 'routines'

const props = defineProps<{
  open: boolean
  tab: DrawerTab
  tasks: OfficeTask[]
  groups: OfficeGroup[]
  characters: OfficeCharacter[]
  deliverables: DeliverableCard[]
  activeGroupId?: string
  routines?: OfficeRoutine[]
  workspaces?: Array<{ id: string; name: string }>
  routinesEnabled?: boolean
  blackboard?: OfficeBlackboardEntry[]
  autoReview?: boolean
  peerAssist?: boolean
  embedded?: boolean
}>()

const emit = defineEmits<{
  close: []
  'update:tab': [t: DrawerTab]
  openDeliverable: [payload: { taskId: string; index: number; name: string }]
  openCharacter: [id: string]
  openTask: [task: OfficeTask]
  settingsUpdated: [s: OfficeSettings]
}>()

const query = ref('')
const selectedGroupId = ref('')
const groupDetail = ref<OfficeGroup | null>(null)
const planSummary = ref('')
const planItems = ref<PlanDraftItem[]>([])
const planDirty = ref(false)
const busyGroup = ref(false)
const replanOpen = ref(false)
const replanHint = ref('')

const liveSubtasks = computed(() => {
  const g = groupDetail.value
  if (!g) return []
  return (g.taskIds || []).map((id) => props.tasks.find((t) => t.id === id) || (g.subtasks || []).find((s) => s.id === id)).filter((t): t is OfficeTask => !!t)
})
const liveSummaryTask = computed(() => {
  const g = groupDetail.value
  if (!g?.summaryTaskId) return null
  return props.tasks.find((t) => t.id === g.summaryTaskId) || g.summaryTask || null
})

const detailTask = ref<OfficeTask | null>(null)
const detailLoading = ref(false)
const FALLBACK_AVATAR: OfficeCharacter['avatar'] = { robot: true, hair: 0, outfit: 3, skin: '#d4efe9', hairColor: '#2b4f4a', shirt: '#4db6a3', accent: '#8ff5d2', accessory: 0 }
const avatarOf = (id: string) => charOf(id)?.avatar || FALLBACK_AVATAR

const charOf = (id: string) => props.characters.find((c) => c.id === id)

watch(
  () => [props.activeGroupId, props.tab],
  () => {
    if (props.tab === 'groups') {
      if (props.activeGroupId) selectedGroupId.value = props.activeGroupId
      else if (!selectedGroupId.value && props.groups.length) selectedGroupId.value = props.groups[0]!.id
      if (selectedGroupId.value) void loadGroup(selectedGroupId.value)
    }
  },
  { immediate: true },
)

watch(
  () => props.groups.map((g) => `${g.id}:${g.status}:${g.updatedAt}`).join('|'),
  () => {
    if (selectedGroupId.value && groupDetail.value && !planDirty.value) void loadGroup(selectedGroupId.value, true)
  },
)

// 任务详情弹窗与实时任务列表同步：SSE 更新状态/评审/返工后弹窗立即刷新（保留已拉取的完整长汇报与步骤）
watch(
  () => (detailTask.value ? props.tasks.find((t) => t.id === detailTask.value!.id) : null),
  (live) => {
    if (!live || !detailTask.value || detailTask.value.id !== live.id) return
    const d = detailTask.value
    detailTask.value = {
      ...d, ...live,
      report: (live.report?.length || 0) >= (d.report?.length || 0) ? live.report : d.report,
      steps: (live.steps?.length || 0) >= (d.steps?.length || 0) ? live.steps : d.steps,
    }
  },
  { deep: true },
)

watch(selectedGroupId, (id) => {
  planDirty.value = false
  groupReviewOpen.value = false
  replanOpen.value = false
  if (id && props.tab === 'groups') void loadGroup(id)
})

async function loadGroup(id: string, quiet = false) {
  try {
    const g = await fetchOfficeGroup(id)
    if (selectedGroupId.value !== id) return
    groupDetail.value = g
    if (!planDirty.value) {
      planSummary.value = g.summary || ''
      planItems.value = (g.planDraft || []).map((it) => ({ ...it, dependsOn: [...(it.dependsOn || [])] }))
    }
  } catch { if (!quiet) toast('加载协同单失败', { kind: 'error' }) }
}

const filteredTasks = computed(() => {
  const q = query.value.trim().toLowerCase()
  return props.tasks.filter((t) => !q || t.title.toLowerCase().includes(q) || t.prompt.toLowerCase().includes(q) || charName(t.characterId).toLowerCase().includes(q))
})

const columns = computed(() => [
  { key: 'queued', title: '排队待办', dot: '#a0aec0', items: filteredTasks.value.filter((t) => t.status === 'queued') },
  { key: 'running', title: '正在办公', dot: '#5b8def', items: filteredTasks.value.filter((t) => t.status === 'running') },
  { key: 'done', title: '已完成交付', dot: '#6bcb77', items: filteredTasks.value.filter((t) => t.status === 'done') },
  { key: 'bad', title: '异常 / 终止', dot: '#e76f51', items: filteredTasks.value.filter((t) => ['failed', 'stopped', 'skipped'].includes(t.status)) },
])

function charName(id: string) {
  return charOf(id)?.name || '成员'
}

function groupStatusLabel(s: string) {
  return ({ planning: '主管拆单中', awaiting_plan: '待你确认开工', running: '协同执行中', done: '已完成', failed: '未完成', stopped: '已停止' } as Record<string, string>)[s] || s
}

const groupReviewOpen = ref(false)
const groupReviewFeedback = ref('')
const groupReviewIds = ref<string[]>([])
const reviewBusy = ref(false)

function openGroupReview() {
  groupReviewOpen.value = !groupReviewOpen.value
  if (groupReviewOpen.value) {
    groupReviewFeedback.value = ''
    groupReviewIds.value = liveSubtasks.value.filter((t) => t.status === 'done').map((t) => t.id)
    if (!groupReviewIds.value.length) groupReviewIds.value = liveSubtasks.value.filter((t) => isTerminalStatus(t.status)).map((t) => t.id)
  }
}

function isTerminalStatus(st: string) {
  return ['done', 'failed', 'stopped', 'skipped'].includes(st)
}

function toggleGroupReviewPick(id: string) {
  groupReviewIds.value = groupReviewIds.value.includes(id) ? groupReviewIds.value.filter((x) => x !== id) : [...groupReviewIds.value, id]
}

async function submitGroupApprove() {
  const g = groupDetail.value
  if (!g || reviewBusy.value) return
  reviewBusy.value = true
  try {
    const ng = await officeReviewGroup(g.id, { approved: true })
    groupDetail.value = ng
    toast('整单已标记验收通过', { kind: 'success' })
  } catch (e: any) { toast(e?.message || '操作失败', { kind: 'error' }) } finally { reviewBusy.value = false }
}

async function submitGroupRework() {
  const g = groupDetail.value
  if (!g || reviewBusy.value) return
  if (!groupReviewIds.value.length) { toast('请至少勾选 1 个要返工的子任务', { kind: 'error' }); return }
  reviewBusy.value = true
  try {
    const ng = await officeReviewGroup(g.id, { approved: false, feedback: groupReviewFeedback.value.trim(), taskIds: [...groupReviewIds.value] })
    groupDetail.value = ng
    groupReviewOpen.value = false
    toast('已把选中的子任务退回返工，修改意见已注入执行上下文', { kind: 'success' })
  } catch (e: any) { toast(e?.message || '退回失败', { kind: 'error' }) } finally { reviewBusy.value = false }
}

const detailReviewOpen = ref(false)
const detailReviewFeedback = ref('')

async function approveDetailTask() {
  if (!detailTask.value || reviewBusy.value) return
  reviewBusy.value = true
  try {
    detailTask.value = await officeReviewTask(detailTask.value.id, { approved: true })
    toast('任务已标记验收通过', { kind: 'success' })
  } catch (e: any) { toast(e?.message || '操作失败', { kind: 'error' }) } finally { reviewBusy.value = false }
}

async function reworkDetailTask() {
  if (!detailTask.value || reviewBusy.value) return
  reviewBusy.value = true
  try {
    detailTask.value = await officeReviewTask(detailTask.value.id, { approved: false, feedback: detailReviewFeedback.value.trim() })
    detailReviewOpen.value = false
    toast('已退回返工，修改意见将随本轮执行下发', { kind: 'success' })
  } catch (e: any) { toast(e?.message || '退回失败', { kind: 'error' }) } finally { reviewBusy.value = false }
}

function openRoutinesTask(id: string) {
  const found = props.tasks.find((t) => t.id === id)
  if (found) openTaskDetail(found)
  else fetchOfficeTask(id).then((t) => { if (t) openTaskDetail(t) }).catch(() => toast('任务记录不存在', { kind: 'error' }))
}

function openRoutinesGroup(id: string) {
  activeGroupIdLocal(id)
  emit('update:tab', 'groups')
}

const reviewCfgBusy = ref(false)
const pinnedBoardCount = computed(() => (props.blackboard || []).filter((e) => e.pinned).length)

async function toggleGroupAutoReview() {
  const g = groupDetail.value
  if (!g || reviewCfgBusy.value) return
  reviewCfgBusy.value = true
  try {
    groupDetail.value = await officeUpdateGroupReviewConfig(g.id, { autoReview: !g.autoReview })
    toast(groupDetail.value.autoReview ? '已开启该协同单的自动质检回环' : '已关闭该协同单的自动质检', { kind: 'info' })
  } catch (e: any) { toast(e?.message || '设置失败', { kind: 'error' }) } finally { reviewCfgBusy.value = false }
}

async function changeGroupReviewer(ev: Event) {
  const g = groupDetail.value
  if (!g || reviewCfgBusy.value) return
  reviewCfgBusy.value = true
  try { groupDetail.value = await officeUpdateGroupReviewConfig(g.id, { reviewerId: (ev.target as HTMLSelectElement).value }) } finally { reviewCfgBusy.value = false }
}

async function setGroupMaxRounds(n: number) {
  const g = groupDetail.value
  if (!g || reviewCfgBusy.value) return
  reviewCfgBusy.value = true
  try { groupDetail.value = await officeUpdateGroupReviewConfig(g.id, { maxReviewRounds: n }) } finally { reviewCfgBusy.value = false }
}

function activeGroupIdLocal(id: string) {
  selectedGroupId.value = id
  void loadGroup(id)
}

const confirmDelId = ref('')

async function removeCard(t: OfficeTask) {
  if (t.status === 'running' || t.status === 'queued') { toast('任务还在运行或排队，请先停止再删除', { kind: 'info' }); return }
  if (confirmDelId.value !== t.id) {
    confirmDelId.value = t.id
    window.setTimeout(() => { if (confirmDelId.value === t.id) confirmDelId.value = '' }, 2600)
    return
  }
  confirmDelId.value = ''
  try { await officeDeleteTask(t.id) } catch (e: any) { toast(e?.message || '删除失败', { kind: 'error' }) }
}

function openTaskDetail(t: OfficeTask) {
  if (props.embedded) { emit('openTask', t); return }
  detailTask.value = t
  detailLoading.value = true
  detailReviewOpen.value = false
  fetchOfficeTask(t.id).then((full) => { detailTask.value = full }).finally(() => { detailLoading.value = false })
}

async function cancelDetailTask() {
  if (!detailTask.value) return
  await officeCancelTask(detailTask.value.id)
  detailTask.value = { ...detailTask.value, status: 'stopped' }
}

async function retryDetailTask() {
  if (!detailTask.value) return
  try {
    const nt = await officeRetryTask(detailTask.value.id)
    detailTask.value = nt
    toast('已重新加入任务队列', { kind: 'success' })
  } catch (e: any) { toast(e.message, { kind: 'error' }) }
}

function onDragStart(e: DragEvent, t: OfficeTask) {
  e.dataTransfer?.setData('application/x-office-task', JSON.stringify({ title: t.title, prompt: t.prompt }))
  e.dataTransfer?.setData('text/plain', t.prompt)
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy'
}

function toggleDep(itemIdx: number, depIdx: number) {
  const it = planItems.value[itemIdx]
  if (!it || depIdx >= itemIdx) return
  const list = it.dependsOn || []
  if (list.includes(depIdx)) it.dependsOn = list.filter((x) => x !== depIdx)
  else it.dependsOn = [...list, depIdx].sort((a, b) => a - b)
  planDirty.value = true
}

function setItemScopes(it: PlanDraftItem, ev: Event) {
  it.writeScopes = parseScopeText((ev.target as HTMLInputElement).value)
  planDirty.value = true
}

async function retryFailedGroup() {
  const g = groupDetail.value
  if (!g || busyGroup.value) return
  busyGroup.value = true
  try {
    await officeRetryGroupFailed(g.id)
    toast('已把失败与被跳过的子任务重新排队，按原依赖顺序补跑', { kind: 'success' })
    await loadGroup(g.id, true)
  } catch (e: any) { toast(e.message || '补跑失败', { kind: 'error' }) } finally { busyGroup.value = false }
}

async function savePlanIfDirty(): Promise<boolean> {
  const g = groupDetail.value
  if (!g) return false
  if (!planDirty.value) return true
  try {
    const ng = await officeUpdateGroupPlan(g.id, { summary: planSummary.value, items: planItems.value })
    groupDetail.value = { ...ng }
    planDirty.value = false
    return true
  } catch (e: any) {
    toast(e.message || '协同单保存失败', { kind: 'error' })
    return false
  }
}

async function startGroup() {
  const g = groupDetail.value
  if (!g || busyGroup.value) return
  busyGroup.value = true
  try {
    const ok = await savePlanIfDirty()
    if (!ok) return
    await officeStartGroup(g.id)
    toast('协同单已开工，大家回工位办公啦', { kind: 'success' })
  } catch (e: any) {
    toast(e.message || '开工失败', { kind: 'error' })
  } finally {
    busyGroup.value = false
  }
}

async function replan() {
  const g = groupDetail.value
  if (!g || busyGroup.value) return
  busyGroup.value = true
  try {
    await officeReplanGroup(g.id, replanHint.value)
    planDirty.value = false
    replanOpen.value = false
    replanHint.value = ''
    toast('已让主管重新拆解协同单')
  } catch (e: any) { toast(e.message, { kind: 'error' }) } finally { busyGroup.value = false }
}

async function cancelGroup(g: OfficeGroup) {
  await officeCancelGroup(g.id).catch((e) => toast(e.message, { kind: 'error' }))
}

function fmtTime(ts?: number | null) {
  if (!ts) return ''
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function onDetailKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && detailTask.value) detailTask.value = null
}
watch(() => props.open, (v) => { if (!v) detailTask.value = null })
watch(() => props.tab, () => { detailTask.value = null })
onMounted(() => window.addEventListener('keydown', onDetailKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onDetailKeydown))
</script>

<template>
  <Transition name="obd-slide">
    <section v-if="open" class="obd-root" :class="{ 'obd-root-tall': tab === 'brain' || tab === 'routines', 'obd-groups-tall': tab === 'groups' }">
      <header class="obd-head">
        <div v-if="!embedded" class="obd-tabs">
          <button :class="{ on: tab === 'tasks' }" @click="emit('update:tab', 'tasks')">
            <Icon name="layers" :size="13" /> 任务看板 <em>{{ tasks.length }}</em>
          </button>
          <button :class="{ on: tab === 'groups' }" @click="emit('update:tab', 'groups')">
            <Icon name="share" :size="13" /> 协同单 <em>{{ groups.length }}</em>
          </button>
          <button :class="{ on: tab === 'brain' }" @click="emit('update:tab', 'brain')">
            <Icon name="brain" :size="13" /> 大脑 <em>{{ pinnedBoardCount || (blackboard || []).length || '' }}</em>
          </button>
          <button :class="{ on: tab === 'routines' }" @click="emit('update:tab', 'routines')">
            <Icon name="clock" :size="13" /> 排班 <em>{{ (routines || []).filter((r) => r.enabled).length || '' }}</em>
          </button>
          <button :class="{ on: tab === 'outbox' }" @click="emit('update:tab', 'outbox')">
            <Icon name="folder" :size="13" /> 成果收发台 <em>{{ deliverables.length }}</em>
          </button>
        </div>

        <div v-if="tab === 'tasks'" class="obd-search">
          <input v-model="query" placeholder="搜索任务或成员…" />
        </div>
        <div class="obd-hint">{{ embedded && tab === 'tasks' ? '点击卡片在右侧抽屉查看实时进度与成果' : tab === 'tasks' ? '拖到画布上某位角色身上即可把这件任务交给 TA' : tab === 'groups' ? '主管协同单可改负责人、指令与依赖后再开工' : tab === 'routines' ? '设定周期让成员自动值班巡检，到点自动派活，可暂停或立即跑一次' : tab === 'brain' ? '全团队共享的工作记忆黑板：你写的共识会实时同步给正在干活的同事' : '所有交付报告、HTML 预览与改动文件的真实入口' }}</div>
        <button class="obd-close" :title="embedded ? '返回办公室（或点顶部「办公室」标签）' : '收起工作台'" @click="emit('close')"><Icon :name="embedded ? 'close' : 'chevron-down'" :size="15" /></button>
      </header>

      <!-- 任务看板 -->
      <div v-if="tab === 'tasks'" class="obd-kanban">
        <div v-for="col in columns" :key="col.key" class="obd-col">
          <div class="obd-col-head">
            <i :style="{ background: col.dot }"></i>
            <b>{{ col.title }}</b>
            <span>{{ col.items.length }}</span>
          </div>
          <div class="obd-col-list">
            <article
              v-for="t in col.items" :key="t.id"
              class="obd-tcard" draggable="true"
              @dragstart="onDragStart($event, t)"
              @click="openTaskDetail(t)"
            >
              <div class="obd-tc-top">
                <OfficeAvatarBadge :avatar="avatarOf(t.characterId)" :size="24" />
                <span class="obd-tc-owner" @click.stop="emit('openCharacter', t.characterId)">{{ charName(t.characterId) }}</span>
                <em class="obd-tc-mode">{{ t.isAssist ? '协作帮办' : t.kind === 'review' ? '质量审阅' : t.reworkCount ? `返工×${t.reworkCount}` : t.kind === 'summary' ? '主管汇总' : t.groupId ? '协同' : '单发' }}</em>
                <button v-if="t.status !== 'running' && t.status !== 'queued'" class="obd-tc-del" :class="{ sure: confirmDelId === t.id }" :title="confirmDelId === t.id ? '再次点击确认删除' : '删除这条记录'" @click.stop="removeCard(t)">{{ confirmDelId === t.id ? '确认' : '×' }}</button>
              </div>
              <h4>{{ t.title }}</h4>
              <p v-if="t.status === 'failed' && t.error" class="err">{{ t.error }}</p>
              <div class="obd-tc-foot">
                <span>{{ shortModelName(t.usage?.model || t.model).slice(0, 18) }}</span>
                <span>{{ t.steps?.length || 0 }} 步 · {{ fmtTime(t.updatedAt) }}</span>
              </div>
            </article>
            <div v-if="!col.items.length" class="obd-col-empty">暂无卡片</div>
          </div>
        </div>
      </div>

      <!-- 协同单 -->
      <div v-else-if="tab === 'groups'" class="obd-groups">
        <aside class="obd-glist">
          <div v-if="!groups.length" class="obd-gempty">还没有协同单。底部选「主管协同」模式发一句话试试。</div>
          <button v-for="g in groups" :key="g.id" class="obd-gitem" :class="{ on: selectedGroupId === g.id }" @click="selectedGroupId = g.id">
            <div class="obd-gi-top"><span class="g-status" :class="'gs-' + g.status">{{ groupStatusLabel(g.status) }}</span><small>{{ fmtTime(g.updatedAt) }}</small></div>
            <b>{{ g.title }}</b>
            <small class="obd-gi-prog">子任务 {{ (g.taskIds || []).filter((id) => tasks.find((t) => t.id === id)?.status === 'done').length }}/{{ (g.taskIds || []).length }}</small>
          </button>
        </aside>

        <div class="obd-gdetail">
          <template v-if="groupDetail">
            <div class="obd-gd-head">
              <div class="obd-gd-title">
                <b>{{ groupDetail.title }}</b>
                <span class="g-status" :class="'gs-' + groupDetail.status">{{ groupStatusLabel(groupDetail.status) }}</span>
              </div>
              <div class="obd-gd-btns">
                <button v-if="groupCanRetryFailed({ ...groupDetail, subtasks: liveSubtasks })" class="soft retry" :disabled="busyGroup" @click="retryFailedGroup">↻ 一键补跑未成功项</button>
                <template v-if="groupDetail.status === 'done'">
                  <button v-if="groupDetail.reviewStatus !== 'approved'" class="soft ok" :disabled="reviewBusy" @click="submitGroupApprove">✓ 验收通过</button>
                  <span v-else class="obd-approved-tag">已验收 ✓</span>
                  <button class="soft warn" @click="openGroupReview">退回返工</button>
                </template>
                <button v-if="groupDetail.mode === 'manager'" class="soft" :class="{ on: groupDetail.autoReview }" :disabled="reviewCfgBusy" title="开启后子任务先经质量审阅员挑刺，不合格自动退回返工再汇总" @click="toggleGroupAutoReview">质检回环：{{ groupDetail.autoReview ? '开' : '关' }}</button>
                <button v-if="['planning', 'running', 'awaiting_plan'].includes(groupDetail.status)" class="ghost danger" @click="cancelGroup(groupDetail)">取消协同</button>
                <template v-if="groupDetail.status === 'awaiting_plan'">
                  <button class="soft" @click="replanOpen = !replanOpen">重新拆</button>
                  <button class="primary" :disabled="busyGroup" @click="startGroup">{{ busyGroup ? '处理中…' : '确认开工 ▶' }}</button>
                </template>
              </div>
            </div>

            <div v-if="replanOpen && groupDetail.status === 'awaiting_plan'" class="obd-replan-bar">
              <input v-model="replanHint" placeholder="告诉主管哪里要改，例如：拆成 3 步、让唐棠负责视觉…（留空重新拆）" @keydown.enter="replan" />
              <button class="primary" :disabled="busyGroup" @click="replan">重新拆解</button>
            </div>

            <!-- 拆单中 -->
            <div v-if="groupDetail.status === 'planning'" class="obd-planning">
              <div class="obd-planning-pulse">
                <OfficeAvatarBadge :avatar="avatarOf(groupDetail.managerId)" :size="46" phase="thinking" />
                <div><b>{{ charName(groupDetail.managerId) }} 正在拆解协同单…</b><p>正在按成员专长分配任务、梳理依赖顺序与验收标准</p></div>
              </div>
            </div>

            <!-- 待审计划编辑 -->
            <div v-else-if="groupDetail.status === 'awaiting_plan'" class="obd-plan-edit">
              <label class="obd-plan-sum">
                <span>协同思路（点输入框直接改，开工前会自动保存）</span>
                <input v-model="planSummary" @input="planDirty = true" />
              </label>
              <div class="obd-plan-items">
                <div v-for="(it, idx) in planItems" :key="idx" class="obd-plan-row">
                  <div class="obd-pr-idx">T{{ idx + 1 }}</div>
                  <div class="obd-pr-body">
                    <div class="obd-pr-line1">
                      <input v-model="it.title" class="title" placeholder="子任务标题" @input="planDirty = true" />
                      <select v-model="it.assigneeId" class="assignee" @change="planDirty = true">
                        <option v-for="cid in (groupDetail.candidateIds.length ? groupDetail.candidateIds : characters.map((c) => c.id))" :key="cid" :value="cid">{{ charName(cid) }}</option>
                      </select>
                    </div>
                    <textarea v-model="it.prompt" rows="2" placeholder="给执行者的具体指令…" @input="planDirty = true" />
                    <div class="obd-pr-line3">
                      <input v-model="it.expected" placeholder="验收标准 / 交付物（可选）" @input="planDirty = true" />
                      <div class="obd-deps">
                        <span>依赖:</span>
                        <button v-for="d in idx" :key="d" type="button" :class="{ on: it.dependsOn.includes(d - 1) }" @click="toggleDep(idx, d - 1)">T{{ d }}</button>
                        <em v-if="!it.dependsOn.length">可并行</em>
                      </div>
                    </div>
                    <div class="obd-pr-scope">
                      <span>写入范围</span>
                      <input :value="formatScopeText(it.writeScopes)" placeholder="如 src/ui/**, docs/*.md（可选，范围重叠会自动排队）" @input="setItemScopes(it, $event)" />
                    </div>
                  </div>
                  <button class="obd-del" title="删除该子任务" @click="planItems.splice(idx, 1); planDirty = true"><Icon name="trash" :size="13" /></button>
                </div>
                <button class="obd-add-item" @click="planItems.push({ title: '新增子任务', prompt: '', expected: '', assigneeId: groupDetail.candidateIds[0] || '', dependsOn: [] }); planDirty = true">+ 加一个子任务</button>
              </div>
              <div class="obd-plan-foot">
                <button class="soft" :disabled="!planDirty" @click="savePlanIfDirty().then((ok) => { if (ok) toast('协同单修改已保存', { kind: 'success' }) })">保存修改</button>
                <span v-if="planDirty" class="dirty-tip">有未保存修改（点开工也会自动带上）</span>
              </div>
            </div>

            <div v-if="groupReviewOpen && groupDetail.status === 'done'" class="obd-group-review-bar">
              <b>退回返工设置</b>
              <textarea v-model="groupReviewFeedback" rows="2" placeholder="写清这次哪里要改（例如：登录流程补充异常态文案、图表配色再柔和些）…会注入返工任务上下文" />
              <div class="obd-gr-picks">
                <span class="muted">选择返工子任务：</span>
                <button v-for="t in liveSubtasks" :key="t.id" type="button" class="obd-gr-chip" :class="{ on: groupReviewIds.includes(t.id), dis: !isTerminalStatus(t.status) }" @click="isTerminalStatus(t.status) && toggleGroupReviewPick(t.id)">
                  {{ groupReviewIds.includes(t.id) ? '✓ ' : '' }}{{ t.title.slice(0, 14) }}{{ t.reworkCount ? `（已返工${t.reworkCount}次）` : '' }}
                </button>
              </div>
              <div class="obd-gr-btns">
                <button class="soft" @click="groupReviewOpen = false">取消</button>
                <button class="primary warn-btn" :disabled="reviewBusy || !groupReviewIds.length" @click="submitGroupRework">{{ reviewBusy ? '处理中…' : `退回所选 ${groupReviewIds.length} 项并立即返工` }}</button>
              </div>
            </div>

            <!-- 执行与结果 DAG -->
            <div v-if="groupDetail.mode === 'manager' && groupDetail.autoReview && groupDetail.status !== 'awaiting_plan'" class="obd-ar-strip">
              <span>质量审阅员</span>
              <select class="obd-ar-sel" :value="groupDetail.reviewerId || ''" :disabled="reviewCfgBusy" @change="changeGroupReviewer">
                <option value="">自动指派质量部成员</option>
                <option v-for="c in characters" :key="c.id" :value="c.id">{{ c.name }} · {{ c.role }}</option>
              </select>
              <span class="obd-ar-rnd-lab">返工轮数上限</span>
              <button type="button" class="obd-ar-pill" :class="{ on: (groupDetail.maxReviewRounds || 1) === 1 }" @click="setGroupMaxRounds(1)">1 轮</button>
              <button type="button" class="obd-ar-pill" :class="{ on: groupDetail.maxReviewRounds === 2 }" @click="setGroupMaxRounds(2)">2 轮</button>
            </div>
            <div v-if="groupDetail.status !== 'awaiting_plan'" class="obd-dag-wrap">
              <div v-if="groupDetail.reviewSummary" class="obd-review-banner" :class="{ pass: groupDetail.reviewPassed }">
                <span>{{ groupDetail.reviewPassed ? '✓' : '↻' }} {{ groupDetail.reviewSummary }}</span>
                <button v-if="groupDetail.reviewTaskId" type="button" @click="openRoutinesTask(groupDetail.reviewTaskId!)">查看审阅报告 →</button>
              </div>
              <div v-if="groupDetail.summary" class="obd-g-summary">协同思路：{{ groupDetail.summary }}</div>
              <div class="obd-dag-grid">
                <article v-for="(t, i) in liveSubtasks" :key="t.id" class="obd-dag-node" @click="openTaskDetail(t)">
                  <div class="obd-dn-head">
                    <span class="t-index">T{{ i + 1 }}</span>
                    <OfficeAvatarBadge :avatar="avatarOf(t.characterId)" :size="24" />
                    <b>{{ charName(t.characterId) }}</b>
                    <span class="mini-status" :class="'st-' + t.status">{{ taskStatusMeta(t.status).label }}</span>
                  </div>
                  <div class="obd-review-badges">
                    <em v-if="t.reworkCount" class="rw">返工 ×{{ t.reworkCount }}</em>
                    <em v-if="t.reviewStatus === 'approved'" class="ok">已验收 ✓</em>
                  </div>
                  <div class="obd-dn-title">{{ t.title }}</div>
                  <div v-if="t.dependsOn?.length" class="obd-dn-deps">
                    接上游：
                    <em v-for="dep in t.dependsOn" :key="dep">T{{ (groupDetail.taskIds || []).indexOf(dep) + 1 }}</em>
                  </div>
                  <p v-if="t.waitingReason" class="obd-wait-reason">{{ t.waitingReason }}</p>
                  <div v-if="t.writeScopes?.length || t.useWorktree" class="obd-scope-mini">
                    <span v-for="sc in (t.writeScopes || [])" :key="sc">{{ sc }}</span>
                    <em v-if="t.useWorktree">工作树隔离</em>
                  </div>
                  <p v-if="t.error" class="err">{{ t.error }}</p>
                  <p v-else-if="t.report" class="report">{{ t.report.slice(0, 110) }}</p>
                </article>

                <article v-if="liveSummaryTask" class="obd-dag-node summary-node" @click="liveSummaryTask && openTaskDetail(liveSummaryTask)">
                  <div class="obd-dn-head">
                    <span class="t-index gold">★</span>
                    <OfficeAvatarBadge :avatar="avatarOf(groupDetail.managerId)" :size="24" />
                    <b>主管汇总验收</b>
                    <span class="mini-status" :class="'st-' + liveSummaryTask.status">{{ taskStatusMeta(liveSummaryTask.status).label }}</span>
                  </div>
                  <p class="report">{{ (liveSummaryTask.report || liveSummaryTask.liveText || '等待子任务完成后汇总…').slice(0, 180) }}</p>
                </article>
              </div>
              <div v-if="groupDetail.error && groupDetail.status === 'failed'" class="obd-err-bar">{{ groupDetail.error }}</div>
            </div>
          </template>
          <div v-else class="obd-gempty big">选择左侧一份协同单查看详情</div>
        </div>
      </div>

      <OfficeBlackboardPanel
        v-else-if="tab === 'brain'"
        :items="blackboard"
        :characters="characters"
        :auto-review="autoReview"
        :peer-assist="peerAssist"
        @settings-updated="emit('settingsUpdated', $event)"
        @open-task="openRoutinesTask"
      />

      <OfficeRoutinesPanel
        v-else-if="tab === 'routines'"
        :routines="routines"
        :characters="characters"
        :workspaces="workspaces"
        :routines-enabled="routinesEnabled"
        @open-task="openRoutinesTask"
        @open-group="openRoutinesGroup"
        @settings-updated="emit('settingsUpdated', $event)"
      />

      <!-- 成果收发台 -->
      <div v-else-if="tab === 'outbox'" class="obd-outbox">
        <div v-if="!deliverables.length" class="obd-outbox-empty">
          <Icon name="folder" :size="32" />
          <p>收发台还是空的。成员完成任务后，汇报、HTML 预览和改动文件都会落到这里。</p>
        </div>
        <div v-else class="obd-out-grid">
          <article v-for="d in deliverables" :key="d.taskId" class="obd-out-card">
            <div class="obd-ocr-banner">
              <Icon :name="d.items.some((i) => i.kind === 'html') ? 'globe' : 'file'" :size="22" />
              <button title="查看负责人" @click="emit('openCharacter', d.characterId)">{{ charName(d.characterId) }}</button>
            </div>
            <div class="obd-ocr-body">
              <h4>{{ d.title }}</h4>
              <p>{{ d.report || '点击查看完整交付内容' }}</p>
              <div class="obd-ocr-items">
                <button v-for="item in d.items" :key="item.index" class="chip" :class="{ html: item.kind === 'html' }" @click="emit('openDeliverable', { taskId: d.taskId, index: item.index, name: item.name })">
                  <Icon :name="item.kind === 'html' ? 'external' : 'file'" :size="11" /> {{ item.name }}
                </button>
              </div>
            </div>
          </article>
        </div>
      </div>

      <!-- 任务详情浮层 -->
      <Teleport to="body">
      <div v-if="detailTask" class="obd-task-modal-mask" @mousedown.self="detailTask = null">
        <div class="obd-task-modal">
          <div class="obd-tm-head">
            <b>任务详情</b>
            <span class="mini-status" :class="'st-' + detailTask.status">{{ taskStatusMeta(detailTask.status).label }}</span>
            <button class="obd-close" @click="detailTask = null"><Icon name="close" :size="15" /></button>
          </div>
          <div class="obd-tm-body">
            <div class="obd-tm-assignee">
              <OfficeAvatarBadge :avatar="avatarOf(detailTask.characterId)" :size="30" />
              <div><b>{{ charName(detailTask.characterId) }}</b><small>{{ shortModelName(detailTask.usage?.model || detailTask.model) }} · 思考 {{ detailTask.thinking }}</small></div>
            </div>
            <h4>{{ detailTask.title }}</h4>
            <pre class="obd-pre">{{ detailTask.prompt }}</pre>
            <div v-if="detailTask.waitingReason" class="obd-wait-reason block">⏳ {{ detailTask.waitingReason }}</div>
            <div v-if="detailTask.error" class="obd-err-bar">{{ detailTask.error }}</div>
            <div v-if="detailTask.writeScopes?.length" class="obd-scope-mini block"><span v-for="sc in detailTask.writeScopes" :key="sc">{{ sc }}</span></div>
            <div v-if="detailTask.liveText && detailTask.status === 'running'" class="obd-live">正在输出：{{ detailTask.liveText.slice(-500) }}</div>
            <div class="obd-tm-sub">执行轨迹（{{ detailTask.steps?.length || 0 }}）</div>
            <div v-if="detailLoading" class="obd-tm-sub">加载中…</div>
            <div v-for="(s, i) in (detailTask.steps || []).slice(-25)" :key="i" class="obd-step" :class="{ bad: s.ok === false }">
              <span>{{ s.done ? '✓' : '•' }}</span>{{ s.text }}
            </div>
            <template v-if="detailTask.report">
              <div class="obd-tm-sub">{{ detailTask.kind === 'review' ? '质检结论' : detailTask.kind === 'summary' ? '汇总汇报' : '汇报' }}</div>
              <pre class="obd-pre report">{{ detailTask.report }}</pre>
            </template>
            <div v-if="detailTask.deliverables?.length" class="obd-ocr-items">
              <button v-for="d in detailTask.deliverables" :key="d.index" class="chip" @click="emit('openDeliverable', { taskId: detailTask.id, index: d.index, name: d.name })">{{ d.name }}</button>
            </div>
            <OfficeWorktreeCard v-if="detailTask.worktree || detailTask.useWorktree" :task-id="detailTask.id" :worktree="detailTask.worktree" @updated="(w) => { if (detailTask) detailTask = { ...detailTask, worktree: w } }" />
            <OfficeHandoffBar :task="detailTask" :tasks="tasks" :characters="characters" @select-task="openTaskDetail" @handoff-created="openTaskDetail" />
            <div v-if="detailTask.kind !== 'review' && isTerminalStatus(detailTask.status)" class="obd-tm-review">
              <div class="obd-rv-row">
                <b>交付验收</b>
                <span v-if="detailTask.reworkCount" class="obd-tag-rw">第 {{ detailTask.reworkCount }} 次返工后交付</span>
                <span v-if="detailTask.reviewStatus === 'approved'" class="obd-tag-ok">已验收 ✓</span>
              </div>
              <div v-if="detailTask.reviews?.length" class="obd-rv-list">
                <div v-for="(rv, ri) in detailTask.reviews.slice().reverse().slice(0, 3)" :key="ri" class="obd-rv-item" :class="{ no: !rv.approved }">
                  <span>{{ rv.approved ? '✓ 通过' : '↩ 退回' }} · {{ rv.reviewer }}</span><p>{{ rv.feedback }}</p>
                </div>
              </div>
              <div v-if="detailReviewOpen" class="obd-rv-form">
                <input v-model="detailReviewFeedback" placeholder="写清修改要求（例如：再精简一半字数、补上对比表）…" @keydown.enter="reworkDetailTask" />
                <button class="soft warn-btn" :disabled="reviewBusy" @click="reworkDetailTask">确认返工</button>
              </div>
            </div>
          </div>
          <div class="obd-tm-foot">
            <button v-if="detailTask.status === 'running' || detailTask.status === 'queued'" class="ghost danger" @click="cancelDetailTask">停止任务</button>
            <template v-if="detailTask.kind !== 'review' && isTerminalStatus(detailTask.status)">
              <button class="soft ok" :disabled="reviewBusy" @click="approveDetailTask">✓ 验收通过</button>
              <button class="soft warn" @click="detailReviewOpen = !detailReviewOpen; detailReviewFeedback = ''">退回返工</button>
              <button class="soft" :disabled="reviewBusy" @click="retryDetailTask">↻ 重试此任务</button>
            </template>
            <button class="soft" @click="emit('openCharacter', detailTask.characterId); detailTask = null">找 {{ charName(detailTask.characterId) }} 私聊</button>
          </div>
        </div>
      </div>
      </Teleport>
    </section>
  </Transition>
</template>

<style scoped>
.obd-root {
  height: clamp(190px, 33vh, 290px);
  margin-bottom: 6px;
  flex: none;
  display: flex; flex-direction: column;
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 16px;
  margin-top: 8px;
  overflow: hidden;
  box-shadow: 0 -10px 30px rgba(0, 0, 0, 0.12);
}
.obd-slide-enter-active, .obd-slide-leave-active { transition: opacity 0.2s, transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1); }
.obd-slide-enter-from, .obd-slide-leave-to { opacity: 0; transform: translateY(14px); }

.obd-root { container-type: inline-size; }
.obd-head { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-bottom: 1px solid var(--line); flex: none; min-width: 0; }
.obd-tabs { display: flex; gap: 4px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.obd-tabs::-webkit-scrollbar { display: none; }
.obd-tabs button {
  display: inline-flex; align-items: center; gap: 5px; padding: 5px 10px; border-radius: 8px;
  border: none; background: transparent; color: var(--txt-dim); font-size: 12px; cursor: pointer;
  white-space: nowrap; flex: none;
}
@container (max-width: 720px) {
  .obd-hint, .obd-search { display: none; }
  .obd-tabs { flex: 1 1 auto; }
  .obd-tabs button { padding: 5px 8px; font-size: 11.5px; }
}
.obd-tabs button.on { background: var(--surface-2); color: var(--txt); font-weight: 600; }
.obd-tabs em { font-style: normal; font-size: 11px; color: var(--accent); }
.obd-search input { width: 240px; padding: 5px 9px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11px; outline: none; }
.obd-hint { font-size: 10.5px; color: var(--txt-dim); flex: 1; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.obd-close { width: 26px; height: 26px; border-radius: 7px; border: none; background: transparent; color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; flex: none; }
.obd-close:hover { background: var(--surface); color: var(--txt); }

.obd-kanban { flex: 1; min-height: 0; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; padding: 12px; overflow: hidden; }
.obd-col { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--surface); border-radius: 11px; padding: 8px; overflow: hidden; }
.obd-col-head { display: flex; align-items: center; gap: 6px; padding: 2px 4px 7px; font-size: 11.5px; }
.obd-col-head i { width: 7px; height: 7px; border-radius: 50%; }
.obd-col-head b { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 12.5px; }
.obd-col-head span { font-size: 10.5px; color: var(--txt-dim); flex: none; padding: 0 5px; border-radius: 6px; background: rgba(128,128,128,0.1); }
.obd-col-list { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
.obd-tcard { min-width: 0; background: var(--bg); border: 1px solid var(--line); border-radius: 9px; padding: 8px 9px; cursor: pointer; transition: border-color 0.15s, transform 0.15s; }
.obd-tcard:hover { border-color: var(--accent); transform: translateY(-1px); }
.obd-tcard[draggable='true']:active { cursor: grabbing; }
.obd-tc-top { display: flex; align-items: center; gap: 5px; min-width: 0; }
.obd-tc-del { flex: none; min-width: 20px; height: 20px; padding: 0 4px; border: none; border-radius: 5px; background: transparent; color: var(--txt-dim); font-size: 12px; cursor: pointer; transition: background .15s, color .15s, transform .15s; }
.obd-tc-del:hover { background: rgba(239,68,68,0.12); color: #ef4444; }
.obd-tc-del.sure { background: #ef4444; color: #fff; font-size: 10px; }
.obd-tc-del:active { transform: scale(.92); }
.obd-tc-owner { font-size: 11.5px; font-weight: 600; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.obd-tc-mode { flex: none; white-space: nowrap; font-style: normal; font-size: 10px; color: var(--txt-dim); background: var(--surface-2); padding: 1px 4px; border-radius: 5px; }
.obd-tcard h4 { margin: 6px 0 5px; font-size: 12.5px; line-height: 1.45; font-weight: 600; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.obd-tcard p.err { margin: 0 0 4px; color: #e76f51; font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.obd-tc-foot { display: flex; justify-content: space-between; gap: 8px; font-size: 10.5px; color: var(--txt-dim); margin-top: 4px; }
.obd-tc-foot span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.obd-col-empty { text-align: center; font-size: 10.5px; color: var(--txt-dim); padding: 14px 0; }

.obd-groups { flex: 1; min-height: 0; display: flex; }
.obd-glist { width: 230px; flex: none; overflow-y: auto; border-right: 1px solid var(--line); padding: 8px; display: flex; flex-direction: column; gap: 5px; }
.obd-gitem { text-align: left; padding: 8px 9px; border-radius: 9px; border: 1px solid transparent; background: var(--surface); color: var(--txt); cursor: pointer; display: flex; flex-direction: column; gap: 4px; }
.obd-gitem.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.08); }
.obd-gi-top { display: flex; justify-content: space-between; align-items: center; }
.obd-gi-top small { font-size: 9.5px; color: var(--txt-dim); }
.obd-gitem b { font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.obd-gi-prog { font-size: 10px; color: var(--txt-dim); }
.g-status { font-size: 9.5px; padding: 1px 6px; border-radius: 5px; background: var(--surface-3); color: var(--txt-dim); }
.gs-planning { background: rgba(155,114,207,0.18); color: #b392f5; }
.gs-awaiting_plan { background: rgba(244,162,97,0.2); color: #f4a261; }
.gs-running { background: rgba(91,141,239,0.18); color: #6ea3ff; }
.gs-done { background: rgba(107,203,119,0.16); color: #6bcb77; }
.gs-failed { background: rgba(231,111,81,0.18); color: #e76f51; }

.obd-gdetail { flex: 1; min-width: 0; overflow-y: auto; padding: 10px 14px; position: relative; }
.obd-root.obd-groups-tall { height: clamp(230px, 40vh, 340px); }
.obd-gd-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 10px; margin-bottom: 8px; }
.obd-gd-title { display: flex; flex: 1 1 160px; align-items: center; gap: 8px; min-width: 0; }
.obd-gd-title b { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 460px; min-width: 0; }
.obd-gd-title .g-status { flex: none; }
.obd-gd-btns { display: flex; flex-wrap: wrap; gap: 6px; flex: none; }
.obd-gd-btns button, .obd-plan-foot button, .obd-replan-bar button {
  padding: 5px 12px; border-radius: 8px; font-size: 11.5px; font-weight: 600; cursor: pointer; border: 1px solid var(--line);
  white-space: nowrap; flex: none;
}
.obd-gd-btns .primary, .obd-replan-bar .primary { background: var(--accent); color: #fff; border-color: var(--accent); }
.obd-gd-btns .soft, .obd-plan-foot button.soft { background: var(--surface-2); color: var(--txt); }
.obd-gd-btns .ghost, button.ghost { background: transparent; color: var(--txt-dim); border-color: var(--line); }
.danger { color: #e76f51 !important; }

.obd-replan-bar { display: flex; gap: 6px; margin-bottom: 10px; }
.obd-replan-bar input { flex: 1; padding: 6px 9px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; }
.obd-planning { display: flex; align-items: center; justify-content: center; padding: 36px; }
.obd-planning-pulse { display: flex; align-items: center; gap: 14px; }
.obd-planning-pulse b { font-size: 13.5px; }
.obd-planning-pulse p { margin: 4px 0 0; font-size: 11px; color: var(--txt-dim); }

.obd-plan-sum { display: block; margin-bottom: 8px; }
.obd-plan-sum span { display: block; font-size: 10.5px; color: var(--txt-dim); margin-bottom: 4px; }
.obd-plan-sum input { width: 100%; box-sizing: border-box; padding: 6px 9px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; }
.obd-plan-items { display: flex; flex-direction: column; gap: 7px; }
.obd-plan-row { display: flex; align-items: flex-start; gap: 8px; padding: 8px; border-radius: 10px; background: var(--surface); border: 1px solid var(--line); }
.obd-pr-idx { width: 28px; height: 24px; border-radius: 7px; background: rgba(var(--accent-rgb), 0.14); color: var(--accent); font-weight: 700; font-size: 11px; display: flex; align-items: center; justify-content: center; flex: none; margin-top: 1px; }
.obd-pr-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
.obd-pr-line1 { display: flex; gap: 6px; }
.obd-pr-line1 .title { flex: 1; min-width: 0; padding: 5px 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 11.5px; font-weight: 600; }
.obd-pr-line1 .assignee { width: 130px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 11px; }
.obd-plan-row textarea, .obd-pr-line3 input { padding: 5px 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 11px; font-family: inherit; resize: vertical; }
.obd-pr-line3 { display: flex; gap: 8px; align-items: center; }
.obd-pr-line3 input { flex: 1; min-width: 0; }
.obd-deps { display: flex; align-items: center; gap: 4px; font-size: 10px; color: var(--txt-dim); flex: none; }
.obd-deps button { padding: 2px 6px; border-radius: 5px; border: 1px solid var(--line); background: var(--bg); color: var(--txt-dim); font-size: 10px; cursor: pointer; }
.obd-deps button.on { border-color: var(--accent); color: var(--accent); }
.obd-deps em { font-style: normal; font-size: 9.5px; color: #6bcb77; }
.obd-del { border: none; background: none; color: var(--txt-dim); cursor: pointer; padding: 4px; }
.obd-add-item { align-self: flex-start; border: 1px dashed var(--line); background: transparent; color: var(--accent); border-radius: 8px; padding: 5px 10px; font-size: 11px; cursor: pointer; }
.obd-plan-foot { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.dirty-tip { font-size: 10.5px; color: #f4a261; }

.obd-g-summary { font-size: 11px; color: var(--txt-dim); margin-bottom: 8px; }
.obd-dag-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 8px; }
.obd-dag-node { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 9px 10px; cursor: pointer; transition: border-color 0.15s; }
.obd-dag-node:hover { border-color: var(--accent); }
.obd-dag-node.summary-node { border-color: rgba(255, 209, 102, 0.45); background: linear-gradient(135deg, rgba(255, 209, 102, 0.07), var(--surface)); }
.obd-dn-head { display: flex; align-items: center; gap: 6px; font-size: 11px; }
.t-index { width: 22px; height: 20px; border-radius: 5px; background: rgba(var(--accent-rgb), 0.14); color: var(--accent); font-size: 10px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; }
.t-index.gold { background: #ffd16633; color: #e0a526; }
.mini-status { margin-left: auto; font-size: 10px; color: var(--txt-dim); }
.mini-status.st-done { color: #6bcb77; } .mini-status.st-running { color: #5b8def; } .mini-status.st-failed { color: #e76f51; }
.obd-dn-title { font-size: 12px; font-weight: 600; margin: 6px 0 4px; }
.obd-dn-deps { font-size: 10px; color: var(--txt-dim); }
.obd-dn-deps em { font-style: normal; color: var(--accent); background: rgba(var(--accent-rgb), 0.1); border-radius: 4px; padding: 1px 4px; margin-right: 3px; }
.obd-dag-node p.report { margin: 5px 0 0; font-size: 10.5px; color: var(--txt-dim); line-height: 1.5; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.obd-dag-node p.err { margin: 4px 0 0; font-size: 10.5px; color: #e76f51; }
.obd-gempty { color: var(--txt-dim); font-size: 11px; padding: 14px 6px; line-height: 1.6; }
.obd-gempty.big { padding: 50px 20px; text-align: center; }
.obd-err-bar { margin-top: 8px; padding: 7px 10px; border-radius: 8px; background: rgba(231,111,81,0.12); color: #e76f51; font-size: 11px; }

.obd-outbox { flex: 1; overflow-y: auto; padding: 10px 12px; }
.obd-outbox-empty { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; color: var(--txt-dim); gap: 8px; }
.obd-outbox-empty p { font-size: 11.5px; margin: 0; }
.obd-out-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
.obd-out-card { border-radius: 11px; overflow: hidden; border: 1px solid var(--line); background: var(--surface); }
.obd-ocr-banner { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; background: linear-gradient(120deg, rgba(77,182,163,0.18), rgba(91,141,239,0.12)); color: #4db6a3; }
.obd-ocr-banner button { border: none; background: rgba(0,0,0,0.18); color: var(--txt); font-size: 10.5px; border-radius: 6px; padding: 2px 8px; cursor: pointer; }
.obd-ocr-body { padding: 9px 11px; }
.obd-ocr-body h4 { margin: 0 0 4px; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.obd-ocr-body p { margin: 0 0 8px; font-size: 10.5px; color: var(--txt-dim); line-height: 1.5; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.obd-ocr-items { display: flex; flex-wrap: wrap; gap: 5px; }
.obd-ocr-items .chip { display: inline-flex; align-items: center; gap: 4px; padding: 4px 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 10.5px; cursor: pointer; }
.obd-ocr-items .chip:hover { border-color: var(--accent); }
.obd-ocr-items .chip.html { border-color: rgba(77,182,163,0.45); color: #4db6a3; }

.obd-task-modal-mask { position: fixed; inset: 0; z-index: 2800; background: rgba(8,10,20,0.55); display: flex; align-items: center; justify-content: center; }
.obd-task-modal { width: min(640px, 92vw); max-height: 84vh; display: flex; flex-direction: column; border-radius: 16px; background: var(--bg); border: 1px solid var(--line); overflow: hidden; color: var(--txt); }
.obd-tm-head { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--line); }
.obd-tm-head .obd-close { margin-left: auto; }
.obd-tm-body { flex: 1; overflow-y: auto; padding: 14px 16px; }
.obd-tm-assignee { display: flex; align-items: center; gap: 8px; }
.obd-tm-assignee div { display: flex; flex-direction: column; }
.obd-tm-assignee b { font-size: 12.5px; }
.obd-tm-assignee small { font-size: 10.5px; color: var(--txt-dim); }
.obd-tm-body h4 { font-size: 15px; margin: 10px 0 8px; }
.obd-pre { margin: 0 0 10px; padding: 10px 12px; border-radius: 10px; background: var(--surface); font-family: inherit; font-size: 12px; line-height: 1.65; white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow-y: auto; }
.obd-tm-sub { font-size: 11.5px; font-weight: 600; color: var(--txt-dim); margin: 10px 0 6px; }
.obd-step { font-size: 11.5px; color: var(--txt-dim); padding: 3px 0; }
.obd-step span { color: #6bcb77; margin-right: 6px; }
.obd-step.bad, .obd-step.bad span { color: #e76f51; }
.obd-live { padding: 8px 10px; border-radius: 8px; background: rgba(var(--accent-rgb), 0.1); font-size: 11.5px; margin-bottom: 8px; }
.obd-tm-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 11px 16px; border-top: 1px solid var(--line); }
.obd-tm-foot button { padding: 6px 13px; border-radius: 8px; font-size: 12px; cursor: pointer; border: 1px solid var(--line); background: var(--surface-2); color: var(--txt); }
.obd-wait-reason { font-size: 10.5px; color: #d48c1e; background: rgba(224,159,62,0.1); border-radius: 6px; padding: 4px 6px; margin: 5px 0 0; }
.obd-wait-reason.block { margin: 8px 0 0; padding: 7px 9px; }
.obd-scope-mini { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.obd-scope-mini.block { margin-top: 8px; }
.obd-scope-mini span, .obd-scope-mini em { font-size: 9.5px; font-style: normal; padding: 1px 6px; border-radius: 5px; background: var(--surface-2); color: var(--txt-dim); }
.obd-scope-mini em { color: #9b5de5; background: rgba(155,93,229,0.12); }
.obd-pr-scope { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
.obd-pr-scope span { font-size: 10.5px; color: var(--txt-dim); flex: none; }
.obd-pr-scope input { flex: 1; min-width: 0; height: 26px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 11px; padding: 0 8px; }
.obd-gd-btns .retry { border-color: rgba(224,159,62,0.5); color: #d48c1e; }
.obd-approved-tag { font-size: 11px; font-weight: 700; color: #3fa65a; padding: 0 6px; }
.obd-gd-btns .soft.ok { color: #3fa65a; border-color: rgba(107,203,119,0.4); }
.obd-gd-btns .soft.warn { color: #d48c1e; border-color: rgba(224,159,62,0.45); }
.obd-group-review-bar { margin: 8px 12px 0; padding: 10px 12px; border-radius: 11px; background: rgba(224,159,62,0.08); border: 1px solid rgba(224,159,62,0.35); display: flex; flex-direction: column; gap: 7px; }
.obd-group-review-bar b { font-size: 12px; color: #d48c1e; }
.obd-group-review-bar textarea { width: 100%; box-sizing: border-box; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--txt); padding: 7px 9px; font-size: 12px; resize: vertical; }
.obd-gr-picks { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; }
.obd-gr-picks .muted { font-size: 11px; color: var(--txt-dim); margin-right: 4px; }
.obd-gr-chip { padding: 3px 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--txt-dim); font-size: 10.5px; cursor: pointer; }
.obd-gr-chip.on { border-color: #e09f3e; background: rgba(224,159,62,0.14); color: var(--txt); font-weight: 600; }
.obd-gr-chip.dis { opacity: 0.45; cursor: not-allowed; }
.obd-gr-btns { display: flex; justify-content: flex-end; gap: 7px; }
.warn-btn { background: #d48c1e !important; color: #fff !important; border-color: #d48c1e !important; }
.obd-review-badges { display: flex; gap: 5px; margin-top: 5px; min-height: 0; }
.obd-review-badges em { font-size: 9.5px; font-style: normal; padding: 1px 5px; border-radius: 5px; }
.obd-review-badges em.rw { color: #9b5de5; background: rgba(155,93,229,0.13); font-weight: 700; }
.obd-review-badges em.ok { color: #3fa65a; background: rgba(107,203,119,0.14); font-weight: 700; }
.obd-tm-review { margin-top: 10px; padding: 9px 10px; border-radius: 11px; background: var(--surface); border: 1px solid var(--line); }
.obd-rv-row { display: flex; align-items: center; gap: 7px; font-size: 11.5px; flex-wrap: wrap; }
.obd-tag-rw { font-size: 10px; color: #9b5de5; font-weight: 600; }
.obd-tag-ok { font-size: 10px; color: #3fa65a; font-weight: 700; }
.obd-rv-list { margin-top: 7px; display: flex; flex-direction: column; gap: 5px; }
.obd-rv-item { padding: 6px 8px; border-radius: 7px; background: rgba(107,203,119,0.07); font-size: 10.5px; }
.obd-rv-item.no { background: rgba(224,159,62,0.09); }
.obd-rv-item span { font-weight: 600; color: var(--txt-dim); font-size: 10px; }
.obd-rv-item p { margin: 2px 0 0; line-height: 1.45; }
.obd-rv-form { display: flex; gap: 5px; margin-top: 8px; }
.obd-rv-form input { flex: 1; min-width: 0; height: 29px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); padding: 0 8px; font-size: 11.5px; }
.obd-tm-foot .soft.ok { color: #3fa65a; border-color: rgba(107,203,119,0.4); }
.obd-tm-foot .soft.warn { color: #d48c1e; border-color: rgba(224,159,62,0.4); }
.obd-gd-btns .soft.on { border-color: rgba(77,182,163,0.55); color: #3fa65a; background: rgba(77,182,163,0.12); }
.obd-ar-strip { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 8px 14px 0; font-size: 11px; color: var(--txt-dim); }
.obd-ar-strip span { white-space: nowrap; flex: none; }
.obd-ar-pill { white-space: nowrap; flex: none; }
.obd-ar-sel { height: 25px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 11px; padding: 0 6px; max-width: 210px; }
.obd-ar-rnd-lab { margin-left: 6px; font-size: 10.5px; }
.obd-ar-pill { height: 24px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--txt-dim); font-size: 10.5px; cursor: pointer; }
.obd-ar-pill.on { border-color: #4db6a3; color: #3fa65a; font-weight: 600; }
.obd-review-banner { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; padding: 7px 10px; border-radius: 9px; background: rgba(224,159,62,0.1); border: 1px solid rgba(224,159,62,0.3); color: #d48c1e; font-size: 11px; flex-wrap: wrap; }
.obd-review-banner.pass { background: rgba(107,203,119,0.1); border-color: rgba(107,203,119,0.3); color: #3fa65a; }
.obd-review-banner button { border: none; background: transparent; color: var(--accent); font-size: 10.5px; font-weight: 600; cursor: pointer; }
.obd-root.obd-root-tall { height: clamp(290px, 48vh, 420px); }
</style>
