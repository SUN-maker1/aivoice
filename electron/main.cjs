/**
 * SCODE · Electron 壳（纯 TypeScript 后端）
 *
 *   单实例锁 → 进程内启动 TS Hono 后端（数据目录默认 %APPDATA%\AIVoice，可用 AIVOICE_DATA 覆盖）
 *   → 随机空闲端口（不与 8080 独立服务打架）
 *   → 轮询 /desktop/ 就绪 → 读 config.json 里的访问口令 → 开窗加载 /desktop/?token=xxx
 *   外部链接交给系统浏览器；导出自动落「下载」文件夹；关窗 = 后端随之退出。
 */

const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');

// ---------------- 安装助手模式（独立进程，脱离 Electron 主流程） ----------------
// 由主进程以环境变量 AIVOICE_INSTALL_TASK=<task.json> 拉起另一个自己：
//   等主进程退出 → 清场（杀掉所有同名应用/后端进程）→ 启动 NSIS 静默安装 → 助手立即退出
//   → 安装器装完经 --force-run 自己拉起新版（electron-updater 同款机制）。
// 三个踩过的坑，都写进流程里防复发：
//   1. NSIS 的「程序正在运行」检查和处理用的是它内嵌的中文进程名，tasklist/taskkill
//      匹配不到 → 杀不掉进程 → 静默模式直接 Quit，什么都不装。所以安装启动前必须
//      由助手用 Unicode 命令行把同名进程杀干净，且助手自己要先退出（助手也同名）。
//   2. 拉起新版绝不能由助手负责：助手退出后安装器才跑，装完由安装器自己拉起。
//   3. 任何情况下 spawn 出的新版应用都不能带 AIVOICE_INSTALL_TASK，否则一进 main
//      又当自己是助手，陷入无限重装、窗口永远不出现。
const helperArgIndex = process.argv.indexOf('install-update');
if (process.env.AIVOICE_INSTALL_TASK || helperArgIndex >= 0) {
  const taskPath = process.env.AIVOICE_INSTALL_TASK || process.argv[helperArgIndex + 1];
  const baseDir = taskPath ? path.dirname(taskPath) : __dirname;
  const hlog = (s) => {
    try {
      fs.appendFileSync(path.join(baseDir, 'install.log'), `[helper ${new Date().toISOString()}] ${s}\r\n`);
    } catch {
      /* ignore */
    }
  };
  const sleep1s = () => spawnSync('ping', ['-n', '2', '127.0.0.1'], { windowsHide: true, stdio: 'ignore' });
  try {
    const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
    const appName = path.basename(task.app || 'AI语音助手.exe');
    hlog(`helper start, parent pid=${task.parentPid}, app=${appName}`);
    // 轮询等主进程彻底退出（最多 15 秒）。主进程不死，安装器覆盖 exe 会失败
    const pidAlive = (pid) => {
      if (!pid) return false;
      try {
        const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'csv', '/NH'], {
          windowsHide: true,
          encoding: 'utf8',
        });
        return String(r.stdout || '').includes(`"${pid}"`);
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 15000;
    while (pidAlive(task.parentPid) && Date.now() < deadline) sleep1s();
    hlog('parent exited');
    // 清场：杀掉本用户所有同名进程（主应用、Chromium 子进程、PyInstaller 后端都同名），
    // 排除自己。Node 走 CreateProcessW 传 Unicode 命令行，taskkill 能正确匹配中文进程名
    const kill = spawnSync(
      'taskkill',
      ['/F', '/IM', appName, '/FI', `PID ne ${process.pid}`, '/FI', `USERNAME eq ${process.env.USERNAME || ''}`],
      { windowsHide: true, encoding: 'utf8' },
    );
    hlog(`cleanup same-name processes: ${(kill.stdout || kill.stderr || '').toString().trim().slice(0, 200)}`);
    // 顺手清掉卡死的旧安装器实例（同名互斥体 APP_GUID 会让新安装器一启动就 Abort，
    // 表现为「点了重启并安装什么都没发生」）。杀不掉的（如已提权的）尽力而为
    try {
      const tl = spawnSync('tasklist', ['/FO', 'csv', '/NH'], { windowsHide: true, encoding: 'utf8' });
      for (const line of String(tl.stdout || '').split(/\r?\n/)) {
        const m = line.match(/^"([^"]+)","(\d+)"/);
        if (m && /^AIVoice-Setup-.*\.exe$/i.test(m[1])) {
          const r = spawnSync('taskkill', ['/F', '/PID', m[2]], { windowsHide: true, encoding: 'utf8' });
          hlog(`kill stale installer ${m[1]} pid=${m[2]}: ${(r.stdout || r.stderr || '').toString().trim().slice(0, 120)}`);
        }
      }
    } catch (e) {
      hlog(`kill stale installer skipped: ${(e && e.message) || e}`);
    }
    sleep1s(); // 给进程消亡留点时间
    // 启动安装器后助手立刻退出：安装器的「程序正在运行」检查必须在助手消失后看到干净的系统
    const child = spawn(task.setup, ['/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (e) => hlog(`spawn installer error: ${(e && e.message) || e}`));
    child.unref();
    hlog(`installer spawned: ${task.setup}`);
  } catch (e) {
    hlog(`helper error: ${(e && e.message) || e}`);
  }
  process.exit(0);
}

const { app, BrowserWindow, shell, dialog, ipcMain, nativeTheme, Menu, Notification, globalShortcut } = require('electron');

// 文字发虚修复：GPU 光栅化下 Chromium 对文字用灰度抗锯齿（丢掉 ClearType 子像素渲染），
// 整屏文字偏软发花。第一级：关掉 GPU 光栅化；仍发虚（部分 AMD/老驱动连合成层也走灰度 AA）
// 则第二级连 GPU 合成一起关（全部软件渲染，文字必锐利，动画/滚动 CPU 略升）。
// 必须在 app ready 之前设置。
try { app.commandLine.appendSwitch('disable-gpu-rasterization') } catch { /* 设置失败就算了 */ }
if (process.env.AIVOICE_SHARP_TEXT === '1') {
  try { app.commandLine.appendSwitch('disable-gpu-compositing') } catch { /* ignore */ }
}

// ---------------- 应用菜单：跟随界面语言（前端 setLang 时经 IPC 重建） ----------------
// 不建自定义菜单的话 Electron 按系统语言出默认菜单（中文系统永远是「文件/编辑/视图」），
// 界面切了英文菜单还挂着中文。这里用 role 保持原生行为，只换标签。
let currentLang = 'zh';
function buildAppMenu(lang) {
  currentLang = lang === 'en' ? 'en' : 'zh';
  const zh = currentLang !== 'en';
  const L = {
    file: zh ? '文件' : 'File',
    quit: zh ? '退出' : 'Quit',
    edit: zh ? '编辑' : 'Edit',
    undo: zh ? '撤销' : 'Undo',
    redo: zh ? '重做' : 'Redo',
    cut: zh ? '剪切' : 'Cut',
    copy: zh ? '复制' : 'Copy',
    paste: zh ? '粘贴' : 'Paste',
    selectAll: zh ? '全选' : 'Select All',
    view: zh ? '视图' : 'View',
    reload: zh ? '重新加载' : 'Reload',
    forceReload: zh ? '强制重新加载' : 'Force Reload',
    devTools: zh ? '开发者工具' : 'Toggle Developer Tools',
    resetZoom: zh ? '实际大小' : 'Actual Size',
    zoomIn: zh ? '放大' : 'Zoom In',
    zoomOut: zh ? '缩小' : 'Zoom Out',
    fullscreen: zh ? '切换全屏' : 'Toggle Full Screen',
    window: zh ? '窗口' : 'Window',
    minimize: zh ? '最小化' : 'Minimize',
    close: zh ? '关闭' : 'Close',
    help: zh ? '帮助' : 'Help',
  };
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    {
      label: L.file,
      submenu: [process.platform === 'darwin' ? { role: 'close', label: L.close } : { role: 'quit', label: L.quit }],
    },
    {
      label: L.edit,
      submenu: [
        { role: 'undo', label: L.undo },
        { role: 'redo', label: L.redo },
        { type: 'separator' },
        { role: 'cut', label: L.cut },
        { role: 'copy', label: L.copy },
        { role: 'paste', label: L.paste },
        { role: 'selectAll', label: L.selectAll },
      ],
    },
    {
      label: L.view,
      submenu: [
        { role: 'reload', label: L.reload },
        { role: 'forceReload', label: L.forceReload },
        { role: 'toggleDevTools', label: L.devTools },
        { type: 'separator' },
        { role: 'resetZoom', label: L.resetZoom },
        { role: 'zoomIn', label: L.zoomIn },
        { role: 'zoomOut', label: L.zoomOut },
        { type: 'separator' },
        { role: 'togglefullscreen', label: L.fullscreen },
      ],
    },
    {
      label: L.window,
      submenu: [
        { role: 'minimize', label: L.minimize },
        { role: 'close', label: L.close },
      ],
    },
    {
      label: L.help,
      submenu: [{ label: `SCODE v${app.getVersion()}`, enabled: false }],
    },
  ];
  try {
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } catch {
    /* 菜单重建失败不影响主流程 */
  }
}
ipcMain.on('aivoice:lang', (_e, l) => buildAppMenu(l));

