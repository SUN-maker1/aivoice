<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { state, toast, toasts } from '../lib/state'
import { loadConfig, loadProviders, abortCu } from '../lib/api'
import { t } from '../lib/i18n'
import {
  cuVoice, startCuVoice, stopCuVoice, answerCuConfirm, resumeCuVoice,
  resolveVoiceModel, sendCuVoiceText,
} from '../lib/cuVoice'
import { skydiveState, postSkydive, applySkydiveTranscript, type SkydiveDroppedFile } from '../lib/skydiveBus'
import { sendMessage } from '../lib/chat'
import { SKYDIVE_OUTER_D, SKYDIVE_ARROW_D } from '../lib/skydiveShape'
import Icon from './Icon.vue'

const props = withDefaults(defineProps<{ native?: boolean; convId?: string }>(), { native: false, convId: '' })
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'drag-begin'): void
  (e: 'drag-to', delta: { dx: number; dy: number }): void
  (e: 'drag-end'): void
}>()

const LS_MODEL = 'aivoice.skydive.model'
const uid = `skw-${Math.random().toString(36).slice(2, 9)}`

const hovered = ref(false)
const stageEl = ref<HTMLElement | null>(null)
let hoverLeaveTimer: ReturnType<typeof setTimeout> | null = null

function clearHoverTimer() {
  if (hoverLeaveTimer) { clearTimeout(hoverLeaveTimer); hoverLeaveTimer = null }
}

function scheduleHoverClose() {
  if (hoverLeaveTimer) return
  hoverLeaveTimer = setTimeout(() => {
    hoverLeaveTimer = null
    hovered.value = false
  }, 260)
}

function pointInEl(x: number, y: number, sel: string, pad = 0): boolean {
  const el = stageEl.value?.querySelector(sel) as HTMLElement | null
  if (!el) return false
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return false
  return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad
}

function inTri(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number): boolean {
  const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
  if (Math.abs(d) < 1e-6) return false
  const u = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / d
  const v = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / d
  return u >= 0 && v >= 0 && u + v <= 1
}

/** 安全三角走廊：以花球/胶囊底边为顶边、快捷条上沿（固定槽位位置，不随过渡 transform 抖动）为底边构成左右双三角 */
function inSafeTriangle(x: number, y: number): boolean {
  const pillEl = stageEl.value?.querySelector('.skw-pill') as HTMLElement | null
  const foldEl = stageEl.value?.querySelector('.skw-fold') as HTMLElement | null
  if (!pillEl || !foldEl) return false
  const pr = pillEl.getBoundingClientRect()
  const fr = foldEl.getBoundingClientRect()
  if (!fr.height) return false
  const topY = pr.bottom - 3
  const targetTop = pr.bottom + 4
  const targetBottom = targetTop + 38
  const leftX = Math.min(pr.left, fr.left) - 10
  const rightX = Math.max(pr.right, fr.right) + 10
  if (y < topY || y > targetBottom + 10) return false
  const pad = 12
  return inTri(x, y, pr.left, topY, pr.right, topY, leftX - pad, targetBottom)
    || inTri(x, y, pr.left, topY, pr.right, topY, rightX + pad, targetBottom)
}

function onWindowMouseMove(e: MouseEvent) {
  const x = e.clientX, y = e.clientY
  const onCore = pointInEl(x, y, '.skw-orb-zone', 6) || pointInEl(x, y, '.skw-pill', 4)
  const onStrip = stripVisible.value && pointInEl(x, y, '.skw-strip', 5)
  const onCard = inputOpen.value && pointInEl(x, y, '.skw-card', 3)
  const onOther = pointInEl(x, y, '.skw-notice', 3) || pointInEl(x, y, '.skw-review', 3)
  const inCorridor = stripVisible.value && inSafeTriangle(x, y)
  if (onCore || onStrip || onCard || onOther || inCorridor) {
    clearHoverTimer()
    hovered.value = true
  } else {
    scheduleHoverClose()
  }
}

function onWindowMouseOut(e: MouseEvent) {
  if ((e as any).relatedTarget) return
  scheduleHoverClose()
}

const inputOpen = ref(false)
const modelOpen = ref(false)
const modelQuery = ref('')
const text = ref('')
const files = ref<SkydiveDroppedFile[]>([])
const dragOver = ref(false)
const selectedModel = ref<string>(localStorage.getItem(LS_MODEL) || '')
const modelAnchorWrap = ref<HTMLElement | null>(null)
const inputEl = ref<HTMLTextAreaElement | null>(null)
const fileInputEl = ref<HTMLInputElement | null>(null)
const localTip = ref('')
let tipTimer: ReturnType<typeof setTimeout> | null = null

function showTip(s: string, ms = 3600) {
  localTip.value = s
  if (tipTimer) clearTimeout(tipTimer)
  tipTimer = setTimeout(() => { localTip.value = '' }, ms)
}

const effectiveConvId = computed(() => String(props.convId || state.activeId || ''))
const activeModelLabel = computed(() => selectedModel.value || resolveVoiceModel() || state.cfg.model || '')

const stripVisible = computed(() => hovered.value || inputOpen.value || dragOver.value)
type Mood = 'idle' | 'listening' | 'speaking' | 'thinking' | 'acting' | 'review' | 'paused'
const mood = computed<Mood>(() => {
  if (cuVoice.confirm) return 'review'
  if (cuVoice.pausedTakeover) return 'paused'
  switch (cuVoice.phase) {
    case 'listening': return 'listening'
    case 'speaking': return 'speaking'
    case 'thinking': return 'thinking'
    case 'tool': return 'acting'
    default: return 'idle'
  }
})

const pillLabel = computed(() => {
  if (cuVoice.confirm) return t('待确认')
  if (cuVoice.pausedTakeover) return t('已暂停')
  if (cuVoice.connecting) return 'Connecting...'
  switch (cuVoice.phase) {
    case 'tool': return 'Working'
    case 'thinking': return 'Thinking'
    case 'speaking': return 'Speaking'
    case 'listening': return cuVoice.muted ? t('已闭麦') : 'Listening'
    default:
      if (cuVoice.active) return 'Listening'
      return inputOpen.value ? t('文字指令模式') : 'Skydive'
  }
})

