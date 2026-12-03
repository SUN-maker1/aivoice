<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { state, ui, toast, newConv, activeConv, saveStore, WS_PERM_OPTS, type Workspace, type WsPerm } from '../lib/state'
import {
  closeWsSheet,
  openCodeViewer,
  createWorkspace,
  deleteWorkspace,
  listFs,
  pickFolderNative,
  setWsPerm,
  setWsGroup,
  setWsRules,
} from '../lib/api'
import { useSheetDrag } from '../lib/sheetDrag'
import { timeLabel as fmtTimeShort } from '../lib/time'
import { sendMessage } from '../lib/chat'

/* mode：list=一级工作区列表（展开二级对话）；browse=新建工作区（浏览电脑文件夹） */
const mode = ref<'list' | 'form' | 'browse'>('list')
/* 新建项目表单：名称 + 目录（目录从 browse 模式挑选后回填） */
const formName = ref('')
const formPath = ref('')
const formSaving = ref(false)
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
  // 新建项目表单（目录挑完再回来）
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
    toast('已创建「' + w.name + '」')
    mode.value = 'list'
    expanded.value = w.id
    newConv(undefined, w)
    closeWsSheet()
  } catch (e: any) {
    toast(e?.message || '创建失败')
  } finally {
    formSaving.value = false
  }
}

function openDir(e: { path: string; dir: boolean }) {
  if (e.dir) void loadFs(e.path)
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

/* 权限规则：allow/ask/deny，首条命中生效（Kimi Code 式）；改动即保存，失败才提示 */
function addRule(w: Workspace) {
  if (!w.rules) w.rules = []
  w.rules.push({ tool: '*', pattern: '', action: 'ask' })
}
function delRule(w: Workspace, i: number) {
  w.rules?.splice(i, 1)
  void saveRules(w)
}
async function saveRules(w: Workspace) {
  try {
    // 空白通配的行还没填完，不同步到服务端（本地保留编辑中状态）
    await setWsRules(w.id, (w.rules || []).filter((r) => r.pattern.trim()))
  } catch (e: any) {
    toast(e?.message || '规则保存失败')
  }
}

/* 分组：有名字的组在前按名排，未分组垫底 */
const grpFor = ref('')
const groupDraft = ref('')
const groupedWs = computed(() => {
  const map = new Map<string, Workspace[]>()
  for (const w of state.workspaces) {
    const k = (w.grp || '').trim()
    const arr = map.get(k)
    if (arr) arr.push(w)
    else map.set(k, [w])
  }
  const keys = [...map.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b, 'zh-CN')))
  return keys.map((k) => ({ gname: k, items: map.get(k)! }))
})

async function saveGrp(w: Workspace) {
  const g = groupDraft.value.trim()
  try {
    await setWsGroup(w.id, g)
    grpFor.value = ''
    toast(g ? '已归入「' + g + '」' : '已移出分组')
  } catch (e: any) {
    toast(e?.message || '设置失败')
  }
}

function convsOf(wsid: string) {
  return state.convs.filter((c) => c.ws === wsid).slice(0, 30)
}

function back() {
    if (mode.value === 'browse') {
      mode.value = 'form'
      return
    }
    // form（新建项目）的取消 = 直接关面板
    closeWsSheet()
  }

