<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { state, ui, saveStore, newConv, toast, type Conv, type Workspace } from '../lib/state'
import { closeDrawer, openSettings, openPairSheet, loadWorkspaces, openWsSheet, openSkills } from '../lib/api'
import { resumeStoredTasks } from '../lib/chat'

/**
 * 标题超长时的「朦胧带过」：右缘 22px 渐隐（ChatGPT 侧栏式），溢出才 Fade，
 * 由 ResizeObserver 在挂载 / 抽屉宽度变化 / 改名后重算。
 */
const fadeRO = typeof ResizeObserver !== 'undefined' ? new ResizeObserver((entries) => {
  for (const e of entries) {
    const el = e.target as HTMLElement
    el.classList.toggle('fade', el.scrollWidth > el.clientWidth + 2)
  }
}) : null
function checkFade(el: HTMLElement) {
  requestAnimationFrame(() => el.classList.toggle('fade', el.scrollWidth > el.clientWidth + 2))
}
const vFade = {
  mounted(el: HTMLElement) {
    fadeRO?.observe(el)
    checkFade(el)
  },
  updated: checkFade,
  unmounted(el: HTMLElement) {
    fadeRO?.unobserve(el)
  },
}

const query = ref('')

/* 抽屉打开时顺手拉一次工作区列表（一级分组的数据源） */
watch(
  () => ui.drawer,
  (open) => {
    if (open) void loadWorkspaces()
  },
  { immediate: true },
)

const folderNames = computed(() => {
  const set = new Set<string>()
  for (const c of state.convs) {
    if (c.folder) set.add(c.folder)
  }
  return [...set].sort()
})

const filtered = computed(() => {
  let list = state.convs
  const ff = state.folderFilter
  if (ff === '__ungrouped__') list = list.filter((c) => !c.folder)
  else if (ff) list = list.filter((c) => c.folder === ff)
  const q = query.value.trim().toLowerCase()
  // 运行中的对话置顶：手机端切后台回来先看到还在干活的那个
  list = [...list].sort((a, b) => {
    const rank = (c: Conv) => (state.streamingConvId === c.id ? 3 : c.resumeTasks?.length ? 2 : 0)
    const ar = rank(a)
    const br = rank(b)
    if (ar !== br) return br - ar
    return (b.ts || 0) - (a.ts || 0)
  })
  if (!q) return list
  return list.filter(
    (c) =>
      (c.title || '').toLowerCase().includes(q) ||
      c.messages.some((m) => (m.content || '').toLowerCase().includes(q)),
  )
})

/* 一级：工作区分组；二级：绑定该工作区的对话（WorkBuddy 式统一分类） */
const wsGroups = computed(() => {
  const q = query.value.trim().toLowerCase()
  const byId = new Map<string, { w: Workspace; convs: Conv[] }>()
  for (const w of state.workspaces) byId.set(w.id, { w, convs: [] })
  for (const c of filtered.value) {
    if (c.ws && byId.has(c.ws)) byId.get(c.ws)!.convs.push(c)
  }
  const groups = [...byId.values()]
  // 搜索模式下只显示有匹配对话的工作区，避免一排空标题
  return q ? groups.filter((g) => g.convs.length > 0) : groups
})

