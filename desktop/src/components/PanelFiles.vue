<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { state, activeConv, toast } from '../lib/state'
import {
  wsTreeChildren,
  wsFile,
  wsFileRawUrl,
  isImageFileName,
  openCodeViewer,
  openWsSheet,
  wsMkdir,
  wsNewFile,
  wsRename,
  wsDelete,
  wsReveal,
  type WsTreeEntry,
} from '../lib/api'
import { highlightLines, langOf } from '../lib/codehl'
import { copyText } from '../lib/clipboard'
import Icon from './Icon.vue'
import FileIcon from './FileIcon.vue'
import UiMenu from './ui/UiMenu.vue'
import UiMenuItem from './ui/UiMenuItem.vue'
import UiMenuSep from './ui/UiMenuSep.vue'
import UiConfirm from './ui/UiConfirm.vue'

/**
 * 右面板「文件」页（VSCode 资源管理器式）：
 *   - 浏览：缩进引导线 + 类型图标 + 悬停操作 + 右键菜单（新建/重命名/删除/在文件夹中显示）
 *   - 阅读：整页只读预览，顶栏「← 返回」回列表，⤢ 进全屏代码阅读器
 */
interface Node {
  p: string
  name: string
  dir: boolean
  depth: number
  size?: number
  cut?: boolean
}

const ws = computed(() => {
  const c = activeConv()
  const byConv = c?.ws ? state.workspaces.find((w) => w.id === c.ws) : null
  return byConv || state.workspaces[0] || null
})

/* ---------------- 文件树 ---------------- */
const flat = ref<Node[]>([])
const expanded = ref(new Set<string>())
const loading = ref(false)
const treeErr = ref('')
let loadSeq = 0

/* 懒加载：flat 只存已加载的节点；expanded 存展开的目录；loaded 存已拉过子项的目录。
   展开未加载的目录时才请求 /tree/children，避免大工程一次性扫全被 600 条截断。 */
const loaded = ref(new Set<string>())