const pillTitle = computed(() => {
  if (cuVoice.phase === 'tool' && cuVoice.lastToolSummary) return cuVoice.lastToolSummary
  return inputOpen.value ? pillLabel.value : `${pillLabel.value} · ${t('点击展开输入框')}`
})

const noticeText = computed(() => localTip.value)

const showStopSquare = computed(() => cuVoice.active || cuVoice.connecting)

const orbLevelScale = computed(() => {
  if (mood.value !== 'listening' || cuVoice.muted) return 1
  return 1 + Math.min(1, cuVoice.micLevel || 0) * 0.12
})

const statusCardsVisible = computed(() => !!cuVoice.confirm || cuVoice.pausedTakeover)

/* ---------------- 语音会话控制 ---------------- */
function handleTranscript(role: 'user' | 'assistant', key: string, content: string) {
  if (props.native) postSkydive({ type: 'transcript', convId: effectiveConvId.value, role, key, content })
  else applySkydiveTranscript({ convId: effectiveConvId.value, role, key, content })
}

async function startVoiceSession() {
  if (cuVoice.active || cuVoice.connecting) return
  const model = selectedModel.value || resolveVoiceModel()
  if (model) selectedModel.value = selectedModel.value || ''
  await startCuVoice({
    convId: effectiveConvId.value,
    model,
    persist: false,
    onTranscript: handleTranscript,
  })
  if (cuVoice.errorText && !cuVoice.active) {
    showTip(cuVoice.errorText, 6000)
  }
}

function togglePillButton() {
  if (cuVoice.active || cuVoice.connecting) stopCuVoice()
  else void startVoiceSession()
}

async function switchModel(next: string) {
  selectedModel.value = next
  try { localStorage.setItem(LS_MODEL, next) } catch { /* ignore */ }
  modelOpen.value = false
  modelQuery.value = ''
  if (cuVoice.active || cuVoice.connecting) {
    stopCuVoice()
    await new Promise((r) => setTimeout(r, 260))
    void startVoiceSession()
  }
}

const realtimeModels = computed(() => {
  const list: Array<{ model: string; provName: string }> = []
  const seen = new Set<string>()
  for (const p of state.providers || []) {
    for (const m of (p as any).models || []) {
      const name = String(m || '')
      if (!/realtime/i.test(name) || seen.has(name)) continue
      seen.add(name)
      list.push({ model: name, provName: String((p as any).name || (p as any).id || '') })
    }
  }
  const cur = activeModelLabel.value
  if (cur && !seen.has(cur)) list.unshift({ model: cur, provName: t('当前') })
  const q = modelQuery.value.trim().toLowerCase()
  return q ? list.filter((x) => x.model.toLowerCase().includes(q) || x.provName.toLowerCase().includes(q)) : list
})

/* ---------------- 收起 / 展开与关闭 ---------------- */
function toggleInputCard(force?: boolean) {
  inputOpen.value = force !== undefined ? force : !inputOpen.value
  if (inputOpen.value) {
    nextTick(() => {
      inputEl.value?.focus()
      autoResizeText()
    })
  } else {
    modelOpen.value = false
  }
}

function closeWidget() {
  stopCuVoice()
  if (props.native) postSkydive({ type: 'closed' })
  emit('close')
}

function openMainWindow() {
  if (props.native) postSkydive({ type: 'open-chat', convId: effectiveConvId.value })
  void (window as any).aivoiceShell?.showMainWindow?.()
}

function onShellAbort() {
  stopCuVoice()
}

/* ---------------- 文件拖入与 + 选择 ---------------- */
function formatSize(n: number): string {
  if (!n) return ''
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB'
  return Math.max(1, Math.round(n / 1024)) + 'KB'
}

function basenameOf(p: string): string {
  return String(p).split(/[\\/]/).pop() || p
}

function addPaths(paths: string[]) {
  let added = 0
  for (const raw of paths) {
    const p = String(raw || '').trim()
    if (!p) continue
    if (files.value.some((f) => f.path.toLowerCase() === p.toLowerCase())) continue
    files.value.push({ name: basenameOf(p), path: p, size: 0 })
    added++
  }
  if (added) {
    inputOpen.value = true
    nextTick(() => { autoResizeText(); inputEl.value?.focus() })
  }
}

function onDragOver(e: DragEvent) {
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
}

function onStageDragEnter(e: DragEvent) {
  if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
  e.preventDefault()
  dragOver.value = true
  inputOpen.value = true
}

function onStageDragLeave(e: DragEvent) {
  const root = e.currentTarget as HTMLElement | null
  const next = e.relatedTarget as Node | null
  if (root && next && root.contains(next)) return
  dragOver.value = false
}

function onDrop(e: DragEvent) {
  dragOver.value = false
  const dropped = Array.from(e.dataTransfer?.files || [])
  if (!dropped.length) return
  const paths: string[] = []
  const noPath: string[] = []
  for (const f of dropped) {
    const p = (window as any).aivoiceShell?.pathForFile ? String((window as any).aivoiceShell.pathForFile(f) || '') : ''
    if (p) paths.push(p)
    else noPath.push(f.name)
  }
  if (paths.length) addPaths(paths)
  if (noPath.length) {
    toast(t('当前浏览器模式未拿到磁盘绝对路径，请用桌面客户端发送本地文件'), 4200)
  }
}

async function pickViaPlus() {
  const shell = (window as any).aivoiceShell
  if (shell?.pickFiles) {
    try {
      const paths = await shell.pickFiles()
      if (Array.isArray(paths)) addPaths(paths.map((x: any) => String(x)))
    } catch { /* ignore */ }
  } else {
    fileInputEl.value?.click()
  }
}

function onNativeFileInput(e: Event) {
  const input = e.target as HTMLInputElement
  const arr = Array.from(input.files || [])
  if (arr.length) onDrop({ dataTransfer: { files: arr } } as unknown as DragEvent)
  input.value = ''
}

