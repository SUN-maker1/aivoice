<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, ref, watch } from 'vue'
import { activeConv, state, toast } from '../lib/state'
import {
  checkpointDiff, listCheckpoints, restoreCheckpoint, restoreCheckpointFile,
  type Checkpoint, type CheckpointFileDiff,
} from '../lib/api'
import Icon from './Icon.vue'

const ws = computed(() => {
  const c = activeConv()
  return (c?.ws && state.workspaces.find((w) => w.id === c.ws)) || null
})
const rows = ref<Checkpoint[]>([])
const loading = ref(false)
const selected = ref<Checkpoint | null>(null)
const files = ref<CheckpointFileDiff[]>([])
const selectedPath = ref('')
const restoring = ref(false)
const current = computed(() => files.value.find((f) => f.path === selectedPath.value) || files.value[0] || null)

function fmt(ts: number) {
  const d = new Date(ts * 1000)
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}
async function load() {
  selected.value = null
  files.value = []
  rows.value = []
  if (!ws.value) return
  loading.value = true
  rows.value = await listCheckpoints(ws.value.id)
  loading.value = false
}
async function open(cp: Checkpoint) {
  if (!ws.value) return
  selected.value = cp
  files.value = await checkpointDiff(ws.value.id, cp.ts)
  selectedPath.value = files.value[0]?.path || ''
}
async function restoreOne(file: CheckpointFileDiff) {
  const cp = selected.value
  if (!cp || !ws.value || restoring.value) return
  if (!window.confirm(t('只回滚 {path} 到 {time} 的快照？其它文件不受影响。', { path: file.path, time: fmt(cp.ts) }))) return
  restoring.value = true
  const r = await restoreCheckpointFile(ws.value.id, cp.ts, file.path)
  restoring.value = false
  if (r.ok) {
    toast(t('已回滚 {path}', { path: file.path }))
    await load()
  } else toast(t('回滚失败：') + (r.failed?.join(', ') || t('未知错误')))
}
async function restoreAll() {
  const cp = selected.value
  if (!cp || !ws.value || restoring.value) return
  if (!window.confirm(t('回滚本轮全部 {n} 个文件？\n\n这会恢复到 {time} 首次写入之前，新建文件会被删除。', { n: String(cp.files.length), time: fmt(cp.ts) }))) return
  restoring.value = true
  const r = await restoreCheckpoint(ws.value.id, cp.ts)
  restoring.value = false
  if (r.ok || r.restored.length) {
    toast(t('已回滚 {n} 个文件', { n: String(r.restored.length) }))
    await load()
  } else toast(t('回滚失败：') + (r.failed?.join(', ') || t('未知错误')))
}
watch(() => ws.value?.id, () => { void load() }, { immediate: true })
</script>

