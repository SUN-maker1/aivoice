<script setup lang="ts">
import { computed, ref } from 'vue'
import type { OfficeCharacter, OfficeTask } from '../lib/officeTypes'
import { taskStatusMeta } from '../lib/officeTypes'
import { officeHandoffTask } from '../lib/officeApi'
import { toast } from '../lib/state'
import { downstreamTasksFor, upstreamTasksFor } from '../lib/officeCollab'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'

const props = defineProps<{
  task: OfficeTask
  tasks: OfficeTask[]
  characters: OfficeCharacter[]
}>()

const emit = defineEmits<{
  selectTask: [t: OfficeTask]
  handoffCreated: [t: OfficeTask]
}>()

const open = ref(false)
const busy = ref(false)
const toId = ref('')
const note = ref('')

const upstream = computed(() => upstreamTasksFor(props.task, props.tasks))
const downstream = computed(() => downstreamTasksFor(props.task.id, props.tasks))


function defaultTarget() {
  const firstOther = props.characters.find((c) => c.id !== props.task.characterId)
  return firstOther?.id || props.task.characterId
}

function toggleOpen() {
  open.value = !open.value
  if (open.value && !toId.value) toId.value = defaultTarget()
}

async function submit() {
  if (busy.value || !toId.value) return
  busy.value = true
  try {
    const nt = await officeHandoffTask(props.task.id, toId.value, note.value.trim())
    toast(`已把成果交给 ${nameOf(toId.value)} 接力推进`, { kind: 'success' })
    note.value = ''
    open.value = false
    emit('handoffCreated', nt)
    emit('selectTask', nt)
  } catch (e: any) {
    toast(e?.message || '交接失败', { kind: 'error' })
  } finally {
    busy.value = false
  }
}

const nameOf = (id: string) => props.characters.find((c) => c.id === id)?.name || '同事'
const FALLBACK = { robot: true, hair: 0, outfit: 3, skin: '#d4efe9', hairColor: '#2b4f4a', shirt: '#4db6a3', accent: '#8ff5d2', accessory: 0 }
const avatarOf = (id: string) => props.characters.find((c) => c.id === id)?.avatar || props.characters[0]?.avatar || FALLBACK
</script>

<template>
  <div class="ohb-box">
    <div class="ohb-bar">
      <span class="ohb-title"><Icon name="relay" :size="12" /> 协作接力</span>
      <button v-if="task.status === 'done' || task.status === 'failed' || task.status === 'stopped' || task.status === 'running'" type="button" class="ohb-trigger" :class="{ on: open }" @click="toggleOpen">
        {{ open ? '收起' : '交给同事继续' }}
      </button>
    </div>

    <div v-if="upstream.length || downstream.length" class="ohb-chains">
      <div v-if="upstream.length" class="ohb-row">
        <small>上游成果</small>
        <button v-for="u in upstream.slice(0, 4)" :key="u.id" type="button" class="ohb-chip" :class="'st-' + u.status" @click="emit('selectTask', u)" :title="u.title">
          <OfficeAvatarBadge :avatar="avatarOf(u.characterId)" :size="16" />
          <span>{{ nameOf(u.characterId) }} · {{ u.title.slice(0, 14) }}</span>
          <em>{{ taskStatusMeta(u.status).label }}</em>
        </button>
      </div>
      <div v-if="downstream.length" class="ohb-row">
        <small>下游接力</small>
        <button v-for="d in downstream.slice(0, 4)" :key="d.id" type="button" class="ohb-chip down" :class="'st-' + d.status" @click="emit('selectTask', d)" :title="d.title">
          <OfficeAvatarBadge :avatar="avatarOf(d.characterId)" :size="16" />
          <span>{{ nameOf(d.characterId) }} · {{ d.title.slice(0, 14) }}</span>
          <em>{{ taskStatusMeta(d.status).label }}</em>
        </button>
      </div>
    </div>

    <div v-if="open" class="ohb-form">
      <div class="ohb-pick">
        <button
          v-for="c in characters" :key="c.id" type="button" class="ohb-person" :class="{ on: toId === c.id }"
          @click="toId = c.id"
        >
          <OfficeAvatarBadge :avatar="c.avatar" :size="22" />
          <span>{{ c.name }}</span>
        </button>
      </div>
      <div class="ohb-input-row">
        <input v-model="note" placeholder="补充交接要求（可选），例如：把汇报整理成正式 HTML 页面…" @keydown.enter="submit" />
        <button type="button" class="ohb-send" :disabled="busy || !toId" @click="submit">{{ busy ? '交接中…' : '交接' }}</button>
      </div>
      <p class="ohb-tip">上游完整汇报与产出会自动注入下一棒上下文，画布上会出现紫色接力包裹。</p>
    </div>
  </div>
</template>

<style scoped>
.ohb-box { margin-top: 10px; padding: 9px 10px; border-radius: 12px; background: var(--surface); border: 1px solid var(--line); }
.ohb-bar { display: flex; align-items: center; justify-content: space-between; }
.ohb-title { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 700; color: var(--txt-dim); }
.ohb-trigger {
  border: 1px solid rgba(155,93,229,0.4); background: rgba(155,93,229,0.1); color: #9b5de5;
  border-radius: 7px; height: 24px; padding: 0 9px; font-size: 11px; font-weight: 600; cursor: pointer;
}
.ohb-trigger.on { background: #9b5de5; color: #fff; }

.ohb-chains { margin-top: 7px; display: flex; flex-direction: column; gap: 5px; }
.ohb-row { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.ohb-row small { font-size: 10px; color: var(--txt-dim); width: 44px; flex: none; }
.ohb-chip {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 2px 7px 2px 4px;
  border-radius: 999px; background: var(--bg); border: 1px solid var(--line); color: var(--txt); font-size: 10.5px; cursor: pointer;
}
.ohb-chip span { max-width: 135px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ohb-chip em { font-style: normal; font-size: 9.5px; color: var(--txt-dim); }
.ohb-chip.st-done em { color: #3fa65a; }
.ohb-chip.st-failed em { color: #e76f51; }

.ohb-form { margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--line); }
.ohb-pick { display: flex; flex-wrap: wrap; gap: 4px; max-height: 96px; overflow-y: auto; }
.ohb-person {
  display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px 2px 3px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--bg); color: var(--txt); font-size: 11px; cursor: pointer;
}
.ohb-person.on { border-color: #9b5de5; background: rgba(155,93,229,0.12); color: #9b5de5; font-weight: 600; }
.ohb-input-row { display: flex; gap: 5px; margin-top: 7px; }
.ohb-input-row input {
  flex: 1; min-width: 0; height: 29px; padding: 0 9px; border-radius: 7px; border: 1px solid var(--line);
  background: var(--bg); color: var(--txt); font-size: 11px;
}
.ohb-send { border: none; border-radius: 7px; padding: 0 11px; background: #9b5de5; color: #fff; font-size: 11px; font-weight: 600; cursor: pointer; }
.ohb-send:disabled { opacity: 0.5; }
.ohb-tip { margin: 6px 0 0; font-size: 10px; color: var(--txt-dim); line-height: 1.45; }
</style>
