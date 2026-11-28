<script setup lang="ts">
import { reactive, ref, watch } from 'vue'
import { ui, toast } from '../lib/state'
import {
  closeKbSheet, loadKbDocs, loadKbFolders, addKbDoc, uploadKbFile, getKbDoc, delKbDoc,
  type KbDoc, type KbFolder,
} from '../lib/api'
import { useSheetDrag } from '../lib/sheetDrag'

const q = ref('')
const docs = ref<KbDoc[]>([])
const folders = ref<KbFolder[]>([])
/** '' = 全部，'-' = 未分组，其它 = 具体分区 */
const folder = ref('')
const loading = ref(false)
const searching = ref(false)
const viewing = ref<number | null>(null)
const viewText = ref('')
const viewLoading = ref(false)
const textCache = new Map<number, string>()
const confirmDel = ref(0)
let confirmTimer: ReturnType<typeof setTimeout> | null = null
let searchTimer: ReturnType<typeof setTimeout> | null = null

const addOpen = ref(false)
const addForm = reactive({ title: '', folder: '', text: '' })
const adding = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
const newFolderMode = ref(false)
const newFolder = ref('')

/** 侧边栏选中的分区（新建未落库的也显示） */
const chipList = ref<KbFolder[]>([])
function syncChips() {
  const list = [...folders.value]
  const cur = folder.value
  if (cur && cur !== '-' && !list.some((f) => f.name === cur)) list.push({ name: cur, n: 0 })
  chipList.value = list
}

function targetFolder(): string {
  if (folder.value && folder.value !== '-') return folder.value
  return addForm.folder.trim() || ''
}

async function refresh() {
  loading.value = true
  if (q.value.trim()) searching.value = true
  try {
    const [ds, fs] = await Promise.all([loadKbDocs(q.value.trim(), folder.value), loadKbFolders()])
    docs.value = ds
    folders.value = fs
    syncChips()
  } finally {
    loading.value = false
  }
}

watch(
  () => ui.kbSheet,
  (open) => {
    if (open) refresh()
  },
)

function doSearch() {
  if (searchTimer) clearTimeout(searchTimer)
  searching.value = true
  refresh()
}

/** 搜索框防抖：输入停 350ms 自动搜 */
watch(q, () => {
  if (!ui.kbSheet) return
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    if (!q.value.trim() && searching.value) searching.value = false
    refresh()
  }, 350)
})

function setFolder(f: string) {
  folder.value = f
  refresh()
}

function createFolder() {
  const name = newFolder.value.trim()
  if (!name) {
    toast('先输入分区名')
    return
  }
  folder.value = name
  newFolder.value = ''
  newFolderMode.value = false
  syncChips()
  refresh()
}

function fmtDate(ts?: number) {
  if (!ts) return ''
  const d = new Date(ts * 1000)
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

async function toggleView(d: KbDoc) {
  if (viewing.value === d.id) {
    viewing.value = null
    return
  }
  viewing.value = d.id
  const cached = textCache.get(d.id)
  if (cached !== undefined) {
    viewText.value = cached
    return
  }
  viewLoading.value = true
  viewText.value = ''
  try {
    const doc = await getKbDoc(d.id)
    const text = doc?.text || '（读取失败）'
    textCache.set(d.id, text)
    if (viewing.value === d.id) viewText.value = text
  } finally {
    viewLoading.value = false
  }
}

async function del(d: KbDoc) {
  if (confirmDel.value !== d.id) {
    confirmDel.value = d.id
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => (confirmDel.value = 0), 3000)
    return
  }
  confirmDel.value = 0
  try {
    await delKbDoc(d.id)
    textCache.delete(d.id)
    if (viewing.value === d.id) viewing.value = null
    toast('已删除')
  } catch (e: any) {
    toast(e.message || '删除失败')
  }
  refresh()
}

