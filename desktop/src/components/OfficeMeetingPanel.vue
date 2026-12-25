<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { OfficeCharacter, OfficeMeeting } from '../lib/officeTypes'
import { shortModelName } from '../lib/officeTypes'
import { officeCancelMeeting, officeMeetingToTasks } from '../lib/officeApi'
import { toast } from '../lib/state'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'

const props = defineProps<{
  meeting: OfficeMeeting
  characters: OfficeCharacter[]
}>()

const emit = defineEmits<{
  close: []
  openGroup: [groupId: string]
  openMeeting: []
}>()

const feedRef = ref<HTMLElement | null>(null)
const stopping = ref(false)
const confirmStop = ref(false)
const converting = ref<'draft' | 'replan' | ''>('')

const nameOf = (id: string) => props.characters.find((c) => c.id === id)?.name || '同事'
const FALLBACK = { robot: true, hair: 0, outfit: 3, skin: '#d4efe9', hairColor: '#2b4f4a', shirt: '#4db6a3', accent: '#8ff5d2', accessory: 0 }
const avatarOf = (id: string) => props.characters.find((c) => c.id === id)?.avatar || FALLBACK
const modelOf = (id: string) => shortModelName(props.characters.find((c) => c.id === id)?.model || '')

const hostChar = computed(() => props.characters.find((c) => c.id === props.meeting.hostId))
const speakerName = computed(() => (props.meeting.currentSpeakerId ? nameOf(props.meeting.currentSpeakerId) : ''))
const isRunning = computed(() => props.meeting.status === 'running')
const callPct = computed(() => Math.min(100, Math.round(((props.meeting.callsUsed || 0) / Math.max(1, props.meeting.maxCalls || 1)) * 100)))
const statusMeta = computed(() => {
  switch (props.meeting.status) {
    case 'running': return { label: `讨论中 · 第 ${props.meeting.currentRound || 1}/${props.meeting.rounds} 轮`, tone: 'run' }
    case 'done': return { label: '已散会 · 纪要已出', tone: 'done' }
    case 'stopped': return { label: '已提前结束', tone: 'muted' }
    default: return { label: '会议异常结束', tone: 'bad' }
  }
})

watch(
  () => [props.meeting.turns?.length, props.meeting.currentSpeakerId, props.meeting.summary],
  async () => {
    await nextTick()
    if (feedRef.value) feedRef.value.scrollTop = feedRef.value.scrollHeight
  },
)

async function stopMeeting() {
  if (!confirmStop.value) { confirmStop.value = true; return }
  if (stopping.value) return
  stopping.value = true
  try {
    await officeCancelMeeting(props.meeting.id)
    toast('已通知会议结束，成员回到工位', { kind: 'info' })
  } catch (e: any) {
    toast(e?.message || '结束会议失败', { kind: 'error' })
  } finally {
    stopping.value = false
    confirmStop.value = false
  }
}

async function convert(mode: 'draft' | 'replan') {
  if (converting.value) return
  converting.value = mode
  try {
    const r = await officeMeetingToTasks(props.meeting.id, mode)
    if (r.group?.id) {
      toast(mode === 'draft' ? '已生成待审协同单，确认后即可开工' : '已交给主管按纪要重新拆解', { kind: 'success' })
      emit('openGroup', r.group.id)
    }
  } catch (e: any) {
    toast(e?.message || '转协同任务失败', { kind: 'error' })
  } finally {
    converting.value = ''
  }
}
</script>