const wsCollapsed = ref(new Set<string>())
function toggleWs(id: string) {
  const s = new Set(wsCollapsed.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  wsCollapsed.value = s
}

function newWsConv(w: Workspace) {
  newConv(undefined, w)
  closeDrawer()
}

function onManageWs() {
  closeDrawer()
  openWsSheet()
}

const starred = computed(() => filtered.value.filter((c) => c.starred && !c.ws))
const others = computed(() => filtered.value.filter((c) => !c.starred && !c.ws))
const hasStarred = computed(() => state.convs.some((c) => c.starred && !c.ws))

function pick(id: string) {
  state.activeId = id
  saveStore()
  closeDrawer()
}

function resumeLabel(c: Conv) {
  const count = c.resumeTasks?.length || 0
  if (!count) return ''
  const expired = c.resumeTasks?.some((task) => task.status === 'expired')
  return `${expired ? '已过期' : '待恢复'}${count > 1 ? ` ${count}` : ''} · 继续`
}

function continueStored(id: string) {
  if (state.streaming) {
    toast('当前回答结束后再继续')
    return
  }
  state.activeId = id
  saveStore()
  closeDrawer()
  void resumeStoredTasks(id)
}

function del(id: string, e: Event) {
  e.stopPropagation()
  state.deletedIds.push(id) // 记墓碑，同步时其它设备一起删
  state.convs = state.convs.filter((x) => x.id !== id)
  if (state.activeId === id) state.activeId = state.convs[0]?.id || ''
  saveStore(true)
}

function moveFolder(c: { id: string; folder?: string }, e: Event) {
  e.stopPropagation()
  const name = window.prompt('移动到文件夹（留空 = 移出文件夹）', c.folder || '')
  if (name === null) return
  c.folder = name.trim().slice(0, 40) || undefined
  saveStore(true)
}

function addFolder() {
  const name = window.prompt('新建文件夹名称')
  if (name && name.trim()) state.folderFilter = name.trim().slice(0, 40)
}

function star(id: string, e: Event) {
  e.stopPropagation()
  const c = state.convs.find((x) => x.id === id)
  if (!c) return
  c.starred = !c.starred
  saveStore()
}

function onNew() {
  const ff = state.folderFilter
  newConv(ff && ff !== '__ungrouped__' ? ff : undefined)
  closeDrawer()
}

function onSettings() {
  closeDrawer()
  openSettings(false)
}

function onPair() {
  closeDrawer()
  openPairSheet()
}

function onPlugins() {
  closeDrawer()
  openSkills()
}
</script>

<template>
  <aside id="drawer" :class="{ open: ui.drawer }" :inert="!ui.drawer">
    <div class="drawer-head">
      <div class="drawer-title">对话</div>
      <button class="icon-btn" aria-label="设置" @click="onSettings">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2 2 2 0 1 1-4 0 1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15a2 2 0 1 1 0-4 1.7 1.7 0 0 0 1.4-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 4a2 2 0 1 1 4 0 1.7 1.7 0 0 0 2.9 1.4l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 21 11a2 2 0 1 1 0 4z" /></svg>
      </button>
    </div>

    <button class="new-chat-btn" @click="onNew">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
      新建对话
    </button>

    <div class="conv-search">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
      <input v-model="query" type="text" placeholder="搜索对话" autocapitalize="off" autocorrect="off" spellcheck="false" />
      <button v-if="query" @click="query = ''" aria-label="清空">×</button>
    </div>

    <div class="folder-chips">
      <button :class="{ on: state.folderFilter === '' }" @click="state.folderFilter = ''">全部</button>
      <button :class="{ on: state.folderFilter === '__ungrouped__' }" @click="state.folderFilter = '__ungrouped__'">未分组</button>
      <button v-for="f in folderNames" :key="f" :class="{ on: state.folderFilter === f }" @click="state.folderFilter = f">{{ f }}</button>
      <button class="add" aria-label="新建文件夹" @click="addFolder">＋</button>
    </div>

    <div class="conv-list">
      <template v-if="filtered.length || wsGroups.length">
        <!-- 一级：工作区（绑定它的对话作为二级条目） -->
        <template v-if="wsGroups.length">
          <div class="ws-sec-head">
            <span>工作区</span>
            <button @click="onManageWs">管理</button>
          </div>
          <div v-for="g in wsGroups" :key="g.w.id" class="ws-group">
            <div class="ws-head" role="button" tabindex="0" @click="toggleWs(g.w.id)" @keydown.enter.prevent="toggleWs(g.w.id)">
              <svg class="chev" :class="{ open: !wsCollapsed.has(g.w.id) }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6" /></svg>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
              <span class="ws-name">{{ g.w.name }}</span>
              <span v-if="g.w.exists === false" class="ws-missing">文件夹不在了</span>
              <span class="ws-count">{{ g.convs.length }}</span>
              <button class="ws-add" aria-label="在此工作区新建对话" @click.stop="newWsConv(g.w)">＋</button>
            </div>
            <template v-if="!wsCollapsed.has(g.w.id)">
              <div
                v-for="c in g.convs"
                :key="c.id"
                class="conv-item ws-sub"
                :class="{ active: c.id === state.activeId }"
                tabindex="0"
                role="button"
                @click="pick(c.id)"
                @keydown.enter.prevent="pick(c.id)"
              >
                <span class="t" v-fade>{{ c.title || '新对话' }}</span>
                <button v-if="resumeLabel(c)" class="resume-state" :class="{ expired: c.resumeTasks?.some((task) => task.status === 'expired') }" @click.stop="continueStored(c.id)">{{ resumeLabel(c) }}</button>
                <button class="star" :class="{ on: c.starred }" :aria-label="c.starred ? '取消收藏' : '收藏'" @click="star(c.id, $event)">
                  <svg v-if="c.starred" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.1 6.5L12 17.4 6.2 20.5l1.1-6.5L2.5 9.4l6.6-.9z" /></svg>
                  <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.1 6.5L12 17.4 6.2 20.5l1.1-6.5L2.5 9.4l6.6-.9z" /></svg>
                </button>
                <button class="del" aria-label="删除" @click="del(c.id, $event)">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
                </button>
              </div>
              <div v-if="!g.convs.length" class="ws-empty">还没有对话，点右边 ＋ 新建</div>
            </template>
          </div>
        </template>

        <template v-if="starred.length">
          <div class="group-label">已收藏</div>
          <div v-for="c in starred" :key="c.id" class="conv-item" :class="{ active: c.id === state.activeId }" tabindex="0" role="button" @click="pick(c.id)" @keydown.enter.prevent="pick(c.id)">
            <span class="t" v-fade>{{ c.title || '新对话' }}</span>
            <button v-if="resumeLabel(c)" class="resume-state" :class="{ expired: c.resumeTasks?.some((task) => task.status === 'expired') }" @click.stop="continueStored(c.id)">{{ resumeLabel(c) }}</button>
            <button class="star on" aria-label="取消收藏" @click="star(c.id, $event)">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.1 6.5L12 17.4 6.2 20.5l1.1-6.5L2.5 9.4l6.6-.9z" /></svg>
            </button>
            <button class="fold" :class="{ has: !!c.folder }" aria-label="移动到文件夹" @click="moveFolder(c, $event)">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
            </button>
            <button class="del" aria-label="删除" @click="del(c.id, $event)">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
            </button>
          </div>
        </template>
        <div v-if="others.length && (hasStarred || query || wsGroups.length)" class="group-label">{{ wsGroups.length ? '普通对话' : hasStarred ? '全部对话' : '对话' }}</div>
        <div v-for="c in others" :key="c.id" class="conv-item" :class="{ active: c.id === state.activeId }" tabindex="0" role="button" @click="pick(c.id)" @keydown.enter.prevent="pick(c.id)">
          <span class="t" v-fade>{{ c.title || '新对话' }}</span>
          <button v-if="resumeLabel(c)" class="resume-state" :class="{ expired: c.resumeTasks?.some((task) => task.status === 'expired') }" @click.stop="continueStored(c.id)">{{ resumeLabel(c) }}</button>
          <button class="star" aria-label="收藏" @click="star(c.id, $event)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.1 6.5L12 17.4 6.2 20.5l1.1-6.5L2.5 9.4l6.6-.9z" /></svg>
          </button>
          <button class="fold" :class="{ has: !!c.folder }" aria-label="移动到文件夹" @click="moveFolder(c, $event)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
          </button>
          <button class="del" aria-label="删除" @click="del(c.id, $event)">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
      </template>
      <div v-else class="none">{{ query ? '没有匹配的对话' : '还没有对话' }}</div>
    </div>

    <div class="drawer-foot">
      <a href="#" @click.prevent="onPair">手机连接</a>
      <a href="#" @click.prevent="onPlugins">插件中心</a>
      <a href="#" @click.prevent="onSettings">设置</a>
    </div>
  </aside>
</template>

<style scoped>
.drawer-foot {
  display: flex;
  gap: 22px;
}
.drawer-foot a {
  flex: none;
}
.folder-chips {
  display: flex;
  gap: 5px;
  padding: 0 12px 10px;
  overflow-x: auto;
  scrollbar-width: none;
}
.folder-chips::-webkit-scrollbar {
  display: none;
}
.folder-chips button {
  flex: none;
  height: 26px;
  padding: 0 11px;
  border-radius: 13px;
  font-size: 12px;
  color: var(--txt-dim);
  background: var(--surface);
  border: 1px solid var(--line);
}
.folder-chips button.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.folder-chips button.add {
  color: var(--txt-faint);
}
.conv-item .fold {
  color: var(--txt-faint);
  padding: 2px 4px;
  flex: none;
  display: flex;
}
.conv-item .fold.has {
  color: var(--accent);
}
.conv-search {
  display: flex; align-items: center; gap: 8px;
  margin: 0 12px 10px; padding: 0 11px; height: 38px;
  border-radius: 11px; background: var(--surface); color: var(--txt-faint);
}
.conv-search input { flex: 1; min-width: 0; font-size: 13.5px; color: var(--txt); background: none; border: 0; outline: none; }
.conv-search button { font-size: 18px; color: var(--txt-faint); }
.group-label { padding: 10px 12px 4px; font-size: 11px; letter-spacing: .08em; color: var(--txt-faint); }
.star { color: var(--txt-faint); padding: 2px 4px; flex: none; display: flex; }
.star.on { color: #e8b339; }
.resume-state {
  flex: none;
  padding: 3px 7px;
  border-radius: 7px;
  border: 1px solid rgba(var(--accent-rgb), .35);
  background: rgba(var(--accent-rgb), .1);
  color: var(--accent-text);
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}
.resume-state.expired {
  border-color: rgba(var(--danger-rgb, 255, 107, 107), .4);
  background: rgba(var(--danger-rgb, 255, 107, 107), .1);
  color: var(--danger);
}
.none { padding: 16px 12px; color: var(--txt-faint); font-size: 13px; }

/* 工作区一级分组 / 二级对话 */
.ws-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px 2px;
  font-size: 11px;
  letter-spacing: .08em;
  color: var(--txt-faint);
}
.ws-sec-head button {
  font-size: 11px;
  color: var(--accent-text);
  padding: 2px 4px;
}
.ws-head {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 12px;
  text-align: left;
  color: var(--txt);
}
.ws-head:active {
  background: rgba(var(--w-rgb), 0.06);
}
.ws-head .chev {
  flex: none;
  color: var(--txt-faint);
  transition: transform .18s;
}
.ws-head .chev.open {
  transform: rotate(90deg);
}
.ws-head > svg {
  flex: none;
  color: var(--txt-faint);
}
.ws-name {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ws-missing {
  flex: none;
  font-size: 10.5px;
  color: #d9534f;
}
.ws-count {
  flex: none;
  font-size: 11px;
  color: var(--txt-faint);
  font-variant-numeric: tabular-nums;
}
.ws-add {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  color: var(--txt-dim);
  background: var(--surface);
  border: 1px solid var(--line);
}
.ws-empty {
  padding: 2px 12px 8px 33px;
  font-size: 12px;
  color: var(--txt-faint);
}
.conv-item.ws-sub {
  padding-left: 33px;
}
</style>
