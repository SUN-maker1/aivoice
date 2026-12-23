<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, onMounted, ref, watch } from 'vue'
import { activeConv, state, toast } from '../lib/state'
import {
  gitStatus, gitDiff, gitStage, gitUnstage, gitDiscard, gitCommit, gitBranches, gitCheckout, gitLog,
  type GitStatus, type GitDiff, type GitLogItem,
} from '../lib/api'
import Icon from './Icon.vue'
import UiPopover from './ui/UiPopover.vue'
import UiIconButton from './ui/UiIconButton.vue'

/** 右面板「源代码管理」页：真 git status / diff / 暂存 / 提交 / 分支，用户自己掌控版本。 */

const ws = computed(() => {
  const c = activeConv()
  return (c?.ws && state.workspaces.find((w) => w.id === c.ws)) || null
})
const wsId = computed(() => ws.value?.id || '')

const status = ref<GitStatus | null>(null)
const loading = ref(false)
const message = ref('')
const committing = ref(false)
const branches = ref<string[]>([])
const currentBranch = ref('')
const branchMenu = ref(false)
const branchBtn = ref<HTMLElement | null>(null)
const newBranch = ref('')
const logItems = ref<GitLogItem[]>([])
const showLog = ref(false)

/* 选中的文件 → 行级 diff */
const view = ref<{ path: string; staged: boolean; diff: GitDiff | null } | null>(null)
const diffLoading = ref(false)
const busyPaths = ref(new Set<string>())

const CODE_LABEL: Record<string, string> = {
  M: 'M', A: 'A', D: 'D', R: 'R', C: 'C', U: 'U', T: 'T',
}

const groups = computed(() => status.value?.groups || { unstaged: [], staged: [], untracked: [] })
const total = computed(() => groups.value.unstaged.length + groups.value.staged.length + groups.value.untracked.length)

async function refresh() {
  if (!wsId.value) { status.value = null; return }
  loading.value = true
  try {
    const [s, b] = await Promise.all([gitStatus(wsId.value), gitBranches(wsId.value)])
    status.value = s
    branches.value = b.branches || []
    currentBranch.value = b.current || ''
    if (showLog.value) await loadLog()
  } finally {
    loading.value = false
  }
}

async function loadLog() {
  if (!wsId.value) return
  const r = await gitLog(wsId.value, 20)
  logItems.value = r.items || []
}

watch(wsId, () => { view.value = null; void refresh() })
onMounted(() => { void refresh() })

function isBusy(p: string) { return busyPaths.value.has(p) }
async function withBusy(p: string, fn: () => Promise<{ ok: boolean; error?: string }>) {
  const s = new Set(busyPaths.value); s.add(p); busyPaths.value = s
  try {
    const r = await fn()
    if (!r.ok) toast(r.error || t('操作失败'))
    else await refresh()
  } finally {
    const s2 = new Set(busyPaths.value); s2.delete(p); busyPaths.value = s2
  }
}

function stage(p: string) { return withBusy(p, () => gitStage(wsId.value, [p])) }
function unstage(p: string) { return withBusy(p, () => gitUnstage(wsId.value, [p])) }
function stageAll() { return withBusy('*', () => gitStage(wsId.value, [], true)) }

function discard(p: string) {
  if (!window.confirm(t('丢弃「{p}」的未暂存改动？此操作不能撤销。', { p }))) return
  return withBusy(p, () => gitDiscard(wsId.value, [p]))
}

async function openDiff(p: string, staged: boolean) {
  if (!wsId.value) return
  if (view.value?.path === p && view.value.staged === staged) { view.value = null; return }
  view.value = { path: p, staged, diff: null }
  diffLoading.value = true
  try {
    view.value.diff = await gitDiff(wsId.value, p, staged)
  } finally {
    diffLoading.value = false
  }
}

