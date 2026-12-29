<script setup lang="ts">
import { t } from '../lib/i18n'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { state, activeConv, toast } from '../lib/state'
import { openCodeViewer, wsFile, wsTree, previewUrl, pushBrowserState } from '../lib/api'
import { mdToHtml } from '../lib/md'
import { addArtifact } from '../lib/artifacts'
import { shell, togglePreviewZoom } from '../lib/shell'
import Icon from './Icon.vue'
import DotMatrix16 from './DotMatrix16.vue'

/** 右视图「预览」：本地 dev server / 任意 URL 直接在面板里打开；工作区 HTML/SVG/图片/MD/PDF 一键渲染。 */
const url = ref('')
const input = ref('')
const frameKey = ref(0)
const loading = ref(false)
const htmlFiles = ref<{ ws: string; name: string; path: string }[]>([])
const currentFile = ref('')
const srcDoc = ref('')
/** 渲染方式：html=srcdoc 文档 / image=img 标签 / pdf=iframe src。URL 模式走 html。 */
const renderMode = ref<'html' | 'image' | 'pdf'>('html')

const ws = computed(() => {
  const id = activeConv()?.ws
  return state.workspaces.find((w) => w.id === id) || null
})

const props = defineProps<{
  request?: { url: string; content?: string; convId?: string; seq: number } | null
  browser?: Record<string, any> | null
  /** 用户说「验收一下」时 RightPanel 派发：出一份带截图的验收报告并归档产物 */
  verify?: { seq: number; convId?: string } | null
}>()

onMounted(async () => {
  window.addEventListener('message', onPreviewBridgeMessage)
  await loadHtmlFiles()
  // 组件可能是被 ws_preview 事件刚切出来的：挂载时 props 里已有地址，watch 不会触发，这里补一次
  applyRequest()
  if (props.browser) applyBrowser(props.browser)
  tickTimer = window.setInterval(() => { nowTick.value = Date.now() }, 1000)
})
onUnmounted(() => {
  window.removeEventListener('message', onPreviewBridgeMessage)
  for (const t of bridgeFallbackTimers.values()) window.clearTimeout(t)
  bridgeFallbackTimers.clear()
  if (stateTimer) window.clearInterval(stateTimer)
  stateTimer = undefined
  if (tickTimer) window.clearInterval(tickTimer)
  tickTimer = undefined
  if (hlTimer) window.clearTimeout(hlTimer)
  if (actTagTimer) window.clearTimeout(actTagTimer)
})
watch(() => ws.value?.id, () => void loadHtmlFiles())
watch(() => props.request?.seq, () => applyRequest())
watch(() => props.browser?.seq, () => {
  if (props.browser) applyBrowser(props.browser)
})
watch(() => props.verify?.seq, () => {
  if (props.verify) void generateVerifyReport()
})

/* ===== 浏览器桥：ws_browser 把按键 / 脚本送进同源 iframe，状态推回服务端 ===== */
const frame = ref<HTMLIFrameElement | null>(null)
let stateTimer: number | undefined
let playing = false
let lastBrowserSeq = 0
let lastBridgeId = ''

