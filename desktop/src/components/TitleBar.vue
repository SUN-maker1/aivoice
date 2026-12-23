<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { state, startNewChat, toast } from '../lib/state'
import { openSettings, openSkills } from '../lib/api'
import { shell, toggleSidebar, togglePanel, setPanelTab, openPalette, toggleRemotePage } from '../lib/shell'
import { upd, openUpdateDialog } from '../lib/updater'
import { hotkeyHelp } from '../lib/hotkeys'
import { t } from '../lib/i18n'
import Logo from './Logo.vue'
import Icon from './Icon.vue'
import UiMenu from './ui/UiMenu.vue'
import UiMenuItem from './ui/UiMenuItem.vue'
import UiMenuSep from './ui/UiMenuSep.vue'
import UiModal from './ui/UiModal.vue'

/**
 * 顶部标题栏（Kimi Code 式）：左侧品牌 + 菜单，右侧整块留给原生窗口按钮。
 * 之前窗口按钮直接压在各栏头部上，面板开关贴着「最小化」看着发挤；
 * 现在单独一行 36px，菜单在这行，下面的头部各行只放自己的东西。
 */
type MenuKey = 'file' | 'edit' | 'view' | 'help'
type Item = { label?: string; icon?: string; hint?: string; run?: () => void; sep?: boolean }

const open = ref<MenuKey | ''>('')
const menuAnchor = ref<HTMLElement | null>(null)
const about = ref(false)
const appVer = ref('')

function toggle(k: MenuKey, e: MouseEvent) {
  if (open.value === k) {
    open.value = ''
    return
  }
  menuAnchor.value = e.currentTarget as HTMLElement
  open.value = k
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
  startNewChat(state.folderFilter)
}
/** 更新胶囊：检测到新版本才出现，点击直接弹「发现新版本」框（没查出新版则提示已是最新） */
function openUpdate() {
  close()
  void openUpdateDialog()
}
/** 更新胶囊是否显示：发现新版本 / 下载中 / 已就绪都算「有新版本」；安装中保持到装完 */
const showUpdate = computed(() => upd.status === 'available' || upd.status === 'downloading' || upd.status === 'ready')

function edit(cmd: string) {
  try {
    document.execCommand(cmd)
  } catch {
    toast(t('menu.unavailable'))
  }
}

const menus = computed<{ key: MenuKey; label: string; items: Item[] }[]>(() => [
  {
    key: 'file',
    label: t('menu.file'),
    items: [
      { label: t('menu.newChat'), icon: 'plus', hint: 'Ctrl+Shift+O', run: newChat },
      { label: t('menu.searchChat'), icon: 'search', hint: 'Ctrl+K', run: openPalette },
      { sep: true },
      { label: t('menu.plugins'), icon: 'layers', run: openSkills },
      { label: t('menu.settings'), icon: 'settings', hint: 'Ctrl+,', run: () => openSettings(false) },
      { sep: true },
      { label: t('menu.reload'), icon: 'refresh', run: () => location.reload() },
      { label: t('menu.quit'), icon: 'close', run: () => window.close() },
    ],
  },
  {
    key: 'edit',
    label: t('menu.edit'),
    items: [
      { label: t('menu.undo'), hint: 'Ctrl+Z', run: () => edit('undo') },
      { label: t('menu.redo'), hint: 'Ctrl+Y', run: () => edit('redo') },
      { sep: true },
      { label: t('menu.cut'), hint: 'Ctrl+X', run: () => edit('cut') },
      { label: t('menu.copy'), hint: 'Ctrl+C', run: () => edit('copy') },
      { label: t('menu.paste'), hint: 'Ctrl+V', run: () => edit('paste') },
      { label: t('menu.selectAll'), hint: 'Ctrl+A', run: () => edit('selectAll') },
    ],
  },
  {
    key: 'view',
    label: t('menu.view'),
    items: [
      { label: shell.sidebar ? t('menu.collapseSb') : t('menu.expandSb'), icon: 'sidebar', hint: 'Ctrl+B', run: toggleSidebar },
      { label: shell.panel ? t('menu.collapsePanel') : t('menu.expandPanel'), icon: 'panel-right', hint: 'Ctrl+Shift+E', run: () => togglePanel() },
      { sep: true },
      { label: t('menu.files'), icon: 'folder', run: () => setPanelTab('files') },
      { label: t('menu.code'), icon: 'diff', run: () => setPanelTab('code') },
      { label: t('menu.terminal'), icon: 'terminal', run: () => setPanelTab('terminal') },
      { sep: true },
      { label: t('menu.phone'), icon: 'phone', run: toggleRemotePage },
    ],
  },
  {
    key: 'help',
    label: t('menu.help'),
    items: [
      { label: t('menu.about'), icon: 'sparkle', run: () => (about.value = true) },
      { label: t('menu.checkUpdate'), icon: 'download', run: openUpdate },
      { label: t('menu.shortcuts'), icon: 'command', run: () => (about.value = true) },
    ],
  },
])

