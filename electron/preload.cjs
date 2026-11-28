// 桥接：页面主题切换 → 主进程 nativeTheme（标题栏跟随主题）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aivoiceShell', {
  setTheme: (mode) => ipcRenderer.send('aivoice:theme', mode),
});
