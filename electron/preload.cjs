// 桥接：主题跟随 + 自动更新事件（主进程 updater.cjs → 页面 toast 提示）
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// ---------------- localStorage 快照恢复（跨随机端口持久化） ----------------
// 后端每次启动端口随机，origin 一变 localStorage 就空了（主题等偏好全丢）。
// preload 早于页面脚本执行：先把上次快照同步注入，之后轮询变更回存主进程落盘。
try {
  // 不用 ipcRenderer.sendSync：Electron 33 在页面初始化早期走同步 IPC 会让主进程原生崩溃。
  // 改为同源同步 XHR 读本地服务的快照接口，同样保证早于页面脚本写入 localStorage。
  const xhr = new XMLHttpRequest();
  xhr.open('GET', '/api/desktop-ls', false);
  xhr.setRequestHeader('X-Access-Token', new URLSearchParams(location.search).get('token') || '');
  xhr.send(null);
  if (xhr.status === 200) {
    const saved = JSON.parse(xhr.responseText);
    if (saved && typeof saved === 'object') {
      for (const k of Object.keys(saved)) {
        // 会话正文不进快照：新 origin 启动时 App.vue 会 await syncToServer()（rev=0）从服务端 SQLite 拉全量，
        // 避免把几 MB～十几 MB 的旧 convs.v1 再灌进 localStorage；同步游标也不恢复，确保拿到全量而非增量残片。
        if (k === 'aivoice.convs.v1' || k === 'aivoice.sync.rev' || k === 'aivoice.sync.ts') continue;
        // 当前 origin 已有的值优先（同端口重启时以现状为准），只补缺
        const sv = String(saved[k]);
        if (sv.length > 131072) continue;
        if (localStorage.getItem(k) === null) localStorage.setItem(k, sv);
      }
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
    if (k == null || k === 'aivoice.convs.v1') continue;
    const v = localStorage.getItem(k);
    if (v != null && v.length > 131072) continue;
    if (v != null) out[k] = v;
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
  // 界面语言 → 主进程重建原生应用菜单（文件/编辑/视图…跟随中英文）
  setLang: (l) => ipcRenderer.send('aivoice:lang', l),
  // 当前应用版本（安装版里用于「版本更新」面板展示）
  appVersion: () => ipcRenderer.invoke('aivoice:app-version'),
  // 主进程推送更新状态：{ status: 'available' | 'ready', version }
  onUpdate: (cb) => {
    if (typeof cb === 'function') ipcRenderer.on('aivoice:update', (_e, info) => cb(info));
  },
  // 全局急停热键 Ctrl+Alt+Esc 触发通知
  onCuAbort: (cb) => {
    if (typeof cb === 'function') ipcRenderer.on('aivoice:cu-abort', (_e, info) => cb(info));
  },
  // 原生目录选择器（新建项目用）：返回所选路径，取消返回 null
  pickFolder: () => ipcRenderer.invoke('aivoice:pick-folder'),
  // 手动检查（设置页用）：返回 { version } 或 null（已是最新/失败）
  checkUpdate: (force = false) => ipcRenderer.invoke('aivoice:check-update', force),
  // 用户点「下载更新」后才开始下载（进度经 onUpdate 推送）
  downloadUpdate: () => ipcRenderer.invoke('aivoice:download-update'),
  // 已下载完成后立即退出并安装（不传则退出应用时自动装）
  installUpdate: () => ipcRenderer.send('aivoice:install-update'),
  // 拖拽进页面的 File 对象换取磁盘真实绝对路径（供 send_file 本地直发使用）
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || '' } catch { return '' }
  },
  // 原生文件多选对话框：返回绝对路径数组
  pickFiles: () => ipcRenderer.invoke('aivoice:pick-files'),
  showMainWindow: () => ipcRenderer.invoke('aivoice:show-main'),
  // 原生区域截图：预览 iframe 跨沙箱隔离时也能抓到真实合成像素（含 WebGL 画布）
  capturePreviewRect: (rect) => ipcRenderer.invoke('aivoice:capture-preview', rect),
  // Skydive 置顶透明悬浮球窗口控制（仅在白名单内暴露，渲染层不接触 Electron API）
  skydiveOpen: (opts = {}) => ipcRenderer.invoke('skydive:open', opts),
  skydiveClose: () => ipcRenderer.invoke('skydive:close'),
  skydiveIsOpen: () => ipcRenderer.invoke('skydive:is-open'),
  skydiveResize: (width, height) => ipcRenderer.send('skydive:resize', { width, height }),
  skydiveIgnoreMouse: (ignore) => ipcRenderer.send('skydive:ignore-mouse', !!ignore),
  skydiveBlur: () => ipcRenderer.send('skydive:blur'),
  skydiveDragBegin: () => ipcRenderer.send('skydive:drag-begin'),
  skydiveDragTo: (dx, dy) => ipcRenderer.send('skydive:drag-to', { dx, dy }),
  skydiveDragEnd: () => ipcRenderer.send('skydive:drag-end'),
  onSkydiveState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const fn = (_e, s) => cb(s);
    ipcRenderer.on('aivoice:skydive-state', fn);
    return () => ipcRenderer.removeListener('aivoice:skydive-state', fn);
  },
  // 全局左键点击（相对悬浮窗坐标，仅当 Skydive 悬浮球存在时推送）：用于点击输入框外部收起
  onSkydiveGlobalDown: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const fn = (_e, p) => cb(p);
    ipcRenderer.on('aivoice:skydive-global-down', fn);
    return () => ipcRenderer.removeListener('aivoice:skydive-global-down', fn);
  },
  // 全屏透明协作标注层（Skydive 式圈选/画框/箭头/文字）：随悬浮球开关，渲染层只走白名单
  cumarkOpen: () => ipcRenderer.invoke('cumark:open'),
  cumarkClose: () => ipcRenderer.invoke('cumark:close'),
  cumarkIsOpen: () => ipcRenderer.invoke('cumark:is-open'),
});