const APP_NAME = 'SCODE';

// ---------------- TS 后端进程内模式（唯一后端） ----------------
// 进程内启动 server/dist 的 Hono 服务；打包后入口在 resources\server.cjs。
const isPackaged = app.isPackaged;
const dataDir = String(process.env.AIVOICE_DATA || '').trim() || path.join(app.getPath('appData'), 'AIVoice');
// 隔离调试/验证模式：独立 Electron userData（含独立单实例锁与 localStorage 分区），不抢正在运行的主实例
if (process.env.AIVOICE_USER_DATA) {
  try { app.setPath('userData', path.resolve(String(process.env.AIVOICE_USER_DATA))); } catch { /* ignore */ }
}
const tsServerEntry = isPackaged
  ? path.join(process.resourcesPath, 'server.cjs')
  : path.join(__dirname, '..', 'server', 'dist', 'server.cjs');
const tsDesktopDist = isPackaged
  ? path.join(process.resourcesPath, 'desktop-dist')
  : path.join(__dirname, '..', 'desktop', 'dist');
const tsWebDist = isPackaged
  ? path.join(process.resourcesPath, 'web-dist')
  : path.join(__dirname, '..', 'ios', 'web', 'dist');
const tsMarketDir = isPackaged
  ? path.join(process.resourcesPath, 'market')
  : path.join(__dirname, '..', 'ios', 'market');

// ---------------- localStorage 跨端口持久化 ----------------
// 后端每次启动用随机空闲端口，而 localStorage 按「协议+主机+端口」隔离：
// 端口一变，上次的 localStorage 就是空的——主题、音效、搜索模式等本机偏好每次重启全丢。
// 这里把快照落到数据目录：preload 启动时同步取回注入（早于页面脚本），
// 页面运行期间由 preload 轮询变更回写（contextIsolation 下无法 monkey-patch 页面的 localStorage）。
const lsFile = path.join(dataDir, 'desktop-localstorage.json');
const slimSnapshotObj = (obj) => {
  const out = {};
  for (const k of Object.keys(obj || {})) {
    if (k === 'aivoice.convs.v1' || k === 'aivoice.sync.rev' || k === 'aivoice.sync.ts') continue;
    const v = String(obj[k]);
    if (v.length > 131072) continue;
    out[k] = v;
  }
  return out;
};
try {
  const rawLs = fs.readFileSync(lsFile, 'utf8');
  const savedLs = JSON.parse(rawLs);
  buildAppMenu(savedLs && savedLs['aivoice.lang'] === 'en' ? 'en' : 'zh');
  if (rawLs.length > 262144) {
    // 历史快照曾带 11MB 会话正文：首次启动立即重写成小快照文件，后续读写都在毫秒级
    fs.writeFileSync(lsFile, JSON.stringify(slimSnapshotObj(savedLs)));
  }
} catch {
  buildAppMenu('zh');
}
ipcMain.on('aivoice:ls-load', (e) => {
  try {
    e.returnValue = slimSnapshotObj(JSON.parse(fs.readFileSync(lsFile, 'utf8')));
  } catch {
    e.returnValue = {};
  }
});
ipcMain.on('aivoice:ls-save', (_e, obj) => {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    // 快照已限容到几十 KB 小偏好：原子写 tmp+rename 不到 1ms，保证 pagehide sendSync 可靠落盘
    const tmpFile = lsFile + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(slimSnapshotObj(obj)));
    fs.renameSync(tmpFile, lsFile);
  } catch {
    /* 写不进去不影响使用，下次再存 */
  }
});

