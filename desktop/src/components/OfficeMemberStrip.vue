<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { OfficeCharacter, OfficeTask } from '../lib/officeTypes'
import Icon from './Icon.vue'

const props = defineProps<{
  characters: OfficeCharacter[]
  tasks: OfficeTask[]
  selectedCharId?: string
}>()

const emit = defineEmits<{
  select: [charId: string, taskId?: string]
  quickAnswer: [char: OfficeCharacter, ok: boolean]
}>()

const LS_KEY = 'aivoice.office.stripCollapsed'
const collapsed = ref(localStorage.getItem(LS_KEY) === '1')
function toggleCollapsed() {
  collapsed.value = !collapsed.value
  try { localStorage.setItem(LS_KEY, collapsed.value ? '1' : '0') } catch { /* ignore */ }
}

const now = ref(Date.now())
let timer = 0
onMounted(() => { timer = window.setInterval(() => { now.value = Date.now() }, 1000) })
onBeforeUnmount(() => { if (timer) window.clearInterval(timer) })

function isBusyStatus(s: string) {
  return s === 'running' || s === 'queued'
}

function focusTaskOf(charId: string): OfficeTask | null {
  const rank = (t: OfficeTask) => {
    if (t.phase === 'waiting_human') return -1
    if (t.status === 'running') return 0
    if (t.status === 'queued') return 1
    return 2
  }
  const list = props.tasks.filter((t) => t.characterId === charId)
  list.sort((a, b) => rank(a) - rank(b) || (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
  return list[0] || null
}

function toneOf(c: OfficeCharacter, t: OfficeTask | null): string {
  if (c.runtime?.pendingCard || t?.phase === 'waiting_human') return 'warn'
  if (!t) return 'idle'
  if (t.status === 'running') {
    if (t.phase === 'thinking') return 'think'
    if (t.phase === 'command') return 'cmd'
    if (t.phase === 'writing') return 'write'
    return 'run'
  }
  if (t.status === 'queued') return 'queue'
  if (t.status === 'failed') return 'fail'
  if (t.status === 'done') return 'done'
  return 'idle'
}

function statusLabel(c: OfficeCharacter, t: OfficeTask | null): string {
  if (c.runtime?.pendingCard || t?.phase === 'waiting_human') return '待你批准'
  if (!t) return '待命'
  if (t.status === 'running') {
    if (t.phase === 'thinking') return '思考中'
    if (t.phase === 'writing') return '写代码中'
    if (t.phase === 'command') return '跑命令中'
    return '执行中'
  }
  if (t.status === 'queued') return '排队中'
  if (t.status === 'failed') return '失败'
  if (t.status === 'done') return '已完成'
  if (t.status === 'stopped') return '已停止'
  return '待命'
}

function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(s / 3600)}h`
}

function rowInfo(c: OfficeCharacter) {
  const t = focusTaskOf(c.id)
  const tone = toneOf(c, t)
  const doneSteps = t ? (t.steps || []).filter((s) => s.done).length : 0
  const totalSteps = t ? (t.steps || []).length : 0
  const start = Number(t?.startedAt || t?.createdAt || 0)
  const end = t && t.status === 'running' ? now.value : (Number(t?.finishedAt || t?.updatedAt || now.value))
  const dur = t && start ? fmtDur(Math.max(0, end - start)) : ''
  const action = (t && isBusyStatus(t.status)) ? String(c.runtime?.activityText || (t as any).activityText || t.steps?.slice(-1)[0]?.text || '') : (t?.status === 'failed' ? String(t.error || '执行异常') : '')
  return {
    char: c,
    task: t,
    tone,
    label: statusLabel(c, t),
    title: t ? t.title : '待命中 · 点击分配任务',
    action,
    stepText: t && isBusyStatus(t.status) ? `${doneSteps}/${Math.max(doneSteps, totalSteps)}步` : '',
    dur,
  }
}

const rows = computed(() => props.characters.map(rowInfo))
const summary = computed(() => {
  let busy = 0, queued = 0, att = 0
  for (const c of props.characters) {
    if (c.runtime?.pendingCard) att++
    const t = focusTaskOf(c.id)
    if (!t) continue
    if (t.status === 'running') busy++
    else if (t.status === 'queued') queued++
  }
  return { busy, queued, att }
})
</script>

<template>
  <section class="oms-root" :class="{ collapsed }">
    <div class="oms-bar" @click="toggleCollapsed">
      <div class="oms-bar-left">
        <Icon :name="collapsed ? 'chevron-up' : 'chevron-down'" :size="12" />
        <b>成员实时进度</b>
        <span class="oms-stat">{{ summary.busy }} 忙碌</span>
        <span v-if="summary.queued" class="oms-stat queue">{{ summary.queued }} 排队</span>
        <span v-if="summary.att" class="oms-stat warn">{{ summary.att }} 待你批准</span>
      </div>
      <span class="oms-tip">{{ collapsed ? '点击展开成员卡片带' : '点成员卡片看实时步骤与成果 · 点击空白处可继续操作 3D' }}</span>
    </div>

    <div v-show="!collapsed" class="oms-track">
      <article
        v-for="r in rows"
        :key="r.char.id"
        class="oms-card"
        :class="['tone-' + r.tone, { on: selectedCharId === r.char.id }]"
        @click="emit('select', r.char.id, r.task?.id)"
      >
        <div class="oms-c1">
          <span class="oms-dot" />
          <b class="oms-name">{{ r.char.name }}</b>
          <span class="oms-role">{{ r.char.role }}</span>
          <span class="oms-label">{{ r.label }}</span>
        </div>
        <div class="oms-title" :title="r.title">{{ r.title }}</div>
        <div v-if="r.tone === 'warn' && r.char.runtime?.pendingCard" class="oms-c3 att" @click.stop>
          <span class="oms-att-txt">有操作等你确认</span>
          <button class="ok" title="批准" @click.stop="emit('quickAnswer', r.char, true)">✓</button>
          <button class="no" title="拒绝" @click.stop="emit('quickAnswer', r.char, false)">✕</button>
        </div>
        <div v-else class="oms-c3">
          <span class="oms-action" :title="r.action">{{ r.action || (r.task ? (r.tone === 'done' ? '查看交付成果' : '空闲') : '点击分配新任务') }}</span>
          <span v-if="r.stepText || r.dur" class="oms-meta">{{ [r.stepText, r.dur].filter(Boolean).join(' · ') }}</span>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.oms-root { flex: none; border-top: 1px solid var(--line); background: var(--bg-soft); position: relative; z-index: 22; }
.oms-bar { height: 28px; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; font-size: 11.5px; color: var(--txt-dim); cursor: pointer; user-select: none; }
.oms-bar:hover { color: var(--txt); }
.oms-bar-left { display: flex; align-items: center; gap: 8px; }
.oms-bar-left b { color: var(--txt); font-weight: 600; font-size: 12px; }
.oms-stat { padding: 1px 7px; border-radius: 999px; background: rgba(var(--w-rgb, 128, 128, 128), 0.1); font-size: 11px; }
.oms-stat.queue { color: var(--warn, #d97706); }
.oms-stat.warn { background: rgba(217, 119, 6, 0.16); color: var(--warn, #d97706); font-weight: 600; }
.oms-tip { font-size: 11px; opacity: 0.7; }
.oms-track { display: flex; gap: 8px; padding: 2px 10px 9px; overflow-x: auto; scrollbar-width: thin; }
.oms-card { flex: 1 1 200px; min-width: 196px; max-width: 320px; border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; background: var(--panel); cursor: pointer; transition: border-color 0.15s ease, transform 0.12s ease; }
.oms-card:hover { border-color: var(--line-strong); transform: translateY(-1px); }
.oms-card.on { border-color: var(--accent); box-shadow: 0 0 0 1px rgba(var(--accent-rgb), 0.28); }
.oms-c1 { display: flex; align-items: center; gap: 6px; min-width: 0; }
.oms-dot { width: 7px; height: 7px; border-radius: 50%; background: #94a3b8; flex: none; }
.oms-name { font-size: 12.5px; font-weight: 600; color: var(--txt); flex: none; }
.oms-role { font-size: 11px; color: var(--txt-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1 1 auto; }
.oms-label { font-size: 10.5px; font-weight: 600; flex: none; color: var(--txt-dim); }
.oms-title { margin-top: 4px; font-size: 12px; font-weight: 500; color: var(--txt); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oms-c3 { margin-top: 3px; display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 18px; }
.oms-action { font-size: 11px; color: var(--txt-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.oms-meta { font-size: 10.5px; color: var(--txt-dim); flex: none; font-variant-numeric: tabular-nums; }
.oms-card.tone-warn { border-color: rgba(217, 119, 6, 0.5); }
.oms-card.tone-warn .oms-dot { background: #f59e0b; box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.2); animation: omsPulse 1.2s infinite; }
.oms-card.tone-warn .oms-label { color: #d97706; }
.oms-card.tone-write .oms-dot, .oms-card.tone-run .oms-dot { background: #3b82f6; box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.18); animation: omsPulse 1.6s infinite; }
.oms-card.tone-write .oms-label, .oms-card.tone-run .oms-label { color: #3b82f6; }
.oms-card.tone-cmd .oms-dot { background: #06b6d4; box-shadow: 0 0 0 3px rgba(6, 182, 212, 0.18); animation: omsPulse 1.6s infinite; }
.oms-card.tone-cmd .oms-label { color: #0891b2; }
.oms-card.tone-think .oms-dot { background: #8b5cf6; box-shadow: 0 0 0 3px rgba(139, 92, 246, 0.16); animation: omsPulse 1.8s infinite; }
.oms-card.tone-think .oms-label { color: #8b5cf6; }
.oms-card.tone-queue .oms-dot { background: #eab308; }
.oms-card.tone-queue .oms-label { color: #ca8a04; }
.oms-card.tone-done .oms-dot { background: #22c55e; }
.oms-card.tone-done .oms-label { color: #16a34a; }
.oms-card.tone-fail { border-color: rgba(239, 68, 68, 0.4); }
.oms-card.tone-fail .oms-dot { background: #ef4444; }
.oms-card.tone-fail .oms-label { color: var(--danger, #dc2626); }
.oms-att-txt { font-size: 11px; color: #d97706; font-weight: 600; }
.oms-c3.att button { width: 24px; height: 20px; border: none; border-radius: 5px; cursor: pointer; font-weight: 700; }
.oms-c3.att .ok { background: rgba(34, 197, 94, 0.16); color: #16a34a; margin-left: auto; }
.oms-c3.att .no { background: rgba(239, 68, 68, 0.14); color: #dc2626; }
@keyframes omsPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
</style>