function removeFile(idx: number) {
  files.value.splice(idx, 1)
}

/* ---------------- 文本发送 ---------------- */
function composeInstruction(): { modelText: string; displayText: string } | null {
  const tRaw = text.value.trim()
  if (!tRaw && !files.value.length) return null
  if (!files.value.length) return { modelText: tRaw, displayText: tRaw }
  const lines = files.value.map((f, i) => `${i + 1}. ${f.path || f.name}（文件名 ${f.name}）`)
  const fileBlock = `【用户附加的本地文件完整路径】\n${lines.join('\n')}`
  const routeTip = '发送本地文件用软件无关通用原语（对齐双模行协议）：先用 open_app 打开目标聊天软件并按当前截图坐标点开会话（确认顶部标题是目标接收人），点击输入框后用 file_paste "文件绝对路径" 粘贴文件（多个路径用分号分隔写在一个 file_paste 里即可）；file_paste 后系统会自动先给你新图，确认文件已进入输入框后，只有用户明确要求发送才 press ENTER，只让编辑/发送预览则停在这里。若软件不支持 Ctrl+V 文件，用 click 点「附件/回形针」按钮打开系统文件对话框，再 type("完整路径") 后 press ENTER。严禁坐标 drag 拖桌面图标，未在当前画面看到已发送文件气泡/卡片不要说已发送。'
  const modelText = tRaw
    ? `${tRaw}\n\n${fileBlock}\n（用户要求发文件时：${routeTip}若指令是分析文件内容则按分析需求处理。）`
    : `用户给你拖入了本地文件，请发送到聊天软件。${fileBlock}\n（若上文已明确接收对象，直接按以下方法发送：${routeTip}若未指明接收对象，先用一句话问用户要发给谁，严禁擅自发给陌生人。）`
  const displayText = `${tRaw || '请发送这些文件'}${files.value.length ? `\n📎 ${files.value.map((f) => f.name).join('、')}` : ''}`
  return { modelText, displayText }
}

async function submitText() {
  const payload = composeInstruction()
  if (!payload) return
  text.value = ''
  files.value = []
  // 发出后立即收起输入卡恢复成紧凑球+状态胶囊，避免展开的大输入卡一直盖在目标应用窗口上干扰用户和操控
  toggleInputCard(false)
  hovered.value = false
  nextTick(autoResizeText)

  if (cuVoice.active && sendCuVoiceText(payload.modelText, payload.displayText)) {
    showTip(t('已发给实时助手'), 1800)
    return
  }
  if (props.native) {
    // 释放悬浮窗 OS 键盘焦点，防止后续 S1 的 type/press 打进隐藏的悬浮窗输入框或焦点留在置顶球上
    try { (window as any).aivoiceShell?.skydiveBlur?.() } catch { /* ignore */ }
    const reqId = `r_${Date.now().toString(36)}`
    postSkydive({ type: 'send-text', text: payload.modelText, convId: effectiveConvId.value, reqId })
    showTip(t('已提交到对话执行'), 3000)
  } else {
    void sendMessage(payload.modelText, { convId: effectiveConvId.value || undefined, cuMode: true })
    showTip(t('已在当前对话执行'), 3000)
  }
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (e as any).keyCode !== 229) {
    e.preventDefault()
    void submitText()
  } else if (e.key === 'Escape') {
    if (modelOpen.value) { e.stopPropagation(); modelOpen.value = false }
  }
}

function autoResizeText() {
  const el = inputEl.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(112, Math.max(24, el.scrollHeight)) + 'px'
}

/* ---------------- 急停 ---------------- */
async function emergencyStop() {
  stopCuVoice()
  try { await abortCu('skydive-orb') } catch { /* ignore */ }
  showTip(t('已急停桌面操控'), 3000)
}

/* ---------------- 悬浮球/胶囊拖动与点击 ---------------- */
const dragState = { active: false, moved: false, sx: 0, sy: 0 }
let suppressClick = false

function onDragPointerDown(e: PointerEvent) {
  if (e.button !== 0) return
  if ((e.target as HTMLElement).closest('[data-no-drag]')) return
  dragState.active = true
  dragState.moved = false
  dragState.sx = e.screenX
  dragState.sy = e.screenY
  try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId) } catch { /* ignore */ }
}

function onDragPointerMove(e: PointerEvent) {
  if (!dragState.active) return
  const dx = e.screenX - dragState.sx
  const dy = e.screenY - dragState.sy
  if (!dragState.moved && Math.hypot(dx, dy) < 5) return
  if (!dragState.moved) { dragState.moved = true; emit('drag-begin') }
  emit('drag-to', { dx, dy })
}

function onDragPointerUp(e: PointerEvent) {
  if (!dragState.active) return
  const wasMoved = dragState.moved
  dragState.active = false
  dragState.moved = false
  try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId) } catch { /* ignore */ }
  if (wasMoved) {
    suppressClick = true
    setTimeout(() => { suppressClick = false }, 80)
    emit('drag-end')
  }
}

function onPillLabelClick() {
  if (suppressClick) return
  toggleInputCard()
}

function onGlobalDocDown(e: MouseEvent) {
  if (!modelOpen.value && !inputOpen.value) return
  if (modelAnchorWrap.value && modelAnchorWrap.value.contains(e.target as Node)) return
  // 点击落在悬浮窗任何可交互区之外 → 收起输入框与模型下拉（非 native 内联模式）
  const t = e.target as HTMLElement | null
  if (!props.native && inputOpen.value && !(t && typeof t.closest === 'function' && t.closest('[data-skw-interactive]'))) {
    toggleInputCard(false)
  }
  modelOpen.value = false
}

// 原生透明悬浮窗：鼠标在 UI 外会穿透，页面收不到点击，靠主进程全局左键坐标通知。
// 坐标已是相对窗口的 DIP 位置，用 elementFromPoint 判断是否在可交互区，不在则收起输入框。
let unsubGlobalDown: (() => void) | null = null
function onNativeGlobalDown(p: { x: number; y: number }) {
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return
  if (!inputOpen.value && !modelOpen.value) return
  const el = document.elementFromPoint(p.x, p.y) as HTMLElement | null
  const onInteractive = !!(el && typeof el.closest === 'function' && el.closest('[data-skw-interactive]'))
  if (!onInteractive) {
    if (inputOpen.value) toggleInputCard(false)
    modelOpen.value = false
  }
}