let win = null;
let skydiveWin = null;
let skydiveMinimizedMain = false;
let skydiveFrameGuard = null;
let cuMarkWin = null; // 全屏透明协作标注层（圈选/框选/箭头/涟漪），跟随 Skydive 悬浮球开关
let backend = null;
let backendPort = 0;
const skydivePosFile = path.join(dataDir, 'skydive-pos.json');
const skydiveAnchor = { cx: 0, y: 0, w: 280, h: 150, dragPos: null };

function loadSkydiveAnchor() {
  try {
    const p = JSON.parse(fs.readFileSync(skydivePosFile, 'utf8'));
    if (Number.isFinite(p.cx) && Number.isFinite(p.y)) return { cx: p.cx, y: p.y };
  } catch { /* ignore */ }
  const { screen } = require('electron');
  const wa = screen.getPrimaryDisplay().workArea;
  return { cx: Math.round(wa.x + wa.width / 2), y: wa.y + 4 };
}

function saveSkydiveAnchor() {
  try { fs.writeFileSync(skydivePosFile, JSON.stringify({ cx: Math.round(skydiveAnchor.cx), y: Math.round(skydiveAnchor.y) })); } catch { /* ignore */ }
}

function stopSkydiveFrameGuard() {
  if (!skydiveFrameGuard) return;
  try { skydiveFrameGuard.kill(); } catch { /* ignore */ }
  skydiveFrameGuard = null;
}

function kickSkydiveFrameGuard() { /* 守护进程按 200ms 周期自检，无需 stdin 唤醒 */ }

function startSkydiveFrameGuard(bw) {
  if (process.platform !== 'win32') return;
  stopSkydiveFrameGuard();
  let hwnd = 0;
  try {
    const buf = bw.getNativeWindowHandle();
    hwnd = buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
  } catch { return; }
  if (!hwnd) return;
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class SkFw {
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetLong(IntPtr h, int i);
  [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern IntPtr SetLong(IntPtr h, int i, IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out Pt p);
  [StructLayout(LayoutKind.Sequential)] public struct Pt { public int X; public int Y; }
  public static string CursorXY() { Pt p; GetCursorPos(out p); return p.X + " " + p.Y; }
}
'@
$h = [IntPtr]${hwnd}
$clearMask = [int64]0x00C00000 -bor [int64]0x00040000 -bor [int64]0x00080000 -bor [int64]0x00020000 -bor [int64]0x00010000 -bor [int64]0x40000000
function Invoke-Fix {
  if (-not [SkFw]::IsWindow($h)) { return }
  $style = [SkFw]::GetLong($h, -16).ToInt64()
  $newStyle = ($style -band (-bnot $clearMask)) -bor [int64]0x80000000
  if ($newStyle -ne $style) {
    [void][SkFw]::SetLong($h, -16, [IntPtr]$newStyle)
    [void][SkFw]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, 0x0037)
  }
  $ncr = 0
  [void][SkFw]::DwmGetWindowAttribute($h, 1, [ref]$ncr, 4)
  if ($ncr -ne 0) { $pol = 1; [void][SkFw]::DwmSetWindowAttribute($h, 2, [ref]$pol, 4) }
}
Invoke-Fix
$wasDown = $false
$tick = 0
while ([SkFw]::IsWindow($h)) {
  Start-Sleep -Milliseconds 40
  $tick++
  if (($tick % 5) -eq 0) { Invoke-Fix }
  $down = ([SkFw]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0
  if ($down -and (-not $wasDown)) {
    Write-Output ("CLICK " + [SkFw]::CursorXY())
  }
  $wasDown = $down
}
`;
  try {
    const { spawn } = require('child_process');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let clickBuf = '';
    child.stdout.on('data', (chunk) => {
      clickBuf += chunk.toString();
      const lines = clickBuf.split('\n');
      clickBuf = lines.pop() || '';
      for (const line of lines) {
        const m = /^CLICK\s+(-?\d+)\s+(-?\d+)/.exec(line.trim());
        if (!m || !skydiveWin || skydiveWin.isDestroyed()) continue;
        try {
          const { screen } = require('electron');
          const dip = screen.screenToDipPoint({ x: Number(m[1]), y: Number(m[2]) });
          const [wx, wy] = skydiveWin.getPosition();
          skydiveWin.webContents.send('aivoice:skydive-global-down', { x: dip.x - wx, y: dip.y - wy });
        } catch { /* ignore */ }
      }
    });
    child.on('error', () => {});
    child.on('exit', () => { if (skydiveFrameGuard === child) skydiveFrameGuard = null; });
    skydiveFrameGuard = child;
    kickSkydiveFrameGuard();
  } catch { /* ignore */ }
}

function applySkydiveBounds(w, h) {
  if (!skydiveWin || skydiveWin.isDestroyed()) return;
  const { screen } = require('electron');
  const width = Math.max(120, Math.min(860, Math.round(Number(w) || 260)));
  const height = Math.max(60, Math.min(920, Math.round(Number(h) || 150)));
  skydiveAnchor.w = width;
  skydiveAnchor.h = height;
  let x = Math.round(skydiveAnchor.cx - width / 2);
  const y = Math.round(skydiveAnchor.y);
  const disp = screen.getDisplayNearestPoint({ x: skydiveAnchor.cx, y: Math.max(0, y + 20) });
  const wa = disp.workArea;
  if (x < wa.x + 4) x = wa.x + 4;
  if (x + width > wa.x + wa.width - 4) x = wa.x + wa.width - 4 - width;
  const next = { x, y: Math.max(wa.y + 4, y), width, height };
  const cur = skydiveWin.getBounds();
  if (cur.x !== next.x || cur.y !== next.y || cur.width !== next.width || cur.height !== next.height) {
    skydiveWin.setBounds(next, false);
  }
  kickSkydiveFrameGuard();
}

function minimizeMainForSkydive() {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible() && !win.isMinimized()) {
    skydiveMinimizedMain = true;
    win.minimize();
  }
}

function restoreMainAfterSkydive() {
  if (!skydiveMinimizedMain) return;
  skydiveMinimizedMain = false;
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

function closeSkydiveWindow() {
  stopSkydiveFrameGuard();
  closeCuMarkWindow();
  if (skydiveWin && !skydiveWin.isDestroyed()) {
    try { skydiveWin.close(); } catch { /* ignore */ }
  }
  skydiveWin = null;
  restoreMainAfterSkydive();
}

async function openSkydiveWindow(opts = {}) {
  if (!backendPort) return { ok: false, error: 'backend not ready' };
  minimizeMainForSkydive();
  if (skydiveWin && !skydiveWin.isDestroyed()) {
    skydiveWin.showInactive();
    skydiveWin.setAlwaysOnTop(true, 'screen-saver');
    return { ok: true, already: true };
  }
  const init = loadSkydiveAnchor();
  skydiveAnchor.cx = init.cx;
  skydiveAnchor.y = init.y;
  const token = readToken();
  skydiveWin = new BrowserWindow({
    width: 240,
    height: 180,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    thickFrame: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: true,
    show: false,
    title: 'Skydive',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  skydiveWin.setAlwaysOnTop(true, 'screen-saver');
  skydiveWin.setIgnoreMouseEvents(false, { forward: true });
  try { skydiveWin.setContentProtection(true); } catch { /* ignore */ }
  markWindowExcludeFromCapture(skydiveWin);
  skydiveWin.on('show', () => {
    try { skydiveWin?.setContentProtection(true); } catch { /* ignore */ }
  });
  startSkydiveFrameGuard(skydiveWin);
  const localPrefix = `http://127.0.0.1:${backendPort}`;
  try {
    skydiveWin.webContents.session.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media' || permission === 'microphone'));
    skydiveWin.webContents.session.setPermissionCheckHandler((_wc, permission) => permission === 'media' || permission === 'microphone');
  } catch { /* ignore */ }
  skydiveWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url) && !url.startsWith(localPrefix)) shell.openExternal(url);
    return { action: 'deny' };
  });
  skydiveWin.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(localPrefix)) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
  });
  skydiveWin.webContents.on('did-finish-load', () => {
    if (skydiveWin && !skydiveWin.isDestroyed()) {
      skydiveWin.showInactive();
      skydiveWin.setAlwaysOnTop(true, 'screen-saver');
    }
  });
  skydiveWin.on('restore', () => { kickSkydiveFrameGuard(); });
  skydiveWin.on('show', () => { kickSkydiveFrameGuard(); });
  skydiveWin.on('closed', () => {
    stopSkydiveFrameGuard();
    skydiveWin = null;
    restoreMainAfterSkydive();
    try { if (win && !win.isDestroyed()) win.webContents.send('aivoice:skydive-state', { open: false }); } catch { /* ignore */ }
  });
  applySkydiveBounds(240, 180);
  const url = `${localPrefix}/desktop/?token=${encodeURIComponent(token)}&skydive=1${opts.conv_id ? `&conv_id=${encodeURIComponent(String(opts.conv_id))}` : ''}`;
  await skydiveWin.loadURL(url);
  void ensureCuMarkWindow(); // 悬浮球打开时同步拉起全屏透明标注层
  try { if (win && !win.isDestroyed()) win.webContents.send('aivoice:skydive-state', { open: true }); } catch { /* ignore */ }
  return { ok: true };
}