async function doCommit() {
  if (!wsId.value || !message.value.trim() || committing.value) return
  committing.value = true
  try {
    const r = await gitCommit(wsId.value, message.value.trim(), false)
    if (!r.ok) { toast(r.error || t('提交失败')); return }
    message.value = ''
    view.value = null
    toast(t('已提交到本地仓库（未推送远程）'))
    await refresh()
  } finally {
    committing.value = false
  }
}

async function doCheckout(name: string, create = false) {
  if (!wsId.value || !name.trim()) return
  const r = await gitCheckout(wsId.value, name.trim(), create)
  branchMenu.value = false
  newBranch.value = ''
  if (!r.ok) { toast(r.error || t('切换分支失败')); return }
  toast(create ? t('已创建并切换到 {name}', { name: name.trim() }) : t('已切换到 {name}', { name: name.trim() }))
  view.value = null
  await refresh()
}

function toggleLog() {
  showLog.value = !showLog.value
  if (showLog.value) void loadLog()
}

/* 把 unified diff 拆成 {t, oldLine, newLine, text} 行 */
interface DiffRow { t: string; old: number; next: number; text: string }
const diffRows = computed<DiffRow[]>(() => {
  const raw = view.value?.diff?.text || ''
  const rows: DiffRow[] = []
  let oldN = 0, newN = 0
  for (const line of raw.split('\n')) {
    if (line.startsWith('@@')) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (m) { oldN = Number(m[1]); newN = Number(m[2]) }
      rows.push({ t: '@', old: 0, next: 0, text: line })
    } else if (line.startsWith('+++') || line.startsWith('---')) {
      continue
    } else if (line.startsWith('+')) {
      rows.push({ t: '+', old: 0, next: newN++, text: line.slice(1) })
    } else if (line.startsWith('-')) {
      rows.push({ t: '-', old: oldN++, next: 0, text: line.slice(1) })
    } else if (line.startsWith('\\')) {
      continue
    } else {
      rows.push({ t: ' ', old: oldN++, next: newN++, text: line.slice(1) })
    }
  }
  return rows
})
</script>

