<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, ref, watch } from 'vue'
import { state, ui, toast, saveStore, activeConv, type Workspace } from '../lib/state'
import { closeWsSheet, createWorkspace, deleteWorkspace, listFs, loadWorkspaces, pickFolderNative } from '../lib/api'
import UiSheet from './ui/UiSheet.vue'
import { shell } from '../lib/shell'
import Icon from './Icon.vue'
import UiIconButton from './ui/UiIconButton.vue'

/* mode：list=工作区列表（新增 / 删除）；form=新建工作区；browse=浏览电脑文件夹 */
const mode = ref<'list' | 'form' | 'browse'>('list')
/* 新建工作区表单：名称 + 目录（目录从 browse 模式挑选后回填） */
const formName = ref('')
const formPath = ref('')
const formSaving = ref(false)

/* 删除确认：点行尾 × 先弹确认，确认后才真正移除（只解除登记，不动磁盘文件） */
const delTarget = ref<Workspace | null>(null)
const deleting = ref(false)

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
  mode.value = 'form'
  formName.value = ''
  formPath.value = ''
}

async function openPicker() {
  // 优先弹系统原生目录选择（Kimi Code 式）；纯浏览器没有桥才回退内置目录浏览
  const p = await pickFolderNative()
  if (p === undefined) {
    mode.value = 'browse'
    fsPath.value = ''
    fsEntries.value = []
    fsUp.value = null
    void loadFs('')
    return
  }
  if (p) {
    formPath.value = p
    // 默认名称 = 文件夹 basename
    if (!formName.value) {
      const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/)
      formName.value = parts[parts.length - 1] || ''
    }
  }
}

/* 目录行显示的短名（取最后一段），长路径放 title，界面紧凑 */
function dirBase(p: string) {
  const parts = String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || p
}

function pickFolder() {
  if (!fsPath.value) return
  formPath.value = fsPath.value
  // 默认名称 = 文件夹 basename
  if (!formName.value) {
    const parts = fsPath.value.replace(/[\\/]+$/, '').split(/[\\/]/)
    formName.value = parts[parts.length - 1] || ''
  }
  mode.value = 'form'
}

async function createProject() {
  if (!formPath.value || formSaving.value) return
  formSaving.value = true
  try {
    const w = await createWorkspace(formPath.value, formName.value || undefined)
    if (!w) return
    toast(t('已添加工作区「') + w.name + '」')
    formName.value = ''
    formPath.value = ''
    mode.value = 'list'
  } catch (e: any) {
    // 网络层失败（服务重启 / 连接断开）时 TypeError 的 message 只有 "Failed to fetch"，
    // 对用户没有任何信息量：换成能看懂的话，并顺手把工作区列表重新拉一遍。
    const raw = String(e?.message || '')
    if (/failed to fetch|networkerror|load failed/i.test(raw)) {
      toast(t('连接不上本地服务（可能正在重启），请稍后重试'))
      void loadWorkspaces()
    } else {
      toast(raw || t('创建失败'))
    }
  } finally {
    formSaving.value = false
  }
}

function openDir(e: { path: string; dir: boolean }) {
  if (e.dir) void loadFs(e.path)
}

/* ---------------- 删除工作区：× → 确认 → 删除 ---------------- */
function askDelete(w: Workspace) {
  delTarget.value = w
}

async function doDelete() {
  const w = delTarget.value
  if (!w || deleting.value) return
  deleting.value = true
  try {
    await deleteWorkspace(w.id)
    // 工作区没了，绑定它的对话回到普通对话列表，别在侧栏里凭空消失
    let changed = false
    for (const c of state.convs) {
      if (c.ws === w.id) {
        delete c.ws
        delete c.wsName
        changed = true
      }
    }
    if (changed) saveStore(true)
    delTarget.value = null
    toast(t('已删除工作区「') + w.name + t('」（电脑上的文件不受影响）'))
  } catch (e: any) {
    toast(e?.message || t('删除失败'))
  } finally {
    deleting.value = false
  }
}

