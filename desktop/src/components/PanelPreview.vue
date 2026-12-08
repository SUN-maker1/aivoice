<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { state, activeConv, toast } from '../lib/state'
import { openCodeViewer, wsFile, wsTree, previewUrl, pushBrowserState } from '../lib/api'
import Icon from './Icon.vue'

/** 右视图「预览」：本地 dev server / 任意 URL 直接在面板里打开；工作区 HTML 可一键渲染。 */
const url = ref('')
const input = ref('')
const frameKey = ref(0)
const loading = ref(false)
const htmlFiles = ref<{ ws: string; name: string; path: string }[]>([])
const currentFile = ref('')
const srcDoc = ref('')

const ws = computed(() => {
  const id = activeConv()?.ws
  return state.workspaces.find((w) => w.id === id) || null
})

const props = defineProps<{
  request?: { url: string; content?: string; convId?: string; seq: number } | null
  browser?: Record<string, any> | null
}>()

onMounted(async () => {
  await loadHtmlFiles()
  // 组件可能是被 ws_preview 事件刚切出来的：挂载时 props 里已有地址，watch 不会触发，这里补一次
  applyRequest()
  if (props.browser) applyBrowser(props.browser)
})
onUnmounted(() => {
  if (stateTimer) window.clearInterval(stateTimer)
  stateTimer = undefined
})
watch(() => ws.value?.id, () => void loadHtmlFiles())
watch(() => props.request?.seq, () => applyRequest())
watch(() => props.browser?.seq, () => {
  if (props.browser) applyBrowser(props.browser)
})

/* ===== 浏览器桥：ws_browser 把按键 / 脚本送进同源 iframe，状态推回服务端 ===== */
const frame = ref<HTMLIFrameElement | null>(null)
let stateTimer: number | undefined
let playing = false
let lastBrowserSeq = 0

function previewWin(): any {
  try {
    return frame.value?.contentWindow || null
  } catch {
    return null
  }
}

/** 预览页 rAF 兜底：iframe 不可见/窗口失焦时，浏览器会暂停 requestAnimationFrame，
 *  依赖 rAF 的游戏主循环就永远不跑（实测 index.html 卡在 intro、蛇不动）。
 *  加载后探测一次：200ms 内没回调就换成 setInterval(16ms) 驱动，保证预览里的动画能跑。 */
