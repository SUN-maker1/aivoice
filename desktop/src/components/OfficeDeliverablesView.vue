<script setup lang="ts">
import { computed, ref } from 'vue'
import type { DeliverableCard, OfficeCharacter } from '../lib/officeTypes'
import { plainSummaryLine } from '../lib/officeResultView'
import Icon from './Icon.vue'

const props = defineProps<{
  deliverables: DeliverableCard[]
  characters: OfficeCharacter[]
}>()

const emit = defineEmits<{
  openDeliverable: [payload: { taskId: string; index: number; name: string }]
  openTask: [taskId: string]
}>()

type KindFilter = 'all' | 'html' | 'doc' | 'code'
const kindFilter = ref<KindFilter>('all')
const query = ref('')

type FlatFile = {
  key: string
  taskId: string
  taskTitle: string
  charName: string
  finishedAt: number
  report: string
  index: number
  name: string
  kind: 'html' | 'doc' | 'code'
  badge: string
}

const allFiles = computed<FlatFile[]>(() => {
  const out: FlatFile[] = []
  for (const d of props.deliverables) {
    const charName = props.characters.find((c) => c.id === d.characterId)?.name || '成员'
    for (const it of (d.items || [])) {
      const rawName = String(it.name || (it as any).path || '')
      const low = rawName.toLowerCase()
      const isHtml = it.kind === 'html' || low.endsWith('.html') || low.endsWith('.htm')
      const isDoc = it.kind === 'report' || low.endsWith('.md') || low.endsWith('.markdown') || low.endsWith('.csv') || low.endsWith('.txt')
      const kind: FlatFile['kind'] = isHtml ? 'html' : isDoc ? 'doc' : 'code'
      out.push({
        key: `${d.taskId}_${it.index}_${rawName}`,
        taskId: d.taskId,
        taskTitle: d.title,
        charName,
        finishedAt: d.finishedAt,
        report: d.report || '',
        index: it.index,
        name: rawName,
        kind,
        badge: isHtml ? '网页' : isDoc ? (low.endsWith('.csv') ? '表格' : '文档') : (low.split('.').pop() || '文件').slice(0, 4).toUpperCase(),
      })
    }
  }
  return out.sort((a, b) => b.finishedAt - a.finishedAt)
})

const counts = computed(() => ({
  all: allFiles.value.length,
  html: allFiles.value.filter((f) => f.kind === 'html').length,
  doc: allFiles.value.filter((f) => f.kind === 'doc').length,
  code: allFiles.value.filter((f) => f.kind === 'code').length,
}))

const shownFiles = computed(() => {
  const q = query.value.trim().toLowerCase()
  return allFiles.value.filter((f) => {
    if (kindFilter.value !== 'all' && f.kind !== kindFilter.value) return false
    if (!q) return true
    return `${f.name} ${f.taskTitle} ${f.charName}`.toLowerCase().includes(q)
  })
})

function fmtTime(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const now = new Date()
  return d.toDateString() === now.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}
</script>

<template>
  <section class="odv-root">
    <header class="odv-toolbar">
      <div class="odv-filters">
        <button type="button" :class="{ on: kindFilter === 'all' }" @click="kindFilter = 'all'">全部 <em>{{ counts.all }}</em></button>
        <button type="button" :class="{ on: kindFilter === 'html' }" @click="kindFilter = 'html'">网页 HTML <em>{{ counts.html }}</em></button>
        <button type="button" :class="{ on: kindFilter === 'doc' }" @click="kindFilter = 'doc'">文档表格 <em>{{ counts.doc }}</em></button>
        <button type="button" :class="{ on: kindFilter === 'code' }" @click="kindFilter = 'code'">代码文件 <em>{{ counts.code }}</em></button>
      </div>
      <div class="odv-tools">
        <input v-model="query" type="text" class="odv-search" placeholder="搜索文件名或任务…" />
        <span class="odv-hint">点「预览」直接查看内容；清理旧记录请到「任务进度」</span>
      </div>
    </header>

    <div class="odv-scroll">
      <div v-if="shownFiles.length" class="odv-grid">
        <article v-for="f in shownFiles" :key="f.key" class="odv-card" :class="'k-' + f.kind" @click="emit('openDeliverable', { taskId: f.taskId, index: f.index, name: f.name })">
          <div class="odv-c1">
            <span class="odv-badge">{{ f.badge }}</span>
            <b class="odv-name" :title="f.name">{{ f.name }}</b>
          </div>
          <div class="odv-task" :title="f.taskTitle">
            <span>{{ f.taskTitle }}</span><em>{{ f.charName }} · {{ fmtTime(f.finishedAt) }}</em>
          </div>
          <p class="odv-sum" :title="plainSummaryLine(f.report, 110)">{{ plainSummaryLine(f.report, 58) || '交付成果文件' }}</p>
          <div class="odv-foot" @click.stop>
            <button type="button" class="odv-btn primary" @click="emit('openDeliverable', { taskId: f.taskId, index: f.index, name: f.name })">
              <Icon :name="f.kind === 'html' ? 'globe' : 'file'" :size="12" /> {{ f.kind === 'html' ? '实时预览' : '查看内容' }}
            </button>
            <button type="button" class="odv-btn" @click="emit('openTask', f.taskId)">所属任务</button>
          </div>
        </article>
      </div>
      <div v-else class="odv-empty">当前分类下还没有交付文件</div>
    </div>
  </section>
