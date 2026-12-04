<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { state, newConv, toast } from '../lib/state'
import { openSettings, openSkills } from '../lib/api'
import { shell, toggleSidebar, togglePanel, setPanelTab, openPalette, toggleRemotePage } from '../lib/shell'
import Logo from './Logo.vue'
import Icon from './Icon.vue'

/**
 * 顶部标题栏（Kimi Code 式）：左侧品牌 + 菜单，右侧整块留给原生窗口按钮。
 * 之前窗口按钮直接压在各栏头部上，面板开关贴着「最小化」看着发挤；
 * 现在单独一行 36px，菜单在这行，下面的头部各行只放自己的东西。
 */
type MenuKey = 'file' | 'edit' | 'view' | 'help'
type Item = { label?: string; icon?: string; hint?: string; run?: () => void; sep?: boolean }

const open = ref<MenuKey | ''>('')
const about = ref(false)
const appVer = ref('')

function toggle(k: MenuKey) {
  open.value = open.value === k ? '' : k
}
function close() {
  open.value = ''
}
function run(it: Item) {
  close()
  it.run?.()
}

function newChat() {
  if (state.streaming) state.abort?.abort()
  const ff = state.folderFilter
  newConv(ff && ff !== '__ungrouped__' ? ff : undefined)
}

function edit(cmd: string) {
  try {
    document.execCommand(cmd)
  } catch {
    toast('这个操作当前不可用')
  }
}

const curConv = computed(() => state.convs.find((c) => c.id === state.activeId) || null)
const curWs = computed(() => state.workspaces.find((w) => w.id === curConv.value?.ws) || null)
const permLabel = computed(() => {
  const m = String(state.cfg?.perm_mode || 'default')
  return ({ default: '默认权限', plan: '计划模式', auto: '自动放行', bypass: '完全放行' } as Record<string, string>)[m] || m
})

const menus = computed<{ key: MenuKey; label: string; items: Item[] }[]>(() => [
  {
    key: 'file',
    label: '文件',
    items: [
      { label: '新建对话', icon: 'plus', hint: 'Ctrl+Shift+O', run: newChat },
      { label: '搜索对话', icon: 'search', hint: 'Ctrl+K', run: openPalette },
      { sep: true },
      { label: '插件 & Skill', icon: 'layers', run: openSkills },
      { label: '设置', icon: 'settings', hint: 'Ctrl+,', run: () => openSettings(false) },
      { sep: true },
      { label: '重新加载界面', icon: 'refresh', run: () => location.reload() },
      { label: '退出', icon: 'close', run: () => window.close() },
    ],
  },
  {
    key: 'edit',
    label: '编辑',
    items: [
      { label: '撤销', hint: 'Ctrl+Z', run: () => edit('undo') },
      { label: '重做', hint: 'Ctrl+Y', run: () => edit('redo') },
      { sep: true },
      { label: '剪切', hint: 'Ctrl+X', run: () => edit('cut') },
      { label: '复制', hint: 'Ctrl+C', run: () => edit('copy') },
      { label: '粘贴', hint: 'Ctrl+V', run: () => edit('paste') },
      { label: '全选', hint: 'Ctrl+A', run: () => edit('selectAll') },
    ],
  },
  {
    key: 'view',
    label: '视图',
    items: [
      { label: shell.sidebar ? '收起侧栏' : '展开侧栏', icon: 'sidebar', hint: 'Ctrl+B', run: toggleSidebar },
      { label: shell.panel ? '收起右面板' : '展开右面板', icon: 'panel-right', hint: 'Ctrl+Shift+E', run: () => togglePanel() },
      { sep: true },
      { label: '文件', icon: 'folder', run: () => setPanelTab('files') },
      { label: '变更', icon: 'diff', run: () => setPanelTab('changes') },
      { label: '终端', icon: 'terminal', run: () => setPanelTab('terminal') },
      { sep: true },
      { label: '手机连接', icon: 'phone', run: toggleRemotePage },
    ],
  },
  {
    key: 'help',
    label: '帮助',
    items: [
      { label: '关于 SCODE', icon: 'sparkle', run: () => (about.value = true) },
      { label: '检查更新', icon: 'download', run: () => openSettings(false, 'version') },
      { label: '快捷键', icon: 'command', run: () => (about.value = true) },
    ],
  },
])

