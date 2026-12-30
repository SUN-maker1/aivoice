<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import type { OfficeCharacter, OfficeGroup, OfficeTask } from '../lib/officeTypes'
import { plainSummaryLine } from '../lib/officeResultView'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'

const props = defineProps<{
  tasks: OfficeTask[]
  groups: OfficeGroup[]
  characters: OfficeCharacter[]
  clearConfirm?: boolean
}>()

const emit = defineEmits<{
  openTask: [task: OfficeTask]
  openGroup: [group?: OfficeGroup]
  openDeliverable: [payload: { taskId: string; index: number; name: string }]
  deleteTask: [taskId: string]
  clearEnded: []
}>()

type FilterKey = 'all' | 'active' | 'att' | 'groups' | 'done' | 'err'
const filter = ref<FilterKey>('all')
const query = ref('')
const expandedGroups = ref(new Set<string>())
const confirmDelId = ref('')
let delTimer = 0
onBeforeUnmount(() => { if (delTimer) window.clearTimeout(delTimer) })

const charMap = computed(() => new Map(props.characters.map((c) => [c.id, c])))

function isAtt(t: OfficeTask): boolean {
  return t.phase === 'waiting_human' || !!charMap.value.get(t.characterId)?.runtime?.pendingCard
}

const counts = computed(() => {
  const c = { all: props.tasks.length, active: 0, att: 0, groups: props.groups.length, done: 0, err: 0 }
  for (const t of props.tasks) {
    if (t.status === 'running' || t.status === 'queued') c.active++
    if (isAtt(t)) c.att++
    if (t.status === 'done') c.done++
    if (t.status === 'failed' || t.status === 'stopped') c.err++
  }
  return c
})

function statusInfo(t: OfficeTask): { text: string; cls: string } {
  if (isAtt(t)) return { text: '待你批', cls: 'st-att' }
  if (t.status === 'running') return { text: '进行中', cls: 'st-run' }
  if (t.status === 'queued') return { text: '排队中', cls: 'st-queue' }
  if (t.status === 'done') return { text: '已完成', cls: 'st-done' }
  if (t.status === 'failed') return { text: '异常', cls: 'st-err' }
  return { text: '已停止', cls: 'st-idle' }
}

function plainProgress(t: OfficeTask): string {
  if (t.status === 'running') return plainSummaryLine(String((t as any).activityText || t.steps?.slice(-1)[0]?.text || '模型正在处理'), 70)
  if (t.status === 'failed' || t.status === 'stopped') return plainSummaryLine(t.error || (t.status === 'stopped' ? '已手动停止' : '执行失败'), 70)
  return plainSummaryLine(t.report || '已完成', 70)
}

