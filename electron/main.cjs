/**
 * AI 语音助手 · Electron 壳
 *
 * 与 pywebview 版（desktop.py）等价的行为：
 *   单实例锁 → 拉起后端（PyInstaller 产物，--no-window 只跑服务，数据目录 %APPDATA%\AIVoice）
 *   → 随机空闲端口（不再固定 8080，避免与 prod.bat / 手机端服务打架）
 *   → 轮询 /desktop/ 就绪 → 读 config.json 里的访问口令 → 开窗加载 /desktop/?token=xxx
 *   外部链接交给系统浏览器；导出自动落「下载」文件夹；关窗 = 后端随之退出。
 */

const { app, BrowserWindow, shell, dialog, ipcMain, nativeTheme } = require('electron');
const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');

const APP_NAME = 'AI 语音助手';

// 打包后后端在 resources\backend；开发态直接用 ../dist-exe/AI语音助手
const isPackaged = app.isPackaged;
const resourcesBase = isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'dist-exe');
const backendDir = path.join(resourcesBase, isPackaged ? 'backend' : 'AI语音助手');
const backendExe = path.join(backendDir, 'AI语音助手.exe');
const dataDir = path.join(app.getPath('appData'), 'AIVoice');

let win = null;
let backend = null;
let backendPort = 0;
let backendRestarts = 0;
let quitting = false;

// 页面主题切换 → 原生标题栏跟随（nativeTheme 驱动 Windows 标题栏深/浅色）
ipcMain.on('aivoice:theme', (_e, mode) => {
  if (mode === 'dark' || mode === 'light') {
    nativeTheme.themeSource = mode;
    // 无边框模式的 overlay 按钮底色同步主题（配合前端 --tbh 顶部拖拽条）
    try {
      if (win && !win.isDestroyed() && win.setTitleBarOverlay) {
        win.setTitleBarOverlay(
          mode === 'dark'
            ? { color: '#1e1e1e', symbolColor: '#ececec' }
            : { color: '#ffffff', symbolColor: '#1f1f1f' },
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
        if (saved && saved.version === checked.version) {
          try {
            const sha = await upd.sha512File(saved.dest);
            if (sha === saved.sha512) {
              pendingSetup = saved.dest;
              sendUpdate({ status: 'ready', version: saved.version });
            } else {
              fs.rmSync(saved.dest, { force: true });
              fs.rmSync(savedMetaPath, { force: true });
            }
          } catch {
            /* 校验不了就当没有，走正常下载 */
          }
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

    // ---- 安装：等 3 秒让本进程完全退出 → NSIS 静默安装（/S）→ 自动拉起新版应用 ----
    // NSIS 会记住上次的安装目录，装完从旧 exe 同目录拉起的就是新版
    const installPending = () => {
      if (installing) return;
      installing = true;
      try {
        if (pendingSetup && fs.existsSync(pendingSetup)) {
          const appDir = path.dirname(process.execPath);
          const appName = path.basename(process.execPath);
          const bat = path.join(cacheDir, 'install-update.cmd');
          fs.writeFileSync(
            bat,
            `@echo off\r\ntimeout /t 3 /nobreak >nul\r\nstart "" "${pendingSetup}" /S\r\ntimeout /t 2 /nobreak >nul\r\nstart "" "${path.join(appDir, appName)}"\r\n`,
          );
          spawn(bat, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        }
      } catch {
        /* 起不动安装器就只退出，用户下次手动开还是旧版（少见） */
      }
      pendingSetup = ''; // 一次性：装完（或装失败）都不再用同一个包自动重装
      app.quit();
    };
    ipcMain.on('aivoice:install-update', installPending);
    app.on('before-quit', () => {
      // 下载中退出 = 打断下载：绝不把半新半旧的预分配文件装进去（上次卡住的根因）
      if (!downloading && pendingSetup && fs.existsSync(pendingSetup)) installPending();
    });

    ipcMain.handle('aivoice:app-version', () => app.getVersion());
    ipcMain.handle('aivoice:check-update', async () => {
      // Gitee / GitHub 双源，失败自动重试 3 次（网络抖动是常态）
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let lastErr = '';
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // 手动检查强制刷新：后台快照再新也不能代替用户这一次点击
          return { version: (await getMeta({ force: true })).version };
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
          onProgress: (p) => sendUpdate({ status: 'progress', percent: p.percent, speed: p.speed, stage: '正在下载安装包' }),
          log: ulog,
        });
        pendingSetup = r.dest;
        sendUpdate({ status: 'ready', version: r.version });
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
        sendUpdate({ status: 'available', version: meta.version });
      }
    } catch {
      /* 网络抖动下次再查 */
    }
  };
  setTimeout(check, 8000); // 启动 8 秒后首查，给后端留足启动时间
  setInterval(check, 6 * 60 * 60 * 1000); // 之后每 6 小时
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  main();
}

function main() {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.on('window-all-closed', () => {
    quitting = true;
    killBackend();
    app.quit();
  });
  app.on('before-quit', () => {
    quitting = true;
    killBackend();
  });
  app.whenReady().then(bootstrap);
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

function startBackend(p) {
  backend = spawn(backendExe, ['--no-window', '--port', String(p)], {
    cwd: backendDir,
    windowsHide: true,
    stdio: 'ignore', // desktop.py 检测到 stdout 为 None 会把日志落到 %APPDATA%\AIVoice\desktop.log
  });
  backend.on('exit', () => {
    backend = null;
    if (quitting) return;
    if (backendRestarts < 3) {
      backendRestarts += 1;
      setTimeout(() => startBackend(p), 1500);
    } else if (win) {
      dialog.showErrorBox(
        APP_NAME,
        '后台服务多次异常退出，应用将关闭。\n日志：%APPDATA%\\AIVoice\\desktop.log',
      );
      app.quit();
    }
  });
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
  if (!backend || !backend.pid) return;
  try {
    execFile('taskkill', ['/PID', String(backend.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } catch {
    /* 退出阶段尽力而为 */
  }
  backend = null;
}

async function bootstrap() {
  if (!fs.existsSync(backendExe)) {
    dialog.showErrorBox(APP_NAME, '找不到后台服务：\n' + backendExe);
    app.quit();
    return;
  }
  try {
    backendPort = await findFreePort();
  } catch {
    backendPort = 18888;
  }
  startBackend(backendPort);
  const ok = await waitReady(backendPort, 120);
  if (!ok) {
    dialog.showErrorBox(
      APP_NAME,
      '后台服务启动超时。\n日志：%APPDATA%\\AIVoice\\desktop.log',
    );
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
    backgroundColor: '#1e1e1e',
    autoHideMenuBar: true,
    // 无边框化：去掉原生标题栏的图标和「AI 语音助手」文字，保留右上角原生
    // 最小化/最大化/关闭按钮（overlay），顶部 36px 由前端做拖拽区。
    // 初始颜色跟随系统深浅色，之后主题切换由前端 aivoice:theme 消息热同步。
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
      symbolColor: nativeTheme.shouldUseDarkColors ? '#ececec' : '#1f1f1f',
      height: 36,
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

  win.on('closed', () => {
    win = null;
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
