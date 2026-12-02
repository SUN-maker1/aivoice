<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { state, toast, newConv, activeConv, saveStore } from '../lib/state'
import { apiHeaders, withToken } from '../lib/api'
import { shell, toggleSidebar, togglePanel } from '../lib/shell'
import Icon from './Icon.vue'

/** 对话区顶栏：WorkBuddy 式极简 —— 标题 + 分享/导出/更多 + 右面板开关。
 *  模型、工作区、权限都在输入卡区域选，不在头部重复。空会话时只留两个开关。 */

defineProps<{ empty?: boolean }>()

const conv = computed(() => activeConv())
const title = computed(() => conv.value?.title || '新对话')
/* 面包屑前缀（Kimi Code 式「工作区 / 对话标题」）：绑定工作区的对话显示所属工作区名 */
const wsName = computed(() => {
  const c = conv.value
  if (!c?.ws) return ''
  return state.workspaces.find((w) => w.id === c.ws)?.name || c.wsName || ''
})

/* ---------------- 新对话 ---------------- */
function onNew() {
  if (state.streaming) state.abort?.abort()
  const ff = state.folderFilter
  newConv(ff && ff !== '__ungrouped__' ? ff : undefined)
}

/* ---------------- 重命名（就地编辑） ---------------- */
const renaming = ref(false)
const renameVal = ref('')
const renameInput = ref<HTMLInputElement | null>(null)
function startRename() {
  if (!conv.value) return
  renameVal.value = conv.value.title || ''
  renaming.value = true
  nextTick(() => {
    renameInput.value?.focus()
    renameInput.value?.select()
  })
}
function commitRename() {
  const c = conv.value
  if (c) {
    const name = renameVal.value.trim().slice(0, 60)
    if (name) c.title = name
    saveStore(true)
  }
  renaming.value = false
}

/* ---------------- 分享 / 导出 ---------------- */
const busy = ref(false)

async function shareLink() {
  closeMenu()
  const c = conv.value
  if (!c || !c.messages.length) {
    toast('当前对话为空')
    return
  }
  busy.value = true
  try {
    const res = await fetch(withToken('/api/share'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        title: c.title,
        messages: c.messages
          .filter((m) => !m.error && (m.content || '').trim())
          .map((m) => ({ role: m.role, content: m.content })),
      }),
    })
    const j = await res.json()
    if (j?.ok) {
      const url = location.origin + '/s/' + j.id
      try {
        await navigator.clipboard.writeText(url)
      } catch {
        /* 复制失败也把链接展示在 toast 里 */
      }
      toast('分享链接已复制：' + url, 6000)
    } else {
      toast(j?.error || '分享失败')
    }
  } catch (e: any) {
    toast('分享失败：' + (e.message || ''))
  } finally {
    busy.value = false
  }
}