// 原生悬浮窗是独立 BrowserWindow，不挂主窗口的 ToastHost：把 toast 同步到胶囊提示上
if (props.native) {
  watch(() => toasts[toasts.length - 1]?.id, () => {
    const last = toasts[toasts.length - 1]
    if (last?.msg) showTip(last.msg, Math.min(6000, Math.max(2800, last.ms || 3200)))
  })
}

watch(() => cuVoice.errorText, (msg) => {
  if (msg) showTip(msg, 6000)
})

/* ---------------- 状态同步给主窗口侧边图标 ---------------- */
watch(
  () => [cuVoice.phase, cuVoice.active, pillLabel.value] as const,
  ([phase, , label]) => {
    skydiveState.phase = phase
    skydiveState.label = label
    if (props.native) postSkydive({ type: 'state', phase, label })
  },
)

onMounted(async () => {
  document.addEventListener('mousedown', onGlobalDocDown, true)
  window.addEventListener('mousemove', onWindowMouseMove, { passive: true })
  window.addEventListener('mouseout', onWindowMouseOut, { passive: true })
  const shell = (window as any).aivoiceShell
  try { shell?.onCuAbort?.(onShellAbort) } catch { /* ignore */ }
  if (props.native) {
    try { unsubGlobalDown = shell?.onSkydiveGlobalDown?.(onNativeGlobalDown) || null } catch { /* ignore */ }
  }
  if (!state.cfg.model) await loadConfig().catch(() => {})
  if (!state.providers.length) await loadProviders().catch(() => {})
  void startVoiceSession()
})

onUnmounted(() => {
  document.removeEventListener('mousedown', onGlobalDocDown, true)
  window.removeEventListener('mousemove', onWindowMouseMove)
  window.removeEventListener('mouseout', onWindowMouseOut)
  unsubGlobalDown?.()
  if (tipTimer) clearTimeout(tipTimer)
  clearHoverTimer()
  stopCuVoice()
})
</script>