/* ===== AI 操作状态条 + 用户接管（Kimi Code 式：AI 操作页面时给状态条，一键接管/交还） ===== */
const takenOver = ref(false)
const takeoverSince = ref(0)
const lastAiAction = ref(0)
const operateSince = ref(0)
const nowTick = ref(Date.now())
let tickTimer: number | undefined
/** AI 正在操作：自动驾驶脚本在跑，或最近 6 秒内收到过按键/点击/脚本动作 */
const aiBusy = computed(() => playing || (lastAiAction.value > 0 && nowTick.value - lastAiAction.value < 6000))
const barDismissed = ref(false)
const lastActionTag = ref('')
let hlTimer: number | undefined
let actTagTimer: number | undefined
const showAgentBar = computed(() => (aiBusy.value || takenOver.value) && !!(url.value || srcDoc.value) && !barDismissed.value)
watch(takenOver, () => { barDismissed.value = false })
const aiElapsed = computed(() => (operateSince.value ? Math.max(0, Math.floor((nowTick.value - operateSince.value) / 1000)) : 0))
const userElapsed = computed(() => (takeoverSince.value ? Math.max(0, Math.floor((nowTick.value - takeoverSince.value) / 1000)) : 0))
function fmtElapsed(s: number): string {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
watch(aiBusy, (busy) => { if (!busy) operateSince.value = 0 })
function markAiAction() {
  barDismissed.value = false
  if (!operateSince.value) operateSince.value = Date.now()
  lastAiAction.value = Date.now()
}

function markActionTag(action: string) {
  if (action === 'key' || action === 'click' || action === 'eval' || action === 'play') {
    lastActionTag.value = action
    if (actTagTimer) window.clearTimeout(actTagTimer)
    actTagTimer = window.setTimeout(() => { lastActionTag.value = '' }, 2600)
  }
}

/** 在预览 iframe 内放置平滑移动的元素高亮框（同源页面可用；跨域自动静默跳过） */
function ensureHighlight(w: any): HTMLElement | null {
  try {
    const doc = w.document as Document
    const exist = doc.getElementById('__aivoice_ai_hl') as HTMLElement | null
    if (exist && exist.isConnected) return exist
    const box = doc.createElement('div')
    box.id = '__aivoice_ai_hl'
    box.style.cssText = [
      'position:fixed', 'left:0', 'top:0', 'width:0', 'height:0', 'z-index:2147483646',
      'pointer-events:none', 'opacity:0', 'box-sizing:border-box',
      'border:2px solid #4d6bfe', 'border-radius:6px',
      'background:rgba(77,107,254,0.10)',
      'box-shadow:0 0 0 4px rgba(77,107,254,0.14), 0 6px 24px rgba(77,107,254,0.26)',
      'transition:left .28s cubic-bezier(.22,1,.36,1),top .28s cubic-bezier(.22,1,.36,1),width .28s cubic-bezier(.22,1,.36,1),height .28s cubic-bezier(.22,1,.36,1),opacity .4s ease',
    ].join(';')
    const tag = doc.createElement('div')
    tag.style.cssText = 'position:absolute;top:-24px;left:-2px;padding:2px 7px;border-radius:5px;background:#4d6bfe;color:#fff;font:600 11px/1.4 system-ui,-apple-system,sans-serif;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.2)'
    tag.textContent = 'AI'
    box.appendChild(tag)
    ;(doc.body || doc.documentElement).appendChild(box)
    return box
  } catch {
    return null
  }
}

function highlightElement(w: any, el: any, label: string) {
  const box = ensureHighlight(w)
  if (!box || !el || typeof el.getBoundingClientRect !== 'function') return
  try {
    el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    const r = el.getBoundingClientRect()
    const pad = 3
    box.style.left = `${Math.round(r.left - pad)}px`
    box.style.top = `${Math.round(r.top - pad)}px`
    box.style.width = `${Math.round(Math.max(4, r.width + pad * 2))}px`
    box.style.height = `${Math.round(Math.max(4, r.height + pad * 2))}px`
    box.style.opacity = '1'
    const tag = box.firstElementChild as HTMLElement | null
    if (tag) tag.textContent = label
    if (hlTimer) window.clearTimeout(hlTimer)
    hlTimer = window.setTimeout(() => { try { box.style.opacity = '0' } catch { /* ignore */ } }, 1800)
  } catch { /* 元素失效或跨域时忽略 */ }
}

function hideHighlight() {
  if (hlTimer) window.clearTimeout(hlTimer)
  try {
    const box = previewWin()?.document?.getElementById('__aivoice_ai_hl') as HTMLElement | null
    if (box) box.style.opacity = '0'
  } catch { /* ignore */ }
}
/** 我来接管：停掉自动驾驶，告诉服务端操作权在用户手里，AI 动作先拦下 */
function takeover() {
  stopPlaying()
  takenOver.value = true
  barDismissed.value = false
  lastActionTag.value = ''
  takeoverSince.value = Date.now()
  lastAiAction.value = 0
  operateSince.value = 0
  hideHighlight()
  const w = previewWin()
  if (w) {
    try {
      w.__aivoiceLogs = (Array.isArray(w.__aivoiceLogs) ? w.__aivoiceLogs : [])
        .concat(t('用户已接管页面操作，AI 动作暂停')).slice(-60)
    } catch { /* 跨域时只推状态 */ }
  }
  pushState()
  toast(t('已接管：AI 的页面操作已暂停，你直接操作就行'))
}
/** 取消 AI 托管：停止自动驾驶并立即把页面控制权收回用户手中（后续 AI 动作全部拦截） */
function cancelAiControl() {
  takeover()
  hideHighlight()
  toast(t('已取消托管：AI 已停止操作页面，你可以直接控制'))
}
/** 交还给 AI：恢复自动驾驶（如果之前在跑），并通知服务端操作权归还 */
function handBack() {
  takenOver.value = false
  takeoverSince.value = 0
  barDismissed.value = false
  lastActionTag.value = ''
  hideHighlight()
  pushState()
  toast(t('已交还：AI 可以继续操作页面'))
  if (props.browser && String(props.browser.action || '') === 'play') applyBrowser(props.browser)
}

function previewWin(): any {
  try {
    return frame.value?.contentWindow || null
  } catch {
    return null
  }
}

function previewDoc(w: any): Document | null {
  if (!w) return null
  try {
    return w.document || null
  } catch {
    return null
  }
}

/** 预览页 rAF 兜底：iframe 不可见/窗口失焦时，浏览器会暂停 requestAnimationFrame，
 *  依赖 rAF 的游戏主循环就永远不跑（实测 index.html 卡在 intro、蛇不动）。
 *  加载后探测一次：200ms 内没回调就换成 setInterval(16ms) 驱动，保证预览里的动画能跑。 */
function patchRaf(w: any) {
  if (!w) return
  // srcdoc 沙箱 iframe 没有 allow-same-origin：读 contentWindow 属性会抛 SecurityError，
  // 这里直接放弃注入（页面自身的 rAF 仍可用），别把报错打到控制台。
  try { if (w.__aivoiceRafPatched) return } catch { return }
  w.__aivoiceRafPatched = true
  let nativeOk = false
  try {
    w.requestAnimationFrame(() => { nativeOk = true })
  } catch {
    nativeOk = false
  }
  window.setTimeout(() => {
    if (nativeOk) return
    const cbs = new Map<number, FrameRequestCallback>()
    let nid = 1
    w.requestAnimationFrame = (cb: FrameRequestCallback) => { const id = nid++; cbs.set(id, cb); return id }
    w.cancelAnimationFrame = (id: number) => { cbs.delete(id) }
    w.setInterval(() => {
      const t = w.performance?.now?.() ?? Date.now()
      for (const [id, cb] of [...cbs]) {
        cbs.delete(id)
        try { cb(t) } catch { /* 页面回调异常不影响驱动循环 */ }
      }
    }, 16)
    console.info('[aivoice] ' + t('预览 rAF 被节流，已用 setInterval 兜底驱动'))
  }, 200)
}
/** 纯 canvas 游戏没有 DOM 按钮，「开始」画在画布里：点一下画布中心 + 补一个 Enter 唤醒。
 *  已开始的游戏里点中心通常只是「移动到该点」，不会暂停，所以误伤很小。 */
function kickCanvas(w: any): string {
  try {
    const doc = w.document
    if (!doc) return ''
    const c = doc.querySelector('canvas') as HTMLCanvasElement | null
    if (c) {
      const r = c.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) {
        const x = r.left + r.width / 2
        const y = r.top + r.height / 2
        const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: w }
        c.dispatchEvent(new w.MouseEvent('mousedown', opts))
        c.dispatchEvent(new w.MouseEvent('mouseup', opts))
        c.dispatchEvent(new w.MouseEvent('click', opts))
        return t('canvas 中心 ({x},{y})', { x: String(Math.round(x)), y: String(Math.round(y)) })
      }
    }
    // 没有画布：给一次 Enter（比 Space 安全，Space 在很多游戏里是暂停）
    doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }))
    doc.dispatchEvent(new w.KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }))
    return 'Enter'
  } catch {
    return ''
  }
}

/** 注入自动驾驶前先点掉阻塞弹窗（教程 / 暂停 / 开始确认）。
 *  只认「继续/开始/明白了/接入」这类无害按钮，跳过「返回/删除/重新开始」。
 *  通用做法：只看按钮文字与 data-action，不依赖具体游戏。 */
function dismissBlockers(w: any): string {
  try {
    const doc = w.document
    if (!doc) return ''
    const ok = /明白|继续|接入|开始游戏|开始|确定|知道了|关闭|start|resume|continue|dismiss|close/i
    const bad = /返回|删除|重新开始|退出|restart|home|quit|delete|logout/i
    const btns = Array.from(doc.querySelectorAll('button,[role="button"],a')) as HTMLElement[]
    for (const b of btns) {
      const txt = ((b.innerText || b.textContent || '') + ' ' + (b.dataset?.action || '') + ' ' + (b.getAttribute('aria-label') || '')).trim()
      if (!txt || bad.test(txt)) continue
      if (ok.test(txt)) {
        b.click()
        return txt.replace(/\s+/g, ' ').slice(0, 40)
      }
    }
  } catch { /* 跨域或未加载完，忽略 */ }
  return ''
}