function buildTranscript(): string {
  const c = conv.value
  if (!c || !c.messages.length) return ''
  const lines = [`# ${c.title}`, '']
  for (const m of c.messages) {
    if (m.error) continue
    lines.push(`【${m.role === 'user' ? '我' : 'AI'}】`)
    lines.push(m.content || (m.images?.length ? '（图片）' : ''))
    lines.push('')
  }
  return lines.join('\n')
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

async function exportText() {
  closeMenu()
  const text = buildTranscript()
  if (!text) {
    toast('当前对话为空')
    return
  }
  download(new Blob([text], { type: 'text/plain;charset=utf-8' }), (conv.value?.title || '对话') + '.md')
  toast('已导出 Markdown 文件')
}

async function exportImage() {
  closeMenu()
  const el = document.querySelector('#messages') as HTMLElement | null
  if (!el) {
    toast('当前对话为空')
    return
  }
  busy.value = true
  toast('正在生成长图…')
  try {
    const { default: html2canvas } = await import('html2canvas')
    const canvas = await html2canvas(el, {
      backgroundColor: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#212121',
      scale: Math.min(2, window.devicePixelRatio || 1),
      useCORS: true,
    })
    const blob: Blob | null = await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'))
    if (!blob) throw new Error('生成失败')
    download(blob, (conv.value?.title || '对话') + '.png')
    toast('长图已保存')
  } catch (e: any) {
    if (e?.name !== 'AbortError') toast('长图生成失败：' + (e.message || ''), 3600)
  } finally {
    busy.value = false
  }
}

/* ---------------- 移动到文件夹 ---------------- */
const folderNames = computed(() => [...new Set(state.convs.map((c) => c.folder).filter(Boolean) as string[])].sort())
function moveFolder() {
  const c = conv.value
  if (!c) return
  const hint = folderNames.value.length
    ? `移动到文件夹（留空 = 移出文件夹）。已有：${folderNames.value.join('、')}`
    : '输入文件夹名（留空 = 移出文件夹）'
  const name = window.prompt(hint, c.folder || '')
  if (name === null) return
  c.folder = name.trim().slice(0, 40) || undefined
  saveStore(true)
  toast(c.folder ? `已移到「${c.folder}」` : '已移出文件夹')
}

/* ---------------- 删除（两步确认） ---------------- */
const confirmDel = ref(false)
let confirmTimer: ReturnType<typeof setTimeout> | undefined
function askDelete() {
  confirmDel.value = true
  clearTimeout(confirmTimer)
  confirmTimer = setTimeout(() => (confirmDel.value = false), 3000)
}
function doDelete() {
  const id = state.activeId
  if (!id) return
  closeMenu()
  state.deletedIds.push(id)
  state.convs = state.convs.filter((x) => x.id !== id)
  if (state.activeId === id) state.activeId = state.convs[0]?.id || ''
  saveStore(true)
  toast('已删除对话')
}

/* ---------------- 下拉菜单（导出 / 更多） ---------------- */
type Menu = '' | 'export' | 'more'
const menu = ref<Menu>('')
const menuStyle = ref<Record<string, string>>({})
function toggleMenu(which: Exclude<Menu, ''>, e: MouseEvent) {
  if (menu.value === which) {
    menu.value = ''
    return
  }
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  menuStyle.value = { top: r.bottom + 6 + 'px', right: Math.max(8, window.innerWidth - r.right) + 'px' }
  confirmDel.value = false
  menu.value = which
}
function closeMenu() {
  menu.value = ''
}
function onDocDown(e: PointerEvent) {
  if (!(e.target as HTMLElement | null)?.closest?.('.ch-menu, .ch-menu-btn')) closeMenu()
}
onMounted(() => document.addEventListener('pointerdown', onDocDown, true))
onUnmounted(() => {
  document.removeEventListener('pointerdown', onDocDown, true)
  clearTimeout(confirmTimer)
})
</script>

<template>
  <header class="conv-head">
    <button
      class="icon-btn"
      :title="shell.sidebar ? '收起侧栏  Ctrl+B' : '展开侧栏  Ctrl+B'"
      @click="toggleSidebar"
    >
      <Icon name="sidebar" :size="17" />
    </button>

    <div v-if="!empty" class="ch-title" :title="`${title}（双击重命名）`" @dblclick="startRename">
      <input
        v-if="renaming"
        ref="renameInput"
        v-model="renameVal"
        class="ch-rename"
        maxlength="60"
        @keydown.enter.prevent="commitRename"
        @keydown.esc.prevent="renaming = false"
        @blur="commitRename"
      />
      <template v-else>
        <span v-if="wsName" class="ch-ws" :title="`工作区：${wsName}`">{{ wsName }}</span>
        <span v-if="wsName" class="ch-sep">/</span>
        <span class="ch-t">{{ title }}</span>
        <button class="ch-edit" title="重命名" @click="startRename"><Icon name="edit" :size="12" /></button>
      </template>
    </div>

    <div class="ch-spacer" />

    <template v-if="!empty">
      <button class="icon-btn" title="只读分享链接" :disabled="busy" @click="shareLink"><Icon name="share" :size="17" /></button>
      <button class="icon-btn ch-menu-btn" title="导出" @click="toggleMenu('export', $event)"><Icon name="download" :size="17" /></button>
      <button class="icon-btn ch-menu-btn" title="更多" @click="toggleMenu('more', $event)"><Icon name="more" :size="17" /></button>
      <div class="ch-sep" />
    </template>

    <button
      class="icon-btn"
      :class="{ on: shell.panel }"
      title="文件 / 变更 / 手机  Ctrl+Shift+E"
      @click="togglePanel()"
    >
      <Icon name="panel-right" :size="17" />
    </button>

    <Teleport to="body">
      <div v-if="menu" class="ch-menu" :style="menuStyle" @pointerdown.stop>
        <template v-if="menu === 'export'">
          <button :disabled="busy" @click="exportText"><Icon name="file" :size="15" />导出 Markdown</button>
          <button :disabled="busy" @click="exportImage"><Icon name="image" :size="15" />导出长图（PNG）</button>
        </template>
        <template v-else>
          <button @click="startRename(); closeMenu()"><Icon name="edit" :size="15" />重命名</button>
          <button @click="moveFolder(); closeMenu()"><Icon name="folder" :size="15" />{{ conv?.folder ? `移动文件夹（当前：${conv.folder}）` : '移动到文件夹…' }}</button>
          <button @click="onNew(); closeMenu()"><Icon name="plus" :size="15" />新建对话</button>
          <div class="ch-menu-sep" />
          <button class="danger" @click="confirmDel ? doDelete() : askDelete()">
            <Icon name="trash" :size="15" />{{ confirmDel ? '再点一次确认删除' : '删除对话' }}
          </button>
        </template>
      </div>
    </Teleport>
  </header>
</template>

<style scoped>
.conv-head {
  flex: none;
  height: 48px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 12px;
  border-bottom: 1px solid var(--line-strong);
  background: var(--bg);
  position: relative;
  z-index: 30;
}
.conv-head:has(+ #scroller) {
  /* 空会话时头部只有两个开关，视觉上轻一点 */
}
.ch-title {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  max-width: 46%;
  height: 32px;
  padding: 0 8px 0 6px;
  border-radius: var(--radius-s);
  color: var(--txt);
  cursor: default;
}
.ch-title:hover {
  background: rgba(var(--w-rgb), 0.05);
}
/* 面包屑：工作区名（灰）/ 对话标题（亮），Kimi Code 式 */
.ch-ws {
  flex: none;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--txt-faint);
  font-weight: 450;
}
.ch-sep {
  flex: none;
  color: var(--txt-faint);
  opacity: 0.6;
}
.ch-title:hover .ch-edit {
  opacity: 1;
}
.ch-t {
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: -0.1px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ch-edit {
  width: 20px;
  height: 20px;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
  opacity: 0;
  transition: opacity 0.15s;
  flex: none;
}
.ch-edit:hover {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
.ch-rename {
  flex: 1;
  min-width: 120px;
  height: 26px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 14px;
  font-weight: 600;
  color: var(--txt);
  background: var(--surface);
  border: 1px solid rgba(var(--accent-rgb), 0.6);
  outline: none;
}
.ch-spacer {
  flex: 1;
}
.ch-sep {
  width: 1px;
  height: 18px;
  background: var(--line);
  margin: 0 4px;
}

/* 下拉菜单（Teleport 到 body） */
.ch-menu {
  position: fixed;
  z-index: 120;
  min-width: 200px;
  padding: 5px;
  border-radius: var(--radius-l);
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
  animation: chmenu 0.14s var(--ease) both;
  transform-origin: top right;
}
@keyframes chmenu {
  from {
    opacity: 0;
    transform: translateY(-4px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.ch-menu button {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-s);
  color: var(--txt);
  font-size: 13px;
  text-align: left;
}
.ch-menu button:hover {
  background: rgba(var(--w-rgb), 0.08);
}
.ch-menu button:disabled {
  opacity: 0.45;
}
.ch-menu button.danger {
  color: var(--danger);
}
.ch-menu button.danger:hover {
  background: rgba(var(--danger-rgb), 0.1);
}
.ch-menu-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--line);
}
</style>