async function loadTree() {
  const w = ws.value
  const seq = ++loadSeq
  if (!w) {
    flat.value = []
    return
  }
  loading.value = true
  treeErr.value = ''
  try {
    const entries: WsTreeEntry[] = await wsTreeChildren(w.id, '')
    if (seq !== loadSeq) return
    // 刷新时保留用户已展开的目录：按路径层级逐级恢复（父先加载，子才找得到）
    const prevExpanded = expanded.value.size ? [...expanded.value] : null
    flat.value = entries.map((e) => ({
      p: e.p, name: e.n || e.p.split('/').pop() || e.p, dir: e.d, depth: 0, size: e.s,
    }))
    loaded.value = new Set(['']) // 根目录已加载
    expanded.value = new Set(prevExpanded || flat.value.filter((n) => n.dir).map((n) => n.p))
    if (!prevExpanded) {
      // 首次进入：顶层目录默认展开，必须同步把它们的子项拉下来，
      // 否则箭头是打开的但下面一片空白，看起来像「有文件却没展开」。
      for (const n of flat.value) if (n.dir) await ensureChildren(n)
    }
    if (prevExpanded) {
      const paths = [...new Set(prevExpanded.map((p) => p.split('/')))].sort((a, b) => a.length - b.length)
      const restore = async (seq2: number) => {
        for (const parts of paths) {
          if (seq2 !== loadSeq) return
          for (let i = 1; i <= parts.length; i++) {
            const pp = parts.slice(0, i).join('/')
            if (loaded.value.has(pp)) continue
            const node = flat.value.find((n) => n.p === pp)
            if (node?.dir) {
              await ensureChildren(node)
              if (seq2 !== loadSeq) return
            }
          }
        }
      }
      void restore(seq)
    }
  } catch (e: any) {
    if (seq === loadSeq) treeErr.value = e?.message || String(e)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

/** 展开某目录时懒加载它的直接子项；返回后由 visible 自动显示。 */
async function ensureChildren(n: Node): Promise<void> {
  if (!n.dir || loaded.value.has(n.p)) return
  const w = ws.value
  if (!w) return
  loaded.value.add(n.p) // 先标记，防重复请求
  try {
    const entries = await wsTreeChildren(w.id, n.p)
    // 在 flat 中该节点之后插入子项（按深度排序的先序位置）
    const idx = flat.value.findIndex((x) => x.p === n.p)
    if (idx >= 0) {
      const kids: Node[] = entries.map((e) => ({
        p: e.p, name: e.n || e.p.split('/').pop() || e.p, dir: e.d, depth: n.depth + 1, size: e.s,
      }))
      flat.value.splice(idx + 1, 0, ...kids)
    }
  } catch (e: any) {
    treeErr.value = e?.message || String(e)
  }
}

const visible = computed<Node[]>(() => {
  const out: Node[] = []
  let hideAbove = -1
  for (const n of flat.value) {
    if (n.cut) {
      out.push(n)
      continue
    }
    if (n.depth <= hideAbove) hideAbove = -1
    if (hideAbove >= 0 && n.depth > hideAbove) continue
    out.push(n)
    if (n.dir && !expanded.value.has(n.p)) hideAbove = n.depth
  }
  return out
})

function toggleDir(n: Node) {
  const s = new Set(expanded.value)
  if (s.has(n.p)) s.delete(n.p)
  else {
    s.add(n.p)
    void ensureChildren(n) // 展开时按需拉子项
  }
  expanded.value = s
}

/* ---------------- 文件预览（阅读状态） ---------------- */
const sel = ref('') // 空 = 浏览模式；非空 = 正在读这个文件
const fileText = ref('')
const fileLoading = ref(false)
const fileErr = ref('')
const truncated = ref(false)
const MAX_LINES = 1200
const isImg = computed(() => isImageFileName(sel.value))
const imgUrl = ref('')
const imgSize = ref(0)
const imgDim = ref('')
const imgRaw = ref(false)
const imgZoomOpen = ref(false)
const lang = computed(() => (isImg.value ? (selName.value.split('.').pop() || 'img') : langOf(sel.value)))
const lines = computed(() => (fileText.value && !isImg.value ? highlightLines(fileText.value, lang.value).slice(0, MAX_LINES) : []))
const lineTotal = computed(() => (fileText.value && !isImg.value ? fileText.value.split('\n').length : 0))
const selName = computed(() => sel.value.split('/').pop() || sel.value)
const fmtImgSize = (b: number) => (!b ? '' : b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB')

function onImgLoaded(e: Event) {
  const el = e.target as HTMLImageElement | null
  if (el?.naturalWidth) imgDim.value = `${el.naturalWidth}×${el.naturalHeight}`
}

async function openFile(n: Node) {
  if (n.dir) {
    toggleDir(n)
    return
  }
  const w = ws.value
  if (!w || !n.p) return
  sel.value = n.p
  fileText.value = ''
  fileLoading.value = true
  fileErr.value = ''
  imgDim.value = ''
  imgRaw.value = false
  if (isImageFileName(n.name)) {
    imgSize.value = n.size || 0
    imgUrl.value = wsFileRawUrl(w.id, n.p, true)
    fileLoading.value = false
    return
  }
  imgUrl.value = ''
  imgSize.value = 0
  try {
    const f = await wsFile(w.id, n.p)
    fileText.value = f.text || ''
    truncated.value = !!f.truncated
  } catch (e: any) {
    fileErr.value = e?.message || String(e)
    fileText.value = ''
  } finally {
    fileLoading.value = false
  }
}

async function reloadFile() {
  const w = ws.value
  if (!w || !sel.value) return
  fileLoading.value = true
  fileErr.value = ''
  if (isImg.value) {
    imgDim.value = ''
    imgUrl.value = wsFileRawUrl(w.id, sel.value, true)
    fileLoading.value = false
    return
  }
  try {
    const f = await wsFile(w.id, sel.value)
    fileText.value = f.text || ''
    truncated.value = !!f.truncated
  } catch (e: any) {
    fileErr.value = e?.message || String(e)
  } finally {
    fileLoading.value = false
  }
}

function backToList() {
  sel.value = ''
  fileText.value = ''
  imgUrl.value = ''
  imgZoomOpen.value = false
}

function openInViewer() {
  const w = ws.value
  if (w && sel.value) void openCodeViewer(w.id, sel.value, true)
}

/* ---------------- 在右视图「预览」页渲染 ----------------
   可预览 = 浏览器能直接渲染的网页/标记/矢量/位图/PDF。
   走 aivoice-preview 自定义事件：RightPanel 常驻监听，收到后自动切到预览页并传内容；
   PanelPreview 按扩展名决定 srcdoc / URL 渲染。文本文件仍走代码阅读器。 */
const PREVIEW_EXT = /\.(html?|svg|md|markdown|png|jpe?g|gif|webp|bmp|pdf)$/i
function previewable(name: string) {
  return PREVIEW_EXT.test(name || '')
}
async function previewInPanel(path: string) {
  const w = ws.value
  if (!w || !path) return
  const name = path.split('/').pop() || path
  const staticUrl = `/api/preview/${w.id}/${path.split('/').map(encodeURIComponent).join('/')}`
  // HTML/SVG/图片/PDF 都走服务端静态资源 URL：相对路径的 CSS/JS 才能加载，
  // 否则 srcdoc 基准是 about:srcdoc，游戏页只剩白底纯文字。只有 MD 需要读文本转 HTML。
  const isMd = /\.(md|markdown)$/i.test(name)
  let content = ''
  if (isMd) {
    try {
      const f = await wsFile(w.id, path)
      content = f.text || ''
      if (f.truncated) toast(t('文件较大，预览可能不完整'))
    } catch (e: any) {
      toast(e?.message || t('读取失败'))
      return
    }
  }
  window.dispatchEvent(new CustomEvent('aivoice-preview', {
    detail: { url: staticUrl, content, wsid: w.id },
  }))
  closeMenu()
}

/* 软换行：窄面板下默认开（长行自动折行，不用到底部横向拖）；记忆在 localStorage，可一键关回编辑器式横向滚动 */
const LS_WRAP = 'aivoice.pfwrap'
const wrap = ref(localStorage.getItem(LS_WRAP) !== '0')
function toggleWrap() {
  wrap.value = !wrap.value
  try {
    localStorage.setItem(LS_WRAP, wrap.value ? '1' : '0')
  } catch {
    /* 忽略 */
  }
}

/* 切换工作区 → 重置回浏览态；AI 读写文件后 → 刷新树（不打断正在看的文件） */
watch(
  () => ws.value?.id,
  () => {
    sel.value = ''
    fileText.value = ''
    imgUrl.value = ''
    imgZoomOpen.value = false
    void loadTree()
  },
)
const conv = computed(() => activeConv())
watch(
  () => [conv.value?.id, conv.value?.ws, conv.value?.messages.length] as const,
  () => {
    if (ws.value) void loadTree()
  },
)
onMounted(() => void loadTree())

/* ---------------- 右键菜单 / 重命名 / 新建 / 删除 ---------------- */
const menu = ref<{ x: number; y: number; node: Node | null } | null>(null)
const menuNode = computed(() => menu.value?.node ?? null)
const renaming = ref<{ p: string; name: string } | null>(null)
const creating = ref<{ parent: string; dir: boolean; name: string } | null>(null)
const confirmNode = ref<Node | null>(null)
const busy = ref(false)

function openMenu(e: MouseEvent, node: Node | null) {
  e.preventDefault()
  e.stopPropagation()
  // 放不下时 UiMenu 会自己翻面 / 夹进视口，这里只记光标位置
  menu.value = { x: e.clientX, y: e.clientY, node }
  if (node && node.dir) expanded.value.add(node.p)
}
function closeMenu() {
  menu.value = null
}

function startRename(n: Node) {
  closeMenu()
  renaming.value = { p: n.p, name: n.name }
  nextTick(() => {
    const el = document.querySelector<HTMLInputElement>('.pf-rename-input')
    if (!el) return
    el.focus()
    const dot = n.dir ? -1 : n.name.lastIndexOf('.')
    el.setSelectionRange(0, dot > 0 ? dot : n.name.length)
  })
}

async function commitRename() {
  const r = renaming.value
  const w = ws.value
  if (!r || !w) return
  const name = r.name.trim()
  if (!name || name === r.p.split('/').pop()) {
    renaming.value = null
    return
  }
  busy.value = true
  try {
    const res = await wsRename(w.id, r.p, name)
    const newPath = res.path || ''
    // 展开态与当前阅读的文件跟着改名
    const s = new Set<string>()
    for (const p of expanded.value) {
      if (p === r.p) s.add(newPath)
      else if (p.startsWith(r.p + '/')) s.add(newPath + p.slice(r.p.length))
      else s.add(p)
    }
    expanded.value = s
    if (sel.value === r.p) sel.value = newPath
    renaming.value = null
    await loadTree()
  } catch (e: any) {
    toast(e?.message || t('重命名失败'), 4000)
  } finally {
    busy.value = false
  }
}

function startCreate(dir: boolean, parentNode?: Node | null) {
  closeMenu()
  const parent = parentNode ? parentNode.p : ''
  if (parent) expanded.value.add(parent)
  creating.value = { parent, dir, name: '' }
  nextTick(() => document.querySelector<HTMLInputElement>('.pf-create-input')?.focus())
}

async function commitCreate() {
  const c = creating.value
  const w = ws.value
  if (!c || !w) return
  const name = c.name.trim()
  if (!name) {
    creating.value = null
    return
  }
  const path = c.parent ? `${c.parent}/${name}` : name
  busy.value = true
  try {
    if (c.dir) await wsMkdir(w.id, path)
    else await wsNewFile(w.id, path)
    if (c.parent) expanded.value.add(c.parent)
    creating.value = null
    await loadTree()
  } catch (e: any) {
    toast(e?.message || t('创建失败'), 4000)
  } finally {
    busy.value = false
  }
}

function askDelete(n: Node) {
  closeMenu()
  confirmNode.value = n
}

async function doDelete() {
  const n = confirmNode.value
  const w = ws.value
  if (!n || !w) return
  busy.value = true
  try {
    await wsDelete(w.id, n.p)
    confirmNode.value = null
    if (sel.value === n.p) backToList()
    await loadTree()
    toast(t('已删除 {name}（数据目录 ws_trash 里可找回）', { name: n.name }), 4000)
  } catch (e: any) {
    toast(e?.message || t('删除失败'), 4000)
  } finally {
    busy.value = false
  }
}

async function reveal(n: Node) {
  closeMenu()
  const w = ws.value
  if (!w) return
  try {
    await wsReveal(w.id, n.p)
  } catch (e: any) {
    toast(e?.message || t('打开失败'), 3000)
  }
}

async function copyPath(n: Node) {
  closeMenu()
  try {
    await copyText(n.p)
    toast(t('已复制相对路径'), 1800)
  } catch {
    toast(t('复制失败'), 2000)
  }
}

function collapseAll() {
  expanded.value = new Set()
}

/* 行内输入框的全局收尾：Esc 取消（菜单 / 删除确认由 UiMenu / UiModal 自己收） */
function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (imgZoomOpen.value) imgZoomOpen.value = false
  else if (renaming.value) renaming.value = null
  else if (creating.value) creating.value = null
}
onMounted(() => {
  window.addEventListener('keydown', onKey)
})
</script>

<template>
  <div class="pf">
    <template v-if="ws">
      <!-- 浏览态：整棵树 -->
      <div v-if="!sel" class="pf-tree">
        <div class="pf-tree-head">
          <span class="pf-ws" :title="ws.path"><Icon name="folder" :size="13" />{{ ws.name }}</span>
          <span class="pf-acts">
            <button class="pf-mini" :title="t('新建文件')" @click="startCreate(false)"><Icon name="plus" :size="14" /></button>
            <button class="pf-mini" :title="t('新建文件夹')" @click="startCreate(true)"><Icon name="folder-plus" :size="14" /></button>
            <button class="pf-mini" :title="t('全部折叠')" @click="collapseAll"><Icon name="collapse" :size="14" /></button>
            <button class="pf-mini" :title="t('刷新')" @click="loadTree"><Icon name="refresh" :size="13" /></button>
          </span>
        </div>
        <div class="pf-list" @contextmenu.self.prevent="openMenu($event, null)">
          <div v-if="loading" class="pf-note">{{ t('读取文件树…') }}</div>
          <div v-else-if="treeErr" class="pf-note err">{{ treeErr }}</div>
          <div v-else-if="!visible.length" class="pf-note">{{ t('空文件夹') }}</div>

          <!-- 根目录新建输入 -->
          <div v-if="creating && creating.parent === ''" class="pf-row creating" :style="{ paddingLeft: '8px' }">
            <span class="chev-sp"></span>
            <FileIcon :name="creating.name" :dir="creating.dir" :size="16" />
            <input
              v-model="creating.name"
              class="pf-create-input"
              :placeholder="creating.dir ? t('新文件夹名，回车确认') : t('新文件名，回车确认')"
              @keydown.enter.prevent="commitCreate"
              @keydown.esc.prevent="creating = null"
              @blur="commitCreate"
            />
          </div>

          <template v-for="n in visible" :key="n.p || '__cut'">
            <div
              v-if="!n.cut"
              class="pf-row"
              :class="{ dir: n.dir, on: n.p === sel }"
              :style="{ paddingLeft: 8 + n.depth * 12 + 'px' }"
              :title="n.p"
              @click="openFile(n)"
              @contextmenu="openMenu($event, n)"
            >
              <!-- 缩进引导线（VSCode 同款） -->
              <span
                v-for="d in n.depth"
                :key="d"
                class="pf-guide"
                :style="{ left: 8 + (d - 1) * 12 + 6 + 'px' }"
              ></span>
              <Icon v-if="n.dir" name="chevron-right" :size="11" class="chev" :class="{ open: expanded.has(n.p) }" />
              <span v-else class="chev-sp"></span>
              <FileIcon v-if="n.dir" :name="n.name" dir :open="expanded.has(n.p)" :size="16" />
              <FileIcon v-else :name="n.name" :size="16" />

              <input
                v-if="renaming && renaming.p === n.p"
                v-model="renaming.name"
                class="pf-rename-input"
                @click.stop
                @keydown.enter.prevent="commitRename"
                @keydown.esc.prevent="renaming = null"
                @blur="commitRename"
              />
              <span v-else class="n">{{ n.name }}</span>

              <button
                v-if="!n.dir && previewable(n.name)"
                class="pf-row-act pf-row-preview"
                :title="t('在右视图预览')"
                @click.stop="previewInPanel(n.p)"
              >
                <Icon name="globe" :size="13" />
              </button>
              <button class="pf-row-act" :title="t('更多操作')" @click.stop="openMenu($event, n)">
                <Icon name="more" :size="13" />
              </button>
            </div>

            <!-- 该文件夹下的新建输入 -->
            <div
              v-if="creating && creating.parent === n.p && n.dir"
              class="pf-row creating"
              :style="{ paddingLeft: 8 + (n.depth + 1) * 12 + 'px' }"
            >
              <span class="chev-sp"></span>
              <FileIcon :name="creating.name" :dir="creating.dir" :size="16" />
              <input
                v-model="creating.name"
                class="pf-create-input"
                :placeholder="creating.dir ? t('新文件夹名，回车确认') : t('新文件名，回车确认')"
                @keydown.enter.prevent="commitCreate"
                @keydown.esc.prevent="creating = null"
                @blur="commitCreate"
              />
            </div>
          </template>
        </div>
      </div>

      <!-- 阅读态：整页预览 -->
      <div v-else class="pf-view">
        <div class="pf-view-head">
          <button class="pf-mini" :title="t('返回文件列表')" @click="backToList"><Icon name="back" :size="14" /></button>
          <FileIcon :name="selName" :size="16" />
          <span class="pf-name" :title="sel">{{ sel }}</span>
          <span v-if="!fileLoading && !fileErr && isImg" class="pf-meta">{{ lang.toUpperCase() }}<template v-if="imgDim"> · {{ imgDim }}</template><template v-if="imgSize"> · {{ fmtImgSize(imgSize) }}</template></span>
          <span v-else-if="!fileLoading && !fileErr" class="pf-meta">{{ lang === 'txt' ? t('纯文本') : lang.toUpperCase() }} · {{ lineTotal }} {{ t('行') }}</span>
          <button v-if="isImg && imgUrl" class="pf-mini" :title="t('全屏大图查看（Esc 关闭）')" @click="imgZoomOpen = true"><Icon name="external" :size="13" /></button>
          <button v-if="previewable(selName)" class="pf-mini" :title="t('在右视图预览（渲染效果）')" @click="previewInPanel(sel)"><Icon name="globe" :size="13" /></button>
          <button v-if="!isImg" class="pf-mini" :class="{ on: wrap }" :title="wrap ? t('关闭软换行（改横向滚动）') : t('开启软换行（长行自动折行）')" @click="toggleWrap"><Icon name="wrap" :size="13" /></button>
          <button class="pf-mini" :title="t('刷新')" @click="reloadFile"><Icon name="refresh" :size="13" /></button>
          <button v-if="!isImg" class="pf-mini" :title="t('在代码阅读器中打开')" @click="openInViewer"><Icon name="external" :size="13" /></button>
        </div>
        <div v-if="isImg" class="pf-img-body" :class="{ raw: imgRaw }">
          <div v-if="fileLoading" class="pf-note">{{ t('读取文件…') }}</div>
          <div v-else-if="fileErr" class="pf-note err">{{ fileErr }}</div>
          <div v-else class="pf-img-stage" @click="imgRaw = !imgRaw">
            <img :src="imgUrl" :alt="selName" :class="{ raw: imgRaw }" :title="imgRaw ? t('点击适应面板宽度') : t('点击按原始尺寸查看（右上角可全屏看图）')" @load="onImgLoaded" />
          </div>
        </div>
        <div v-else class="pf-code">
          <div v-if="fileLoading" class="pf-note">{{ t('读取文件…') }}</div>
          <div v-else-if="fileErr" class="pf-note err">{{ fileErr }}</div>
          <template v-else>
            <div v-if="lineTotal > MAX_LINES" class="pf-notice">{{ t('只显示前') }} {{ MAX_LINES }} {{ t('行 · 点右上 ⤸ 在阅读器中看全部') }}</div>
            <div v-else-if="truncated" class="pf-notice">{{ t('文件过大，只加载了前 300 KB') }}</div>
            <div class="pf-lines" :class="{ wrap: wrap }">
              <div v-for="(h, i) in lines" :key="i" class="pf-line"><span class="ln">{{ i + 1 }}</span><span class="lc" v-html="h || ' '"></span></div>
            </div>
          </template>
        </div>
      </div>
    </template>

    <div v-else class="pf-none">
      <Icon name="folder-plus" :size="28" />
      <b>{{ t('还没有工作区') }}</b>
      <p>{{ t('添加一个文件夹作为工作区，这里会显示它的文件树，AI 也能读写里面的文件。') }}</p>
      <button class="pf-btn" @click="openWsSheet(true)">{{ t('添加工作区') }}</button>
    </div>

    <Teleport to="body">
      <div v-if="imgZoomOpen" class="pf-lb" @click.self="imgZoomOpen = false">
        <img :src="imgUrl" :alt="selName" @click.self="imgZoomOpen = false" />
        <button class="pf-lb-close" :title="t('关闭（Esc）')" @click="imgZoomOpen = false">×</button>
      </div>
    </Teleport>

    <!-- 右键菜单 / 删除确认（各自 Teleport 到 body） -->
    <UiMenu :open="!!menu" :point="menu" :label="t('文件操作')" @close="closeMenu">
        <template v-if="menuNode">
          <UiMenuItem @click="openFile(menuNode!)">
            <template #icon><Icon :name="menuNode!.dir ? 'folder' : 'file'" :size="13" /></template>{{ menuNode!.dir ? t('展开 / 收起') : t('打开') }}
          </UiMenuItem>
          <UiMenuItem v-if="!menuNode!.dir && previewable(menuNode!.name)" @click="previewInPanel(menuNode!.p)">
            <template #icon><Icon name="globe" :size="13" /></template>{{ t('在右视图预览') }}
          </UiMenuItem>
          <UiMenuItem @click="reveal(menuNode!)"><template #icon><Icon name="external" :size="13" /></template>{{ t('在文件夹中显示') }}</UiMenuItem>
          <UiMenuSep />
          <UiMenuItem @click="startRename(menuNode!)"><template #icon><Icon name="edit" :size="13" /></template>{{ t('重命名') }}</UiMenuItem>
          <UiMenuItem @click="copyPath(menuNode!)"><template #icon><Icon name="copy" :size="13" /></template>{{ t('复制相对路径') }}</UiMenuItem>
          <template v-if="menuNode!.dir">
            <UiMenuSep />
            <UiMenuItem @click="startCreate(false, menuNode)"><template #icon><Icon name="plus" :size="13" /></template>{{ t('在此新建文件') }}</UiMenuItem>
            <UiMenuItem @click="startCreate(true, menuNode)"><template #icon><Icon name="folder-plus" :size="13" /></template>{{ t('在此新建文件夹') }}</UiMenuItem>
          </template>
          <UiMenuSep />
          <UiMenuItem danger @click="askDelete(menuNode!)"><template #icon><Icon name="trash" :size="13" /></template>{{ t('删除') }}</UiMenuItem>
        </template>
        <template v-else>
          <UiMenuItem @click="startCreate(false)"><template #icon><Icon name="plus" :size="13" /></template>{{ t('新建文件') }}</UiMenuItem>
          <UiMenuItem @click="startCreate(true)"><template #icon><Icon name="folder-plus" :size="13" /></template>{{ t('新建文件夹') }}</UiMenuItem>
          <UiMenuSep />
          <UiMenuItem @click="loadTree(); closeMenu()"><template #icon><Icon name="refresh" :size="13" /></template>{{ t('刷新') }}</UiMenuItem>
        </template>
      </UiMenu>

      <UiConfirm
        :open="!!confirmNode"
        :title="t('删除「{name}」？', { name: confirmNode?.name || '' })"
        :width="320"
        z="950"
        danger
        :confirm-label="t('删除')"
        :busy="busy"
        @cancel="confirmNode = null"
        @confirm="doDelete"
      >
        {{ confirmNode?.dir ? t('这个文件夹及其内容会被移到数据目录的 ws_trash（不会直接销毁），需要时可以找回。') : t('这个文件会被移到数据目录的 ws_trash（不会直接销毁），需要时可以找回。') }}
      </UiConfirm>
  </div>
</template>

<style scoped>
.pf {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* 树（浏览态占满） */
.pf-tree {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.pf-tree-head {
  flex: none;
  height: 34px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 6px 0 12px;
}
.pf-acts {
  display: inline-flex;
  align-items: center;
  gap: 1px;
}
.pf-ws {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pf-ws svg {
  color: var(--txt-faint);
}
.pf-mini {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
  flex: none;
}
.pf-mini:hover {
  background: rgba(var(--w-rgb), 0.08);
  color: var(--txt);
}
.pf-mini.on {
  background: rgba(var(--w-rgb), 0.1);
  color: var(--txt);
}
.pf-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 6px 8px;
  scrollbar-width: thin;
}

/* 一行：缩进引导线 + 箭头 + 类型图标 + 名字 + 悬停操作 */
.pf-row {
  position: relative;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding-right: 4px;
  border-radius: 6px;
  text-align: left;
  font-size: 12.5px;
  color: var(--txt);
  cursor: pointer;
  user-select: none;
}
.pf-row:hover {
  background: rgba(var(--w-rgb), 0.09);
}
.pf-row.on {
  background: rgba(var(--accent-rgb), 0.14);
  color: var(--txt);
  box-shadow: inset 2px 0 0 var(--accent);
}
.pf-guide {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: rgba(var(--w-rgb), 0.09);
  pointer-events: none;
}
.pf-row .chev {
  flex: none;
  color: var(--txt-dim);
  transition: transform 0.13s var(--ease);
}
.pf-row .chev.open {
  transform: rotate(90deg);
}
.chev-sp {
  flex: none;
  width: 11px;
}
.pf-ic {
  flex: none;
  width: 16px;
  height: 16px;
}
.pf-row .n {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-ui);
}
.pf-row-act {
  flex: none;
  width: 18px;
  height: 18px;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--txt-faint);
  opacity: 0;
  transition: opacity 0.12s;
}
.pf-row:hover .pf-row-act {
  opacity: 1;
}
.pf-row-act:hover {
  background: rgba(var(--w-rgb), 0.12);
  color: var(--txt);
}
.pf-row-preview:hover {
  color: var(--accent);
  background: rgba(var(--accent-rgb), 0.14);
}
.pf-rename-input,
.pf-create-input {
  flex: 1;
  min-width: 0;
  height: 20px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--accent);
  background: var(--bg);
  color: var(--txt);
  font-family: var(--font-mono);
  font-size: 12px;
  outline: none;
}
.pf-row.creating {
  cursor: default;
}
.pf-row.creating:hover {
  background: transparent;
}

/* 右键菜单 */
/* 右键菜单交给 UiMenu + UiMenuItem，删除确认交给 UiConfirm */

/* 预览（阅读态占满） */
.pf-view {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--panel);
}
.pf-view-head {
  flex: none;
  height: 34px;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 6px 0 8px;
  border-bottom: 1px solid var(--line);
  color: var(--txt-dim);
}
.pf-name {
  flex: 1;
  min-width: 0;
  font-family: var(--font-ui);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--txt);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
}
.pf-meta {
  flex: none;
  font-size: 10.5px;
  color: var(--txt-faint);
  font-family: var(--font-ui);
}
.pf-code {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: auto;
  position: relative;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 18px;
}
.pf-notice {
  position: sticky;
  top: 0;
  z-index: 2;
  padding: 5px 12px;
  font-size: 10.5px;
  font-family: var(--font-ui);
  color: #e2c08d;
  background: var(--panel);
  border-bottom: 1px solid var(--line);
}
.pf-lines {
  padding: 6px 0 12px;
  min-width: max-content;
}
/* 软换行模式：窄面板默认，长行自动折行，永不出横向滚动条 */
.pf-lines.wrap {
  min-width: 0;
}
.pf-lines.wrap .pf-line {
  height: auto;
  min-height: 18px;
  white-space: normal;
}
.pf-lines.wrap .lc {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.pf-line {
  display: flex;
  height: 18px;
  white-space: pre;
}
.pf-line:hover {
  background: rgba(var(--w-rgb), 0.05);
}
.ln {
  flex: none;
  width: 40px;
  padding-right: 12px;
  text-align: right;
  color: var(--txt-faint);
  opacity: 0.7;
  user-select: none;
  font-variant-numeric: tabular-nums;
  position: sticky;
  left: 0;
  background: var(--panel);
}
.lc {
  flex: 1;
  min-width: 0;
  padding-right: 16px;
  color: var(--txt);
}

.pf-note {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 18px 14px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--txt-faint);
  font-family: var(--font-ui);
  text-align: center;
}
.pf-note.err {
  color: var(--danger);
}
.pf-img-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: var(--panel);
}
.pf-img-stage {
  min-height: 100%;
  min-width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 12px;
  box-sizing: border-box;
  cursor: zoom-in;
  background-image: linear-gradient(45deg, rgba(var(--w-rgb), 0.035) 25%, transparent 25%),
    linear-gradient(-45deg, rgba(var(--w-rgb), 0.035) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, rgba(var(--w-rgb), 0.035) 75%),
    linear-gradient(-45deg, transparent 75%, rgba(var(--w-rgb), 0.035) 75%);
  background-size: 16px 16px;
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;
}
.pf-img-body.raw .pf-img-stage {
  align-items: flex-start;
  justify-content: flex-start;
  cursor: zoom-out;
}
.pf-img-stage img {
  max-width: 100%;
  height: auto;
  display: block;
}
.pf-img-stage img.raw {
  max-width: none;
}
.pf-lb {
  position: fixed;
  inset: 0;
  z-index: var(--z-lightbox, 9999);
  background: rgba(0, 0, 0, 0.82);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 28px;
  cursor: zoom-out;
}
.pf-lb img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}
.pf-lb-close {
  position: fixed;
  top: 16px;
  right: 20px;
  width: 34px;
  height: 34px;
  border-radius: 50%;
  font-size: 22px;
  color: #fff;
  background: rgba(255, 255, 255, 0.14);
}

/* 无工作区 */
.pf-none {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  color: var(--txt-faint);
}
.pf-none b {
  font-size: 14px;
  color: var(--txt);
}
.pf-none p {
  font-size: 12.5px;
  line-height: 1.6;
  max-width: 260px;
}
.pf-btn {
  margin-top: 8px;
  height: 32px;
  padding: 0 16px;
  border-radius: var(--radius);
  background: var(--accent);
  color: #fff;
  font-size: 13px;
  font-weight: 600;
}
.pf-btn:hover {
  filter: brightness(1.08);
}
</style>
