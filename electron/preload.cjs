// 桥接：主题跟随 + 自动更新事件（主进程 updater.cjs → 页面 toast 提示）
const { contextBridge, ipcRenderer } = require('electron');

// ---------------- localStorage 快照恢复（跨随机端口持久化） ----------------
// 后端每次启动端口随机，origin 一变 localStorage 就空了（主题等偏好全丢）。
// preload 早于页面脚本执行：先把上次快照同步注入，之后轮询变更回存主进程落盘。
try {
  const saved = ipcRenderer.sendSync('aivoice:ls-load');
  if (saved && typeof saved === 'object') {
    for (const k of Object.keys(saved)) {
      // 当前 origin 已有的值优先（同端口重启时以现状为准），只补缺
      if (localStorage.getItem(k) === null) localStorage.setItem(k, String(saved[k]));
    }
  }
} catch {
  /* 非 Electron 环境（浏览器开发）跳过 */
}

let lastDump = '';
let lastSaveAt = 0;
let dirty = false;
const dumpLocalStorage = () => {
  const out = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k != null) out[k] = localStorage.getItem(k);
  }
  return out;
};
// 流式期间会话数据每 250ms 落一次 localStorage，全量回写是 MB 级：
// 变化后至少间隔 8 秒才写一次盘，避免高频磁盘写入
const persistNow = (force = false) => {
  try {
    const obj = dumpLocalStorage();
    const s = JSON.stringify(obj);
    if (s === lastDump && !dirty) return;
    dirty = s !== lastDump;
    lastDump = s;
    const now = Date.now();
    if (!force && now - lastSaveAt < 8000) return;
    lastSaveAt = now;
    dirty = false;
    if (force) ipcRenderer.sendSync('aivoice:ls-save', obj); // 关窗时异步 send 可能来不及送达
    else ipcRenderer.send('aivoice:ls-save', obj);
  } catch {
    /* 忽略，下轮再试 */
  }
};
setInterval(() => persistNow(false), 3000);
// 关窗/跳转前同步兜底一次，确保最后的选择落盘
window.addEventListener('pagehide', () => persistNow(true));

contextBridge.exposeInMainWorld('aivoiceShell', {
  setTheme: (mode) => ipcRenderer.send('aivoice:theme', mode),
  // 当前应用版本（安装版里用于「版本更新」面板展示）
  appVersion: () => ipcRenderer.invoke('aivoice:app-version'),
  // 主进程推送更新状态：{ status: 'available' | 'ready', version }
  onUpdate: (cb) => {
    if (typeof cb === 'function') ipcRenderer.on('aivoice:update', (_e, info) => cb(info));
  },
  // 原生目录选择器（新建项目用）：返回所选路径，取消返回 null
  pickFolder: () => ipcRenderer.invoke('aivoice:pick-folder'),
  // 手动检查（设置页用）：返回 { version } 或 null（已是最新/失败）
  checkUpdate: (force = false) => ipcRenderer.invoke('aivoice:check-update', force),
  // 用户点「下载更新」后才开始下载（进度经 onUpdate 推送）
  downloadUpdate: () => ipcRenderer.invoke('aivoice:download-update'),
  // 已下载完成后立即退出并安装（不传则退出应用时自动装）
  installUpdate: () => ipcRenderer.send('aivoice:install-update'),
});
