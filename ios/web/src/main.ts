import { createApp } from 'vue'
import 'katex/dist/katex.min.css'
import '@fontsource-variable/jetbrains-mono'
import './style.css'
import './lib/boot' // 必须先于 App/state 执行：扫码带来的 ?token= 要在 state 读 localStorage 之前写入
import { startEvents } from './lib/events'
import App from './App.vue'
import { state, ui } from './lib/state'
import { openDrawer, closeDrawer, bootstrapLocalToken } from './lib/api'

/* 全局 401 拦截：任何一个 /api 接口撞到口令失效（换了电脑服务端换了口令、口令被清等），
   立即清掉本地口令并弹出输入框。没有它，PWA 从后台恢复旧页面或服务端换口令后，
   界面“看起来已进入”，所有请求只弹错误提示、永远不再弹口令框，形成死循环。 */
const rawFetch = window.fetch.bind(window)
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const res = await rawFetch(input, init)
  try {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (res.status === 401 && url.includes('/api/')) {
      state.accessToken = ''
      localStorage.removeItem('aivoice.token')
      ui.tokenPrompt = true
    }
  } catch {
    /* 判断失败不影响原响应 */
  }
  return res
}

// 首屏骨架只负责 JS 到达前那几百毫秒，挂载前撤掉，免得和真实界面并存
document.getElementById('sk')?.remove()

async function mountMobileRoot() {
  await bootstrapLocalToken()
  createApp(App).mount('#app')
  // 接上电脑端的实时事件：手机发的指令在电脑处理完，会话一变化就立刻拉回来
  startEvents()
}
void mountMobileRoot()

// 注册通知 Service Worker：主屏幕应用收推送用，不拦截任何请求
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}

// 代码块「复制」按钮：事件委托，渲染器只负责注入按钮
document.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement | null)?.closest?.('.code-copy') as HTMLElement | null
  if (!btn) return
  // 按钮在 summary 内时：不阻止默认行为会把折叠块一起点开/收起
  e.preventDefault()
  e.stopPropagation()
  const block = btn.closest('.code-block')
  const rows = block?.querySelectorAll('.code-lc')
  const text = rows?.length
    ? Array.from(rows, (r) => r.textContent || '').join('\n')
    : block?.querySelector('.code-body')?.textContent || btn.closest('pre')?.querySelector('code')?.textContent || ''
  if (!text) return
  navigator.clipboard
    .writeText(text)
    .then(() => {
      btn.textContent = '已复制'
      window.setTimeout(() => (btn.textContent = '复制'), 1200)
    })
    .catch(() => {})
})

/* ---------------- 抽屉滑动手势 ----------------
   打开：抽屉关着时，从屏幕左边缘（40px 内）起手向右滑 ≥56px（横向明显大于纵向）
   关闭：抽屉开着时，任意位置向左滑 ≥56px
   判定放在 touchend、passive 监听不阻塥滚动：列表纵向滚动、代码块横向滚动都不受影响。 */
let drawerGesture: { x: number; y: number; edge: boolean } | null = null
document.addEventListener(
  'touchstart',
  (e) => {
    const t = e.touches[0]
    if (!t) return
    drawerGesture = { x: t.clientX, y: t.clientY, edge: t.clientX <= 40 }
  },
  { passive: true },
)
document.addEventListener(
  'touchend',
  (e) => {
    const g = drawerGesture
    drawerGesture = null
    if (!g) return
    const t = e.changedTouches[0]
    if (!t) return
    const dx = t.clientX - g.x
    const dy = t.clientY - g.y
    if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.3) return
    if (!ui.drawer && g.edge && dx > 0) openDrawer()
    else if (ui.drawer && dx < 0) closeDrawer()
  },
  { passive: true },
)

/**
 * 隧道下 Vite 的 HMR WebSocket 过不来时，用版本号轮询兜底：
 * 源码一变就自动刷新页面。HMR 能连上时（__viteHmrAlive）完全不干预，
 * 依旧是无缝热替换。生产构建里这段会被摇掉。
 */
if (import.meta.env.DEV) {
  // 自动刷新后给个可见反馈，方便确认兜底真的跑起来了
  const notice = sessionStorage.getItem('__dev_reload_notice')
  if (notice) {
    sessionStorage.removeItem('__dev_reload_notice')
    // 直接插 DOM，不依赖 Vue 挂载或模块加载时机，保证一定能看见
    const badge = document.createElement('div')
    badge.textContent = '已自动更新 ' + notice
    badge.style.cssText =
      'position:fixed;left:50%;top:calc(env(safe-area-inset-top,0px) + 60px);transform:translateX(-50%);' +
      'z-index:99999;background:#3a3a3a;color:#fff;font:13px/1.4 system-ui,sans-serif;' +
      'padding:10px 16px;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.4);pointer-events:none'
    document.body.appendChild(badge)
    window.setTimeout(() => badge.remove(), 5000)
  }

  let token: string | null = null
  const check = async () => {
    try {
      const res = await fetch('/__dev_version', { cache: 'no-store' })
      if (!res.ok) return
      const version = (await res.text()).trim()
      if (token === null) {
        token = version
      } else if (version !== token) {
        token = version
        if (!(window as any).__viteHmrAlive) {
          sessionStorage.setItem(
            '__dev_reload_notice',
            new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          )
          window.location.reload()
        }
      }
    } catch {
      /* 隧道抖动时忽略，下一次再试 */
    }
  }
  window.setTimeout(check, 1200)
  window.setInterval(check, 1500)
}