ipcMain.handle('skydive:open', (_e, opts) => openSkydiveWindow(opts || {}));
ipcMain.handle('skydive:close', () => { closeSkydiveWindow(); return { ok: true }; });
ipcMain.handle('skydive:is-open', () => !!(skydiveWin && !skydiveWin.isDestroyed()));
ipcMain.on('skydive:resize', (e, size) => {
  if (!skydiveWin || skydiveWin.isDestroyed() || e.sender !== skydiveWin.webContents) return;
  applySkydiveBounds(size?.width, size?.height);
});
ipcMain.on('skydive:ignore-mouse', (e, ignore) => {
  if (!skydiveWin || skydiveWin.isDestroyed() || e.sender !== skydiveWin.webContents) return;
  skydiveWin.setIgnoreMouseEvents(!!ignore, { forward: true });
});
ipcMain.on('skydive:blur', (e) => {
  if (!skydiveWin || skydiveWin.isDestroyed() || e.sender !== skydiveWin.webContents) return;
  try { skydiveWin.blur(); } catch { /* ignore */ }
});
ipcMain.on('skydive:drag-begin', (e) => {
  if (!skydiveWin || skydiveWin.isDestroyed() || e.sender !== skydiveWin.webContents) return;
  const [x, y] = skydiveWin.getPosition();
  skydiveAnchor.dragPos = { x, y, cx: skydiveAnchor.cx, cy: skydiveAnchor.y };
});
ipcMain.on('skydive:drag-to', (e, pos) => {
  if (!skydiveWin || skydiveWin.isDestroyed() || e.sender !== skydiveWin.webContents || !skydiveAnchor.dragPos) return;
  const dx = Number(pos?.dx) || 0, dy = Number(pos?.dy) || 0;
  skydiveAnchor.cx = skydiveAnchor.dragPos.cx + dx;
  skydiveAnchor.y = skydiveAnchor.dragPos.cy + dy;
  applySkydiveBounds(skydiveAnchor.w, skydiveAnchor.h);
});
ipcMain.on('skydive:drag-end', (e) => {
  if (!skydiveWin || skydiveWin.isDestroyed() || e.sender !== skydiveWin.webContents) return;
  skydiveAnchor.dragPos = null;
  saveSkydiveAnchor();
});
// ---------------- 全屏透明协作标注层（Skydive 式屏幕圈选/画框/箭头/文字） ----------------
// 关键约束：标注层绝不能污染 CU 的桌面截图（否则模型会把标注当画面、指纹也会误判变化）。
// Windows 上用 WDA_EXCLUDEFROMCAPTURE(0x11) 让 GDI/BitBlt 截图跳过本窗口，用户肉眼可见但抓不到。
function markWindowExcludeFromCapture(bw) {
  if (process.platform !== 'win32' || !bw || bw.isDestroyed()) return;
  let hwnd = 0;
  try {
    const buf = bw.getNativeWindowHandle();
    hwnd = buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
  } catch { return; }
  if (!hwnd) return;
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class CuMarkAffinity {
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint f);
}
'@
[void][CuMarkAffinity]::SetWindowDisplayAffinity([IntPtr]${hwnd}, 0x11)
`;
  try {
    const { spawn } = require('child_process');
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      stdio: 'ignore', windowsHide: true,
    }).on('error', () => {});
  } catch { /* ignore */ }
}

function cuMarkBounds() {
  const { screen } = require('electron');
  return screen.getPrimaryDisplay().bounds;
}

function closeCuMarkWindow() {
  if (cuMarkWin && !cuMarkWin.isDestroyed()) {
    try { cuMarkWin.close(); } catch { /* ignore */ }
  }
  cuMarkWin = null;
}

async function ensureCuMarkWindow() {
  if (!backendPort) return { ok: false };
  if (cuMarkWin && !cuMarkWin.isDestroyed()) {
    cuMarkWin.showInactive();
    return { ok: true, already: true };
  }
  const b = cuMarkBounds();
  const token = readToken();
  cuMarkWin = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    title: 'Skydive Mark',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  cuMarkWin.setAlwaysOnTop(true, 'screen-saver');
  cuMarkWin.setIgnoreMouseEvents(true); // 全程鼠标穿透，绝不挡任何点击
  cuMarkWin.on('did-finish-load', () => {
    if (!cuMarkWin || cuMarkWin.isDestroyed()) return;
    cuMarkWin.showInactive();
    cuMarkWin.setAlwaysOnTop(true, 'screen-saver');
    markWindowExcludeFromCapture(cuMarkWin);
  });
  cuMarkWin.on('closed', () => { cuMarkWin = null; });
  const disp = require('electron').screen.getPrimaryDisplay();
  const originX = disp.bounds.x, originY = disp.bounds.y, scale = disp.scaleFactor || 1;
  const url = `http://127.0.0.1:${backendPort}/desktop/?token=${encodeURIComponent(token)}&cumark=1&ox=${originX}&oy=${originY}&scale=${scale}`;
  try { await cuMarkWin.loadURL(url); } catch { /* ignore */ }
  return { ok: true };
}

