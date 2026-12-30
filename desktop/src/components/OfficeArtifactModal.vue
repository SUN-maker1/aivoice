<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { OfficeResultItem } from '../lib/officeTypes'
import { fetchOfficeTaskResult, fetchOfficeTaskResultContent, revealOfficePath } from '../lib/officeApi'
import { previewUrl } from '../lib/api'
import { mdToHtml } from '../lib/md'
import { buildWorkspacePreviewPath, parseCsvRows, pickBestResultItem, prettyCodeText } from '../lib/officeResultView'
import { toast } from '../lib/state'
import Icon from './Icon.vue'

const props = defineProps<{ taskId: string; index: number; name: string }>()
const emit = defineEmits<{ close: [] }>()

const items = ref<OfficeResultItem[]>([])
const activeKey = ref('')
const loadingList = ref(true)
const loadingContent = ref(false)
const err = ref('')
const content = ref('')
const fileName = ref(props.name || '成果文件')
const relPath = ref('')
const wsId = ref('')
const mode = ref<'preview' | 'text'>('preview')
const revealBusy = ref(false)

const activeItem = computed(() => items.value.find((it) => it.key === activeKey.value) || null)
const kind = computed(() => activeItem.value?.kind || 'report')
const isHtml = computed(() => kind.value === 'html')
const isCsv = computed(() => kind.value === 'csv')
const isMd = computed(() => kind.value === 'md' || kind.value === 'report')
const isCode = computed(() => kind.value === 'code')
const htmlFrameSrc = computed(() => {
  if (!isHtml.value || !relPath.value || !wsId.value) return ''
  return previewUrl(buildWorkspacePreviewPath(wsId.value, relPath.value))
})

const mdHtml = computed(() => {
  if (!isMd.value || mode.value !== 'preview') return ''
  try { return mdToHtml(content.value) } catch { return '' }
})
const csvAll = computed(() => (isCsv.value && mode.value === 'preview' ? parseCsvRows(content.value, 500) : []))
const csvHeader = computed(() => csvAll.value[0] || [])
const csvBody = computed(() => csvAll.value.slice(1, 401))
const rawDisplay = computed(() => (isCode.value && mode.value === 'preview' ? prettyCodeText(content.value, fileName.value) : content.value))

const toggleLabels = computed(() => {
  if (isHtml.value) return ['实时预览', '源代码']
  if (isCsv.value) return ['表格预览', '原始文本']
  return ['阅读模式', '纯文本']
})

async function loadContent(key: string) {
  activeKey.value = key
  loadingContent.value = true
  err.value = ''
  try {
    const r = await fetchOfficeTaskResultContent(props.taskId, key)
    content.value = r.content || ''
    fileName.value = r.name || fileName.value
    relPath.value = (r as any).relPath ?? r.path ?? ''
    wsId.value = (r as any).wsId || wsId.value || ''
    mode.value = 'preview'
  } catch (e: any) {
    err.value = e?.message || '读取成果失败'
  } finally {
    loadingContent.value = false
  }
}

function selectItem(it: OfficeResultItem) {
  if (it.key === activeKey.value && content.value) return
  void loadContent(it.key)
}

onMounted(async () => {
  window.addEventListener('keydown', onKey)
  try {
    const r = await fetchOfficeTaskResult(props.taskId)
    items.value = r.items || []
    wsId.value = r.wsId || ''
    let target: OfficeResultItem | null = null
    if (props.index >= 0) target = items.value.find((it) => it.source === 'deliverable' && it.index === props.index) || null
    if (!target && props.name) target = items.value.find((it) => it.name === props.name) || null
    if (!target) target = pickBestResultItem(items.value)
    if (target) await loadContent(target.key)
    else { err.value = '这个任务还没有可预览的文件'; loadingContent.value = false }
  } catch (e: any) {
    err.value = e?.message || '加载成果列表失败'
  } finally {
    loadingList.value = false
  }
})

onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') emit('close')
}

function fileIcon(it: OfficeResultItem): string {
  if (it.kind === 'html') return 'globe'
  if (it.kind === 'csv') return 'layers'
  return 'file'
}

function download() {
  const mime = isHtml.value ? 'text/html;charset=utf-8' : isCsv.value ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8'
  const blob = new Blob([content.value], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName.value || 'deliverable.txt'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 3000)
}

