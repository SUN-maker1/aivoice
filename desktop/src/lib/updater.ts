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
  status: 'idle' as 'idle' | 'available' | 'downloading' | 'ready' | 'installing',
  version: '',
  percent: 0,
  speed: 0, // 字节/秒（下载中显示「xx.x MB/s」用）
  stage: '', // 连接源 / 下载中，避免 0% 时看起来像卡死
})

export function initUpdaterBridge() {
  const api = (window as any).aivoiceShell
  if (!api?.onUpdate) return
  api.onUpdate((info: { status: string; version?: string; percent?: number; speed?: number; stage?: string }) => {
    if (info.status === 'available') {
      // 下载中/已就绪时后台再推可用版本，不能把状态机打回去
      if (upd.status === 'downloading' || upd.status === 'ready') return
      upd.status = 'available'
      upd.version = info.version || ''
      toast(`发现新版本 v${info.version}，可在 设置 → 版本更新 里选择安装`, 4200)
    } else if (info.status === 'progress') {
      upd.status = 'downloading'
      upd.percent = Math.max(0, Math.min(100, Math.round(info.percent || 0)))
      upd.speed = info.speed || 0
      upd.stage = info.stage || ''
    } else if (info.status === 'ready') {
      upd.status = 'ready'
      upd.version = info.version || ''
      upd.percent = 100
      toast(`v${info.version} 已下载完成，重启应用即更新`, 4200)
    } else if (info.status === 'installing') {
      upd.status = 'installing'
      toast('正在退出并安装更新，完成后会自动重新打开…', 5000)
    } else if (info.status === 'updated') {
      toast(`已更新到 v${info.version} ✨`)
    } else if (info.status === 'welcome') {
      toast(`欢迎使用 AI 语音助手 v${info.version}`)
    } else if (info.status === 'ui-restarting') {
      toast(`正在重启服务加载新界面 v${info.version}…`, 4000)
    } else if (info.status === 'error') {
      toast('自动更新失败（网络问题），可在 设置 → 版本更新 里手动检查或去下载页', 4200)
    }
  })
}