ipcMain.handle('cumark:open', () => ensureCuMarkWindow());
ipcMain.handle('cumark:close', () => { closeCuMarkWindow(); return { ok: true }; });
ipcMain.handle('cumark:is-open', () => !!(cuMarkWin && !cuMarkWin.isDestroyed()));

ipcMain.handle('aivoice:show-main', () => { focusMainWindow(); return true; });

// 必须与 electron-builder.yml 的 appId 一致：决定 toast 右下角显示的应用名/图标归属。
// 不设置时 Windows 把通知当「来历不明」，界面没有应用信息；必须在 app ready 之前调用。
try { app.setAppUserModelId('com.gt029604.aivoice') } catch { /* 非 Windows 平台忽略 */ }

/** 点击 toast → 还原/显示并聚焦主窗口（第二实例激活同款逻辑） */
function focusMainWindow() {
  skydiveMinimizedMain = false
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  win.focus()
}

// 页面主题切换 → 原生标题栏跟随（nativeTheme 驱动 Windows 标题栏深/浅色）
ipcMain.on('aivoice:theme', (_e, mode) => {
  if (mode === 'dark' || mode === 'light') {
    nativeTheme.themeSource = mode;
    // 无边框模式的 overlay 按钮底色同步主题（配合前端 --tbh 顶部拖拽条）
    try {
      if (win && !win.isDestroyed() && win.setTitleBarOverlay) {
        win.setTitleBarOverlay(
          mode === 'dark'
            ? { color: '#1c1c1c', symbolColor: '#ececec', height: 35 }
            : { color: '#f7f7f7', symbolColor: '#1f1f1f', height: 35 },
        );
      }
    } catch {
      /* 旧系统不支持 overlay 颜色热更新 */
    }
  }
});

// ---------------- 自动更新（Gitee 主源 + 多线程分片下载，核心逻辑见 updater.cjs） ----------------
// 仅打包态启用；发现新版只提醒，是否下载、何时安装都由用户在「版本更新」面板操作
let upd = null;
let checked = null; // 最近一次检查的元数据（完整下载 / 界面轻量更新共用）
let pendingSetup = ''; // 已下载待安装的安装包路径
let installing = false; // 防止 before-quit 与手动安装互相递归
let downloading = false; // 是否正在下载新包（下载中退出 = 打断下载，绝不自动装半成品）

const sendUpdate = (payload) => {
  try {
    if (win && !win.isDestroyed()) win.webContents.send('aivoice:update', payload);
  } catch {
    /* 窗口不在就算了 */
  }
};

