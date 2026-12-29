<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { OfficeCharacter, OfficeGroup, OfficeMeeting, OfficeSettings, OfficeTask } from '../lib/officeTypes'
import { shortModelName } from '../lib/officeTypes'
import { OfficeStage } from '../lib/officeStage'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'
import Icon from './Icon.vue'

const props = defineProps<{
  characters: OfficeCharacter[]
  tasks: OfficeTask[]
  groups: OfficeGroup[]
  settings: OfficeSettings
  selectedIds: string[]
  meetings?: OfficeMeeting[]
  safeInsets?: { left: number; right: number; top?: number; bottom?: number }
}>()

const emit = defineEmits<{
  select: [id: string, opts?: { additive?: boolean }]
  openChat: [id: string]
  openBrain: [id: string]
  deskClick: [deskIndex: number]
  outboxClick: []
  meetingClick: []
  moveCharacter: [charId: string, deskIndex: number]
  dropTask: [charId: string, payload: { title?: string; prompt: string }]
  focusTaskBoard: []
  whiteboardClick: []
}>()

const cv = ref<HTMLCanvasElement | null>(null)
let stage: OfficeStage | null = null
const showLinks = ref(false)
const menu = reactive({ open: false, x: 0, y: 0, charId: '' })
const menuChar = ref<OfficeCharacter | null>(null)

function sync() {
  stage?.setData({
    characters: props.characters,
    tasks: props.tasks,
    groups: props.groups,
    settings: props.settings,
    selectedIds: props.selectedIds,
    showLinks: showLinks.value,
    meetings: props.meetings || [],
  })
}

const sceneKey = computed(() => {
  const cs = props.characters.map((c) => {
    const r = c.runtime
    return [
      c.id, c.name, c.role, c.deskIndex, c.ord || 0, c.isManager ? 1 : 0, c.model || '',
      c.avatar.species || '', c.avatar.robot, c.avatar.hair, c.avatar.outfit, c.avatar.skin, c.avatar.hairColor, c.avatar.shirt, c.avatar.accent, c.avatar.accessory || 0,
      r?.phase || 'idle', r?.taskId || '', r?.meetingId || '', r?.meetingSeat ?? '', r?.meetingSpeakerId || '', r?.speaking ? 1 : 0,
      r?.activityText || '', r?.model || '', r?.pendingCard?.id || '',
    ].join(':')
  }).join('|')
  const ts = props.tasks.map((t) => `${t.id}:${t.status}:${t.deliverables?.length || 0}`).join(',')
  const gs = props.groups.map((g) => `${g.id}:${g.status}:${g.managerId}:${(g.taskIds || []).join('.')}`).join(',')
  const st = `${props.settings.floorTheme}:${props.settings.lighting}:${props.settings.ambient}`
  return `${cs}##${ts}##${gs}##${st}##${props.selectedIds.join(',')}##${showLinks.value}`
})
watch(sceneKey, sync)
watch(() => props.safeInsets, (v) => stage?.setSafeInsets(v || {}), { deep: true })

function onContextAction(kind: string) {
  const id = menu.charId
  menu.open = false
  const c = props.characters.find((x) => x.id === id)
  if (!c) return
  if (kind === 'chat') emit('openChat', id)
  else if (kind === 'brain') emit('openBrain', id)
  else if (kind === 'focus') stage?.focusCharacter(id)
  else if (kind === 'poke') stage?.pokeCharacter(id)
  else if (kind === 'task') emit('select', id, {})
}

onMounted(() => {
  if (!cv.value) return
  stage = new OfficeStage(cv.value, {
    onSelect: (id, opts) => { menu.open = false; if (id) emit('select', id, opts) },
    onOpenChat: (id) => emit('openChat', id),
    onDeskClick: (idx) => emit('deskClick', idx),
    onOutboxClick: () => emit('outboxClick'),
    onMeetingClick: () => emit('meetingClick'),
    onWhiteboardClick: () => emit('whiteboardClick'),
    onMoveCharacter: (cid, desk) => emit('moveCharacter', cid, desk),
    onDropTaskOnChar: (cid, payload) => emit('dropTask', cid, payload),
    onContextMenu: (x, y, charId) => {
      if (!charId) { menu.open = false; return }
      menuChar.value = props.characters.find((c) => c.id === charId) || null
      menu.open = true
      menu.charId = charId
      menu.x = Math.min(window.innerWidth - 204, x)
      menu.y = Math.min(window.innerHeight - 236, y)
    },
  })
  stage.setSafeInsets(props.safeInsets || {})
  sync()
  stage.start()
  window.addEventListener('mousedown', closeMenuGlobal)
})

