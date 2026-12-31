<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, nextTick, ref, watch } from 'vue'
import { state, theme, setTheme, newConv, saveStore, toast, type Conv } from '../lib/state'
import { openSettings, openWsSheet, openSkills, withToken, apiHeaders } from '../lib/api'
import { shell, palette, closePalette, toggleSidebar, togglePanel, setPanelTab, openOfficePage } from '../lib/shell'
import Icon from './Icon.vue'
import { dayLabel } from '../lib/time'

/** 命令面板（Ctrl+K）：搜对话 + 快捷命令（Linear / WorkBuddy 式） */

const q = ref('')
const inp = ref<HTMLInputElement | null>(null)

type Cmd = { id: string; label: string; icon: string; kbd?: string; run: () => void }
const commands = computed<Cmd[]>(() => {
  const light = theme.mode === 'light' || (theme.mode === 'system' && matchMedia('(prefers-color-scheme: light)').matches)
  return [
    { id: 'new', label: t('新建对话'), icon: 'plus', kbd: 'Ctrl ⇧ O', run: () => newConv() },
    { id: 'ws', label: t('管理工作区（添加 / 删除文件夹）'), icon: 'folder', run: () => openWsSheet() },
    { id: 'office', label: 'AI 办公室（角色工位 / 团队协作）', icon: 'office', run: () => { closePalette(); openOfficePage() } },
  { id: 'plugins', label: t('插件中心（插件 / Skill / 连接器）'), icon: 'sparkle', run: () => openSkills() },
    { id: 'settings', label: t('打开设置'), icon: 'settings', kbd: 'Ctrl ,', run: () => openSettings(false) },
    { id: 'terminal', label: t('终端（后台命令输出）'), icon: 'terminal', run: () => togglePanel('terminal') },
    { id: 'panel', label: shell.panel ? t('收起右侧面板') : t('展开右侧面板'), icon: 'panel-right', kbd: 'Ctrl ⇧ E', run: () => togglePanel() },
    { id: 'sb', label: shell.sidebar ? t('收起侧栏') : t('展开侧栏'), icon: 'sidebar', kbd: 'Ctrl B', run: () => toggleSidebar() },
    {
      id: 'theme',
      label: light ? t('切换到深色主题') : t('切换到浅色主题'),
      icon: light ? 'moon' : 'sun',
      run: () => setTheme(light ? 'dark' : 'light'),
    },
    { id: 'theme-sys', label: t('主题跟随系统'), icon: 'settings', run: () => setTheme('system') },
    { id: 'perm-plan', label: t('权限模式：计划（只读，先出方案）'), icon: 'shield', run: () => setPerm('plan') },
    { id: 'perm-auto', label: t('权限模式：自动（安全操作放行）'), icon: 'shield', run: () => setPerm('auto') },
    { id: 'perm-default', label: t('权限模式：默认（按工作区确认）'), icon: 'shield', run: () => setPerm('default') },
    { id: 'compact', label: t('压缩当前会话上下文（前情提要）'), icon: 'sparkle', run: () => window.dispatchEvent(new CustomEvent('aivoice-compact')) },
    { id: 'inbox', label: t('收件箱：待审批 / 后台任务 / 失败 / 产物'), icon: 'message', run: () => window.dispatchEvent(new CustomEvent('aivoice-inbox')) },
    { id: 'artifacts', label: t('产物：按任务看计划 / 验收报告 / 截图'), icon: 'layers', run: () => setPanelTab('artifacts') },
    { id: 'verify', label: t('验收一下：出带截图的验收报告并归档'), icon: 'check', run: () => window.dispatchEvent(new CustomEvent('aivoice-verify-ask', { detail: {} })) },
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
    if (j.ok) { state.cfg.perm_mode = mode; toast(t('权限模式已切到 ') + mode) }
  } catch { /* ignore */ }
}
function norm(s: string) {
  return s.toLowerCase().replace(/\s+/g, '')
}
/** 子序列模糊匹配：连续段/开头命中给更高分，用于「命中有先后」而不是简单 includes。
 *  返回 0 = 不匹配；分数越大越靠前。 */
function fuzzyScore(text: string, query: string): number {
  const tx = norm(text)
  const qn = norm(query)
  if (!qn) return 1
  if (tx === qn) return 1000
  if (tx.startsWith(qn)) return 800 - tx.length * 0.1
  const at = tx.indexOf(qn)
  if (at >= 0) return 600 - at * 2 - tx.length * 0.1
  // 子序列：逐字符顺序命中
  let ti = 0
  let score = 300
  let streak = 0
  for (const ch of qn) {
    const found = tx.indexOf(ch, ti)
    if (found < 0) return 0
    streak = found === ti ? streak + 1 : 0
    score += streak * 3 - (found - ti) * 2
    ti = found + 1
  }
  return score
}
/** 最近打开的命令/对话：本地计数，权重加在排序上（Linear/Codex 的「最近使用」手感） */
const LS_FREQ = 'aivoice.cpal.freq'
let freqInit: Record<string, number> = {}
try { freqInit = JSON.parse(localStorage.getItem(LS_FREQ) || '{}') } catch { freqInit = {} }
const freq = ref<Record<string, number>>(freqInit)
function bump(key: string) {
  freq.value = { ...freq.value, [key]: (freq.value[key] || 0) + 1 }
  localStorage.setItem(LS_FREQ, JSON.stringify(freq.value))
}
/** `>` 前缀 = 只看命令；否则命令+对话混排 */
const commandOnly = computed(() => /^>/.test(q.value.trim()))
const rawQuery = computed(() => q.value.trim().replace(/^>\s*/, ''))

const cmdMatches = computed(() => {
  const k = rawQuery.value
  if (!k) return commands.value
  return commands.value
    .map((c) => ({ c, score: Math.max(fuzzyScore(c.label, k), fuzzyScore(c.id, k) * 0.9) + Math.min(freq.value['cmd:' + c.id] || 0, 10) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.c)
})

const convMatches = computed<{ conv: Conv; snippet: string }[]>(() => {
  if (commandOnly.value) return []
  const k = rawQuery.value.toLowerCase()
  const all = [...state.convs].sort((a, b) => (b.ts || 0) - (a.ts || 0))
  if (!k) return all.slice(0, 8).map((conv) => ({ conv, snippet: '' }))
  const scored: { conv: Conv; snippet: string; score: number }[] = []
  for (const conv of all) {
    const titleScore = fuzzyScore(conv.title || t('新对话'), k)
    if (titleScore > 0) {
      scored.push({ conv, snippet: '', score: titleScore + Math.min(freq.value['conv:' + conv.id] || 0, 20) })
      continue
    }
    // 正文命中：截一段命中位置前后的上下文当副标题，看得出为什么匹配
    const hit = conv.messages.find((m) => (m.content || '').toLowerCase().includes(k))
    if (hit) {
      const t = (hit.content || '').replace(/\s+/g, ' ').trim()
      const at = t.toLowerCase().indexOf(k)
      const from = Math.max(0, at - 24)
      scored.push({
        conv,
        snippet: (from > 0 ? '…' : '') + t.slice(from, from + 72) + (from + 72 < t.length ? '…' : ''),
        score: 200 + Math.min(freq.value['conv:' + conv.id] || 0, 20),
      })
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 12).map(({ conv, snippet }) => ({ conv, snippet }))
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
    bump('cmd:' + cmd.id)
    cmd.run()
  } else {
    const conv = convMatches.value[selIdx.value - c]
    if (conv) pick(conv.conv.id)
  }
}

function pick(id: string) {
  state.activeId = id
  bump('conv:' + id)
  saveStore()
  closePalette()
}

function runCmd(cmd: Cmd) {
  closePalette()
  bump('cmd:' + cmd.id)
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
  <Transition name="ui-fade">
      <div v-if="palette.open" class="cpal-root">
        <div class="cpal-backdrop" @click="closePalette"></div>
        <div class="cpal" role="dialog" :aria-label="t('命令面板')" @keydown.esc.prevent="closePalette">
          <div class="cpal-in">
            <Icon name="search" :size="16" class="cpal-ico" />
            <input
              ref="inp"
              v-model="q"
              type="text"
              :placeholder="t('搜索对话或命令 · 输入 > 只看命令')"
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
              <div class="cpal-sec">{{ t('命令') }}</div>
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
            <div v-if="!commandOnly" class="cpal-sec">{{ rawQuery ? t('对话') : t('最近对话') }}</div>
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
                <span class="t1">{{ item.conv.title || t('新对话') }}</span>
                <span v-if="item.snippet" class="t2">{{ item.snippet }}</span>
              </span>
              <small>{{ dayLabel(item.conv.ts) }}</small>
            </button>
            <div v-if="!total" class="cpal-empty">{{ t('没有匹配「{q}」的对话或命令', { q }) }}</div>
          </div>

          <div class="cpal-foot">
            <span><kbd>↑</kbd><kbd>↓</kbd> {{ t('选择') }}</span>
            <span><kbd>Enter</kbd> {{ t('打开') }}</span>
            <span><kbd>Esc</kbd> {{ t('关闭') }}</span>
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
  z-index: var(--z-palette);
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