<template>
  <div class="pg">
    <div v-if="!ws" class="pg-empty">
      <Icon name="folder" :size="28" />
      <p>{{ t('当前对话还没有绑定工作区') }}</p>
      <span>{{ t('绑定一个文件夹后，这里会显示它的 Git 状态') }}</span>
    </div>

    <template v-else>
      <!-- 提交栏 -->
      <div class="pg-commit">
        <div class="pg-branch-row">
          <button ref="branchBtn" class="pg-branch" @click="branchMenu = !branchMenu" :title="t('切换 / 新建分支')">
            <Icon name="code" :size="13" />
            <span>{{ currentBranch || t('分支') }}</span>
            <Icon name="collapse" :size="12" />
          </button>
          <UiIconButton :label="t('刷新')" @click="refresh"><Icon name="refresh" :size="14" /></UiIconButton>
          <UiIconButton :active="showLog" :label="t('提交历史')" @click="toggleLog"><Icon name="clock" :size="14" /></UiIconButton>
        </div>
        <UiPopover
          :open="branchMenu"
          :anchor="branchBtn"
          placement="bottom"
          align="start"
          :width="280"
          :gap="6"
          :label="t('分支')"
          :style="{ '--ui-pop-pad': '6px', '--ui-pop-radius': '10px' }"
          @close="branchMenu = false"
        >
          <div class="pg-bm-title">{{ t('本地分支') }}</div>
          <button v-for="b in branches" :key="b" class="pg-bm-row" :class="{ on: b === currentBranch }" @click="doCheckout(b)">
            <Icon name="check" v-if="b === currentBranch" :size="12" />
            <span v-else class="pg-bm-dot"></span>
            {{ b }}
          </button>
          <div class="pg-bm-new">
            <input v-model="newBranch" :placeholder="t('新建分支名')" @keydown.enter="doCheckout(newBranch, true)" />
            <button :disabled="!newBranch.trim()" @click="doCheckout(newBranch, true)">{{ t('创建') }}</button>
          </div>
        </UiPopover>
        <textarea v-model="message" class="pg-msg" :placeholder="t('提交说明（Ctrl+Enter 提交）')"
          rows="2" @keydown.ctrl.enter="doCommit"></textarea>
        <div class="pg-actions">
          <span class="pg-count" v-if="total">{{ t('{n} 处改动', { n: String(total) }) }}</span>
          <span class="pg-count" v-else>{{ t('工作区干净') }}</span>
          <button class="pg-btn primary" :disabled="!message.trim() || committing" @click="doCommit">
            {{ committing ? t('提交中…') : t('提交') }}
          </button>
        </div>
      </div>

      <!-- 提交历史 -->
      <div v-if="showLog" class="pg-log">
        <div class="pg-sec-head">{{ t('最近提交') }}</div>
        <div v-if="!logItems.length" class="pg-none">{{ t('还没有提交') }}</div>
        <div v-for="it in logItems" :key="it.hash" class="pg-log-row">
          <code>{{ it.hash }}</code>
          <span class="pg-log-sub">{{ it.subject }}</span>
          <span class="pg-log-date">{{ it.date }}</span>
        </div>
      </div>

      <!-- diff 视图 -->
      <div v-if="view" class="pg-diff">
        <div class="pg-diff-head">
          <UiIconButton :label="t('返回列表')" @click="view = null"><Icon name="back" :size="14" /></UiIconButton>
          <span class="pg-diff-path" :title="view.path">{{ view.path.split('/').pop() }}</span>
          <em class="pg-tag" :class="view.staged ? 'staged' : ''">{{ view.staged ? t('已暂存') : t('未暂存') }}</em>
          <UiIconButton
            :label="view.staged ? t('取消暂存') : t('暂存')"
            @click="view.staged ? unstage(view.path) : stage(view.path)"
          >
            <Icon name="check" :size="14" />
          </UiIconButton>
        </div>
        <div v-if="diffLoading" class="pg-none">{{ t('加载 diff…') }}</div>
        <div v-else-if="view.diff && !view.diff.ok" class="pg-none err">{{ view.diff.error }}</div>
        <div v-else-if="!view.diff?.text" class="pg-none">{{ t('没有行级差异（可能是二进制文件或新文件）') }}</div>
        <div v-else class="pg-diff-lines">
          <div v-for="(r, i) in diffRows" :key="i" class="pg-dl" :class="{ add: r.t === '+', del: r.t === '-', hunk: r.t === '@' }">
            <span class="pg-dl-n">{{ r.old || '' }}</span>
            <span class="pg-dl-n">{{ r.next || '' }}</span>
            <span class="pg-dl-t">{{ r.t }}</span>
            <span class="pg-dl-x">{{ r.text }}</span>
          </div>
        </div>
      </div>

      <!-- 文件列表 -->
      <div v-else class="pg-scroll">
        <div v-if="loading && !status" class="pg-none">{{ t('读取 Git 状态…') }}</div>
        <div v-else-if="status && !status.ok" class="pg-none err">
          {{ status.error || t('不是 git 仓库') }}
          <p class="pg-hint">{{ t('在工作区执行 git init 后即可使用源代码管理。') }}</p>
        </div>
        <template v-else-if="status">
          <div class="pg-sec-head">
            <span>{{ t('已暂存 ({n})', { n: String(groups.staged.length) }) }}</span>
            <button v-if="groups.staged.length" @click="gitUnstage(groups.staged.map(f => f.path)).then(refresh)">{{ t('全部取消暂存') }}</button>
          </div>
          <div v-if="!groups.staged.length" class="pg-none small">{{ t('无') }}</div>
          <div v-for="f in groups.staged" :key="'s' + f.path" class="pg-row">
            <span class="pg-code staged">{{ CODE_LABEL[f.code] || f.code }}</span>
            <button class="pg-path" :title="f.path" @click="openDiff(f.path, true)">{{ f.path }}</button>
            <span class="pg-nums"><i class="a">+{{ f.added }}</i><i class="d">-{{ f.removed }}</i></span>
            <UiIconButton size="sm" :label="t('取消暂存')" :disabled="isBusy(f.path)" @click="unstage(f.path)"><Icon name="close" :size="13" /></UiIconButton>
          </div>

          <div class="pg-sec-head">
            <span>{{ t('更改 ({n})', { n: String(groups.unstaged.length) }) }}</span>
            <button v-if="groups.unstaged.length" @click="stageAll">{{ t('全部暂存') }}</button>
          </div>
          <div v-if="!groups.unstaged.length" class="pg-none small">{{ t('无') }}</div>
          <div v-for="f in groups.unstaged" :key="'u' + f.path" class="pg-row">
            <span class="pg-code">{{ CODE_LABEL[f.code] || f.code }}</span>
            <button class="pg-path" :title="f.path" @click="openDiff(f.path, false)">{{ f.path }}</button>
            <span class="pg-nums"><i class="a">+{{ f.added }}</i><i class="d">-{{ f.removed }}</i></span>
            <UiIconButton size="sm" :label="t('暂存')" :disabled="isBusy(f.path)" @click="stage(f.path)"><Icon name="plus" :size="13" /></UiIconButton>
            <UiIconButton size="sm" :label="t('丢弃改动')" :disabled="isBusy(f.path)" @click="discard(f.path)"><Icon name="trash" :size="13" /></UiIconButton>
          </div>

          <div class="pg-sec-head">
            <span>{{ t('未跟踪 ({n})', { n: String(groups.untracked.length) }) }}</span>
            <button v-if="groups.untracked.length" @click="gitStage(groups.untracked.map(f => f.path)).then(refresh)">{{ t('全部暂存') }}</button>
          </div>
          <div v-if="!groups.untracked.length" class="pg-none small">{{ t('无') }}</div>
          <div v-for="f in groups.untracked" :key="'n' + f.path" class="pg-row">
            <span class="pg-code untracked">U</span>
            <button class="pg-path" :title="f.path" @click="openDiff(f.path, false)">{{ f.path }}</button>
            <span class="pg-nums"></span>
            <UiIconButton size="sm" :label="t('暂存')" :disabled="isBusy(f.path)" @click="stage(f.path)"><Icon name="plus" :size="13" /></UiIconButton>
          </div>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.pg { display: flex; flex-direction: column; height: 100%; min-height: 0; font-size: 12px; }