let lastBridgeError = ''

function pushState(reply = false) {
  // ws_preview 只带预览请求、不带 browser.conv_id；优先用服务端回传的 convId，再回退当前会话
  const convId = String(props.browser?.conv_id || props.request?.convId || activeConv()?.id || '')
  if (!convId) return
  const w = previewWin()
  const st: Record<string, any> = { url: url.value || currentFile.value || '', error: reply && lastBridgeError ? lastBridgeError : '' }
  lastBridgeError = ''
  // 后台轮询绝不携带 bridge_id，避免抢跑唤醒带 bridge_id 等待回执的请求
  if (reply && lastBridgeId) st.bridge_id = lastBridgeId
  if (reply) st.shot_done = true
  st.control = takenOver.value ? 'user' : aiBusy.value ? 'ai' : 'idle'
  try {
    if (w && previewDoc(w)) {
      if (w.__aivoiceScore !== undefined) st.score = w.__aivoiceScore
      st.text = String(w.document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 1500)
      st.log = Array.isArray(w.__aivoiceLogs) ? w.__aivoiceLogs.slice(-60) : []
      try { st.focused = !!w.document.hasFocus() } catch { /* 跨域读不到就算了 */ }
    } else if (!st.error && reply) {
      st.error = t('预览页还没加载，或处于跨域沙箱无法注入脚本（页面本身可能已在右侧正常显示）。')
    }
  } catch (e: any) {
    if (!st.error && reply) st.error = e?.message || t('读取预览页失败')
  }
  void pushBrowserState(convId, st)
}
function stopPlaying() {
  const w = previewWin()
  try {
    w?.__aivoiceStop?.()
  } catch { /* ignore */ }
  playing = false
  if (stateTimer) window.clearInterval(stateTimer)
  stateTimer = undefined
}
/** 截图前等预览文档就绪并留首帧渲染时间，避免截到 about:blank 或 CDN 脚本未执行的白屏。 */
async function waitPreviewSettled(w: Window, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const d = w.document
      if (d && d.readyState === 'complete' && d.body && d.body.children.length > 0) break
    } catch { break }
    await new Promise((r) => window.setTimeout(r, 120))
  }
  await new Promise((r) => window.setTimeout(r, 380))
}

/** 截图右视图预览页并回传服务端（模型用 ws_browser screenshot/view 单次调用即可看图）。 */
async function captureAndPush() {
  const convId = String(props.browser?.conv_id || '')
  if (!convId) return
  const nativeShot = await captureNativePreview()
  if (nativeShot) {
    const st: Record<string, any> = { screenshot: nativeShot, shot_done: true, error: '' }
    if (lastBridgeId) st.bridge_id = lastBridgeId
    await pushBrowserState(convId, st).catch(() => {})
    return
  }
  const w = previewWin()
  if (!w || !previewDoc(w) || !w.document.body) {
    // 跨域沙箱：原生截图失败（如面板不可见/未重载）时，请求沙箱内部桥在下一帧后直接导出 canvas 像素兜底
    const bid = lastBridgeId
    try {
      w.postMessage({ __aivoicePreviewCmd: true, bridge_id: bid, action: 'screenshot' }, '*')
    } catch { /* 走下方超时回执 */ }
    const nativeErr = lastNativeCaptureError
    if (bid) {
      const tkey = `${bid}:shotfallback`
      const timer = window.setTimeout(() => {
        bridgeFallbackTimers.delete(tkey)
        if (seenBridgeReplies.has(bid)) return
        lastBridgeId = bid
        void pushBrowserState(convId, {
          screenshot: '',
          shot_done: true,
          bridge_id: bid,
          error: `${nativeErr || '原生截图未成功'}，且沙箱桥未回执画布导出（页面本身可能已在右侧正常显示，请直接交付给用户看，不要重装浏览器）`,
        }).catch(() => {})
      }, 2200)
      bridgeFallbackTimers.set(tkey, timer)
    }
    return
  }
  try {
    const { default: html2canvas } = await import('html2canvas')
    const scale = Math.min(1, 1280 / Math.max(1, w.innerWidth))
    const canvas = await html2canvas(w.document.documentElement, {
      backgroundColor: '#ffffff',
      scale,
      useCORS: true,
      logging: false,
      windowWidth: w.innerWidth,
      windowHeight: w.innerHeight,
    } as any)
    // JPEG 比无损 PNG 小数倍，视觉自检无需逐像素无损，避免多轮看图把上下文撑爆
    const dataUrl = canvas.toDataURL('image/jpeg', 0.86)
    const st: Record<string, any> = { screenshot: dataUrl, shot_done: true, error: '' }
    if (lastBridgeId) st.bridge_id = lastBridgeId
    await pushBrowserState(convId, st)
  } catch (e: any) {
    const msg = e?.message || t('截图失败')
    toast(t('截图失败：') + msg)
    await pushBrowserState(convId, { screenshot: '', shot_done: true, bridge_id: lastBridgeId || undefined, error: msg }).catch(() => {})
  }
}

/** 只截图返回 dataUrl（验收报告 / 批注共用，不推服务端） */
async function snap(): Promise<string | null> {
  const w = previewWin()
  if (!w || !previewDoc(w) || !w.document.body) {
    toast(t('预览页还没加载，无法截图'))
    return null
  }
  try {
    const { default: html2canvas } = await import('html2canvas')
    const canvas = await html2canvas(w.document.documentElement, {
      backgroundColor: '#ffffff', scale: 1, useCORS: true, logging: false,
      windowWidth: w.innerWidth, windowHeight: w.innerHeight,
    } as any)
    return canvas.toDataURL('image/png')
  } catch (e: any) {
    toast(t('截图失败：') + (e?.message || t('未知错误')))
    return null
  }
}

