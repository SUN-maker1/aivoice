<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { codeView, state, editorCtx, toast } from '../lib/state'
import {
  closeCodeViewer, openCodeViewer, wsTreeChildren, type WsTreeEntry,
  wsSaveFile, wsLspQuery, wsFileOutline, wsSymbolSearch, wsInlineEdit,
} from '../lib/api'
import { cursorSelFromOffsets, jumpOffsetForLine, applyLinesReplacementToDraft, type CursorSelInfo } from '../lib/editorIde'
import { highlightLines, langOf } from '../lib/codehl'
import FileIcon from './FileIcon.vue'

/* VS Code「Dark Modern」风格只读代码阅读器（配色对齐官方 dark_modern.json）：
   - 虚拟滚动：固定 22px 行高，只渲染可见窗口 ± 缓冲行，几千行也不卡
   - 顶栏/状态栏适配刘海安全区（--safe-t / --safe-b），按钮 40×40 好点
   - 无文件时显示欢迎页，不再是半屏黑底 */

interface TNode {
  p: string // 相对路径
  name: string
  dir: boolean
  depth: number
  size?: number
  cut?: boolean
}

const LINE_H = 22

/* ---------------- 左侧资源管理器（文件树） ---------------- */
const flat = ref<TNode[]>([])
const treeErr = ref('')
const treeLoading = ref(false)
const expanded = ref(new Set<string>())

/* 懒加载：与右面板文件树一致，展开目录时才拉子项，避免大工程 600 条截断导致空文件夹。 */
const loaded = ref(new Set<string>())

async function loadTree() {
  if (!codeView.wsId) return
  treeLoading.value = true
  treeErr.value = ''
  flat.value = []
  expanded.value = new Set()
  loaded.value = new Set()
  try {
    const entries: WsTreeEntry[] = await wsTreeChildren(codeView.wsId, '')
    flat.value = entries.map((e) => ({
      p: e.p, name: e.n || e.p.split('/').pop() || e.p, dir: e.d, depth: 0, size: e.s,
    }))
    loaded.value = new Set([''])
    expanded.value = new Set(flat.value.filter((n) => n.dir).map((n) => n.p))
  } catch (e: any) {
    treeErr.value = e?.message || String(e)
  } finally {
    treeLoading.value = false
  }
}

async function ensureChildren(n: TNode) {
  if (!n.dir || loaded.value.has(n.p) || !codeView.wsId) return
  loaded.value.add(n.p)
  try {
    const entries = await wsTreeChildren(codeView.wsId, n.p)
    const idx = flat.value.findIndex((x) => x.p === n.p)
    if (idx >= 0) {
      flat.value.splice(idx + 1, 0, ...entries.map((e: WsTreeEntry) => ({
        p: e.p, name: e.n || e.p.split('/').pop() || e.p, dir: e.d, depth: n.depth + 1, size: e.s,
      })))
    }
  } catch (e: any) {
    treeErr.value = e?.message || String(e)
  }
}

watch(
  () => [codeView.open, codeView.wsId] as const,
  ([open], prev) => {
    if (open && (!prev || prev[1] !== codeView.wsId || !(flat.value.length || treeErr.value))) loadTree()
  },
  { immediate: true },
)

/** 折叠后仍保持先序遍历可见性：被折叠目录的子项跳过，直到出现深度不大于它的兄弟 */
const visible = computed<TNode[]>(() => {
  const out: TNode[] = []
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

function toggleDir(n: TNode) {
  const s = new Set(expanded.value)
  if (s.has(n.p)) s.delete(n.p)
  else { s.add(n.p); void ensureChildren(n) }
  expanded.value = s
}

function openFile(n: TNode) {
  if (n.dir) {
    toggleDir(n)
    return
  }
  if (n.p) void openCodeViewer(codeView.wsId, n.p)
}

function toggleTree() {
  codeView.tree = !codeView.tree
}

/* ---------------- 编辑区（虚拟滚动） ---------------- */
const scroller = ref<HTMLDivElement | null>(null)
const scrollTop = ref(0)
const viewH = ref(600)
let scrollRaf = 0

function onScroll() {
  if (scrollRaf) return
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0
    scrollTop.value = scroller.value?.scrollTop || 0
  })
}
function measure() {
  viewH.value = scroller.value?.clientHeight || 600
}
onMounted(() => {
  measure()
  window.addEventListener('resize', measure)
})
onUnmounted(() => {
  window.removeEventListener('resize', measure)
  if (scrollRaf) cancelAnimationFrame(scrollRaf)
})

const lang = computed(() => langOf(codeView.name || codeView.path))
const langLabel = computed(() => {
  if (codeView.image) return (codeView.name.split('.').pop() || 'img').toUpperCase()
  return lang.value === 'txt' ? t('纯文本') : lang.value.toUpperCase()
})
const imgRawSize = ref(false)
const MAX_LINES = 4000
const allLines = computed(() => (codeView.text ? highlightLines(codeView.text, lang.value) : []))
const lines = computed(() => (allLines.value.length > MAX_LINES ? allLines.value.slice(0, MAX_LINES) : allLines.value))
const lineTotal = computed(() => (codeView.text ? codeView.text.split('\n').length : 0))
const lineCut = computed(() => lineTotal.value > MAX_LINES)

/* 只渲染可视窗口 ± 缓冲行 */
const start = computed(() => Math.max(0, Math.floor(scrollTop.value / LINE_H) - 10))
const end = computed(() => Math.min(lines.value.length, start.value + Math.ceil(viewH.value / LINE_H) + 20))
const slice = computed(() => lines.value.slice(start.value, end.value))
const padTop = computed(() => start.value * LINE_H)

/* ---------------- 文件内查找（Ctrl+F，VSCode 式精确匹配） ---------------- */
interface FindHit { line: number; start: number; len: number }
const findOpen = ref(false)
const findQ = ref('')
const findCase = ref(false)
const findCur = ref(0)
const findInput = ref<HTMLInputElement | null>(null)
const srcLines = computed(() => (codeView.text || '').split('\n'))

const findHits = computed<FindHit[]>(() => {
  const raw = findQ.value
  if (!raw) return []
  const q = findCase.value ? raw : raw.toLowerCase()
  const out: FindHit[] = []
  srcLines.value.forEach((line0, li) => {
    const line = findCase.value ? line0 : line0.toLowerCase()
    let from = 0
    while (from <= line.length - q.length) {
      const at = line.indexOf(q, from)
      if (at < 0) break
      out.push({ line: li, start: at, len: raw.length })
      from = at + Math.max(1, raw.length)
      if (out.length >= 5000) return
    }
  })
  return out
})

/** 命中行的渲染：按命中段切分原文，各段单独高亮，命中段包 <mark>。 */
function renderLineWithFind(idx: number): string {
  const rawHtml = lines.value[idx] || ' '
  if (!findQ.value || !findHits.value.length) return rawHtml
  const src = srcLines.value[idx] ?? ''
  const hits = findHits.value.filter((h) => h.line === idx)
  if (!hits.length) return rawHtml
  const parts: string[] = []
  let pos = 0
  for (const h of hits) {
    if (h.start > pos) parts.push(highlightLines(src.slice(pos, h.start), lang.value)[0] || '')
    const sel = src.slice(h.start, h.start + h.len)
    const globalIdx = findHits.value.indexOf(h)
    parts.push('<mark class="cv-hit' + (globalIdx === findCur.value ? ' on' : '') + '">' + (highlightLines(sel, lang.value)[0] || sel) + '</mark>')
    pos = h.start + h.len
  }
  if (pos < src.length) parts.push(highlightLines(src.slice(pos), lang.value)[0] || '')
  return parts.join('')
}

