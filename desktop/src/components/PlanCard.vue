<script setup lang="ts">
/* 计划卡：ws_plan(enter) 出方案 → 用户批准 → 转「执行中」清单，逐项打勾。
   批准前是人工闸门（Claude Code ExitPlanMode 同款）；批准后不消失，显示执行进度。 */
import { computed } from 'vue'
import { toast, liveFor } from '../lib/state'
import { apiHeaders, withToken } from '../lib/api'

export interface PlanData {
  conv_id: string
  goal: string
  steps: string[]
  risk: string
  approved?: boolean
}

const props = defineProps<{ plan: PlanData }>()
const emit = defineEmits<{ (e: 'done'): void; (e: 'approved'): void }>()

// 执行中的进度：用模型 todo_write 列的清单逐项打勾（步骤顺序与计划对齐）。
const progress = computed(() => {
  if (!props.plan.approved) return null
  const lv = liveFor(props.plan.conv_id)
  const todo = lv?.todo || []
  if (!todo.length) return null
  return {
    items: props.plan.steps.map((s, i) => {
      const t = todo[i]
      return { text: s, done: t ? !!t.done : false }
    }),
    done: todo.filter((t: any) => t.done).length,
    total: todo.length,
  }
})

async function decide(action: 'approve' | 'reject') {
  try {
    const res = await fetch(withToken('/api/plan'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ conv_id: props.plan.conv_id, action }),
    })
    const j = await res.json().catch(() => ({}))
    if (!j.ok) { toast('操作失败：' + (j.error || '未知'), 3000); return }
    toast(action === 'approve' ? '计划已批准，AI 开始动手' : '计划已拒绝')
    if (action === 'approve') {
      // 批准后就地转「执行中」视图，不再弹卡消失；同时通知模型按计划动手
      emit('approved')
      window.dispatchEvent(new CustomEvent('aivoice-plan-approved', { detail: { conv_id: props.plan.conv_id } }))
    } else {
      emit('done')
    }
  } catch (e: any) {
    toast('操作失败：' + e.message, 3000)
  }
}
</script>

<template>
  <div class="plan-card">
    <div class="pc-head">
      <b>{{ plan.approved ? '执行计划' : 'AI 提交了执行计划' }}</b>
      <span v-if="!plan.approved" class="pc-badge">等待批准</span>
      <span v-else class="pc-badge run">执行中{{ progress ? ` ${progress.done}/${progress.total}` : '' }}</span>
    </div>
    <div class="pc-goal">{{ plan.goal }}</div>
    <ol v-if="!plan.approved" class="pc-steps">
      <li v-for="(s, i) in plan.steps" :key="i">{{ s }}</li>
    </ol>
    <ol v-else class="pc-steps progress">
      <li v-for="(it, i) in (progress?.items || plan.steps.map((s) => ({ text: s, done: false })))" :key="i"
          :class="{ done: it.done }">
        <span class="pc-check">{{ it.done ? '✓' : '○' }}</span>{{ it.text }}
      </li>
    </ol>
    <div v-if="plan.risk && !plan.approved" class="pc-risk">风险：{{ plan.risk }}</div>
    <div v-if="!plan.approved" class="pc-actions">
      <button class="pc-reject" @click="decide('reject')">拒绝</button>
      <button class="pc-approve" @click="decide('approve')">批准并执行</button>
    </div>
    <div v-else class="pc-actions">
      <button class="pc-reject" @click="emit('done')">收起</button>
    </div>
  </div>
</template>

<style scoped>
.plan-card{border:1px solid #534AB7;background:#26215C;border-radius:12px;padding:14px 16px;margin:10px 0;color:#CECBF6;font-size:13px;line-height:1.6}
.pc-head{display:flex;align-items:center;gap:10px;margin-bottom:8px}
.pc-head b{font-weight:500;color:#EEEDFE}
.pc-badge{font-size:11px;border:1px solid #7F77DD;border-radius:20px;padding:1px 8px;color:#AFA9EC}
.pc-badge.run{border-color:#6BA88E;color:#9FD4BC}
.pc-goal{color:#EEEDFE;margin-bottom:8px}
.pc-steps{margin:6px 0;padding-left:20px}
.pc-steps li{margin:3px 0;color:#CECBF6}
.pc-steps.progress{list-style:none;padding-left:2px}
.pc-steps.progress li{display:flex;align-items:center;gap:8px}
.pc-steps.progress li.done{color:#8EAC9A;text-decoration:line-through}
.pc-check{display:inline-block;width:14px;text-align:center;color:#9FD4BC;font-weight:500}
.pc-risk{margin-top:8px;color:#FAC775;font-size:12px}
.pc-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}
.pc-actions button{border-radius:8px;padding:6px 14px;font-size:12.5px;cursor:pointer;border:1px solid currentColor}
.pc-reject{background:transparent;color:#D3D1C7}
.pc-approve{background:#534AB7;color:#EEEDFE;border-color:#7F77DD}
.pc-approve:hover{background:#3C3489}
</style>