.pg-empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: var(--txt-dim); text-align: center; padding: 24px; }
.pg-empty p { margin: 4px 0 0; color: var(--txt); font-weight: 500; }
.pg-empty span { font-size: 11px; line-height: 1.5; }
.pg-commit { flex: none; padding: 10px 12px; border-bottom: 1px solid var(--line); position: relative; }
.pg-branch-row { display: flex; align-items: center; gap: 4px; margin-bottom: 8px; }
.pg-branch { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 8px; border-radius: 6px; background: rgba(var(--w-rgb), 0.06); color: var(--txt); font-size: 12px; font-weight: 500; }
.pg-branch:hover { background: rgba(var(--w-rgb), 0.11); }
/* 分支弹层的外壳（定位 / 关闭 / 进退场）交给 UiPopover，这里只管里面的行 */
.pg-bm-title { padding: 4px 8px 6px; color: var(--txt-dim); font-size: 11px; }
.pg-bm-row { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 8px; border-radius: 6px; color: var(--txt); text-align: left; }
.pg-bm-row:hover { background: rgba(var(--w-rgb), 0.07); }
.pg-bm-row.on { color: var(--accent); }
.pg-bm-dot { width: 12px; }
.pg-bm-new { display: flex; gap: 6px; padding: 8px 4px 2px; border-top: 1px solid var(--line); margin-top: 4px; }
.pg-bm-new input { flex: 1; min-width: 0; height: 28px; padding: 0 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--txt); font-size: 12px; }
.pg-bm-new button { height: 28px; padding: 0 10px; border-radius: 6px; background: var(--accent); color: var(--accent-text); font-weight: 500; }
.pg-bm-new button:disabled { opacity: .4; cursor: default; }
.pg-msg { width: 100%; resize: vertical; min-height: 46px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--txt); font: inherit; line-height: 1.5; }
.pg-msg:focus { outline: none; border-color: var(--accent); }
.pg-actions { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
.pg-count { color: var(--txt-dim); font-size: 11px; }
.pg-btn { margin-left: auto; height: 26px; padding: 0 14px; border-radius: 6px; font-size: 12px; font-weight: 500; }
.pg-btn.primary { background: var(--accent); color: var(--accent-text); }
.pg-btn:disabled { opacity: .4; cursor: default; }
.pg-scroll { flex: 1; min-height: 0; overflow-y: auto; }
.pg-sec-head { display: flex; align-items: center; justify-content: space-between; padding: 8px 12px 4px; color: var(--txt-dim); font-size: 11px; font-weight: 500; text-transform: uppercase; letter-spacing: .3px; }
.pg-sec-head button { font-size: 11px; color: var(--accent); }
.pg-none { padding: 12px; color: var(--txt-dim); line-height: 1.6; }
.pg-none.small { padding: 4px 12px 8px; font-size: 11px; }
.pg-none.err { color: var(--diff-del, #e06c75); }
.pg-hint { margin: 6px 0 0; font-size: 11px; }
.pg-row { display: flex; align-items: center; gap: 6px; min-height: 30px; padding: 2px 8px 2px 12px; }
.pg-row:hover { background: rgba(var(--w-rgb), 0.05); }
.pg-code { flex: none; width: 16px; font-size: 11px; font-weight: 600; color: #e5c07b; text-align: center; }
.pg-code.staged { color: #61afef; }
.pg-code.untracked { color: #98c379; }
.pg-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--txt); text-align: left; }
.pg-path:hover { color: var(--accent); text-decoration: underline; }
.pg-nums { flex: none; display: inline-flex; gap: 3px; font-size: 10px; }
.pg-nums i { font-style: normal; }
.pg-nums .a { color: var(--diff-add, #98c379); }
.pg-nums .d { color: var(--diff-del, #e06c75); }
.pg-log { flex: none; max-height: 180px; overflow-y: auto; border-bottom: 1px solid var(--line); }
.pg-log-row { display: flex; align-items: center; gap: 8px; padding: 5px 12px; font-size: 11px; }
.pg-log-row:hover { background: rgba(var(--w-rgb), 0.05); }
.pg-log-row code { color: var(--accent); }
.pg-log-sub { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--txt); }
.pg-log-date { color: var(--txt-dim); }
.pg-diff { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.pg-diff-head { flex: none; display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--line); }
.pg-diff-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.pg-tag { flex: none; padding: 2px 6px; border-radius: 4px; font-size: 10px; font-style: normal; color: #e5c07b; background: rgba(229,192,123,.12); }
.pg-tag.staged { color: #61afef; background: rgba(97,175,239,.12); }
.pg-diff-lines { flex: 1; min-height: 0; overflow: auto; font-family: var(--font-mono, monospace); font-size: 11px; line-height: 1.6; white-space: pre; }
.pg-dl { display: flex; }
.pg-dl-n { flex: none; width: 34px; padding-right: 6px; text-align: right; color: var(--txt-dim); opacity: .55; user-select: none; }
.pg-dl-t { flex: none; width: 14px; text-align: center; color: var(--txt-dim); user-select: none; }
.pg-dl-x { flex: 1; min-width: 0; }
.pg-dl.hunk { color: #61afef; background: rgba(97,175,239,.08); }
.pg-dl.add { background: rgba(152,195,121,.1); color: var(--diff-add-txt, #98c379); }
.pg-dl.add .pg-dl-t { color: var(--diff-add, #98c379); }
.pg-dl.del { background: rgba(224,108,117,.1); color: var(--diff-del-txt, #e06c75); }
.pg-dl.del .pg-dl-t { color: var(--diff-del, #e06c75); }
</style>