function openFind() {
  findOpen.value = true
  nextTick(() => { findInput.value?.focus(); findInput.value?.select() })
}
function closeFind() {
  findOpen.value = false
  findQ.value = ''
  findCur.value = 0
}
function jumpHit(n: number) {
  const list = findHits.value
  if (!list.length) return
  findCur.value = ((n % list.length) + list.length) % list.length
  const hit = list[findCur.value]
  const top = Math.max(0, (hit.line - Math.floor(viewH.value / LINE_H / 2)) * LINE_H)
  if (scroller.value) scroller.value.scrollTop = top
  scrollTop.value = top
}

watch(findQ, () => { findCur.value = 0; if (findHits.value.length) jumpHit(0) })
const onGlobalFind = () => { if (codeView.open) openFind() }
window.addEventListener('aivoice-code-find', onGlobalFind)
onUnmounted(() => window.removeEventListener('aivoice-code-find', onGlobalFind))

/* 换文件回到顶部 */
watch(
  () => codeView.path,
  () => {
    if (scroller.value) scroller.value.scrollTop = 0
    scrollTop.value = 0
    closeFind()
  },
)

const fmtSize = computed(() => {
  const s = codeView.text.length
  return s > 10240 ? (s / 1024).toFixed(1) + ' KB' : t('{n} 字', { n: String(s) })
})

/* 面包屑：工作区 › 目录 › 文件 */
const wsLabel = computed(() => state.workspaces.find((w) => w.id === codeView.wsId)?.name || '')
const crumbDim = computed(() => {
  if (!codeView.path) return ''
  const parts = codeView.path.split('/').filter(Boolean).slice(0, -1)
  const head = wsLabel.value ? wsLabel.value + ' › ' : ''
  return (head + parts.join(' › ') + (parts.length ? ' › ' : '')).slice(-60)
})
const crumbCur = computed(() => codeView.name || t('未选择文件'))

/* ---------------- IDE 编辑、选区上下文、内联改写与符号导航 ---------------- */
type SideTab = 'outline' | 'symbols' | 'refs' | 'diag'
interface LocItem { path: string; line: number; character?: number; preview?: string }
interface InlineRes { new_text: string; parts: { kind: 'same' | 'add' | 'del'; lines: string[] }[]; added_lines?: number; removed_lines?: number }

const editing = ref(false)
const draft = ref(codeView.text || '')
const saving = ref(false)
const saveErr = ref('')
const conflict = ref(false)
const editTa = ref<HTMLTextAreaElement | null>(null)
const gutterPreWrap = ref<HTMLDivElement | null>(null)
const editScrollTop = ref(0)
const inlineInput = ref<HTMLInputElement | null>(null)

const dirty = computed(() => draft.value !== codeView.text && !codeView.loading && !!codeView.path)

const cursorLine = ref(1)
const charCol = ref(1)
const anchorLine = ref(0)
const selStart = ref(0) // 阅读模式选中起始行（1-based，0 表示无）
const selEnd = ref(0)
const editSel = ref<CursorSelInfo>(cursorSelFromOffsets('', 0, 0))

const draftLinesText = computed(() => {
  const n = Math.max(1, draft.value.split('\n').length)
  let s = ''
  for (let i = 1; i <= n; i++) s += i + '\n'
  return s
})

function isLineSelected(l: number): boolean {
  return selStart.value > 0 && l >= selStart.value && l <= selEnd.value
}

function syncReadEditorCtx(enable = false) {
  if (!codeView.path) return
  editorCtx.wsId = codeView.wsId
  editorCtx.path = codeView.path
  editorCtx.cursorLine = cursorLine.value
  editorCtx.startLine = selStart.value || 0
  editorCtx.endLine = selEnd.value || 0
  editorCtx.text = selStart.value ? srcLines.value.slice(selStart.value - 1, selEnd.value).join('\n') : ''
  editorCtx.updatedAt = Date.now()
  if (enable) editorCtx.enabled = true
}

function syncEditSelection() {
  const ta = editTa.value
  if (!ta) return
  const info = cursorSelFromOffsets(draft.value, ta.selectionStart, ta.selectionEnd)
  editSel.value = info
  cursorLine.value = info.cursorLine
  charCol.value = info.charCol
  editorCtx.wsId = codeView.wsId
  editorCtx.path = codeView.path
  editorCtx.cursorLine = info.cursorLine
  editorCtx.startLine = info.hasSel ? info.startLine : 0
  editorCtx.endLine = info.hasSel ? info.endLine : 0
  editorCtx.text = info.hasSel ? info.text : ''
  editorCtx.updatedAt = Date.now()
  if (info.hasSel) editorCtx.enabled = true
}

function onGutterClick(l: number, e: MouseEvent) {
  if (editing.value) return
  if (e.shiftKey && anchorLine.value > 0) {
    selStart.value = Math.min(anchorLine.value, l)
    selEnd.value = Math.max(anchorLine.value, l)
  } else {
    anchorLine.value = l
    selStart.value = l
    selEnd.value = l
  }
  cursorLine.value = l
  syncReadEditorCtx(true)
}

function toggleEdit() {
  if (!codeView.path || codeView.loading) return
  if (!editing.value) {
    draft.value = codeView.text
    editing.value = true
    void nextTick(() => { editTa.value?.focus(); syncEditSelection() })
  } else {
    editing.value = false
    syncReadEditorCtx(false)
  }
}

function onEditScroll() {
  const ta = editTa.value
  if (!ta) return
  editScrollTop.value = ta.scrollTop
  if (gutterPreWrap.value) gutterPreWrap.value.scrollTop = ta.scrollTop
}

function onEditKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault()
    void saveFile('manual', false)
    return
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    openInline()
    return
  }
  if (e.key === 'Tab' && editTa.value) {
    e.preventDefault()
    const ta = editTa.value
    const s = ta.selectionStart
    const end = ta.selectionEnd
    draft.value = draft.value.slice(0, s) + '  ' + draft.value.slice(end)
    void nextTick(() => { ta.selectionStart = ta.selectionEnd = s + 2; syncEditSelection() })
  }
}

function onRootKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && !editing.value) {
    e.preventDefault()
    void saveFile('manual', false)
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    openInline()
  }
}

function jumpToLine(line1: number) {
  const total = Math.max(1, (editing.value ? draft.value : codeView.text).split('\n').length)
  const l = Math.max(1, Math.min(total, Math.trunc(line1 || 1)))
  cursorLine.value = l
  if (editing.value) {
    void nextTick(() => {
      const ta = editTa.value
      if (!ta) return
      const off = jumpOffsetForLine(draft.value, l)
      ta.focus()
      ta.setSelectionRange(off, off)
      ta.scrollTop = Math.max(0, (l - 5) * LINE_H)
      syncEditSelection()
    })
  } else {
    const top = Math.max(0, (l - 6) * LINE_H)
    if (scroller.value) scroller.value.scrollTop = top
    scrollTop.value = top
  }
}

async function jumpToLocation(it: { path: string; line: number }) {
  if (!it || !it.line) return
  const p = String(it.path || '').replace(/\\/g, '/')
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').includes('..')) {
    toast(t('位置在工作区外或路径无效'), { kind: 'error' })
    return
  }
  if (p !== codeView.path) {
    await openCodeViewer(codeView.wsId, p)
  }
  jumpToLine(it.line)
}

