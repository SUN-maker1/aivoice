<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import type { OfficeCharacter, OfficeRoutine, OfficeSettings } from '../lib/officeTypes'
import {
  createOfficeRoutine, deleteOfficeRoutine, runOfficeRoutineNow, updateOfficeRoutine, updateOfficeSettings,
} from '../lib/officeApi'
import { toast } from '../lib/state'
import { routineModeLabel, routineScheduleLabel, routineStatusMeta, formatCountdown } from '../lib/officePhase3'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'

const props = defineProps<{
  routines?: OfficeRoutine[]
  characters: OfficeCharacter[]
  workspaces?: Array<{ id: string; name: string }>
  routinesEnabled?: boolean
}>()

const emit = defineEmits<{
  openTask: [id: string]
  openGroup: [id: string]
  settingsUpdated: [s: OfficeSettings]
}>()

const list = computed(() => props.routines || [])
const now = ref(Date.now())
const timer = window.setInterval(() => { now.value = Date.now() }, 1000)
onBeforeUnmount(() => window.clearInterval(timer))

const editorOpen = ref(false)
const editingId = ref('')
const busyId = ref('')
const saving = ref(false)
const masterBusy = ref(false)
const confirmDelId = ref('')

const draft = reactive({
  name: '', prompt: '', mode: 'direct' as OfficeRoutine['mode'],
  targetIds: [] as string[], scheduleType: 'interval' as 'interval' | 'daily',
  intervalMinutes: 30, dailyTime: '09:00', wsId: '',
  useWorktree: false, confirmPlan: false,
})

function resetDraft() {
  Object.assign(draft, {
    name: '', prompt: '', mode: 'direct', targetIds: props.characters[0]?.id ? [props.characters[0].id] : [],
    scheduleType: 'interval', intervalMinutes: 30, dailyTime: '09:00', wsId: '',
    useWorktree: false, confirmPlan: false,
  })
}

function openCreate() {
  editingId.value = ''
  resetDraft()
  editorOpen.value = true
}

function openEdit(r: OfficeRoutine) {
  editingId.value = r.id
  Object.assign(draft, {
    name: r.name, prompt: r.prompt, mode: r.mode, targetIds: [...r.targetIds],
    scheduleType: r.scheduleType, intervalMinutes: r.intervalMinutes, dailyTime: r.dailyTime, wsId: r.wsId || '',
    useWorktree: !!r.useWorktree, confirmPlan: !!r.confirmPlan,
  })
  editorOpen.value = true
}

function toggleTarget(id: string) {
  if (draft.mode === 'direct') { draft.targetIds = [id]; return }
  draft.targetIds = draft.targetIds.includes(id) ? draft.targetIds.filter((x) => x !== id) : [...draft.targetIds, id]
}

function pickMode(m: OfficeRoutine['mode']) {
  draft.mode = m
  if (m === 'direct' && draft.targetIds.length > 1) draft.targetIds = draft.targetIds.slice(0, 1)
  if (m !== 'direct' && !draft.targetIds.length && props.characters.length) draft.targetIds = props.characters.slice(0, 2).map((c) => c.id)
}

async function saveRoutine() {
  if (saving.value) return
  if (!draft.prompt.trim()) { toast('请填写排班要自动执行的指令', { kind: 'error' }); return }
  if (draft.mode === 'direct' && !draft.targetIds.length) { toast('定向排班请选择一位执行成员', { kind: 'error' }); return }
  if (draft.mode !== 'direct' && draft.mode !== 'auto' && !draft.targetIds.length) { toast('请至少选一位参与成员', { kind: 'error' }); return }
  saving.value = true
  try {
    const payload: Partial<OfficeRoutine> = {
      name: draft.name.trim() || undefined, prompt: draft.prompt.trim(), mode: draft.mode,
      targetIds: draft.mode === 'auto' ? [] : [...draft.targetIds],
      wsId: draft.wsId, scheduleType: draft.scheduleType, intervalMinutes: Number(draft.intervalMinutes) || 30,
      dailyTime: draft.dailyTime || '09:00', useWorktree: draft.useWorktree, confirmPlan: draft.confirmPlan,
    }
    const saved = editingId.value ? await updateOfficeRoutine(editingId.value, payload) : await createOfficeRoutine(payload)
    toast(editingId.value ? '排班已更新' : `排班「${saved.name}」已创建，将按计划自动运行`, { kind: 'success' })
    editorOpen.value = false
  } catch (e: any) { toast(e?.message || '保存排班失败', { kind: 'error' }) } finally { saving.value = false }
}

