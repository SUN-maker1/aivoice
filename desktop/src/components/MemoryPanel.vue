<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, onMounted, ref } from 'vue'
import { activeConv, state, toast } from '../lib/state'
import {
  loadMemories, saveMemoryApi, updateMemoryApi, pinMemoryApi, deleteMemoryApi, migrateMemoriesApi,
  loadMemoryPipeline, runMemoryPipelineApi, postConfig,
  MEMORY_KINDS, type MemoryItem, type MemoryArtifact,
} from '../lib/api'
import UiIconButton from './ui/UiIconButton.vue'
import UiInput from './ui/UiInput.vue'
import UiTextarea from './ui/UiTextarea.vue'
import UiSelect from './ui/UiSelect.vue'
import UiSkeleton from './ui/UiSkeleton.vue'

/** 分层记忆管理：用户级（跨项目）+ 当前工作区的项目级。嵌在设置页「记忆」分区。 */

const scope = ref<'user' | 'project'>('user')
const items = ref<MemoryItem[]>([])
const loading = ref(false)
const keyword = ref('')
const formOpen = ref(false)
const editing = ref('')
const form = ref({ content: '', kind: 'note', tags: '', pinned: false })
const autoEnabled = ref(state.cfg.memory_auto === true)
const autoRunning = ref(false)
const autoBusy = ref(false)
const artifacts = ref<MemoryArtifact[]>([])
const artifact = computed(() => artifacts.value.find((a) => a.scope === scope.value && (scope.value === 'user' || a.scope_id === currentWs.value?.id)) || null)

const currentWs = computed(() => {
  const c = activeConv()
  return (c?.ws && state.workspaces.find((w) => w.id === c.ws)) || null
})

async function refresh() {
  loading.value = true
  try {
    const wsId = scope.value === 'project' ? (currentWs.value?.id || '') : ''
    items.value = await loadMemories(scope.value, wsId)
  } finally {
    loading.value = false
  }
}
async function refreshPipeline() {
  const status = await loadMemoryPipeline()
  autoEnabled.value = status.enabled
  autoRunning.value = status.running
  artifacts.value = status.artifacts || []
}
onMounted(() => { void refresh(); void refreshPipeline() })

async function toggleAuto() {
  autoBusy.value = true
  try {
    const next = !autoEnabled.value
    const r = await postConfig({ memory_auto: next })
    if (!r.ok) throw new Error(r.error || t('保存失败'))
    autoEnabled.value = next
    toast(next ? t('已开启空闲自动整理') : t('已关闭自动整理，手动记忆仍生效'))
  } catch (e: any) {
    toast(e?.message || t('保存失败'))
  } finally {
    autoBusy.value = false
  }
}

async function runNow() {
  autoBusy.value = true
  try {
    const r = await runMemoryPipelineApi()
    if (!r.ok) throw new Error(r.error || t('整理失败'))
    toast(t('整理完成：提取 {e} 个会话，合并 {c} 份记忆', { e: String(r.extracted || 0), c: String(r.consolidated || 0) }))
    await refreshPipeline()
  } catch (e: any) {
    toast(e?.message || t('整理失败'))
  } finally {
    autoBusy.value = false
  }
}

const filtered = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  if (!q) return items.value
  return items.value.filter(m => m.content.toLowerCase().includes(q) || m.tags.some(t => t.toLowerCase().includes(q)))
})

function openForm(m?: MemoryItem) {
  editing.value = m?.id || ''
  form.value = m
    ? { content: m.content, kind: m.kind, tags: m.tags.join(', '), pinned: m.pinned }
    : { content: '', kind: 'note', tags: '', pinned: false }
  formOpen.value = true
}