/** 当前打开的顶级菜单的菜单项（一次只开一个） */
const curItems = computed<Item[]>(() => menus.value.find((m) => m.key === open.value)?.items || [])

/* ---------------- 关于面板 ---------------- */
/** 全局快捷键直接读注册表（lib/hotkeys.ts），再加两条不是全局组合键的 */
const shortcuts = computed(() => [
  ...hotkeyHelp().map((h) => [h.keys, h.label] as [string, string]),
  ['Space', t('about.holdSpace')],
  ['Enter', t('about.send')],
])

onMounted(async () => {
  try {
    const api = (window as any).aivoiceShell
    if (api?.appVersion) appVer.value = await api.appVersion()
  } catch {
    /* 浏览器 / 源码模式没有版本接口 */
  }
})
</script>

<template>
  <header class="tb">
    <div class="tb-brand" title="SCODE">
      <Logo :size="19" />
      <span class="tb-name">SCODE</span>
    </div>

    <!-- Kimi Code 式：菜单拆成 文件 / 编辑 / 视图 / 帮助 四项，各自下拉 -->
    <nav class="tb-menus">
      <div v-for="m in menus" :key="m.key" class="tb-m">
        <button class="tb-mbtn" :class="{ on: open === m.key }" @click="toggle(m.key, $event)">{{ m.label }}</button>
      </div>
    </nav>

    <div class="tb-space" />

    <!-- 检测到新版本才出现的黄底胶囊「更新」，点击弹版本更新面板 -->
    <button v-if="showUpdate" class="tb-update" @click="openUpdate" :title="t('menu.updateTip', { version: upd.version || '' })">
      <Icon name="download" :size="12" /> <span>{{ t('menu.update') }}</span>
    </button>
  </header>

  <!-- 菜单栏下拉：不铺背板，开着菜单时点另一个顶级项直接换菜单 -->
  <UiMenu :open="!!open" :anchor="menuAnchor" :min-width="214" :backdrop="false" :label="t('menu.ariaLabel')" @close="close">
    <template v-for="(it, i) in curItems" :key="i">
      <UiMenuSep v-if="it.sep" />
      <UiMenuItem v-else :hint="it.hint" @click="run(it)">
        <template v-if="it.icon" #icon><Icon :name="it.icon" :size="14" /></template>{{ it.label }}
      </UiMenuItem>
    </template>
  </UiMenu>

  <UiModal :open="about" :width="400" closable z="calc(var(--z-modal) + 40)" :label="t('menu.about')" @close="about = false">
    <div class="about-head">
      <div>
        <div class="about-name">SCODE</div>
        <div class="about-ver">v{{ appVer || '1.0.0' }} · {{ t('about.tagline') }}</div>
      </div>
    </div>
    <div class="about-sub">{{ t('about.sub') }}</div>
    <div class="about-keys">
      <div v-for="k in shortcuts" :key="k[0]" class="about-key">
        <span class="ak-name">{{ k[1] }}</span>
        <kbd>{{ k[0] }}</kbd>
      </div>
    </div>
    <div class="about-foot">{{ t('about.foot') }}</div>
  </UiModal>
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
  z-index: calc(var(--z-scrim) + 5);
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

/* 下拉菜单的定位 / 外观 / 进退场 / 关闭交给 UiMenu + UiMenuItem；关于面板的外壳交给 UiModal */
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

/* 更新胶囊：检测到新版本才出现，黄底、胶囊形，点击弹更新面板 */
.tb-update {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 11px;
  border-radius: 999px;
  background: #e3b341;
  border: 1px solid #d1a32f;
  color: #241a00;
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
}
.tb-update:hover {
  background: #eec255;
}
</style>