async function saveFile(source = 'manual', force = false) {
  if (saving.value || !codeView.path) return
  saving.value = true
  try {
    const r = await wsSaveFile(codeView.wsId, codeView.path, draft.value, codeView.mtime || 0, { force, source })
    if (r.conflict) {
      conflict.value = true
      saveErr.value = r.error || t('文件已被其它程序修改')
      return
    }
    if (!r.ok) {
      saveErr.value = r.error || t('保存失败')
      return
    }
    codeView.text = draft.value
    codeView.mtime = r.mtime || codeView.mtime
    saveErr.value = ''
    conflict.value = false
    toast(source === 'inline' ? t('内联改写已保存，旧版已自动备份') : t('已保存，旧版已自动备份'))
    if (sideOpen.value) void loadOutline()
  } catch (e: any) {
    saveErr.value = e?.message || String(e)
  } finally {
    saving.value = false
  }
}

async function reloadFromDisk() {
  conflict.value = false
  saveErr.value = ''
  if (codeView.path) await openCodeViewer(codeView.wsId, codeView.path)
}

watch(
  () => codeView.text,
  (txt) => { draft.value = txt || '' },
)
watch(
  () => codeView.path,
  () => {
    editing.value = false
    saveErr.value = ''
    conflict.value = false
    selStart.value = 0
    selEnd.value = 0
    anchorLine.value = 0
    cursorLine.value = 1
    closeInline()
    sideOpen.value = false
    outlineItems.value = []
    refItems.value = []
    diagItems.value = []
    if (codeView.path && !codeView.image) {
      editorCtx.wsId = codeView.wsId
      editorCtx.path = codeView.path
      editorCtx.cursorLine = 1
      editorCtx.startLine = 0
      editorCtx.endLine = 0
      editorCtx.text = ''
      editorCtx.enabled = true
      void loadOutline()
    }
  },
)

/* 内联改写 */
const inlineOpen = ref(false)
const inlineStart = ref(1)
const inlineEnd = ref(1)
const inlineInstr = ref('')
const inlineBusy = ref(false)
const inlineErr = ref('')
const inlineAnswer = ref('')
const inlineResult = ref<InlineRes | null>(null)
const inlineUsage = ref<{ prompt?: number; completion?: number } | null>(null)
const inlineModeCur = ref<'edit' | 'explain'>('edit')

const inlineDiffRows = computed(() => {
  const out: { kind: string; text: string }[] = []
  if (inlineResult.value) {
    for (const p of inlineResult.value.parts || []) {
      for (const line of p.lines) out.push({ kind: p.kind, text: line })
    }
  }
  return out
})
const inlineDiffShow = computed(() => inlineDiffRows.value.slice(0, 800))

function openInline() {
  if (!codeView.path) return
  if (editing.value) {
    const info = cursorSelFromOffsets(draft.value, editTa.value?.selectionStart || 0, editTa.value?.selectionEnd || 0)
    editSel.value = info
    inlineStart.value = info.hasSel ? info.startLine : info.cursorLine
    inlineEnd.value = info.hasSel ? info.endLine : info.cursorLine
  } else {
    inlineStart.value = selStart.value || cursorLine.value || 1
    inlineEnd.value = selEnd.value || inlineStart.value
  }
  inlineErr.value = ''
  inlineAnswer.value = ''
  inlineResult.value = null
  inlineUsage.value = null
  inlineOpen.value = true
  void nextTick(() => inlineInput.value?.focus())
}
function closeInline() {
  inlineOpen.value = false
  inlineErr.value = ''
  inlineAnswer.value = ''
  inlineResult.value = null
}
function useInlinePreset(text: string, mode: 'edit' | 'explain' = 'edit') {
  inlineInstr.value = text
  inlineModeCur.value = mode
  void runInline(mode)
}

async function runInline(mode: 'edit' | 'explain') {
  if (inlineBusy.value) return
  const instr = inlineInstr.value.trim() || (mode === 'explain' ? t('请解释这段代码的作用与注意点') : '')
  if (mode === 'edit' && !instr) {
    inlineErr.value = t('请先输入想怎么改这段代码')
    return
  }
  const s = Math.max(1, Math.trunc(Number(inlineStart.value) || 1))
  const e = Math.max(s, Math.trunc(Number(inlineEnd.value) || s))
  inlineStart.value = s
  inlineEnd.value = e
  inlineBusy.value = true
  inlineErr.value = ''
  inlineAnswer.value = ''
  inlineResult.value = null
  inlineModeCur.value = mode
  try {
    const r = await wsInlineEdit(codeView.wsId, { path: codeView.path, start_line: s, end_line: e, instruction: instr, mode })
    inlineUsage.value = r.usage || null
    if (!r.ok) {
      inlineErr.value = r.error || t('内联模型调用失败')
      return
    }
    if (mode === 'explain') {
      inlineAnswer.value = r.answer || ''
      inlineOpen.value = true
    } else {
      inlineResult.value = { new_text: r.new_text || '', parts: r.parts || [], added_lines: r.added_lines, removed_lines: r.removed_lines }
    }
  } catch (e: any) {
    inlineErr.value = e?.message || String(e)
  } finally {
    inlineBusy.value = false
  }
}

async function applyInline(saveNow: boolean) {
  const res = inlineResult.value
  if (!res) return
  draft.value = applyLinesReplacementToDraft(draft.value, inlineStart.value, inlineEnd.value, res.new_text)
  editing.value = true
  const firstLine = inlineStart.value
  inlineOpen.value = false
  inlineResult.value = null
  if (saveNow) {
    await saveFile('inline', false)
  } else {
    toast(t('已放入编辑器草稿，确认无误后按 Ctrl+S 保存'))
  }
  await nextTick()
  jumpToLine(firstLine)
  void nextTick(() => syncEditSelection())
}

function bringSelectionToChat() {
  if (editing.value) {
    syncEditSelection()
    editorCtx.enabled = true
  } else {
    syncReadEditorCtx(true)
  }
  closeCodeViewer()
}

/* 右侧：大纲 / 工作区符号 / 定义引用 / 诊断 */
const sideOpen = ref(false)
const sideTab = ref<SideTab>('outline')
const outlineItems = ref<{ name: string; line: number }[]>([])
const outlineLoading = ref(false)
const symQ = ref('')
const symItems = ref<{ name: string; path: string; line: number }[]>([])
const symLoading = ref(false)
const refTitle = ref('')
const refSource = ref('')
const refItems = ref<LocItem[]>([])
const refLoading = ref(false)
const refSymInput = ref('')
const diagItems = ref<{ severity?: number; message?: string; line?: number; character?: number }[]>([])
const diagNote = ref('')
const diagLoading = ref(false)

