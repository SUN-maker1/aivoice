<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { OfficeCharacter, OfficeMeeting } from '../lib/officeTypes'
import { officeCreateMeeting } from '../lib/officeApi'
import { toast } from '../lib/state'
import { estimateMeetingCalls } from '../lib/officeCollab'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'
import { shortModelName } from '../lib/officeTypes'

const props = defineProps<{
  open: boolean
  characters: OfficeCharacter[]
  defaultHostId?: string
  meetings?: OfficeMeeting[]
}>()

const emit = defineEmits<{
  close: []
  started: [m: OfficeMeeting]
  viewMeeting: [id: string]
}>()

const TOPICS = [
  '新版本发布前的分工与风险排查',
  '首页改版方向评审：视觉、交互与落地成本',
  '最近线上问题复盘与改进措施',
]

const topic = ref(TOPICS[0])
const hostId = ref('')
const selectedIds = ref<string[]>([])
const rounds = ref(2)
const busy = ref(false)
const touched = ref(false)

const isBusyMember = (c: OfficeCharacter) => {
  const rt = c.runtime
  return !!rt?.taskId || rt?.phase === 'meeting' || ['thinking', 'research', 'writing', 'command', 'executing'].includes(rt?.phase || '')
}

function initSelection() {
  const mgr = props.characters.find((c) => c.isManager) || props.characters[0]
  const h = props.characters.find((c) => c.id === props.defaultHostId)?.id || mgr?.id || ''
  hostId.value = h
  const free = props.characters.filter((c) => !isBusyMember(c))
  const pref = free.filter((c) => c.id !== h).slice(0, 2).map((c) => c.id)
  selectedIds.value = (h ? [h, ...pref] : free.slice(0, 3).map((c) => c.id)).slice(0, 6)
  rounds.value = 2
  touched.value = false
}

watch(() => props.open, (v) => { if (v) initSelection() }, { immediate: true })

const selectedSet = computed(() => new Set(selectedIds.value))
const maxCalls = computed(() => estimateMeetingCalls(selectedIds.value.length, rounds.value))

function toggleMember(c: OfficeCharacter) {
  if (c.id === hostId.value) { toast('主持人会自动参加讨论并负责最后整理纪要，无需取消', { kind: 'info' }); return }
  if (isBusyMember(c)) return
  touched.value = true
  if (selectedSet.value.has(c.id)) {
    selectedIds.value = selectedIds.value.filter((id) => id !== c.id)
  } else if (selectedIds.value.length >= 6) {
    toast('圆桌会议最多 6 位成员围桌，先取消一位再添加', { kind: 'info' })
  } else {
    selectedIds.value = [...selectedIds.value, c.id]
  }
}

function pickHost(id: string) {
  hostId.value = id
  if (!selectedIds.value.includes(id)) {
    if (selectedIds.value.length >= 6) selectedIds.value = [...selectedIds.value.slice(0, 5), id]
    else selectedIds.value = [id, ...selectedIds.value]
  }
}

const errText = computed(() => {
  if (!topic.value.trim()) return '请先写一句会议主题'
  if (selectedIds.value.length < 2) return '圆桌会议至少需要 2 位参会成员（含主持人）'
  return ''
})

