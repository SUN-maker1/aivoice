<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { OfficeCharacter, OfficeGroup, OfficeSettings, OfficeTask } from '../lib/officeTypes'
import { OFFICE_PHASE_META, shortModelName } from '../lib/officeTypes'
import { OfficeStage } from '../lib/officeStage'
import { updateOfficeSettings } from '../lib/officeApi'
import Icon from './Icon.vue'
import OfficeAvatarBadge from './OfficeAvatarBadge.vue'

const props = defineProps<{
  characters: OfficeCharacter[]
  tasks: OfficeTask[]
  groups: OfficeGroup[]
  settings: OfficeSettings
  selectedIds: string[]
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
}>()

const cv = ref<HTMLCanvasElement | null>(null)
let stage: OfficeStage | null = null
const showLinks = ref(true)
const ambientBusy = ref(false)

const menu = reactive({ open: false, x: 0, y: 0, charId: '' })
const menuChar = ref<OfficeCharacter | null>(null)
const toastLocal = ref('')
let toastTimer = 0

function flashTip(text: string) {
  toastLocal.value = text
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => { toastLocal.value = '' }, 2400)
}

function sync() {
  stage?.setData({
    characters: props.characters,
    tasks: props.tasks,
    groups: props.groups,
    settings: props.settings,
    selectedIds: props.selectedIds,
    showLinks: showLinks.value,
  })
}

watch(
  () => [props.characters, props.tasks, props.groups, props.settings, props.selectedIds],
  sync,
  { deep: true },
)

async function toggleAmbient() {
  if (ambientBusy.value) return
  ambientBusy.value = true
  try {
    await updateOfficeSettings({ ambient: !props.settings.ambient })
  } finally {
    ambientBusy.value = false
  }
}

function toggleLinks() {
  showLinks.value = !showLinks.value
  sync()
}

function onContextAction(kind: string) {
  const id = menu.charId
  menu.open = false
  const c = props.characters.find((x) => x.id === id)
  if (!c) return
  if (kind === 'chat') emit('openChat', id)
  else if (kind === 'brain') emit('openBrain', id)
  else if (kind === 'focus') stage?.focusCharacter(id)
  else if (kind === 'poke') stage?.pokeCharacter(id)
  else if (kind === 'task') { emit('select', id, {}); flashTip(`已在下方选中 ${c.name}，直接输入任务回车即可派给 TA`) }
}

onMounted(() => {
  if (!cv.value) return
  stage = new OfficeStage(cv.value, {
    onSelect: (id, opts) => {
      menu.open = false
      if (!id) return
      emit('select', id, opts)
    },
    onOpenChat: (id) => emit('openChat', id),
    onDeskClick: (idx) => emit('deskClick', idx),
    onOutboxClick: () => emit('outboxClick'),
    onMeetingClick: () => emit('meetingClick'),
    onMoveCharacter: (cid, desk) => emit('moveCharacter', cid, desk),
    onDropTaskOnChar: (cid, payload) => emit('dropTask', cid, payload),
    onContextMenu: (x, y, charId) => {
      if (!charId) { menu.open = false; return }
      menuChar.value = props.characters.find((c) => c.id === charId) || null
      menu.open = true
      menu.charId = charId
      const mw = 188
      const mh = 236
      menu.x = Math.min(window.innerWidth - mw - 12, x)
      menu.y = Math.min(window.innerHeight - mh - 12, y)
    },
  })
  sync()
  stage.start()
})

const closeMenuGlobal = (e: MouseEvent) => {
  if (menu.open && !(e.target as HTMLElement)?.closest?.('.osc-ctx-menu')) menu.open = false
}
window.addEventListener('mousedown', closeMenuGlobal)

