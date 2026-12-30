// 无头 Chrome 自检会话（CDP，零第三方依赖）：每个 convId 一个持久页面，eval/click/key 与 screenshot 在同一页面状态上执行。
// 不依赖用户桌面预览窗口是否可见或最小化；Chrome 不可用或传输层失败时返回 null，由调用方回落 UI 预览桥。
import { spawn, execSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserState } from './browserbridge.js'
import { getConvPreviewSnapshot, getLocalServerOrigin } from './browserbridge.js'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const WS_CTOR: any = (globalThis as any).WebSocket

interface BrowserProc {
  child: ChildProcess
  port: number
  userDataDir: string
  lastUsed: number
}

interface PendingReq {
  resolve: (v: any) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

let browserProc: BrowserProc | null = null
let browserLaunching: Promise<BrowserProc | null> | null = null
const sessions = new Map<string, CdpPageSession>()

export function findChromeExecutable(): string {
  const env = process.env
  const candidates = [
    env.CHROME_PATH || '',
    join(env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean)
  for (const p of candidates) {
    try { if (existsSync(p)) return p } catch { /* ignore */ }
  }
  return ''
}

async function httpJson(url: string, method = 'GET'): Promise<any> {
  const res = await fetch(url, { method, signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

async function launchBrowser(): Promise<BrowserProc | null> {
  const exe = findChromeExecutable()
  if (!exe || !WS_CTOR) return null
  const userDataDir = mkdtempSync(join(tmpdir(), 'aivoice-cdp-br-'))
  const args = [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    '--hide-scrollbars',
    '--mute-audio',
    '--window-size=1280,720',
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    'about:blank',
  ]
  let child: ChildProcess
  try {
    child = spawn(exe, args, { stdio: 'ignore', windowsHide: true })
    child.unref()
  } catch {
    try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* ignore */ }
    return null
  }
  const portFile = join(userDataDir, 'DevToolsActivePort')
  const deadline = Date.now() + 10_000
  let port = 0
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break
    try {
      const txt = readFileSync(portFile, 'utf8')
      port = Number(txt.split(/\r?\n/)[0] || 0)
      if (port > 0) {
        try {
          await httpJson(`http://127.0.0.1:${port}/json/version`)
          break
        } catch { /* 端口尚未就绪 */ }
      }
    } catch { /* 文件尚未生成 */ }
    port = 0
    await sleep(120)
  }
  if (!port) {
    try { child.kill() } catch { /* ignore */ }
    try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* ignore */ }
    return null
  }
  const proc: BrowserProc = { child, port, userDataDir, lastUsed: Date.now() }
  browserProc = proc
  child.on('exit', () => {
    if (browserProc === proc) browserProc = null
    for (const [k, s] of [...sessions]) {
      if (s.proc === proc) {
        sessions.delete(k)
        s.closeLocal()
      }
    }
    try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  return proc
}

function ensureBrowser(): Promise<BrowserProc | null> {
  if (browserProc && browserProc.child.exitCode === null) {
    browserProc.lastUsed = Date.now()
    return Promise.resolve(browserProc)
  }
  if (!browserLaunching) {
    browserLaunching = launchBrowser()
      .catch(() => null)
      .finally(() => { browserLaunching = null })
  }
  return browserLaunching
}

function shortErr(d: any): string {
  if (!d) return '未知脚本异常'
  const desc = d.exception?.description || (d.exception?.value !== undefined ? String(d.exception.value) : '') || d.text || String(d)
  return String(desc).split('\n').slice(0, 3).join(' | ').slice(0, 500)
}

const INFO_EXPR = `(() => {
  try {
    return {
      href: String(location.href || ''),
      title: String(document.title || ''),
      text: String((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').slice(0, 1200),
      log: Array.isArray(window.__aivoiceLogs) ? window.__aivoiceLogs.slice(-40).map(String) : [],
      focused: !!document.hasFocus(),
      score: typeof window.__aivoiceScore === 'number' ? window.__aivoiceScore : undefined,
    }
  } catch (e) { return { href: location.href, title: '', text: '', log: [], focused: false, err: String(e) } }
})()`

class CdpPageSession {
  convId: string
  targetId: string
  ws: any
  proc: BrowserProc
  nextId = 1
  pending = new Map<number, PendingReq>()
  loadWaiters = new Set<() => void>()
  logs: string[] = []
  pageErrors: string[] = []
  currentBaseUrl = ''
  currentUrl = ''
  currentEpoch = -1
  mutatedAfterError = false
  lastUsed = Date.now()
  closed = false
  queue: Promise<unknown> = Promise.resolve()

  private constructor(convId: string, targetId: string, ws: any, proc: BrowserProc) {
    this.convId = convId
    this.targetId = targetId
    this.ws = ws
    this.proc = proc
  }

  static async create(convId: string, proc: BrowserProc): Promise<CdpPageSession> {
    const info = await httpJson(`http://127.0.0.1:${proc.port}/json/new?about:blank`, 'PUT')
    if (!info?.webSocketDebuggerUrl || !info?.id) throw new Error('创建无头页面失败')
    const s = new CdpPageSession(convId, String(info.id), null, proc)
    await s.connect(String(info.webSocketDebuggerUrl))
    await Promise.all([
      s.send('Page.enable'),
      s.send('Runtime.enable'),
      s.send('Log.enable'),
      s.send('Network.enable'),
      s.send('Network.setCacheDisabled', { cacheDisabled: true }),
      s.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }),
    ])
    sessions.set(convId, s)
    return s
  }

  private connect(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WS_CTOR(url)
      this.ws = ws
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* ignore */ }
        reject(new Error('连接无头页面超时'))
      }, 8000)
      timer.unref?.()
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('message', (ev: any) => {
        let msg: any
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) } catch { return }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!
          this.pending.delete(msg.id)
          clearTimeout(p.timer)
          if (msg.error) p.reject(new Error(String(msg.error.message || 'CDP 错误')))
          else p.resolve(msg.result)
          return
        }
        if (msg.method === 'Page.loadEventFired') {
          for (const fn of [...this.loadWaiters]) { this.loadWaiters.delete(fn); fn() }
        } else if (msg.method === 'Runtime.exceptionThrown') {
          const t = shortErr(msg.params?.exceptionDetails)
          if (!/favicon\.ico/i.test(t)) {
            this.pageErrors.push(t)
            if (this.pageErrors.length > 50) this.pageErrors.shift()
          }
        } else if (msg.method === 'Runtime.consoleAPICalled') {
          const p = msg.params || {}
          const text = (Array.isArray(p.args) ? p.args : []).map((a: any) => (a?.value !== undefined ? String(a.value) : String(a?.description || a?.type || ''))).join(' ')
          if (text && !/favicon\.ico/i.test(text)) this.logs.push(`${String(p.type || 'log')}: ${text}`.slice(0, 600))
          if (this.logs.length > 100) this.logs.splice(0, this.logs.length - 100)
          if (p.type === 'error' && text && !/favicon\.ico/i.test(text)) {
            this.pageErrors.push(text.slice(0, 500))
            if (this.pageErrors.length > 50) this.pageErrors.shift()
          }
        } else if (msg.method === 'Log.entryAdded') {
          const e = msg.params?.entry || {}
          const text = String(e.text || '')
          const loc = String(e.url || '')
          const full = loc && !text.includes(loc) ? `${text} (${loc})` : text
          if (full && !/favicon\.ico/i.test(full)) this.logs.push(`[${String(e.level || 'log')}] ${full}`.slice(0, 600))
          if (this.logs.length > 100) this.logs.splice(0, this.logs.length - 100)
          if (e.level === 'error' && text && !/favicon\.ico/i.test(full) && !/net::ERR_ABORTED/i.test(full)) {
            this.pageErrors.push(text.slice(0, 500))
            if (this.pageErrors.length > 50) this.pageErrors.shift()
          }
        }
      })
      const fail = () => {
        clearTimeout(timer)
        this.closeLocal()
        if (sessions.get(this.convId) === this) sessions.delete(this.convId)
        reject(new Error('无头页面连接失败'))
      }
      ws.addEventListener('close', fail)
      ws.addEventListener('error', fail)
    })
  }

  closeLocal(): void {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error('CDP 会话已关闭'))
    }
    this.pending.clear()
    try { this.ws?.close() } catch { /* ignore */ }
  }

  send(method: string, params: Record<string, any> = {}, timeoutMs = 15_000): Promise<any> {
    if (this.closed || !this.ws) return Promise.reject(new Error('CDP 会话已关闭'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP ${method} 超时`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try { this.ws.send(JSON.stringify({ id, method, params })) } catch (e: any) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  private async navigate(url: string, epoch: number): Promise<void> {
    this.logs = []
    this.pageErrors = []
    this.mutatedAfterError = false
    this.currentBaseUrl = stripEpochParam(url)
    this.currentUrl = url
    this.currentEpoch = epoch
    let onLoad!: () => void
    const loaded = new Promise<void>((r) => {
      onLoad = r
      this.loadWaiters.add(r)
    })
    const nav = await this.send('Page.navigate', { url: withEpochParam(url, epoch) })
    if (nav?.errorText) throw new Error(String(nav.errorText))
    await Promise.race([loaded, sleep(12_000)])
    this.loadWaiters.delete(onLoad)
    await sleep(1000)
  }

  private async waitLoadingOverlayClear(maxMs = 4500): Promise<boolean> {
    const expr = `(() => {
      try {
        const els = Array.from(document.querySelectorAll('div,section,aside'));
        for (const el of els) {
          const t = String(el.innerText || '').replace(/\\s+/g, ' ').trim();
          if (!t || t.length > 90) continue;
          if (!/正在加载|正在唤醒|加载中|正在准备|loading|please wait/i.test(t)) continue;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.08) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 80 || r.height < 20) continue;
          const idc = String(el.id || '') + ' ' + String(el.className || '');
          if (cs.position === 'fixed' || cs.position === 'absolute' || /load|splash|mask|overlay/i.test(idc)) return true;
        }
        return false;
      } catch { return false; }
    })()`
    const deadline = Date.now() + maxMs
    let saw = false
    while (true) {
      const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true }).catch(() => null)
      const has = !!r?.result?.value
      if (!has) {
        if (saw) await sleep(400)
        return saw
      }
      saw = true
      if (Date.now() >= deadline) return true
      await sleep(250)
    }
  }

  private async ensurePage(targetUrl: string, epoch: number, forceReload: boolean): Promise<void> {
    const effectiveUrl = targetUrl || this.currentUrl || ''
    if (effectiveUrl) {
      const wantBase = stripEpochParam(effectiveUrl)
      if (!this.currentBaseUrl || this.currentBaseUrl !== wantBase || this.currentEpoch !== epoch || forceReload) {
        await this.navigate(effectiveUrl, epoch)
      }
    } else if (!this.currentBaseUrl) {
      this.currentBaseUrl = 'about:blank'
      this.currentUrl = 'about:blank'
      this.currentEpoch = epoch
    }
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    this.lastUsed = Date.now()
    this.proc.lastUsed = Date.now()
    const next = this.queue.then(job, job)
    this.queue = next.catch(() => undefined)
    return next
  }

  run(args: Record<string, any>, targetUrl: string, epoch: number): Promise<BrowserState> {
    return this.enqueue(async () => {
      if (this.closed) throw new Error('CDP 会话已关闭')
      const action = String(args.action || 'status').trim().toLowerCase()
      const errRecheckReload = (action === 'screenshot' || action === 'view') && this.pageErrors.length > 0 && !this.mutatedAfterError
      await this.ensurePage(targetUrl, epoch, args.reload === true || errRecheckReload)
      let error = ''
      let evalResult: string | undefined
      let shot = ''
      const preShotJs = (action === 'screenshot' || action === 'view') ? String(args.js || '').trim() : ''
      const runEvalJs = async (js: string) => {
        const r = await this.send('Runtime.evaluate', { expression: js, returnByValue: true, awaitPromise: true, timeout: 10_000 })
        if (r?.exceptionDetails) throw new Error(shortErr(r.exceptionDetails))
        const ro = r?.result || {}
        evalResult = ro.value !== undefined ? (typeof ro.value === 'string' ? ro.value : JSON.stringify(ro.value)) : String(ro.description || '')
        if (/location\.reload\s*\(|location\.href\s*=/.test(js)) await sleep(1000)
        else await sleep(120)
      }
      try {
        if (action === 'eval') {
          const js = String(args.js || '')
          if (!js.trim()) throw new Error('eval 缺少 js 参数')
          await runEvalJs(js)
        } else if (preShotJs) {
          await runEvalJs(preShotJs)
        } else if (action === 'key') {
          await this.dispatchKey(args)
          await sleep(80)
        } else if (action === 'click') {
          await this.dispatchClick(args)
          await sleep(120)
        } else if (action === 'play') {
          const js = String(args.js || '')
          const r = await this.send('Runtime.evaluate', {
            expression: `(() => {
              window.__aivoicePlaying = true;
              window.__aivoiceLogs = [];
              window.__aivoiceLog = (...a) => { window.__aivoiceLogs = (window.__aivoiceLogs || []).concat(a.map(String)).slice(-60); };
              window.__aivoiceStop = () => { window.__aivoicePlaying = false; if (window.__aivoiceRAF) cancelAnimationFrame(window.__aivoiceRAF); };
              return (function(){ ${js} })();
            })()`,
            returnByValue: true,
          })
          if (r?.exceptionDetails) throw new Error(shortErr(r.exceptionDetails))
        } else if (action === 'stop') {
          await this.send('Runtime.evaluate', { expression: 'try { window.__aivoiceStop && window.__aivoiceStop(); } catch(e) {} window.__aivoicePlaying = false; "stopped"' })
        }
      } catch (e: any) {
        error = String(e?.message || e).slice(0, 500)
      }
      if (!error && (action === 'eval' || action === 'key' || action === 'click' || action === 'play' || !!preShotJs) && this.pageErrors.length > 0) {
        this.mutatedAfterError = true
      }

      const wantShot = (action === 'screenshot' || action === 'view' || (action === 'eval' && args.screenshot === true)) && !error
      if (wantShot) {
        try {
          await this.send('Page.bringToFront').catch(() => undefined)
          await this.waitLoadingOverlayClear(4500)
          const settle = Number(args.settle_ms)
          await sleep(Number.isFinite(settle) && settle >= 0 ? Math.min(settle, 8000) : 650)
          const r = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 85, fromSurface: true, captureBeyondViewport: false }, 20_000)
          if (r?.data) shot = `data:image/jpeg;base64,${r.data}`
          else if (!error) error = '截图接口返回空图像'
        } catch (e: any) {
          if (!error) error = String(e?.message || e).slice(0, 400)
        }
      }

      const infoRes = await this.send('Runtime.evaluate', { expression: INFO_EXPR, returnByValue: true }).catch(() => null)
      const info = infoRes?.result?.value || {}
      const st: BrowserState = {
        url: String(info.href || targetUrl || this.currentBaseUrl),
        title: String(info.title || ''),
        text: String(info.text || ''),
        log: [...(Array.isArray(info.log) ? info.log : []), ...this.logs].slice(-35),
        focused: info.focused !== false,
        control: 'idle',
        error,
        page_errors: [...new Set(this.pageErrors)].slice(-20),
        updated_at: Date.now(),
      }
      if (evalResult !== undefined) st.eval_result = evalResult
      if (typeof info.score === 'number') st.score = info.score
      if (shot) st.screenshot = shot
      return st
    })
  }

  private async dispatchKey(args: Record<string, any>): Promise<void> {
    const key = String(args.key || '').trim()
    if (!key) throw new Error('key 缺少 key 参数')
    const special: Record<string, { code: string; vk: number; text?: string }> = {
      Enter: { code: 'Enter', vk: 13, text: '\r' },
      Space: { code: 'Space', vk: 32, text: ' ' },
      ArrowLeft: { code: 'ArrowLeft', vk: 37 },
      ArrowUp: { code: 'ArrowUp', vk: 38 },
      ArrowRight: { code: 'ArrowRight', vk: 39 },
      ArrowDown: { code: 'ArrowDown', vk: 40 },
      Escape: { code: 'Escape', vk: 27 },
      Tab: { code: 'Tab', vk: 9 },
      Backspace: { code: 'Backspace', vk: 8 },
    }
    const info = special[key] || (key.length === 1
      ? { code: (/^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() : /^\d$/.test(key) ? 'Digit' + key : key), vk: key.toUpperCase().charCodeAt(0), text: key }
      : { code: key, vk: 0 })
    const type = String(args.type || 'press')
    const base = { key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk }
    if (type === 'down' || type === 'press') await this.send('Input.dispatchKeyEvent', { ...base, type: 'keyDown', ...(info.text && type === 'press' ? { text: info.text } : {}) })
    if (type === 'up' || type === 'press') await this.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
  }

  private async dispatchClick(args: Record<string, any>): Promise<void> {
    let x = Number(args.x)
    let y = Number(args.y)
    const sel = String(args.selector || '').trim()
    if (sel) {
      const expr = `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; el.scrollIntoView({block:'center', inline:'center'}); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`
      const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true })
      const pt = r?.result?.value
      if (!pt || !(pt.w > 0) || !(pt.h > 0)) throw new Error(`找不到元素或元素不可见：${sel}`)
      x = pt.x
      y = pt.y
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('click 需要 selector 或有效 x/y 坐标')
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  }

  async close(): Promise<void> {
    this.closeLocal()
    if (sessions.get(this.convId) === this) sessions.delete(this.convId)
    await fetch(`http://127.0.0.1:${this.proc.port}/json/close/${this.targetId}`).catch(() => undefined)
  }
}