function back() {
  if (mode.value === 'browse') {
    mode.value = 'form'
    return
  }
  // form（新建工作区）的取消 = 直接关面板
  closeWsSheet()
}

/* 打开面板：侧栏「＋」直达新建表单，其余入口都是列表（管理） */
watch(
  () => ui.wsSheet,
  (open) => {
    if (!open) return
    delTarget.value = null
    if ((ui as any).wsQuickAdd) {
      mode.value = 'form'
      formName.value = ''
      formPath.value = ''
      ;(ui as any).wsQuickAdd = false
    } else {
      mode.value = 'list'
    }
  },
)

</script>

<template>
  <UiSheet
    id="wsSheet"
    :open="ui.wsSheet"
    :class="{ 'with-sb': shell.sidebar }"
    :title="mode === 'browse' ? t('选择目录') : mode === 'form' ? t('新建工作区') : t('工作区')"
    :head-right="mode !== 'form'"
    bare
    @close="closeWsSheet"
  >
    <template #head-left>
      <UiIconButton :label="t('关闭')" @click="back">
        <svg v-if="mode === 'browse'" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M12 19l-7-7 7-7" /></svg>
        <svg v-else width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </UiIconButton>
    </template>

    <!-- 工作区列表：只做文件夹管理（新增 / 删除），不再展开二级内容 -->
    <div v-if="mode === 'list'" class="ws-body">
      <p class="ws-lead">
        {{ t('工作区 = 电脑上一个开放给 AI 的文件夹。点行尾 × 可移除，电脑上的文件不会被删除。') }}
      </p>

      <div v-if="!state.workspaces.length" class="ws-none">
        <b>{{ t('还没有工作区') }}</b>
        <p>{{ t('点下面的「新建工作区」，从电脑上挑一个文件夹（比如 D:\\firstone\\MB107FW），AI 就能直接帮你改里面的代码。') }}</p>
      </div>

      <div
        v-for="w in state.workspaces"
        :key="w.id"
        class="ws-card"
        :class="{ cur: currentWs === w.id }"
        :title="w.path"
      >
        <span class="ws-ico">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
        </span>
        <span class="ws-txt">
          <b>{{ w.name }}<i v-if="currentWs === w.id" class="ws-cur">{{ t('当前') }}</i></b>
          <small>{{ w.path }}</small>
        </span>
        <span v-if="w.exists === false" class="ws-missing">{{ t('文件夹不在了') }}</span>
        <span v-else class="ws-n">{{ w.n }} {{ t('个对话') }}</span>
        <button class="ws-x" :title="t('删除工作区「') + w.name + '」'" :aria-label="t('删除工作区「') + w.name + '」'" @click="askDelete(w)">
          <Icon name="close" :size="14" />
        </button>
      </div>

      <button class="ws-new" @click="startBrowse">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
        {{ t('新建工作区') }}
      </button>
    </div>

    <!-- 新建工作区：紧凑、左对齐、目录 chip -->
    <div v-else-if="mode === 'form'" class="ws-body pf-body">
      <div class="pf-field">
        <label>{{ t('工作区名称') }}</label>
        <input v-model="formName" class="pf-input" maxlength="30" :placeholder="t('输入名称')" />
      </div>
      <div class="pf-field">
        <div class="pf-field-top">
          <label>{{ t('工作区目录') }}</label>
          <div class="pf-dir-actions">
            <button class="pf-dir-link" @click="openPicker">{{ t('＋ 选择文件夹') }}</button>
          </div>
        </div>
        <div class="pf-dir-row" :class="{ empty: !formPath }">
          <template v-if="formPath">
            <svg class="pf-dir-ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
            <span class="pf-dir-name" :title="formPath">{{ formName || dirBase(formPath) }}</span>
            <span class="pf-dir-tag">{{ t('主目录') }}</span>
            <button class="pf-dir-del" :title="t('清除目录')" @click="formPath = ''">×</button>
          </template>
          <template v-else>
            <button class="pf-dir-add" @click="openPicker">{{ t('＋ 点击添加可读写文件夹') }}</button>
          </template>
        </div>
      </div>
      <div class="pf-foot">
        <button class="ws-btn" @click="back">{{ t('取消') }}</button>
        <button class="pf-create" :disabled="!formPath || formSaving" @click="createProject">{{ formSaving ? t('创建中…') : t('创建') }}</button>
      </div>
    </div>
    <!-- 浏览电脑文件夹，选一个设为工作区 -->
    <div v-else class="ws-body">
      <div class="fs-crumb">
        <button v-if="fsUp !== null" class="mini-btn" @click="loadFs(fsUp!)">{{ t('上一级') }}</button>
        <span class="fs-path">{{ fsPath || t('请选择入口') }}</span>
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
        <div v-if="fsLoading" class="fs-note">{{ t('读取中…') }}</div>
        <div v-else-if="!fsEntries.length && !fsErr" class="fs-note">{{ t('（空文件夹）') }}</div>
      </div>
      <div class="fs-foot">
        <button class="ws-btn" @click="mode = 'form'">{{ t('返回') }}</button>
        <button class="ws-btn primary" :disabled="!fsPath || fsLoading" @click="pickFolder">{{ t('选择此文件夹') }}</button>
      </div>
    </div>

    <!-- 删除确认：明确告知只解除登记，不动电脑上的文件 -->
    <div v-if="delTarget" class="ws-confirm" @click.self="delTarget = null">
      <div class="ws-confirm-box">
        <b>{{ t('删除工作区？') }}</b>
        <p>「{{ delTarget.name }}」{{ t('会从列表移除，电脑上的文件夹和文件都不会被删除。') }}</p>
        <div class="ws-confirm-act">
          <button class="ws-btn" @click="delTarget = null">{{ t('取消') }}</button>
          <button class="ws-btn danger" :disabled="deleting" @click="doDelete">{{ deleting ? t('删除中…') : t('删除') }}</button>
        </div>
      </div>
    </div>
  </UiSheet>