/* ===== 验收证据：一句「验收一下」→ 截图 + 状态摘要 → 报告归档进产物页 ===== */
const verifying = ref(false)
async function generateVerifyReport() {
  if (verifying.value) return
  verifying.value = true
  try {
    const convId = String(props.verify?.convId || props.browser?.conv_id || props.request?.convId || activeConv()?.id || '')
    const image = await snap()
    if (!image) return
    // 从预览 iframe 抓状态：标题 / URL / 控制台日志 / 自定义验收钩子（__aivoiceScore 等）
    const w = previewWin()
    const st: Record<string, any> = {}
    if (w) {
      st.title = w.document?.title || ''
      st.url = w.location?.href || url.value || currentFile.value || ''
      st.logs = Array.isArray(w.__aivoiceLogs) ? w.__aivoiceLogs.slice(-30) : []
      for (const k of ['__aivoiceScore', '__aivoiceState', '__aivoiceResult']) {
        if (k in w) st[k.replace('__aivoice', '')] = w[k]
      }
      try { st.text = (w.document?.body?.innerText || '').slice(0, 800) } catch { /* 跨域忽略 */ }
    }
    const lines = [
      '# ' + t('浏览器验收报告'),
      '',
      `- ${t('页面：{name}', { name: st.title || st.url || t('（未命名）') })}`,
      `- ${t('地址：{url}', { url: st.url || '—' })}`,
      `- ${t('时间：{time}', { time: new Date().toLocaleString() })}`,
      '',
      '## ' + t('状态快照'),
      st.Score != null ? `- ${t('分数 / 结果：{v}', { v: JSON.stringify(st.Score) })}` : '',
      st.State != null ? `- ${t('运行状态：{v}', { v: JSON.stringify(st.State) })}` : '',
      st.Result != null ? `- ${t('自定义结果：{v}', { v: JSON.stringify(st.Result) })}` : '',
      st.text ? `- ${t('页面文字：{v}', { v: st.text.replace(/\n+/g, ' ').slice(0, 300) })}` : '',
      '',
      '## ' + t('控制台 / 操作日志'),
      st.logs.length ? st.logs.map((l: string) => `- ${l}`).join('\n') : '- ' + t('（无日志）'),
      '',
      '> ' + t('截图见下方产物附图。发现布局问题可直接在截图上框选批注，反馈会并入会话。'),
    ].filter((x) => x !== '').join('\n')
    addArtifact({
      convId,
      task: state.convs.find((c) => c.id === convId)?.title || t('浏览器验收'),
      kind: 'report',
      title: t('验收报告 · {name}', { name: st.title || currentFile.value || t('预览页') }),
      text: lines,
      image,
      meta: { url: st.url, title: st.title },
    })
    toast(t('验收报告已生成，收进产物页了（带截图）'))
  } finally {
    verifying.value = false
  }
}

/* ===== 批注式反馈：在截图上框选一块 → 写评论 → 直接塞回会话（不打断 agent） ===== */
const annotating = ref(false)
const box = ref<{ x: number; y: number; w: number; h: number } | null>(null)
const boxComment = ref('')
let dragStart: { x: number; y: number } | null = null
const annStage = ref<HTMLElement | null>(null)
function annPos(e: PointerEvent) {
  const r = annStage.value?.getBoundingClientRect()
  return r ? { x: e.clientX - r.left, y: e.clientY - r.top } : { x: 0, y: 0 }
}
function annDown(e: PointerEvent) {
  if (!annotating.value) return
  dragStart = annPos(e)
  box.value = { x: dragStart.x, y: dragStart.y, w: 0, h: 0 }
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
}
function annMove(e: PointerEvent) {
  if (!annotating.value || !dragStart) return
  const p = annPos(e)
  box.value = {
    x: Math.min(dragStart.x, p.x), y: Math.min(dragStart.y, p.y),
    w: Math.abs(p.x - dragStart.x), h: Math.abs(p.y - dragStart.y),
  }
}
function annUp() { dragStart = null }
function toggleAnnotate() {
  annotating.value = !annotating.value
  if (!annotating.value) { box.value = null; boxComment.value = '' }
  else toast(t('在预览画面上框选一块区域，再写评论'))
}
async function submitAnnotation() {
  const c = boxComment.value.trim()
  if (!c) { toast(t('先写点评论内容')); return }
  const b = box.value || { x: 0, y: 0, w: 0, h: 0 }
  const image = await snap()
  if (!image) return
  const convId = String(props.browser?.conv_id || props.request?.convId || activeConv()?.id || '')
  const detail = t('区域 [{x},{y} {w}×{h}]', { x: String(Math.round(b.x)), y: String(Math.round(b.y)), w: String(Math.round(b.w)), h: String(Math.round(b.h)) })
  // 产物归档：截图 + 框选坐标 + 评论
  addArtifact({
    convId,
    task: state.convs.find((x) => x.id === convId)?.title || t('截图批注'),
    kind: 'annotation',
    title: t('批注：{c}', { c: c.slice(0, 30) }),
    text: t('【画面批注】{detail}\n\n{c}', { detail, c }),
    image,
    meta: { box: b },
  })
  // 反馈并入会话：图 + 文字走同一个 sendQueue，流式中排队、不打断 agent
  window.dispatchEvent(new CustomEvent('aivoice-annotation', {
    detail: { text: t('【画面批注】{detail}：{c}', { detail, c }), image, convId },
  }))
  annotating.value = false
  box.value = null
  boxComment.value = ''
  toast(t('批注已归档，并送回会话'))
}

/* ===== 跨域沙箱预览桥：服务端注入的桥在 iframe 内执行，通过 postMessage 回传；截图走原生合成像素 ===== */
const bridgeFallbackTimers = new Map<string, number>()
const seenBridgeReplies = new Set<string>()

function onPreviewBridgeMessage(ev: MessageEvent) {
  if (ev.source !== frame.value?.contentWindow) return
  const d = ev.data as any
  if (!d || d.__aivoicePreviewState !== true) return
  const bid = String(d.bridge_id || '')
  if (bid) {
    seenBridgeReplies.add(bid)
    if (seenBridgeReplies.size > 200) for (const k of [...seenBridgeReplies].slice(0, 80)) seenBridgeReplies.delete(k)
    const timer = bridgeFallbackTimers.get(bid)
    if (timer) { window.clearTimeout(timer); bridgeFallbackTimers.delete(bid) }
  }
  const convId = String(props.browser?.conv_id || activeConv()?.id || '')
  if (!convId) return
  // 显式带上 error 字段（成功为 ''），把共享状态里旧的轮询/历史报错一并清掉，避免成功 eval 被判成 ok:false
  const st: Record<string, any> = { ...((d.state && typeof d.state === 'object') ? d.state : {}), error: (d.state && d.state.error) || '', shot_done: true }
  if (bid) (st as Record<string, any>).bridge_id = bid
  void pushBrowserState(convId, st).catch(() => {})
}