/* ---------------- 关于面板 ---------------- */
const shortcuts = [
  ['Ctrl K', '搜索对话与命令'],
  ['Ctrl B', '收起 / 展开侧栏'],
  ['Ctrl Shift E', '收起 / 展开右面板'],
  ['Ctrl Shift O', '新建对话'],
  ['Ctrl ,', '打开设置'],
  ['Space', '按住说话'],
  ['Enter', '发送消息'],
]

function onDocDown(e: PointerEvent) {
  if (!(e.target as HTMLElement | null)?.closest?.('.tb-menu, .tb-m')) close()
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (open.value) close()
    else if (about.value) about.value = false
  }
}

onMounted(async () => {
  document.addEventListener('pointerdown', onDocDown, true)
  window.addEventListener('keydown', onKey)
  try {
    const api = (window as any).aivoiceShell
    if (api?.appVersion) appVer.value = await api.appVersion()
  } catch {
    /* 浏览器 / 源码模式没有版本接口 */
  }
})
onUnmounted(() => {
  document.removeEventListener('pointerdown', onDocDown, true)
  window.removeEventListener('keydown', onKey)
})
</script>

<template>
  <header class="tb">
    <div class="tb-brand" title="SCODE">
      <Logo :size="19" />
      <span class="tb-name">SCODE</span>
    </div>

    <div class="tb-m">
      <button class="tb-mbtn tb-menu-toggle" :class="{ on: open === 'file' }" @click.stop="toggle('file')" title="菜单">
        <Icon name="menu" :size="15" /> 菜单
      </button>
      <div v-if="open === 'file'" class="tb-pop" @pointerdown.stop>
        <template v-for="(it, i) in menus.flatMap((m) => m.items)" :key="i">
          <div v-if="it.sep" class="tb-sep" />
          <button v-else class="tb-item" @click="run(it)">
            <span class="tb-ico"><Icon v-if="it.icon" :name="it.icon" :size="14" /></span>
            <span class="tb-lab">{{ it.label }}</span>
            <span v-if="it.hint" class="tb-hint">{{ it.hint }}</span>
          </button>
        </template>
      </div>
    </div>

    <div class="tb-context">
      <span class="tb-conv-title">{{ curConv?.title || '新对话' }}</span>
      <span v-if="curWs" class="tb-ws"><span class="tb-dot"></span>{{ curWs.name }}</span>
    </div>

    <div class="tb-space" />
    <div class="tb-status" :title="permLabel">
      <span class="tb-dot" :class="permLabel === '计划模式' ? 'warn' : ''"></span>{{ permLabel }}
    </div>
  </header>

  <Teleport to="body">
    <div v-if="about" class="about-mask" @click.self="about = false">
      <div class="about-card">
        <button class="about-x" aria-label="关闭" @click="about = false"><Icon name="close" :size="15" /></button>
        <div class="about-head">
          <div>
            <div class="about-name">SCODE</div>
            <div class="about-ver">v{{ appVer || '1.0.0' }} · 本地工作区编程搭子</div>
          </div>
        </div>
        <div class="about-sub">会读你的项目、能改文件、也能按住说话。下面是常用快捷键。</div>
        <div class="about-keys">
          <div v-for="k in shortcuts" :key="k[0]" class="about-key">
            <span class="ak-name">{{ k[1] }}</span>
            <kbd>{{ k[0] }}</kbd>
          </div>
        </div>
        <div class="about-foot">SCODE · 由 WorkBuddy 驱动的本地 AI 编程助手</div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.tb {
  flex: none;
  height: 36px;
  display: flex;
  align-items: center;
  gap: 6px;
  /* 右侧 138px 是原生最小化/最大化/关闭按钮的位置，这里整块让出来 */
  padding: 0 138px 0 10px;
  background: var(--bg-soft);
  border-bottom: 1px solid var(--line);
  position: relative;
  z-index: 45;
  user-select: none;
}
.tb-brand {
  display: flex;
  align-items: center;
  gap: 7px;
  padding-right: 6px;
}
.tb-name {
  font-size: 12.5px;
  font-weight: 800;
  letter-spacing: 0.6px;
  color: var(--txt);
}
.tb-menus {
  display: flex;
  align-items: center;
  gap: 1px;
}
.tb-m {
  position: relative;
}
.tb-mbtn {
  height: 24px;
  padding: 0 9px;
  border-radius: 6px;
  font-size: 12.5px;
  color: var(--txt-dim);
  white-space: nowrap;
}
.tb-mbtn:hover,
.tb-mbtn.on {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.tb-space {
  flex: 1;
  height: 100%;
}

/* 下拉菜单 */
.tb-pop {
  position: absolute;
  top: 28px;
  left: 0;
  z-index: 220;
  min-width: 214px;
  padding: 5px;
  border-radius: 12px;
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
  animation: tbpop 0.13s var(--ease) both;
  transform-origin: top left;
}
@keyframes tbpop {
  from {
    opacity: 0;
    transform: translateY(-4px) scale(0.985);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.tb-item {
  width: 100%;
  height: 31px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 9px;
  border-radius: 7px;
  color: var(--txt);
  font-size: 12.5px;
  text-align: left;
}
.tb-item:hover {
  background: rgba(var(--w-rgb), 0.08);
}
.tb-ico {
  flex: none;
  width: 16px;
  display: inline-flex;
  justify-content: center;
  color: var(--txt-dim);
}
.tb-lab {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
}
.tb-hint {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.tb-sep {
  height: 1px;
  margin: 4px 8px;
  background: var(--line);
}

/* 关于 */
.about-mask {
  position: fixed;
  inset: 0;
  z-index: 260;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.42);
  animation: fadein 0.16s ease both;
}
@keyframes fadein {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
.about-card {
  position: relative;
  width: min(400px, 100%);
  padding: 22px 22px 16px;
  border-radius: 18px;
  background: var(--surface);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-pop);
  animation: tbpop 0.2s var(--ease) both;
}
.about-x {
  position: absolute;
  top: 10px;
  right: 10px;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
}
.about-x:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.about-head {
  display: flex;
  align-items: center;
  gap: 14px;
}
.about-name {
  font-size: 22px;
  font-weight: 800;
  letter-spacing: 0.4px;
  color: var(--txt);
}
.about-ver {
  margin-top: 2px;
  font-size: 12px;
  color: var(--txt-faint);
}
.about-sub {
  margin: 14px 0 10px;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--txt-dim);
}
.about-keys {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.about-key {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: 12.5px;
  color: var(--txt-dim);
}
.about-key:hover {
  background: rgba(var(--w-rgb), 0.05);
}
.ak-name {
  color: var(--txt);
}
.about-foot {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
  font-size: 11px;
  color: var(--txt-faint);
  text-align: center;
}

.tb-menu-toggle{display:inline-flex;align-items:center;gap:5px;padding:0 10px}
.tb-context{display:flex;align-items:center;gap:10px;min-width:0;margin-left:4px}
.tb-conv-title{font-size:12.5px;color:var(--txt-dim);max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tb-ws{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--txt-faint);padding:2px 8px;border:1px solid var(--line);border-radius:20px;white-space:nowrap}
.tb-status{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--txt-faint);padding-right:4px;white-space:nowrap}
.tb-dot{width:6px;height:6px;border-radius:50%;background:var(--accent);flex:none}
.tb-dot.warn{background:#e5c07b}
</style>