async function loadOutline() {
  if (!codeView.path || codeView.image) return
  outlineLoading.value = true
  try { outlineItems.value = await wsFileOutline(codeView.wsId, codeView.path) } catch { outlineItems.value = [] }
  finally { outlineLoading.value = false }
}
async function runSymSearch() {
  if (!symQ.value.trim() || symLoading.value) return
  symLoading.value = true
  try { symItems.value = await wsSymbolSearch(codeView.wsId, symQ.value.trim()) } catch { symItems.value = [] }
  finally { symLoading.value = false }
}
function openSide(tab: SideTab) {
  sideOpen.value = true
  sideTab.value = tab
  if (tab === 'outline') void loadOutline()
}
async function runRefQuery(op: 'definition' | 'references', explicitSym = '') {
  if (!codeView.path) return
  openSide('refs')
  refLoading.value = true
  refTitle.value = (op === 'definition' ? t('定义') : t('引用')) + (explicitSym ? ` · ${explicitSym}` : '')
  try {
    let line = cursorLine.value
    let character = charCol.value
    if (!editing.value && selStart.value) line = selStart.value
    const r = await wsLspQuery(codeView.wsId, {
      op, path: codeView.path, line, character,
      ...(explicitSym ? { symbol: explicitSym } : {}),
    })
    refItems.value = Array.isArray(r.items) ? r.items : []
    refSource.value = r.source === 'lsp' ? 'LSP' : (r.source === 'index' ? t('符号索引') : t('文本匹配'))
  } catch (e: any) {
    refItems.value = []
    refSource.value = e?.message || ''
  } finally {
    refLoading.value = false
  }
}
async function runDiagnostics() {
  if (!codeView.path) return
  openSide('diag')
  diagLoading.value = true
  diagNote.value = ''
  try {
    const r = await wsLspQuery(codeView.wsId, { op: 'diagnostics', path: codeView.path })
    diagItems.value = Array.isArray(r.items) ? r.items : []
    diagNote.value = r.available === false ? (r.note || t('诊断服务不可用')) : ''
  } catch (e: any) {
    diagItems.value = []
    diagNote.value = e?.message || String(e)
  } finally {
    diagLoading.value = false
  }
}
function onReadLineDblClick(l: number) {
  const sel = String(window.getSelection()?.toString() || '').trim()
  if (/^[A-Za-z_$][\w$]*$/.test(sel)) {
    refSymInput.value = sel
    cursorLine.value = l
    void runRefQuery('references', sel)
  }
}

</script>