</template>

<style scoped>
.odv-root { flex: 1 1 auto; min-height: 0; min-width: 0; display: flex; flex-direction: column; background: var(--bg); color: var(--txt); overflow: hidden; }
.odv-toolbar { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); background: var(--bg-soft); }
.odv-filters { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.odv-filters button { border: 1px solid transparent; background: transparent; color: var(--txt-dim); font-size: 12px; padding: 5px 10px; border-radius: 8px; cursor: pointer; white-space: nowrap; transition: background .16s ease, color .16s ease, transform .12s ease; }
.odv-filters button em { font-style: normal; font-size: 11px; opacity: 0.75; margin-left: 2px; }
.odv-filters button:hover { background: var(--surface); color: var(--txt); }
.odv-filters button.on { background: rgba(var(--accent-rgb), 0.12); color: var(--accent); font-weight: 600; border-color: rgba(var(--accent-rgb), 0.28); }
.odv-tools { display: flex; align-items: center; gap: 10px; min-width: 0; }
.odv-search { width: 190px; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 12px; outline: none; }
.odv-search:focus { border-color: var(--accent); }
.odv-hint { font-size: 11px; color: var(--txt-dim); white-space: nowrap; }
.odv-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 14px 16px 24px; }
.odv-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(268px, 1fr)); gap: 12px; }
.odv-card { display: flex; flex-direction: column; min-width: 0; height: 138px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg-soft); padding: 12px 13px 10px; cursor: pointer; transition: transform .18s cubic-bezier(.2,.8,.2,1), border-color .18s ease, box-shadow .18s ease; }
.odv-card:hover { transform: translateY(-2px); border-color: rgba(var(--accent-rgb), 0.45); box-shadow: 0 8px 24px rgba(0,0,0,0.18); }
.odv-c1 { display: flex; align-items: center; gap: 8px; min-width: 0; }
.odv-badge { flex: none; font-size: 10.5px; font-weight: 700; padding: 2px 6px; border-radius: 5px; background: rgba(128,128,128,0.12); color: var(--txt-dim); }
.odv-card.k-html .odv-badge { background: rgba(16, 185, 129, 0.14); color: #10b981; }
.odv-card.k-doc .odv-badge { background: rgba(59, 130, 246, 0.13); color: #3b82f6; }
.odv-name { flex: 1 1 auto; min-width: 0; font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.odv-task { margin-top: 7px; display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; font-size: 11.5px; color: var(--txt-dim); }
.odv-task span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.odv-task em { flex: none; font-style: normal; font-size: 10.5px; white-space: nowrap; }
.odv-sum { margin: 6px 0 0; font-size: 11.5px; color: var(--txt-dim); line-height: 1.45; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.85; }
.odv-foot { margin-top: auto; display: flex; align-items: center; gap: 6px; }
.odv-btn { display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 7px; border: 1px solid var(--line); background: var(--surface); color: var(--txt); font-size: 11.5px; cursor: pointer; transition: background .15s ease, transform .12s ease, border-color .15s ease; }
.odv-btn:hover { border-color: var(--accent); }
.odv-btn:active { transform: scale(.95); }
.odv-btn.primary { background: rgba(var(--accent-rgb), 0.12); border-color: rgba(var(--accent-rgb), 0.3); color: var(--accent); font-weight: 600; }
.odv-empty { padding: 60px 0; text-align: center; color: var(--txt-dim); font-size: 13px; }
@container (max-width: 1050px) {
  .odv-hint { display: none; }
}
</style>