async function toggleRoutine(r: OfficeRoutine) {
  try {
    await updateOfficeRoutine(r.id, { enabled: !r.enabled })
    if (!r.enabled) toast(`已重新启用「${r.name}」，到点自动执行`, { kind: 'success' })
  } catch (e: any) { toast(e?.message || '切换失败', { kind: 'error' }) }
}

async function runNow(r: OfficeRoutine) {
  if (busyId.value) return
  busyId.value = r.id
  try {
    await runOfficeRoutineNow(r.id)
    toast(`已手动触发「${r.name}」，可在任务看板或角色面板查看进度`, { kind: 'success' })
  } catch (e: any) { toast(e?.message || '触发失败', { kind: 'error' }) } finally { busyId.value = '' }
}

async function removeRoutine(r: OfficeRoutine) {
  if (confirmDelId.value !== r.id) { confirmDelId.value = r.id; window.setTimeout(() => { if (confirmDelId.value === r.id) confirmDelId.value = '' }, 3000); return }
  try {
    await deleteOfficeRoutine(r.id)
    confirmDelId.value = ''
    toast('排班已删除', { kind: 'info' })
  } catch (e: any) { toast(e?.message || '删除失败', { kind: 'error' }) }
}

async function toggleMaster() {
  if (masterBusy.value) return
  masterBusy.value = true
  try {
    const s = await updateOfficeSettings({ routinesEnabled: props.routinesEnabled === false })
    emit('settingsUpdated', s)
    toast(s.routinesEnabled !== false ? '已恢复全部定时排班的自动运行' : '已全局暂停自动排班（仍可手动立即跑一次）', { kind: 'info' })
  } catch (e: any) { toast(e?.message || '设置失败', { kind: 'error' }) } finally { masterBusy.value = false }
}

const charName = (id: string) => props.characters.find((c) => c.id === id)?.name || '成员'
const avatarOf = (id: string) => props.characters.find((c) => c.id === id)?.avatar || { robot: true, hair: 0, outfit: 0, skin: '#d4efe9', hairColor: '#2b4f4a', shirt: '#4db6a3', accent: '#8ff5d2', accessory: 0 }

function lastResult(r: OfficeRoutine) {
  if (r.lastTaskId) { emit('openTask', r.lastTaskId); return }
  if (r.lastGroupId) emit('openGroup', r.lastGroupId)
}
</script>