async function saveAdd() {
  if (!addForm.text.trim()) {
    toast('先粘贴一些内容')
    return
  }
  adding.value = true
  try {
    const j = await addKbDoc({
      title: addForm.title.trim(),
      text: addForm.text,
      folder: addForm.folder.trim() || targetFolder(),
    })
    if (j.ok) {
      toast(`已入库${j.truncated ? '（超长已截断）' : ''}：${j.chars ?? 0} 字`)
      addForm.title = ''
      addForm.text = ''
      addOpen.value = false
    } else {
      toast(j.error || '保存失败', 4200)
    }
  } catch (e: any) {
    toast(e.message || '保存失败', 4200)
  } finally {
    adding.value = false
    refresh()
  }
}

async function onFiles(ev: Event) {
  const input = ev.target as HTMLInputElement
  const list = [...(input.files || [])]
  input.value = ''
  if (!list.length) return
  uploading.value = true
  let okCount = 0
  try {
    for (const f of list) {
      if (f.size > 25 * 1024 * 1024) {
        toast(f.name + ' 超过 25MB')
        continue
      }
      const j = await uploadKbFile(f, targetFolder())
      if (j.ok) {
        okCount++
        toast(`已入库：${j.title || f.name}（${j.chars ?? 0} 字）`)
      } else {
        toast(j.error || f.name + ' 入库失败', 4600)
      }
    }
  } finally {
    uploading.value = false
    if (okCount) refresh()
  }
}

function sheetEl() {
  return document.getElementById('kbSheet')
}
const { down: onHeadDown } = useSheetDrag(sheetEl, closeKbSheet)
</script>

