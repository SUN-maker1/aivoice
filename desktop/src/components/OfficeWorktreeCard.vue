<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { OfficeWorktreeInfo } from '../lib/officeTypes'
import { officeCleanupWorktree, officeFetchWorktreeDiff, officeMergeWorktree } from '../lib/officeApi'
import { toast } from '../lib/state'
import { shortCommit } from '../lib/officeCollab'
import Icon from './Icon.vue'

const props = defineProps<{
  taskId: string
  worktree: OfficeWorktreeInfo | null | undefined
}>()

const emit = defineEmits<{
  updated: [wt: OfficeWorktreeInfo]
}>()

const wt = ref<OfficeWorktreeInfo | null>(props.worktree || null)
watch(() => props.worktree, (v) => { if (v) wt.value = { ...v } }, { deep: true })

const busy = ref('')
const errMsg = ref('')
const confirmMerge = ref(false)
const confirmCleanForce = ref(false)
const diffOpen = ref(false)
const diffText = ref('')
const diffLoading = ref(false)
const diffNote = ref('')

const stateLabel = computed(() => {
  const w = wt.value
  if (!w) return { text: '工作树准备中', tone: 'preparing' }
  if (w.cleaned) return { text: '已清理 · 分支保留', tone: 'muted' }
  if (w.merged) return { text: '已合并回主工作区', tone: 'ok' }
  if (w.hasChanges || (w.filesChanged && w.filesChanged.length)) return { text: `待合并 · ${w.filesChanged!.length} 个文件`, tone: 'warn' }
  return { text: '独立分支开发中', tone: 'run' }
})

const statLines = computed(() => {
  const s = wt.value?.stat || ''
  return s.split('\n').map((x) => x.trim()).filter(Boolean).slice(-1)[0] || ''
})

async function loadDiff() {
  if (diffLoading.value) return
  diffLoading.value = true
  diffNote.value = ''
  try {
    const r = await officeFetchWorktreeDiff(props.taskId)
    diffText.value = r.diff || '（没有 diff 内容）'
    diffNote.value = r.error || ''
  } catch (e: any) {
    diffText.value = ''
    diffNote.value = e?.message || '读取 diff 失败'
  } finally {
    diffLoading.value = false
  }
}

async function toggleDiff() {
  diffOpen.value = !diffOpen.value
  if (diffOpen.value && !diffText.value) await loadDiff()
}

async function doMerge() {
  if (busy.value || !wt.value) return
  if (!confirmMerge.value) { confirmMerge.value = true; return }
  busy.value = 'merge'
  errMsg.value = ''
  try {
    const r = await officeMergeWorktree(props.taskId)
    if (r.worktree) { wt.value = { ...r.worktree }; emit('updated', wt.value) }
    if (r.ok) {
      confirmMerge.value = false
      toast('已合并回主工作区，分支改动已落盘', { kind: 'success' })
      if (diffOpen.value) await loadDiff()
    } else {
      confirmMerge.value = false
      errMsg.value = r.error || '合并未完成'
    }
  } finally { busy.value = '' }
}

async function doCleanup(force: boolean) {
  if (busy.value || !wt.value) return
  busy.value = 'clean'
  errMsg.value = ''
  try {
    const r = await officeCleanupWorktree(props.taskId, force)
    if (r.worktree) { wt.value = { ...r.worktree }; emit('updated', wt.value) }
    if (r.ok) {
      confirmCleanForce.value = false
      toast('工作树目录已清理（Git 分支引用仍保留）', { kind: 'success' })
    } else if (r.needsConfirm) {
      confirmCleanForce.value = true
    } else {
      errMsg.value = r.error || '清理未完成'
    }
  } finally { busy.value = '' }
}
</script>

<template>
  <div v-if="wt || taskId" class="owt-card" :class="{ merged: wt?.merged, cleaned: wt?.cleaned }">
    <div class="owt-head">
      <span class="owt-git"><Icon name="git" :size="14" /></span>
      <b>独立工作树</b>
      <code v-if="wt" :title="wt.branch">{{ wt.branch }}</code>
      <span class="owt-state" :class="stateLabel.tone">{{ stateLabel.text }}</span>
    </div>

    <template v-if="wt">
      <div class="owt-meta">
        <span title="分支基线提交">base {{ shortCommit(wt.baseCommit) }}</span>
        <span v-if="wt.headCommit && wt.headCommit !== wt.baseCommit" title="分支最新提交">commit {{ shortCommit(wt.headCommit) }}</span>
        <span v-if="statLines" class="owt-stat">{{ statLines }}</span>
      </div>

      <div v-if="wt.filesChanged?.length" class="owt-files">
        <span v-for="f in wt.filesChanged.slice(0, 8)" :key="f" :title="f">{{ f }}</span>
        <em v-if="wt.filesChanged.length > 8">+{{ wt.filesChanged.length - 8 }}</em>
      </div>

      <div class="owt-actions">
        <button type="button" class="owt-btn soft" @click="toggleDiff">
          <Icon name="code" :size="12" /> {{ diffOpen ? '收起 Diff' : '查看 Diff' }}
        </button>
        <button v-if="!wt.merged && !wt.cleaned" type="button" class="owt-btn primary" :disabled="!!busy" @click="doMerge">
          {{ busy === 'merge' ? '正在合并…' : confirmMerge ? '再次点击确认合并' : '合并回主工作区' }}
        </button>
        <button v-if="!wt.cleaned" type="button" class="owt-btn ghost" :disabled="!!busy" @click="doCleanup(false)">清理</button>
        <button v-if="confirmMerge" type="button" class="owt-btn link" @click="confirmMerge = false">取消</button>
      </div>

      <p v-if="confirmMerge" class="owt-hint">
        合并说明：收尾改动会自动提交到该分支并执行 <code>git merge --no-ff</code>（绝不 push）。若主工作区有已跟踪文件未提交改动、或存在会被覆盖的同名未跟踪文件会拒绝执行（无关未跟踪文件不影响）；冲突会自动回滚保护现场。
      </p>
      <div v-if="confirmCleanForce" class="owt-force-bar">
        <span>该分支还有未合并回主工作区的改动。强制清理目录？（分支引用仍保留在 Git 中，可手动恢复）</span>
        <button type="button" :disabled="!!busy" @click="doCleanup(true)">确认清理目录</button>
        <button type="button" class="plain" @click="confirmCleanForce = false">保留</button>
      </div>

      <div v-if="errMsg" class="owt-err">{{ errMsg }}</div>
      <p v-if="wt.merged && wt.mainPath" class="owt-ok-tip">改动已进入主工作区 <code>{{ wt.mainPath }}</code></p>

      <div v-if="diffOpen" class="owt-diff-box">
        <div v-if="diffLoading" class="owt-diff-note">正在读取 Git diff…</div>
        <div v-if="diffNote" class="owt-diff-note">{{ diffNote }}</div>
        <pre v-if="!diffLoading">{{ diffText || '（无文本 diff）' }}</pre>
      </div>
    </template>
  </div>