</template>

<style scoped>
/* 新建工作区表单（左对齐、紧凑、字段间距克制）；标题靠左由 UiSheet 的 headRight=false 控制 */
.pf-body { padding: 18px 26px calc(22px + var(--safe-b)); }
.pf-field { margin-bottom: 15px; }
.pf-field label {
  display: block;
  margin-bottom: 8px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--txt-dim);
}
.pf-field-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}
.pf-dir-actions { display: flex; gap: 14px; }
.pf-dir-link {
  font-size: 11.5px;
  color: var(--accent-text);
  background: none;
  border: none;
  cursor: pointer;
  padding: 0;
}
.pf-dir-link:hover { text-decoration: underline; }
.pf-input {
  width: 100%;
  height: 40px;
  padding: 0 12px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--txt);
  font-size: 13.5px;
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.pf-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px rgba(var(--accent-rgb), 0.15);
}
.pf-dir-row {
  display: flex;
  align-items: center;
  gap: 9px;
  height: 42px;
  padding: 0 12px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--surface-2);
}
.pf-dir-ico { flex: none; color: var(--txt-dim); }
.pf-dir-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  color: var(--txt);
}
.pf-dir-tag {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-dim);
  background: var(--surface-3);
  border: 1px solid var(--line);
  border-radius: 5px;
  padding: 2px 7px;
}
.pf-dir-del {
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  background: transparent;
  border: none;
  color: var(--txt-faint);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
}
.pf-dir-del:hover { color: var(--danger); background: rgba(var(--danger-rgb), 0.1); }
.pf-dir-row.empty { border-style: dashed; justify-content: flex-start; }
.pf-dir-add {
  font-size: 12.5px;
  color: var(--txt-faint);
  background: none;
  border: none;
  cursor: pointer;
  padding: 0;
}
.pf-dir-add:hover { color: var(--accent-text); }
.pf-foot {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 26px;
  padding-top: 16px;
  border-top: 1px solid var(--line);
}
/* 取消 / 创建 同一尺寸：固定等宽等高，不要一个胖一个瘦 */
.pf-foot .ws-btn,
.pf-foot .pf-create {
  width: 92px;
  min-width: 92px;
  height: 36px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
}
/* 主按钮：高对比实心，禁用时保留辨识度 */
.pf-create {
  border-radius: 9px;
  border: none;
  background: var(--txt);
  color: var(--bg);
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.15s;
}
.pf-create:hover:not(:disabled) { opacity: 0.85; }
.pf-create:disabled { opacity: 0.32; cursor: not-allowed; }