let lastNativeCaptureError = ''
async function captureNativePreview(): Promise<string | null> {
  lastNativeCaptureError = ''
  const bridge = (window as any).aivoiceShell
  if (!bridge || typeof bridge.capturePreviewRect !== 'function') { lastNativeCaptureError = '原生截图接口未就绪（页面未重载）'; return null }
  if (!frame.value) { lastNativeCaptureError = '预览 iframe 不存在'; return null }
  try {
    const r = frame.value.getBoundingClientRect()
    if (r.width < 10 || r.height < 10) { lastNativeCaptureError = `预览区域当前不可见（宽高 ${Math.round(r.width)}×${Math.round(r.height)}）`; return null }
    const res = await bridge.capturePreviewRect({ x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) })
    if (res?.ok && typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:image/')) return res.dataUrl
    lastNativeCaptureError = String(res?.error || '原生区域截图返回失败')
  } catch (e: any) {
    lastNativeCaptureError = String(e?.message || '原生区域截图异常')
  }
  return null
}

async function applyBrowser(req: Record<string, any>) {
  const action = String(req.action || '')
  if (!action) return
  if (req.seq && req.seq === lastBrowserSeq && action !== 'play') return
  if (req.seq) lastBrowserSeq = req.seq
  lastBridgeId = String(req.bridge_id || '')
  const w = previewWin()
  if (!w || !previewDoc(w)) {
    if (!w) {
      lastBridgeError = '预览 iframe 尚未挂载，请先用 ws_preview 打开页面'
      pushState(true)
      return
    }
    // 跨域沙箱：截图直接走原生区域截图；其余动作经注入桥的 postMessage 执行
    if (action === 'screenshot' || action === 'view') {
      await captureAndPush()
      return
    }
    const bid = lastBridgeId
    try {
      w.postMessage({ __aivoicePreviewCmd: true, bridge_id: bid, action, key: req.key || '', selector: req.selector || '', x: Number(req.x) || 0, y: Number(req.y) || 0, js: req.js || '' }, '*')
    } catch { /* 下面走超时回执 */ }
    if (bid) {
      const timer = window.setTimeout(() => {
        bridgeFallbackTimers.delete(bid)
        if (seenBridgeReplies.has(bid)) return
        lastBridgeId = bid
        lastBridgeError = '预览页未响应内置桥（外部网址/PDF 或未注入桥的页面无法由沙箱桥控制，但页面本身仍可正常查看）'
        pushState(true)
      }, 1800)
      bridgeFallbackTimers.set(bid, timer)
    }
    return
  }
  // 用户已接管：只放行停止 / 截图（含 view），其余动作拦下并记日志，模型从 status 的 control=user 能看出来
  if (takenOver.value && action !== 'stop' && action !== 'screenshot' && action !== 'view') {
    try {
      w.__aivoiceLogs = (Array.isArray(w.__aivoiceLogs) ? w.__aivoiceLogs : [])
        .concat(t('已拦截 AI 动作 {action}：用户接管中', { action })).slice(-60)
    } catch { /* 跨域忽略日志，状态照推 */ }
    lastBridgeError = '用户已接管预览页，AI 动作被拦下'
    pushState(true)
    return
  }
  if (action === 'key' || action === 'click' || action === 'eval' || action === 'play') { markAiAction(); markActionTag(action) }
  try {
    if (action === 'key') {
      const key = String(req.key || '')
      const code = key.length === 1 ? 'Key' + key.toUpperCase() : key === 'Space' ? 'Space' : key
      const opts = { key, code, bubbles: true, cancelable: true }
      const type = String(req.type || 'press')
      // 只派发到 document：事件会冒泡到 window，重复派发会让游戏收到两次按键
      const fire = (ev: string) => w.document.dispatchEvent(new KeyboardEvent(ev, opts))
      if (type === 'down' || type === 'press') fire('keydown')
      if (type === 'up' || type === 'press') fire('keyup')
      try {
        const ae = w.document.activeElement as Element | null
        if (ae && ae !== w.document.body && ae !== w.document.documentElement) highlightElement(w, ae, 'AI · ' + (key || 'key'))
      } catch { /* ignore */ }
    } else if (action === 'click') {
      const sel = String(req.selector || '')
      const el = sel ? w.document.querySelector(sel) : w.document.elementFromPoint(Number(req.x) || 0, Number(req.y) || 0)
      if (!el) throw new Error(sel ? t('找不到元素 {sel}', { sel }) : t('这个坐标上没有元素'))
      highlightElement(w, el, 'AI · click')
      el.click()
    } else if (action === 'eval') {
      const val = w.eval(String(req.js || ''))
      w.__aivoiceLogs = (Array.isArray(w.__aivoiceLogs) ? w.__aivoiceLogs : []).concat('eval => ' + String(val)).slice(-60)
    } else if (action === 'play') {
      stopPlaying()
      // 注入前先让 iframe 拿到焦点：失焦时很多游戏会自动暂停（index.html 的 ui.js 就是），
      // 不聚焦的话自动驾驶脚本在跑、画面却不动。
      try { w.focus(); w.document.body?.focus?.() } catch { /* 忽略 */ }
      w.__aivoiceLogs = []
      w.__aivoicePlaying = true
      w.__aivoiceLog = (...a: any[]) => {
        w.__aivoiceLogs = (Array.isArray(w.__aivoiceLogs) ? w.__aivoiceLogs : []).concat(a.map(String)).slice(-60)
      }
      w.__aivoiceStop = () => {
        w.__aivoicePlaying = false
        if (w.__aivoiceRAF) w.cancelAnimationFrame(w.__aivoiceRAF)
      }
      w.eval('(function(){\n' + String(req.js || '') + '\n})()')
      // 教程/暂停弹窗是在游戏启动后才弹出的（index.html 首次开局即弹教程并 pause），
      // 所以要在注入之后再点掉，并补一次延迟点击兜住异步渲染。
      const dismissed = dismissBlockers(w)
      if (dismissed) w.__aivoiceLogs.push(t('已点掉阻塞弹窗：') + dismissed)
      w.setTimeout(() => {
        const d2 = dismissBlockers(w)
        if (d2) { w.__aivoiceLogs.push(t('已点掉阻塞弹窗：') + d2); return }
        // 没有 DOM 按钮可点：多半是纯 canvas 游戏，点画布中心/Enter 唤醒
        const k = kickCanvas(w)
        if (k) w.__aivoiceLogs.push(t('无 DOM 按钮，已用 {k} 唤醒画面', { k }))
      }, 350)
      playing = true
      if (stateTimer) window.clearInterval(stateTimer)
      stateTimer = window.setInterval(() => pushState(), 800)
    } else if (action === 'stop') {
      stopPlaying()
      lastAiAction.value = 0
    } else if (action === 'screenshot' || action === 'view') {
      await waitPreviewSettled(w)
      await captureAndPush()
    }
  } catch (e: any) {
    const msg = e?.message || t('浏览器操作失败')
    lastBridgeError = msg
    try { w.__aivoiceLogs = (Array.isArray(w.__aivoiceLogs) ? w.__aivoiceLogs : []).concat('ERROR ' + msg).slice(-60) } catch { /* 跨域忽略 */ }
    toast(msg)
  }
  pushState(true)
}