const filteredTasks = computed(() => {
  const q = query.value.trim().toLowerCase()
  const rank = (t: OfficeTask) => {
    if (isAtt(t)) return 0
    if (t.status === 'running') return 1
    if (t.status === 'queued') return 2
    if (t.status === 'failed') return 3
    return 4
  }
  return props.tasks
    .filter((t) => {
      if (filter.value === 'active' && !(t.status === 'running' || t.status === 'queued')) return false
      if (filter.value === 'att' && !isAtt(t)) return false
      if (filter.value === 'done' && t.status !== 'done') return false
      if (filter.value === 'err' && !(t.status === 'failed' || t.status === 'stopped')) return false
      if (!q) return true
      const cname = charMap.value.get(t.characterId)?.name || ''
      return `${t.title} ${cname} ${plainProgress(t)}`.toLowerCase().includes(q)
    })
    .sort((a, b) => rank(a) - rank(b) || (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
})

const shownGroups = computed(() => {
  const list = [...props.groups].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  if (filter.value === 'groups') return list
  if (filter.value === 'all') return list.slice(0, 3)
  return []
})

function groupStatusText(s: string): string {
  return ({ planning: '拆解中', awaiting_plan: '待确认开工', running: '执行中', done: '已完成', failed: '异常', stopped: '已终止', cancelled: '已终止' } as Record<string, string>)[s] || s
}
function groupTone(s: string): string {
  if (s === 'done') return 'st-done'
  if (s === 'failed' || s === 'stopped' || s === 'cancelled') return 'st-err'
  if (s === 'awaiting_plan') return 'st-att'
  return 'st-run'
}
function groupTasks(g: OfficeGroup): OfficeTask[] {
  const ids = new Set(g.taskIds || [])
  return props.tasks.filter((t) => ids.has(t.id) || (t.groupId && t.groupId === g.id))
}
function groupDoneCount(g: OfficeGroup): number {
  return groupTasks(g).filter((t) => t.status === 'done').length
}
function toggleGroup(id: string) {
  const s = new Set(expandedGroups.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  expandedGroups.value = s
}

function fmtTime(ms?: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
function durText(t: OfficeTask): string {
  const start = Number(t.startedAt || 0)
  if (!start) return ''
  const end = t.status === 'running' ? Date.now() : Number(t.finishedAt || t.updatedAt || start)
  const s = Math.max(0, Math.round((end - start) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  return `${Math.floor(s / 3600)}h`
}
function htmlDeliverableIndex(t: OfficeTask): number {
  const arr = t.deliverables || []
  const h = arr.find((d) => d.kind === 'html')
  return h ? h.index : -1
}

function requestDelete(t: OfficeTask, ev: MouseEvent) {
  ev.stopPropagation()
  if (t.status === 'running' || t.status === 'queued') return
  if (confirmDelId.value !== t.id) {
    confirmDelId.value = t.id
    if (delTimer) window.clearTimeout(delTimer)
    delTimer = window.setTimeout(() => { confirmDelId.value = '' }, 2600)
    return
  }
  confirmDelId.value = ''
  emit('deleteTask', t.id)
}
</script>

<template>
  <section class="otv-root">
    <header class="otv-toolbar">
      <div class="otv-filters">
        <button type="button" :class="{ on: filter === 'all' }" @click="filter = 'all'">全部 <em>{{ counts.all }}</em></button>
        <button type="button" :class="{ on: filter === 'active' }" @click="filter = 'active'">进行中 <em>{{ counts.active }}</em></button>
        <button type="button" :class="{ on: filter === 'att', warn: counts.att > 0 && filter !== 'att' }" @click="filter = 'att'">待你批 <em>{{ counts.att }}</em></button>
        <button type="button" :class="{ on: filter === 'groups' }" @click="filter = 'groups'">协同单 <em>{{ counts.groups }}</em></button>
        <button type="button" :class="{ on: filter === 'done' }" @click="filter = 'done'">已完成 <em>{{ counts.done }}</em></button>
        <button type="button" :class="{ on: filter === 'err' }" @click="filter = 'err'">异常 <em>{{ counts.err }}</em></button>
      </div>
      <div class="otv-tools">
        <input v-model="query" type="text" class="otv-search" placeholder="搜索任务或负责人…" />
        <button type="button" class="otv-clean-btn" :class="{ warn: clearConfirm }" @click="emit('clearEnded')">{{ clearConfirm ? '再点确认清理' : '清理已结束' }}</button>
      </div>
    </header>

    <div class="otv-scroll">
      <section v-if="shownGroups.length" class="otv-grps">
        <div class="otv-sub-cap">
          <b>协同单进度</b>
          <button type="button" class="otv-link" @click="emit('openGroup')">管理全部协同单 →</button>
        </div>
        <article v-for="g in shownGroups" :key="g.id" class="otv-grp-card">
          <div class="otv-grp-top" @click="toggleGroup(g.id)">
            <span class="otv-st" :class="groupTone(g.status)">{{ groupStatusText(g.status) }}</span>
            <b class="otv-grp-title" :title="g.title || g.prompt">{{ g.title || g.prompt }}</b>
            <div class="otv-grp-prog">
              <div class="otv-pbar"><i :style="{ width: (groupTasks(g).length ? Math.round(groupDoneCount(g) / groupTasks(g).length * 100) : 0) + '%' }" /></div>
              <span>{{ groupDoneCount(g) }}/{{ groupTasks(g).length }} 子任务</span>
            </div>
            <button type="button" class="otv-grp-btn" @click.stop="emit('openGroup', g)">管理</button>
            <Icon :name="expandedGroups.has(g.id) ? 'chevron-up' : 'chevron-down'" :size="13" />
          </div>
          <div v-if="expandedGroups.has(g.id)" class="otv-sub-list">
            <div v-for="t in groupTasks(g)" :key="t.id" class="otv-sub-row" @click="emit('openTask', t)">
              <span class="otv-st sm" :class="statusInfo(t).cls">{{ statusInfo(t).text }}</span>
              <span class="otv-sub-title">{{ t.title }}</span>
              <span class="otv-sub-who">{{ charMap.get(t.characterId)?.name || '成员' }}</span>
              <span class="otv-sub-prog">{{ plainProgress(t) }}</span>
            </div>
          </div>
        </article>
      </section>

      <template v-if="filter !== 'groups'">
        <div class="otv-sub-cap"><b>任务列表</b><span class="otv-cap-hint">点任意一行查看实时步骤、成果与内嵌预览</span></div>
        <div class="otv-table-wrap">
          <div class="otv-table-inner">
            <div class="otv-thead">
              <span>状态</span><span>任务内容</span><span>负责人</span><span>最新进展 / 汇报摘要</span><span>步数 · 用时</span><span>时间</span><span class="tr">操作</span>
            </div>
            <div
              v-for="t in filteredTasks"
              :key="t.id"
              class="otv-row"
              :class="{ err: t.status === 'failed' }"
              @click="emit('openTask', t)"
            >
              <span><i class="otv-st" :class="statusInfo(t).cls">{{ statusInfo(t).text }}</i></span>
              <span class="otv-c-title" :title="t.title"><b>{{ t.title }}</b><em v-if="t.groupId">协同</em></span>
              <span class="otv-c-who"><OfficeAvatarBadge :avatar="charMap.get(t.characterId)?.avatar || { robot: false, hair: 0, outfit: 0, skin: '#eee', hairColor: '#333', shirt: '#888', accent: '#ddd', accessory: 0 }" :size="20" /><b>{{ charMap.get(t.characterId)?.name || '成员' }}</b></span>
              <span class="otv-c-prog" :class="{ bad: t.status === 'failed' }" :title="plainProgress(t)">{{ plainProgress(t) }}</span>
              <span class="otv-c-meta">{{ (t.steps || []).filter((s) => s.done).length }} 步<span v-if="durText(t)"> · {{ durText(t) }}</span></span>
              <span class="otv-c-time">{{ fmtTime(t.updatedAt || t.createdAt) }}</span>
              <span class="otv-c-act" @click.stop>
                <button v-if="htmlDeliverableIndex(t) >= 0" type="button" class="otv-act pv" @click="emit('openDeliverable', { taskId: t.id, index: htmlDeliverableIndex(t), name: '' })" title="直接预览网页成果">预览</button>
                <button type="button" class="otv-act" @click="emit('openTask', t)">详情</button>
                <button
                  v-if="t.status !== 'running' && t.status !== 'queued'"
                  type="button"
                  class="otv-act del"
                  :class="{ sure: confirmDelId === t.id }"
                  :title="confirmDelId === t.id ? '再次点击确认删除' : '删除这条任务记录'"
                  @click="requestDelete(t, $event)"
                >{{ confirmDelId === t.id ? '确认' : '×' }}</button>
              </span>
            </div>
            <div v-if="!filteredTasks.length" class="otv-empty">没有符合条件的任务记录</div>
          </div>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.otv-root { flex: 1 1 auto; min-height: 0; min-width: 0; display: flex; flex-direction: column; background: var(--bg); color: var(--txt); overflow: hidden; }
.otv-toolbar { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); background: var(--bg-soft); }
.otv-filters { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.otv-filters button { border: 1px solid transparent; background: transparent; color: var(--txt-dim); font-size: 12px; padding: 5px 10px; border-radius: 8px; cursor: pointer; transition: background .16s ease, color .16s ease, transform .12s ease; white-space: nowrap; }
.otv-filters button em { font-style: normal; font-size: 11px; opacity: 0.75; margin-left: 2px; }
.otv-filters button:hover { background: var(--surface); color: var(--txt); }
.otv-filters button.on { background: rgba(var(--accent-rgb), 0.12); color: var(--accent); font-weight: 600; border-color: rgba(var(--accent-rgb), 0.28); }
.otv-filters button.warn em { color: #d97706; font-weight: 700; }
.otv-filters button:active, .otv-act:active, .otv-clean-btn:active { transform: scale(.95); }
.otv-tools { display: flex; align-items: center; gap: 8px; flex: none; }
.otv-search { width: 200px; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 12px; outline: none; transition: border-color .15s ease; }
.otv-search:focus { border-color: var(--accent); }
.otv-clean-btn { padding: 6px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11.5px; cursor: pointer; white-space: nowrap; transition: color .15s, border-color .15s, background .15s; }
.otv-clean-btn:hover { color: var(--txt); }
.otv-clean-btn.warn { color: #fff; background: #dc2626; border-color: #dc2626; }
.otv-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 14px 16px 24px; }
.otv-sub-cap { display: flex; align-items: center; justify-content: space-between; margin: 4px 0 10px; font-size: 13px; color: var(--txt); }
.otv-cap-hint { font-size: 11.5px; font-weight: 400; color: var(--txt-dim); }
.otv-link { border: none; background: transparent; color: var(--accent); font-size: 12px; cursor: pointer; }
.otv-grps { margin-bottom: 18px; }
.otv-grp-card { border: 1px solid var(--line); border-radius: 11px; background: var(--bg-soft); margin-bottom: 8px; overflow: hidden; }
.otv-grp-top { display: flex; align-items: center; gap: 10px; padding: 10px 12px; cursor: pointer; min-width: 0; }
.otv-grp-top:hover { background: var(--surface); }
.otv-grp-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.otv-grp-prog { flex: none; display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--txt-dim); }
.otv-pbar { width: 84px; height: 5px; border-radius: 999px; background: rgba(128,128,128,0.2); overflow: hidden; }
.otv-pbar i { display: block; height: 100%; background: var(--accent); transition: width .25s ease; }
.otv-grp-btn { flex: none; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; cursor: pointer; }
.otv-sub-list { border-top: 1px solid var(--line); background: var(--bg); padding: 4px 10px; }
.otv-sub-row { display: flex; align-items: center; gap: 10px; padding: 7px 6px; border-bottom: 1px solid var(--line); cursor: pointer; font-size: 12px; min-width: 0; }
.otv-sub-row:last-child { border-bottom: none; }
.otv-sub-row:hover { background: var(--surface); }
.otv-sub-title { flex: 1.2; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.otv-sub-who { flex: none; width: 60px; color: var(--txt-dim); white-space: nowrap; }
.otv-sub-prog { flex: 1.4; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--txt-dim); }
.otv-table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 12px; background: var(--bg-soft); }
.otv-table-inner { min-width: 900px; }
.otv-thead, .otv-row { display: grid; grid-template-columns: 84px minmax(180px, 1.4fr) 106px minmax(180px, 1.5fr) 108px 58px 112px; gap: 12px; align-items: center; padding: 10px 12px; }
.otv-thead { position: sticky; top: 0; z-index: 2; background: var(--surface); border-bottom: 1px solid var(--line); font-size: 11.5px; color: var(--txt-dim); font-weight: 600; }
.otv-row { border-bottom: 1px solid var(--line); font-size: 12px; cursor: pointer; transition: background .14s ease; }
.otv-row:last-child { border-bottom: none; }
.otv-row:hover { background: var(--surface); }
.otv-row.err { background: rgba(239, 68, 68, 0.03); }
.otv-st { display: inline-block; font-style: normal; font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 6px; white-space: nowrap; line-height: 1.35; }
.otv-st.sm { font-size: 10.5px; padding: 1px 6px; flex: none; }
.otv-st.st-run { color: #2563eb; background: rgba(59, 130, 246, 0.13); }
.otv-st.st-queue { color: #ca8a04; background: rgba(234, 179, 8, 0.14); }
.otv-st.st-att { color: #b45309; background: rgba(245, 158, 11, 0.18); }
.otv-st.st-done { color: #16a34a; background: rgba(34, 197, 94, 0.13); }
.otv-st.st-err { color: #dc2626; background: rgba(239, 68, 68, 0.13); }
.otv-st.st-idle { color: var(--txt-dim); background: rgba(128, 128, 128, 0.12); }
.otv-c-title { display: flex; align-items: center; gap: 6px; min-width: 0; }
.otv-c-title b { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.otv-c-title em { flex: none; font-style: normal; font-size: 10px; color: var(--accent); background: rgba(var(--accent-rgb), 0.1); padding: 1px 5px; border-radius: 4px; }
.otv-c-who { display: flex; align-items: center; gap: 6px; min-width: 0; }
.otv-c-who b { font-size: 12px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.otv-c-prog { color: var(--txt-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.otv-c-prog.bad { color: #dc2626; }
.otv-c-meta, .otv-c-time { color: var(--txt-dim); font-size: 11.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.otv-c-act { display: flex; align-items: center; justify-content: flex-end; gap: 5px; }
.otv-act { padding: 4px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11px; cursor: pointer; transition: background .15s ease, transform .12s ease, border-color .15s ease, color .15s ease; white-space: nowrap; }
.otv-act:hover { border-color: var(--accent); color: var(--accent); }
.otv-act.pv { background: rgba(var(--accent-rgb), 0.12); border-color: rgba(var(--accent-rgb), 0.3); color: var(--accent); font-weight: 600; }
.otv-act.del { color: var(--txt-dim); padding: 4px 6px; min-width: 26px; }
.otv-act.del.sure { background: #dc2626; border-color: #dc2626; color: #fff; font-weight: 600; }
.otv-empty { padding: 40px 12px; text-align: center; color: var(--txt-dim); font-size: 12.5px; }
</style>