async function save() {
  const content = form.value.content.trim()
  if (!content) { toast(t('内容不能为空')); return }
  const tags = form.value.tags.split(/[,，]/).map(t => t.trim()).filter(Boolean)
  const wsId = scope.value === 'project' ? (currentWs.value?.id || '') : ''
  const r = editing.value
    ? await updateMemoryApi(editing.value, { content, kind: form.value.kind, tags, pinned: form.value.pinned })
    : await saveMemoryApi({ content, kind: form.value.kind, tags, pinned: form.value.pinned, scope: scope.value, scope_id: wsId })
  if (!r.ok) { toast((r as any).error || t('保存失败')); return }
  toast(t('记忆已保存'))
  formOpen.value = false
  await refresh()
}

async function pin(m: MemoryItem) {
  await pinMemoryApi(m.id)
  await refresh()
}
async function del(m: MemoryItem) {
  if (!window.confirm(t('删除这条记忆？'))) return
  await deleteMemoryApi(m.id)
  await refresh()
}
async function migrate() {
  const r = await migrateMemoriesApi()
  toast(t('迁移了 {n} 条旧记忆', { n: String(r.added || 0) }))
  await refresh()
}

function kindLabel(kind: string) {
  const k = MEMORY_KINDS.find((x) => x.id === kind)?.label
  return k ? t(k) : kind
}
function timeStr(ts: number) {
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? '' : `${d.getMonth() + 1}/${d.getDate()}`
}
</script>

<template>
  <div class="mp">
    <p class="mp-lead">{{ t('分层记忆：用户级跨所有项目生效，项目级只在当前工作区生效。AI 会在对话里自然遵循这些记忆，置顶的优先注入。') }}</p>

    <div class="mp-auto">
      <div class="mp-auto-head">
        <span>{{ autoEnabled ? t('自动整理已开启') : t('自动整理已关闭') }}<span v-if="autoRunning"> {{ t('· 正在整理…') }}</span></span>
        <div>
          <button class="mini-btn" :disabled="autoBusy" @click="toggleAuto">{{ autoEnabled ? t('关闭') : t('开启') }}</button>
          <button class="mini-btn" :disabled="autoBusy" @click="runNow">{{ t('立即整理') }}</button>
        </div>
      </div>
      <div v-if="artifact" class="mp-artifact">{{ artifact.memory_summary }}</div>
      <div v-else class="mp-hint">{{ t('空闲会话会提取偏好与已验证的项目知识，并按用户/项目分别合并；没有高信号内容时不会生成。') }}</div>
    </div>

    <div class="mp-toolbar">
      <div class="mp-tabs">
        <button :class="{ on: scope === 'user' }" @click="scope = 'user'; refresh()">{{ t('用户记忆') }}</button>
        <button :class="{ on: scope === 'project' }" @click="scope = 'project'; refresh()">{{ t('项目记忆') }}</button>
      </div>
      <div class="mp-actions">
        <UiInput v-model="keyword" class="mp-search" :placeholder="t('搜索记忆…')" />
        <button class="mini-btn" @click="migrate">{{ t('迁移旧记忆') }}</button>
        <button class="mini-btn primary" @click="openForm()">{{ t('+ 新增') }}</button>
      </div>
    </div>

    <div v-if="scope === 'project' && !currentWs" class="mp-hint">
      {{ t('当前对话未绑定工作区。项目记忆需要在绑定工作区的对话里才会生效。') }}
    </div>

    <div v-if="formOpen" class="mp-form">
      <UiTextarea v-model="form.content" rows="3" :placeholder="t('要记住的内容，一句话写清楚…')" style="--ui-textarea-min-h: 0" />
      <div class="mp-form-row">
        <UiSelect v-model="form.kind" style="padding-right: 26px">
          <option v-for="k in MEMORY_KINDS" :key="k.id" :value="k.id">{{ t(k.label) }}</option>
        </UiSelect>
        <UiInput v-model="form.tags" :placeholder="t('标签，逗号分隔（可选）')" />
        <label class="mp-check"><input type="checkbox" v-model="form.pinned" /> {{ t('置顶') }}</label>
        <button class="mini-btn primary" @click="save">{{ t('保存') }}</button>
        <button class="mini-btn" @click="formOpen = false">{{ t('取消') }}</button>
      </div>
    </div>

    <div v-if="loading" class="mp-empty"><UiSkeleton :lines="4" :widths="[95, 80, 88, 60]" /></div>
    <div v-else-if="!filtered.length" class="mp-empty">{{ scope === 'user' ? t('还没有用户记忆。') : t('还没有项目记忆。') }}</div>
    <div v-for="m in filtered" :key="m.id" class="mp-item" :class="{ pinned: m.pinned }">
      <div class="mp-item-main">
        <div class="mp-item-content">{{ m.content }}</div>
        <div class="mp-item-meta">
          <span class="mp-kind">{{ kindLabel(m.kind) }}</span>
          <span v-for="tag in m.tags" :key="tag" class="mp-tag">#{{ tag }}</span>
          <span class="mp-time">{{ timeStr(m.updated) }}</span>
          <span v-if="m.hits" class="mp-time">{{ t('引用 {n} 次', { n: String(m.hits) }) }}</span>
        </div>
      </div>
      <UiIconButton :active="m.pinned" :label="m.pinned ? t('取消置顶') : t('置顶')" @click="pin(m)">
        <span class="mp-pin-mark">◆</span>
      </UiIconButton>
      <button class="mini-btn" @click="openForm(m)">{{ t('编辑') }}</button>
      <button class="mini-btn danger" @click="del(m)">{{ t('删除') }}</button>
    </div>
  </div>