function applyRequest() {
  const u = String(props.request?.url || '').trim()
  const content = String(props.request?.content || '')
  // 纯 content（对话里的 html/svg 代码块）没有 URL，不能因为 url 为空就直接 return——
  // 这正是「点了预览右侧却是空白提示」的原因。
  if (!u && !content.trim()) return
  // 工作区静态资源（/api/preview/...）：一律走服务端 URL，不要 srcdoc。
  // srcdoc 的基准地址是 about:srcdoc，HTML 里相对路径的 CSS/JS/图片全都加载不到
  // （实测游戏页变成白底纯文字）；走 /api/preview/ 时相对子资源会带上口令、能正常加载。
  if (u.startsWith('/api/preview/') && !content) {
    input.value = u
    url.value = previewUrl(u)
    currentFile.value = ''
    srcDoc.value = ''
    renderMode.value = /\.pdf($|\?)/i.test(u) ? 'pdf'
      : /\.(png|jpe?g|gif|webp|bmp)($|\?)/i.test(u) ? 'image' : 'html'
    frameKey.value++
    loading.value = true
    return
  }
  // 裸图片/PDF 路径（非 /api/preview/）
  if (/\.(png|jpe?g|gif|webp|bmp|pdf)$/i.test(u)) {
    input.value = u
    url.value = previewUrl(u)
    currentFile.value = ''
    srcDoc.value = ''
    renderMode.value = /\.pdf$/i.test(u) ? 'pdf' : 'image'
    frameKey.value++
    loading.value = true
    return
  }
  if (content) {
    // 服务端/文件树已把文本读好发过来：按扩展名决定怎么渲染。
    // Markdown 先转成 HTML 再塞进 srcdoc，并补一份基础排版，否则裸 md 在 iframe 里就是纯文本。
    input.value = u
    let doc = content
    if (/\.(md|markdown)$/i.test(u)) {
      doc = '<!doctype html><meta charset="utf-8"><style>body{font:14px/1.7 -apple-system,"Segoe UI",sans-serif;'
        + 'max-width:860px;margin:32px auto;padding:0 24px;color:#24292f}h1,h2,h3{line-height:1.3}'
        + 'pre{background:#f6f8fa;padding:12px;border-radius:6px;overflow:auto}code{font-family:Consolas,monospace}'
        + 'img{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid #d0d7de;padding:4px 10px}'
        + '</style>' + mdToHtml(content)
    }
    srcDoc.value = doc
    currentFile.value = u
    url.value = ''
    renderMode.value = 'html'
    frameKey.value++
    loading.value = true
  } else if (/^https?:\/\//i.test(u) || u.startsWith('/api/preview/')) {
    input.value = u
    go()
  } else {
    const f = htmlFiles.value.find((x) => x.path === u || x.name === u)
    if (f) void openLocal(f)
    else { input.value = u; toast(t('工作区里没找到这个 HTML，已填入地址栏')) }
  }
}

async function loadHtmlFiles() {
  htmlFiles.value = []
  if (!ws.value) return
  try {
    const tree = await wsTree(ws.value.id)
    const walk = (nodes: any[], prefix: string) => {
      for (const n of nodes || []) {
        const p = prefix ? prefix + '/' + n.name : n.name
        if (n.is_dir || n.dir || n.type === 'dir') walk(n.children || [], p)
        else if (/\.(html?|svg|md|markdown|png|jpe?g|gif|webp|bmp|pdf)$/i.test(n.name)) htmlFiles.value.push({ ws: ws.value!.id, name: n.name, path: p })
      }
    }
    walk(tree as any[], '')
  } catch { /* 工作区读取失败就只留 URL 模式 */ }
}

function go() {
  const v = input.value.trim()
  if (!v) return
  let u = v
  if (u.startsWith('/api/preview/')) u = previewUrl(u)
  else if (!/^https?:\/\//i.test(u)) u = 'http://' + u
  url.value = u
  currentFile.value = ''
  srcDoc.value = ''
  renderMode.value = /\.pdf$/i.test(v) ? 'pdf' : 'html'
  frameKey.value++
  loading.value = true
}

function reload() { frameKey.value++ }
function onLoad() {
  loading.value = false
  // 先给预览页补上 rAF 兜底（否则失焦/隐藏时游戏主循环不跑），再决定是否重注入自动驾驶
  patchRaf(previewWin())
  // 页面一加载就持续回传状态：ws_browser status 不再依赖先执行一次 eval/play
  if (props.browser?.conv_id || activeConv()?.id) {
    pushState()
    if (stateTimer) window.clearInterval(stateTimer)
    stateTimer = window.setInterval(pushState, 1200)
  }
  // iframe 重载会杀掉自动驾驶脚本：若之前在玩，重新注入
  if (playing && props.browser) applyBrowser(props.browser)
}

async function openLocal(f: { ws: string; name: string; path: string }) {
  // HTML/SVG/图片/PDF 都走静态资源 URL：相对路径的 CSS/JS 才能加载；
  // 只有 Markdown 需要读文本转 HTML（它本身没有相对资源）。
  if (/\.(html?|svg|png|jpe?g|gif|webp|bmp|pdf)$/i.test(f.path)) {
    input.value = f.path
    url.value = previewUrl(`/api/preview/${f.ws}/${f.path.split('/').map(encodeURIComponent).join('/')}`)
    currentFile.value = ''
    srcDoc.value = ''
    renderMode.value = /\.pdf$/i.test(f.path) ? 'pdf'
      : /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.path) ? 'image' : 'html'
    frameKey.value++
    loading.value = true
    return
  }
  try {
    const r = await wsFile(f.ws, f.path)
    if (r.truncated) toast(t('文件太大，预览已截断'))
    let doc = r.text || ''
    if (/\.(md|markdown)$/i.test(f.path)) {
      doc = '<!doctype html><meta charset="utf-8"><style>body{font:14px/1.7 -apple-system,"Segoe UI",sans-serif;'
        + 'max-width:860px;margin:32px auto;padding:0 24px;color:#24292f}pre{background:#f6f8fa;padding:12px;'
        + 'border-radius:6px;overflow:auto}img{max-width:100%}</style>' + mdToHtml(doc)
    }
    srcDoc.value = doc
    currentFile.value = f.path
    url.value = ''
    renderMode.value = 'html'
    frameKey.value++
    loading.value = true
  } catch (e: any) {
    toast(e?.message || t('读取失败'))
  }
}

