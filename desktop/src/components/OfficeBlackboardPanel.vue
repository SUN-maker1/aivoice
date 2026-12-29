<script setup lang="ts">
import { computed, ref } from 'vue'
import type { OfficeBlackboardEntry, OfficeCharacter, OfficeSettings } from '../lib/officeTypes'
import { officeDeleteBlackboard, officePinBlackboard, officePostBlackboard, updateOfficeSettings } from '../lib/officeApi'
import { toast } from '../lib/state'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'

const props = defineProps<{
  items?: OfficeBlackboardEntry[]
  characters: OfficeCharacter[]
  autoReview?: boolean
  peerAssist?: boolean
}>()

const emit = defineEmits<{
  settingsUpdated: [s: OfficeSettings]
  openTask: [id: string]
}>()

const KINDS = ['约定', '共识', '发现', '风险', '提示'] as const
const KIND_COLOR: Record<string, string> = {
  约定: '#e9b44c', 共识: '#4db6a3', 发现: '#5b8def', 风险: '#e76f51', 提示: '#9b5de5',
}

const text = ref('')
const kind = ref<string>('约定')
const pinned = ref(false)
const posting = ref(false)
const filter = ref<'all' | 'pinned'>('all')
const confirmDelId = ref('')
const cfgBusy = ref(false)

const all = computed(() => props.items || [])
const pinnedCount = computed(() => all.value.filter((e) => e.pinned).length)
const filtered = computed(() => filter.value === 'pinned' ? all.value.filter((e) => e.pinned) : all.value)

