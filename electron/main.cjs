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

// ---------------- 自动更新（electron-updater，feed = 公开仓库 aivoice-releases） ----------------
// 仅打包态启用；后台静默下载，退出应用时自动安装，前端经 aivoice:update 事件收提示
let autoUpdater = null;
if (isPackaged) {
  try {
    autoUpdater = require('electron-updater').autoUpdater;
    // 用户决定制：发现新版只提醒，是否下载、何时安装都由用户在「版本更新」面板操作
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.setFeedURL({ provider: 'github', owner: 'SUN-maker1', repo: 'aivoice-releases' });

    // ---- 下载源回退链：GitHub 直连慢/失败时自动切国内可达的加速镜像 ----
    const MIRRORS = [
      'https://gh-proxy.com/https://github.com/SUN-maker1/aivoice-releases/releases/download',
      'https://ghfast.top/https://github.com/SUN-maker1/aivoice-releases/releases/download',
    ];
    let preferredMirror = ''; // 会话内记住上次成功的镜像，下次优先用
    let lastKnownVersion = ''; // 检查更新成功后记录，镜像 URL 需要它拼版本目录
    let chainBusy = false; // 回退链尝试期间，抑制 error 事件的重复 toast

    const sendUpdate = (payload) => {
      try {
        if (win && !win.isDestroyed()) win.webContents.send('aivoice:update', payload);
      } catch {
        /* 窗口不在就算了 */
      }
    };
    autoUpdater.on('update-available', (i) => sendUpdate({ status: 'available', version: i.version }));
    autoUpdater.on('download-progress', (p) =>
      sendUpdate({ status: 'progress', percent: Math.round(p.percent || 0) }),
    );
    autoUpdater.on('update-downloaded', (i) => sendUpdate({ status: 'ready', version: i.version }));
    autoUpdater.on('error', (e) => {
      console.warn('[updater]', e && e.message);
      // 回退链自己会消化错误（逐个换源重试），只有链外失败才打扰用户
      if (!chainBusy) sendUpdate({ status: 'error', message: (e && e.message) || '未知错误' });
    });

    ipcMain.on('aivoice:install-update', () => {
      try {
        autoUpdater.quitAndInstall(false, true); // 立即退出安装并重启应用
      } catch {
        /* 已在卸载流程时忽略 */
      }
    });
    ipcMain.handle('aivoice:download-update', async () => {
      // 下载源顺序：上次成功的镜像（若有）→ GitHub 直连 → 其余镜像，逐个回退
      const sources = [];
      if (preferredMirror) sources.push(preferredMirror);
      sources.push(null); // null = GitHub 直连
      for (const m of MIRRORS) if (m !== preferredMirror) sources.push(m);
      let lastErr = '';
      chainBusy = true;
      try {
        for (const mirror of sources) {
          try {
            if (mirror) {
              if (!lastKnownVersion) throw new Error('还没有版本信息，先点「检查更新」');
              autoUpdater.setFeedURL({ provider: 'generic', url: `${mirror}/v${lastKnownVersion}` });
              sendUpdate({ status: 'mirror', mirror });
            } else {
              autoUpdater.setFeedURL({ provider: 'github', owner: 'SUN-maker1', repo: 'aivoice-releases' });
            }
            await autoUpdater.downloadUpdate();
            if (mirror) preferredMirror = mirror;
            return { ok: true, via: mirror || 'github' };
          } catch (e) {
            lastErr = (e && e.message) || String(e);
            console.warn('[updater] 下载失败 via', mirror || 'github', '：', lastErr);
            sendUpdate({ status: 'mirror-fail', mirror: mirror || 'github' });
          }
        }
        return { ok: false, error: lastErr || '全部下载源都失败了' };
      } finally {
        chainBusy = false;
      }
    });
    ipcMain.handle('aivoice:app-version', () => app.getVersion());
    ipcMain.handle('aivoice:check-update', async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let lastErr = '';
      // 网络抖动是常态（国内连 GitHub 尤其）：失败自动重试 3 次，间隔递增
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await autoUpdater.checkForUpdates();
          if (r && r.updateInfo) lastKnownVersion = r.updateInfo.version;
          return r && r.updateInfo ? { version: r.updateInfo.version } : null;
        } catch (e) {
          lastErr = (e && e.message) || String(e);
          console.warn('[updater] check 失败，第', attempt + 1, '次：', lastErr);
          if (attempt < 2) await wait(1500 * (attempt + 1));
        }
      }
      return { error: lastErr || '检查失败' };
    });

    // ---- 轻量界面更新：只替换桌面 UI（几 MB 的 desktop-dist.zip），后端不动时秒级完成 ----
    const https = require('https');
    const AdmZip = require('adm-zip');
    const GH_LATEST_API = 'https://api.github.com/repos/SUN-maker1/aivoice-releases/releases/latest';
    const ZIP_DL = 'https://github.com/SUN-maker1/aivoice-releases/releases/latest/download/desktop-dist.zip';
    const ZIP_DL_MIRROR = 'https://gh-proxy.com/https://github.com/SUN-maker1/aivoice-releases/releases/latest/download/desktop-dist.zip';
    const ZIP_DL_GHNET = 'https://ghproxy.net/https://github.com/SUN-maker1/aivoice-releases/releases/latest/download/desktop-dist.zip';
    const overlayDir = path.join(dataDir, 'desktop-overlay');
    const overlayVerFile = path.join(dataDir, 'desktop-overlay-version.txt');

    function httpsGetText(url, timeoutMs = 10000) {
      return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'aivoice-updater', Accept: 'application/vnd.github+json' }, timeout: timeoutMs }, (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error('HTTP ' + res.statusCode));
            return;
          }
          let s = '';
          res.on('data', (c) => (s += c));
          res.on('end', () => resolve(s));
        });
        req.on('timeout', () => req.destroy(new Error('请求超时')));
        req.on('error', reject);
      });
    }

    function httpsDownload(url, dest, timeoutMs = 120000) {
      return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'aivoice-updater' }, timeout: timeoutMs }, (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error('HTTP ' + res.statusCode));
            return;
          }
          const out = fs.createWriteStream(dest);
          res.pipe(out);
          out.on('finish', () => out.close(() => resolve(dest)));
          out.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('下载超时')));
        req.on('error', reject);
      });
    }

    async function liteCheck() {
      const j = JSON.parse(await httpsGetText(GH_LATEST_API));
      const tag = (j.tag_name || '').replace(/^v/, '');
      const assets = (j.assets || []).map((a) => a.name);
      let overlayVer = '';
      try {
        overlayVer = fs.readFileSync(overlayVerFile, 'utf8').trim();
      } catch {
        /* 没装过界面更新包 */
      }
      return { latestTag: tag, overlayVer, hasZip: assets.includes('desktop-dist.zip'), appVersion: app.getVersion() };
    }

    // 多源竞速下载：同时向所有源请求，谁先完整下完用谁（小文件最优解）
    function raceDownload(urlList, dest) {
      const attempts = urlList.map((url, i) => ({ url, dest: `${dest}.src${i}`, req: null }));
      return new Promise((resolve, reject) => {
        let settled = false;
        let pending = attempts.length;
        const finish = (err, winner) => {
          if (settled) return;
          settled = true;
          for (const a of attempts) {
            try {
              if (a.req) a.req.destroy();
            } catch {}
            if (a.dest !== winner) {
              try {
                fs.rmSync(a.dest, { force: true });
              } catch {}
            }
          }
          if (err) reject(new Error(err));
          else resolve(winner);
        };
        for (const a of attempts) {
          const req = https.get(a.url, { headers: { 'User-Agent': 'aivoice-updater' }, timeout: 60000 }, (res) => {
            if (res.statusCode !== 200) {
              res.resume();
              pending -= 1;
              if (!settled && pending <= 0) finish('全部下载源失败（HTTP 非 200）');
              return;
            }
            const out = fs.createWriteStream(a.dest);
            res.pipe(out);
            out.on('finish', () => finish(null, a.dest));
            out.on('error', () => {
              pending -= 1;
              if (!settled && pending <= 0) finish('写入失败');
            });
          });
          req.on('timeout', () => {
            try {
              req.destroy(new Error('超时'));
            } catch {}
          });
          req.on('error', () => {
            pending -= 1;
            if (!settled && pending <= 0) finish('全部下载源连接失败');
          });
          a.req = req;
        }
      });
    }

    async function liteUpdate() {
      const info = await liteCheck();
      if (!info.hasZip) throw new Error('最新版本没有界面更新包');
      if (info.latestTag === info.overlayVer) return { ok: true, unchanged: true, version: info.latestTag };
      const zipPath = path.join(dataDir, 'desktop-dist.zip');
      // 三源竞速：gh-proxy 镜像 + GitHub 直连 + ghproxy.net 同时下载，最快的赢
      const winner = await raceDownload([ZIP_DL_MIRROR, ZIP_DL, ZIP_DL_GHNET], zipPath);
      const tmp = overlayDir + '.new';
      try {
        if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
        new AdmZip(winner).extractAllTo(tmp, true);
        if (!fs.existsSync(path.join(tmp, 'index.html'))) throw new Error('更新包内容异常');
        try {
          fs.rmSync(overlayDir, { recursive: true, force: true });
        } catch {
          /* 旧目录不存在 */
        }
        fs.renameSync(tmp, overlayDir);
        fs.writeFileSync(overlayVerFile, info.latestTag);
        // 后端带新界面目录重启，窗口重载
        process.env.AIVOICE_DESKTOP_DIR = overlayDir;
        sendUpdate({ status: 'ui-restarting', version: info.latestTag });
        killBackend();
        startBackend(backendPort);
        const ok = await waitReady(backendPort, 60);
        try {
          if (win && !win.isDestroyed()) {
            const token = readToken();
            await win.loadURL(`http://127.0.0.1:${backendPort}/desktop/` + (token ? `?token=${encodeURIComponent(token)}` : ''));
          }
        } catch {
          /* 重载失败用户手动刷新即可 */
        }
        try {
          fs.rmSync(winner, { force: true });
        } catch {}
        return { ok: ok, version: info.latestTag };
      } catch (e) {
        try {
          fs.rmSync(tmp, { recursive: true, force: true });
        } catch {}
        throw e;
      }
    }

    ipcMain.handle('aivoice:lite-check', () => liteCheck().catch((e) => ({ error: e && e.message })));
    ipcMain.handle('aivoice:lite-update', () =>
      liteUpdate().catch((e) => ({ ok: false, error: (e && e.message) || '界面更新失败' })),
    );
  } catch (e) {
    console.warn('[updater] 初始化失败', e && e.message);
  }
}

function scheduleUpdateChecks() {
  if (!autoUpdater) return; // 开发态不检查
  const check = () => {
    try {
      autoUpdater.checkForUpdates();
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