<template>
  <div id="kbSheet" class="sheet" :class="{ open: ui.kbSheet }" :inert="!ui.kbSheet">
    <div class="sheet-head" @pointerdown="onHeadDown">
      <button class="icon-btn" aria-label="关闭" @click="closeKbSheet">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <h2>资料库</h2>
      <span style="width: 40px"></span>
    </div>

    <div class="sheet-body">
      <div class="field">
        <div class="row">
          <input v-model="q" type="text" placeholder="搜资料内容，如：预算 / 体检 / 老李" autocapitalize="off" spellcheck="false" @keydown.enter="doSearch" />
          <button class="mini-btn" :disabled="loading" @click="doSearch">{{ loading ? '…' : '搜索' }}</button>
        </div>
        <div class="hint">你的私人资料都存在这台电脑上（kb.db），不上传任何云端。检索走本地全文索引，中文关键词 3-8 个字最准。</div>
      </div>

      <div class="field">
        <div class="kb-chips">
          <button :class="{ on: folder === '' }" @click="setFolder('')">全部</button>
          <button :class="{ on: folder === '-' }" @click="setFolder('-')">未分组</button>
          <button v-for="f in chipList" :key="f.name" :class="{ on: folder === f.name }" @click="setFolder(f.name)">
            {{ f.name }}<small v-if="f.n"> {{ f.n }}</small>
          </button>
          <button class="kb-add-chip" @click="newFolderMode = !newFolderMode">＋</button>
        </div>
        <div v-if="newFolderMode" class="row" style="margin-top: 8px">
          <input v-model="newFolder" type="text" placeholder="新分区名，如：工作 / 健康 / 报销" autocapitalize="off" spellcheck="false" @keydown.enter="createFolder" />
          <button class="mini-btn" @click="createFolder">建好</button>
        </div>
      </div>

      <div class="field">
        <div class="row">
          <button class="mini-btn" :disabled="uploading" @click="fileInput?.click()">{{ uploading ? '上传入库中…' : '上传文件入库' }}</button>
          <button class="mini-btn" @click="addOpen = !addOpen">{{ addOpen ? '收起' : '粘贴文本入库' }}</button>
          <input ref="fileInput" type="file" multiple accept=".pdf,.docx,.xlsx,.xls,.txt,.md,.csv,.json,.log,.py,.js,.ts,.html,.css,.xml,text/*,application/pdf" style="display: none" @change="onFiles" />
        </div>
        <div class="hint">支持 pdf / word / 表格 / txt / md / csv 等，单个 ≤ 25MB；文件上传到你的电脑上解析入库，手机只是发指令。</div>
        <div v-if="addOpen" class="kb-add stack">
          <input v-model="addForm.title" type="text" placeholder="标题（可留空，自动用日期）" autocapitalize="off" spellcheck="false" />
          <input v-model="addForm.folder" type="text" list="kbFolderList" placeholder="分区（可选）" autocapitalize="off" spellcheck="false" />
          <datalist id="kbFolderList">
            <option v-for="f in folders" :key="f.name" :value="f.name" />
          </datalist>
          <textarea v-model="addForm.text" rows="6" placeholder="粘贴文字内容：笔记、导出的聊天记录、账单说明……"></textarea>
          <div class="row">
            <button class="mini-btn" :disabled="adding" @click="saveAdd">{{ adding ? '保存中…' : '存入资料库' }}</button>
          </div>
        </div>
      </div>

      <div class="field">
        <label>{{ searching ? `搜索结果（${docs.length}）` : `资料（${docs.length}）` }}</label>
        <div v-for="d in docs" :key="d.id" class="kb-row" :class="{ open: viewing === d.id }">
          <div class="kb-line" @click="toggleView(d)">
            <span class="kb-title">{{ d.title }}</span>
            <span class="kb-meta">{{ d.chars }} 字{{ d.truncated ? '·截' : '' }} · {{ fmtDate(d.ts) }}</span>
          </div>
          <div v-if="d.snip && viewing !== d.id" class="kb-snip">{{ d.snip }}</div>
          <pre v-if="viewing === d.id" class="kb-view">{{ viewLoading ? '读取中…' : viewText }}</pre>
          <div class="kb-ops">
            <span class="kb-folder">{{ d.folder || '未分组' }}</span>
            <button class="mini-btn danger" @click="del(d)">{{ confirmDel === d.id ? '确认删除' : '删除' }}</button>
          </div>
        </div>
        <div v-if="!docs.length && !loading" class="hint">
          {{ searching ? '没搜到。换更短的关键词（3 个字左右）再试，或检查是否在别的分区里。' : '还没有资料。点上面的「上传文件入库」或「粘贴文本入库」，把你的笔记、文档、聊天记录喂进来——这就是你的第二大脑。' }}
        </div>
        <div class="hint">用法：资料攒起来后，在聊天里打开「工具」开关，直接问“我资料里关于×××说了什么”。</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.kb-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.kb-chips button {
  padding: 5px 10px;
  border-radius: 10px;
  font-size: 12.5px;
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--txt-dim);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kb-chips button.on {
  background: var(--accent);
  color: #fff;
  border-color: transparent;
}
.kb-chips button small {
  opacity: 0.75;
  font-size: 11px;
}
.kb-add-chip {
  flex: none;
}
.kb-add {
  margin-top: 10px;
  padding: 10px;
  border-radius: 14px;
  background: var(--surface);
  border: 1px solid var(--line);
}
.stack > input,
.stack > textarea {
  margin-bottom: 8px;
}
.stack > .row {
  margin-top: 4px;
}
.kb-row {
  padding: 9px 0;
  border-bottom: 1px solid var(--line);
}
.kb-row:last-of-type {
  border-bottom: none;
}
.kb-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
}
.kb-title {
  font-size: 14px;
  color: var(--txt);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kb-meta {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.kb-snip {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--txt-dim);
  word-break: break-all;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.kb-view {
  margin-top: 8px;
  padding: 10px 11px;
  border-radius: 10px;
  background: var(--surface-2);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 300px;
  overflow-y: auto;
}
.kb-ops {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 6px;
}
.kb-folder {
  font-size: 11px;
  color: var(--txt-faint);
  background: var(--surface-2);
  border-radius: 8px;
  padding: 1px 7px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mini-btn.danger {
  color: #e5534b;
}
.mini-btn:disabled {
  opacity: 0.45;
}
</style>