<template>
  <div class="orp-wrap">
    <div class="orp-top">
      <div class="orp-top-text">
        <b>定时排班 · 自动值班</b>
        <p>让同事按固定节奏自动干活（巡检、盯盘、整点整理报告），到点真实调用模型，请注意花费</p>
      </div>
      <button type="button" class="orp-master" :class="{ on: routinesEnabled !== false }" :disabled="masterBusy" @click="toggleMaster">
        <span class="orp-mdot" />{{ routinesEnabled !== false ? '自动排班总开关：开' : '自动排班总开关：关' }}
      </button>
      <button type="button" class="orp-new" @click="openCreate"><Icon name="plus" :size="13" /> 新建排班</button>
    </div>

    <div v-if="routinesEnabled === false" class="orp-warn-banner">
      全局自动排班已暂停，到点不会自动派活；点击卡片上的「立即跑一次」仍可手动触发。新建排班默认开启。
    </div>

    <div v-if="editorOpen" class="orp-editor">
      <div class="orp-ed-head">
        <b>{{ editingId ? '编辑排班' : '新建排班值班' }}</b>
        <button type="button" class="orp-x" @click="editorOpen = false"><Icon name="close" :size="13" /></button>
      </div>
      <div class="orp-ed-grid">
        <label class="orp-field"><span>排班名称</span><input v-model="draft.name" placeholder="例如：每小时代码仓库巡检（可留空自动取指令摘要）" maxlength="60" /></label>
        <div class="orp-field">
          <span>下发方式</span>
          <div class="orp-segs">
            <button v-for="m in (['direct', 'manager', 'broadcast', 'auto'] as const)" :key="m" type="button" :class="{ on: draft.mode === m }" @click="pickMode(m)">{{ routineModeLabel(m) }}</button>
          </div>
        </div>
      </div>
      <label class="orp-field"><span>自动执行的指令内容</span><textarea v-model="draft.prompt" rows="2" placeholder="例如：检查当前工作区最近的代码改动与测试状态，把异常风险整理成简报…" /></label>

      <div class="orp-field">
        <span>{{ draft.mode === 'direct' ? '执行成员（定向排班选 1 人）' : '执行/参与成员' }}</span>
        <div class="orp-ppl">
          <button v-for="c in characters" :key="c.id" type="button" class="orp-pchip" :class="{ on: draft.targetIds.includes(c.id) }" @click="toggleTarget(c.id)">
            <OfficeAvatarBadge :avatar="c.avatar" :size="20" />{{ c.name }}
          </button>
        </div>
      </div>

      <div class="orp-ed-grid three">
        <div class="orp-field">
          <span>运行频率</span>
          <div class="orp-segs">
            <button type="button" :class="{ on: draft.scheduleType === 'interval' }" @click="draft.scheduleType = 'interval'">按间隔循环</button>
            <button type="button" :class="{ on: draft.scheduleType === 'daily' }" @click="draft.scheduleType = 'daily'">每天固定时刻</button>
          </div>
        </div>
        <div v-if="draft.scheduleType === 'interval'" class="orp-field">
          <span>间隔分钟数</span>
          <div class="orp-interval-row">
            <input v-model.number="draft.intervalMinutes" type="number" min="1" max="1440" />
            <button v-for="m in [15, 30, 60, 120]" :key="m" type="button" class="orp-mini-pill" :class="{ on: draft.intervalMinutes === m }" @click="draft.intervalMinutes = m">{{ m < 60 ? m + '分' : (m / 60) + '时' }}</button>
          </div>
        </div>
        <div v-else class="orp-field">
          <span>每天几点运行</span>
          <input v-model="draft.dailyTime" type="time" />
        </div>
        <div class="orp-field">
          <span>工作目录（可选）</span>
          <select v-model="draft.wsId" class="orp-sel">
            <option value="">跟随角色绑定目录</option>
            <option v-for="w in (workspaces || [])" :key="w.id" :value="w.id">{{ w.name }}</option>
          </select>
        </div>
      </div>

      <div class="orp-flags">
        <label><input v-model="draft.useWorktree" type="checkbox" /> 用独立 Git 工作树隔离执行</label>
        <label v-if="draft.mode === 'manager' || draft.mode === 'auto'"><input v-model="draft.confirmPlan" type="checkbox" /> 先拆协同单等我确认再跑</label>
        <span class="orp-tip">排班创建后从下一个时间点开始运行（不会立刻偷跑）；连续失败 3 次或欠费会自动暂停保护额度。</span>
      </div>

      <div class="orp-ed-foot">
        <button type="button" class="orp-cancel" @click="editorOpen = false">取消</button>
        <button type="button" class="orp-save" :disabled="saving" @click="saveRoutine">{{ saving ? '保存中…' : (editingId ? '保存修改' : '创建排班') }}</button>
      </div>
    </div>

    <div v-if="!list.length && !editorOpen" class="orp-empty">
      <Icon name="clock" :size="28" />
      <b>还没有排班任务</b>
      <p>可以给团队设「每天 09:00 晨间简报」或「每 60 分钟工作区巡检」，成员会自动去工位执行。</p>
      <button type="button" class="orp-new" @click="openCreate">+ 建第一条自动值班</button>
    </div>

    <div v-else class="orp-list">
      <article v-for="r in list" :key="r.id" class="orp-card" :class="{ off: !r.enabled, running: r.lastStatus === 'running' }">
        <div class="orp-c-head">
          <div class="orp-c-title">
            <b>{{ r.name }}</b>
            <span class="orp-st" :style="{ color: routineStatusMeta(r).color, background: routineStatusMeta(r).color + '1f' }">{{ routineStatusMeta(r).label }}</span>
          </div>
          <button type="button" class="orp-switch" :class="{ on: r.enabled }" role="switch" :aria-checked="r.enabled" :title="r.enabled ? '点击停用此排班' : '点击启用此排班'" @click="toggleRoutine(r)"><i /></button>
        </div>

        <p class="orp-c-prompt" :title="r.prompt">{{ r.prompt }}</p>

        <div class="orp-c-meta">
          <span class="orp-pill gold"><Icon name="clock" :size="11" /> {{ routineScheduleLabel(r) }}</span>
          <span class="orp-pill">{{ routineModeLabel(r.mode) }}</span>
          <span v-if="r.useWorktree" class="orp-pill purple">工作树隔离</span>
          <span v-if="r.confirmPlan" class="orp-pill">先审单</span>
          <div class="orp-avatars" :title="r.targetIds.length ? r.targetIds.map(charName).join('、') : '自动选人'">
            <template v-if="r.targetIds.length">
              <OfficeAvatarBadge v-for="cid in r.targetIds.slice(0, 4)" :key="cid" :avatar="avatarOf(cid)" :size="20" />
              <span class="orp-tnames">{{ r.targetIds.slice(0, 2).map(charName).join('、') }}{{ r.targetIds.length > 2 ? ` 等${r.targetIds.length}人` : '' }}</span>
            </template>
            <span v-else class="orp-tnames">自动选人</span>
          </div>
        </div>

        <div class="orp-c-next">
          <template v-if="r.enabled">
            <span class="orp-next-label">下次执行</span>
            <b class="orp-countdown">{{ r.lastStatus === 'running' ? '本轮完成后自动接下一轮' : (r.nextRunAt - now <= 0 ? '即将触发…' : formatCountdown(r.nextRunAt - now)) }}</b>
          </template>
          <span v-else class="orp-paused-text">自动执行已暂停（可手动立即跑一次）</span>
          <span class="orp-counts">共跑 {{ r.runCount }} 次 · 成功 {{ r.successCount }} · 未成功 {{ r.failCount }}</span>
        </div>

        <div v-if="r.lastMessage" class="orp-c-last" :class="{ bad: ['failed', 'circuit_paused', 'quota_paused'].includes(r.lastStatus), warn: r.lastStatus === 'awaiting_plan' }" :title="r.lastMessage">
          {{ r.lastMessage }}
        </div>

        <div class="orp-c-foot">
          <button type="button" class="orp-act primary" :disabled="!!busyId || r.lastStatus === 'running'" @click="runNow(r)">
            <Icon name="play" :size="11" /> {{ busyId === r.id ? '正在下发…' : '立即跑一次' }}
          </button>
          <button type="button" class="orp-act" @click="openEdit(r)">编辑</button>
          <button v-if="r.lastTaskId || r.lastGroupId" type="button" class="orp-act link" @click="lastResult(r)">上次结果 →</button>
          <button type="button" class="orp-act danger" :class="{ confirm: confirmDelId === r.id }" @click="removeRoutine(r)">
            {{ confirmDelId === r.id ? '确认删除？' : '删除' }}
          </button>
        </div>
      </article>
    </div>
  </div>
