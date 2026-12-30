<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { OfficeCharacter, OfficeGroup, OfficeMeeting, OfficeSettings, OfficeTask } from '../lib/officeTypes'
import { shortModelName } from '../lib/officeTypes'
import type { OfficeStage } from '../lib/officeStage'
import type { OfficeStage3D } from '../lib/officeStage3D'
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
  openFace: [id: string]
  openStudio: [id: string]
  deskClick: [deskIndex: number]
  outboxClick: []
  meetingClick: []
  moveCharacter: [charId: string, deskIndex: number]
  dropTask: [charId: string, payload: { title?: string; prompt: string }]
  focusTaskBoard: []
  whiteboardClick: []
}>()

type AnyStage = OfficeStage | OfficeStage3D

const hostEl = ref<HTMLDivElement | null>(null)
let stage3d: OfficeStage3D | null = null
let stage2d: OfficeStage | null = null
const use3D = ref(true)
let disposed = false
let loadToken = 0

const activeStage = (): AnyStage | null => stage3d || stage2d
function topOverview() {
  if (stage3d) stage3d.topView()
  else activeStage()?.resetView()
}

function zoomStage(zoomIn: boolean) {
  const s = activeStage()
  if (!s) return
  if (s === stage3d) s.zoomBy(zoomIn ? 0.88 : 1.12)
  else s.zoomBy(zoomIn ? 1.14 : 0.88)
}

const showLinks = ref(false)
const menu = reactive({ open: false, x: 0, y: 0, charId: '' })
const menuChar = ref<OfficeCharacter | null>(null)

