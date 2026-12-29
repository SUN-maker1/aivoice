<script setup lang="ts">
/* 计划卡：ws_plan(enter) 出方案 → 用户批准 → 自动收成一条进度胶囊（点开才看清单）。
   批准前是人工闸门（Claude Code ExitPlanMode 同款）；批准后不占正文，进度收进胶囊。
   视觉对齐 Claude Code / Kimi Code 的做法：一张卡只有一道外框，分区靠留白和字重，
   不再框中框。 */
import { computed } from 'vue'
import { toast, liveFor } from '../lib/state'
import { apiHeaders, withToken } from '../lib/api'
import { t } from '../lib/i18n'
import Icon from './Icon.vue'

export interface PlanData {
  conv_id: string
  goal: string
  steps: string[]
  risk: string
  approved?: boolean
}

/* expanded 由 Composer 受控：计划胶囊与其他胶囊（后台 Bash / 当前进度 / Agent）
   展开互斥——同一时刻只允许一个浮层打开。点胶囊 emit('toggle') 交给父级裁决。 */
const props = withDefaults(defineProps<{ plan: PlanData; expanded?: boolean }>(), { expanded: false })
const emit = defineEmits<{ (e: 'done'): void; (e: 'approved'): void; (e: 'toggle'): void }>()

/** 步骤兜底归一（最多 6 步）：服务端老版本或模型把 steps 写成一段字符串时，
 *  前端可能收到「一个字符一步」的数组——卡片会被撑到整屏，批准按钮直接顶出屏幕。
 *  这里把碎片拼回整段，先剥掉流式 JSON 的 [ " ] 外壳，再按行/编号/分号切开。 */
const MAX_STEPS = 6
function splitSteps(text: string): string[] {
  let t = String(text || '').trim()
  if (!t) return []
  // 流式 JSON 半包被按字符拆开：拼回来是 `["在 A 做 B","执行 C` 这样的残段
  t = t.replace(/^\[+/, '').replace(/\]+$/, '')
    .replace(/"\s*,\s*"/g, '\n')
    .replace(/^["']|["']$/g, '')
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
  const frag = list.length > MAX_STEPS && list.filter((s) => s.trim().length <= 2).length >= list.length * 0.7
  if (frag) list = splitSteps(list.join(''))
  return list.map((s) => s.trim().slice(0, 120)).filter(Boolean).slice(0, MAX_STEPS)
})

// 执行中的进度：用模型 todo_write 列的清单逐项打勾（步骤顺序与计划对齐）。
const progress = computed(() => {
  if (!props.plan.approved) return null
  const lv = liveFor(props.plan.conv_id)
  const todo = lv?.todo || []
  if (!todo.length) return null
  return {
    items: steps.value.map((s, i) => {
      const t = todo[i]
      return { text: s, done: t ? !!t.done : false }
    }),
    done: todo.filter((t: any) => t.done).length,
    total: todo.length,
  }
})
const allDone = computed(() => turnOver.value || (!!progress.value && progress.value.done >= progress.value.total))

/* 回合结束检测：正常收尾才算「已完成」；出错/被停止的回合显示「已中断」，不再假装完成 */
const turnOver = computed(() => {
  const lv = liveFor(props.plan.conv_id)
  return !!lv && !lv.active
})
const turnFailed = computed(() => {
  const lv = liveFor(props.plan.conv_id)
  return !!lv && !lv.active && !!lv.error
})
const finished = computed(() => allDone.value || (turnOver.value && !turnFailed.value))

/**
 * 步骤展示：把「文件路径」拆成蓝色小标签，动作句完整显示（不再砍到 40 字）。
 * 用户要的是看得清具体改哪里、改什么；截断成「在 xxx/AAA_main.c 的 m」等于没说。
 * 括号里的补充细节保留，card 会自然换行；鼠标悬停仍有完整原文 title。
 */
function briefStep(raw: string): { file: string; action: string } {
  const s = String(raw || '').trim()
  const colon = s.search(/[：:]/)
  let file = ''
  let body = s
  if (colon > 0 && colon < 80) {
    const head = s.slice(0, colon).trim()
    if (/[\\/]/.test(head) || /\.\w{1,8}$/.test(head)) {
      file = head
      body = s.slice(colon + 1).trim()
    }
  }
  return { file, action: body || s }
}

async function decide(action: 'approve' | 'reject') {
  try {
    const res = await fetch(withToken('/api/plan'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ conv_id: props.plan.conv_id, action }),
    })
    const j = await res.json().catch(() => ({}))
    if (!j.ok) { toast(t('操作失败：') + (j.error || t('未知')), 3000); return }
    toast(action === 'approve' ? t('计划已批准，AI 开始动手') : t('计划已拒绝'))
    if (action === 'approve') {
      emit('approved')
      window.dispatchEvent(new CustomEvent('aivoice-plan-approved', { detail: { conv_id: props.plan.conv_id } }))
    } else {
      emit('done')
    }
  } catch (e: any) {
    toast(t('操作失败：') + e.message, 3000)
  }
}
</script>