async function submit() {
  if (errText.value || busy.value) return
  busy.value = true
  try {
    const m = await officeCreateMeeting({
      topic: topic.value.trim(), hostId: hostId.value, participantIds: [...selectedIds.value], rounds: rounds.value,
    })
    toast('已召集圆桌会议，成员正走向会议室落座', { kind: 'success' })
    emit('started', m)
    emit('close')
  } catch (e: any) {
    toast(e?.message || '召集会议失败', { kind: 'error' })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="omm-pop">
      <div v-if="open" class="omm-mask" @mousedown.self="emit('close')" @keydown.esc="emit('close')">
        <section class="omm-card" role="dialog" aria-label="发起圆桌会议">
          <header class="omm-head">
            <span class="omm-logo"><Icon name="users" :size="20" /></span>
            <div class="omm-head-text">
              <h3>发起圆桌会议</h3>
              <p>把问题交给围桌的同事充分讨论，散会后自动整理纪要与行动项，一键转成协同任务</p>
            </div>
            <button type="button" class="omm-x" aria-label="关闭" @click="emit('close')"><Icon name="close" :size="16" /></button>
          </header>

          <div class="omm-body">
            <div class="omm-sec">
              <label class="omm-label">会议主题</label>
              <textarea v-model="topic" rows="2" maxlength="300" class="omm-topic" placeholder="例如：新品发布会的节奏、预算和视觉分工怎么定？" />
              <div class="omm-suggests">
                <button v-for="t in TOPICS" :key="t" type="button" @click="topic = t">{{ t.slice(0, 10) }}…</button>
              </div>
            </div>

            <div class="omm-sec">
              <div class="omm-sec-head">
                <label class="omm-label">参会成员 <em>{{ selectedIds.length }} / 6</em></label>
                <span class="omm-sub">点击头像卡片加入或移出（{{ selectedIds.length > 6 ? '' : '最少 2 人' }}）</span>
              </div>
              <div class="omm-members">
                <div
                  v-for="c in characters" :key="c.id"
                  class="omm-mcard" :class="{ on: selectedSet.has(c.id), disabled: isBusyMember(c) }"
                  @click="toggleMember(c)"
                >
                  <div class="omm-mtop">
                    <OfficeAvatarBadge :avatar="c.avatar" :size="38" :phase="c.runtime?.phase" />
                    <span v-if="c.id === hostId" class="omm-crown" title="主持人">主持</span>
                    <i v-else class="omm-check">{{ selectedSet.has(c.id) ? '✓' : '' }}</i>
                  </div>
                  <b>{{ c.name }}</b>
                  <small>{{ c.role }}</small>
                  <span class="omm-mmeta" :class="{ warn: isBusyMember(c) }">
                    {{ isBusyMember(c) ? (c.runtime?.phase === 'meeting' ? '已在别的会议' : '办公中 · 散会后才能参加') : `思考 ${c.thinking || 'auto'}` }}
                  </span>
                  <em class="omm-model">{{ shortModelName(c.model) }}</em>
                </div>
              </div>
            </div>

            <div class="omm-row-two">
              <div class="omm-sec">
                <label class="omm-label">主持人（负责最后汇总纪要）</label>
                <select v-model="hostId" class="omm-host-sel" @change="pickHost(hostId)">
                  <option v-for="c in characters" :key="c.id" :value="c.id" :disabled="isBusyMember(c) && c.id !== hostId">{{ c.name }} · {{ c.role }}</option>
                </select>
              </div>
              <div class="omm-sec">
                <label class="omm-label">讨论轮数</label>
                <div class="omm-rounds">
                  <button v-for="r in [1, 2, 3, 4]" :key="r" type="button" :class="{ on: rounds === r }" @click="rounds = r">{{ r }} 轮</button>
                </div>
              </div>
            </div>

            <div class="omm-budget" :class="{ over: maxCalls > 15 }">
              <Icon name="bolt" :size="15" />
              <div>
                <b>预计最多 {{ maxCalls }} 次模型调用</b>
                <span>（{{ selectedIds.length }} 位发言成员 × {{ rounds }} 轮 + 1 次纪要汇总）</span>
              </div>
              <p>每位成员按自己配置的模型与思考档发言；只写单次请求参数，不改全局设置。遇到额度不足立即停止整场。</p>
            </div>

            <div v-if="(meetings || []).length" class="omm-recent">
              <div class="omm-recent-cap">最近会议 · 点击查看现场或纪要与行动项</div>
              <div class="omm-recent-list">
                <button v-for="m in (meetings || []).slice(0, 4)" :key="m.id" type="button" class="omm-recent-item" @click="emit('viewMeeting', m.id); emit('close')">
                  <span class="st" :class="'s-' + m.status">{{ m.status === 'running' ? '讨论中' : m.status === 'done' ? '已散会' : '已结束' }}</span>
                  <b>{{ m.topic }}</b>
                  <small>{{ m.callsUsed }}/{{ m.maxCalls }} 次调用</small>
                </button>
              </div>
            </div>

            <div v-if="errText && (touched || !topic.trim())" class="omm-err">{{ errText }}</div>
          </div>

          <footer class="omm-foot">
            <button type="button" class="omm-cancel" @click="emit('close')">再想想</button>
            <button type="button" class="omm-go" :disabled="busy || !!errText" @click="submit">
              <Icon name="users" :size="14" /> {{ busy ? '正在召集…' : '让大家进会议室讨论' }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.omm-mask {
  position: fixed; inset: 0; z-index: 460; display: flex; align-items: center; justify-content: center;
  background: rgba(16, 18, 30, 0.55); backdrop-filter: none; padding: 20px;
}
.omm-card {
  width: min(720px, 96vw); max-height: 90vh; display: flex; flex-direction: column;
  background: var(--bg); color: var(--txt); border: 1px solid var(--line); border-radius: 20px;
  box-shadow: 0 30px 80px rgba(0,0,0,0.38); overflow: hidden;
}
.omm-head {
  display: flex; align-items: center; gap: 12px; padding: 18px 20px 15px;
  background: linear-gradient(135deg, rgba(233,180,76,0.14), rgba(224,112,86,0.08) 60%, transparent);
  border-bottom: 1px solid var(--line); flex: none;
}
.omm-logo {
  width: 40px; height: 40px; border-radius: 12px; flex: none; color: #fff;
  background: linear-gradient(135deg, #e9b44c, #d96b52); display: flex; align-items: center; justify-content: center;
  box-shadow: 0 6px 16px rgba(217,107,82,0.28);
}
.omm-head-text { flex: 1; min-width: 0; }
.omm-head-text h3 { margin: 0; font-size: 16.5px; font-weight: 700; }
.omm-head-text p { margin: 4px 0 0; font-size: 11.5px; color: var(--txt-dim); line-height: 1.45; }
.omm-x { width: 30px; height: 30px; border-radius: 8px; border: none; background: transparent; color: var(--txt-dim); cursor: pointer; display: flex; align-items: center; justify-content: center; }
.omm-x:hover { background: var(--surface); color: var(--txt); }

.omm-body { padding: 16px 20px; overflow-y: auto; display: flex; flex-direction: column; gap: 15px; }
.omm-label { display: block; font-size: 12px; font-weight: 700; margin-bottom: 8px; }
.omm-label em { font-style: normal; color: #d48c1e; font-weight: 600; margin-left: 4px; }
.omm-sec-head { display: flex; align-items: baseline; justify-content: space-between; }
.omm-sub { font-size: 10.5px; color: var(--txt-dim); }

.omm-topic {
  width: 100%; box-sizing: border-box; resize: vertical; border: 1px solid var(--line); border-radius: 11px;
  background: var(--surface); color: var(--txt); padding: 10px 12px; font-size: 13px; line-height: 1.5; outline: none;
}
.omm-topic:focus { border-color: rgba(233,180,76,0.65); }
.omm-suggests { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 7px; }
.omm-suggests button {
  border: 1px solid var(--line); background: transparent; color: var(--txt-dim); border-radius: 999px;
  padding: 3px 10px; font-size: 10.5px; cursor: pointer;
}
.omm-suggests button:hover { border-color: #e9b44c; color: var(--txt); }

.omm-members { display: grid; grid-template-columns: repeat(6, 1fr); gap: 8px; }
@media (max-width: 720px) { .omm-members { grid-template-columns: repeat(3, 1fr); } }
.omm-mcard {
  position: relative; display: flex; flex-direction: column; align-items: center; padding: 9px 5px 8px;
  border-radius: 13px; border: 1.5px solid var(--line); background: var(--surface); cursor: pointer; transition: all 0.16s ease;
  min-width: 0;
}
.omm-mcard:hover:not(.disabled) { transform: translateY(-1px); border-color: rgba(233,180,76,0.55); }
.omm-mcard.on { border-color: #e9b44c; background: rgba(233,180,76,0.1); box-shadow: 0 4px 14px rgba(233,180,76,0.12); }
.omm-mcard.disabled { opacity: 0.5; cursor: not-allowed; }
.omm-mtop { position: relative; margin-bottom: 4px; }
.omm-crown {
  position: absolute; right: -9px; top: -4px; background: linear-gradient(135deg, #e9b44c, #d48c1e); color: #fff;
  font-size: 9px; font-weight: 700; padding: 1px 5px; border-radius: 6px;
}
.omm-check {
  position: absolute; right: -7px; top: -4px; width: 17px; height: 17px; border-radius: 50%; font-style: normal;
  background: var(--bg); border: 1.5px solid var(--line); color: transparent; font-size: 10px; display: flex; align-items: center; justify-content: center;
}
.omm-mcard.on .omm-check { background: #e9b44c; border-color: #e9b44c; color: #fff; }
.omm-mcard b { font-size: 11.5px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.omm-mcard small { font-size: 10px; color: var(--txt-dim); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 1px; }
.omm-mmeta { font-size: 9.5px; color: #3fa65a; margin-top: 4px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.omm-mmeta.warn { color: #e09f3e; }
.omm-model { font-size: 9px; font-style: normal; color: var(--txt-dim); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 2px; }

.omm-row-two { display: grid; grid-template-columns: 1.2fr 1fr; gap: 14px; }
.omm-host-sel {
  width: 100%; height: 34px; border-radius: 9px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); padding: 0 10px; font-size: 12px;
}
.omm-rounds { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
.omm-rounds button {
  height: 34px; border-radius: 9px; border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 12px; font-weight: 600; cursor: pointer;
}
.omm-rounds button.on { border-color: #e9b44c; background: rgba(233,180,76,0.15); color: #d48c1e; }

.omm-budget {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 10px 12px; border-radius: 11px;
  background: rgba(233,180,76,0.1); border: 1px solid rgba(233,180,76,0.3); color: #d48c1e;
}
.omm-budget b { font-size: 12px; color: var(--txt); margin-right: 4px; }
.omm-budget span { font-size: 11px; color: var(--txt-dim); }
.omm-budget p { flex: 1 1 100%; margin: 4px 0 0; font-size: 10.5px; color: var(--txt-dim); line-height: 1.5; }
.omm-budget.over { background: rgba(231,111,81,0.1); border-color: rgba(231,111,81,0.35); }
.omm-err { font-size: 12px; color: #e76f51; }

.omm-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 13px 20px; border-top: 1px solid var(--line); flex: none; }
.omm-cancel { height: 34px; padding: 0 14px; border-radius: 9px; border: 1px solid var(--line); background: transparent; color: var(--txt-dim); cursor: pointer; font-size: 12px; }
.omm-go {
  display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 18px; border-radius: 9px; border: none;
  background: linear-gradient(135deg, #e9b44c, #d96b52); color: #fff; font-size: 12.5px; font-weight: 700; cursor: pointer;
}
.omm-go:disabled { opacity: 0.5; cursor: default; }

.omm-pop-enter-active, .omm-pop-leave-active { transition: opacity 0.18s ease; }
.omm-pop-enter-from, .omm-pop-leave-to { opacity: 0; }
.omm-recent-cap { font-size: 11px; font-weight: 700; color: var(--txt-dim); margin-bottom: 6px; }
.omm-recent-list { display: flex; flex-direction: column; gap: 5px; }
.omm-recent-item { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-radius: 9px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); cursor: pointer; text-align: left; }
.omm-recent-item:hover { border-color: rgba(233,180,76,0.5); }
.omm-recent-item .st { font-size: 10px; padding: 1px 6px; border-radius: 5px; background: var(--surface-2); color: var(--txt-dim); flex: none; }
.omm-recent-item .st.s-running { background: rgba(233,180,76,0.2); color: #d48c1e; }
.omm-recent-item .st.s-done { background: rgba(107,203,119,0.16); color: #3fa65a; }
.omm-recent-item b { flex: 1; min-width: 0; font-size: 11.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.omm-recent-item small { font-size: 10px; color: var(--txt-dim); flex: none; }
</style>