<template>
  <div v-if="codeView.open" class="cv-root" @keydown="onRootKeydown">
    <!-- 标题栏（含刘海安全区，按钮 40×40） -->
    <div class="cv-top">
      <button class="cv-btn" :aria-label="t('文件树')" @click="toggleTree">
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10" /></svg>
      </button>
      <div class="cv-crumb">
        <span v-if="crumbDim" class="cv-crumb-dim">{{ crumbDim }}</span>
        <span class="cv-crumb-cur">{{ crumbCur }}</span>
      </div>
      <button class="cv-btn" :aria-label="t('关闭')" @click="closeCodeViewer">
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>

    <!-- 编辑器 Tab 条（Dark Modern：活动 Tab 顶部 #0078D4 蓝条） -->
    <div v-if="codeView.path" class="cv-tabs">
      <div class="cv-tab">
        <FileIcon :name="codeView.name || codeView.path || ''" :size="14" />
        <span class="cv-tab-name">{{ codeView.name || codeView.path }}</span>
        <span class="cv-tab-lang">{{ langLabel }}</span>
        <span v-if="dirty" class="cv-dirty" :title="t('有未保存修改')">●</span>
      </div>
    </div>

    <!-- 图片模式工具条 -->
    <div v-if="codeView.path && codeView.image" class="cv-bar">
      <span class="cv-crumb-dim">{{ t('图片预览 · 点击图片切换原始尺寸/适应窗口') }}</span>
      <button class="cv-abtn" style="margin-left:auto" @click="openCodeViewer(codeView.wsId, codeView.path)">{{ t('刷新') }}</button>
    </div>

    <!-- IDE 工具条 -->
    <div v-else-if="codeView.path" class="cv-bar">
      <button class="cv-abtn" :class="{ on: editing }" :title="t('切换阅读/编辑模式')" @click="toggleEdit">{{ editing ? t('阅读') : t('编辑') }}</button>
      <button class="cv-abtn" :class="{ on: dirty }" :disabled="!dirty || saving" :title="t('保存到磁盘（Ctrl+S），自动备份旧版')" @click="saveFile('manual', false)">{{ saving ? t('保存中…') : t('保存') }}</button>
      <span class="cv-sep"></span>
      <button class="cv-abtn accent" :title="t('AI 内联改写选中代码（Ctrl+K）')" @click="openInline">{{ t('AI 改片段') }}</button>
      <button class="cv-abtn" :title="t('把当前光标/选区附带给主对话提问')" @click="bringSelectionToChat">{{ t('带入对话') }}</button>
      <span class="cv-sep"></span>
      <button class="cv-abtn" :class="{ on: sideOpen && sideTab === 'outline' }" :title="t('当前文件符号大纲')" @click="openSide('outline')">{{ t('大纲') }}</button>
      <button class="cv-abtn" :class="{ on: sideOpen && sideTab === 'symbols' }" :title="t('全工作区搜索函数/类符号')" @click="openSide('symbols')">{{ t('符号') }}</button>
      <button class="cv-abtn" @click="runRefQuery('definition', refSymInput.trim())">{{ t('定义') }}</button>
      <button class="cv-abtn" @click="runRefQuery('references', refSymInput.trim())">{{ t('引用') }}</button>
      <button class="cv-abtn" @click="runDiagnostics">{{ t('诊断') }}</button>
      <span v-if="selStart" class="cv-bar-hint">L{{ selStart }}{{ selEnd !== selStart ? '–' + selEnd : '' }}</span>
    </div>

    <!-- 保存冲突提示 -->
    <div v-if="conflict || saveErr" class="cv-savebar" :class="{ conflict }">
      <span class="cv-savemsg">{{ saveErr }}</span>
      <button v-if="conflict" class="cv-sbtn" @click="reloadFromDisk">{{ t('加载磁盘最新版') }}</button>
      <button v-if="conflict" class="cv-sbtn warn" @click="saveFile('manual', true)">{{ t('强制覆盖（已备份）') }}</button>
      <button v-else class="cv-sbtn" @click="saveErr = ''">✕</button>
    </div>

    <!-- 文件内查找栏（Ctrl+F） -->
    <div v-if="findOpen" class="cv-find" @keydown.esc.prevent.stop="closeFind">
      <svg class="cv-fi" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
      <input ref="findInput" v-model="findQ" type="text" :placeholder="t('在本文件中查找…')" autocomplete="off" spellcheck="false"
        @keydown.enter.prevent="jumpHit(findCur + (findHits.length ? 1 : 0))"
        @keydown.shift.enter.prevent="jumpHit(findCur - 1)" />
      <span class="cv-fc" :class="{ none: findQ && !findHits.length }">
        {{ findHits.length ? `${findCur + 1}/${findHits.length}` : findQ ? '0/0' : '' }}
      </span>
      <button class="cv-fb" :class="{ on: findCase }" :title="t('区分大小写')" @click="findCase = !findCase">Aa</button>
      <button class="cv-fb" :title="t('上一个（Shift+Enter）')" :disabled="!findHits.length" @click="jumpHit(findCur - 1)">↑</button>
      <button class="cv-fb" :title="t('下一个（Enter）')" :disabled="!findHits.length" @click="jumpHit(findCur + 1)">↓</button>
      <button class="cv-fb" :title="t('关闭（Esc）')" @click="closeFind">✕</button>
    </div>

    <div class="cv-main">
      <!-- 资源管理器侧栏（#181818） -->
      <div class="cv-tree" :class="{ open: codeView.tree }">
        <div class="cv-tree-head">{{ t('资源管理器') }}</div>
        <div class="cv-tree-ws">{{ wsLabel || t('工作区文件') }}</div>
        <div class="cv-tree-list">
          <div v-if="treeLoading" class="cv-tree-note">{{ t('读取文件树…') }}</div>
          <div v-else-if="treeErr" class="cv-tree-note err">{{ treeErr }}</div>
          <button
            v-for="n in visible"
            :key="n.p || '__cut'"
            class="cv-node"
            :class="{ dir: n.dir, act: !n.dir && n.p === codeView.path }"
            :style="{ paddingLeft: 10 + n.depth * 14 + 'px' }"
            @click="openFile(n)"
          >
            <svg v-if="n.dir" class="cv-chev" :class="{ open: expanded.has(n.p) }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
            <FileIcon v-if="n.dir" :name="n.name" dir :open="expanded.has(n.p)" :size="15" />
            <FileIcon :name="n.name" :size="15" />
            <span class="cv-nname">{{ n.name }}</span>
            <span v-if="!n.dir && n.size != null && n.size < 102400" class="cv-nsize">{{ n.size < 1024 ? n.size + 'B' : (n.size / 1024).toFixed(0) + 'K' }}</span>
          </button>
        </div>
        <div class="cv-tree-foot">{{ t('共 {n} 项 · 只读', { n: String(flat.length) }) }}</div>
      </div>
      <div v-if="codeView.tree" class="cv-tree-mask" @click="codeView.tree = false"></div>

      <!-- 阅读模式（虚拟滚动 + 点行号选行） -->
      <div v-show="!editing" ref="scroller" class="cv-scroll" :class="{ 'cv-scroll-img': codeView.image }" @scroll.passive="onScroll">
        <div v-if="codeView.loading" class="cv-note">{{ t('读取文件…') }}</div>
        <div v-else-if="codeView.error" class="cv-note err">{{ codeView.error }}</div>
        <div v-else-if="codeView.image" class="cv-img-stage" :class="{ raw: imgRawSize }">
          <img :src="codeView.image" :alt="codeView.name" class="cv-img-el" :class="{ raw: imgRawSize }" :title="t('点击切换原始尺寸/适应窗口')" @click="imgRawSize = !imgRawSize" />
        </div>
        <div v-else-if="!codeView.path" class="cv-welcome">
          <svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><path d="M9 13h6M9 17h4" /></svg>
          <b>{{ t('打开一个文件开始阅读') }}</b>
          <button class="cv-welcome-btn" @click="codeView.tree = true">{{ t('打开资源管理器') }}</button>
          <p>{{ t('点左侧行号选行（Shift 连选），切到「编辑」可直接改代码') }}<br />{{ t('双击代码单词可直接查引用') }}</p>
        </div>
        <template v-else>
          <div v-if="lineCut" class="cv-notice">{{ t('文件较长，仅显示前 {n} 行', { n: String(MAX_LINES) }) }}</div>
          <div v-else-if="codeView.truncated" class="cv-notice">{{ t('文件过大，只加载了前 300 KB') }}</div>
          <div class="cv-virtual" :style="{ height: lines.length * LINE_H + 'px' }">
            <div v-for="(_, i) in slice" :key="start + i" class="cv-line" :class="{ sel: isLineSelected(start + i + 1), cur: cursorLine === start + i + 1 }" :style="{ top: padTop + i * LINE_H + 'px' }" @dblclick="onReadLineDblClick(start + i + 1)">
              <span class="cv-ln clickable" :title="t('点击选中该行，Shift+点击连选多行')" @click.stop="onGutterClick(start + i + 1, $event)">{{ start + i + 1 }}</span>
              <span class="cv-lc" v-html="renderLineWithFind(start + i)"></span>
            </div>
          </div>
        </template>
      </div>

      <!-- 编辑模式 -->
      <div v-if="editing && !codeView.image" class="cv-edit-wrap">
        <div ref="gutterPreWrap" class="cv-gutter-wrap"><pre class="cv-gutter-pre">{{ draftLinesText }}</pre></div>
        <textarea
          ref="editTa"
          v-model="draft"
          class="cv-textarea"
          wrap="off"
          spellcheck="false"
          autocomplete="off"
          autocapitalize="off"
          @scroll.passive="onEditScroll"
          @input="syncEditSelection"
          @select="syncEditSelection"
          @keyup="syncEditSelection"
          @click="syncEditSelection"
          @keydown="onEditKeydown"
        ></textarea>
      </div>

      <!-- 右侧 IDE 面板：大纲 / 符号 / 引用定义 / 诊断 -->
      <div v-if="sideOpen && codeView.path" class="cv-side">
        <div class="cv-side-tabs">
          <button :class="{ on: sideTab === 'outline' }" @click="sideTab = 'outline'">{{ t('大纲') }}</button>
          <button :class="{ on: sideTab === 'symbols' }" @click="sideTab = 'symbols'">{{ t('符号') }}</button>
          <button :class="{ on: sideTab === 'refs' }" @click="sideTab = 'refs'">{{ t('引用') }}</button>
          <button :class="{ on: sideTab === 'diag' }" @click="sideTab = 'diag'">{{ t('诊断') }}</button>
          <button class="cv-side-x" :aria-label="t('关闭')" @click="sideOpen = false">×</button>
        </div>
        <div v-if="sideTab === 'outline'" class="cv-side-body">
          <div v-if="outlineLoading" class="cv-note sm">{{ t('读取大纲…') }}</div>
          <div v-else-if="!outlineItems.length" class="cv-note sm">{{ t('未识别到顶层函数/类符号') }}</div>
          <button v-for="(o, i) in outlineItems" :key="i" class="cv-loc-row" @click="jumpToLine(o.line)">
            <span class="cv-loc-sym">{{ o.name }}</span><span class="cv-loc-ln">L{{ o.line }}</span>
          </button>
        </div>
        <div v-else-if="sideTab === 'symbols'" class="cv-side-body">
          <div class="cv-side-q">
            <input v-model="symQ" type="text" :placeholder="t('搜索工作区符号名…')" @keydown.enter.prevent="runSymSearch" />
            <button class="cv-sbtn" @click="runSymSearch">{{ t('搜') }}</button>
          </div>
          <div v-if="symLoading" class="cv-note sm">{{ t('搜索中…') }}</div>
          <button v-for="(s, i) in symItems" :key="i" class="cv-loc-row col" @click="jumpToLocation(s)">
            <div><span class="cv-loc-sym">{{ s.name }}</span> <span class="cv-loc-ln">L{{ s.line }}</span></div>
            <div class="cv-loc-path">{{ s.path }}</div>
          </button>
        </div>
        <div v-else-if="sideTab === 'refs'" class="cv-side-body">
          <div class="cv-side-q">
            <input v-model="refSymInput" type="text" :placeholder="t('符号名（留空按光标处查）…')" @keydown.enter.prevent="runRefQuery('references', refSymInput.trim())" />
          </div>
          <div class="cv-side-q">
            <button class="cv-sbtn" @click="runRefQuery('definition', refSymInput.trim())">{{ t('查定义') }}</button>
            <button class="cv-sbtn" @click="runRefQuery('references', refSymInput.trim())">{{ t('查引用') }}</button>
          </div>
          <div class="cv-side-sub">{{ refTitle }} <span v-if="refSource">· {{ refSource }}</span></div>
          <div v-if="refLoading" class="cv-note sm">{{ t('查询中…') }}</div>
          <div v-else-if="!refItems.length" class="cv-note sm">{{ t('没有找到匹配位置') }}</div>
          <button v-for="(l, i) in refItems" :key="i" class="cv-loc-row col" @click="jumpToLocation(l)">
            <div><span class="cv-loc-path">{{ l.path }}</span> <span class="cv-loc-ln">L{{ l.line }}</span></div>
            <div v-if="l.preview" class="cv-loc-prev">{{ l.preview }}</div>
          </button>
        </div>
        <div v-else class="cv-side-body">
          <div v-if="diagLoading" class="cv-note sm">{{ t('正在运行语言诊断…') }}</div>
          <div v-else-if="diagNote" class="cv-note sm">{{ diagNote }}</div>
          <div v-else-if="!diagItems.length" class="cv-note sm">{{ t('诊断通过：没有错误或警告') }}</div>
          <button v-for="(d, i) in diagItems" :key="i" class="cv-loc-row col" @click="jumpToLine(d.line || 1)">
            <div :class="d.severity === 1 ? 'cv-d-err' : 'cv-d-warn'">{{ d.severity === 1 ? '✕ 错误' : '⚠ 警告' }} · L{{ d.line }}</div>
            <div class="cv-loc-prev">{{ d.message }}</div>
          </button>
        </div>
      </div>
    </div>

    <!-- 底部内联 AI 改写 / 解释面板 -->
    <div v-if="inlineOpen" class="cv-inline">
      <div class="cv-inline-head">
        <b>{{ t('AI 内联改写') }}</b>
        <label class="cv-rng">{{ t('行') }} <input v-model.number="inlineStart" type="number" min="1" /></label>
        <span class="cv-rng-sep">–</span>
        <label class="cv-rng"><input v-model.number="inlineEnd" type="number" min="1" /></label>
        <span class="cv-inline-tip">{{ t('只改这段，范围外不动') }}</span>
        <button class="cv-sbtn" :aria-label="t('关闭')" @click="closeInline">✕</button>
      </div>
      <div class="cv-inline-input">
        <input ref="inlineInput" v-model="inlineInstr" type="text" :placeholder="t('描述修改要求，例如：改成 async/await 并补错误处理…')" @keydown.enter.prevent="runInline('edit')" @keydown.esc.stop.prevent="closeInline" />
        <button class="cv-sbtn primary" :disabled="inlineBusy" @click="runInline('edit')">{{ inlineBusy && inlineModeCur === 'edit' ? t('生成中…') : t('生成 Diff') }}</button>
        <button class="cv-sbtn" :disabled="inlineBusy" @click="runInline('explain')">{{ t('解释') }}</button>
      </div>
      <div class="cv-inline-presets">
        <button class="cv-pbtn" :disabled="inlineBusy" @click="useInlinePreset('修复这段代码里的明显 bug 与边界错误', 'edit')">{{ t('修复 bug') }}</button>
        <button class="cv-pbtn" :disabled="inlineBusy" @click="useInlinePreset('精简重构这段代码，保持行为不变，提升可读性', 'edit')">{{ t('精简重构') }}</button>
        <button class="cv-pbtn" :disabled="inlineBusy" @click="useInlinePreset('补充清晰的类型标注（若语言支持）并优化命名可读性', 'edit')">{{ t('类型/命名') }}</button>
        <button class="cv-pbtn" :disabled="inlineBusy" @click="useInlinePreset('为关键逻辑补上简短中文注释', 'edit')">{{ t('加注释') }}</button>
        <button class="cv-pbtn" :disabled="inlineBusy" @click="useInlinePreset('请解释这段代码的作用与注意点', 'explain')">{{ t('解释这段') }}</button>
      </div>
      <div v-if="inlineErr" class="cv-inline-err">{{ inlineErr }}</div>
      <div v-if="inlineAnswer" class="cv-inline-answer">{{ inlineAnswer }}</div>
      <template v-if="inlineResult">
        <div class="cv-inline-meta">
          +{{ inlineResult.added_lines || 0 }} / -{{ inlineResult.removed_lines || 0 }}
          <span v-if="inlineUsage"> · {{ t('本次约 {n} tokens', { n: String((inlineUsage.prompt || 0) + (inlineUsage.completion || 0)) }) }}</span>
          <span v-if="inlineDiffRows.length > 800"> · {{ t('仅预览前 800 行 diff') }}</span>
        </div>
        <div class="cv-diff">
          <div v-for="(r, i) in inlineDiffShow" :key="i" class="cv-dline" :class="r.kind">{{ r.kind === 'add' ? '+ ' : r.kind === 'del' ? '- ' : '  ' }}{{ r.text || ' ' }}</div>
        </div>
        <div class="cv-inline-actions">
          <button class="cv-sbtn primary" :disabled="saving" @click="applyInline(true)">{{ t('接受并保存') }}</button>
          <button class="cv-sbtn" @click="applyInline(false)">{{ t('放入编辑器再看') }}</button>
          <button class="cv-sbtn" @click="inlineResult = null">{{ t('放弃预览') }}</button>
        </div>
      </template>
      <div v-else-if="inlineUsage && !inlineBusy" class="cv-inline-meta">
        {{ t('本次约 {n} tokens', { n: String((inlineUsage.prompt || 0) + (inlineUsage.completion || 0)) }) }}
      </div>
    </div>

    <!-- 状态栏 -->
    <div class="cv-status">
      <span class="cv-status-ro" :class="{ edit: editing }">{{ editing ? (dirty ? t('编辑中 · 未保存') : t('编辑中')) : t('只读') }}</span>
      <span v-if="codeView.path" class="cv-status-info">Ln {{ cursorLine }}{{ editing ? ',' + charCol : '' }} · {{ langLabel }} · {{ t('{n} 行', { n: String(lineTotal) }) }} · {{ fmtSize }}</span>
    </div>
  </div>
