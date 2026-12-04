<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { state, theme, setTheme, newConv, saveStore, toast, type Conv } from '../lib/state'
import { openSettings, openWsSheet, openSkills, withToken, apiHeaders } from '../lib/api'
import { shell, palette, closePalette, toggleSidebar, togglePanel } from '../lib/shell'
import Icon from './Icon.vue'
import { dayLabel } from '../lib/time'

/** 命令面板（Ctrl+K）：搜对话 + 快捷命令（Linear / WorkBuddy 式） */

const q = ref('')
const inp = ref<HTMLInputElement | null>(null)

type Cmd = { id: string; label: string; icon: string; kbd?: string; run: () => void }
const commands = computed<Cmd[]>(() => {
  const light = theme.mode === 'light' || (theme.mode === 'system' && matchMedia('(prefers-color-scheme: light)').matches)
  return [
    { id: 'new', label: '新建对话', icon: 'plus', kbd: 'Ctrl ⇧ O', run: () => newConv() },
    { id: 'ws', label: '管理工作区（添加 / 删除文件夹）', icon: 'folder', run: () => openWsSheet() },
  { id: 'plugins', label: '插件中心（插件 / Skill / 连接器）', icon: 'sparkle', run: () => openSkills() },
    { id: 'settings', label: '打开设置', icon: 'settings', kbd: 'Ctrl ,', run: () => openSettings(false) },
    { id: 'terminal', label: '终端（后台命令输出）', icon: 'terminal', run: () => togglePanel('terminal') },
    { id: 'panel', label: shell.panel ? '收起右侧面板' : '展开右侧面板', icon: 'panel-right', kbd: 'Ctrl ⇧ E', run: () => togglePanel() },
    { id: 'sb', label: shell.sidebar ? '收起侧栏' : '展开侧栏', icon: 'sidebar', kbd: 'Ctrl B', run: () => toggleSidebar() },
    {
      id: 'theme',
      label: light ? '切换到深色主题' : '切换到浅色主题',
      icon: light ? 'moon' : 'sun',
      run: () => setTheme(light ? 'dark' : 'light'),
    },
    { id: 'theme-sys', label: '主题跟随系统', icon: 'settings', run: () => setTheme('system') },
    { id: 'perm-plan', label: '权限模式：计划（只读，先出方案）', icon: 'shield', run: () => setPerm('plan') },
    { id: 'perm-auto', label: '权限模式：自动（安全操作放行）', icon: 'shield', run: () => setPerm('auto') },
    { id: 'perm-default', label: '权限模式：默认（按工作区确认）', icon: 'shield', run: () => setPerm('default') },
    { id: 'compact', label: '压缩当前会话上下文（前情提要）', icon: 'sparkle', run: () => window.dispatchEvent(new CustomEvent('aivoice-compact')) },
  ]
})

async function setPerm(mode: string) {
  try {
    const res = await fetch(withToken('/api/perm-mode'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ mode }),
    })
    const j = await res.json().catch(() => ({}))
    if (j.ok) { state.cfg.perm_mode = mode; toast('权限模式已切到 ' + mode) }
  } catch { /* ignore */ }
}
function norm(s: string) {
  return s.toLowerCase().replace(/\s+/g, '')
}
const cmdMatches = computed(() => {
  const k = norm(q.value)
  if (!k) return commands.value
  return commands.value.filter((c) => norm(c.label).includes(k) || norm(c.id).includes(k))
})

const convMatches = computed<{ conv: Conv; snippet: string }[]>(() => {
  const k = q.value.trim().toLowerCase()
  const all = [...state.convs].sort((a, b) => (b.ts || 0) - (a.ts || 0))
  if (!k) return all.slice(0, 8).map((conv) => ({ conv, snippet: '' }))
  const out: { conv: Conv; snippet: string }[] = []
  for (const conv of all) {
    if (out.length >= 12) break
    if ((conv.title || '').toLowerCase().includes(k)) {
      out.push({ conv, snippet: '' })
      continue
    }
    // 正文命中：截一段命中位置前后的上下文当副标题，看得出为什么匹配
    const hit = conv.messages.find((m) => (m.content || '').toLowerCase().includes(k))
    if (hit) {
      const t = (hit.content || '').replace(/\s+/g, ' ').trim()
      const at = t.toLowerCase().indexOf(k)
      const from = Math.max(0, at - 24)
      out.push({ conv, snippet: (from > 0 ? '…' : '') + t.slice(from, from + 72) + (from + 72 < t.length ? '…' : '') })
    }
  }
  return out
})

const total = computed(() => cmdMatches.value.length + convMatches.value.length)
const selIdx = ref(0)
watch([q, cmdMatches, convMatches], () => (selIdx.value = 0))

function move(d: number) {
  if (!total.value) return
  selIdx.value = (selIdx.value + d + total.value) % total.value
  nextTick(() => {
    document.querySelector('.cpal-item.sel')?.scrollIntoView({ block: 'nearest' })
  })
}

function run() {
  const c = cmdMatches.value.length
  if (selIdx.value < c) {
    const cmd = cmdMatches.value[selIdx.value]
    closePalette()
    cmd.run()
  } else {
    const conv = convMatches.value[selIdx.value - c]
    if (conv) pick(conv.conv.id)
  }
}

function pick(id: string) {
  state.activeId = id
  saveStore()
  closePalette()
}

function runCmd(cmd: Cmd) {
  closePalette()
  cmd.run()
}

