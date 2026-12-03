<script setup lang="ts">
import { computed, ref } from 'vue'
import { state, ui, toast, newConv, activeConv, saveStore, WS_PERM_OPTS, type Workspace, type WsPerm } from '../lib/state'
import {
  closeWsSheet,
  openCodeViewer,
  createWorkspace,
  deleteWorkspace,
  listFs,
  setWsPerm,
} from '../lib/api'
import { useSheetDrag } from '../lib/sheetDrag'
import { timeLabel as fmtTimeShort } from '../lib/time'
import { sendMessage } from '../lib/chat'

/* mode：list=一级工作区列表（展开二级对话）；browse=新建工作区（浏览电脑文件夹） */
const mode = ref<'list' | 'browse'>('list')
const expanded = ref('') // 当前展开的工作区 id
const confirmDel = ref('')
let confirmTimer: ReturnType<typeof setTimeout> | null = null

const currentWs = computed(() => activeConv()?.ws || '')

/* 浏览文件夹（新建工作区） */
const fsPath = ref('')
const fsEntries = ref<{ path: string; name: string; dir: boolean; size?: number }[]>([])
const fsUp = ref<string | null>(null)
const fsLoading = ref(false)
const fsErr = ref('')

async function loadFs(path: string) {
  fsLoading.value = true
  fsErr.value = ''
  try {
    const r = await listFs(path)
    fsPath.value = r.path
    fsUp.value = r.up
    fsEntries.value = r.entries
  } catch (e: any) {
    fsErr.value = e?.message || String(e)
  } finally {
    fsLoading.value = false
  }
}

function startBrowse() {
  mode.value = 'browse'
  fsPath.value = ''
  fsEntries.value = []
  fsUp.value = null
  void loadFs('')
}

function openDir(e: { path: string; dir: boolean }) {
  if (e.dir) void loadFs(e.path)
}

async function setWorkspace() {
  if (!fsPath.value) return
  try {
    const w = await createWorkspace(fsPath.value)
    if (!w) return
    toast('已把「' + w.name + '」设为工作区')
    mode.value = 'list'
    expanded.value = w.id
    // 仿 WorkBuddy：建好工作区直接开一个绑定它的对话
    newConv(undefined, w)
    closeWsSheet()
  } catch (e: any) {
    toast(e?.message || '创建失败')
  }
}

function toggleExpand(id: string) {
  expanded.value = expanded.value === id ? '' : id
}

function switchConv(id: string) {
  if (state.streaming) {
    toast('正在生成回答，稍后再切换')
    return
  }
  state.activeId = id
  closeWsSheet()
}

function newWsConv(w: Workspace) {
  newConv(undefined, w)
  closeWsSheet()
}

/* 把当前对话绑到这个工作区：老对话也能享受工作区读写（之前只有新建对话才有绑定） */
function bindCurrent(w: Workspace) {
  if (currentWs.value === w.id) return
  const c = activeConv()
  if (!c) {
    toast('没有当前对话，点「＋ 新建对话」先开一个')
    return
  }
  if (state.streaming) {
    toast('正在生成回答，稍后再切换')
    return
  }
  c.ws = w.id
  c.wsName = w.name
  saveStore()
  toast('当前对话已绑定「' + w.name + '」，AI 现在能读写这个文件夹')
  closeWsSheet()
}

