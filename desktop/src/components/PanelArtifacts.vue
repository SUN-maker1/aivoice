<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { activeConv, state, toast } from '../lib/state'
import { artifacts, kindLabel, removeArtifact, type Artifact, type ArtifactKind } from '../lib/artifacts'

/**
 * 右面板「产物」页：把本轮生成的计划 / 验收报告 / 截图证据 / 批注按任务归档。
 * 顶部按任务（对话）分组列出，点一个产物展开看正文与截图；「基于它追问」把它的
 * 内容塞回输入栏继续对话（和 ws_plan/胶囊同一套思路：产物不是死档案，是下轮上下文）。
 */
const props = defineProps<{
  request: { id: string; kind?: string; seq: number } | null
}>()

const selectedId = ref('')
const FILTERS = computed<{ k: ArtifactKind | 'all'; label: string }[]>(() => [
  { k: 'all', label: t('全部') },
  { k: 'plan', label: t('计划') },
  { k: 'report', label: t('报告') },
  { k: 'screenshot', label: t('截图') },
  { k: 'annotation', label: t('批注') },
])
const filter = ref<ArtifactKind | 'all'>('all')

const shown = computed(() => {
  const list = filter.value === 'all' ? artifacts : artifacts.filter((a) => a.kind === filter.value)
  return [...list].sort((a, b) => b.ts - a.ts)
})
/** 按任务分组（同一 convId 收一组；无对话的产物收在「独立产物」） */
const groups = computed(() => {
  const m = new Map<string, { task: string; items: Artifact[] }>()
  for (const a of shown.value) {
    const key = a.convId || '__free__'
    if (!m.has(key)) m.set(key, { task: a.task || t('独立产物'), items: [] })
    m.get(key)!.items.push(a)
  }
  return [...m.entries()].map(([id, g]) => ({ id, ...g }))
})
const current = computed(() => artifacts.find((a) => a.id === selectedId.value) || null)

