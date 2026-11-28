<script setup lang="ts">
import { computed, ref } from 'vue'
import { state, ui, toast, newConv, activeConv, saveStore } from '../lib/state'
import { openDrawer, apiHeaders, withToken } from '../lib/api'

// 顶部显示当前问答的主题（会话标题），模型名移到工具面板里
const title = computed(() => activeConv()?.title || '新对话')
const menu = ref(false)
const busy = ref(false)

function onNew() {
  if (state.streaming) state.abort?.abort()
  const ff = state.folderFilter
  newConv(ff && ff !== '__ungrouped__' ? ff : undefined)
}

async function shareLink() {
  closeMenu()
  const conv = activeConv()
  if (!conv || !conv.messages.length) {
    toast('当前对话为空')
    return
  }
  busy.value = true
  try {
    const res = await fetch(withToken('/api/share'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        title: conv.title,
        messages: conv.messages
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
  const conv = activeConv()
  if (!conv || !conv.messages.length) return ''
  const lines = [`# ${conv.title}`, '']
  for (const m of conv.messages) {
    if (m.error) continue
    const who = m.role === 'user' ? '我' : 'AI'
    lines.push(`【${who}】`)
    lines.push(m.content || (m.images?.length ? '（图片）' : ''))
    lines.push('')
  }
  return lines.join('\n')
}

async function exportText() {
  closeMenu()
  const text = buildTranscript()
  if (!text) {
    toast('当前对话为空')
    return
  }
  if (navigator.share) {
    try {
      await navigator.share({ title: activeConv()?.title || '对话', text })
      return
    } catch {
      /* 用户取消则继续走下载 */
    }
  }
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = (activeConv()?.title || '对话') + '.txt'
  a.click()
  URL.revokeObjectURL(a.href)
  toast('已导出为文本文件')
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
    const file = new File([blob], (activeConv()?.title || '对话') + '.png', { type: 'image/png' })
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: activeConv()?.title })
      toast('已通过分享面板保存')
    } else {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = file.name
      a.click()
      URL.revokeObjectURL(a.href)
      toast('长图已保存')
    }
  } catch (e: any) {
    if (e?.name !== 'AbortError') toast('长图生成失败：' + (e.message || ''), 3600)
  } finally {
    busy.value = false
  }
}

function renameConv() {
  closeMenu()
  const conv = activeConv()
  if (!conv) return
  const name = window.prompt('重命名会话', conv.title || '')
  if (name === null) return
  conv.title = name.trim().slice(0, 60) || conv.title
  saveStore(true)
}

function closeMenu() {
  menu.value = false
}
</script>

<template>
  <header id="topbar" :class="{ scrolled: ui.topbarScrolled }">
    <button class="icon-btn" aria-label="菜单" @click="openDrawer">
      <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 6h18M3 12h18M3 18h18" /></svg>
    </button>
    <div class="model-pill title-pill" :title="title" @click="menu = !menu">
      <span>{{ title }}</span>
    </div>
    <button class="icon-btn" aria-label="新对话" @click="onNew">
      <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14" /></svg>
    </button>
  </header>

  <Teleport to="body">
    <div v-if="menu" class="tb-backdrop" @click="closeMenu"></div>
    <div v-if="menu" class="tb-menu">
      <button :disabled="busy" @click="shareLink">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 4l7 7-7 7v-4C7 14 4 17 3 20c0-6 4-9 10-9V4z" /></svg>
        只读分享链接
      </button>
      <button :disabled="busy" @click="exportText">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M8 11l4 4 4-4" /><path d="M4 19h16" /></svg>
        导出文本
      </button>
      <button :disabled="busy" @click="exportImage">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3" /><circle cx="9" cy="10" r="1.6" /><path d="M4.5 17l4.5-4 3.5 3 3-2.5 4 3.5" /></svg>
        导出长图
      </button>
      <button :disabled="busy" @click="renameConv">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
        重命名
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.title-pill {
  cursor: pointer;
}
.title-pill:active {
  background: rgba(var(--w-rgb), 0.08);
}
</style>

<style>
/* 菜单挂在 body 下（Teleport），用全局样式 */
.tb-backdrop {
  position: fixed;
  inset: 0;
  z-index: 88;
  background: transparent;
}
.tb-menu {
  position: fixed;
  z-index: 89;
  top: calc(var(--safe-t, 0px) + 54px);
  right: 10px;
  width: 200px;
  padding: 6px;
  border-radius: 14px;
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
  animation: tbmenu 0.16s cubic-bezier(0.2, 0.9, 0.3, 1) both;
}
@keyframes tbmenu {
  from {
    opacity: 0;
    transform: translateY(6px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.tb-menu button {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 38px;
  padding: 0 10px;
  border-radius: 10px;
  font-size: 13.5px;
  color: var(--txt);
}
.tb-menu button:active {
  background: rgba(var(--w-rgb), 0.1);
}
.tb-menu button:disabled {
  opacity: 0.45;
}
</style>