<template>
  <div
    ref="stageEl"
    class="skw-stage"
    :class="{ 'native-mode': native }"
    @dragenter="onStageDragEnter"
    @dragover.prevent="onDragOver"
    @dragleave="onStageDragLeave"
    @drop.prevent="onDrop"
  >
    <!-- 官方 6 瓣蓝色玻璃花球徽标（原地绽放出场） -->
    <div
      class="skw-orb-zone" data-skw-interactive
      :title="t('拖动移动位置；鼠标悬停展开快捷条')"
      @pointerdown="onDragPointerDown"
      @pointermove="onDragPointerMove"
      @pointerup="onDragPointerUp"
      @pointercancel="onDragPointerUp"
    >
      <div class="skw-badge" :class="[`mood-${mood}`, { hover: hovered, muted: cuVoice.muted && cuVoice.active }]">
        <div class="skw-badge-bloom">
          <div class="skw-badge-scale" :style="{ transform: `scale(${orbLevelScale.toFixed(3)})` }">
            <svg class="skw-badge-svg" viewBox="0 0 24 24" aria-hidden="true">
              <defs>
                <radialGradient :id="`${uid}-body`" cx="0.48" cy="0.36" r="0.68" fx="0.45" fy="0.3">
                  <stop offset="0" stop-color="#4fd6ff" />
                  <stop offset="0.45" stop-color="#22b5ff" />
                  <stop offset="0.78" stop-color="#1b86ff" />
                  <stop offset="1" stop-color="#2563eb" />
                </radialGradient>
                <radialGradient :id="`${uid}-deep`" cx="0.5" cy="0.9" r="0.5">
                  <stop offset="0" stop-color="#1d4ed8" stop-opacity="0.85" />
                  <stop offset="1" stop-color="#1d4ed8" stop-opacity="0" />
                </radialGradient>
                <linearGradient :id="`${uid}-rim`" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stop-color="#ffffff" />
                  <stop offset="0.5" stop-color="#e8fcff" />
                  <stop offset="1" stop-color="#c4f1ff" />
                </linearGradient>
                <linearGradient :id="`${uid}-arrow`" x1="0.3" y1="0.1" x2="0.6" y2="0.95">
                  <stop offset="0" stop-color="#143b6e" />
                  <stop offset="0.55" stop-color="#0c2858" />
                  <stop offset="1" stop-color="#0a144d" />
                </linearGradient>
                <clipPath :id="`${uid}-clip`">
                  <path :d="SKYDIVE_OUTER_D" />
                </clipPath>
                <filter :id="`${uid}-rimblur`" x="-20%" y="-20%" width="140%" height="140%">
                  <feGaussianBlur stdDeviation="0.42" />
                </filter>
                <filter :id="`${uid}-shadow`" x="-30%" y="-30%" width="160%" height="160%">
                  <feDropShadow dx="0" dy="0.5" stdDeviation="0.6" flood-color="#0c4a9e" flood-opacity="0.26" />
                </filter>
              </defs>
              <g :filter="`url(#${uid}-shadow)`">
                <path :d="SKYDIVE_OUTER_D" :fill="`url(#${uid}-body)`" />
              </g>
              <g :clip-path="`url(#${uid}-clip)`">
                <rect x="0" y="12" width="24" height="12" :fill="`url(#${uid}-deep)`" />
                <path :d="SKYDIVE_OUTER_D" fill="none" :stroke="`url(#${uid}-rim)`" stroke-width="3.2" :filter="`url(#${uid}-rimblur)`" />
                <path :d="SKYDIVE_OUTER_D" fill="none" stroke="#f5feff" stroke-width="1.15" opacity="0.95" />
              </g>
              <path :d="SKYDIVE_OUTER_D" fill="none" stroke="rgba(110, 176, 244, .5)" stroke-width="0.26" />
              <path :d="SKYDIVE_ARROW_D" :fill="`url(#${uid}-arrow)`" opacity="0.92" />
            </svg>
          </div>
        </div>
      </div>

    </div>

    <!-- 官方浅白磨砂状态胶囊（常驻布局盒，延迟弹出，避免窗口中途改尺寸） -->
    <div
      class="skw-pill" data-skw-interactive :title="pillTitle"
      @pointerdown="onDragPointerDown"
      @pointermove="onDragPointerMove"
      @pointerup="onDragPointerUp"
      @pointercancel="onDragPointerUp"
    >
      <span class="skw-pill-text" @click.stop="onPillLabelClick">{{ pillLabel }}</span>
      <button
        type="button" class="skw-pill-btn" data-no-drag
        :title="cuVoice.active || cuVoice.connecting ? t('停止当前语音任务') : t('开启语音对话')"
        @click.stop="togglePillButton"
      >
        <span v-if="showStopSquare" class="skw-stop-square"></span>
        <Icon v-else name="mic" :size="11" />
      </button>
    </div>

    <!-- 官方次级提示胶囊（对齐官方 Slow connection / 额度提示小胶囊，不挤占主状态胶囊） -->
    <Transition name="skw-expand">
      <div v-if="noticeText" class="skw-notice" data-skw-interactive :title="noticeText">
        <span class="skw-notice-dot"></span>
        <span class="skw-notice-text">{{ noticeText }}</span>
      </div>
    </Transition>

    <!-- 确认与人工接管暂停卡 -->
    <Transition name="skw-expand">
      <div v-if="statusCardsVisible" class="skw-review" data-skw-interactive>
        <template v-if="cuVoice.confirm">
          <div class="skw-review-title">{{ t('AI 请求执行操作') }}</div>
          <div class="skw-review-desc">{{ cuVoice.confirm.summary }}</div>
          <div class="skw-review-btns">
            <button type="button" class="primary" @click="answerCuConfirm('once')">{{ t('本次允许') }}</button>
            <button type="button" @click="answerCuConfirm('session')">{{ t('本次会话允许') }}</button>
            <button type="button" class="ghost" @click="answerCuConfirm('reject')">{{ t('拒绝') }}</button>
          </div>
        </template>
        <template v-else>
          <div class="skw-review-title">{{ t('已让权暂停（检测到你操作了键鼠）') }}</div>
          <div class="skw-review-btns">
            <button type="button" class="primary" @click="resumeCuVoice()">{{ t('继续') }}</button>
            <button type="button" class="ghost" @click="stopCuVoice()">{{ t('结束语音') }}</button>
          </div>
        </template>
      </div>
    </Transition>

    <!-- hover 下拉快捷条（外层槽位永不拦截鼠标；只有胶囊本体在展开时接收点击与原生鼠标捕获） -->
    <div
      class="skw-fold" :class="{ open: stripVisible }" :aria-hidden="!stripVisible"
    >
      <div class="skw-strip" :data-skw-interactive="stripVisible ? '' : undefined">
        <button
          type="button" class="skw-tool-btn"
          :title="t('在主窗口中打开')"
          @click.stop="openMainWindow"
        >
          <Icon name="external" :size="14" />
        </button>
        <button
          type="button" class="skw-tool-btn edit-btn"
          :class="{ on: inputOpen }"
          :title="t('输入文字指令 / 拖入文件')"
          @click.stop="toggleInputCard()"
        >
          <Icon name="edit" :size="15" />
        </button>
        <button
          type="button" class="skw-tool-btn stop-cu-btn"
          :title="t('急停鼠标键盘接管（Ctrl+Alt+Esc）')"
          @click.stop="emergencyStop"
        >
          <Icon name="stop" :size="13" />
        </button>
        <span class="skw-strip-sep"></span>
        <button type="button" class="skw-tool-btn close-btn" :title="t('关闭 Skydive 悬浮球')" @click.stop="closeWidget">
          <Icon name="close" :size="14" />
        </button>
      </div>
    </div>

    <!-- 点击胶囊文字或编辑图标后展开的输入卡 -->
    <Transition name="skw-expand">
      <div
        v-if="inputOpen"
        class="skw-card"
        :class="{ dragover: dragOver }"
        data-skw-interactive
      >
        <div v-if="files.length" class="skw-files">
          <div v-for="(f, idx) in files" :key="f.path || f.name" class="skw-file-chip" :title="f.path || f.name">
            <Icon name="file" :size="13" />
            <span class="skw-file-name">{{ f.name }}</span>
            <span v-if="f.size" class="skw-file-size">{{ formatSize(f.size) }}</span>
            <button type="button" class="skw-file-x" :title="t('移除')" @click.stop="removeFile(idx)">
              <Icon name="close" :size="11" />
            </button>
          </div>
        </div>

        <textarea
          ref="inputEl"
          v-model="text"
          class="skw-textarea"
          rows="1"
          :placeholder="cuVoice.active ? t('边通话边打字插话…可直接拖入文件') : t('发消息…可直接拖入文件')"
          @input="autoResizeText"
          @keydown="onKeydown"
        ></textarea>

        <div class="skw-bar">
          <button type="button" class="skw-bar-icon" :title="t('添加本地文件（也可直接拖入）')" @click.stop="pickViaPlus">
            <Icon name="plus" :size="17" />
          </button>
          <input ref="fileInputEl" type="file" multiple style="display:none" @change="onNativeFileInput" />

          <div ref="modelAnchorWrap" class="skw-model-wrap">
            <button
              type="button" class="skw-model-pill"
              :title="t('选择 Skydive 实时语音/操控模型（不影响主聊天模型）')"
              @click.stop="modelOpen = !modelOpen"
            >
              <span class="skw-model-dot"></span>
              <span class="skw-model-name">{{ activeModelLabel || t('选择模型') }}</span>
              <span v-if="!selectedModel" class="skw-model-auto">{{ t('自动') }}</span>
              <Icon name="chevron-down" :size="12" />
            </button>
          </div>

          <div class="skw-bar-right">
            <button
              type="button" class="skw-bar-icon mic-btn"
              :class="{ active: cuVoice.active }"
              :title="cuVoice.active ? t('结束语音通话（转为纯文字模式）') : t('开启全双工语音对话')"
              @click.stop="cuVoice.active ? stopCuVoice() : startVoiceSession()"
            >
              <Icon name="mic" :size="16" />
            </button>
            <button
              type="button" class="skw-send-btn"
              :class="{ ready: !!(text.trim() || files.length) }"
              :title="t('发送')"
              @click.stop="submitText"
            >
              <Icon name="send" :size="14" />
            </button>
          </div>
        </div>

        <div v-if="modelOpen" class="skw-model-pop">
          <input v-model="modelQuery" class="skw-model-search" :placeholder="t('搜索实时模型（名称含 realtime）')" />
          <div class="skw-model-list">
            <button type="button" class="skw-model-item" :class="{ sel: !selectedModel }" @click="switchModel('')">
              <span class="skw-mi-name">{{ t('自动跟随主模型') }}</span>
              <Icon v-if="!selectedModel" name="check" :size="13" />
            </button>
            <button
              v-for="m in realtimeModels" :key="m.model"
              type="button" class="skw-model-item" :class="{ sel: selectedModel === m.model }"
              @click="switchModel(m.model)"
            >
              <div class="skw-mi-left">
                <span class="skw-mi-name">{{ m.model }}</span>
                <span class="skw-mi-prov">{{ m.provName }}</span>
              </div>
              <Icon v-if="selectedModel === m.model" name="check" :size="13" />
            </button>
            <div v-if="!realtimeModels.length" class="skw-model-empty">{{ t('未找到含 realtime 的模型') }}</div>
          </div>
        </div>

        <div v-if="dragOver" class="skw-drop-tip">{{ t('松开即可把文件放进输入框（发送走通用剪贴板或文件对话框）') }}</div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.skw-stage {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  width: max-content;
  max-width: none;
  user-select: none;
  font-family: var(--font-sans, 'Inter Variable', system-ui, -apple-system, 'Microsoft YaHei', sans-serif);
  color: #1f2328;
}