function sheetEl() {
/* 侧栏「＋」直达新建项目表单 */
watch(
  () => ui.wsSheet,
  (open) => {
    if (open && (ui as any).wsQuickAdd) {
      mode.value = 'form'
      formName.value = ''
      formPath.value = ''
      ;(ui as any).wsQuickAdd = false
    }
  },
)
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
      <h2>{{ mode === 'browse' ? '选择目录' : mode === 'form' ? '新建项目' : '工作区' }}</h2>
      <span style="width: 40px"></span>
    </div>

    <!-- 一级：工作区列表（展开后是二级：该工作区下的对话） -->
    <div v-if="mode === 'list'" class="ws-body">
      <p class="ws-lead">
        工作区 = 电脑上一个开放给 AI 的文件夹。绑定后 AI 可以读代码、改文件（写盘前都要你确认）。
      </p>

      <template v-for="grpRow in groupedWs" :key="grpRow.gname || '__none__'">
        <div v-if="grpRow.gname" class="ws-group-head">{{ grpRow.gname }} · {{ grpRow.items.length }}</div>
        <div v-for="w in grpRow.items" :key="w.id" class="ws-card" :class="{ cur: currentWs === w.id }">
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

          <!-- 权限规则（Kimi Code 式 allow/ask/deny）：按工具 + 路径/命令通配，首条命中生效，优先于权限档位 -->
          <div class="ws-rules">
            <div class="ws-rules-head">
              <span class="ws-perm-label">权限规则</span>
              <button class="ws-rule-add" @click="addRule(w)">＋ 添加</button>
            </div>
            <div v-for="(r, ri) in w.rules || []" :key="ri" class="ws-rule-row">
              <select v-model="r.tool" class="ws-rule-sel" @change="saveRules(w)">
                <option value="*">全部工具</option>
                <option value="ws_write_file">写入</option>
                <option value="ws_edit_file">编辑</option>
                <option value="ws_run_command">命令</option>
              </select>
              <input
                v-model="r.pattern"
                class="ws-rule-input"
                placeholder="路径/命令通配，如 src/** 或 npm *"
                @keyup.enter="saveRules(w)"
                @blur="saveRules(w)"
              />
              <select v-model="r.action" class="ws-rule-sel act" @change="saveRules(w)">
                <option value="allow">允许</option>
                <option value="ask">询问</option>
                <option value="deny">拒绝</option>
              </select>
              <button class="ws-rule-del" title="删除规则" @click="delRule(w, ri)">×</button>
            </div>
            <p v-if="!(w.rules || []).length" class="ws-rules-empty">没有规则时按上面的档位执行；规则首条命中生效，优先于档位。</p>
          </div>

          <!-- 分组：归到自定义分组，列表按分组小标题折叠展示 -->
          <div class="ws-grp-row">
            <button class="ws-btn" @click="grpFor = grpFor === w.id ? '' : w.id; groupDraft = w.grp || ''">分组{{ w.grp ? '：' + w.grp : '' }}</button>
            <template v-if="grpFor === w.id">
              <input v-model="groupDraft" class="ws-grp-input" maxlength="20" placeholder="分组名（留空 = 不分组）" @keyup.enter="saveGrp(w)" />
              <button class="ws-btn primary" @click="saveGrp(w)">保存</button>
            </template>
          </div>
        </div>
      </div>
      </template>

      <button class="ws-new" @click="startBrowse">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
        新建项目
      </button>
      <p class="ws-hint" v-if="!state.workspaces.length">还没有工作区。点上面新建，从电脑上挑一个文件夹（比如 D:\firstone\MB107FW），AI 就能直接帮你改里面的代码。</p>
    </div>

    <!-- 新建项目：Kimi Code 式表单（名称 + 目录拾取） -->
    <div v-else-if="mode === 'form'" class="ws-body">
      <div class="pf-field">
        <label>项目所在主机</label>
        <div class="pf-host">本机</div>
      </div>
      <div class="pf-field">
        <label>项目名称</label>
        <input v-model="formName" class="pf-input" maxlength="30" placeholder="输入名称" />
      </div>
      <div class="pf-field">
        <label>项目目录</label>
        <button class="pf-pick" :class="{ filled: formPath }" @click="openPicker">
          <template v-if="formPath">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
            <span class="pf-path">{{ formPath }}</span>
            <span class="pf-change">更换</span>
          </template>
          <template v-else>
            <span class="pf-plus">＋</span>
            <span>点击添加可读写文件夹</span>
          </template>
        </button>
      </div>
      <div class="pf-foot">
        <button class="ws-btn" @click="back">取消</button>
        <button class="ws-btn primary" :disabled="!formPath || formSaving" @click="createProject">{{ formSaving ? '创建中…' : '创建' }}</button>
      </div>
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
        <button class="ws-btn" @click="mode = 'form'">返回</button>
        <button class="ws-btn primary" :disabled="!fsPath || fsLoading" @click="pickFolder">选择此文件夹</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 新建项目表单（Kimi Code 式） */
.pf-field {
  margin-bottom: 16px;
}
.pf-field label {
  display: block;
  margin-bottom: 7px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--txt);
}
.pf-host {
  height: 38px;
  display: flex;
  align-items: center;
  padding: 0 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--txt-dim);
  font-size: 13px;
}
.pf-input {
  width: 100%;
  height: 38px;
  padding: 0 12px;
  border-radius: 10px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--txt);
  font-size: 13.5px;
  outline: none;
}
.pf-input:focus {
  border-color: rgba(var(--accent-rgb), 0.6);
}
.pf-pick {
  width: 100%;
  min-height: 96px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 14px;
  border-radius: 12px;
  border: 1.5px dashed var(--border-strong);
  background: var(--surface);
  color: var(--txt-faint);
  font-size: 12.5px;
  transition: border-color 0.15s, color 0.15s;
}
.pf-pick:hover {
  border-color: rgba(var(--accent-rgb), 0.55);
  color: var(--txt-dim);
}
.pf-pick.filled {
  flex-direction: row;
  justify-content: flex-start;
  gap: 8px;
  color: var(--txt-dim);
  border-style: solid;
  border-color: var(--line);
}
.pf-pick .pf-plus {
  font-size: 20px;
  line-height: 1;
}
.pf-pick .pf-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
  font-family: var(--font-mono);
  font-size: 12px;
}
.pf-pick .pf-change {
  flex: none;
  font-size: 11.5px;
  color: var(--accent-text);
}
.pf-foot {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 22px;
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
.ws-group-head {
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--txt-faint);
  margin: 12px 2px 6px;
}
.ws-grp-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 12px 12px;
  flex-wrap: wrap;
}
.ws-grp-input {
  flex: 1;
  min-width: 0;
  height: 30px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--txt);
  font-size: 12.5px;
  padding: 0 10px;
  outline: none;
}

/* 权限规则编辑器（Kimi Code 式 allow/ask/deny） */
.ws-rules {
  padding: 8px 6px 0;
}
.ws-rules-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 5px;
}
.ws-rule-add {
  height: 22px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: 11px;
  color: var(--accent-text);
  background: rgba(var(--accent-rgb), 0.1);
  border: none;
  cursor: pointer;
}
.ws-rule-row {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-bottom: 5px;
}
.ws-rule-sel {
  flex: none;
  height: 26px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--txt-dim);
  font-size: 11.5px;
  padding: 0 4px;
  outline: none;
}
.ws-rule-sel.act {
  width: 62px;
}
.ws-rule-input {
  flex: 1;
  min-width: 0;
  height: 26px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--txt);
  font-size: 11.5px;
  font-family: var(--font-mono);
  padding: 0 8px;
  outline: none;
}
.ws-rule-del {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  color: var(--txt-faint);
  font-size: 13px;
  background: transparent;
  border: none;
  cursor: pointer;
}
.ws-rule-del:hover {
  color: var(--danger);
  background: rgba(var(--danger-rgb), 0.1);
}
.ws-rules-empty {
  margin: 2px 0 4px;
  font-size: 10.5px;
  color: var(--txt-faint);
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