</template>

<style scoped>
/* Dark Modern（官方 dark_modern.json）：工作台 #181818 · 编辑区 #1F1F1F · 边框 #2B2B2B · 强调 #0078D4 */
.cv-root {
  position: fixed;
  inset: 0;
  z-index: var(--z-code);
  background: #1f1f1f;
  color: #cccccc;
  display: flex;
  flex-direction: column;
  font-family: var(--font-ui);
}
/* 标题栏：padding-top 带上刘海安全区（与应用顶栏同一变量），按钮 40×40 好点 */
.cv-top {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: var(--safe-t) 6px 0;
  height: calc(44px + var(--safe-t));
  background: #181818;
  border-bottom: 1px solid #2b2b2b;
}
.cv-btn {
  width: 40px;
  height: 40px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #cccccc;
  flex: none;
}
.cv-btn:active {
  background: #2b2b2b;
}
.cv-crumb {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 2px;
  font-size: 11.5px;
  padding: 0 2px;
  overflow: hidden;
  white-space: nowrap;
}
.cv-crumb-dim {
  color: #9d9d9d;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.cv-crumb-cur {
  flex: none;
  max-width: 60%;
  color: #ffffff;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* Tab 条：活动 Tab 背景 #1F1F1F + 顶部 #0078D4 蓝条（tab.activeBorderTop） */
.cv-tabs {
  flex: none;
  display: flex;
  align-items: stretch;
  height: 34px;
  padding: 0 8px;
  background: #181818;
  border-bottom: 1px solid #2b2b2b;
}
.cv-tab {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 12px;
  background: #1f1f1f;
  border: 1px solid #2b2b2b;
  border-top: 2px solid #0078d4;
  border-bottom: none;
  border-radius: 6px 6px 0 0;
  font-size: 12px;
  color: #ffffff;
}
.cv-tab-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 3px;
}
.cv-tab-name {
  font-weight: 600;
  max-width: 44vw;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cv-tab-lang {
  flex: none;
  font-size: 9.5px;
  color: #9d9d9d;
}
.cv-main {
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
}
/* 资源管理器：从左侧滑入（#181818） */
.cv-tree {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: min(82%, 340px);
  z-index: 3;
  background: #181818;
  border-right: 1px solid #2b2b2b;
  transform: translateX(-103%);
  transition: transform 0.22s var(--ease-out);
  display: flex;
  flex-direction: column;
}
.cv-tree.open {
  transform: none;
  box-shadow: 12px 0 32px rgba(0, 0, 0, 0.5);
}
.cv-tree-mask {
  position: absolute;
  inset: 0;
  z-index: 2;
  background: rgba(0, 0, 0, 0.4);
}
.cv-tree-head {
  flex: none;
  padding: 12px 14px 2px;
  font-size: 10.5px;
  letter-spacing: 0.08em;
  color: #9d9d9d;
  text-transform: uppercase;
}
.cv-tree-ws {
  flex: none;
  padding: 0 14px 8px;
  font-size: 12.5px;
  font-weight: 600;
  color: #cccccc;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cv-tree-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-bottom: 10px;
}
.cv-tree-note {
  padding: 16px;
  font-size: 12px;
  color: #9d9d9d;
  line-height: 1.6;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cv-tree-note.err {
  color: #f85149;
}
.cv-node {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  height: 28px;
  padding-right: 10px;
  text-align: left;
  font-size: 12.5px;
  color: #cccccc;
  font-family: inherit;
}
.cv-node:active {
  background: #2b2b2b;
}
.cv-node.act {
  background: #2b2b2b;
  color: #ffffff;
}
.cv-chev {
  flex: none;
  color: #9d9d9d;
  transition: transform 0.15s;
}
.cv-chev.open {
  transform: rotate(0deg);
}
.cv-chev:not(.open) {
  transform: rotate(-90deg);
}
.cv-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 3px;
  margin: 0 2px;
}
.cv-nname {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cv-nsize {
  flex: none;
  font-size: 9.5px;
  color: #6e7681;
}
.cv-tree-foot {
  flex: none;
  padding: 8px 14px calc(8px + var(--safe-b));
  font-size: 10.5px;
  color: #6e7681;
  border-top: 1px solid #2b2b2b;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
/* 编辑区：虚拟滚动层 */
.cv-scroll {
  flex: 1;
  min-width: 0;
  overflow: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  position: relative;
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 22px;
  letter-spacing: 0;
  font-feature-settings: "liga" 1, "calt" 1;
  -webkit-font-smoothing: antialiased;
  scrollbar-width: thin;
  scrollbar-color: rgba(128, 136, 150, 0.35) transparent;
}
.cv-scroll::-webkit-scrollbar { width: 9px; height: 9px; }
.cv-scroll::-webkit-scrollbar-track { background: transparent; }
.cv-scroll::-webkit-scrollbar-thumb {
  background: rgba(128, 136, 150, 0.3);
  border: 2px solid transparent;
  border-radius: 6px;
  background-clip: content-box;
}
.cv-note {
  padding: 20px 16px;
  font-size: 12.5px;
  color: #9d9d9d;
  line-height: 1.7;
  white-space: normal;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cv-note.err {
  color: #f85149;
}
.cv-scroll-img {
  font-family: var(--font-ui, -apple-system, 'Segoe UI', sans-serif);
}
.cv-img-stage {
  min-height: 100%;
  min-width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  box-sizing: border-box;
}
.cv-img-stage.raw {
  align-items: flex-start;
  justify-content: flex-start;
}
.cv-img-el {
  max-width: 100%;
  max-height: calc(100vh - 170px);
  object-fit: contain;
  cursor: zoom-in;
  display: block;
}
.cv-img-el.raw {
  max-width: none;
  max-height: none;
  cursor: zoom-out;
}
.cv-welcome {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  text-align: center;
  padding: 24px;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cv-welcome svg {
  color: #6e7681;
}
.cv-welcome b {
  font-size: 14px;
  color: #cccccc;
}
.cv-welcome-btn {
  height: 38px;
  padding: 0 18px;
  border-radius: 8px;
  background: #0078d4;
  color: #ffffff;
  font-size: 13.5px;
  font-weight: 600;
}
.cv-welcome-btn:active {
  background: #0078d4cc;
}
.cv-welcome p {
  font-size: 11.5px;
  color: #9d9d9d;
  line-height: 1.7;
}
.cv-notice {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 3;
  padding: 6px 14px;
  font-size: 11px;
  color: #e2c08d;
  background: rgba(24, 24, 24, 0.94);
  border-bottom: 1px solid #2b2b2b;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cv-virtual {
  position: relative;
  min-width: 100%;
}
.cv-line {
  position: absolute;
  left: 0;
  display: flex;
  height: 22px;
  line-height: 22px;
  width: max-content;
  min-width: 100%;
}
.cv-line:hover { background: rgba(255, 255, 255, 0.025); }
/* 行号列：横向滚动时 sticky 固定（VS Code 行为），背景盖住滚过的内容 */
.cv-ln {
  position: sticky;
  left: 0;
  flex: none;
  width: 54px;
  padding-right: 14px;
  text-align: right;
  font-size: 11.5px;
  line-height: 22px;
  color: #7d8590;
  background: #1f1f1f;
  z-index: 1;
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.cv-lc {
  white-space: pre;
  padding-right: 18px;
}
/* 状态栏：#181818 + 底部安全区 */
.cv-status {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: calc(26px + var(--safe-b));
  padding: 0 14px var(--safe-b);
  background: #181818;
  border-top: 1px solid #2b2b2b;
  color: #cccccc;
  font-size: 10.5px;
  font-family: -apple-system, 'PingFang SC', 'Segoe UI', sans-serif;
}
.cv-status-ro {
  background: #2b2b2b;
  border-radius: 4px;
  padding: 1px 7px;
  color: #9d9d9d;
}
.cv-status-info {
  color: #9d9d9d;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 文件内查找栏 */
.cv-find {
  flex: none;
  position: absolute;
  top: calc(52px + var(--safe-t));
  right: 18px;
  z-index: var(--z-code);
  display: flex;
  align-items: center;
  gap: 3px;
  height: 34px;
  padding: 0 5px 0 10px;
  border: 1px solid #3c3c3c;
  border-radius: 8px;
  background: #252526;
  box-shadow: 0 4px 18px rgba(0, 0, 0, .45);
}
.cv-fi { color: #858585; flex: none; }
.cv-find input {
  width: 190px;
  min-width: 0;
  border: 0;
  outline: none;
  background: none;
  color: #cccccc;
  font-size: 12.5px;
  font-family: -apple-system, 'Segoe UI', sans-serif;
}
.cv-find input::placeholder { color: #6e6e6e; }
.cv-fc {
  flex: none;
  min-width: 38px;
  text-align: center;
  font-size: 11px;
  color: #9d9d9d;
  font-variant-numeric: tabular-nums;
}
.cv-fc.none { color: #f14c4c; }
.cv-fb {
  flex: none;
  min-width: 24px;
  height: 24px;
  border-radius: 5px;
  color: #9d9d9d;
  font-size: 12px;
  font-family: -apple-system, 'Segoe UI', sans-serif;
}
.cv-fb:hover:not(:disabled) { background: #2a2d2e; color: #cccccc; }
.cv-fb.on { background: #094771; color: #ffffff; }
.cv-fb:disabled { opacity: .35; }
:deep(.cv-hit) {
  background: rgba(234, 92, 0, .35);
  color: inherit;
  border-radius: 2px;
}
:deep(.cv-hit.on) {
  background: #e5c07b;
  color: #1f1f1f;
  outline: 1px solid #d19a66;
}

/* IDE 扩展：工具条 / 行选择 / 编辑区 / 右侧面板 / 内联改写 */
.cv-dirty { color: #e2c08d; font-size: 10px; margin-left: 2px; }
.cv-bar {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px 10px;
  background: #181818;
  border-bottom: 1px solid #2b2b2b;
}
.cv-abtn {
  height: 26px;
  padding: 0 9px;
  border-radius: 5px;
  font-size: 12px;
  color: #cccccc;
  background: #262626;
  border: 1px solid #333333;
  white-space: nowrap;
}
.cv-abtn:hover:not(:disabled) { background: #2f2f2f; }
.cv-abtn.on { background: #094771; color: #ffffff; border-color: #1177bb; }
.cv-abtn.accent { background: #0e639c; color: #ffffff; border-color: #0e639c; }
.cv-abtn.accent:hover:not(:disabled) { background: #1177bb; }
.cv-abtn:disabled { opacity: .42; cursor: default; }
.cv-sep { width: 1px; height: 16px; background: #333333; margin: 0 3px; }
.cv-bar-hint { margin-left: auto; font-size: 11px; color: #9cdcfe; font-family: var(--font-mono, monospace); }
.cv-savebar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  font-size: 12px;
  background: rgba(180, 70, 40, .16);
  border-bottom: 1px solid rgba(220, 100, 60, .4);
  color: #f0b8a8;
}
.cv-savebar.conflict { background: rgba(210, 150, 40, .16); border-color: rgba(220, 170, 50, .45); color: #f5d896; }
.cv-savemsg { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.cv-line.sel { background: rgba(0, 120, 212, .22); }
.cv-line.cur { outline: 1px solid rgba(9, 71, 113, .5); outline-offset: -1px; }
.cv-ln.clickable { cursor: pointer; user-select: none; }
.cv-ln.clickable:hover { color: #ffffff; }
.cv-edit-wrap {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  background: #1e1e1e;
  overflow: hidden;
}
.cv-gutter-wrap {
  flex: none;
  width: 56px;
  overflow: hidden;
  background: #1e1e1e;
  border-right: 1px solid #2b2b2b;
}
.cv-gutter-pre {
  margin: 0;
  padding: 8px 8px 40vh 0;
  font-family: 'JetBrains Mono Variable', ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 12.5px;
  line-height: 22px;
  text-align: right;
  color: #6e7681;
  user-select: none;
}
.cv-textarea {
  flex: 1;
  min-width: 0;
  height: 100%;
  margin: 0;
  padding: 8px 16px 40vh 12px;
  border: 0;
  outline: none;
  resize: none;
  background: #1e1e1e;
  color: #d4d4d4;
  font-family: 'JetBrains Mono Variable', ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 12.5px;
  line-height: 22px;
  white-space: pre;
  overflow-wrap: normal;
  tab-size: 2;
  caret-color: #ffffff;
}
.cv-side {
  flex: none;
  width: 270px;
  display: flex;
  flex-direction: column;
  background: #181818;
  border-left: 1px solid #2b2b2b;
  min-height: 0;
  z-index: 4;
}
.cv-side-tabs {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px 6px;
  border-bottom: 1px solid #2b2b2b;
}
.cv-side-tabs button {
  height: 26px;
  padding: 0 8px;
  font-size: 12px;
  color: #999999;
  border-radius: 4px;
}
.cv-side-tabs button.on { color: #ffffff; background: #2a2d2e; }
.cv-side-tabs .cv-side-x { margin-left: auto; width: 26px; font-size: 15px; }
.cv-side-body { flex: 1; min-height: 0; overflow-y: auto; padding: 6px; }
.cv-side-q { display: flex; gap: 4px; margin-bottom: 6px; }
.cv-side-q input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-radius: 4px;
  border: 1px solid #3c3c3c;
  background: #1e1e1e;
  color: #cccccc;
  font-size: 12px;
  outline: none;
}
.cv-side-sub { font-size: 11px; color: #8b949e; margin: 4px 2px 6px; }
.cv-loc-row {
  display: block;
  width: 100%;
  text-align: left;
  padding: 5px 8px;
  border-radius: 4px;
  color: #d4d4d4;
  font-size: 12px;
}
.cv-loc-row:hover { background: #2a2d2e; }
.cv-loc-row.col { display: flex; flex-direction: column; gap: 2px; }
.cv-loc-sym { color: #4ec9b0; font-weight: 600; }
.cv-loc-ln { color: #9cdcfe; font-size: 11px; margin-left: 4px; }
.cv-loc-path { color: #cccccc; word-break: break-all; }
.cv-loc-prev { color: #8b949e; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 240px; }
.cv-note.sm { font-size: 12px; padding: 10px 6px; }
.cv-d-err { color: #f14c4c; font-size: 11px; }
.cv-d-warn { color: #cca700; font-size: 11px; }
.cv-inline {
  flex: none;
  max-height: 48vh;
  overflow-y: auto;
  background: #181818;
  border-top: 1px solid #3c3c3c;
  padding: 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  z-index: 5;
}
.cv-inline-head { display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: #e8e8e8; }
.cv-inline-tip { color: #8b949e; font-size: 11px; margin-right: auto; }
.cv-rng { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: #9d9d9d; font-weight: 400; }
.cv-rng input {
  width: 58px;
  height: 24px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid #3c3c3c;
  background: #1e1e1e;
  color: #ffffff;
  font-size: 12px;
}
.cv-inline-input { display: flex; gap: 6px; }
.cv-inline-input input {
  flex: 1;
  min-width: 0;
  height: 32px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid #0e639c;
  background: #1e1e1e;
  color: #ffffff;
  font-size: 12.5px;
  outline: none;
}
.cv-inline-presets { display: flex; flex-wrap: wrap; gap: 5px; }
.cv-pbtn {
  height: 24px;
  padding: 0 9px;
  border-radius: 12px;
  font-size: 11px;
  background: #262626;
  border: 1px solid #333333;
  color: #bbbbbb;
}
.cv-pbtn:hover:not(:disabled) { color: #ffffff; border-color: #0e639c; }
.cv-inline-err { color: #f48771; font-size: 12px; }
.cv-inline-answer {
  font-size: 12.5px;
  line-height: 1.6;
  color: #d4d4d4;
  background: #1e1e1e;
  border-radius: 6px;
  padding: 8px 10px;
  white-space: pre-wrap;
  max-height: 220px;
  overflow-y: auto;
}
.cv-inline-meta { font-size: 11px; color: #8b949e; }
.cv-diff {
  max-height: 260px;
  overflow: auto;
  border: 1px solid #2b2b2b;
  border-radius: 6px;
  font-family: 'JetBrains Mono Variable', ui-monospace, Consolas, monospace;
  font-size: 12px;
  line-height: 20px;
}
.cv-dline { padding: 0 10px; white-space: pre; }
.cv-dline.add { background: rgba(46, 160, 67, .2); color: #b7f0c0; }
.cv-dline.del { background: rgba(248, 81, 73, .2); color: #ffc2bd; }
.cv-dline.same { color: #a5a5a5; }
.cv-inline-actions { display: flex; gap: 8px; }
.cv-sbtn {
  height: 26px;
  padding: 0 10px;
  border-radius: 5px;
  font-size: 12px;
  background: #2a2a2a;
  border: 1px solid #3c3c3c;
  color: #d4d4d4;
  white-space: nowrap;
}
.cv-sbtn:hover:not(:disabled) { background: #373737; }
.cv-sbtn.primary { background: #0e639c; border-color: #0e639c; color: #ffffff; }
.cv-sbtn.primary:hover:not(:disabled) { background: #1177bb; }
.cv-sbtn.warn { border-color: #d29922; color: #f2cc60; }
.cv-sbtn:disabled { opacity: .45; }
.cv-status-ro.edit { background: rgba(14, 99, 156, .35); color: #9cdcfe; }
@media (max-width: 900px) {
  .cv-side { position: absolute; right: 0; top: 0; bottom: 0; width: min(300px, 85vw); box-shadow: -8px 0 24px rgba(0,0,0,.45); }
}
</style>