function browseFiles(w: Workspace) {
  openCodeViewer(w.id, '', true)
}
/* 一键工程体检：把当前对话绑到该工作区（如需），关闭面板后直接发出体检指令 */
function healthCheck(w: Workspace) {
  if (state.streaming) {
    toast('正在生成回答，稍后再试')
    return
  }
  let c = activeConv()
  if (!c) {
    c = newConv(undefined, w)
  } else if (c.ws !== w.id) {
    c.ws = w.id
    c.wsName = w.name
    saveStore()
  }
  if (!c || c.ws !== w.id) {
    toast('工作区绑定失败，请重试')
    return
  }
  closeWsSheet()
  toast('开始体检「' + w.name + '」…')
  void sendMessage(
    '请对这个工作区做一次「工程体检」（只读检查，不要修改任何文件）：\n' +
      '1) 用 ws_list_dir 看根目录结构、读 README/依赖清单，两三句话概括这是个什么工程、怎么构建运行；\n' +
      '2) 找出构建/测试/自检命令，用 ws_run_command 实际跑一次（挑 60 秒内能完成的；没有就说明原因），耗时长的用 background=true 转后台再用 ws_task_output 查结果；\n' +
      '3) 用 ws_grep 抽查隐患：TODO/FIXME 密度、疑似硬编码的密钥或口令、明显可疑的代码；\n' +
      '4) 最后给一份简短报告：工程概况 / 体检结果（通过项、问题项）/ 建议的下一步。'
  )
}

function del(w: Workspace) {
  if (confirmDel.value !== w.id) {
    confirmDel.value = w.id
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => (confirmDel.value = ''), 3000)
    return
  }
  confirmDel.value = ''
  deleteWorkspace(w.id)
    .then(() => toast('已解除工作区（电脑上的文件不受影响）'))
    .catch((e) => toast(e?.message || '删除失败'))
}

/* 写入权限：跟工作区走，服务端持久化 */
async function setPerm(w: Workspace, v: WsPerm) {
  try {
    await setWsPerm(w.id, v)
    toast('「' + w.name + '」写入权限：' + (WS_PERM_OPTS.find((o) => o.v === v)?.n || v))
  } catch (e: any) {
    toast(e?.message || '设置失败')
  }
}

function convsOf(wsid: string) {
  return state.convs.filter((c) => c.ws === wsid).slice(0, 30)
}

function back() {
  if (mode.value === 'browse') {
    mode.value = 'list'
    return
  }
  closeWsSheet()
}

function sheetEl() {
  return document.getElementById('wsSheet')
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closeWsSheet)
</script>

