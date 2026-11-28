import { toast } from './state'

/**
 * 自动更新桥：Electron 主进程 autoUpdater 事件 → 页面 toast 提示。
 * 源码模式 / 浏览器里没有 aivoiceShell，静默跳过。
 * 主进程侧已设 autoInstallOnAppQuit：后台下载完成后，退出应用即自动安装新版，
 * 所以这里只做「发现 → 下载 → 就绪」三段轻提示，不打断用户。
 */
export function initUpdaterBridge() {
  const api = (window as any).aivoiceShell
  if (!api?.onUpdate) return
  api.onUpdate((info: { status: string; version?: string }) => {
    if (info.status === 'available') toast(`发现新版本 v${info.version}，正在后台下载…`)
    else if (info.status === 'ready') toast(`新版本 v${info.version} 已就绪，重启应用后自动安装`)
    else if (info.status === 'updated') toast(`已更新到 v${info.version} ✨`)
  })
}