if (isPackaged) {
  try {
    upd = require('./updater.cjs');
    const cacheDir = path.join(dataDir, 'update-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const ulog = (s) => console.warn('[updater]', s);
    // force=true 用于用户手动点「检查更新」：绝不拿进程启动时的旧快照糊弄，
    // 否则就会出现「点了没反应、重启/等一会儿才检测得到」。
    const getMeta = async ({ force = false } = {}) => {
      if (!checked || force) {
        checked = await upd.checkUpdate({ log: ulog });
        // 启动救援：缓存里有下载完成、校验通过、且正好是最新版的安装包
        //（上次装失败/没装成）→ 直接当作待安装，不用重新下载
        const saved = readSavedUpdate();
        if (saved && saved.version === checked.version && upd.isNewer(saved.version, app.getVersion())) {
          try {
            const sha = await upd.sha512File(saved.dest);
            if (sha === saved.sha512) {
              pendingSetup = saved.dest;
              sendUpdate({
                status: 'ready',
                version: saved.version,
                notes: checked.notes,
                date: checked.date,
              });
            } else {
              fs.rmSync(saved.dest, { force: true });
              fs.rmSync(savedMetaPath, { force: true });
            }
          } catch {
            /* 校验不了就当没有，走正常下载 */
          }
        } else if (saved && !upd.isNewer(saved.version, app.getVersion())) {
          // 缓存里的版本已经装上（或比当前还旧）：清掉，避免页面一直显示「重启并安装」
          fs.rmSync(saved.dest, { force: true });
          fs.rmSync(savedMetaPath, { force: true });
        }
      }
      return checked;
    };

    // 读取上次下载留下的安装包元数据（downloadUpdate 成功后写入 meta.json）
    const savedMetaPath = path.join(cacheDir, 'meta.json');
    const readSavedUpdate = () => {
      try {
        const m = JSON.parse(fs.readFileSync(savedMetaPath, 'utf8'));
        const exe = path.join(cacheDir, `AIVoice-Setup-${m.version}.exe`);
        if (m.version && m.sha512 && m.size && fs.existsSync(exe) && fs.statSync(exe).size === m.size) {
          return { dest: exe, version: m.version, sha512: m.sha512 };
        }
      } catch {
        /* 没有就当没有 */
      }
      return null;
    };

    // ---- 安装：助手等主进程退出并清场 → NSIS 静默安装（/S --force-run）→ 安装器自己拉起新版 ----
    // NSIS 记住上次的安装目录；--force-run 让它装完经开始菜单快捷方式启动新版
    // （electron-updater 同款机制）。助手与应用同名，会先杀净同名进程、启完安装器
    // 立即退出——绝不能由助手在安装期间存活或负责拉起新版（见文件头助手模式注释）
    const installPending = () => {
      if (installing) return;
      installing = true;
      const ilog = (s) => {
        try {
          fs.appendFileSync(path.join(cacheDir, 'install.log'), `[${new Date().toISOString()}] ${s}\r\n`);
        } catch {
          /* 日志写不进去不影响安装 */
        }
      };
      try {
        if (pendingSetup && fs.existsSync(pendingSetup)) {
          const appDir = path.dirname(process.execPath);
          const appName = path.basename(process.execPath);
          const appExe = path.join(appDir, appName);
          // 拉起“另一个自己”当安装助手：不依赖 PowerShell/cmd，窗口隐藏，脱离主进程。
          // parentPid 给助手轮询用：必须等本进程完全退出再开始安装，否则覆盖 exe 失败
          const taskPath = path.join(cacheDir, 'install-task.json');
          fs.writeFileSync(taskPath, JSON.stringify({ setup: pendingSetup, app: appExe, parentPid: process.pid }));
          // Electron 会把位置参数当“要运行的脚本”，未知 --option 也会报 bad option；
          // 因此只能用环境变量触发助手模式
          const child = spawn(process.execPath, [], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: { ...process.env, AIVOICE_INSTALL_TASK: taskPath },
          });
          child.on('error', (e) => ilog(`spawn helper error: ${(e && e.message) || e}`));
          child.unref();
          ilog(`spawn install helper: ${pendingSetup}`);
          sendUpdate({ status: 'installing' });
        } else {
          ilog('no pending setup, quit only');
        }
      } catch (e) {
        ilog(`start installer failed: ${(e && e.message) || e}`);
      }
      pendingSetup = ''; // 一次性：装完（或装失败）都不再用同一个包自动重装
      // 留 1.2 秒让界面上的「正在安装」提示画出来，再退出
      setTimeout(() => app.quit(), 1200);
    };
    ipcMain.on('aivoice:install-update', installPending);
    app.on('before-quit', () => {
      // 下载中退出 = 打断下载：绝不把半新半旧的预分配文件装进去（上次卡住的根因）
      if (!downloading && pendingSetup && fs.existsSync(pendingSetup)) installPending();
    });

    ipcMain.handle('aivoice:check-update', async () => {
      // Gitee / GitHub 双源，失败自动重试 3 次（网络抖动是常态）
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let lastErr = '';
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // 手动检查强制刷新：后台快照再新也不能代替用户这一次点击
          const m = await getMeta({ force: true });
          return { version: m.version, notes: m.notes, date: m.date };
        } catch (e) {
          lastErr = (e && e.message) || String(e);
          console.warn('[updater] check 失败，第', attempt + 1, '次：', lastErr);
          checked = null;
          if (attempt < 2) await wait(1500 * (attempt + 1));
        }
      }
      return { error: lastErr || '检查失败' };
    });

    ipcMain.handle('aivoice:download-update', async () => {
      downloading = true;
      pendingSetup = ''; // 开新下载即作废旧包引用（防止退出时把重下中的文件装进去）
      // 立刻给界面一个 0% 的确定反馈：探测源、分卷预热期间原本要几秒才有第一个进度，
      // 用户看到的就是「点完一直 0% 没反应」。
      sendUpdate({ status: 'progress', percent: 0, speed: 0, stage: '正在连接更新源' });
      try {
        const meta = await getMeta({ force: true });
        const r = await upd.downloadUpdate({
          cacheDir,
          meta, // 复用上面 getMeta 的结果，不再重复探测更新源
          onProgress: (p) => sendUpdate({ status: 'progress', percent: p.percent, speed: p.speed, stage: '正在下载安装包' }),
          log: ulog,
        });
        pendingSetup = r.dest;
        sendUpdate({ status: 'ready', version: r.version, notes: meta.notes, date: meta.date });
        return { ok: true, via: r.via };
      } catch (e) {
        console.warn('[updater] 下载失败：', e && e.message);
        return { ok: false, error: (e && e.message) || '下载失败' };
      } finally {
        downloading = false;
      }
    });

  } catch (e) {
    console.warn('[updater] 初始化失败', e && e.message);
  }
}

function scheduleUpdateChecks() {
  if (!upd) return; // 开发态不检查
  const check = async () => {
    try {
      const meta = await upd.checkUpdate({ log: () => {} });
      checked = meta;
      // 用户决定制：发现新版只推送提醒（后台不自动下载）
      // 下载中/已就绪时不要再推 available，否则界面状态机被回退，按钮闪来闪去
      if (!downloading && !pendingSetup && upd.isNewer(meta.version, app.getVersion())) {
        sendUpdate({
          status: 'available',
          version: meta.version,
          notes: meta.notes,
          date: meta.date,
          currentVersion: app.getVersion(),
        });
      }
    } catch {
      /* 网络抖动下次再查 */
    }
  };
  setTimeout(check, 8000); // 启动 8 秒后首查，给后端留足启动时间
  setInterval(check, 6 * 60 * 60 * 1000); // 之后每 6 小时
}

