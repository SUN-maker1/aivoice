// 桥接：主题跟随 + 自动更新事件（主进程 autoUpdater → 页面 toast 提示）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aivoiceShell', {
  setTheme: (mode) => ipcRenderer.send('aivoice:theme', mode),
  // 当前应用版本（安装版里用于「版本更新」面板展示）
  appVersion: () => ipcRenderer.invoke('aivoice:app-version'),
  // 主进程推送更新状态：{ status: 'available' | 'ready', version }
  onUpdate: (cb) => {
    if (typeof cb === 'function') ipcRenderer.on('aivoice:update', (_e, info) => cb(info));
  },
  // 手动检查（设置页用）：返回 { version } 或 null（已是最新/失败）
  checkUpdate: () => ipcRenderer.invoke('aivoice:check-update'),
  // 用户点「下载更新」后才开始下载（进度经 onUpdate 推送）
  downloadUpdate: () => ipcRenderer.invoke('aivoice:download-update'),
  // 轻量界面更新（几 MB 的 desktop-dist.zip，秒级）：检查 / 执行
  liteCheck: () => ipcRenderer.invoke('aivoice:lite-check'),
  liteUpdate: () => ipcRenderer.invoke('aivoice:lite-update'),
  // 已下载完成后立即退出并安装（不传则退出应用时自动装）
  installUpdate: () => ipcRenderer.send('aivoice:install-update'),
});
