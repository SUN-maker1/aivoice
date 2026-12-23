<script setup lang="ts">
import { t } from '../lib/i18n'
/**
 * 文件变更追踪条（Kimi Code 式）：贴在输入框正上方、靠左的紧凑胶囊
 * 「📄 N Changed +X -Y」，点开向上弹面板列出本轮写入的文件（文件名/路径/增删行数），
 * 顶部 Keep All / Undo All，每行可单独撤销。数据来自 live.wsFiles。
 */
import { computed, ref, watch } from 'vue'
import { activeConv, toast } from '../lib/state'
import { revertWsFile } from '../lib/api'
import UiPopover from './ui/UiPopover.vue'

type WsFile = { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffTruncated?: boolean }

const props = withDefaults(defineProps<{ expanded?: boolean; files?: WsFile[] }>(), { expanded: false, files: () => [] })
const emit = defineEmits<{ (e: 'toggle'): void; (e: 'changed', action: 'keep' | 'undo', paths: string[]): void }>()

/** 本轮写入过的文件（含增删数），排除「只读」 */
const rows = computed<WsFile[]>(() => props.files.filter((f) => f.written !== false))

/* 首次产生改动时脉冲一圈：Agent 刚动了文件，注意力应该被引到这颗胶囊上。
   不做「自动弹右面板」——那会在用户正读正文时硬插一块布局，打断阅读；
   脉冲只提示「这里有东西可看」，点不点由用户决定。 */
const flash = ref(false)
watch(
  () => rows.value.length,
  (n, old) => {
    if (n > 0 && !old) {
      flash.value = true
      setTimeout(() => (flash.value = false), 760)
    }
  },
)

const totalAdded = computed(() => rows.value.reduce((n, f) => n + (f.added || 0), 0))
const totalRemoved = computed(() => rows.value.reduce((n, f) => n + (f.removed || 0), 0))
const wsId = computed(() => activeConv()?.ws || '')
/** 弹层锚点：贴着胶囊向上展开，宽度与胶囊一致 */
const pill = ref<HTMLButtonElement | null>(null)

function fileName(path: string) {
  return String(path || '').split(/[\\/]/).pop() || path
}
function dirName(path: string) {
  const parts = String(path || '').split(/[\\/]/)
  return parts.length > 1 ? parts.slice(0, -1).join('/') : ''
}

async function undoOne(f: WsFile) {
  if (!wsId.value) { toast(t('未找到工作区'), 2500); return }
  try {
    await revertWsFile(wsId.value, f.path)
    toast(t('已撤销：') + fileName(f.path), 2500)
    emit('changed', 'undo', [f.path])
  } catch (e: any) {
    toast(t('撤销失败：') + (e?.message || t('未知')), 3000)
  }
}

async function undoAll() {
  const paths: string[] = []
  for (const f of rows.value) {
    try {
      if (wsId.value) { await revertWsFile(wsId.value, f.path); paths.push(f.path) }
    } catch { /* 单个失败不中断 */ }
  }
  toast(t('已撤销本轮全部改动'), 2500)
  emit('changed', 'undo', paths)
}

function keepAll() {
  toast(t('已保留本轮改动'), 2000)
  emit('changed', 'keep', [])
}
</script>

<template>
  <div v-if="rows.length" class="chg-wrap">
    <button ref="pill" class="chg-pill" :class="{ flash }" :aria-expanded="expanded" @click="emit('toggle')">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5" /></svg>
      <span class="chg-count">{{ t('{n} 个文件已改动', { n: String(rows.length) }) }}</span>
      <span class="chg-add">+{{ totalAdded }}</span>
      <span class="chg-del">-{{ totalRemoved }}</span>
      <svg class="chg-chev" :class="{ open: expanded }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
    </button>

    <UiPopover
      :open="expanded"
      :anchor="pill"
      align="start"
      width="anchor"
      :max-height="320"
      :style="{ '--ui-pop-radius': '12px' }"
      :label="t('文件变更')"
      @close="emit('toggle')"
    >
        <div class="chg-pop-head">
          <span>{{ rows.length }} files</span>
          <span class="chg-add">+{{ totalAdded }}</span>
          <span class="chg-del">-{{ totalRemoved }}</span>
          <span class="chg-pop-acts">
            <button @click="keepAll">Keep All</button>
            <button @click="undoAll">Undo All</button>
          </span>
        </div>
        <div class="chg-rows">
          <div v-for="(f, i) in rows" :key="f.path + '-' + i" class="chg-row">
            <span class="chg-file-ico">
              <svg width="15" height="15" viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5z" /></svg>
            </span>
            <span class="chg-name" :title="f.path">{{ fileName(f.path) }}</span>
            <span class="chg-dir" :title="dirName(f.path)">{{ dirName(f.path) }}</span>
            <span class="chg-stat">
              <span class="chg-add">+{{ f.added || 0 }}</span>
              <span class="chg-del">-{{ f.removed || 0 }}</span>
            </span>
            <button class="chg-undo" :title="t('撤销此文件的改动')" @click="undoOne(f)">↶</button>
          </div>
        </div>
    </UiPopover>
  </div>