function openExternal() {
  const target = url.value || (currentFile.value ? window.location.href : '')
  if (!target) return
  window.open(target, '_blank', 'noopener,noreferrer')
}
</script>

<template>
  <div class="pv">
    <div class="pv-bar">
      <input v-model="input" :placeholder="t('localhost:5173 或任意网址，回车打开')" spellcheck="false" @keydown.enter="go" />
      <button class="pv-btn" :title="t('打开')" @click="go"><Icon name="arrow-up" :size="13" /></button>
      <button class="pv-btn" :title="t('刷新')" @click="reload"><Icon name="refresh" :size="13" /></button>
      <button class="pv-btn" :class="{ on: annotating }" :title="t('框选批注：在画面上圈一块写评论，反馈送回会话')" @click="toggleAnnotate"><Icon name="pen" :size="13" /></button>
      <button class="pv-btn" :class="{ on: verifying }" :title="t('验收一下：出一份带截图的验收报告，归档进产物页')" @click="generateVerifyReport"><Icon name="check" :size="13" /></button>
      <button
        class="pv-btn"
        :class="{ on: shell.previewZoom }"
        :title="shell.previewZoom ? t('还原预览宽度（双击分隔条也可复位）') : t('放大预览：占满可用宽度，侧栏收到最窄')"
        @click="togglePreviewZoom"
      ><Icon :name="shell.previewZoom ? 'collapse' : 'external'" :size="13" /></button>
      <button class="pv-btn" :title="t('在系统浏览器打开')" @click="openExternal"><Icon name="share" :size="13" /></button>
    </div>

    <div v-if="htmlFiles.length" class="pv-files">
      <span class="pv-files-label">{{ t('工作区网页') }}</span>
      <button v-for="f in htmlFiles" :key="f.path" :class="{ on: currentFile === f.path }" @click="openLocal(f)">
        <Icon name="file" :size="12" />{{ f.name }}
      </button>
      <button v-if="currentFile" class="pv-files-edit" @click="openCodeViewer(ws!.id, currentFile, false)">{{ t('查看源码') }}</button>
    </div>
    <div v-else-if="!ws" class="pv-tip">{{ t('绑定工作区后，这里会列出里面的 HTML 文件，点一下直接预览。') }}</div>

    <div class="pv-stage" :class="{ 'ai-live': aiBusy && !takenOver, 'ai-user': takenOver }">
      <img
        v-if="renderMode === 'image' && url"
        :key="frameKey"
        class="pv-image"
        :src="url"
        :alt="t('预览图片')"
        @load="loading = false"
        @error="loading = false; toast('图片加载失败')"
      />
      <iframe
        v-else-if="url || srcDoc"
        ref="frame"
        :key="frameKey"
        :src="url || undefined"
        :srcdoc="srcDoc || undefined"
        :sandbox="url ? 'allow-scripts allow-forms allow-modals allow-popups allow-same-origin' : 'allow-scripts allow-forms allow-modals allow-popups'"
        @load="onLoad"
      ></iframe>
      <div v-else class="pv-empty">
        <Icon name="globe" :size="26" />
        <p>{{ t('在上方输入地址，或点文件树里的预览按钮') }}</p>
        <span>{{ t('HTML / SVG / 图片 / Markdown / PDF 都能直接在这里看效果；本地 dev server 也支持') }}</span>
      </div>
      <div v-if="loading" class="pv-loading">{{ t('加载中…') }}</div>
      <!-- AI 操作状态条（Kimi Code 式）：AI 操作页面时浮现，一键接管 / 交还 -->
      <div v-if="(aiBusy || takenOver) && (url || srcDoc)" class="pv-ai-frame" :class="{ user: takenOver }" aria-hidden="true"></div>
      <div v-if="showAgentBar" class="pv-agent" :class="{ user: takenOver }" role="status" aria-live="polite">
        <span v-if="!takenOver" class="pv-agent-ico"><DotMatrix16 :size="15" /></span>
        <span v-else class="pv-agent-hand" aria-hidden="true">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 12V5.5a1.5 1.5 0 0 1 3 0V11m0-4.5a1.5 1.5 0 0 1 3 0V11m0-3a1.5 1.5 0 0 1 3 0v5.5c0 3.5-2 6.5-5.5 6.5-2.5 0-4-1.2-5.2-3.2L5 13.5c-.5-.9-.2-1.8.7-2.1.6-.2 1.3 0 1.8.7l.5.7z" /></svg>
        </span>
        <span class="pv-agent-txt">{{ takenOver ? t('已接管 · 操作权在你') : t('AI 操控中') }}</span>
        <span v-if="lastActionTag && !takenOver" class="pv-agent-act">{{ lastActionTag }}</span>
        <span class="pv-agent-time">{{ fmtElapsed(takenOver ? userElapsed : aiElapsed) }}</span>
        <button class="pv-agent-btn" @click="takenOver ? handBack() : takeover()">
          <Icon :name="takenOver ? 'refresh' : 'pen'" :size="12" />
          {{ takenOver ? t('交还给 AI') : t('我来接管') }}
        </button>
        <button v-if="!takenOver" type="button" class="pv-agent-stop" :title="t('取消托管')" @click="cancelAiControl">
          <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2" /></svg>
          {{ t('取消托管') }}
        </button>
        <button v-else type="button" class="pv-agent-x" :title="t('取消')" aria-label="close" @click="barDismissed = true">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </div>
      <!-- 批注层：盖在 iframe 上，拖动框选 → 写评论 → 送回会话 -->
      <div
        v-if="annotating"
        ref="annStage"
        class="pv-ann"
        @pointerdown="annDown"
        @pointermove="annMove"
        @pointerup="annUp"
        @pointercancel="annUp"
      >
        <div v-if="box && box.w > 3 && box.h > 3" class="pv-ann-box" :style="{ left: box.x + 'px', top: box.y + 'px', width: box.w + 'px', height: box.h + 'px' }"></div>
        <div v-if="box && box.w > 3" class="pv-ann-form" @pointerdown.stop>
          <span class="pv-ann-tip">{{ t('框选区域已选中') }}</span>
          <input v-model="boxComment" :placeholder="t('这里有什么问题？如：间距不对 / 按钮太靠边')" @keydown.enter="submitAnnotation" />
          <div class="pv-ann-acts">
            <button @click="toggleAnnotate">{{ t('取消') }}</button>
            <button class="ok" @click="submitAnnotation">{{ t('送回会话 →') }}</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pv { display: flex; flex-direction: column; height: 100%; gap: 8px; padding: 10px; }
