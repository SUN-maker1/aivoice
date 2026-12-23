<script setup lang="ts">
import { t, lang } from '../lib/i18n'
import { reactive, ref, watch } from 'vue'
import { ui, toast } from '../lib/state'
import {
  closeKbSheet, loadKbDocs, loadKbFolders, addKbDoc, uploadKbFile, getKbDoc, delKbDoc,
  type KbDoc, type KbFolder,
} from '../lib/api'
import UiSheet from './ui/UiSheet.vue'
import UiChip from './ui/UiChip.vue'
import UiField from './ui/UiField.vue'
import UiInput from './ui/UiInput.vue'
import UiTextarea from './ui/UiTextarea.vue'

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
    toast(t('先输入分区名'))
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
  return lang.value === 'en' ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : `${d.getMonth() + 1}月${d.getDate()}日`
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
    const text = doc?.text || t('（读取失败）')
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
    toast(t('已删除'))
  } catch (e: any) {
    toast(e.message || t('删除失败'))
  }
  refresh()
}

async function saveAdd() {
  if (!addForm.text.trim()) {
    toast(t('先粘贴一些内容'))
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
      toast(t('已入库{trunc}：{n} 字', { trunc: j.truncated ? t('（超长已截断）') : '', n: String(j.chars ?? 0) }))
      addForm.title = ''
      addForm.text = ''
      addOpen.value = false
    } else {
      toast(j.error || t('保存失败'), 4200)
    }
  } catch (e: any) {
    toast(e.message || t('保存失败'), 4200)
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
        toast(t('{name} 超过 25MB', { name: f.name }))
        continue
      }
      const j = await uploadKbFile(f, targetFolder())
      if (j.ok) {
        okCount++
        toast(t('已入库：{title}（{n} 字）', { title: j.title || f.name, n: String(j.chars ?? 0) }))
      } else {
        toast(j.error || t('{name} 入库失败', { name: f.name }), 4600)
      }
    }
  } finally {
    uploading.value = false
    if (okCount) refresh()
  }
}

</script>

<template>
  <UiSheet id="kbSheet" :open="ui.kbSheet" :title="t('资料库')" @close="closeKbSheet">
      <UiField>
        <div class="row">
          <UiInput v-model="q" :placeholder="t('搜资料内容，如：预算 / 体检 / 老李')" autocapitalize="off" spellcheck="false" @keydown.enter="doSearch" />
          <button class="mini-btn" :disabled="loading" @click="doSearch">{{ loading ? '…' : t('搜索') }}</button>
        </div>
      </UiField>

      <UiField>
        <div class="kb-chips">
          <UiChip :active="folder === ''" @click="setFolder('')">{{ t('全部') }}</UiChip>
          <UiChip :active="folder === '-'" @click="setFolder('-')">{{ t('未分组') }}</UiChip>
          <UiChip v-for="f in chipList" :key="f.name" style="max-width: 100%" :active="folder === f.name" @click="setFolder(f.name)">
            {{ f.name }}<small v-if="f.n"> {{ f.n }}</small>
          </UiChip>
          <UiChip class="kb-add-chip" @click="newFolderMode = !newFolderMode">＋</UiChip>
        </div>
        <div v-if="newFolderMode" class="row" style="margin-top: 8px">
          <UiInput v-model="newFolder" :placeholder="t('新分区名，如：工作 / 健康 / 报销')" autocapitalize="off" spellcheck="false" @keydown.enter="createFolder" />
          <button class="mini-btn" @click="createFolder">{{ t('建好') }}</button>
        </div>
      </UiField>

      <UiField>
        <div class="row">
          <button class="mini-btn" :disabled="uploading" @click="fileInput?.click()">{{ uploading ? t('上传入库中…') : t('上传文件入库') }}</button>
          <button class="mini-btn" @click="addOpen = !addOpen">{{ addOpen ? t('收起') : t('粘贴文本入库') }}</button>
          <input ref="fileInput" type="file" multiple accept=".pdf,.docx,.xlsx,.xls,.txt,.md,.csv,.json,.log,.py,.js,.ts,.html,.css,.xml,text/*,application/pdf" style="display: none" @change="onFiles" />
        </div>
        <div v-if="addOpen" class="kb-add stack">
          <UiInput v-model="addForm.title" :placeholder="t('标题（可留空，自动用日期）')" autocapitalize="off" spellcheck="false" />
          <UiInput v-model="addForm.folder" list="kbFolderList" :placeholder="t('分区（可选）')" autocapitalize="off" spellcheck="false" />
          <datalist id="kbFolderList">
            <option v-for="f in folders" :key="f.name" :value="f.name" />
          </datalist>
          <UiTextarea v-model="addForm.text" rows="6" :placeholder="t('粘贴文字内容：笔记、导出的聊天记录、账单说明……')" />
          <div class="row">
            <button class="mini-btn" :disabled="adding" @click="saveAdd">{{ adding ? t('保存中…') : t('存入资料库') }}</button>
          </div>
        </div>
      </UiField>

      <UiField :label="searching ? t('搜索结果（{n}）', { n: String(docs.length) }) : t('资料（{n}）', { n: String(docs.length) })">
        <div v-for="d in docs" :key="d.id" class="kb-row" :class="{ open: viewing === d.id }">
          <div class="kb-line" @click="toggleView(d)">
            <span class="kb-title">{{ d.title }}</span>
            <span class="kb-meta">{{ t('{n} 字{trunc} · {date}', { n: String(d.chars), trunc: d.truncated ? t('·截') : '', date: fmtDate(d.ts) }) }}</span>
          </div>
          <div v-if="d.snip && viewing !== d.id" class="kb-snip">{{ d.snip }}</div>
          <pre v-if="viewing === d.id" class="kb-view">{{ viewLoading ? t('读取中…') : viewText }}</pre>
          <div class="kb-ops">
            <span class="kb-folder">{{ d.folder || t('未分组') }}</span>
            <button class="mini-btn danger" @click="del(d)">{{ confirmDel === d.id ? t('确认删除') : t('删除') }}</button>
          </div>
        </div>
        <div v-if="!docs.length && !loading" class="hint">
          {{ searching ? t('没搜到。换更短的关键词再试。') : t('还没有资料。') }}
        </div>
      </UiField>
  </UiSheet>
</template>

<style scoped>
.kb-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.kb-chips small {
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
  font-family: var(--font-mono);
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
