<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, nextTick, ref, watch } from 'vue'
import { activeConv } from '../lib/state'
import { wsTree, wsTreeChildren, type WsTreeEntry } from '../lib/api'
import Icon from './Icon.vue'

/**
 * 输入框 @ 文件/目录引用（Claude Code 同款）：输入 @ 弹出工作区文件树，
 * 输入继续过滤，↑↓ 选、Enter 插入相对路径。懒加载子目录，避开大工程一次拉全树。
 */
const props = defineProps<{ open: boolean; query: string }>()
const emit = defineEmits<{
  pick: [path: string]
  close: []
}>()

const wsId = computed(() => activeConv()?.ws || '')
const roots = ref<WsTreeEntry[]>([])
const children = ref<Record<string, WsTreeEntry[]>>({})
const expanded = ref<Set<string>>(new Set())
const sel = ref(0)
const loading = ref(false)

async function load() {
  if (!wsId.value) return
  loading.value = true
  try {
    roots.value = await wsTree(wsId.value)
  } catch {
    roots.value = []
  }
  loading.value = false
}
watch(
  () => [props.open, wsId.value] as const,
  ([open]) => {
    if (open) { void load(); expanded.value = new Set(); sel.value = 0 }
  },
)

async function toggleDir(e: WsTreeEntry) {
  if (!e.d) return
  if (expanded.value.has(e.p)) { expanded.value.delete(e.p); return }
  expanded.value.add(e.p)
  if (children.value[e.p]) return
  try {
    children.value[e.p] = await wsTreeChildren(wsId.value, e.p)
  } catch {
    children.value[e.p] = []
  }
}

interface FlatRow { entry: WsTreeEntry; depth: number }
const flat = computed<FlatRow[]>(() => {
  const out: FlatRow[] = []
  const walk = (list: WsTreeEntry[], depth: number) => {
    for (const e of list) {
      out.push({ entry: e, depth })
      if (e.d && expanded.value.has(e.p)) walk(children.value[e.p] || [], depth + 1)
    }
  }
  walk(roots.value, 0)
  const q = props.query.trim().toLowerCase()
  return q ? out.filter((r) => r.entry.p.toLowerCase().includes(q) || (r.entry.n || '').toLowerCase().includes(q)).slice(0, 60) : out.slice(0, 60)
})
watch(flat, () => (sel.value = 0))

function move(d: number) {
  if (!flat.value.length) return
  sel.value = (sel.value + d + flat.value.length) % flat.value.length
  nextTick(() => document.querySelector('.at-pick.sel')?.scrollIntoView({ block: 'nearest' }))
}
function choose(r: FlatRow) {
  emit('pick', r.entry.p)
}
function onKey(e: KeyboardEvent): boolean {
  if (!props.open) return false
  if (e.key === 'ArrowDown') { e.preventDefault(); move(1); return true }
  if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); return true }
  if (e.key === 'Enter' && flat.value[sel.value]) { e.preventDefault(); choose(flat.value[sel.value]); return true }
  if (e.key === 'Escape') { e.preventDefault(); emit('close'); return true }
  return false
}
defineExpose({ onKey })
</script>

<template>
  <div v-if="open" class="at-pick" @mousedown.prevent>
    <div class="at-head">
      <Icon name="folder" :size="13" />
      <span>{{ t('引用文件 / 目录') }}</span>
      <span v-if="query" class="at-q">{{ t('过滤：{q}', { q: query }) }}</span>
      <kbd>↑↓</kbd><kbd>Enter</kbd><kbd>Esc</kbd>
    </div>
    <div v-if="!wsId" class="at-empty">{{ t('当前对话还没绑定工作区，先绑定文件夹才能引用文件。') }}</div>
    <div v-else-if="loading" class="at-empty">{{ t('读取目录…') }}</div>
    <div v-else-if="!flat.length" class="at-empty">{{ t('没有匹配「{q}」的文件', { q: query }) }}</div>
    <div v-else class="at-list">
      <button
        v-for="(r, i) in flat"
        :key="r.entry.p"
        class="at-pick-row"
        :class="{ sel: sel === i }"
        @mouseenter="sel = i"
        @click="r.entry.d ? toggleDir(r.entry) : choose(r)"
      >
        <span class="at-indent" :style="{ width: r.depth * 12 + 'px' }"></span>
        <Icon :name="r.entry.d ? 'folder' : 'file'" :size="13" class="at-ico" />
        <span class="at-name">{{ r.entry.n || r.entry.p }}</span>
        <span class="at-path">{{ r.entry.p }}</span>
      </button>
    </div>
    <div class="at-foot">{{ t('目录回车展开 · 文件回车插入相对路径') }}</div>
  </div>
</template>

<style scoped>
.at-pick {
  position: absolute; left: 12px; right: 12px; bottom: calc(100% + 6px);
  z-index: var(--z-toolpop); max-height: 340px; display: flex; flex-direction: column;
  border: 1px solid var(--line); border-radius: 12px; background: var(--sheet); box-shadow: var(--shadow-pop); overflow: hidden;
}
.at-head {
  flex: none; display: flex; align-items: center; gap: 6px; padding: 8px 10px;
  border-bottom: 1px solid var(--line); font-size: 11px; color: var(--txt-dim);
}
.at-head > svg { color: var(--accent); }
.at-q { color: var(--accent-text); }
.at-head kbd {
  margin-left: 4px; padding: 0 4px; border: 1px solid var(--line); border-radius: 4px;
  font-family: var(--font-mono); font-size: 9.5px; color: var(--txt-faint);
}
.at-list { flex: 1; min-height: 0; overflow-y: auto; padding: 5px; }
.at-pick-row {
  display: flex; align-items: center; gap: 6px; width: 100%; padding: 5px 8px;
  border-radius: 6px; text-align: left; background: transparent; color: var(--txt-dim); font-size: 11.5px;
}
.at-pick-row.sel { background: rgba(var(--accent-rgb), 0.12); color: var(--txt); }
.at-indent { flex: none; }
.at-ico { flex: none; color: var(--txt-faint); }
.at-name { flex: none; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.at-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--txt-faint); font-family: var(--font-mono); font-size: 10px; }
.at-empty { padding: 24px 12px; text-align: center; font-size: 11.5px; color: var(--txt-faint); }
.at-foot { flex: none; padding: 6px 10px; border-top: 1px solid var(--line); font-size: 10px; color: var(--txt-faint); }
</style>
