<script setup lang="ts">
/* 计划待批准卡（Claude Code ExitPlanMode 同款）：ws_plan(enter) 出方案后弹卡，
   用户批准才让模型动手；拒绝则退回。等价于权限模式 plan 的人工闸门。 */
import { computed } from 'vue'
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

/* 与桌面端一致：老服务端可能把 steps 写成一段字符串，按字符迭代会变成「一个字一步」。
   手机上空间更紧，同样先拼回整段、按编号/行切开，再封顶 6 步。 */
const MAX_STEPS = 6
function splitSteps(text: string): string[] {
  let t = String(text || '').trim()
  if (!t) return []
  t = t.replace(/^\[+/, '').replace(/\]+$/, '')
    .replace(/"\s*,\s*"/g, '\n').replace(/^["']|["']$/g, '')
    .replace(/[；;]\s*(?=[^\s])/g, '\n')
  let lines = t.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  if (lines.length <= 1) {
    const parts = t.split(/(?:^|(?<=\s))(?=\d{1,2}\s*[.、)）]\s*)/).map((s) => s.trim()).filter(Boolean)
    if (parts.length > 1) lines = parts
  }
  return lines.map((s) => s.replace(/^\s*(?:[-*•·>]+|\d{1,2}\s*[.、)）]|[（(]\d{1,2}[)）])\s*/, '').trim()).filter(Boolean)
}
const steps = computed<string[]>(() => {
  const raw = props.plan.steps as unknown
  let list: string[] = Array.isArray(raw) ? raw.map((s) => String(s ?? '')) : typeof raw === 'string' ? [raw] : []
  if (list.length > MAX_STEPS && list.filter((s) => s.trim().length <= 2).length >= list.length * 0.7) {
    list = splitSteps(list.join(''))
  }
  return list.map((s) => s.trim().slice(0, 120)).filter(Boolean).slice(0, MAX_STEPS)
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
    <!-- 头部：图标 chip + 标题/副标题 + 状态胶囊（与桌面端/方案卡同一视觉语言） -->
    <div class="pc-head">
      <span class="pc-head-icon">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 5-9 5-9-5zM3 13l9 5 9-5" /></svg>
      </span>
      <div class="pc-head-txt">
        <div class="pc-title">实施计划<span class="pc-count">{{ steps.length }} 步</span></div>
        <div class="pc-sub">AI 准备按以下步骤动手，请你确认</div>
      </div>
      <span class="pc-state">待批准</span>
    </div>
    <div class="pc-goal" :title="plan.goal">{{ plan.goal }}</div>
    <ol class="pc-steps">
      <li v-for="(s, i) in steps" :key="i" :title="s">
        <span class="pc-step-no">{{ i + 1 }}</span>
        <span class="pc-step-action">{{ s }}</span>
      </li>
    </ol>
    <div v-if="plan.risk" class="pc-risk"><b>风险</b> {{ plan.risk }}</div>
    <div class="pc-actions">
      <button class="pc-reject" @click="decide('reject')">拒绝</button>
      <button class="pc-approve" @click="decide('approve')">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 7" /></svg>
        批准并执行
      </button>
    </div>
  </div>
</template>

<style scoped>
/* 计划卡：视觉语言与桌面端/方案卡对齐——图标头部 + 卡片化步骤行 + 渐变主按钮 +
   入场动画。手机端无 shell.css，阴影按 --shadow-pop 等效手写。 */
.plan-card {
  box-sizing: border-box;
  max-width: 640px;
  width: 100%;
  margin: 10px auto;
  padding: 13px 14px 12px;
  border: 1px solid var(--border-strong);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(var(--w-rgb), 0.04);
  color: var(--txt);
  font-size: 12.5px;
  line-height: 1.55;
  animation: pc-in 0.18s var(--ease, cubic-bezier(0.2, 0.8, 0.2, 1)) both;
}
@keyframes pc-in {
  from { opacity: 0; transform: translateY(7px) scale(0.985); }
  to { opacity: 1; transform: none; }
}
.pc-head { display: flex; align-items: flex-start; gap: 9px; }
.pc-head-icon {
  flex: none; width: 26px; height: 26px; border-radius: 8px;
  display: inline-flex; align-items: center; justify-content: center;
  color: #fff; background: linear-gradient(100deg, #6c7bff, #9a6cff);
  box-shadow: 0 3px 10px -3px rgba(120, 110, 255, 0.55);
}
.pc-head-txt { flex: 1; min-width: 0; }
.pc-title { display: flex; align-items: center; gap: 7px; font-size: 13.5px; font-weight: 700; color: var(--txt); line-height: 1.5; }
.pc-count { font-size: 10.5px; font-weight: 600; color: var(--txt-faint); background: rgba(var(--w-rgb), 0.06); border-radius: 999px; padding: 1px 7px; }
.pc-sub { margin-top: 1px; font-size: 11.5px; color: var(--txt-dim); line-height: 1.5; }
.pc-state { flex: none; font-size: 10.5px; font-weight: 600; border-radius: 999px; padding: 3px 9px; color: var(--accent-text); background: rgba(var(--accent-rgb), 0.1); border: 1px solid rgba(var(--accent-rgb), 0.3); white-space: nowrap; }
.pc-goal { margin: 11px 0 0; color: var(--txt); font-size: 14px; font-weight: 650; line-height: 1.5; overflow-wrap: anywhere; }
.pc-steps { margin: 10px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
.pc-steps li { display: flex; align-items: flex-start; gap: 10px; margin: 0; padding: 9px 10px; color: var(--txt-dim); border: 1px solid var(--line); border-radius: 10px; background: var(--bg); line-height: 1.45; }
.pc-step-no { flex: none; width: 20px; height: 20px; display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; font-size: 10.5px; font-weight: 700; color: var(--txt-dim); background: rgba(var(--w-rgb), 0.1); border: 1px solid var(--line); font-variant-numeric: tabular-nums; }
.pc-step-action { font-size: 12.5px; color: var(--txt); overflow-wrap: anywhere; }
.pc-risk { margin: 10px 0 0; padding: 3px 0 3px 10px; border-left: 2px solid rgba(250, 199, 117, 0.6); color: #e5c07b; font-size: 11.5px; line-height: 1.55; }
.pc-risk b { margin-right: 6px; font-weight: 600; }
.pc-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 13px; }
.pc-actions button { display: inline-flex; align-items: center; gap: 5px; height: 32px; padding: 0 15px; border-radius: 8px; font-size: 12px; font-weight: 700; cursor: pointer; border: 1px solid transparent; transition: opacity 0.15s, transform 0.12s, background 0.15s, color 0.15s, border-color 0.15s; }
.pc-reject { background: transparent; color: var(--txt-dim); border-color: var(--border-strong); }
.pc-reject:hover { color: var(--txt); border-color: var(--txt-faint); }
.pc-approve { color: #fff; background: linear-gradient(100deg, #6678ff, #8f6bff); box-shadow: 0 4px 14px -5px rgba(102, 120, 255, 0.6); }
.pc-approve:hover { opacity: 0.9; }
.pc-approve:active { transform: scale(0.97); }
</style>
