import { reactive } from 'vue'
import { toast } from './state'

/**
 * 自动更新状态：供设置页「版本更新」面板读取。
 * ready = 新版已下载完，可一键重启安装。
 */
export const upd = reactive({ ready: false, version: '' })

/**
 * 更新事件桥：Electron 主进程 autoUpdater → 页面 toast 提示。
 * 源码模式 / 浏览器里没有 aivoiceShell，静默跳过。
 */
export function initUpdaterBridge() {
  const api = (window as any).aivoiceShell
  if (!api?.onUpdate) return
  api.onUpdate((info: { status: string; version?: string }) => {
    if (info.status === 'available') toast(`发现新版本 v${info.version}，正在后台下载…`)
    else if (info.status === 'ready') {
      upd.ready = true
      upd.version = info.version || ''
      toast(`新版本 v${info.version} 已就绪，重启应用后自动安装`)
    } else if (info.status === 'updated') toast(`已更新到 v${info.version} ✨`)
    else if (info.status === 'welcome') toast(`欢迎使用 AI 语音助手 v${info.version}`)
    else if (info.status === 'error')
      toast('自动更新失败（可能无法访问 GitHub），可在 设置 → 版本更新 里手动检查或去下载页', 4200)
  })
}
