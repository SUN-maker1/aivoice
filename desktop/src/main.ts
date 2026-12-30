import { createApp } from 'vue'
import 'katex/dist/katex.min.css'
import '@fontsource-variable/inter' // 内置 Inter Variable：Windows 上没有 Inter 时不再静默回退 Arial（Codex 同款观感）
import '@fontsource-variable/jetbrains-mono' // 内置 JetBrains Mono 可变字体：代码卡/diff/终端离线也有真正的编程字体
import './style.css'
import './styles/shell.css' // 桌面壳层（三栏布局）：必须排在 style.css 之后覆盖手机版骨架
import './styles/motion.css' // 动效令牌（曲线 / 时长 / 按压缩放）：组件与业务样式统一引用
import './lib/boot' // 必须先于 App/state 执行：扫码带来的 ?token= 要在 state 读 localStorage 之前写入
import App from './App.vue'
import SkydiveWindow from './components/SkydiveWindow.vue'
import CuMarkWindow from './components/CuMarkWindow.vue'
import { state, ui, toast } from './lib/state'
import { initUpdaterBridge } from './lib/updater'
import { startEvents } from './lib/events'
import { initCuMarkBridge } from './lib/cuMarkBus'
import { bootstrapLocalToken } from './lib/api'
import { t } from './lib/i18n'

// Electron 壳里挂 html.electron 标记：CSS 据此做无边框标题栏的顶部让位与拖拽条
if ((window as any).aivoiceShell) document.documentElement.classList.add('electron')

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

const isSkydiveWindow = new URLSearchParams(location.search).get('skydive') === '1'
const isCuMarkWindow = new URLSearchParams(location.search).get('cumark') === '1'

async function mountDesktopWindows() {
  await bootstrapLocalToken()
  if (isCuMarkWindow) {
    document.documentElement.classList.add('cumark-window')
    document.title = 'Skydive Mark'
    createApp(CuMarkWindow).mount('#app')
  } else if (isSkydiveWindow) {
    document.documentElement.classList.add('skydive-window')
    document.title = 'Skydive'
    createApp(SkydiveWindow).mount('#app')
  } else {
    createApp(App).mount('#app')

    // 自动更新桥：Electron 壳里生效（源码模式/浏览器静默跳过）
    initUpdaterBridge()

    // 跨设备实时事件：手机/电脑任一端变更，秒级拉取同步（断线自动重连）
    startEvents()
    // 把 CU 落点坐标转发给全屏透明标注层（Skydive 式屏幕圈选）
    initCuMarkBridge()
  }
}
void mountDesktopWindows()

// 界面轻量更新完成后的重载标记：进来先告诉用户
const uiUpdated = sessionStorage.getItem('aivoice.ui-updated')
if (uiUpdated) {
  sessionStorage.removeItem('aivoice.ui-updated')
  toast(t('界面已更新到 v{version} ✨', { version: uiUpdated }), 4200)
}

// 代码块「复制」按钮：事件委托，渲染器只负责注入按钮
document.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement | null)?.closest?.('.code-copy') as HTMLElement | null
  if (!btn) return
  // 按钮在 <summary class="code-head"> 内时：不阻止默认行为会把折叠代码块一起点开/收起
  e.preventDefault()
  e.stopPropagation()
  const block = btn.closest('.code-block')
  let text = ''
  if (block) {
    // 新结构：逐行 code-lc（不含行号），拼接时天然不带 gutter 数字
    const rows = block.querySelectorAll('.code-lc')
    text = rows.length
      ? Array.from(rows, (r) => r.textContent || '').join('\n')
      : block.querySelector('.code-body')?.textContent || ''
  } else {
    text = btn.closest('pre')?.querySelector('code')?.textContent || ''
  }
  if (!text) return
  navigator.clipboard
    .writeText(text)
    .then(() => {
      btn.textContent = t('已复制')
      window.setTimeout(() => (btn.textContent = t('复制')), 1200)
    })
    .catch(() => {})
})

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