// 右下角系统通知点击后要唤起本应用：注册自有协议 scodeself://，
// toast 用 activationType=protocol + launch=scodeself://wake，点击即走协议拉起实例。
// 开发态（未打包）用 process.execPath 兜底，Windows 下用当前 exe；注册失败静默，不影响主流程。
try {
  app.setAsDefaultProtocolClient('scodeself', process.execPath, isPackaged ? [] : [path.resolve(__dirname, 'main.cjs')]);
} catch (e) {
  /* 协议注册失败：通知点击退化为无响应，不影响其它功能 */
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  main();
}

function main() {
  ipcMain.handle('aivoice:app-version', () => app.getVersion());
  ipcMain.handle('aivoice:pick-folder', async () => {
    const zh = currentLang !== 'en';
    const r = await dialog.showOpenDialog(win, {
      title: zh ? '选择项目目录' : 'Choose project folder',
      buttonLabel: zh ? '选择此文件夹' : 'Select Folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled ? null : r.filePaths[0] || null;
  });
  ipcMain.handle('aivoice:pick-files', async () => {
    const zh = currentLang !== 'en';
    const owner = skydiveWin && !skydiveWin.isDestroyed() ? skydiveWin : win;
    const r = await dialog.showOpenDialog(owner, {
      title: zh ? '选择要发送或附加的文件' : 'Choose files',
      buttonLabel: zh ? '添加文件' : 'Add files',
      properties: ['openFile', 'multiSelections'],
    });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('aivoice:capture-preview', async (e, rect) => {
    const targetWin = BrowserWindow.fromWebContents(e.sender);
    if (!targetWin || targetWin.isDestroyed() || targetWin !== win) return { ok: false, error: '非法窗口来源' };
    try {
      const size = targetWin.getContentSize();
      const cw = Number(size[0]) || 0, ch = Number(size[1]) || 0;
      const x = Math.max(0, Math.round(Number(rect && rect.x) || 0));
      const y = Math.max(0, Math.round(Number(rect && rect.y) || 0));
      const w = Math.min(cw - x, Math.max(0, Math.round(Number(rect && rect.width) || 0)));
      const h = Math.min(ch - y, Math.max(0, Math.round(Number(rect && rect.height) || 0)));
      if (w < 10 || h < 10) return { ok: false, error: '截图区域不可见或过小' };
      const img = await targetWin.webContents.capturePage({ x, y, width: w, height: h });
      const scaled = img.getSize().width > 1280 ? img.resize({ width: 1280 }) : img;
      return { ok: true, dataUrl: 'data:image/jpeg;base64,' + scaled.toJPEG(85).toString('base64') };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err || '截图失败') };
    }
  });
  // Windows 下协议激活会作为「第二实例」带 URL 进来；macOS 走 open-url（下方单独监听）
  app.on('second-instance', (_event, argv) => {
    if (win) {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
    }
  });
  app.on('open-url', (e) => {
    e.preventDefault();
    if (win) {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
    }
  });
  app.on('window-all-closed', () => {
    killBackend();
    app.quit();
  });
  app.on('before-quit', () => {
    stopSkydiveFrameGuard();
    try { globalShortcut.unregisterAll(); } catch { /* ignore */ }
    killBackend();
  });
  app.whenReady().then(bootstrap);
}

/** Ctrl+Alt+Esc 全局急停：直接打本地后端 /api/cu/abort（即使渲染层卡住也能停掉鼠标键盘接管），
 *  再通知前端面板切到「已急停」状态并闪烁任务栏提醒。 */
async function triggerCuEmergencyStop(source) {
  try {
    await fetch(`http://127.0.0.1:${backendPort}/api/cu/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Access-Token': readToken() },
      body: JSON.stringify({ source: source || 'electron-hotkey' }),
    });
  } catch { /* 后端未就绪时忽略 */ }
  try {
    if (win && !win.isDestroyed()) {
      win.webContents.send('aivoice:cu-abort', { ts: Date.now() });
      win.flashFrame(true);
    }
    if (skydiveWin && !skydiveWin.isDestroyed()) {
      skydiveWin.webContents.send('aivoice:cu-abort', { ts: Date.now() });
    }
  } catch { /* ignore */ }
  closeCuMarkWindow(); // 急停时立即收掉标注层，桌面控制权彻底归还用户
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

// 进程内起 Hono（127.0.0.1 随机端口），生命周期跟主进程走，没有子进程可重启。
// AIVOICE_NODE 传给工作区工具链：语言服务器（pyright 等）可用 Electron 内置 Node 执行。
async function startBackend(p) {
  process.env.AIVOICE_NODE = process.execPath;
  global.__aivoiceNotify = (title, body) => {
    try {
      const n = new Notification({
        title: String(title || 'SCODE').slice(0, 80),
        body: String(body || '').slice(0, 400),
        icon: path.join(__dirname, '../app.ico'),
      });
      // 点击通知 = 唤起应用：没这个处理时点了只是消失（用户反馈「点弹窗没有弹我的应用」）
      n.on('click', focusMainWindow);
      n.show();
    } catch { /* 系统通知失败不影响对话 */ }
  };
  let srv;
  try {
    srv = require(tsServerEntry);
  } catch (e) {
    dialog.showErrorBox(APP_NAME, '后端加载失败：\n' + tsServerEntry + '\n\n' + ((e && e.message) || e));
    app.quit();
    return;
  }
  // persistent 长任务（本机连续跑数小时）期间阻止系统休眠，任务全部结束后释放；屏幕仍可自动关闭省电。
  if (typeof srv.setPersistentKeepAwakeHook === 'function') {
    const { powerSaveBlocker } = require('electron');
    let keepAwakeBlockerId = null;
    srv.setPersistentKeepAwakeHook((active) => {
      try {
        if (active && keepAwakeBlockerId === null) {
          keepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension');
        } else if (!active && keepAwakeBlockerId !== null) {
          if (powerSaveBlocker.isStarted(keepAwakeBlockerId)) powerSaveBlocker.stop(keepAwakeBlockerId);
          keepAwakeBlockerId = null;
        }
      } catch { /* 防休眠能力异常不影响任务 */ }
    });
    app.on('before-quit', () => {
      try {
        if (keepAwakeBlockerId !== null && powerSaveBlocker.isStarted(keepAwakeBlockerId)) {
          powerSaveBlocker.stop(keepAwakeBlockerId);
        }
      } catch { /* ignore */ }
      keepAwakeBlockerId = null;
    });
  }
  try {
    const running = await srv.startServer({
      dataDir,
      port: p,
      host: '127.0.0.1',
      desktopDist: fs.existsSync(tsDesktopDist) ? tsDesktopDist : undefined,
      webDist: fs.existsSync(path.join(tsWebDist, 'index.html')) ? tsWebDist : undefined,
      marketDir: fs.existsSync(tsMarketDir) ? tsMarketDir : undefined,
      applyProviderPreset: true,
    });
    backend = { ts: running };
  } catch (e) {
    dialog.showErrorBox(APP_NAME, '后端启动失败：\n' + ((e && e.message) || e));
    app.quit();
  }
}

function readToken() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    return (cfg.access_token || '').trim();
  } catch {
    return '';
  }
}

async function waitReady(p, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/desktop/`);
      if (r.status === 200) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function killBackend() {
  if (!backend) return;
  try {
    backend.ts.close();
  } catch {
    /* 退出阶段尽力而为 */
  }
  backend = null;
}

async function bootstrap() {
  try {
    backendPort = await findFreePort();
  } catch {
    backendPort = 18888;
  }
  startBackend(backendPort);
  if (!process.env.AIVOICE_NO_GLOBAL_HOTKEY) {
    try {
      globalShortcut.register('Control+Alt+Escape', () => { void triggerCuEmergencyStop('electron-hotkey'); });
    } catch { /* 热键被其它程序占用时由 PowerShell daemon 侧兜底 */ }
  }
  const ok = await waitReady(backendPort, 120);
  if (!ok) {
    dialog.showErrorBox(APP_NAME, '后台服务启动超时。');
    app.quit();
    return;
  }
  await createWindow();
}

async function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    title: APP_NAME,
    backgroundColor: '#181818',
    autoHideMenuBar: true,
    // 无边框化：去掉原生标题栏的图标和「AI 语音助手」文字，保留右上角原生
    // 最小化/最大化/关闭按钮（overlay），顶部 36px 由前端做拖拽区。
    // 初始颜色跟随系统深浅色，之后主题切换由前端 aivoice:theme 消息热同步。
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: nativeTheme.shouldUseDarkColors ? '#1c1c1c' : '#f7f7f7',
      symbolColor: nativeTheme.shouldUseDarkColors ? '#ececec' : '#1f1f1f',
      // 比前端顶栏（36px）矮 1px：让顶栏底部分隔线能贯穿到最右侧原生按钮区下方，
      // 否则 overlay 盖住右半截，横线看起来只画了一半。
      height: 35,
    },
    show: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  // 外站链接交给系统浏览器（对齐 pywebview 的 OPEN_EXTERNAL_LINKS_IN_BROWSER）
  const localPrefix = `http://127.0.0.1:${backendPort}`;
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url) && !url.startsWith(localPrefix)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(localPrefix)) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  // 导出（Markdown / 长图）自动落「下载」文件夹，对齐 pywebview 的 ALLOW_DOWNLOADS
  win.webContents.session.on('will-download', (e, item) => {
    const dir = app.getPath('downloads');
    const name = item.getFilename() || 'download';
    item.setSavePath(path.join(dir, name));
  });

  // 渲染验证截图：加载完成后存到数据目录（不影响正常使用）
  win.webContents.on('did-finish-load', () => {
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      win.webContents
        .capturePage()
        .then((img) => {
          try {
            fs.writeFileSync(path.join(dataDir, 'electron-shot.png'), img.toPNG());
          } catch {
            /* 验证辅助，失败无妨 */
          }
        })
        .catch(() => {});
    }, 2500);
  });

  win.on('restore', () => {
    if (!win.isMinimized()) skydiveMinimizedMain = false;
  });

  win.on('closed', () => {
    win = null;
    skydiveMinimizedMain = false;
    closeSkydiveWindow();
    closeCuMarkWindow();
  });

  const token = readToken();
  const url = `http://127.0.0.1:${backendPort}/desktop/` + (token ? `?token=${encodeURIComponent(token)}` : '');
  try {
    await win.loadURL(url);
  } catch (e) {
    // 首次加载偶尔因服务刚就绪抖动失败：重试一次，别把窗口留在白屏
    try {
      await new Promise((r) => setTimeout(r, 1200));
      await win.loadURL(url);
    } catch {
      /* 保留当前页面，用户可手动刷新 */
    }
  }
  win.show();
  scheduleUpdateChecks();
  notifyIfUpdated();
}

/** 版本更新完成提醒：上次运行版本 ≠ 当前版本 → 页面 toast「已更新到 vX.Y.Z」 */
function notifyIfUpdated() {
  const verFile = path.join(dataDir, 'app-version.txt');
  try {
    const last = fs.readFileSync(verFile, 'utf8').trim();
    if (last && last !== app.getVersion()) {
      setTimeout(() => {
        try {
          if (win && !win.isDestroyed()) {
            win.webContents.send('aivoice:update', { status: 'updated', version: app.getVersion() });
          }
        } catch {
          /* 窗口不在就算了 */
        }
      }, 1500);
    } else if (!last) {
      // 首次安装：没有任何版本记录，也欢迎一下（用户要求的「装完要有感知」）
      setTimeout(() => {
        try {
          if (win && !win.isDestroyed()) {
            win.webContents.send('aivoice:update', { status: 'welcome', version: app.getVersion() });
          }
        } catch {
          /* 窗口不在就算了 */
        }
      }, 1500);
    }
  } catch {
    /* 读不了就跳过 */
  }
  try {
    fs.writeFileSync(verFile, app.getVersion());
  } catch {}
}