<template>
  <div class="omp-panel">
    <header class="omp-head">
      <span class="omp-logo"><Icon name="users" :size="16" /></span>
      <div class="omp-title">
        <b>{{ meeting.topic }}</b>
        <div class="omp-sub-row">
          <span class="omp-status" :class="statusMeta.tone">{{ statusMeta.label }}</span>
          <span class="omp-host">主持：{{ nameOf(meeting.hostId) }}</span>
        </div>
      </div>
      <button type="button" class="omp-icon-btn" title="关闭会议面板（成员继续在会议室讨论）" @click="emit('close')"><Icon name="close" :size="14" /></button>
    </header>

    <div class="omp-budget">
      <div class="omp-budget-line">
        <span>模型调用 <b>{{ meeting.callsUsed }}</b> / {{ meeting.maxCalls }} 次</span>
        <span class="omp-cost">消耗 ¥{{ (meeting.usageTotal?.cost || 0).toFixed(4) }} · {{ ((meeting.usageTotal?.prompt || 0) + (meeting.usageTotal?.completion || 0)).toLocaleString() }} tok</span>
      </div>
      <div class="omp-bar"><i :style="{ width: callPct + '%' }" /></div>
      <div v-if="isRunning" class="omp-stop-row">
        <button type="button" class="omp-stop-btn" :class="{ confirm: confirmStop }" :disabled="stopping" @click="stopMeeting">
          {{ confirmStop ? '再点一次确认散会（将取消未发言部分）' : '提前结束讨论' }}
        </button>
        <button v-if="confirmStop" type="button" class="omp-plain-btn" @click="confirmStop = false">取消</button>
      </div>
    </div>

    <div ref="feedRef" class="omp-feed">
      <div class="omp-turn host-opening">
        <div class="omp-avatar-col">
          <OfficeAvatarBadge :avatar="hostChar ? hostChar.avatar : avatarOf(meeting.hostId)" :size="32" phase="thinking" />
          <i class="omp-line" />
        </div>
        <div class="omp-bubble host">
          <div class="omp-bubble-meta">
            <b>{{ nameOf(meeting.hostId) }}</b>
            <span class="omp-tag gold">主持人开场</span>
          </div>
          <p>{{ meeting.opening }}</p>
        </div>
      </div>

      <div v-for="(t, idx) in meeting.turns || []" :key="idx" class="omp-turn">
        <div class="omp-avatar-col">
          <OfficeAvatarBadge :avatar="avatarOf(t.characterId)" :size="32" :phase="t.error ? 'error' : 'idle'" />
          <i class="omp-line" />
        </div>
        <div class="omp-bubble" :class="{ host: t.characterId === meeting.hostId, bad: !!t.error }">
          <div class="omp-bubble-meta">
            <b>{{ nameOf(t.characterId) }}</b>
            <span class="omp-tag">第 {{ t.round }} 轮</span>
            <span class="omp-model">{{ modelOf(t.characterId) }}</span>
          </div>
          <p v-if="t.text">{{ t.text }}</p>
          <p v-if="t.error" class="omp-err-text">{{ t.error }}</p>
        </div>
      </div>

      <div v-if="isRunning && meeting.currentSpeakerId" class="omp-typing">
        <OfficeAvatarBadge :avatar="avatarOf(meeting.currentSpeakerId)" :size="26" phase="thinking" />
        <span><b>{{ speakerName }}</b> 正在思考这一轮的发言<i class="omp-dots"><em>.</em><em>.</em><em>.</em></i></span>
      </div>

      <template v-if="meeting.summary || meeting.conclusions?.length || !isRunning">
        <div class="omp-minutes">
          <div class="omp-min-head">
            <Icon name="sparkle" :size="14" />
            <b>{{ nameOf(meeting.hostId) }} 整理的会议纪要</b>
          </div>
          <p v-if="meeting.summary" class="omp-summary">{{ meeting.summary }}</p>
          <div v-if="meeting.conclusions?.length" class="omp-conclusions">
            <div class="omp-cap">共识与结论</div>
            <div v-for="(c, i) in meeting.conclusions" :key="i" class="omp-con-item"><span>{{ i + 1 }}</span><p>{{ c }}</p></div>
          </div>

          <div v-if="meeting.actionItems?.length" class="omp-actions-list">
            <div class="omp-cap">后续行动项 · {{ meeting.actionItems.length }} 项</div>
            <article v-for="(a, idx) in meeting.actionItems" :key="idx" class="omp-action-card">
              <div class="omp-ac-head">
                <span class="omp-t-idx">T{{ idx + 1 }}</span>
                <OfficeAvatarBadge :avatar="avatarOf(a.assigneeId)" :size="22" />
                <b>{{ nameOf(a.assigneeId) }}</b>
                <span v-if="a.dependsOn?.length" class="omp-dep">依赖 {{ a.dependsOn.map((d) => 'T' + (d + 1)).join('、') }}</span>
                <em v-else class="omp-dep free">可并行</em>
              </div>
              <div class="omp-ac-title">{{ a.title }}</div>
              <p class="omp-ac-prompt">{{ a.prompt }}</p>
              <small v-if="a.expected" class="omp-ac-exp">交付：{{ a.expected }}</small>
            </article>
          </div>

          <div class="omp-convert-btns">
            <button type="button" class="omp-go-draft" :disabled="!!converting" @click="convert('draft')">
              <Icon name="check" :size="13" /> {{ converting === 'draft' ? '生成中…' : '转成待审协同单' }}
            </button>
            <button type="button" class="omp-replan" :disabled="!!converting" @click="convert('replan')">
              {{ converting === 'replan' ? '主管拆单中…' : '让主管按纪要重拆' }}
            </button>
          </div>
          <p class="omp-convert-tip">转成待审协同单后会打开底部协同单，确认负责人、依赖与范围后再点开工，不会直接偷偷执行。</p>
          <button v-if="meeting.convertedGroupId" type="button" class="omp-view-group" @click="emit('openGroup', meeting.convertedGroupId)">
            <Icon name="folder" :size="12" /> 查看已生成的协同单 →
          </button>
        </div>
      </template>

      <div class="omp-foot-hint">成员开会期间新派给他们的任务会安静排队，散会后自动接续执行。</div>
    </div>
  </div>