</template>

<style scoped>
.orp-wrap { height: 100%; overflow-y: auto; padding: 12px 14px 16px; display: flex; flex-direction: column; gap: 10px; color: var(--txt); }
.orp-top { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; flex: none; }
.orp-top-text { flex: 1; min-width: 200px; }
.orp-top-text b { font-size: 13px; }
.orp-top-text p { margin: 3px 0 0; font-size: 11px; color: var(--txt-dim); line-height: 1.45; }
.orp-master { display: inline-flex; align-items: center; gap: 6px; height: 29px; padding: 0 10px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11px; cursor: pointer; }
.orp-mdot { width: 7px; height: 7px; border-radius: 50%; background: #e76f51; }
.orp-master.on { border-color: rgba(77,182,163,0.45); color: #3fa65a; background: rgba(77,182,163,0.08); }
.orp-master.on .orp-mdot { background: #4db6a3; box-shadow: 0 0 0 3px rgba(77,182,163,0.18); }
.orp-new { display: inline-flex; align-items: center; gap: 4px; height: 30px; padding: 0 12px; border: none; border-radius: 9px; background: var(--accent); color: #fff; font-size: 12px; font-weight: 600; cursor: pointer; }

.orp-warn-banner { padding: 8px 11px; border-radius: 10px; background: rgba(224,159,62,0.12); border: 1px solid rgba(224,159,62,0.35); color: #d48c1e; font-size: 11.5px; line-height: 1.5; }

.orp-editor { padding: 12px 14px; border-radius: 14px; background: var(--surface); border: 1.5px solid rgba(var(--accent-rgb), 0.4); display: flex; flex-direction: column; gap: 9px; flex: none; }
.orp-ed-head { display: flex; justify-content: space-between; align-items: center; font-size: 12.5px; }
.orp-x { border: none; background: transparent; color: var(--txt-dim); cursor: pointer; width: 24px; height: 24px; display: flex; align-items: center; justify-content: center; }
.orp-ed-grid { display: grid; grid-template-columns: 1fr 1.3fr; gap: 10px; }
.orp-ed-grid.three { grid-template-columns: 1fr 1.1fr 1fr; }
@media (max-width: 900px) { .orp-ed-grid, .orp-ed-grid.three { grid-template-columns: 1fr; } }
.orp-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.orp-field > span { font-size: 11px; color: var(--txt-dim); font-weight: 600; }
.orp-field input, .orp-field textarea, .orp-sel {
  width: 100%; box-sizing: border-box; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--txt);
  padding: 7px 9px; font-size: 12px; outline: none; font-family: inherit;
}
.orp-segs { display: flex; gap: 4px; flex-wrap: wrap; }
.orp-segs button { height: 30px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--txt-dim); font-size: 11px; cursor: pointer; }
.orp-segs button.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.1); color: var(--txt); font-weight: 600; }
.orp-interval-row { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.orp-interval-row input { width: 72px; }
.orp-mini-pill { height: 28px; padding: 0 7px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--txt-dim); font-size: 11px; cursor: pointer; }
.orp-mini-pill.on { border-color: var(--accent); color: var(--accent); }
.orp-ppl { display: flex; flex-wrap: wrap; gap: 5px; }
.orp-pchip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 9px 2px 4px; border-radius: 999px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 11px; cursor: pointer; }
.orp-pchip.on { border-color: var(--accent); background: rgba(var(--accent-rgb), 0.12); font-weight: 600; }
.orp-flags { display: flex; align-items: center; flex-wrap: wrap; gap: 14px; font-size: 11px; color: var(--txt); }
.orp-flags label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
.orp-tip { font-size: 10.5px; color: var(--txt-dim); flex: 1 1 100%; }
.orp-ed-foot { display: flex; justify-content: flex-end; gap: 8px; }
.orp-cancel { height: 30px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: var(--txt-dim); cursor: pointer; font-size: 11.5px; }
.orp-save { height: 30px; padding: 0 14px; border: none; border-radius: 8px; background: var(--accent); color: #fff; font-weight: 600; font-size: 12px; cursor: pointer; }

.orp-empty { padding: 28px 20px; border-radius: 16px; border: 1px dashed var(--line); display: flex; flex-direction: column; align-items: center; text-align: center; gap: 7px; color: var(--txt-dim); }
.orp-empty b { font-size: 13px; color: var(--txt); }
.orp-empty p { margin: 0 0 6px; font-size: 11.5px; max-width: 420px; line-height: 1.55; }

.orp-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 10px; align-content: start; }
.orp-card { padding: 11px 12px; border-radius: 13px; background: var(--surface); border: 1px solid var(--line); display: flex; flex-direction: column; gap: 7px; transition: border-color 0.15s; }
.orp-card.running { border-color: rgba(91,141,237,0.5); box-shadow: 0 4px 16px rgba(91,141,237,0.08); }
.orp-card.off { background: color-mix(in srgb, var(--surface) 70%, var(--bg)); }
.orp-c-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.orp-c-title { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }
.orp-c-title b { font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 180px; }
.orp-st { font-size: 10px; font-weight: 600; padding: 2px 6px; border-radius: 6px; white-space: nowrap; }
.orp-switch { width: 34px; height: 19px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--line); position: relative; cursor: pointer; flex: none; padding: 0; }
.orp-switch i { position: absolute; left: 2px; top: 2px; width: 13px; height: 13px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.25); transition: transform 0.18s ease; }
.orp-switch.on { background: #4db6a3; border-color: #4db6a3; }
.orp-switch.on i { transform: translateX(15px); }
.orp-c-prompt { margin: 0; font-size: 11.5px; color: var(--txt); line-height: 1.5; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; min-height: 2.8em; }
.orp-c-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; }
.orp-pill { display: inline-flex; align-items: center; gap: 3px; font-size: 10px; padding: 2px 6px; border-radius: 5px; background: var(--bg); border: 1px solid var(--line); color: var(--txt-dim); }
.orp-pill.gold { color: #d48c1e; background: rgba(233,180,76,0.1); border-color: rgba(233,180,76,0.25); }
.orp-pill.purple { color: #9b5de5; background: rgba(155,93,229,0.1); }
.orp-avatars { margin-left: auto; display: flex; align-items: center; gap: 2px; min-width: 0; }
.orp-tnames { font-size: 10px; color: var(--txt-dim); margin-left: 3px; max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.orp-c-next { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 8px; border-radius: 8px; background: var(--bg); flex-wrap: wrap; }
.orp-next-label { font-size: 10px; color: var(--txt-dim); margin-right: 3px; }
.orp-countdown { font-size: 11.5px; color: var(--accent); font-variant-numeric: tabular-nums; }
.orp-counts { font-size: 10px; color: var(--txt-dim); margin-left: auto; font-variant-numeric: tabular-nums; }
.orp-paused-text { font-size: 10.5px; color: var(--txt-dim); }

.orp-c-last { font-size: 10.5px; color: var(--txt-dim); line-height: 1.45; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.orp-c-last.bad { color: #e76f51; }
.orp-c-last.warn { color: #d48c1e; }

.orp-c-foot { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; margin-top: 1px; }
.orp-act { display: inline-flex; align-items: center; gap: 4px; height: 25px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 10.5px; cursor: pointer; }
.orp-act.primary { background: rgba(var(--accent-rgb), 0.12); border-color: rgba(var(--accent-rgb), 0.4); color: var(--accent); font-weight: 600; }
.orp-act:disabled { opacity: 0.5; cursor: default; }
.orp-act.link { border-color: transparent; color: var(--accent); background: transparent; }
.orp-act.danger { margin-left: auto; background: transparent; border-color: transparent; color: var(--txt-dim); }
.orp-act.danger.confirm { color: #e76f51; background: rgba(231,111,81,0.12); border-color: rgba(231,111,81,0.35); }
</style>