<template>
  <!-- 已批准态：胶囊常驻 + 向上浮层（与后台 Bash / 当前进度同款交互） -->
  <div v-if="plan.approved" class="pc-pill-wrap">
    <button class="pc-mini" :aria-expanded="expanded" @click="emit('toggle')">
      <span class="pc-mini-ico" :class="{ done: finished, failed: turnFailed }">
        <svg v-if="turnFailed" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
        <svg v-else-if="finished" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
        <Icon v-else name="refresh" :size="12" />
      </span>
      <span class="pc-mini-txt">{{ turnFailed ? t('pill.planInterrupted') : finished ? t('pill.planDone') : progress ? t('pill.planRunning', { done: String(progress.done), total: String(progress.total) }) : t('pill.planApproved') }}</span>
      <span v-if="progress && !finished" class="pc-mini-bar"><i :style="{ width: (100 * progress.done / progress.total) + '%' }"></i></span>
      <Icon name="chevron-down" :size="12" class="pc-mini-chev" :class="{ open: expanded }" />
    </button>
    <Transition name="task">
      <div v-if="expanded" class="pc-pop">
        <div class="pc-pop-head">
          <Icon name="layers" :size="12" />
          <span>{{ t('pill.planExec', { n: String(steps.length) }) }}</span>
          <span v-if="progress" class="pc-pop-run">{{ progress.done }}/{{ progress.total }}</span>
        </div>
        <ol class="pc-pop-steps">
          <li v-for="(it, i) in (progress?.items || steps.map((s) => ({ text: s, done: false })))" :key="i"
              :class="{ done: it.done, current: !it.done && (i === 0 || (progress?.items[i - 1] as any)?.done) }"
              :title="it.text">
            <span class="pc-step-no">{{ it.done ? '✓' : i + 1 }}</span>
            <span class="pc-step-body">
              <span v-if="briefStep(it.text).file" class="pc-step-file">{{ briefStep(it.text).file }}</span>
              <span class="pc-step-action">{{ briefStep(it.text).action }}</span>
            </span>
          </li>
        </ol>
      </div>
    </Transition>
  </div>

  <!-- 待批准态：人工闸门大卡片（App.vue 里展示） -->
  <div v-else class="plan-card">
    <!-- 头部：图标 chip + 标题 + 副标题 + 状态（对齐方案卡 ChoiceCard 的头部） -->
    <div class="pc-head">
      <span class="pc-head-icon"><Icon name="layers" :size="15" /></span>
      <div class="pc-head-txt">
        <div class="pc-title">{{ t('pill.plan') }}<span class="pc-count">{{ t('pill.planSteps', { n: String(steps.length) }) }}</span></div>
        <div class="pc-sub">{{ t('AI 准备按以下步骤动手，请你确认') }}</div>
      </div>
      <span class="pc-state">{{ t('待批准') }}</span>
    </div>

    <!-- 目标：全卡第一视觉层级，一句话说清要干嘛 -->
    <div class="pc-goal" :title="plan.goal">{{ plan.goal }}</div>

    <!-- 步骤：无框清单，accent 序号 + 文件名小标签 + 一句动作 -->
    <ol class="pc-steps">
      <li v-for="(s, i) in steps" :key="i" :title="s">
        <span class="pc-step-no">{{ i + 1 }}</span>
        <span class="pc-step-body">
          <span v-if="briefStep(s).file" class="pc-step-file">{{ briefStep(s).file }}</span>
          <span class="pc-step-action">{{ briefStep(s).action }}</span>
        </span>
      </li>
    </ol>

    <div v-if="plan.risk" class="pc-risk"><b>{{ t('风险') }}</b> {{ plan.risk }}</div>

    <!-- 动作：右下角一对按钮，无独立底栏 -->
    <div class="pc-actions">
      <button class="pc-reject" @click="decide('reject')">{{ t('拒绝') }}</button>
      <button class="pc-approve" @click="decide('approve')">
        <Icon name="check" :size="14" /> {{ t('批准并执行') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
/* 计划卡：视觉语言与方案卡 ChoiceCard 对齐——图标头部 + 卡片化步骤行 +
   渐变主按钮 + 入场动画。一道外框、无框中框；窄于输入卡、居中更聚焦。 */
.plan-card {
  box-sizing: border-box;
  max-width: 640px;
  width: 100%;
  margin: 0 auto;
  border: 1px solid var(--border-strong);
  border-radius: 14px;
  padding: 13px 14px 12px;
  background: var(--surface);
  box-shadow: var(--shadow-pop);
  color: var(--txt);
  font-size: 12.5px;
  line-height: 1.55;
  animation: pc-in 0.18s var(--ease, cubic-bezier(0.2, 0.8, 0.2, 1)) both;
  /* 卡片整体限高 + 纵向弹性：步骤多时只有清单内部滚，「批准并执行」永远留在可视区。
     之前步骤一多卡片就顶出窗口，用户根本点不到批准按钮。 */
  display: flex;
  flex-direction: column;
  max-height: min(72vh, 620px);
}
@keyframes pc-in {
  from { opacity: 0; transform: translateY(7px) scale(0.985); }
  to { opacity: 1; transform: none; }
}

/* 头部：图标 chip + 标题/副标题 + 状态胶囊 */
.pc-head { flex: none; display: flex; align-items: flex-start; gap: 9px; }
.pc-head-icon {
  flex: none;
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  color: #fff;
  background: linear-gradient(100deg, #6c7bff, #9a6cff);
  box-shadow: 0 3px 10px -3px rgba(120, 110, 255, 0.55);
}
.pc-head-txt { flex: 1; min-width: 0; }
.pc-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13.5px;
  font-weight: 700;
  color: var(--txt);
  line-height: 1.5;
}
.pc-count {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--txt-faint);
  background: rgba(var(--w-rgb), 0.06);
  border-radius: 999px;
  padding: 1px 7px;
}
.pc-sub { margin-top: 1px; font-size: 11.5px; color: var(--txt-dim); line-height: 1.5; }
.pc-state {
  flex: none;
  font-size: 10.5px;
  font-weight: 600;
  border-radius: 999px;
  padding: 3px 9px;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.1);
  border: 1px solid rgba(var(--accent-rgb), 0.3);
  white-space: nowrap;
}
.pc-state.run { color: var(--accent-text); }
.pc-state.done { color: var(--diff-add-txt); background: rgba(63, 185, 80, 0.12); border-color: rgba(63, 185, 80, 0.3); }
.pc-state.failed { color: var(--diff-del); background: rgba(248, 81, 73, 0.1); border-color: rgba(248, 81, 73, 0.3); }

