/**
 * AI 语音助手 · Electron 壳
 *
 * 与 pywebview 版（desktop.py）等价的行为：
 *   单实例锁 → 拉起后端（PyInstaller 产物，--no-window 只跑服务，数据目录 %APPDATA%\AIVoice）
 *   → 随机空闲端口（不再固定 8080，避免与 prod.bat / 手机端服务打架）
 *   → 轮询 /desktop/ 就绪 → 读 config.json 里的访问口令 → 开窗加载 /desktop/?token=xxx
 *   外部链接交给系统浏览器；导出自动落「下载」文件夹；关窗 = 后端随之退出。
 */

const { spawn, execFile, spawnSync } = require('child_process');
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

const { app, BrowserWindow, shell, dialog, ipcMain, nativeTheme } = require('electron');

const APP_NAME = 'SCODE';

// 打包后后端在 resources\backend；开发态直接用 ../dist-exe/AI语音助手
const isPackaged = app.isPackaged;
const resourcesBase = isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'dist-exe');
const backendDir = path.join(resourcesBase, isPackaged ? 'backend' : 'AI语音助手');
const backendExe = path.join(backendDir, 'AI语音助手.exe');
const dataDir = path.join(app.getPath('appData'), 'AIVoice');

// ---------------- localStorage 跨端口持久化 ----------------
// 后端每次启动用随机空闲端口，而 localStorage 按「协议+主机+端口」隔离：
// 端口一变，上次的 localStorage 就是空的——主题、音效、搜索模式等本机偏好每次重启全丢。
// 这里把快照落到数据目录：preload 启动时同步取回注入（早于页面脚本），
// 页面运行期间由 preload 轮询变更回写（contextIsolation 下无法 monkey-patch 页面的 localStorage）。
const lsFile = path.join(dataDir, 'desktop-localstorage.json');
ipcMain.on('aivoice:ls-load', (e) => {
  try {
    e.returnValue = JSON.parse(fs.readFileSync(lsFile, 'utf8'));
  } catch {
    e.returnValue = {};
  }
});
ipcMain.on('aivoice:ls-save', (_e, obj) => {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(lsFile, JSON.stringify(obj || {}));
  } catch {
    /* 写不进去不影响使用，下次再存 */
  }
});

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
            ? { color: '#0d0d0d', symbolColor: '#ececec' }
            : { color: '#f7f7f7', symbolColor: '#1f1f1f' },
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
              sendUpdate({ status: 'ready', version: saved.version });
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

    ipcMain.handle('aivoice:app-version', () => app.getVersion());
    // 原生目录选择器：新建项目「点击添加可读写文件夹」直接弹系统浏览窗口（不再用内置目录 UI）
    ipcMain.handle('aivoice:pick-folder', async () => {
      const r = await dialog.showOpenDialog(win, {
        title: '选择项目目录',
        buttonLabel: '选择此文件夹',
        properties: ['openDirectory', 'createDirectory'],
      });
      return r.canceled ? null : r.filePaths[0] || null;
    });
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
          meta, // 复用上面 getMeta 的结果，不再重复探测更新源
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
  // 把 Electron 自带的 node 路径传给后端：LSP 语言服务器（pyright 等）是 JS，
  // 换电脑没装 Node 时用这个执行打包内的 pyright，保证语义分析离线可用。
  const backendEnv = { ...process.env, AIVOICE_NODE: process.execPath };
  backend = spawn(backendExe, ['--no-window', '--port', String(p)], {
    cwd: backendDir,
    windowsHide: true,
    env: backendEnv,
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
    backgroundColor: '#121212',
    autoHideMenuBar: true,
    // 无边框化：去掉原生标题栏的图标和「AI 语音助手」文字，保留右上角原生
    // 最小化/最大化/关闭按钮（overlay），顶部 36px 由前端做拖拽区。
    // 初始颜色跟随系统深浅色，之后主题切换由前端 aivoice:theme 消息热同步。
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: nativeTheme.shouldUseDarkColors ? '#0d0d0d' : '#f7f7f7',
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