async function copyText() {
  try { await navigator.clipboard.writeText(content.value); toast('已复制全文', { kind: 'success' }) } catch { toast('复制失败', { kind: 'error' }) }
}

async function reveal(openDir: boolean) {
  if (!wsId.value || revealBusy.value) return
  revealBusy.value = true
  try {
    await revealOfficePath(wsId.value, openDir ? '' : (relPath.value || ''))
    toast(openDir ? '已在资源管理器中打开目录' : '已在资源管理器中定位该文件', { kind: 'success' })
  } catch (e: any) { toast(e?.message || '打开文件夹失败', { kind: 'error' }) } finally { revealBusy.value = false }
}
</script>

<template>
  <Teleport to="body">
  <div class="oam-mask" @mousedown.self="emit('close')">
    <div class="oam-card">
      <header class="oam-head">
        <div class="oam-title">
          <Icon :name="isHtml ? 'globe' : 'file'" :size="17" />
          <div><b>{{ fileName }}</b><small v-if="relPath">{{ relPath }}</small></div>
        </div>
        <div class="oam-actions">
          <button v-if="wsId" class="oam-btn" :disabled="revealBusy" title="在系统文件管理器中打开该文件所在位置" @click="reveal(false)">在文件夹中显示</button>
          <button class="oam-btn" title="复制当前文件全部文本" @click="copyText">复制</button>
          <button class="oam-btn primary" @click="download"><Icon name="download" :size="13" /> 下载</button>
          <button class="oam-x" title="关闭" @click="emit('close')"><Icon name="close" :size="15" /></button>
        </div>
      </header>

      <div class="oam-toolbar">
        <div class="oam-file-tabs">
          <button
            v-for="it in items"
            :key="it.key"
            class="oam-ftab"
            :class="{ on: it.key === activeKey, html: it.kind === 'html' }"
            :title="it.name"
            @click="selectItem(it)"
          >
            <Icon :name="fileIcon(it)" :size="12" /> <span>{{ it.name }}</span>
          </button>
        </div>
        <div class="oam-view-tools">
          <button v-if="wsId" class="oam-mini-btn" title="打开任务所在工作目录" @click="reveal(true)">打开目录</button>
          <template v-if="isHtml || isCsv || isMd">
            <button class="oam-mini-btn" :class="{ on: mode === 'preview' }" @click="mode = 'preview'">{{ toggleLabels[0] }}</button>
            <button class="oam-mini-btn" :class="{ on: mode === 'text' }" @click="mode = 'text'">{{ toggleLabels[1] }}</button>
          </template>
        </div>
      </div>

      <div class="oam-body">
        <div v-if="loadingList" class="oam-tip">正在整理本次任务的产出文件…</div>
        <div v-else-if="err" class="oam-tip err">{{ err }}</div>
        <div v-else-if="loadingContent" class="oam-tip">正在读取文件内容…</div>
        <iframe
          v-else-if="isHtml && mode === 'preview'"
          :key="activeKey"
          class="oam-frame"
          :src="htmlFrameSrc || undefined"
          :srcdoc="htmlFrameSrc ? undefined : content"
          :sandbox="htmlFrameSrc ? 'allow-scripts allow-forms allow-modals allow-popups allow-same-origin' : 'allow-scripts allow-forms allow-modals'"
        />
        <template v-else-if="isCsv && mode === 'preview'">
          <div class="oam-csv-meta">数据表格 · 共 {{ Math.max(0, csvAll.length - 1) }} 行数据（可直接拖选复制单元格）</div>
          <div class="oam-csv-wrap">
            <table class="oam-csv-table">
              <thead><tr><th v-for="(h, i) in csvHeader" :key="i">{{ h || `列 ${i + 1}` }}</th></tr></thead>
              <tbody>
                <tr v-for="(row, ri) in csvBody" :key="ri">
                  <td v-for="(cell, ci) in row" :key="ci">{{ cell }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
        <div v-else-if="isMd && mode === 'preview'" class="oam-md md" v-html="mdHtml" />
        <pre v-else class="oam-pre">{{ rawDisplay }}</pre>
      </div>
    </div>
  </div>
  </Teleport>
</template>

<style scoped>
.oam-mask {
  position: fixed; inset: 0; z-index: 3100;
  display: flex; align-items: center; justify-content: center;
  background: rgba(8, 10, 20, 0.68);
}
.oam-card {
  width: min(1120px, 94vw); height: min(820px, 90vh);
  display: flex; flex-direction: column;
  border-radius: 18px; overflow: hidden;
  background: var(--bg); border: 1px solid var(--line);
  box-shadow: 0 28px 80px rgba(0, 0, 0, 0.45);
  color: var(--txt);
}
.oam-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 16px 10px; flex: none; min-width: 0; }
.oam-title { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }
.oam-title > div { min-width: 0; }
.oam-title b { display: block; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oam-title small { display: block; font-size: 10.5px; color: var(--txt-dim); max-width: 420px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 2px; }
.oam-actions { display: flex; align-items: center; gap: 6px; flex: none; flex-wrap: wrap; justify-content: flex-end; }
.oam-btn {
  display: inline-flex; align-items: center; gap: 5px; padding: 6px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; cursor: pointer;
  white-space: nowrap; flex: none;
}
.oam-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.oam-x { width: 30px; height: 30px; border-radius: 8px; border: none; background: transparent; color: var(--txt-dim); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; flex: none; }
.oam-x:hover { background: var(--surface); color: var(--txt); }

.oam-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 14px 9px; border-bottom: 1px solid var(--line); flex: none; min-width: 0; }
.oam-file-tabs { display: flex; align-items: center; gap: 5px; overflow-x: auto; min-width: 0; scrollbar-width: thin; padding-bottom: 2px; }
.oam-ftab {
  display: inline-flex; align-items: center; gap: 5px; padding: 5px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--txt-dim); font-size: 11px; cursor: pointer;
  white-space: nowrap; flex: none; max-width: 240px;
}
.oam-ftab span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oam-ftab.on { border-color: var(--accent); color: var(--txt); background: rgba(var(--accent-rgb), 0.12); font-weight: 600; }
.oam-ftab.html:not(.on) { color: #3fa67c; border-color: rgba(77, 182, 163, 0.35); }
.oam-view-tools { display: flex; align-items: center; gap: 4px; flex: none; }
.oam-mini-btn { padding: 4px 9px; border-radius: 7px; border: 1px solid transparent; background: transparent; color: var(--txt-dim); font-size: 11px; cursor: pointer; white-space: nowrap; flex: none; }
.oam-mini-btn.on { background: var(--surface-2); color: var(--txt); border-color: var(--line); font-weight: 600; }
.oam-mini-btn:hover { color: var(--txt); }

.oam-body { flex: 1; min-height: 0; overflow: auto; position: relative; background: var(--bg); user-select: text; cursor: auto; }
.oam-tip { padding: 50px 20px; text-align: center; color: var(--txt-dim); font-size: 13px; }
.oam-tip.err { color: #e76f51; }
.oam-frame { width: 100%; height: 100%; border: none; background: #fff; user-select: none; }
.oam-md { padding: 22px 34px 36px; max-width: 920px; margin: 0 auto; line-height: 1.7; user-select: text; }
.oam-pre { margin: 0; padding: 20px 26px; font-family: var(--font-mono); font-size: 12.5px; line-height: 1.65; white-space: pre-wrap; word-break: break-word; user-select: text; color: var(--txt); }
.oam-csv-meta { padding: 10px 16px 4px; font-size: 11.5px; color: var(--txt-dim); position: sticky; left: 0; }
.oam-csv-wrap { padding: 4px 14px 20px; overflow: auto; user-select: text; }
.oam-csv-table { border-collapse: collapse; font-size: 12px; min-width: 60%; background: var(--surface); user-select: text; }
.oam-csv-table th, .oam-csv-table td { border: 1px solid var(--line); padding: 7px 12px; text-align: left; max-width: 380px; word-break: break-word; user-select: text; }
.oam-csv-table th { background: var(--surface-2); font-weight: 700; position: sticky; top: 0; z-index: 1; }
.oam-csv-table tbody tr:nth-child(even) { background: rgba(var(--w-rgb, 127, 127, 127), 0.03); }
</style>