const closeMenuGlobal = (e: MouseEvent) => {
  if (menu.open && !(e.target as HTMLElement)?.closest?.('.osc-ctx-menu')) menu.open = false
}

onBeforeUnmount(() => {
  window.removeEventListener('mousedown', closeMenuGlobal)
  stage?.destroy()
  stage = null
})

defineExpose({
  focusChar: (id: string) => stage?.focusCharacter(id),
  focusMeeting: () => stage?.focusMeeting(),
  resetView: () => stage?.resetView(),
  envelope: (from: string | null, to: string | 'outbox' | 'command', kind?: 'task' | 'report' | 'chat' | 'handoff') => stage?.triggerEnvelope(from, to, kind),
  celebrate: (charId?: string) => stage?.triggerConfetti(charId),
  poke: (id: string) => stage?.pokeCharacter(id),
})
</script>

<template>
  <div class="osc-root">
    <canvas ref="cv" class="osc-canvas" />
    <div class="osc-zoom-mini">
      <button title="缩小" @click="stage?.zoomBy(0.88)">−</button>
      <button class="reset" title="复位视角" @click="stage?.resetView()">复位</button>
      <button title="放大" @click="stage?.zoomBy(1.14)">+</button>
    </div>

    <div v-if="menu.open && menuChar" class="osc-ctx-menu" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @click.stop>
      <div class="osc-ctx-head">
        <OfficeAvatarBadge :avatar="menuChar.avatar" :size="30" :phase="menuChar.runtime?.phase" />
        <div>
          <b>{{ menuChar.name }}</b>
          <small>{{ menuChar.role }} · {{ shortModelName(menuChar.runtime?.model || menuChar.model) }}</small>
        </div>
      </div>
      <button @click="onContextAction('chat')"><Icon name="message" :size="13" /> 私聊 {{ menuChar.name }}</button>
      <button @click="onContextAction('task')"><Icon name="send" :size="13" /> 给 TA 派活</button>
      <button @click="onContextAction('focus')"><Icon name="cursor" :size="13" /> 镜头聚焦</button>
      <button @click="onContextAction('brain')"><Icon name="brain" :size="13" /> 角色编辑</button>
      <button @click="onContextAction('poke')"><Icon name="heart" :size="13" /> 打个招呼</button>
    </div>
  </div>
</template>

<style scoped>
.osc-root { position: relative; flex: 1 1 auto; min-height: 160px; min-width: 0; width: 100%; overflow: hidden; background: transparent; }
.osc-canvas { display: block; width: 100%; height: 100%; user-select: none; }
.osc-zoom-mini { position: absolute; right: 10px; bottom: 10px; z-index: 5; display: inline-flex; align-items: center; background: color-mix(in srgb, var(--panel) 88%, transparent); border: 1px solid var(--line); border-radius: 9px; padding: 2px; }
.osc-zoom-mini button { border: none; background: transparent; color: var(--txt-dim); height: 24px; min-width: 26px; padding: 0 7px; border-radius: 7px; font-size: 11.5px; cursor: pointer; }
.osc-zoom-mini button:hover { background: var(--surface); color: var(--txt); }
.osc-zoom-mini .reset { font-size: 11px; }
.osc-ctx-menu { position: fixed; z-index: 2000; width: 188px; padding: 5px; border-radius: 12px; background: var(--panel); border: 1px solid var(--line-strong); box-shadow: 0 16px 40px rgba(0,0,0,0.32); }
.osc-ctx-head { display: flex; align-items: center; gap: 8px; padding: 6px 8px 8px; border-bottom: 1px solid var(--line); margin-bottom: 4px; }
.osc-ctx-head div { display: flex; flex-direction: column; min-width: 0; }
.osc-ctx-head b { color: var(--txt); font-size: 12.5px; }
.osc-ctx-head small { color: var(--txt-faint); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.osc-ctx-menu > button { width: 100%; display: flex; align-items: center; gap: 8px; padding: 7px 9px; border: none; border-radius: 7px; background: transparent; color: var(--txt); font-size: 12px; text-align: left; cursor: pointer; }
.osc-ctx-menu > button:hover { background: var(--surface); }
</style>
