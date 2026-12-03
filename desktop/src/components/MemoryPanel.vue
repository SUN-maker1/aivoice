<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { activeConv, state, toast } from '../lib/state'
import {
  loadMemories, saveMemoryApi, updateMemoryApi, pinMemoryApi, deleteMemoryApi, migrateMemoriesApi,
  MEMORY_KINDS, type MemoryItem,
} from '../lib/api'

/** 分层记忆管理：用户级（跨项目）+ 当前工作区的项目级。嵌在设置页「记忆」分区。 */

const scope = ref<'user' | 'project'>('user')
const items = ref<MemoryItem[]>([])
const loading = ref(false)
const keyword = ref('')
const formOpen = ref(false)
const editing = ref('')
const form = ref({ content: '', kind: 'note', tags: '', pinned: false })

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
onMounted(refresh)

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
  if (!content) { toast('内容不能为空'); return }
  const tags = form.value.tags.split(/[,，]/).map(t => t.trim()).filter(Boolean)
  const wsId = scope.value === 'project' ? (currentWs.value?.id || '') : ''
  const r = editing.value
    ? await updateMemoryApi(editing.value, { content, kind: form.value.kind, tags, pinned: form.value.pinned })
    : await saveMemoryApi({ content, kind: form.value.kind, tags, pinned: form.value.pinned, scope: scope.value, scope_id: wsId })
  if (!r.ok) { toast((r as any).error || '保存失败'); return }
  toast('记忆已保存')
  formOpen.value = false
  await refresh()
}

async function pin(m: MemoryItem) {
  await pinMemoryApi(m.id)
  await refresh()
}
async function del(m: MemoryItem) {
  if (!window.confirm('删除这条记忆？')) return
  await deleteMemoryApi(m.id)
  await refresh()
}
async function migrate() {
  const r = await migrateMemoriesApi()
  toast(`迁移了 ${r.added || 0} 条旧记忆`)
  await refresh()
}

function kindLabel(kind: string) {
  return MEMORY_KINDS.find(k => k.id === kind)?.label || kind
}
function timeStr(ts: number) {
  const d = new Date(ts * 1000)
  return `${d.getMonth() + 1}/${d.getDate()}`
}
</script>

<template>
  <div class="mp">
    <p class="mp-lead">分层记忆：用户级跨所有项目生效，项目级只在当前工作区生效。AI 会在对话里自然遵循这些记忆，置顶的优先注入。</p>

    <div class="mp-toolbar">
      <div class="mp-tabs">
        <button :class="{ on: scope === 'user' }" @click="scope = 'user'; refresh()">用户记忆</button>
        <button :class="{ on: scope === 'project' }" @click="scope = 'project'; refresh()">项目记忆</button>
      </div>
      <div class="mp-actions">
        <input v-model="keyword" class="mp-search" placeholder="搜索记忆…" />
        <button class="mini-btn" @click="migrate">迁移旧记忆</button>
        <button class="mini-btn primary" @click="openForm()">+ 新增</button>
      </div>
    </div>

    <div v-if="scope === 'project' && !currentWs" class="mp-hint">
      当前对话未绑定工作区。项目记忆需要在绑定工作区的对话里才会生效。
    </div>

    <div v-if="formOpen" class="mp-form">
      <textarea v-model="form.content" rows="3" placeholder="要记住的内容，一句话写清楚…"></textarea>
      <div class="mp-form-row">
        <select v-model="form.kind">
          <option v-for="k in MEMORY_KINDS" :key="k.id" :value="k.id">{{ k.label }}</option>
        </select>
        <input v-model="form.tags" placeholder="标签，逗号分隔（可选）" />
        <label class="mp-check"><input type="checkbox" v-model="form.pinned" /> 置顶</label>
        <button class="mini-btn primary" @click="save">保存</button>
        <button class="mini-btn" @click="formOpen = false">取消</button>
      </div>
    </div>

    <div v-if="loading" class="mp-empty">加载中…</div>
    <div v-else-if="!filtered.length" class="mp-empty">还没有{{ scope === 'user' ? '用户' : '项目' }}记忆。</div>
    <div v-for="m in filtered" :key="m.id" class="mp-item" :class="{ pinned: m.pinned }">
      <div class="mp-item-main">
        <div class="mp-item-content">{{ m.content }}</div>
        <div class="mp-item-meta">
          <span class="mp-kind">{{ kindLabel(m.kind) }}</span>
          <span v-for="t in m.tags" :key="t" class="mp-tag">#{{ t }}</span>
          <span class="mp-time">{{ timeStr(m.updated) }}</span>
          <span v-if="m.hits" class="mp-time">引用 {{ m.hits }} 次</span>
        </div>
      </div>
      <button class="icon-btn" :class="{ on: m.pinned }" :title="m.pinned ? '取消置顶' : '置顶'" @click="pin(m)">
        <span class="mp-pin-mark">◆</span>
      </button>
      <button class="mini-btn" @click="openForm(m)">编辑</button>
      <button class="mini-btn danger" @click="del(m)">删除</button>
    </div>
  </div>
</template>

<style scoped>
.mp { display: flex; flex-direction: column; gap: 12px; }
.mp-lead { margin: 0; font-size: 12px; color: var(--txt-dim); line-height: 1.6; }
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
.icon-btn.on { color: var(--accent); }
.mp-pin-mark { font-size: 12px; }
</style>