/* 目标：全卡第一视觉层级，紧随头部 */
.pc-goal {
  flex: none;
  margin: 11px 0 0;
  color: var(--txt);
  font-size: 14px;
  font-weight: 650;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

/* 步骤：每个都像方案卡选项一样有边框/底色/圆角，序号做成 chip。
   清单自己滚（flex:1 + min-height:0），卡片头/目标/风险/按钮都固定不动。 */
.pc-steps {
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: rgba(var(--w-rgb), 0.18) transparent;
}
.pc-steps::-webkit-scrollbar { width: 8px; }
.pc-steps::-webkit-scrollbar-thumb {
  background: rgba(var(--w-rgb), 0.16);
  border-radius: 6px;
  border: 2px solid transparent;
  background-clip: content-box;
}
.pc-steps li {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 0;
  padding: 9px 10px;
  color: var(--txt-dim);
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--bg);
  line-height: 1.45;
  transition: border-color 0.15s, background 0.15s;
}
.pc-steps li:hover { border-color: rgba(var(--accent-rgb), 0.4); background: rgba(var(--accent-rgb), 0.06); }
.pc-step-no {
  flex: none;
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--txt-dim);
  background: rgba(var(--w-rgb), 0.1);
  border: 1px solid var(--line);
  font-variant-numeric: tabular-nums;
}
.pc-step-body { display: flex; align-items: baseline; gap: 7px; min-width: 0; flex-wrap: wrap; }
.pc-step-file {
  flex: 0 1 auto;
  max-width: 100%;
  overflow-wrap: anywhere;
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.1);
  padding: 1px 6px;
  border-radius: 4px;
}
.pc-step-action { font-size: 12.5px; color: var(--txt); overflow-wrap: anywhere; white-space: normal; }
.pc-steps li.current { border-color: rgba(var(--accent-rgb), 0.5); background: rgba(var(--accent-rgb), 0.08); }
.pc-steps li.current .pc-step-no {
  color: #fff;
  border-color: transparent;
  background: linear-gradient(100deg, #6c7bff, #9a6cff);
  animation: pc-cur 1.4s ease-in-out infinite;
}
@keyframes pc-cur { 0%,100% { opacity: 1; } 50% { opacity: 0.55; } }
.pc-steps li.done { opacity: 0.6; }
.pc-steps li.done .pc-step-no { color: #fff; border-color: transparent; background: rgba(63, 185, 80, 0.85); }
.pc-steps li.done .pc-step-action { text-decoration: line-through; text-decoration-color: var(--txt-faint); }

/* 风险：一行警示，左边一条竖线，不围框 */
.pc-risk {
  flex: none;
  margin: 10px 0 0;
  padding: 3px 0 3px 10px;
  border-left: 2px solid rgba(250, 199, 117, 0.6);
  color: #e5c07b;
  font-size: 11.5px;
  line-height: 1.55;
}
.pc-risk b { margin-right: 6px; font-weight: 600; }

/* 动作：卡内右下角，渐变主按钮（与方案卡「继续」一致）。固定不参与滚动，永远可点 */
.pc-actions {
  flex: none;
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 13px;
}
.pc-actions button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 15px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  border: 1px solid transparent;
  transition: opacity 0.15s, transform 0.12s, background 0.15s, color 0.15s, border-color 0.15s;
}
.pc-reject { background: transparent; color: var(--txt-dim); border-color: var(--border-strong); }
.pc-reject:hover { color: var(--txt); border-color: var(--txt-faint); }
.pc-approve { color: #fff; background: linear-gradient(100deg, #6678ff, #8f6bff); box-shadow: 0 4px 14px -5px rgba(102, 120, 255, 0.6); }
.pc-approve:hover { opacity: 0.9; }
.pc-approve:active { transform: scale(0.97); }

/* 已批准态：胶囊 + 向上浮层的定位容器（与后台 Bash 的 pill-wrap 同构） */
.pc-pill-wrap {
  /* 浮层统一由 Composer 的 .task-wrap 作定位锚点（与输入卡等宽对齐） */
  position: static;
  display: flex;
  flex-direction: column;
  align-items: center;
  flex: none;
}
/* 收起态：与其他状态胶囊统一规格；紫色只留在图标上作色标 */
.pc-mini {
  box-sizing: border-box;
  width: fit-content;
  min-width: var(--pill-min-w);
  max-width: calc(100% - 8px);
  margin: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  height: var(--pill-h);
  padding: 0 10px 0 8px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--pill-fg);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  text-align: left;
  transition: background 0.16s, border-color 0.16s, color 0.16s;
}
.pc-mini:hover, .pc-mini[aria-expanded="true"] { border-color: var(--border-strong); color: var(--txt); background: var(--surface-3); }
.pc-mini-ico {
  flex: none;
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  color: #b79cff;
  background: rgba(167, 139, 250, 0.18);
}
.pc-mini-ico.done { color: var(--diff-add-txt); background: rgba(5, 223, 114, 0.14); }
.pc-mini-ico.failed { color: var(--diff-del); background: rgba(248, 81, 73, 0.12); }
.pc-mini-ico .icon, .pc-mini-ico svg { animation: pc-mini-spin 1.6s linear infinite; }
.pc-mini-ico.done svg, .pc-mini-ico.failed svg { animation: none; }
@keyframes pc-mini-spin { to { transform: rotate(360deg); } }
.pc-mini-txt { flex: none; font-weight: 500; color: var(--pill-fg); }
.pc-mini-bar {
  flex: none;
  width: 64px;
  height: 4px;
  border-radius: 2px;
  background: rgba(var(--w-rgb), 0.1);
  overflow: hidden;
}
.pc-mini-bar i { display: block; height: 100%; border-radius: 2px; background: #a78bfa; transition: width var(--dur-4) var(--ease-out); }
.pc-mini-chev { flex: none; color: var(--txt-faint); transition: transform 0.18s var(--ease); }
.pc-mini-chev.open { transform: rotate(180deg); }

/* 向上浮层：与 Composer 的 .task-list 同款内收定位，展开不占正文、不盖输入框 */
.pc-pop {
  position: absolute;
  bottom: calc(100% + 8px);
  left: var(--strip-inset, 12px);
  right: var(--strip-inset, 12px);
  z-index: var(--z-strip);
  width: auto;
  box-sizing: border-box;
  padding: 9px 11px 10px;
  border-radius: 13px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-pop);
}
.pc-pop-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--txt-faint);
  padding: 1px 2px 7px;
}
.pc-pop-head svg { color: var(--accent); flex: none; }
.pc-pop-run { margin-left: auto; color: var(--diff-add-txt); font-variant-numeric: tabular-nums; }
.pc-pop-steps { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; max-height: 240px; overflow-y: auto; overscroll-behavior: contain; }
.pc-pop-steps li {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 0;
  padding: 7px 8px;
  border-radius: 8px;
  line-height: 1.45;
}
.pc-pop-steps li:hover { background: rgba(var(--w-rgb), 0.04); }
.pc-pop-steps li.current { background: rgba(var(--accent-rgb), 0.08); }
.pc-pop-steps li.done { opacity: 0.6; }
.pc-pop-steps li.done .pc-step-no { color: #fff; background: rgba(63, 185, 80, 0.85); }
.pc-pop-steps li.done .pc-step-action { text-decoration: line-through; text-decoration-color: var(--txt-faint); }
.pc-pop-steps li.current .pc-step-no { color: #fff; border-color: transparent; background: linear-gradient(100deg, #6c7bff, #9a6cff); animation: pc-cur 1.4s ease-in-out infinite; }
/* 浮层里的序号 chip 尺寸与步骤行对齐（复用 .pc-step-no 的配色） */
.pc-pop-steps .pc-step-no { width: 20px; height: 20px; display: inline-flex; align-items: center; justify-content: center; }
.task-enter-active, .task-leave-active { transition: opacity 0.16s var(--ease), transform 0.16s var(--ease); }
.task-enter-from, .task-leave-to { opacity: 0; transform: translateY(5px); }
</style>