function stripEpochParam(u: string): string {
  try {
    const url = new URL(u)
    url.searchParams.delete('__aivoice_epoch')
    return url.toString()
  } catch { return String(u || '') }
}

function withEpochParam(u: string, epoch: number): string {
  if (epoch <= 0 || u === 'about:blank') return u
  try {
    const url = new URL(u)
    url.searchParams.set('__aivoice_epoch', String(epoch))
    return url.toString()
  } catch { return u }
}

function resolveTargetUrl(convId: string, rawUrl?: unknown): string {
  let u = String(rawUrl || '').trim() || getConvPreviewSnapshot(convId).url
  if (u.startsWith('/') && getLocalServerOrigin()) u = getLocalServerOrigin() + u
  return /^https?:\/\//i.test(u) ? u : ''
}

/**
 * 返回 BrowserState 表示已由独立无头 Chrome 执行；返回 null 表示环境无可用 Chrome 或 CDP 传输不可用（调用方回落 UI 桥）。
 */
export async function runCdpBrowserAction(convId: string, args: Record<string, any>): Promise<BrowserState | null> {
  const cid = String(convId || '')
  if (!cid) return null
  try {
    let s = sessions.get(cid)
    if (s?.closed) { sessions.delete(cid); s = undefined }
    if (!s) {
      const proc = await ensureBrowser()
      if (!proc) return null
      s = await CdpPageSession.create(cid, proc)
    }
    const epoch = getConvPreviewSnapshot(cid).epoch
    const targetUrl = resolveTargetUrl(cid, args.url)
    return await s.run(args, targetUrl, epoch)
  } catch {
    const s = sessions.get(cid)
    if (s) {
      sessions.delete(cid)
      s.closeLocal()
    }
    return null
  }
}

let reaperStarted = false
function startReaper(): void {
  if (reaperStarted) return
  reaperStarted = true
  const t = setInterval(() => {
    const now = Date.now()
    for (const [cid, s] of [...sessions]) {
      if (now - s.lastUsed > 180_000) void s.close().catch(() => undefined)
    }
    if (browserProc && sessions.size === 0 && now - browserProc.lastUsed > 90_000) {
      const proc = browserProc
      browserProc = null
      try { proc.child.kill() } catch { /* ignore */ }
    }
  }, 30_000)
  t.unref?.()
}
startReaper()

export async function closeAllCdpBrowsers(): Promise<void> {
  for (const s of [...sessions.values()]) s.closeLocal()
  sessions.clear()
  const proc = browserProc
  browserProc = null
  if (proc?.child.pid) {
    try {
      if (process.platform === 'win32') execSync(`taskkill /PID ${proc.child.pid} /T /F`, { stdio: 'ignore', windowsHide: true })
      else proc.child.kill('SIGKILL')
    } catch { /* ignore */ }
  }
  if (proc?.userDataDir) {
    await sleep(200)
    try { rmSync(proc.userDataDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}