onBeforeUnmount(() => {
  window.removeEventListener('mousedown', closeMenuGlobal)
  clearTimeout(toastTimer)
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

    <!-- 左上：状态图例与生活态开关 -->
    <div class="osc-hud osc-hud-left">
      <button class="osc-pill ambient" :class="{ off: !settings.ambient }" :title="settings.ambient ? '空闲成员会自动散步、喝咖啡、找同事聊天（纯前端规则驱动，不花 token）' : '生活态已关闭，空闲成员会安静待在工位'" @click="toggleAmbient">
        <span class="osc-live-dot" :class="{ off: !settings.ambient }"></span>
        {{ settings.ambient ? '生活态 · 0 token' : '安静待命' }}
      </button>
      <div class="osc-legend">
        <span><i :style="{ background: OFFICE_PHASE_META.writing.color }"></i>办公</span>
        <span><i :style="{ background: OFFICE_PHASE_META.thinking.color }"></i>思考</span>
        <span><i :style="{ background: OFFICE_PHASE_META.waiting.color }"></i>等你</span>
        <span><i :style="{ background: OFFICE_PHASE_META.idle.color }"></i>空闲</span>
      </div>
      <button class="osc-icon-btn" :class="{ on: showLinks }" title="显示主管与执行中的协作连线" @click="toggleLinks">
        <Icon name="share" :size="13" />
      </button>
    </div>

    <!-- 右上：昼夜光线与视角控制 -->
    <div class="osc-hud osc-hud-right">
      <div class="osc-seg">
        <button title="日间暖阳" :class="{ on: settings.lighting === 'day' }" @click="updateOfficeSettings({ lighting: 'day' })">☀</button>
        <button title="黄昏暖橘" :class="{ on: settings.lighting === 'sunset' }" @click="updateOfficeSettings({ lighting: 'sunset' })">🌇</button>
        <button title="深夜台灯" :class="{ on: settings.lighting === 'night' }" @click="updateOfficeSettings({ lighting: 'night' })">🌙</button>
      </div>
      <div class="osc-zoom">
        <button title="缩小" @click="stage?.zoomBy(0.88)">−</button>
        <button class="reset" title="复位视角看全办公室" @click="stage?.resetView()">复位</button>
        <button title="放大" @click="stage?.zoomBy(1.14)">+</button>
      </div>
    </div>

    <!-- 底部操作提示 -->
    <div class="osc-hintbar">
      点击选人 · Shift 多选 · 双击私聊 · 再点已选角色可摸头 · 拖角色到工位换座 · 把右侧任务卡拖到角色身上派活
    </div>

    <!-- 本地轻提示 -->
    <Transition name="osc-fade">
      <div v-if="toastLocal" class="osc-toast">{{ toastLocal }}</div>
    </Transition>

    <!-- 角色右键菜单 -->
    <div v-if="menu.open && menuChar" class="osc-ctx-menu" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @click.stop>
      <div class="osc-ctx-head">
        <OfficeAvatarBadge :avatar="menuChar.avatar" :size="32" :phase="menuChar.runtime?.phase" />
        <div>
          <b>{{ menuChar.name }}</b>
          <small>{{ menuChar.role }} · {{ shortModelName(menuChar.runtime?.model || menuChar.model) }}</small>
        </div>
      </div>
      <button @click="onContextAction('chat')"><Icon name="message" :size="14" /> 私聊 {{ menuChar.name }}</button>
      <button @click="onContextAction('task')"><Icon name="send" :size="14" /> 给 TA 派活</button>
      <button @click="onContextAction('focus')"><Icon name="cursor" :size="14" /> 镜头聚焦到这里</button>
      <button @click="onContextAction('brain')"><Icon name="brain" :size="14" /> 修改大脑与权限</button>
      <button @click="onContextAction('poke')"><Icon name="heart" :size="14" /> 打个招呼 / 摸头</button>
    </div>
  </div>
</template>

<style scoped>
.osc-root {
  position: relative;
  flex: 1 1 auto;
  min-height: 180px;
  width: 100%;
  overflow: hidden;
  background: #191d2c;
  border-radius: 16px;
  border: 1px solid rgba(255, 255, 255, 0.06);
}
.osc-canvas {
  display: block;
  width: 100%;
  height: 100%;
  user-select: none;
}
.osc-hud {
  position: absolute;
  top: 12px;
  z-index: 5;
  display: flex;
  align-items: center;
  gap: 8px;
  pointer-events: none;
}
.osc-hud > * { pointer-events: auto; }
.osc-hud-left { left: 12px; }
.osc-hud-right { right: 12px; }
.osc-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(24, 29, 46, 0.9);
  color: #e9eefb;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: transform 0.15s, border-color 0.15s;
}
.osc-pill:hover { border-color: rgba(255, 255, 255, 0.28); transform: translateY(-1px); }
.osc-pill.ambient.off { color: #a3adbf; }
.osc-live-dot {
  width: 7px; height: 7px; border-radius: 50%;
  background: #4db6a3;
  box-shadow: 0 0 0 3px rgba(77, 182, 163, 0.2);
  animation: osc-breathe 2.4s ease-in-out infinite;
}
.osc-live-dot.off { background: #8d99ae; box-shadow: none; animation: none; }
@keyframes osc-breathe {
  0%, 100% { box-shadow: 0 0 0 2px rgba(77, 182, 163, 0.18); }
  50% { box-shadow: 0 0 0 5px rgba(77, 182, 163, 0.05); }
}
.osc-legend {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 28px;
  padding: 0 11px;
  border-radius: 999px;
  background: rgba(24, 29, 46, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.1);
  color: #b9c3d8;
  font-size: 10.5px;
}
.osc-legend span { display: inline-flex; align-items: center; gap: 4px; }
.osc-legend i { width: 6px; height: 6px; border-radius: 50%; display: block; }
.osc-icon-btn {
  width: 28px; height: 28px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 8px;
  background: rgba(24, 29, 46, 0.9);
  border: 1px solid rgba(255, 255, 255, 0.1);
  color: #7d89a6;
  cursor: pointer;
}
.osc-icon-btn.on { color: #8fd8ff; border-color: rgba(143, 216, 255, 0.35); }
.osc-seg, .osc-zoom {
  display: inline-flex;
  align-items: center;
  background: rgba(24, 29, 46, 0.9);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 10px;
  padding: 2px;
}
.osc-seg button, .osc-zoom button {
  border: none;
  background: transparent;
  color: #9ea9c2;
  height: 24px;
  min-width: 28px;
  padding: 0 7px;
  border-radius: 8px;
  font-size: 12px;
  cursor: pointer;
}
.osc-seg button.on { background: rgba(255, 209, 102, 0.2); color: #ffd166; }
.osc-zoom button:hover, .osc-seg button:hover { color: #fff; }
.osc-zoom .reset { font-size: 10.5px; min-width: 38px; color: #cfd8ec; }

.osc-hintbar {
  position: absolute;
  left: 50%;
  bottom: 8px;
  transform: translateX(-50%);
  max-width: calc(100% - 40px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 4px 12px;
  border-radius: 999px;
  background: rgba(22, 26, 40, 0.74);
  color: rgba(222, 230, 248, 0.72);
  font-size: 10px;
  pointer-events: none;
  z-index: 4;
}

.osc-ctx-menu {
  position: fixed;
  z-index: 2000;
  width: 188px;
  padding: 6px;
  border-radius: 13px;
  background: rgba(28, 32, 48, 0.98);
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.42);
}
.osc-ctx-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 6px 8px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  margin-bottom: 4px;
}
.osc-ctx-head div { display: flex; flex-direction: column; min-width: 0; }
.osc-ctx-head b { color: #f4f6fb; font-size: 12.5px; }
.osc-ctx-head small { color: #9aa6c0; font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 130px; }
.osc-ctx-menu > button {
  width: 100%;
  display: flex; align-items: center; gap: 9px;
  padding: 7px 9px;
  border: none; border-radius: 8px;
  background: transparent; color: #dbe2f1;
  font-size: 12px; text-align: left; cursor: pointer;
}
.osc-ctx-menu > button:hover { background: rgba(255, 255, 255, 0.08); }

.osc-toast {
  position: absolute;
  top: 50px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 10;
  padding: 7px 14px;
  border-radius: 10px;
  background: rgba(28, 33, 52, 0.96);
  border: 1px solid rgba(255, 209, 102, 0.4);
  color: #ffe6a3;
  font-size: 11.5px;
  pointer-events: none;
}
.osc-fade-enter-active, .osc-fade-leave-active { transition: opacity 0.2s, transform 0.2s; }
.osc-fade-enter-from, .osc-fade-leave-to { opacity: 0; transform: translate(-50%, -5px); }
</style>