watch(
  () => palette.open,
  (open) => {
    if (open) {
      q.value = ''
      selIdx.value = 0
      nextTick(() => inp.value?.focus())
    }
  },
)
</script>

<template>
  <!-- 中视图：不再 teleport 到 body，渲染进中间列（as-page 由 App.vue 注入） -->
  <Transition name="cpal">
      <div v-if="palette.open" class="cpal-root">
        <div class="cpal-backdrop" @click="closePalette"></div>
        <div class="cpal" role="dialog" aria-label="命令面板" @keydown.esc.prevent="closePalette">
          <div class="cpal-in">
            <Icon name="search" :size="16" class="cpal-ico" />
            <input
              ref="inp"
              v-model="q"
              type="text"
              placeholder="搜索对话，或输入命令…"
              autocomplete="off"
              spellcheck="false"
              @keydown.down.prevent="move(1)"
              @keydown.up.prevent="move(-1)"
              @keydown.enter.prevent="run"
            />
            <kbd>Esc</kbd>
          </div>

          <div class="cpal-list">
            <template v-if="cmdMatches.length">
              <div class="cpal-sec">命令</div>
              <button
                v-for="(c, i) in cmdMatches"
                :key="c.id"
                class="cpal-item"
                :class="{ sel: selIdx === i }"
                @mouseenter="selIdx = i"
                @click="runCmd(c)"
              >
                <Icon :name="c.icon" :size="15" class="i" />
                <span class="t">{{ c.label }}</span>
                <kbd v-if="c.kbd">{{ c.kbd }}</kbd>
              </button>
            </template>
            <div class="cpal-sec">{{ q ? '对话' : '最近对话' }}</div>
            <button
              v-for="(item, i) in convMatches"
              :key="item.conv.id"
              class="cpal-item"
              :class="{ sel: selIdx === cmdMatches.length + i }"
              @mouseenter="selIdx = cmdMatches.length + i"
              @click="pick(item.conv.id)"
            >
              <Icon :name="item.conv.starred ? 'star-filled' : item.conv.ws ? 'folder' : 'message'" :size="15" class="i" :class="{ star: item.conv.starred }" />
              <span class="t">
                <span class="t1">{{ item.conv.title || '新对话' }}</span>
                <span v-if="item.snippet" class="t2">{{ item.snippet }}</span>
              </span>
              <small>{{ dayLabel(item.conv.ts) }}</small>
            </button>
            <div v-if="!total" class="cpal-empty">没有匹配「{{ q }}」的对话或命令</div>
          </div>

          <div class="cpal-foot">
            <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
            <span><kbd>Enter</kbd> 打开</span>
            <span><kbd>Esc</kbd> 关闭</span>
            <span class="brand">SCODE</span>
          </div>
        </div>
      </div>
  </Transition>
</template>

<style scoped>
.cpal-root {
  position: fixed;
  inset: 0;
  z-index: 160;
}
.cpal-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  backdrop-filter: blur(2px);
}
[data-theme="light"] .cpal-backdrop {
  background: rgba(0, 0, 0, 0.18);
}
.cpal {
  position: absolute;
  left: 50%;
  top: 12vh;
  width: min(600px, calc(100vw - 48px));
  transform: translateX(-50%);
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 16px;
  box-shadow: var(--shadow-pop);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  max-height: 70vh;
}
.cpal-in {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 52px;
  padding: 0 14px;
  border-bottom: 1px solid var(--line);
}
.cpal-ico {
  color: var(--txt-faint);
}
.cpal-in input {
  flex: 1;
  min-width: 0;
  font-size: 15px;
  color: var(--txt);
  background: none;
  border: 0;
  outline: none;
}
.cpal-in input::placeholder {
  color: var(--txt-faint);
}

.cpal-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
  scrollbar-width: thin;
}
.cpal-sec {
  padding: 8px 10px 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--txt-faint);
  user-select: none;
}
.cpal-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 36px;
  padding: 4px 10px;
  border-radius: 8px;
  color: var(--txt-dim);
  font-size: 13.5px;
  text-align: left;
}
.cpal-item .i {
  color: var(--txt-faint);
  flex: none;
}
.cpal-item .i.star {
  color: #e8b339;
}
.cpal-item .t {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.cpal-item .t1 {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cpal-item .t2 {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  color: var(--txt-faint);
}
.cpal-item small {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
}
.cpal-item.sel {
  background: rgba(var(--accent-rgb), 0.12);
  color: var(--txt);
}
.cpal-item.sel .i {
  color: var(--accent-text);
}
.cpal-empty {
  padding: 28px 12px;
  text-align: center;
  color: var(--txt-faint);
  font-size: 13px;
}

.cpal-foot {
  flex: none;
  display: flex;
  align-items: center;
  gap: 16px;
  height: 36px;
  padding: 0 14px;
  border-top: 1px solid var(--line);
  font-size: 11.5px;
  color: var(--txt-faint);
}
.cpal-foot span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.cpal-foot .brand {
  margin-left: auto;
  opacity: 0.8;
}

.cpal-enter-active,
.cpal-leave-active {
  transition: opacity 0.15s ease;
}
.cpal-enter-active .cpal,
.cpal-leave-active .cpal {
  transition: transform 0.18s var(--ease), opacity 0.15s;
}
.cpal-enter-from,
.cpal-leave-to {
  opacity: 0;
}
.cpal-enter-from .cpal,
.cpal-leave-to .cpal {
  transform: translateX(-50%) translateY(-6px) scale(0.985);
  opacity: 0;
}
</style>