function patchRaf(w: any) {
  if (!w || w.__aivoiceRafPatched) return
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
    console.info('[aivoice] 预览 rAF 被节流，已用 setInterval 兜底驱动')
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
        return `canvas 中心 (${Math.round(x)},${Math.round(y)})`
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

function pushState() {
  // ws_preview 只带预览请求、不带 browser.conv_id；优先用服务端回传的 convId，再回退当前会话
  const convId = String(props.browser?.conv_id || props.request?.convId || activeConv()?.id || '')
  if (!convId) return
  const w = previewWin()
  const st: Record<string, any> = { url: url.value || currentFile.value || '', error: '' }
  // screenshot 由 captureAndPush 单独推，服务端合并状态会保留它，不在轮询里反复传大 base64
  try {
    if (w && w.document) {
      if (w.__aivoiceScore !== undefined) st.score = w.__aivoiceScore
      st.text = String(w.document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 1500)
      st.log = Array.isArray(w.__aivoiceLogs) ? w.__aivoiceLogs.slice(-60) : []
      // 页面是否聚焦：很多游戏失焦会自动暂停（画面不动、状态停在 paused），模型据此决定先恢复
      try { st.focused = !!w.document.hasFocus() } catch { /* 跨域读不到就算了 */ }
    } else {
      st.error =
        '预览页还没加载，或外部网址跨域无法注入。跨域时读不到页面、也注入不了脚本：' +
        '请把页面保存到工作区（ws_write_file）后用 ws_preview 打开；只读内容可以用 read_url；需要交互就请用户手动操作。'
    }
  } catch (e: any) {
    st.error = e?.message || '读取预览页失败'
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
/** 截图右视图预览页并回传服务端（模型用 ws_browser view 读回来看）。 */
async function captureAndPush() {
  const convId = String(props.browser?.conv_id || '')
  if (!convId) return
  const w = previewWin()
  if (!w || !w.document || !w.document.body) {
    toast('预览页还没加载，无法截图')
    return
  }
  try {
    const { default: html2canvas } = await import('html2canvas')
    const canvas = await html2canvas(w.document.documentElement, {
      backgroundColor: '#ffffff',
      scale: 1,
      useCORS: true,
      logging: false,
      windowWidth: w.innerWidth,
      windowHeight: w.innerHeight,
    } as any)
    const dataUrl = canvas.toDataURL('image/png')
    const st: Record<string, any> = { screenshot: dataUrl }
    void pushBrowserState(convId, st)
  } catch (e: any) {
    const msg = e?.message || '截图失败'
    toast('截图失败：' + msg)
  }
}

async function applyBrowser(req: Record<string, any>) {
  const action = String(req.action || '')
  if (!action) return
  if (req.seq && req.seq === lastBrowserSeq && action !== 'play') return
  if (req.seq) lastBrowserSeq = req.seq
  const w = previewWin()
  if (!w || !w.document) {
    pushState()
    toast('预览页还没加载，或外部网址跨域无法注入')
    return
  }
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
    } else if (action === 'click') {
      const sel = String(req.selector || '')
      const el = sel ? w.document.querySelector(sel) : w.document.elementFromPoint(Number(req.x) || 0, Number(req.y) || 0)
      if (!el) throw new Error(sel ? `找不到元素 ${sel}` : '这个坐标上没有元素')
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
      if (dismissed) w.__aivoiceLogs.push('已点掉阻塞弹窗：' + dismissed)
      w.setTimeout(() => {
        const d2 = dismissBlockers(w)
        if (d2) { w.__aivoiceLogs.push('已点掉阻塞弹窗：' + d2); return }
        // 没有 DOM 按钮可点：多半是纯 canvas 游戏，点画布中心/Enter 唤醒
        const k = kickCanvas(w)
        if (k) w.__aivoiceLogs.push('无 DOM 按钮，已用 ' + k + ' 唤醒画面')
      }, 350)
      playing = true
      if (stateTimer) window.clearInterval(stateTimer)
      stateTimer = window.setInterval(pushState, 800)
    } else if (action === 'stop') {
      stopPlaying()
    } else if (action === 'screenshot') {
      await captureAndPush()
    }
  } catch (e: any) {
    const msg = e?.message || '浏览器操作失败'
    w.__aivoiceLogs = (Array.isArray(w.__aivoiceLogs) ? w.__aivoiceLogs : []).concat('ERROR ' + msg).slice(-60)
    toast(msg)
  }
  pushState()
}

function applyRequest() {
  const u = String(props.request?.url || '').trim()
  if (!u) return
  const content = String(props.request?.content || '')
  if (content) {
    // 服务端已把工作区 HTML 读好发过来：直接渲染，不依赖前端文件树
    input.value = u
    srcDoc.value = content
    currentFile.value = u
    url.value = ''
    frameKey.value++
    loading.value = true
  } else if (/^https?:\/\//i.test(u) || u.startsWith('/api/preview/')) {
    input.value = u
    go()
  } else {
    const f = htmlFiles.value.find((x) => x.path === u || x.name === u)
    if (f) void openLocal(f)
    else { input.value = u; toast('工作区里没找到这个 HTML，已填入地址栏') }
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
        else if (/\.html?$/i.test(n.name)) htmlFiles.value.push({ ws: ws.value!.id, name: n.name, path: p })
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
  try {
    const r = await wsFile(f.ws, f.path)
    if (r.truncated) toast('文件太大，预览已截断')
    srcDoc.value = r.text
    currentFile.value = f.path
    url.value = ''
    frameKey.value++
    loading.value = true
  } catch (e: any) {
    toast(e?.message || '读取失败')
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
      <input v-model="input" placeholder="localhost:5173 或任意网址，回车打开" spellcheck="false" @keydown.enter="go" />
      <button class="pv-btn" title="打开" @click="go"><Icon name="arrow-up" :size="13" /></button>
      <button class="pv-btn" title="刷新" @click="reload"><Icon name="refresh" :size="13" /></button>
      <button class="pv-btn" title="在系统浏览器打开" @click="openExternal"><Icon name="share" :size="13" /></button>
    </div>

    <div v-if="htmlFiles.length" class="pv-files">
      <span class="pv-files-label">工作区网页</span>
      <button v-for="f in htmlFiles" :key="f.path" :class="{ on: currentFile === f.path }" @click="openLocal(f)">
        <Icon name="file" :size="12" />{{ f.name }}
      </button>
      <button v-if="currentFile" class="pv-files-edit" @click="openCodeViewer(ws!.id, currentFile, false)">查看源码</button>
    </div>
    <div v-else-if="!ws" class="pv-tip">绑定工作区后，这里会列出里面的 HTML 文件，点一下直接预览。</div>

    <div class="pv-stage">
      <iframe
        v-if="url || srcDoc"
        ref="frame"
        :key="frameKey"
        :src="url || undefined"
        :srcdoc="srcDoc || undefined"
        :sandbox="url ? 'allow-scripts allow-forms allow-modals allow-popups allow-same-origin' : 'allow-scripts allow-forms allow-modals allow-popups'"
        @load="onLoad"
      ></iframe>
      <div v-else class="pv-empty">
        <Icon name="globe" :size="26" />
        <p>在上方输入地址，或点工作区里的 HTML 文件</p>
        <span>本地 dev server（Vite / Next / Python http.server）都能直接在这里看效果</span>
      </div>
      <div v-if="loading" class="pv-loading">加载中…</div>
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
.pv-empty { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: var(--txt-dim); text-align: center; padding: 20px; }
.pv-empty p { margin: 0; font-size: 12.5px; color: var(--txt); }
.pv-empty span { font-size: 11px; line-height: 1.6; }
.pv-loading { position: absolute; left: 8px; top: 8px; padding: 3px 8px; border-radius: 5px; background: var(--surface); color: var(--txt-dim); font-size: 11px; }
</style>