</template>

<style scoped>
.omp-panel { display: flex; flex-direction: column; height: 100%; width: 100%; background: var(--bg); color: var(--txt); overflow: hidden; }
.omp-head { display: flex; align-items: flex-start; gap: 9px; padding: 13px 13px 11px; border-bottom: 1px solid var(--line); flex: none; }
.omp-logo {
  width: 32px; height: 32px; border-radius: 10px; flex: none; color: #fff;
  background: linear-gradient(135deg, #e9b44c, #d96b52); display: flex; align-items: center; justify-content: center;
}
.omp-title { flex: 1; min-width: 0; }
.omp-title b { display: block; font-size: 13px; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.omp-sub-row { display: flex; align-items: center; gap: 8px; margin-top: 5px; flex-wrap: wrap; }
.omp-status { font-size: 10px; font-weight: 600; padding: 2px 6px; border-radius: 6px; background: var(--surface-2); color: var(--txt-dim); }
.omp-status.run { background: rgba(233,180,76,0.16); color: #d48c1e; }
.omp-status.done { background: rgba(107,203,119,0.16); color: #3fa65a; }
.omp-status.bad { background: rgba(231,111,81,0.14); color: #e76f51; }
.omp-host { font-size: 10px; color: var(--txt-dim); }
.omp-icon-btn { width: 26px; height: 26px; border: none; background: transparent; color: var(--txt-dim); cursor: pointer; border-radius: 7px; display: flex; align-items: center; justify-content: center; }
.omp-icon-btn:hover { background: var(--surface); color: var(--txt); }

.omp-budget { padding: 9px 13px; border-bottom: 1px solid var(--line); background: var(--surface); flex: none; }
.omp-budget-line { display: flex; justify-content: space-between; font-size: 10.5px; color: var(--txt-dim); font-variant-numeric: tabular-nums; }
.omp-budget-line b { color: var(--txt); }
.omp-cost { font-size: 10px; }
.omp-bar { height: 4px; border-radius: 4px; background: var(--surface-2); overflow: hidden; margin-top: 6px; }
.omp-bar i { display: block; height: 100%; border-radius: 4px; background: linear-gradient(90deg, #e9b44c, #d96b52); transition: width 0.3s ease; }
.omp-stop-row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.omp-stop-btn { border: 1px solid var(--line); background: var(--bg); color: var(--txt-dim); border-radius: 7px; height: 24px; padding: 0 9px; font-size: 10.5px; cursor: pointer; }
.omp-stop-btn.confirm { border-color: rgba(231,111,81,0.55); background: rgba(231,111,81,0.12); color: #e76f51; }
.omp-plain-btn { border: none; background: transparent; color: var(--txt-dim); font-size: 10.5px; cursor: pointer; }

.omp-feed { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 12px 16px; }
.omp-turn { display: flex; gap: 8px; align-items: flex-start; }
.omp-avatar-col { display: flex; flex-direction: column; align-items: center; align-self: stretch; flex: none; width: 32px; }
.omp-line { flex: 1; width: 1px; background: var(--line); margin-top: 5px; min-height: 6px; }
.omp-turn:last-of-type .omp-line { display: none; }
.omp-bubble {
  flex: 1; min-width: 0; margin-bottom: 11px; padding: 9px 10px; border-radius: 4px 12px 12px 12px;
  background: var(--surface); border: 1px solid var(--line);
}
.omp-bubble.host { background: rgba(233,180,76,0.08); border-color: rgba(233,180,76,0.28); }
.omp-bubble.bad { border-color: rgba(231,111,81,0.3); }
.omp-bubble-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 5px; }
.omp-bubble-meta b { font-size: 11.5px; }
.omp-tag { font-size: 9.5px; padding: 1px 6px; border-radius: 5px; background: var(--surface-2); color: var(--txt-dim); }
.omp-tag.gold { background: rgba(233,180,76,0.2); color: #c9821a; font-weight: 600; }
.omp-model { font-size: 9.5px; color: var(--txt-dim); margin-left: auto; max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.omp-bubble p { margin: 0; font-size: 11.5px; line-height: 1.62; white-space: pre-wrap; word-break: break-word; }
.omp-err-text { color: #e76f51; }

.omp-typing { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 999px; background: rgba(233,180,76,0.1); width: fit-content; font-size: 11px; color: var(--txt-dim); }
.omp-dots em { font-style: normal; animation: omp-blink 1.2s infinite; }
.omp-dots em:nth-child(2) { animation-delay: 0.2s; }
.omp-dots em:nth-child(3) { animation-delay: 0.4s; }
@keyframes omp-blink { 0%, 100% { opacity: 0.25; } 50% { opacity: 1; } }

.omp-minutes { margin-top: 6px; padding: 12px; border-radius: 14px; background: linear-gradient(160deg, rgba(233,180,76,0.12), var(--surface) 45%); border: 1px solid rgba(233,180,76,0.35); }
.omp-min-head { display: flex; align-items: center; gap: 6px; color: #d48c1e; font-size: 12px; margin-bottom: 8px; }
.omp-summary { margin: 0; font-size: 11.5px; line-height: 1.65; white-space: pre-wrap; }
.omp-cap { font-size: 10.5px; font-weight: 700; color: var(--txt-dim); margin: 12px 0 6px; }
.omp-con-item { display: flex; align-items: flex-start; gap: 7px; margin-bottom: 5px; }
.omp-con-item span { width: 17px; height: 17px; border-radius: 50%; background: rgba(233,180,76,0.22); color: #b87212; font-size: 10px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; flex: none; margin-top: 1px; }
.omp-con-item p { margin: 0; font-size: 11px; line-height: 1.5; }

.omp-action-card { padding: 9px 10px; border-radius: 10px; background: var(--bg); border: 1px solid var(--line); margin-bottom: 7px; }
.omp-ac-head { display: flex; align-items: center; gap: 6px; }
.omp-t-idx { font-size: 10px; font-weight: 700; color: #d48c1e; background: rgba(233,180,76,0.15); padding: 1px 5px; border-radius: 5px; }
.omp-ac-head b { font-size: 11px; }
.omp-dep { margin-left: auto; font-size: 10px; color: var(--txt-dim); font-style: normal; }
.omp-dep.free { color: #3fa65a; }
.omp-ac-title { font-size: 12px; font-weight: 700; margin-top: 5px; }
.omp-ac-prompt { margin: 4px 0 0; font-size: 10.5px; color: var(--txt-dim); line-height: 1.5; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.omp-ac-exp { display: block; font-size: 10px; color: #3fa65a; margin-top: 4px; }

.omp-convert-btns { display: flex; gap: 6px; margin-top: 12px; flex-wrap: wrap; }
.omp-go-draft {
  display: inline-flex; align-items: center; gap: 5px; height: 31px; padding: 0 12px; border-radius: 8px; border: none;
  background: linear-gradient(135deg, #e9b44c, #d96b52); color: #fff; font-size: 11.5px; font-weight: 700; cursor: pointer;
}
.omp-replan { height: 31px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 11px; cursor: pointer; }
.omp-go-draft:disabled, .omp-replan:disabled { opacity: 0.55; }
.omp-convert-tip { font-size: 10px; color: var(--txt-dim); line-height: 1.5; margin: 7px 0 0; }
.omp-view-group { margin-top: 8px; display: inline-flex; align-items: center; gap: 4px; border: none; background: transparent; color: #d48c1e; font-size: 11px; font-weight: 600; cursor: pointer; padding: 0; }
.omp-foot-hint { margin-top: 12px; text-align: center; font-size: 10px; color: var(--txt-dim); line-height: 1.5; }
</style>