</template>

<style scoped>
.mp { display: flex; flex-direction: column; gap: 12px; }
.mp-lead { margin: 0; font-size: 12px; color: var(--txt-dim); line-height: 1.6; }
.mp-auto { padding: 10px 12px; border: 1px solid var(--line); border-radius: 9px; background: rgba(var(--w-rgb), .025); }
.mp-auto-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 12px; }
.mp-auto-head > div { display: flex; gap: 6px; }
.mp-artifact { margin-top: 8px; white-space: pre-wrap; font-size: 12px; line-height: 1.6; color: var(--txt-dim); max-height: 220px; overflow-y: auto; }
.mp-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.mp-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); }
.mp-tabs button { padding: 7px 12px; font-size: 12.5px; color: var(--txt-dim); border-bottom: 2px solid transparent; }
.mp-tabs button.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 500; }
.mp-actions { display: flex; gap: 6px; align-items: center; }
.mp-search { height: 28px; padding: 0 9px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--txt); font-size: 12px; width: 150px; }
.mp-hint { padding: 9px 12px; border-radius: 7px; background: rgba(var(--accent-rgb), .08); color: var(--txt-dim); font-size: 11.5px; }
.mp-form { padding: 12px; border: 1px solid var(--line); border-radius: 9px; background: rgba(var(--w-rgb), .03); }
.mp-form textarea { width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: 7px; background: var(--bg); color: var(--txt); font: inherit; font-size: 12.5px; resize: vertical; }
.mp-form-row { display: flex; gap: 8px; align-items: center; margin-top: 8px; flex-wrap: wrap; }
.mp-form-row select, .mp-form-row input:not([type=checkbox]) { height: 28px; padding: 0 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--txt); font-size: 12px; }
.mp-check { display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; color: var(--txt-dim); }
.mp-empty { padding: 24px; text-align: center; color: var(--txt-dim); font-size: 12px; }
.mp-item { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; }
.mp-item.pinned { border-color: rgba(var(--accent-rgb), .4); }
.mp-item-main { flex: 1; min-width: 0; }
.mp-item-content { font-size: 12.5px; color: var(--txt); line-height: 1.5; word-break: break-word; }
.mp-item-meta { display: flex; gap: 7px; align-items: center; margin-top: 5px; flex-wrap: wrap; }
.mp-kind { font-size: 10.5px; padding: 1px 6px; border-radius: 4px; background: rgba(var(--accent-rgb), .12); color: var(--accent); }
.mp-tag { font-size: 10.5px; color: var(--txt-dim); }
.mp-time { font-size: 10.5px; color: var(--txt-dim); }
/* 置顶按钮的选中态交给 UiIconButton 的 active */
.mp-pin-mark { font-size: 12px; }
</style>