/* 有侧栏时居中于「内容区」而不是整个窗口：否则 560 宽的弹窗左边缘正好压在侧栏边上，
   视觉上像贴着左边（Kimi Code 的弹窗是相对内容区居中的） */
#wsSheet.with-sb {
  left: calc(50% + var(--sb-w, 0px) / 2);
  max-width: calc(100vw - var(--sb-w, 0px) - 32px);
}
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
.ws-none {
  border: 1.5px dashed var(--line);
  border-radius: 14px;
  padding: 22px 18px;
  text-align: center;
  color: var(--txt-faint);
}
.ws-none b {
  display: block;
  font-size: 13px;
  font-weight: 600;
  color: var(--txt-dim);
  margin-bottom: 6px;
}
.ws-none p {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.7;
}

/* 工作区行：图标 + 名称/路径 + 对话数 + 行尾 × */
.ws-card {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 10px 8px 10px 12px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  margin-bottom: 8px;
}
.ws-card.cur {
  border-color: rgba(var(--accent-rgb), 0.55);
}
.ws-ico {
  width: 32px;
  height: 32px;
  border-radius: 9px;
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
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ws-cur {
  margin-left: 7px;
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 10px;
  font-style: normal;
  font-weight: 500;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.12);
  vertical-align: 1px;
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
.ws-n {
  flex: none;
  font-size: 11.5px;
  color: var(--txt-faint);
}
.ws-missing {
  flex: none;
  font-size: 11.5px;
  color: #d9534f;
  font-style: normal;
}
.ws-x {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-dim);
  background: transparent;
  border: none;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.ws-x:hover {
  background: rgba(var(--danger-rgb), 0.12);
  color: var(--danger);
}

/* 删除确认浮层 */
.ws-confirm {
  position: absolute;
  inset: 0;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  border-radius: 16px;
  background: rgba(0, 0, 0, 0.42);
}
.ws-confirm-box {
  width: 100%;
  max-width: 340px;
  padding: 16px;
  border-radius: 14px;
  border: 1px solid var(--line);
  background: var(--surface);
  box-shadow: var(--shadow-pop);
}
.ws-confirm-box b {
  font-size: 14.5px;
  font-weight: 650;
  color: var(--txt);
}
.ws-confirm-box p {
  margin: 8px 0 0;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--txt-dim);
}
.ws-confirm-act {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}
.ws-confirm-act .ws-btn {
  height: 34px;
  padding: 0 16px;
}
.ws-btn.danger {
  background: var(--danger);
  border-color: transparent;
  color: #fff;
  font-weight: 600;
}
.ws-btn.danger:disabled {
  opacity: 0.6;
}

.ws-btn {
  height: 34px;
  padding: 0 16px;
  border-radius: 11px;
  background: var(--surface);
  border: 1px solid var(--line);
  font-size: 12.5px;
  color: var(--txt-dim);
  white-space: nowrap;
  cursor: pointer;
}
.ws-btn.primary {
  background: var(--accent);
  border-color: transparent;
  color: #fff;
  font-weight: 600;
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
  cursor: pointer;
}
.ws-new:active {
  background: var(--surface);
}
.ws-new:hover {
  border-color: rgba(var(--accent-rgb), 0.5);
  color: var(--accent-text);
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
