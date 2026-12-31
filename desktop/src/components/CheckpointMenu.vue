<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { activeConv, state, toast, saveStore, ui, codeView } from '../lib/state'
import { palette } from '../lib/shell'
import { listCheckpoints, restoreCheckpoint, type Checkpoint } from '../lib/api'
import { decideCheckpointEsc, anyGlobalSheetOpen, visibleLocalPopoverOpen } from '../lib/escOverlay'
import Icon from './Icon.vue'

/** 检查点回滚菜单（Claude Code Esc Esc 同款）：双击 Esc 打开，列出每次写入前的代码快照，
 *  选一个把工作区文件回滚到那一刻。对话回退用消息条自身的「回退到这里」按钮。 */
const open = ref(false)
const rows = ref<Checkpoint[]>([])
const loading = ref(false)
const restoring = ref(false)
const rewindChat = ref(false)
const wsId = computed(() => activeConv()?.ws || '')
const wsName = computed(() => state.workspaces.find((w) => w.id === wsId.value)?.name || '')

async function load() {
  if (!wsId.value) return
  loading.value = true
  rows.value = await listCheckpoints(wsId.value)
  loading.value = false
}
function show() {
  open.value = true
  void load()
}

/* 干净界面 350ms 内连按两次 Esc 才开检查点；其它弹层开着时按 Esc 只关那层、绝不算进双击；开着检查点时单击 Esc 即关 */
let lastEsc = 0
function localOverlayOpen(): boolean {
  return anyGlobalSheetOpen(ui as unknown as Record<string, any>) || !!palette.open || !!codeView.open || !!ui.modelPick || !!state.pendingConfirm || !!state.pendingChoice || visibleLocalPopoverOpen()
}
function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  const d = decideCheckpointEsc({
    open: open.value,
    lastEscAt: lastEsc,
    now: Date.now(),
    otherOverlayOpen: localOverlayOpen(),
    composing: e.isComposing,
  })
  lastEsc = d.nextLastEsc
  if (d.action === 'close_self') {
    e.preventDefault()
    e.stopImmediatePropagation()
    open.value = false
  } else if (d.action === 'open_self') {
    e.preventDefault()
    e.stopImmediatePropagation()
    show()
  }
}
watch(
  () => [ui.modelSheet, ui.settings, ui.toolSheet, ui.kbSheet, ui.fsSheet, ui.wsSheet, palette.open, codeView.open, !!state.pendingConfirm, !!state.pendingChoice],
  (vals) => {
    if (vals.some(Boolean)) {
      if (open.value) open.value = false
      lastEsc = 0
    }
  },
)
onMounted(() => window.addEventListener('keydown', onKey, true))
onUnmounted(() => window.removeEventListener('keydown', onKey, true))