function fmtTime(ts: number) {
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
function select(id: string) {
  selectedId.value = id
}
function jumpToConv(a: Artifact) {
  if (!a.convId) return
  if (state.convs.some((c) => c.id === a.convId)) {
    state.activeId = a.convId
    toast(t('已切到该任务'))
  } else toast(t('该对话已删除，产物保留'))
}
/** 基于产物继续追问：把正文/结论塞进输入栏（截图带过去作为附图），并切到对应对话 */
function continueWith(a: Artifact) {
  if (a.convId && state.convs.some((c) => c.id === a.convId)) state.activeId = a.convId
  const head = t('【基于产物《{title}》】', { title: a.title })
  const body = a.text ? `\n\n${a.text.slice(0, 1400)}` : a.image ? t('\n\n（见附图：截图证据）') : ''
  state.prefill = { text: head + body, seq: (state.prefill?.seq || 0) + 1 }
  if (a.image) state.pendingImages = [a.image]
  toast(t('已放进输入框，接着说要怎么改'))
}
function del(a: Artifact) {
  if (!window.confirm(t('删除产物《{title}》？对话不受影响。', { title: a.title }))) return
  removeArtifact(a.id)
  if (selectedId.value === a.id) selectedId.value = ''
}

watch(
  () => props.request?.seq,
  () => {
    const id = props.request?.id
    if (id && artifacts.some((a) => a.id === id)) {
      filter.value = 'all'
      selectedId.value = id
    }
  },
  { immediate: true },
)
onMounted(() => {
  if (!selectedId.value && shown.value.length) selectedId.value = shown.value[0].id
})
onUnmounted(() => { void activeConv })
</script>

<template>
  <div class="pa">
    <div v-if="!artifacts.length" class="pa-none">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6a2 2 0 0 1 2-2h8l6 6v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" /><path d="M14 4v6h6M8 14h8M8 17h5" /></svg>
      <b>{{ t('还没有归档产物') }}</b>
      <p>{{ t('批准一份计划、生成验收报告，或在预览截图上框选批注后，产物会自动收进这里，点开能看、能基于它继续追问。') }}</p>
    </div>

    <template v-else>
      <div class="pa-filter">
        <button v-for="f in FILTERS" :key="f.k" :class="{ on: filter === f.k }" @click="filter = f.k">{{ f.label }}</button>
      </div>
      <div class="pa-scroll">
        <div v-for="g in groups" :key="g.id" class="pa-grp">
          <div class="pa-grp-head">
            <span class="pa-grp-task" :title="g.task">{{ g.task }}</span>
            <span class="pa-grp-n">{{ g.items.length }}</span>
            <button v-if="g.id !== '__free__'" class="pa-grp-jump" :title="t('切到这个任务')" @click="jumpToConv(g.items[0])">↗</button>
          </div>
          <div class="pa-picks">
            <button v-for="a in g.items" :key="a.id" class="pa-pick" :class="{ on: a.id === selectedId }" :title="a.title" @click="select(a.id)">
              <span class="pa-kind" :class="'k-' + a.kind">{{ kindLabel(a.kind) }}</span>
              <span class="pa-pick-task">{{ a.title }}</span>
              <span v-if="a.image" class="pa-has-img" :title="t('带截图')">▣</span>
              <span class="pa-pick-time">{{ fmtTime(a.ts) }}</span>
            </button>
          </div>
        </div>
      </div>

      <div v-if="current" class="pa-detail">
        <div class="pa-title">
          <span class="pa-badge" :class="'k-' + current.kind">{{ kindLabel(current.kind) }}</span>
          <span class="pa-time">{{ fmtTime(current.ts) }}</span>
          <span class="pa-title-txt" :title="current.title">{{ current.title }}</span>
        </div>
        <div class="pa-actions">
          <button class="pa-act primary" @click="continueWith(current)">{{ t('基于它追问 →') }}</button>
          <button v-if="current.convId" class="pa-act" @click="jumpToConv(current)">{{ t('打开任务') }}</button>
          <button class="pa-act danger" @click="del(current)">{{ t('删除') }}</button>
        </div>
        <pre v-if="current.text" class="pa-pre">{{ current.text }}</pre>
        <img v-if="current.image" class="pa-img" :src="current.image" :alt="t('截图证据')" />
        <div v-if="!current.text && !current.image" class="pa-wait">{{ t('这条产物没有正文内容。') }}</div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.pa { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.pa-none { margin: auto; padding: 30px 20px; text-align: center; color: var(--txt-faint); }
.pa-none b { display: block; margin: 10px 0 6px; color: var(--txt-dim); font-size: 13px; }
.pa-none p { margin: 0; font-size: 12px; line-height: 1.7; }
.pa-filter { flex: none; display: flex; gap: 4px; padding: 9px 10px; border-bottom: 1px solid var(--line); }
.pa-filter button { padding: 4px 10px; border-radius: 7px; font-size: 11px; color: var(--txt-dim); background: transparent; cursor: pointer; }
.pa-filter button:hover { background: rgba(var(--w-rgb), 0.06); }
.pa-filter button.on { background: rgba(var(--accent-rgb), 0.14); color: var(--accent-text); }
.pa-scroll { flex: none; max-height: 42%; overflow-y: auto; padding: 6px 8px; }
.pa-grp { margin-bottom: 8px; }
.pa-grp-head { display: flex; align-items: center; gap: 6px; padding: 4px 4px 5px; font-size: 10.5px; color: var(--txt-faint); }
.pa-grp-task { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pa-grp-n { color: var(--txt-dim); }
.pa-grp-jump { border: 0; background: transparent; color: var(--txt-faint); cursor: pointer; font-size: 12px; }
.pa-grp-jump:hover { color: var(--accent); }
.pa-picks { display: flex; flex-direction: column; gap: 2px; }
.pa-pick { display: flex; align-items: center; gap: 7px; width: 100%; padding: 6px 8px; border: 1px solid transparent; border-radius: 7px; background: transparent; color: var(--txt-dim); font-size: 11.5px; text-align: left; cursor: pointer; }
.pa-pick:hover { background: rgba(var(--w-rgb), 0.06); }
.pa-pick.on { border-color: var(--line); background: rgba(var(--w-rgb), 0.1); color: var(--txt); }
.pa-kind { flex: none; padding: 1px 6px; border-radius: 5px; font-size: 10px; color: var(--txt-faint); background: rgba(var(--w-rgb), 0.08); }
.pa-kind.k-plan { color: #61afef; background: rgba(97, 175, 239, 0.14); }
.pa-kind.k-report { color: #98c379; background: rgba(152, 195, 121, 0.14); }
.pa-kind.k-annotation { color: #e5c07b; background: rgba(229, 192, 123, 0.14); }
.pa-pick-task { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pa-has-img { color: var(--txt-faint); }
.pa-pick-time { flex: none; font-size: 10px; color: var(--txt-faint); }
.pa-detail { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 9px; padding: 11px 12px 18px; border-top: 1px solid var(--line); overflow-y: auto; }
.pa-title { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; }
.pa-badge { padding: 2px 7px; border-radius: 8px; font-size: 10.5px; color: var(--txt-dim); background: rgba(var(--w-rgb), 0.08); }
.pa-badge.k-plan { color: #61afef; background: rgba(97, 175, 239, 0.14); }
.pa-badge.k-report { color: #98c379; background: rgba(152, 195, 121, 0.14); }
.pa-badge.k-annotation { color: #e5c07b; background: rgba(229, 192, 123, 0.14); }
.pa-time { font-size: 10.5px; color: var(--txt-faint); }
.pa-title-txt { flex: 1; min-width: 0; font-size: 12px; color: var(--txt); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pa-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.pa-act { padding: 4px 9px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: var(--txt-dim); font-size: 10.5px; cursor: pointer; }
.pa-act:hover { color: var(--txt); border-color: var(--txt-faint); }
.pa-act.primary { color: var(--accent-text); border-color: rgba(var(--accent-rgb), 0.4); background: rgba(var(--accent-rgb), 0.1); }
.pa-act.danger:hover { color: var(--diff-del); border-color: var(--diff-del); }
.pa-pre { margin: 0; padding: 9px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); font-family: var(--font-mono); font-size: 11.5px; line-height: 1.7; color: #cdd6e4; white-space: pre-wrap; word-break: break-word; user-select: text; }
.pa-img { width: 100%; border: 1px solid var(--line); border-radius: 8px; display: block; }
.pa-wait { font-size: 11.5px; color: var(--txt-faint); }
</style>
