<script setup lang="ts">
/* 计划待批准卡（Claude Code ExitPlanMode 同款）：ws_plan(enter) 出方案后弹卡，
   用户批准才让模型动手；拒绝则退回。等价于权限模式 plan 的人工闸门。 */
import { toast } from '../lib/state'
import { apiHeaders, withToken } from '../lib/api'

export interface PlanData {
  conv_id: string
  goal: string
  steps: string[]
  risk: string
}

const props = defineProps<{ plan: PlanData }>()
const emit = defineEmits<{ (e: 'done'): void }>()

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
      // 注入一条用户消息告诉模型已批准，触发它按计划动手
      window.dispatchEvent(new CustomEvent('aivoice-plan-approved', { detail: { conv_id: props.plan.conv_id } }))
    }
    emit('done')
  } catch (e: any) {
    toast('操作失败：' + e.message, 3000)
  }
}
</script>

<template>
  <div class="plan-card">
    <div class="pc-head">
      <b>AI 提交了执行计划</b>
      <span class="pc-badge">等待批准</span>
    </div>
    <div class="pc-goal">{{ plan.goal }}</div>
    <ol class="pc-steps">
      <li v-for="(s, i) in plan.steps" :key="i">{{ s }}</li>
    </ol>
    <div v-if="plan.risk" class="pc-risk">风险：{{ plan.risk }}</div>
    <div class="pc-actions">
      <button class="pc-reject" @click="decide('reject')">拒绝</button>
      <button class="pc-approve" @click="decide('approve')">批准并执行</button>
    </div>
  </div>
</template>

<style scoped>
.plan-card{border:1px solid #534AB7;background:#26215C;border-radius:12px;padding:14px 16px;margin:10px 0;color:#CECBF6;font-size:13px;line-height:1.6}
.pc-head{display:flex;align-items:center;gap:10px;margin-bottom:8px}
.pc-head b{font-weight:500;color:#EEEDFE}
.pc-badge{font-size:11px;border:1px solid #7F77DD;border-radius:20px;padding:1px 8px;color:#AFA9EC}
.pc-goal{color:#EEEDFE;margin-bottom:8px}
.pc-steps{margin:6px 0;padding-left:20px}
.pc-steps li{margin:3px 0;color:#CECBF6}
.pc-risk{margin-top:8px;color:#FAC775;font-size:12px}
.pc-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}
.pc-actions button{border-radius:8px;padding:6px 14px;font-size:12.5px;cursor:pointer;border:1px solid currentColor}
.pc-reject{background:transparent;color:#D3D1C7}
.pc-approve{background:#534AB7;color:#EEEDFE;border-color:#7F77DD}
.pc-approve:hover{background:#3C3489}
</style>