function timeLabel(ts: number): string {
  const diff = Math.max(0, Date.now() - ts)
  if (diff < 45_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function avatarOf(cid: string) {
  return props.characters.find((c) => c.id === cid)?.avatar || null
}

async function publish() {
  if (!text.value.trim() || posting.value) return
  posting.value = true
  try {
    const saved = await officePostBlackboard({ text: text.value.trim(), kind: kind.value, pinned: pinned.value })
    text.value = ''
    pinned.value = false
    toast(saved.deliveredTo ? `已上板，并实时推送进 ${saved.deliveredTo} 位正在执行同事的下一轮推理` : '已上板并写入共享记忆，后续新任务自动读取', { kind: 'success' })
  } catch (e: any) { toast(e?.message || '发布失败', { kind: 'error' }) } finally { posting.value = false }
}

async function togglePeerAssist() {
  if (cfgBusy.value) return
  cfgBusy.value = true
  try {
    const next = props.peerAssist === false
    const s = await updateOfficeSettings({ peerAssist: next })
    emit('settingsUpdated', s)
    toast(next ? '已开启同事互助接力：角色写【求助】会自动请同事帮办并回流黑板' : '已关闭同事互助接力（避免自动派生额外帮办任务）', { kind: 'info' })
  } catch (e: any) { toast(e?.message || '设置失败', { kind: 'error' }) } finally { cfgBusy.value = false }
}

async function togglePin(e: OfficeBlackboardEntry) {
  try { await officePinBlackboard(e.id, !e.pinned) } catch (err: any) { toast(err?.message || '操作失败', { kind: 'error' }) }
}

async function removeEntry(e: OfficeBlackboardEntry) {
  if (confirmDelId.value !== e.id) {
    confirmDelId.value = e.id
    window.setTimeout(() => { if (confirmDelId.value === e.id) confirmDelId.value = '' }, 2600)
    return
  }
  try {
    await officeDeleteBlackboard(e.id)
    confirmDelId.value = ''
    toast('已从共享记忆移除', { kind: 'info' })
  } catch (err: any) { toast(err?.message || '删除失败', { kind: 'error' }) }
}

async function toggleDefaultReview() {
  if (cfgBusy.value) return
  cfgBusy.value = true
  try {
    const s = await updateOfficeSettings({ autoReview: props.autoReview !== true })
    emit('settingsUpdated', s)
    toast(s.autoReview ? '已默认开启协同自动质检：交付先审刺再汇总' : '已关闭默认自动质检（单个协同单仍可单独开启）', { kind: 'info' })
  } catch (e: any) { toast(e?.message || '设置失败', { kind: 'error' }) } finally { cfgBusy.value = false }
}
</script>

<template>
  <div class="obb-wrap">
    <section class="obb-hero">
      <div class="obb-hero-main">
        <span class="obb-brain-icon"><Icon name="brain" :size="22" /></span>
        <div>
          <b>团队共享大脑 · 工作黑板</b>
          <p>就像大脑的「工作记忆」：所有成员开工都会读到置顶与最新共识；你发布的内容还会实时插播给正在工位干活的同事</p>
        </div>
      </div>
      <div class="obb-hero-pills">
        <span class="obb-hpill">{{ all.length }} 条共享记忆</span>
        <span class="obb-hpill gold">{{ pinnedCount }} 条置顶约定</span>
      </div>
    </section>

    <div class="obb-cfg-strip">
      <div class="obb-cfg-text">
        <b>协同自动质检回环</b>
        <span>开启后：主管协同的子任务全部做完先交审阅员挑刺 → 不合格自动带意见退回返工 → 合格后再进主管汇总（默认新协同单生效，可在协同单上单独开关）</span>
      </div>
      <button type="button" class="obb-switch" :class="{ on: autoReview === true }" role="switch" :aria-checked="autoReview === true" :disabled="cfgBusy" @click="toggleDefaultReview"><i /></button>
    </div>

    <div class="obb-cfg-strip">
      <div class="obb-cfg-text">
        <b>同事互助接力 · 发挥各自潜能</b>
        <span>角色遇到跨专长缺口可在汇报写「【求助】@同事名：需求」，系统真实派单给被点名的同事在工位帮办，成果自动回流共享黑板（每任务最多 2 项、协助任务不再派生，严格防扩散烧 token）</span>
      </div>
      <button type="button" class="obb-switch" :class="{ on: peerAssist !== false }" role="switch" :aria-checked="peerAssist !== false" :disabled="cfgBusy" @click="togglePeerAssist"><i /></button>
    </div>

    <section class="obb-pub-card">
      <div class="obb-kind-row">
        <button v-for="k in KINDS" :key="k" type="button" class="obb-kind-btn" :class="{ on: kind === k }" :style="kind === k ? { borderColor: KIND_COLOR[k], color: KIND_COLOR[k], background: KIND_COLOR[k] + '16' } : {}" @click="kind = k">{{ k }}</button>
        <button type="button" class="obb-pin-btn" :class="{ on: pinned }" @click="pinned = !pinned"><Icon name="star" :size="12" /> {{ pinned ? '置顶记忆' : '普通记忆' }}</button>
      </div>
      <textarea v-model="text" rows="2" maxlength="180" placeholder="给团队大脑写一条约定、契约或纠偏提示（例如：所有 API 字段统一 camelCase，后端先写进黑板再让前端对接）…" @keydown.ctrl.enter="publish" />
      <div class="obb-pub-foot">
        <span>Ctrl + Enter 发布 · 角色汇报里写「【黑板】约定：…」也会自动上板</span>
        <button type="button" class="obb-pub-go" :disabled="!text.trim() || posting" @click="publish">
          <Icon name="send" :size="12" /> {{ posting ? '同步中…' : '发布并同步全脑' }}
        </button>
      </div>
    </section>

    <div class="obb-filter-bar">
      <button type="button" :class="{ on: filter === 'all' }" @click="filter = 'all'">全部记忆（{{ all.length }}）</button>
      <button type="button" :class="{ on: filter === 'pinned' }" @click="filter = 'pinned'">只看置顶（{{ pinnedCount }}）</button>
      <span class="obb-tip-right">越新越优先；置顶约定不会被普通新记忆挤掉</span>
    </div>

    <div v-if="!filtered.length" class="obb-empty">
      <Icon name="brain" :size="26" />
      <b>{{ filter === 'pinned' ? '还没有置顶的长期约定' : '共享大脑黑板还是空的' }}</b>
      <p>写第一条共同约定（如代码规范、品牌色、接口契约），团队每个成员下一轮任务都会自觉遵守。</p>
    </div>

    <div class="obb-list">
      <article v-for="e in filtered" :key="e.id" class="obb-item" :class="{ pinned: e.pinned }" :style="{ borderLeftColor: KIND_COLOR[e.kind] || '#8d99ae' }">
        <div class="obb-i-top">
          <span class="obb-i-kind" :style="{ color: KIND_COLOR[e.kind] || '#8d99ae', background: (KIND_COLOR[e.kind] || '#8d99ae') + '18' }">{{ e.kind }}</span>
          <OfficeAvatarBadge v-if="e.authorCharId && avatarOf(e.authorCharId)" :avatar="avatarOf(e.authorCharId)!" :size="20" />
          <span class="obb-i-author">{{ e.authorCharId ? (characters.find((c) => c.id === e.authorCharId)?.name || e.authorName) : e.authorName }}</span>
          <span v-if="e.sopKey" class="obb-i-sop">团队 SOP</span>
          <span class="obb-i-time">{{ timeLabel(e.ts) }}</span>
          <div class="obb-i-actions">
            <button type="button" class="obb-icon-btn" :class="{ on: e.pinned }" :title="e.pinned ? '取消置顶' : '置顶为长期共同记忆'" @click="togglePin(e)"><Icon name="star" :size="12" /></button>
            <button v-if="e.taskId" type="button" class="obb-src-link" title="查看产生这条记忆的来源任务" @click="emit('openTask', e.taskId)">来源</button>
            <button type="button" class="obb-del-btn" :class="{ confirm: confirmDelId === e.id }" @click="removeEntry(e)">{{ confirmDelId === e.id ? '确认删？' : '删除' }}</button>
          </div>
        </div>
        <p class="obb-i-text">{{ e.text }}</p>
      </article>
    </div>
  </div>
</template>

<style scoped>
.obb-wrap { height: 100%; overflow-y: auto; padding: 12px 14px 16px; display: flex; flex-direction: column; gap: 10px; color: var(--txt); }
.obb-hero { padding: 9px 12px; border-radius: 14px; background: linear-gradient(135deg, rgba(91,93,229,0.2), rgba(77,182,163,0.1)), var(--surface); border: 1px solid rgba(139,124,246,0.32); flex: none; }
.obb-hero-main { display: flex; align-items: center; gap: 11px; }
.obb-hero-main > div { min-width: 0; flex: 1; }
.obb-hero-main b { display: block; white-space: nowrap; }
.obb-hero-pills { flex-wrap: wrap; }
.obb-brain-icon { width: 32px; height: 32px; border-radius: 12px; background: linear-gradient(135deg, #7c6cf6, #4db6a3); color: #fff; display: flex; align-items: center; justify-content: center; flex: none; box-shadow: 0 6px 16px rgba(124,108,246,0.3); }
.obb-hero-main b { font-size: 13.5px; }
.obb-hero-main p { margin: 4px 0 0; font-size: 11px; color: var(--txt-dim); line-height: 1.5; }
.obb-hero-pills { display: flex; gap: 6px; margin-top: 9px; padding-left: 43px; }
.obb-hpill { font-size: 10px; padding: 2px 8px; border-radius: 999px; background: rgba(91,93,229,0.14); color: #8b7cf6; font-weight: 600; }
.obb-hpill.gold { background: rgba(233,180,76,0.16); color: #d48c1e; }

.obb-cfg-strip { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 12px; border-radius: 11px; background: var(--surface); border: 1px solid var(--line); flex: none; }
.obb-cfg-text { min-width: 0; flex: 1; }
.obb-cfg-text b { display: block; font-size: 11.5px; }
.obb-cfg-text span { display: block; font-size: 10.5px; color: var(--txt-dim); line-height: 1.45; margin-top: 2px; }
.obb-switch { width: 36px; height: 20px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--line); position: relative; cursor: pointer; flex: none; padding: 0; }
.obb-switch i { position: absolute; left: 2px; top: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.25); transition: transform 0.18s; }
.obb-switch.on { background: #4db6a3; border-color: #4db6a3; }
.obb-switch.on i { transform: translateX(15px); }

.obb-pub-card { padding: 10px 12px; border-radius: 12px; background: var(--surface); border: 1px solid var(--line); display: flex; flex-direction: column; gap: 7px; flex: none; }
.obb-kind-row { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.obb-kind-btn { height: 24px; padding: 0 9px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--txt-dim); font-size: 10.5px; cursor: pointer; }
.obb-pin-btn { margin-left: auto; display: inline-flex; align-items: center; gap: 3px; height: 24px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); color: var(--txt-dim); font-size: 10.5px; cursor: pointer; }
.obb-pin-btn.on { border-color: rgba(233,180,76,0.6); color: #d48c1e; background: rgba(233,180,76,0.12); }
.obb-pub-card textarea { width: 100%; box-sizing: border-box; border: 1px solid var(--line); border-radius: 9px; background: var(--bg); color: var(--txt); padding: 8px 10px; font-size: 12px; line-height: 1.5; resize: vertical; outline: none; user-select: text; }
.obb-pub-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.obb-pub-foot span { font-size: 10px; color: var(--txt-dim); }
.obb-pub-go { display: inline-flex; align-items: center; gap: 5px; height: 29px; padding: 0 12px; border: none; border-radius: 8px; background: linear-gradient(135deg, #7c6cf6, #4db6a3); color: #fff; font-size: 11.5px; font-weight: 600; cursor: pointer; }
.obb-pub-go:disabled { opacity: 0.5; cursor: default; }

.obb-filter-bar { display: flex; align-items: center; gap: 6px; }
.obb-filter-bar button { height: 24px; padding: 0 9px; border-radius: 7px; border: 1px solid var(--line); background: transparent; color: var(--txt-dim); font-size: 10.5px; cursor: pointer; }
.obb-filter-bar button.on { background: var(--surface); color: var(--txt); border-color: rgba(var(--accent-rgb), 0.4); font-weight: 600; }
.obb-tip-right { margin-left: auto; font-size: 10px; color: var(--txt-dim); }

.obb-empty { padding: 24px 16px; border: 1px dashed var(--line); border-radius: 13px; display: flex; flex-direction: column; align-items: center; gap: 6px; text-align: center; color: var(--txt-dim); }
.obb-empty b { font-size: 12.5px; color: var(--txt); }
.obb-empty p { margin: 0; font-size: 11px; line-height: 1.5; max-width: 380px; }

.obb-list { display: flex; flex-direction: column; gap: 7px; }
.obb-item { padding: 9px 11px; border-radius: 11px; background: var(--surface); border: 1px solid var(--line); border-left: 3.5px solid #8d99ae; }
.obb-item.pinned { background: linear-gradient(90deg, rgba(233,180,76,0.07), var(--surface) 35%); }
.obb-i-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.obb-i-kind { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 5px; }
.obb-i-author { font-size: 11px; font-weight: 600; color: var(--txt-dim); }
.obb-i-sop { font-size: 9.5px; padding: 1px 5px; border-radius: 4px; background: rgba(124,108,246,0.15); color: #7c6cf6; font-weight: 600; }
.obb-i-time { font-size: 10px; color: var(--txt-dim); margin-left: auto; }
.obb-i-actions { display: flex; align-items: center; gap: 4px; }
.obb-icon-btn { width: 23px; height: 23px; border-radius: 6px; border: none; background: transparent; color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.obb-icon-btn:hover { background: var(--bg); }
.obb-icon-btn.on { color: #e9b44c; background: rgba(233,180,76,0.14); }
.obb-src-link { border: none; background: transparent; color: var(--accent); font-size: 10px; cursor: pointer; }
.obb-del-btn { height: 22px; padding: 0 5px; border: none; border-radius: 5px; background: transparent; color: var(--txt-dim); font-size: 10px; cursor: pointer; }
.obb-del-btn:hover, .obb-del-btn.confirm { color: #e76f51; background: rgba(231,111,81,0.1); }
.obb-i-text { margin: 6px 0 0; font-size: 12px; line-height: 1.58; color: var(--txt); user-select: text; word-break: break-word; }
</style>