function sync() {
  activeStage()?.setData({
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
      JSON.stringify(c.avatar),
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
watch(() => props.safeInsets, (v) => activeStage()?.setSafeInsets(v || {}), { deep: true })

function onContextAction(kind: string) {
  const id = menu.charId
  menu.open = false
  const c = props.characters.find((x) => x.id === id)
  if (!c) return
  if (kind === 'chat') emit('openChat', id)
  else if (kind === 'face') emit('openFace', id)
  else if (kind === 'studio') emit('openStudio', id)
  else if (kind === 'brain') emit('openBrain', id)
  else if (kind === 'focus') activeStage()?.focusCharacter(id)
  else if (kind === 'poke') activeStage()?.pokeCharacter(id)
  else if (kind === 'task') emit('select', id, {})
}

const callbacks = {
  onSelect: (id: string, opts?: { additive?: boolean }) => { menu.open = false; if (id) emit('select', id, opts) },
  onOpenChat: (id: string) => emit('openChat', id),
  onDeskClick: (idx: number) => emit('deskClick', idx),
  onOutboxClick: () => emit('outboxClick'),
  onMeetingClick: () => emit('meetingClick'),
  onWhiteboardClick: () => emit('whiteboardClick'),
  onMoveCharacter: (cid: string, desk: number) => emit('moveCharacter', cid, desk),
  onDropTaskOnChar: (cid: string, payload: { title?: string; prompt: string }) => emit('dropTask', cid, payload),
  onContextMenu: (x: number, y: number, charId: string | null) => {
    if (!charId) { menu.open = false; return }
    menuChar.value = props.characters.find((c) => c.id === charId) || null
    menu.open = true
    menu.charId = charId
    menu.x = Math.min(window.innerWidth - 204, x)
    menu.y = Math.min(window.innerHeight - 336, y)
  },
}

function destroyStages() {
  stage3d?.destroy()
  stage3d = null
  stage2d?.destroy()
  stage2d = null
  if (hostEl.value) hostEl.value.innerHTML = ''
}

async function mount3D(): Promise<boolean> {
  const token = ++loadToken
  const host = hostEl.value
  if (!host) return false
  try {
    const mod = await import('../lib/officeStage3D')
    if (disposed || token !== loadToken || !hostEl.value) return false
    const s = new mod.OfficeStage3D(hostEl.value, callbacks)
    stage3d = s
    s.setSafeInsets(props.safeInsets || {})
    sync()
    s.start()
    use3D.value = true
    return true
  } catch (err) {
    console.warn('[OfficeScene] 3D 舞台加载失败，回退 2D 舞台', err)
    return false
  }
}

async function mount2D() {
  const host = hostEl.value
  if (!host) return
  const cv = document.createElement('canvas')
  cv.className = 'osc-canvas'
  host.appendChild(cv)
  const mod = await import('../lib/officeStage')
  if (disposed || !hostEl.value || !cv.isConnected) return
  const s = new mod.OfficeStage(cv, callbacks)
  stage2d = s
  s.setSafeInsets(props.safeInsets || {})
  sync()
  s.start()
  use3D.value = false
}

async function toggleStageMode() {
  loadToken++
  destroyStages()
  if (use3D.value) {
    await mount2D()
  } else {
    const ok = await mount3D()
    if (!ok) await mount2D()
  }
}

onMounted(async () => {
  window.addEventListener('mousedown', closeMenuGlobal)
  const ok = await mount3D()
  if (!ok && !disposed) await mount2D()
})

const closeMenuGlobal = (e: MouseEvent) => {
  if (menu.open && !(e.target as HTMLElement)?.closest?.('.osc-ctx-menu')) menu.open = false
}

onBeforeUnmount(() => {
  disposed = true
  loadToken++
  window.removeEventListener('mousedown', closeMenuGlobal)
  destroyStages()
})

defineExpose({
  focusChar: (id: string) => activeStage()?.focusCharacter(id),
  focusMeeting: () => activeStage()?.focusMeeting(),
  resetView: () => activeStage()?.resetView(),
  topView: () => topOverview(),
  envelope: (from: string | null, to: string | 'outbox' | 'command', kind?: 'task' | 'report' | 'chat' | 'handoff') => activeStage()?.triggerEnvelope(from, to, kind),
  celebrate: (charId?: string) => activeStage()?.triggerConfetti(charId),
  poke: (id: string) => activeStage()?.pokeCharacter(id),
  lookAtUser: (id: string) => activeStage()?.lookAtUser(id),
  toggleMode: () => toggleStageMode(),
  getStage3D: () => stage3d,
})
</script>

<template>
  <div class="osc-root">
    <div ref="hostEl" class="osc-stage-host" />
    <div class="osc-zoom-mini">
      <button title="切换 3D 立体 / 2D 平面视角" @click="toggleStageMode">{{ use3D ? '3D' : '2D' }}</button>
      <button title="缩小" @click="zoomStage(false)">−</button>
      <button class="reset" title="高角度俯视工位总览" @click="topOverview">俯视</button>
      <button class="reset" title="复位视角" @click="activeStage()?.resetView()">复位</button>
      <button title="放大" @click="zoomStage(true)">+</button>
    </div>

    <div v-if="menu.open && menuChar" class="osc-ctx-menu" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @click.stop>
      <div class="osc-ctx-head">
        <OfficeAvatarBadge :avatar="menuChar.avatar" :size="30" :phase="menuChar.runtime?.phase" />
        <div>
          <b>{{ menuChar.name }}</b>
          <small>{{ menuChar.role }} · {{ shortModelName(menuChar.runtime?.model || menuChar.model) }}</small>
        </div>
      </div>
      <button class="face-entry" @click="onContextAction('face')"><Icon name="sparkle" :size="13" /> 捏脸 / 五官造型</button>
      <button @click="onContextAction('studio')"><Icon name="edit" :size="13" /> 发型穿搭 / 物种</button>
      <button @click="onContextAction('chat')"><Icon name="message" :size="13" /> 私聊 {{ menuChar.name }}</button>
      <button @click="onContextAction('task')"><Icon name="send" :size="13" /> 给 TA 派活</button>
      <button @click="onContextAction('brain')"><Icon name="brain" :size="13" /> 大脑与模型设置</button>
      <button @click="onContextAction('focus')"><Icon name="cursor" :size="13" /> 镜头聚焦放大</button>
      <button @click="onContextAction('poke')"><Icon name="heart" :size="13" /> 打个招呼（转身看我）</button>
    </div>
  </div>
</template>

<style scoped>
.osc-root { position: relative; flex: 1 1 auto; min-height: 160px; min-width: 0; width: 100%; overflow: hidden; background: transparent; }
.osc-stage-host { position: absolute; inset: 0; width: 100%; height: 100%; overflow: hidden; }
.osc-stage-host canvas { display: block; width: 100%; height: 100%; user-select: none; }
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
.osc-ctx-menu > button.face-entry { color: var(--accent); font-weight: 600; background: rgba(var(--accent-rgb), 0.09); margin-bottom: 2px; }
.osc-ctx-menu > button.face-entry:hover { background: rgba(var(--accent-rgb), 0.16); }
</style>