<template>
  <div class="ckp">
    <div v-if="!ws" class="ckp-empty">
      <Icon name="clock" :size="28" />
      <b>{{ t('绑定工作区后显示检查点') }}</b>
      <p>{{ t('AI 每次写入文件前都会自动保存快照。') }}</p>
    </div>
    <div v-else-if="loading" class="ckp-empty">{{ t('读取检查点…') }}</div>
    <div v-else-if="!rows.length" class="ckp-empty">
      <Icon name="clock" :size="28" />
      <b>{{ t('还没有检查点') }}</b>
      <p>{{ t('AI 修改') }} <b>{{ ws.name }}</b> {{ t('后，每次工作轮次都会在这里留下可回滚快照。') }}</p>
    </div>
    <template v-else>
      <div class="ckp-list">
        <button v-for="cp in rows" :key="cp.turn || cp.ts" class="ckp-row" :class="{ on: selected?.ts === cp.ts }" @click="open(cp)">
          <span class="ckp-time">{{ fmt(cp.ts) }}</span>
          <span class="ckp-files">{{ t('{n} 个文件', { n: String(cp.files.length) }) }}</span>
          <span class="ckp-open">{{ t('查看 Diff →') }}</span>
        </button>
      </div>
      <div v-if="selected" class="ckp-detail">
        <div class="ckp-detail-head">
          <b>{{ t('{n} 个文件', { n: String(selected.files.length) }) }}</b>
          <button :disabled="restoring" class="ckp-danger" @click="restoreAll">{{ t('回滚本轮全部') }}</button>
        </div>
        <div class="ckp-file-tabs">
          <button v-for="f in files" :key="f.path" :class="{ on: current?.path === f.path }" @click="selectedPath = f.path">
            <span :class="f.created ? 'is-new' : ''">{{ f.created ? 'A' : 'M' }}</span>
            <span class="ckp-path" :title="f.path">{{ f.path }}</span>
            <i class="add">+{{ f.added }}</i><i class="del">-{{ f.removed }}</i>
          </button>
        </div>
        <template v-if="current">
          <div class="ckp-file-head">
            <span :title="current.path">{{ current.path }}</span>
            <button :disabled="restoring" @click="restoreOne(current)">{{ t('只回滚此文件') }}</button>
          </div>
          <div class="ckp-diff">
            <div v-for="(ln, i) in current.diff" :key="i" class="ckp-line" :class="{ add: ln.t === '+', del: ln.t === '-' }">
              <span class="no">{{ i + 1 }}</span><span class="sign">{{ ln.t }}</span><span>{{ ln.s || ' ' }}</span>
            </div>
            <div v-if="current.truncated" class="ckp-more">{{ t('Diff 超过 240 行已截断') }}</div>
          </div>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.ckp { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.ckp-empty { margin: auto; padding: 24px 18px; text-align: center; color: var(--txt-faint); display: flex; flex-direction: column; gap: 8px; align-items: center; }
.ckp-empty b { color: var(--txt-dim); font-size: 13px; }
.ckp-empty p { margin: 0; font-size: 12px; line-height: 1.6; }
.ckp-list { flex: none; max-height: 34%; overflow-y: auto; padding: 6px; border-bottom: 1px solid var(--line); }
.ckp-row { width: 100%; display: flex; align-items: center; gap: 8px; padding: 8px 9px; border-radius: 7px; background: transparent; color: var(--txt-dim); text-align: left; }
.ckp-row:hover, .ckp-row.on { background: rgba(var(--accent-rgb), .1); color: var(--txt); }
.ckp-time { flex: 1; font-family: var(--font-mono); font-size: 11px; }
.ckp-files { font-size: 11px; }
.ckp-open { font-size: 10.5px; color: var(--accent-text); }
.ckp-detail { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.ckp-detail-head { display: flex; align-items: center; justify-content: space-between; padding: 9px 10px; font-size: 11.5px; }
.ckp-danger, .ckp-file-head button { padding: 4px 8px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: var(--txt-dim); font-size: 10.5px; }
.ckp-danger:hover, .ckp-file-head button:hover { color: var(--diff-del-txt); border-color: var(--diff-del); }
.ckp-file-tabs { display: flex; gap: 4px; overflow-x: auto; padding: 0 8px 8px; border-bottom: 1px solid var(--line); }
.ckp-file-tabs button { display: flex; align-items: center; gap: 5px; max-width: 220px; padding: 4px 7px; border-radius: 6px; background: transparent; color: var(--txt-dim); font-size: 10.5px; white-space: nowrap; }
.ckp-file-tabs button.on { background: rgba(var(--w-rgb), .1); color: var(--txt); }
.ckp-file-tabs .is-new { color: var(--diff-add-txt); }
.ckp-path { overflow: hidden; text-overflow: ellipsis; }
.ckp-file-tabs i { font-style: normal; font-size: 10px; }
.add { color: var(--diff-add-txt); }
.del { color: var(--diff-del-txt); }
.ckp-file-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; font-size: 11px; color: var(--txt-dim); }
.ckp-file-head span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ckp-diff { flex: 1; min-height: 0; overflow: auto; padding: 4px 0 14px; font-family: var(--font-mono); font-size: 10.5px; line-height: 1.65; }
.ckp-line { display: flex; gap: 7px; padding: 0 8px; white-space: pre-wrap; word-break: break-word; }
.ckp-line.add { background: rgba(63, 185, 80, .09); }
.ckp-line.del { background: rgba(248, 81, 73, .08); }
.ckp-line .no { flex: none; width: 28px; text-align: right; color: var(--txt-faint); user-select: none; }
.ckp-line .sign { flex: none; width: 10px; color: var(--txt-faint); }
.ckp-more { padding: 10px; color: var(--txt-faint); }
</style>