/* ---------- 官方蓝色玻璃花球徽标（64~66px 可视直径 + 冰白内发光倒角） ---------- */
.skw-orb-zone {
  position: relative;
  z-index: 3;
  width: 88px;
  height: 76px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: grab;
  touch-action: none;
}
.skw-orb-zone:active { cursor: grabbing; }

.skw-badge { position: relative; width: 72px; height: 72px; transition: transform .25s cubic-bezier(.2, .8, .2, 1); }
.skw-badge.hover { transform: scale(1.03); }

.skw-badge-bloom {
  width: 100%; height: 100%;
  transform-origin: 50% 50%;
  animation: skw-badge-bloom .44s cubic-bezier(.2, .88, .26, 1.14) both;
}
.skw-badge-scale { width: 100%; height: 100%; transition: transform .12s ease-out; }
.skw-badge-svg { width: 72px; height: 72px; display: block; overflow: visible; }

@keyframes skw-badge-bloom {
  0% { transform: scale(.24); opacity: 0; filter: blur(7px) brightness(1.35); }
  58% { transform: scale(1.05); opacity: 1; filter: blur(.4px) brightness(1.08); }
  100% { transform: scale(1); opacity: 1; filter: blur(0) brightness(1); }
}

.mood-listening .skw-badge { animation: skw-halo-listen 3.2s .5s ease-in-out infinite; }
.mood-speaking .skw-badge { animation: skw-halo-speak 1.4s ease-in-out infinite; }
.mood-thinking .skw-badge, .mood-acting .skw-badge { animation: skw-halo-work 1.1s ease-in-out infinite; }
.mood-paused .skw-badge-svg { filter: saturate(.45) opacity(.85); }

@keyframes skw-halo-listen {
  0%, 100% { filter: drop-shadow(0 0 0 rgba(90, 200, 255, 0)); }
  50% { filter: drop-shadow(0 0 10px rgba(90, 200, 255, .42)); }
}
@keyframes skw-halo-speak {
  0%, 100% { transform: scale(1); filter: drop-shadow(0 0 4px rgba(60, 180, 255, .2)); }
  50% { transform: scale(1.04); filter: drop-shadow(0 0 12px rgba(60, 180, 255, .5)); }
}
@keyframes skw-halo-work {
  0%, 100% { filter: drop-shadow(0 0 3px rgba(60, 150, 255, .22)); }
  50% { filter: drop-shadow(0 0 13px rgba(60, 150, 255, .5)); }
}

/* ---------- 浅白磨砂状态胶囊 ---------- */
.skw-pill {
  margin-top: -12px;
  position: relative;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 11px;
  max-width: 300px;
  box-sizing: border-box;
  height: 34px;
  padding: 0 7px 0 15px;
  border-radius: 999px;
  background: rgba(249, 250, 252, .96);
  border: 1px solid rgba(255, 255, 255, .88);
  box-shadow:
    0 0 0 .5px rgba(15, 23, 42, .07),
    0 6px 20px rgba(15, 23, 42, .13),
    0 1.5px 4px rgba(15, 23, 42, .06);
  cursor: grab;
  touch-action: none;
  transform-origin: 50% 20%;
  animation: skw-pill-enter .38s .3s cubic-bezier(.22, .9, .28, 1.12) both;
}
.skw-pill:active { cursor: grabbing; }

@keyframes skw-pill-enter {
  0% { opacity: 0; transform: translateY(-6px) scale(.9); }
  100% { opacity: 1; transform: translateY(0) scale(1); }
}