<template>
  <div id="wsSheet" class="sheet" :class="{ open: ui.wsSheet }" :inert="!ui.wsSheet">
    <div class="sheet-head" @pointerdown="onHeadDown">
      <button class="icon-btn" aria-label="关闭" @click="back">
        <svg v-if="mode === 'browse'" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M12 19l-7-7 7-7" /></svg>
        <svg v-else width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <h2>{{ mode === 'browse' ? '选择电脑上的文件夹' : '工作区' }}</h2>
      <span style="width: 40px"></span>
    </div>

    <!-- 一级：工作区列表（展开后是二级：该工作区下的对话） -->
    <div v-if="mode === 'list'" class="ws-body">
      <p class="ws-lead">
        工作区 = 电脑上一个开放给 AI 的文件夹。绑定后 AI 可以读代码、改文件（写盘前都要你确认）。
      </p>

      <div v-for="w in state.workspaces" :key="w.id" class="ws-card" :class="{ cur: currentWs === w.id }">
        <button class="ws-row" @click="toggleExpand(w.id)">
          <span class="ws-ico">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
          </span>
          <span class="ws-txt">
            <b>{{ w.name }}</b>
            <small>{{ w.path }}</small>
          </span>
          <span class="ws-meta">
            <template v-if="w.exists === false"><i class="ws-missing">文件夹不在了</i></template>
            <template v-else>{{ w.n }} 个对话</template>
          </span>
          <svg class="ws-chev" :class="{ open: expanded === w.id }" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
        </button>

        <!-- 二级：该工作区下的对话 -->
        <div v-if="expanded === w.id" class="ws-conv-list">
          <button
            v-for="c in convsOf(w.id)"
            :key="c.id"
            class="ws-conv"
            :class="{ cur: c.id === state.activeId }"
            @click="switchConv(c.id)"
          >
            <span class="wc-dot" v-if="c.id === state.activeId"></span>
            <span class="wc-title">{{ c.title }}</span>
            <span class="wc-time">{{ fmtTimeShort(c.ts) }}</span>
          </button>
          <div v-if="!convsOf(w.id).length" class="ws-empty">还没有对话，点下面新建一个</div>

          <div class="ws-actions">
            <button class="ws-btn" :class="{ primary: currentWs !== w.id }" :disabled="currentWs === w.id" @click="bindCurrent(w)">{{ currentWs === w.id ? '✓ 当前对话' : '绑到当前对话' }}</button>
            <button class="ws-btn" @click="newWsConv(w)">＋ 新建对话</button>
            <button class="ws-btn" @click="browseFiles(w)">浏览文件</button>
            <button class="ws-btn check" @click="healthCheck(w)">🩺 工程体检</button>
            <button class="ws-btn danger" @click="del(w)">{{ confirmDel === w.id ? '确认解除' : '解除' }}</button>
          </div>

          <!-- 写入权限：默认（每次确认）/ 自动审核 / 完全访问 -->
          <div class="ws-perm">
            <span class="ws-perm-label">写入权限</span>
            <div class="ws-perm-seg">
              <button
                v-for="p in WS_PERM_OPTS"
                :key="p.v"
                class="ws-perm-btn"
                :class="{ on: (w.perm || 'ask') === p.v }"
                @click="setPerm(w, p.v)"
              >{{ p.s }}</button>
            </div>
          </div>
        </div>
      </div>

      <button class="ws-new" @click="startBrowse">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
        新建工作区（选电脑上的文件夹）
      </button>
      <p class="ws-hint" v-if="!state.workspaces.length">还没有工作区。点上面新建，从电脑上挑一个文件夹（比如 D:\firstone\MB107FW），AI 就能直接帮你改里面的代码。</p>
    </div>

    <!-- 浏览电脑文件夹，选一个设为工作区 -->
    <div v-else class="ws-body">
      <div class="fs-crumb">
        <button v-if="fsUp !== null" class="mini-btn" @click="loadFs(fsUp!)">上一级</button>
        <span class="fs-path">{{ fsPath || '请选择入口' }}</span>
      </div>
      <div v-if="fsErr" class="fs-err">{{ fsErr }}</div>
      <div class="fs-list">
        <button
          v-for="e in fsEntries"
          :key="e.path"
          class="fs-row"
          :class="{ dir: e.dir }"
          @click="openDir(e)"
        >
          <svg v-if="e.dir" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
          <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /></svg>
          <span class="fs-name">{{ e.name }}</span>
          <span v-if="!e.dir && e.size != null" class="fs-size">{{ e.size }} B</span>
        </button>
        <div v-if="fsLoading" class="fs-note">读取中…</div>
        <div v-else-if="!fsEntries.length && !fsErr" class="fs-note">（空文件夹）</div>
      </div>
      <div class="fs-foot">
        <button class="ws-btn primary" :disabled="!fsPath || fsLoading" @click="setWorkspace">把当前文件夹设为工作区</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ws-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  padding: 14px 14px calc(20px + var(--safe-b));
}
.ws-lead {
  font-size: 12px;
  line-height: 1.6;
  color: var(--txt-faint);
  margin: 0 2px 12px;
}
.ws-card {
  border: 1px solid var(--line);
  border-radius: 15px;
  background: var(--surface);
  margin-bottom: 9px;
  overflow: hidden;
}
.ws-card.cur {
  border-color: rgba(var(--accent-rgb), 0.55);
}
.ws-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 12px 12px;
  text-align: left;
}
.ws-ico {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--surface-2);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-dim);
  flex: none;
}
.ws-txt {
  flex: 1;
  min-width: 0;
}
.ws-txt b {
  display: block;
  font-size: 14.5px;
  font-weight: 600;
  line-height: 1.3;
}
.ws-txt small {
  display: block;
  font-size: 11px;
  color: var(--txt-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl; /* 长路径从左边截断，保留最右边的目录名 */
  text-align: left;
}
.ws-meta {
  flex: none;
  font-size: 11.5px;
  color: var(--txt-faint);
}
.ws-missing {
  color: #d9534f;
  font-style: normal;
}
.ws-chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform 0.2s;
}
.ws-chev.open {
  transform: rotate(180deg);
}
.ws-conv-list {
  border-top: 1px solid var(--line);
  padding: 6px 8px 10px;
  background: var(--surface-2);
}
.ws-conv {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 8px;
  border-radius: 10px;
  text-align: left;
}
.ws-conv:active {
  background: rgba(var(--w-rgb), 0.06);
}
.ws-conv.cur {
  background: rgba(var(--accent-rgb), 0.12);
}
.wc-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  flex: none;
}
.wc-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13.5px;
}
.wc-time {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.ws-empty {
  font-size: 12px;
  color: var(--txt-faint);
  padding: 8px;
}
.ws-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 7px;
  padding: 6px 4px 0;
}
.ws-btn.check {
  grid-column: 1 / -1;
  height: 38px;
  border-color: rgba(var(--accent-rgb), 0.45);
  color: var(--accent);
  font-weight: 600;
}
.ws-perm {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 6px 0;
}
.ws-perm-label {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
.ws-perm-seg {
  flex: 1;
  display: flex;
  gap: 5px;
}
.ws-perm-btn {
  flex: 1;
  height: 28px;
  border-radius: 9px;
  background: var(--surface);
  border: 1px solid var(--line);
  font-size: 12px;
  color: var(--txt-dim);
  white-space: nowrap;
}
.ws-perm-btn.on {
  background: var(--accent);
  border-color: transparent;
  color: #fff;
  font-weight: 600;
}
.ws-btn {
  height: 34px;
  border-radius: 11px;
  background: var(--surface);
  border: 1px solid var(--line);
  font-size: 12.5px;
  color: var(--txt-dim);
  white-space: nowrap;
}
.ws-btn.primary {
  background: var(--accent);
  border-color: transparent;
  color: #fff;
  font-weight: 600;
}
.ws-btn.danger {
  color: #d9534f;
}
.ws-btn:disabled {
  opacity: 0.45;
}
.ws-new {
  width: 100%;
  height: 46px;
  margin-top: 4px;
  border-radius: 14px;
  border: 1.5px dashed var(--line);
  background: transparent;
  color: var(--txt-dim);
  font-size: 13.5px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}
.ws-new:active {
  background: var(--surface);
}
.ws-hint {
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--txt-faint);
  margin: 10px 4px 0;
}

/* 文件夹浏览 */
.fs-crumb {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-bottom: 10px;
}
.fs-path {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
  color: var(--txt-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
}
.fs-err {
  font-size: 12px;
  color: #d9534f;
  padding: 6px 2px;
}
.fs-list {
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  overflow-y: auto;
  max-height: 46vh;
  -webkit-overflow-scrolling: touch;
}
.fs-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  text-align: left;
  border-bottom: 1px solid var(--line);
}
.fs-row:last-child {
  border-bottom: none;
}
.fs-row:active {
  background: rgba(var(--w-rgb), 0.06);
}
.fs-row.dir {
  color: var(--txt);
  font-weight: 500;
}
.fs-row svg {
  flex: none;
  color: var(--txt-faint);
}
.fs-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13.5px;
}
.fs-size {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-faint);
}
.fs-note {
  padding: 14px;
  font-size: 12px;
  color: var(--txt-faint);
  text-align: center;
}
.fs-foot {
  position: sticky;
  bottom: 0;
  padding-top: 12px;
}
.fs-foot .ws-btn {
  height: 44px;
  font-size: 14px;
  width: 100%;
}
</style>