function fmt(ts: number) {
  const d = new Date(ts * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}
async function restore(cp: Checkpoint) {
  if (!wsId.value || restoring.value) return
  const conv = activeConv()
  const alsoChat = rewindChat.value && !!conv && !!cp.startTs
  const chatTip = alsoChat ? t('\n\n同时会把对话回退到这一轮开始之前。') : t('\n\n对话不会被改动，只是代码文件还原。')
  if (!window.confirm(t('把工作区「{ws}」回滚到 {time} 之前？\n\n涉及 {n} 个文件：\n{files}{more}{chatTip}', { ws: wsName.value, time: fmt(cp.ts), n: String(cp.files.length), files: cp.files.slice(0, 8).join('\n'), more: cp.files.length > 8 ? '\n…' : '', chatTip }))) return
  restoring.value = true
  const r = await restoreCheckpoint(wsId.value, cp.ts)
  restoring.value = false
  if (r.ok !== false || r.restored.length) {
    let chatNote = ''
    if (alsoChat && conv) {
      const cut = conv.messages.findIndex((m) => (m.ts || 0) >= (cp.startTs! - 2) * 1000)
      if (cut >= 0) {
        conv.messages.splice(cut)
        chatNote = t('，对话已同步回退')
      }
    }
    toast(t('已回滚 {n} 个文件到 {time}{note}', { n: String(r.restored.length), time: fmt(cp.ts), note: chatNote }))
    open.value = false
    saveStore(true)
  } else {
    toast(t('回滚失败：') + (r.failed?.join(', ') || t('未知错误')))
  }
}
</script>

<template>
  <div v-if="open" class="ck-backdrop" @click="open = false">
      <div class="ck" role="dialog" :aria-label="t('检查点')" @click.stop>
        <div class="ck-head">
          <Icon name="clock" :size="15" />
          <div>
            <b>{{ t('检查点 · {ws}', { ws: wsName || t('未绑定工作区') }) }}</b>
            <small>{{ t('连按 Esc 开关 · 选一个把代码回滚到写入前') }}</small>
          </div>
          <button class="ck-x" @click="open = false">×</button>
        </div>
        <div v-if="!wsId" class="ck-empty">{{ t('当前对话没有绑定工作区，没有可回滚的代码检查点。') }}</div>
        <div v-else-if="loading" class="ck-empty">{{ t('读取检查点…') }}</div>
        <div v-else-if="!rows.length" class="ck-empty">{{ t('还没有写入检查点。AI 改过文件后，这里会记录每次写入前的代码快照。') }}</div>
        <div v-else class="ck-list">
          <button v-for="cp in rows" :key="cp.ts" class="ck-row" :disabled="restoring" @click="restore(cp)">
            <span class="ck-time">{{ fmt(cp.ts) }}</span>
            <span class="ck-files">
              <b>{{ t('{n} 个文件', { n: String(cp.files.length) }) }}</b>
              <small>{{ cp.files.slice(0, 3).join(' · ') }}{{ cp.files.length > 3 ? ' …' : '' }}</small>
            </span>
            <span class="ck-go">{{ t('还原 →') }}</span>
          </button>
        </div>
        <label v-if="wsId && rows.length" class="ck-rewind-opt">
          <input v-model="rewindChat" type="checkbox" /> {{ t('还原代码的同时，把对话回退到该轮开始之前') }}
        </label>
        <div class="ck-foot">{{ t('按 AI 工作轮次记录快照（含新建文件清理）。单条对话回退可用消息下方的「回退到这里」。') }}</div>
      </div>
  </div>
</template>

<style scoped>
.ck-backdrop { position: fixed; inset: 0; z-index: var(--z-inbox); background: rgba(0,0,0,.35); display: flex; align-items: flex-start; justify-content: center; padding-top: 14vh; }
.ck { width: min(460px, calc(100vw - 40px)); max-height: 66vh; display: flex; flex-direction: column; border: 1px solid var(--line); border-radius: 14px; background: var(--sheet); box-shadow: var(--shadow-pop); overflow: hidden; }
.ck-head { flex: none; display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--line); }
.ck-head > svg { color: var(--accent); flex: none; }
.ck-head b { display: block; font-size: 13px; color: var(--txt); font-weight: 500; }
.ck-head small { display: block; font-size: 10.5px; color: var(--txt-faint); margin-top: 2px; }
.ck-x { margin-left: auto; font-size: 18px; color: var(--txt-faint); background: transparent; }
.ck-x:hover { color: var(--txt); }
.ck-list { flex: 1; min-height: 0; overflow-y: auto; padding: 6px; }
.ck-row { display: flex; align-items: center; gap: 12px; width: 100%; padding: 9px 10px; border-radius: 8px; text-align: left; background: transparent; color: var(--txt-dim); }
.ck-row:hover { background: rgba(var(--accent-rgb), 0.12); }
.ck-time { flex: none; font-family: var(--font-mono); font-size: 12px; color: var(--accent-text); }
.ck-files { flex: 1; min-width: 0; }
.ck-files b { display: block; font-size: 12px; font-weight: 500; color: var(--txt); }
.ck-files small { display: block; font-size: 10.5px; color: var(--txt-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ck-go { flex: none; font-size: 11px; color: var(--txt-faint); }
.ck-empty { padding: 30px 20px; text-align: center; font-size: 12px; color: var(--txt-faint); line-height: 1.7; }
.ck-rewind-opt { flex: none; display: flex; align-items: center; gap: 7px; padding: 8px 14px 0; font-size: 12px; color: var(--txt-dim); cursor: pointer; }
.ck-foot { flex: none; padding: 9px 14px; border-top: 1px solid var(--line); font-size: 10.5px; color: var(--txt-faint); }
</style>