</template>

<style scoped>
/* 浮层统一由 Composer 的 .task-wrap 作定位锚点（与输入卡等宽对齐） */
.chg-wrap { position: static; display: flex; flex: none; }
.chg-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  /* 与其他状态胶囊统一规格；变更的绿/红只体现在计数上 */
  min-width: var(--pill-min-w);
  height: var(--pill-h);
  padding: 0 10px 0 8px;
  justify-content: flex-start;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--pill-fg);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background 0.16s, border-color 0.16s;
}
.chg-pill:hover, .chg-pill[aria-expanded="true"] { background: var(--surface-3); border-color: var(--border-strong); }
/* 首次出现脉冲一圈：从胶囊边缘向外扩散一圈 accent 光晕，760ms 收干净。
   只做一次（watch 只在 0→N 时置位），不循环、不抢正文的注意力。 */
@keyframes chgFlash {
  0% { box-shadow: 0 0 0 0 rgba(var(--accent-rgb), 0.42); }
  70% { box-shadow: 0 0 0 7px rgba(var(--accent-rgb), 0); }
  100% { box-shadow: 0 0 0 0 rgba(var(--accent-rgb), 0); }
}
.chg-pill.flash { animation: chgFlash 760ms var(--ease-out); }
@media (prefers-reduced-motion: reduce) {
  .chg-pill.flash { animation: none; }
}
.chg-count { color: var(--pill-fg); font-weight: 500; }
.chg-add { color: var(--diff-add-txt, #3fb950); font-family: var(--font-mono); font-size: 11.5px; }
.chg-del { color: var(--diff-del-txt, #f85149); font-family: var(--font-mono); font-size: 11.5px; }
.chg-chev { color: var(--txt-faint); transition: transform 0.18s var(--ease); }
.chg-chev.open { transform: rotate(180deg); }

/* 弹层的定位 / 外观 / 进退场由 UiPopover 统一负责，这里只管内部排版 */
.chg-pop-head {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
  color: var(--txt-dim);
}
.chg-pop-acts { margin-left: auto; display: flex; gap: 6px; }
.chg-pop-acts button {
  padding: 4px 10px;
  border-radius: 6px;
  background: var(--surface-2);
  border: 1px solid var(--border-strong);
  color: var(--txt);
  font-size: 11.5px;
  cursor: pointer;
}
.chg-pop-acts button:hover { background: var(--surface-3); }
.chg-rows { padding: 4px 0; max-height: 280px; overflow-y: auto; }
.chg-row {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 12px;
}
.chg-row:hover { background: rgba(var(--w-rgb), 0.04); }
.chg-file-ico { flex: none; display: inline-flex; }
.chg-file-ico svg { fill: #e3b341; }
.chg-name { flex: none; font-size: 12.5px; color: var(--txt); font-weight: 500; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chg-dir { flex: 1; min-width: 0; font-size: 11px; color: var(--txt-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
.chg-stat { flex: none; display: flex; gap: 7px; }
.chg-undo {
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  color: var(--txt-faint);
  font-size: 13px;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s;
}
.chg-row:hover .chg-undo { opacity: 1; }
.chg-undo:hover { color: var(--diff-del); background: rgba(248, 81, 73, 0.1); }
</style>