.skw-pill-text {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  letter-spacing: -.01em;
  color: #1f2328;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 228px;
  cursor: text;
}
.skw-pill-btn {
  flex: none;
  width: 20px; height: 20px;
  border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  background: #121316;
  color: #ffffff;
  border: none;
  padding: 0;
  cursor: pointer;
  transition: transform .15s ease, background .15s ease;
}
.skw-pill-btn:hover { transform: scale(1.08); background: #000000; }
.skw-stop-square {
  width: 7.5px; height: 7.5px;
  border-radius: 1.8px;
  background: #ffffff;
  display: block;
}

.skw-notice {
  position: relative;
  z-index: 1;
  margin-top: 7px;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 280px;
  box-sizing: border-box;
  height: 27px;
  padding: 0 13px;
  border-radius: 999px;
  background: rgba(250, 251, 253, .96);
  border: 1px solid rgba(255, 255, 255, .86);
  box-shadow: 0 4px 14px rgba(15, 23, 42, .11), 0 0 0 .5px rgba(15, 23, 42, .06);
}
.skw-notice-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: #3b9bff; }
.skw-notice-text {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 11.5px;
  font-weight: 450;
  color: #3a404a;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ---------- 下拉过渡与公共玻璃卡 ---------- */
.skw-fold {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transform: translateY(-6px);
  transition: grid-template-rows .26s cubic-bezier(.2, .85, .25, 1), opacity .2s ease, transform .26s cubic-bezier(.2, .85, .25, 1), margin-top .26s ease;
  pointer-events: none;
  margin-top: 0;
  position: relative;
  z-index: 1;
}
.skw-fold.open {
  grid-template-rows: 1fr;
  opacity: 1;
  transform: translateY(0);
  pointer-events: none;
  margin-top: 8px;
}
.skw-fold > * { min-height: 0; overflow: hidden; }
.skw-fold > .skw-strip { pointer-events: none; }
.skw-fold.open > .skw-strip { pointer-events: auto; }

/* 原生悬浮窗内：快捷条常驻完整布局槽位，只动内部胶囊的 opacity/transform，
   鼠标进出绝不触发原生窗口 setBounds，杜绝底部裁切与动画跳变；
   空白槽位 pointer-events:none 穿透，展开后 padding 桥接消除 8px 悬停断层。 */
.skw-stage.native-mode { pointer-events: none; }
.skw-stage.native-mode .skw-orb-zone,
.skw-stage.native-mode .skw-pill,
.skw-stage.native-mode .skw-notice,
.skw-stage.native-mode .skw-review,
.skw-stage.native-mode .skw-card { pointer-events: auto; }
.skw-stage.native-mode .skw-fold {
  display: flex;
  box-sizing: border-box;
  grid-template-rows: none;
  margin-top: 0;
  padding-top: 8px;
  opacity: 1;
  transform: none;
  transition: none;
  pointer-events: none;
}
.skw-stage.native-mode .skw-fold.open { margin-top: 0; padding-top: 8px; pointer-events: none; }
.skw-stage.native-mode .skw-fold > .skw-strip {
  min-height: 0;
  overflow: visible;
  opacity: 0;
  transform: translateY(-10px) scale(.94);
  transform-origin: 50% 0%;
  transition: opacity .16s ease-out, transform .32s cubic-bezier(.16, 1, .3, 1);
  pointer-events: none;
}
.skw-stage.native-mode .skw-fold.open > .skw-strip {
  opacity: 1;
  transform: translateY(0) scale(1);
  pointer-events: auto;
}

.skw-expand-enter-active {
  transition: opacity .2s cubic-bezier(.16, 1, .3, 1), transform .26s cubic-bezier(.16, 1, .3, 1), max-height .26s cubic-bezier(.16, 1, .3, 1);
  overflow: hidden;
  max-height: 520px;
  position: relative;
  z-index: 1;
}
.skw-expand-leave-active {
  transition: opacity .14s cubic-bezier(.4, 0, 1, 1), transform .17s cubic-bezier(.4, 0, 1, 1), max-height .17s cubic-bezier(.4, 0, 1, 1);
  overflow: hidden;
  max-height: 520px;
  position: relative;
  z-index: 1;
}
.skw-expand-enter-from {
  opacity: 0;
  transform: translateY(-8px) scale(.98);
  max-height: 0 !important;
}
.skw-expand-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(.97);
  max-height: 0 !important;
}

.skw-strip {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 4px 6px;
  border-radius: 999px;
  background: rgba(249, 250, 252, .96);
  border: 1px solid rgba(255, 255, 255, .88);
  box-shadow: 0 6px 20px rgba(15, 23, 42, .13), 0 0 0 .5px rgba(15, 23, 42, .06);
}
.skw-tool-btn {
  width: 28px; height: 28px;
  border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  color: #4b5563;
  cursor: pointer;
  border: none; background: transparent;
  transition: background .15s ease, color .15s ease;
}
.skw-tool-btn:hover { background: rgba(15, 23, 42, .07); color: #111827; }
.skw-tool-btn.on { background: rgba(59, 130, 246, .14); color: #1d7ff2; }
.skw-tool-btn.warn { color: #d97706; }
.skw-strip .edit-btn.on { background: rgba(59, 130, 246, .14); color: #1d7ff2; }
.skw-strip .stop-cu-btn:hover { background: rgba(239, 68, 68, .12); color: #dc2626; }
.skw-strip .close-btn:hover { background: rgba(239, 68, 68, .12); color: #dc2626; }
.skw-strip-sep { width: 1px; height: 14px; background: rgba(15, 23, 42, .1); margin: 0 2px; }

/* ---------- 确认 / 暂停卡 ---------- */
.skw-review {
  margin-top: 8px;
  width: 310px;
  padding: 12px 13px;
  border-radius: 18px;
  background: rgba(250, 251, 253, .97);
  border: 1px solid rgba(245, 158, 11, .38);
  box-shadow: 0 10px 30px rgba(15, 23, 42, .15);
}
.skw-review-title { font-size: 12.5px; font-weight: 600; color: #92400e; margin-bottom: 6px; }
.skw-review-desc { font-size: 12px; color: #374151; line-height: 1.5; margin-bottom: 10px; word-break: break-word; }
.skw-review-btns { display: flex; justify-content: flex-end; gap: 6px; flex-wrap: wrap; }
.skw-review-btns button {
  height: 27px; padding: 0 11px; border-radius: 8px; font-size: 11.5px; cursor: pointer;
  border: 1px solid rgba(15, 23, 42, .1); background: rgba(15, 23, 42, .04); color: #1f2328;
}
.skw-review-btns button.primary { background: #2f8fff; border-color: transparent; color: #fff; }
.skw-review-btns button.ghost { color: #6b7280; }

/* ---------- 输入卡（浅白磨砂圆角框） ---------- */
.skw-card {
  position: relative;
  margin-top: 8px;
  width: 410px;
  max-width: 410px;
  border-radius: 22px;
  padding: 13px 14px 10px;
  background: rgba(250, 251, 253, .97);
  border: 1px solid rgba(255, 255, 255, .88);
  box-shadow: 0 14px 40px rgba(15, 23, 42, .16), 0 0 0 .5px rgba(15, 23, 42, .07), inset 0 1px 0 rgba(255,255,255,.7);
  user-select: text;
  transition: border-color .2s ease, box-shadow .2s ease;
}
.skw-card:focus-within { border-color: rgba(59, 159, 255, .55); }
.skw-card.dragover {
  border-color: #3b9bff;
  box-shadow: 0 0 0 3px rgba(59, 155, 255, .2), 0 14px 40px rgba(15,23,42,.16);
}
.skw-files { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 8px; }
.skw-file-chip {
  display: inline-flex; align-items: center; gap: 5px;
  max-width: 190px;
  padding: 3px 5px 3px 8px;
  border-radius: 9px;
  background: rgba(59, 130, 246, .1);
  border: 1px solid rgba(59, 130, 246, .24);
  color: #1d64d8;
  font-size: 11px;
}
.skw-file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 120px; }
.skw-file-size { color: #6b7d9e; font-size: 10px; flex: none; }
.skw-file-x {
  width: 16px; height: 16px; border-radius: 50%; border: none; background: transparent;
  color: #5b6d8c; display: flex; align-items: center; justify-content: center; cursor: pointer; flex: none;
}
.skw-file-x:hover { background: rgba(15,23,42,.1); color: #111827; }

.skw-textarea {
  display: block;
  width: 100%;
  box-sizing: border-box;
  border: none;
  outline: none;
  resize: none;
  background: transparent;
  color: #1b1f24;
  -webkit-text-fill-color: #1b1f24;
  caret-color: #2f9bff;
  font-size: 14px;
  line-height: 1.5;
  min-height: 24px;
  max-height: 112px;
  font-family: inherit;
  padding: 1px 2px;
}
.skw-textarea::placeholder { color: #9298a3; -webkit-text-fill-color: #9298a3; }

.skw-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.skw-bar-icon {
  width: 28px; height: 28px;
  border-radius: 50%;
  border: none; background: transparent;
  color: #4b5563;
  display: flex; align-items: center; justify-content: center;
  cursor: pointer;
  transition: background .15s ease, color .15s ease;
}
.skw-bar-icon:hover { background: rgba(15, 23, 42, .07); color: #111827; }
.skw-bar-icon.mic-btn.active { color: #1d7ff2; background: rgba(59, 130, 246, .13); }

.skw-model-wrap { flex: 1; min-width: 0; display: flex; align-items: center; justify-content: center; }
.skw-model-pill {
  display: inline-flex; align-items: center; gap: 5px;
  max-width: 100%;
  height: 28px; padding: 0 10px;
  border-radius: 999px;
  border: 1px solid rgba(15, 23, 42, .08);
  background: rgba(15, 23, 42, .045);
  color: #2b3038;
  font-size: 12px;
  cursor: pointer;
  transition: background .15s ease;
}
.skw-model-pill:hover { background: rgba(15, 23, 42, .08); }
.skw-model-dot {
  flex: none; width: 10px; height: 10px; border-radius: 50%;
  border: 2px solid rgba(47, 159, 255, .85);
  border-top-color: transparent;
  animation: skw-spin 5s linear infinite;
}
@keyframes skw-spin { to { transform: rotate(360deg); } }
.skw-model-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 170px; }
.skw-model-auto { color: #8a909c; font-size: 11px; flex: none; }

.skw-bar-right { display: flex; align-items: center; gap: 4px; flex: none; }
.skw-send-btn {
  width: 28px; height: 28px; border-radius: 50%;
  border: none; background: rgba(15, 23, 42, .08);
  color: #8a909c;
  display: flex; align-items: center; justify-content: center;
  cursor: pointer; transition: background .15s ease, color .15s ease;
}
.skw-send-btn.ready { background: #2f9bff; color: #fff; }
.skw-send-btn.ready:hover { background: #1d8bf2; }

.skw-model-pop {
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid rgba(15, 23, 42, .08);
}
.skw-model-search {
  width: 100%; box-sizing: border-box;
  height: 29px; border-radius: 9px;
  border: 1px solid rgba(15, 23, 42, .1);
  background: rgba(15, 23, 42, .04);
  color: #1b1f24; -webkit-text-fill-color: #1b1f24; font-size: 12px;
  padding: 0 10px; outline: none;
  margin-bottom: 6px;
}
.skw-model-search::placeholder { color: #8a909c; -webkit-text-fill-color: #8a909c; }
.skw-model-list { max-height: 196px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.skw-model-item {
  display: flex; align-items: center; justify-content: space-between;
  width: 100%; text-align: left;
  padding: 6px 8px; border-radius: 8px;
  border: none; background: transparent; color: #2b3038;
  font-size: 12px; cursor: pointer; gap: 8px;
}
.skw-model-item:hover { background: rgba(15, 23, 42, .06); }
.skw-model-item.sel { background: rgba(59, 130, 246, .12); color: #1d6ff2; }
.skw-mi-left { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.skw-mi-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.skw-mi-prov { font-size: 10.5px; color: #7b8290; }
.skw-model-empty { font-size: 12px; color: #7b8290; padding: 8px; text-align: center; }

.skw-drop-tip {
  position: absolute; inset: 0;
  border-radius: 22px;
  background: rgba(226, 242, 255, .92);
  display: flex; align-items: center; justify-content: center;
  color: #1d64d8; font-size: 13px; text-align: center; padding: 16px;
  pointer-events: none;
}
</style>