.pv-bar { display: flex; gap: 5px; flex: none; }
.pv-bar input { flex: 1; min-width: 0; padding: 7px 9px; border: 1px solid var(--line); border-radius: 7px; background: var(--bg); color: var(--txt); font-size: 12px; }
.pv-btn { width: 29px; height: 29px; display: grid; place-items: center; border: 1px solid var(--line); border-radius: 7px; color: var(--txt-dim); }
.pv-btn:hover { color: var(--accent); border-color: var(--accent); }
.pv-files { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; flex: none; }
.pv-files-label { font-size: 11px; color: var(--txt-dim); }
.pv-files button { display: inline-flex; align-items: center; gap: 4px; padding: 4px 7px; border: 1px solid var(--line); border-radius: 6px; font-size: 11px; color: var(--txt-dim); }
.pv-files button.on { color: var(--accent); border-color: var(--accent); }
.pv-files-edit { margin-left: auto; }
.pv-tip { font-size: 11px; color: var(--txt-dim); line-height: 1.6; flex: none; }
.pv-stage { position: relative; flex: 1; min-height: 0; border: 1px solid var(--line); border-radius: 9px; overflow: hidden; background: var(--bg); }
.pv-stage iframe { width: 100%; height: 100%; border: 0; background: #fff; }
.pv-image { width: 100%; height: 100%; object-fit: contain; display: block; background: #1a1a1a; }
.pv-empty { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: var(--txt-dim); text-align: center; padding: 20px; }
.pv-empty p { margin: 0; font-size: 12.5px; color: var(--txt); }
.pv-empty span { font-size: 11px; line-height: 1.6; }
.pv-loading { position: absolute; left: 8px; top: 8px; padding: 3px 8px; border-radius: 5px; background: var(--surface); color: var(--txt-dim); font-size: 11px; }
/* AI 操作状态：底部悬浮胶囊 + 预览区边缘呼吸光环（过渡平滑切换用户接管态） */
.pv-ai-frame {
  position: absolute;
  inset: 0;
  z-index: 5;
  pointer-events: none;
  border-radius: 8px;
  box-shadow: inset 0 0 0 2px rgba(var(--accent-rgb), 0.55), inset 0 0 26px rgba(var(--accent-rgb), 0.08);
  transition: box-shadow 0.35s ease, opacity 0.35s ease;
  animation: pv-frame-breathe 2.2s ease-in-out infinite;
}
.pv-ai-frame.user {
  box-shadow: inset 0 0 0 2px rgba(107, 168, 142, 0.5), inset 0 0 18px rgba(107, 168, 142, 0.06);
  animation: none;
  opacity: 0.8;
}
@keyframes pv-frame-breathe {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}
.pv-agent {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  z-index: 8;
  display: flex;
  align-items: center;
  gap: 7px;
  max-width: calc(100% - 18px);
  box-sizing: border-box;
  padding: 6px 8px 6px 12px;
  border-radius: 999px;
  background: rgba(18, 18, 24, 0.93);
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.38), 0 0 0 1px rgba(var(--accent-rgb), 0.08);
  color: #e8e8ee;
  font-size: 12px;
  white-space: nowrap;
  backdrop-filter: blur(8px);
  transition: background 0.3s ease, border-color 0.3s ease, box-shadow 0.3s ease;
}
.pv-agent.user {
  background: rgba(16, 27, 22, 0.94);
  border-color: rgba(107, 168, 142, 0.38);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
}
.pv-agent-ico {
  flex: none;
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.pv-agent-ico :deep(.d16) {
  color: #ffffff !important;
}
.pv-agent-hand {
  flex: none;
  display: inline-flex;
  color: #8fd4b2;
}
.pv-agent-txt {
  flex: none;
  font-weight: 500;
}
.pv-agent.user .pv-agent-txt { color: #9fd4b8; }
.pv-agent-act {
  flex: none;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: #b4c5ff;
  background: rgba(109, 136, 255, 0.18);
  padding: 1px 6px;
  border-radius: 4px;
}
.pv-agent-time { flex: none; color: rgba(255, 255, 255, 0.55); font-variant-numeric: tabular-nums; font-size: 11px; }
.pv-agent-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-radius: 999px;
  background: #f2f2f5;
  color: #15151a;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.pv-agent-btn:hover { background: #fff; }
.pv-agent.user .pv-agent-btn { background: rgba(107, 168, 142, 0.9); color: #0e1713; }
.pv-agent.user .pv-agent-btn:hover { background: #6BA88E; }
.pv-agent-stop {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid rgba(255, 107, 107, 0.34);
  background: rgba(224, 108, 117, 0.13);
  color: #f3a3a8;
  font-size: 11.5px;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease, border-color 0.2s ease;
}
.pv-agent-stop:hover {
  background: rgba(224, 108, 117, 0.24);
  border-color: rgba(255, 107, 107, 0.55);
  color: #ffd0d3;
}
.pv-agent-x {
  flex: none;
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: rgba(255, 255, 255, 0.5);
  cursor: pointer;
}
.pv-agent-x:hover { background: rgba(255, 255, 255, 0.1); color: #fff; }
.pv-btn.on { color: var(--accent-text); border-color: var(--accent); background: rgba(var(--accent-rgb), 0.14); }
/* 批注层：半透明蒙层能看见画面，框选用强调色描边 */
.pv-ann { position: absolute; inset: 0; z-index: 6; cursor: crosshair; background: rgba(0, 0, 0, 0.04); touch-action: none; }
.pv-ann-box { position: absolute; border: 2px solid #e5c07b; background: rgba(229, 192, 123, 0.14); box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.12); pointer-events: none; }
.pv-ann-form { position: absolute; left: 8px; right: 8px; bottom: 8px; display: flex; flex-direction: column; gap: 6px; padding: 10px; border-radius: 9px; background: var(--surface); border: 1px solid var(--accent); box-shadow: var(--shadow-pop); }
.pv-ann-tip { font-size: 10.5px; color: var(--accent-text); }
.pv-ann-form input { width: 100%; padding: 7px 9px; border: 1px solid var(--line); border-radius: 7px; background: var(--bg); color: var(--txt); font-size: 12px; }
.pv-ann-acts { display: flex; justify-content: flex-end; gap: 6px; }
.pv-ann-acts button { padding: 4px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: var(--txt-dim); font-size: 11px; cursor: pointer; }
.pv-ann-acts button.ok { color: var(--accent-text); border-color: var(--accent); background: rgba(var(--accent-rgb), 0.12); }
</style>