</template>

<style scoped>
.owt-card {
  margin-top: 10px; padding: 10px 11px; border-radius: 12px;
  background: var(--surface); border: 1px solid rgba(155, 93, 229, 0.3);
}
.owt-card.merged { border-color: rgba(107, 203, 119, 0.35); }
.owt-card.cleaned { opacity: 0.82; }
.owt-head { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }
.owt-git {
  width: 22px; height: 22px; border-radius: 6px; background: rgba(155, 93, 229, 0.14);
  color: #9b5de5; display: inline-flex; align-items: center; justify-content: center; flex: none;
}
.owt-head b { font-size: 11.5px; }
.owt-head code {
  font-size: 10px; padding: 2px 6px; border-radius: 5px; background: var(--surface-2); color: var(--txt-dim);
  max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.owt-state { margin-left: auto; font-size: 10px; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: rgba(91,141,237,0.14); color: #5b8def; }
.owt-state.ok { background: rgba(107,203,119,0.15); color: #3fa65a; }
.owt-state.warn { background: rgba(224,159,62,0.16); color: #d48c1e; }
.owt-state.muted { background: var(--surface-2); color: var(--txt-dim); }
.owt-state.preparing { background: rgba(139,124,246,0.14); color: #8b7cf6; }

.owt-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 7px; font-size: 10.5px; color: var(--txt-dim); }
.owt-stat { color: var(--txt); font-weight: 600; }
.owt-files { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 7px; }
.owt-files span {
  font-size: 10px; padding: 2px 6px; border-radius: 5px; background: var(--bg); border: 1px solid var(--line);
  max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.owt-files em { font-size: 10px; color: var(--txt-dim); align-self: center; font-style: normal; }

.owt-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 9px; }
.owt-btn {
  display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 9px; border-radius: 7px;
  font-size: 11px; font-weight: 600; cursor: pointer; border: 1px solid transparent;
}
.owt-btn:disabled { opacity: 0.55; cursor: default; }
.owt-btn.soft { background: var(--bg); border-color: var(--line); color: var(--txt); }
.owt-btn.primary { background: #9b5de5; color: #fff; }
.owt-btn.ghost { background: transparent; color: var(--txt-dim); border-color: var(--line); }
.owt-btn.link { background: transparent; color: var(--txt-dim); }

.owt-hint { margin: 8px 0 0; font-size: 10.5px; line-height: 1.55; color: var(--txt-dim); }
.owt-force-bar {
  margin-top: 8px; padding: 8px; border-radius: 8px; background: rgba(231,111,81,0.1);
  border: 1px solid rgba(231,111,81,0.3); font-size: 10.5px; line-height: 1.45; display: flex; flex-wrap: wrap; gap: 6px; align-items: center;
}
.owt-force-bar span { flex: 1 1 100%; }
.owt-force-bar button { border: none; border-radius: 6px; padding: 4px 8px; font-size: 11px; cursor: pointer; background: #e76f51; color: #fff; }
.owt-force-bar button.plain { background: transparent; color: var(--txt-dim); }
.owt-err { margin-top: 8px; padding: 7px 9px; border-radius: 8px; background: rgba(231,111,81,0.12); color: #e76f51; font-size: 11px; line-height: 1.45; word-break: break-word; }
.owt-ok-tip { margin: 7px 0 0; font-size: 10.5px; color: #3fa65a; word-break: break-all; }

.owt-diff-box { margin-top: 8px; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; background: var(--bg); }
.owt-diff-note { padding: 6px 8px 0; font-size: 10.5px; color: var(--txt-dim); }
.owt-diff-box pre {
  margin: 0; padding: 8px; max-height: 260px; overflow: auto; font-size: 10px; line-height: 1.45;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace; white-space: pre;
}
</style>
