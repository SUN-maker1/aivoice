import { reactive } from 'vue'
import { toast } from './state'

/**
 * 自动更新状态机（用户决定制）：
 *   idle       没有已知的新版本
 *   available  发现新版本，等用户点「下载更新」
 *   downloading 下载中（percent 实时刷新，面板画进度条）
 *   ready      下载完成，等用户点「重启并安装」（退出应用也会自动装）
 * 服务端事件来自 Electron 主进程 autoUpdater；源码模式/浏览器无壳时静默跳过。
 */
export const upd = reactive({
  status: 'idle' as 'idle' | 'available' | 'downloading' | 'ready',
  version: '',
  percent: 0,
})

export function initUpdaterBridge() {
  const api = (window as any).aivoiceShell
  if (!api?.onUpdate) return
  api.onUpdate((info: { status: string; version?: string; percent?: number }) => {
    if (info.status === 'available') {
      upd.status = 'available'
      upd.version = info.version || ''
      toast(`发现新版本 v${info.version}，可在 设置 → 版本更新 里选择安装`, 4200)
    } else if (info.status === 'progress') {
      upd.status = 'downloading'
      upd.percent = Math.max(0, Math.min(100, Math.round(info.percent || 0)))
    } else if (info.status === 'ready') {
      upd.status = 'ready'
      upd.version = info.version || ''
      upd.percent = 100
      toast(`v${info.version} 已下载完成，重启应用即更新`, 4200)
    } else if (info.status === 'updated') {
      toast(`已更新到 v${info.version} ✨`)
    } else if (info.status === 'welcome') {
      toast(`欢迎使用 AI 语音助手 v${info.version}`)
    } else if (info.status === 'ui-restarting') {
      toast(`正在重启服务加载新界面 v${info.version}…`, 4000)
    } else if (info.status === 'mirror') {
      toast('直连较慢/失败，已切换加速镜像重试…', 2500)
    } else if (info.status === 'mirror-fail') {
      /* 回退链内部尝试，不逐个打扰 */
    } else if (info.status === 'error') {
      toast('自动更新失败（可能无法访问 GitHub），可在 设置 → 版本更新 里手动检查或去下载页', 4200)
    }
  })
}
