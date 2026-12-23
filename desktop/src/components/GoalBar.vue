<script setup lang="ts">
import { t } from '../lib/i18n'
/* 自主目标进度条（Kimi Code /goal 同款）：显示目标、达成标准、轮数进度，可暂停/继续/取消。
   服务端 ws_goal 每轮注入推进提示，这里给用户一个看得见、管得住的入口。 */
import { computed } from 'vue'
import { toast } from '../lib/state'
import { apiHeaders, withToken } from '../lib/api'

export interface GoalState {
  id: string
  goal: string
  criteria: string
  state: string
  rounds: number
  max: number
  budget_sec?: number
  budget_tokens?: number
  elapsed_sec?: number
  used_tokens?: number
  remain_sec?: number
  remain_tokens?: number
  block_reason?: string
}

const props = defineProps<{ goal: GoalState | null }>()
const emit = defineEmits<{ (e: 'update', g: GoalState | null): void }>()

const running = computed(() => props.goal && props.goal.state === 'running')
const pct = computed(() => {
  if (!props.goal || !props.goal.max) return 0
  return Math.min(100, Math.round((props.goal.rounds / props.goal.max) * 100))
})
const statusText = computed(() => {
  const g = props.goal
  if (!g) return ''
  if (g.state === 'blocked') return t('预算已用尽')
  return ({ running: t('自主推进中'), paused: t('已暂停'), cancelled: t('已取消'), idle: t('待启动') } as Record<string, string>)[g.state] || g.state
})
const budgetText = computed(() => {
  const g = props.goal
  if (!g) return ''
  const parts: string[] = []
  if (g.budget_sec) parts.push(`${g.remain_sec ?? g.budget_sec}s`)
  if (g.budget_tokens) parts.push(`${((g.remain_tokens ?? g.budget_tokens) / 1000).toFixed(1)}k token`)
  return parts.length ? t('剩余 {parts}', { parts: parts.join(' · ') }) : ''
})

async function act(action: 'pause' | 'resume' | 'cancel') {
  if (!props.goal) return
  try {
    const res = await fetch(withToken('/api/goal'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ conv_id: props.goal.id, action }),
    })
    const j = await res.json().catch(() => ({}))
    if (!j.ok) { toast(t('操作失败：') + (j.error || t('未知')), 3000); return }
    emit('update', action === 'cancel' ? null : {
      ...props.goal, state: j.state || (action === 'pause' ? 'paused' : 'running'),
      remain_sec: typeof j.remain_sec === 'number' ? j.remain_sec : props.goal.remain_sec,
      remain_tokens: typeof j.remain_tokens === 'number' ? j.remain_tokens : props.goal.remain_tokens,
    })
    toast(action === 'pause' ? t('目标已暂停') : action === 'resume' ? t('目标继续推进') : t('目标已取消'))
  } catch (e: any) {
    toast(t('操作失败：') + e.message, 3000)
  }
}
</script>

<template>
  <div v-if="goal" class="goal-bar" :class="goal.state">
    <div class="gb-top">
      <span class="gb-dot"></span>
      <b class="gb-title">{{ goal.goal }}</b>
      <span class="gb-status">{{ statusText }}</span>
      <span class="gb-rounds">{{ t('{rounds}/{max} 轮', { rounds: String(goal.rounds), max: String(goal.max) }) }}</span>
      <button v-if="running" class="gb-btn" :title="t('暂停')" @click="act('pause')">{{ t('暂停') }}</button>
      <button v-else-if="goal.state === 'paused'" class="gb-btn" :title="t('继续')" @click="act('resume')">{{ t('继续') }}</button>
      <button class="gb-btn gb-x" :title="t('取消目标')" @click="act('cancel')">✕</button>
    </div>
    <div v-if="goal.criteria" class="gb-criteria">{{ t('达成标准：{criteria}', { criteria: goal.criteria }) }}</div>
    <div v-if="goal.block_reason" class="gb-criteria">{{ goal.block_reason }}</div>
    <div v-if="budgetText" class="gb-budget">{{ budgetText }}</div>
    <div class="gb-track"><div class="gb-fill" :style="{ width: pct + '%' }"></div></div>
  </div>
</template>

<style scoped>
.goal-bar{border:1px solid #534AB7;background:#26215C;border-radius:10px;padding:9px 12px;margin:6px 0;color:#CECBF6;font-size:12.5px}
.goal-bar.paused{border-color:#5F5E5A;background:#2C2C2A;color:#D3D1C7}
.goal-bar.cancelled{opacity:.5}
.gb-top{display:flex;align-items:center;gap:8px}
.gb-dot{width:7px;height:7px;border-radius:50%;background:#AFA9EC;flex:none}
.goal-bar.running .gb-dot{animation:gbpulse 1.4s ease-in-out infinite}
@keyframes gbpulse{0%,100%{opacity:1}50%{opacity:.35}}
.gb-title{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:44%}
.gb-status{color:#7F77DD;font-size:11.5px}
.gb-rounds{margin-left:auto;color:inherit;opacity:.75;font-size:11.5px;white-space:nowrap}
.gb-btn{border:1px solid currentColor;border-radius:6px;background:transparent;color:inherit;padding:2px 8px;font-size:11.5px;cursor:pointer;white-space:nowrap}
.gb-btn:hover{background:rgba(255,255,255,.08)}
.gb-x{padding:2px 7px}
.gb-criteria{margin-top:4px;opacity:.72;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gb-budget{margin-top:3px;opacity:.85;font-size:11.5px}
.gb-track{margin-top:6px;height:3px;border-radius:2px;background:rgba(255,255,255,.12);overflow:hidden}
.gb-fill{height:100%;background:#AFA9EC;transition:width .3s}
</style>
