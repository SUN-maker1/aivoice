// 两种用法（A 方案）：
//   createApp —— 库形式，返回 Hono app（Electron 进程内模式，随主进程生命周期）
//   startServer —— 独立服务模式，监听 0.0.0.0（手机端等外部客户端用）
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { Hono } from 'hono'
import { serve, getRequestListener } from '@hono/node-server'
import type { ServerType } from '@hono/node-server'
import { createNodeWebSocket } from '@hono/node-ws'
import type { Server } from 'node:http'
import { createAuthMiddleware } from './auth.js'
import { createConfigStore, resolveDataDir, type ConfigStore } from './config.js'
import { randomBytes } from 'node:crypto'
import { initCuLatency } from './lib/tools/cuLatency.js'
import { setAuxUsageLogger } from './lib/llm/auxUsageLog.js'
import { estimateCost } from './llm.js'
import { registerRoutes } from './routes.js'
import { registerWorkbuddyRoutes } from './routes/workbuddy.js'
import { registerOpencodeRoutes } from './routes/opencode.js'
import { registerZcodeRoutes } from './routes/zcode.js'
import { registerQuworkRoutes } from './routes/quwork.js'
import { setWorkbuddyRelayPort } from './lib/llm/workbuddyRelay.js'
import { setOpencodeRelayPort } from './lib/llm/opencodeRelay.js'
import { setZcodeRelayPort } from './lib/llm/zcodeRelay.js'
import { registerFeishuBotRoutes, startFeishuBot, stopFeishuBot } from './lib/integrations/feishuBot.js'
import { applyProvidersPreset } from './lib/llm/providerPreset.js'
import { registerChatRoutes } from './chat.js'
import { registerCodexGatewayRoutes, newGatewayInternalToken } from './coreCodex/responsesGateway.js'
import { registerCodexLegacyBridge } from './coreCodex/legacyRustBridge.js'
import { registerCodexInternalMcp } from './coreCodex/internalMcp.js'
import { setProtectedDataDir } from './tools.js'
export { setPersistentKeepAwakeHook } from './chat.js'
import { registerOfficeRoutes } from './routes/office.js'
import { registerPublicRoutes, registerWebFallback } from './routes/public.js'
import { SessionStore } from './store.js'
import { configure as configurePermissions } from './lib/agent/permissions.js'
import { configureWsBackup } from './lib/tools/wsbackup.js'
import { loadConfig, saveConfig } from './config.js'
import { startJobLoop } from './lib/integrations/jobs.js'
import { createFileWatchService, type FileWatchService } from './lib/integrations/fileWatcher.js'
import { scheduleMemoryPipeline } from './lib/agent/memoryPipeline.js'
import { prewarmComputerUse, setCuFreeMode, shutdownComputerUseDaemon } from './lib/tools/computerUse.js'

const WRITE_TOOL_NAMES = [
  'ws_write_file', 'ws_edit_file', 'apply_patch', 'ws_replace_in_files', 'ws_notebook_edit', 'ws_run_command',
  'ws_git', 'ws_worktree', 'ws_team', 'ws_send', 'ws_fork', 'ws_compact', 'save_memory', 'manage_reminders',
]

export interface ServerOptions {
  dataDir?: string
  port?: number // 0 = 随机端口（Electron 模式）；默认 8080（服务模式）
  host?: string
  tunnelState?: { running: boolean }
  httpsState?: { running: boolean }
  /** 桌面端前端产物目录（含 index.html）；提供后由本服务托管 /desktop/ */
  desktopDist?: string
  /** 手机端前端产物目录（含 index.html）；提供后由本服务托管 /（扫码/手机网页） */
  webDist?: string
  /** 插件市场本地索引目录（含 index.json）；在线索引拉不到时兜底 */
  marketDir?: string
  /** 生产启动时按内置 providers-preset 对齐运营商列表（保留本地已有 api_key）；测试默认关闭 */
  applyProviderPreset?: boolean
  /** 仅离线测试注入钩子（生产调用方不传） */
  _testHooks?: { captureCuDualFrame?: () => Promise<any>; createCodexClient?: (opts: any) => any }
}

export interface AppBundle {
  app: Hono
  store: ConfigStore
  dataDir: string
  sessions: SessionStore
  officeRuntime?: { dispose: () => void }
  codexBridge?: { dispose: () => Promise<void> }
  fileWatcher: FileWatchService
  cuWarmTimer?: NodeJS.Timeout | null
  /** 仅供后端内部（Electron 主进程/测试）拉起 Codex 时读取本地 Responses 网关地址与内存随机 token；不经任何 HTTP 接口暴露 */
  getCodexGatewayInfo: () => { baseUrl: string; token: string }
  /** 仅供后端内部/离线测试读取内置 MCP 内存 token；绝不写入 config.json 或经任何 HTTP 接口暴露 */
  getCodexMcpInfo: () => { token: string }
  /** 实际绑定的端口；Electron 随机端口模式下，端口确定后调用方要回填，server_info 才准确 */
  setBoundPort: (p: number) => void
  /** 把 WebSocket 升级事件接上 HTTP server（startServer 内部已调用；自管 server 时需要自己调） */
  injectWS: (server: Server) => void
}

export function createApp(opts: ServerOptions = {}): AppBundle {
  const dataDir = resolveDataDir(opts.dataDir)
  const store = createConfigStore(dataDir)
  // 首次运行/数据目录重置：缺 access_token 就生成并写回。原逻辑只在 cli.ts 独立模式做，
  // Electron 进程内模式（安装版/桌面调试）漏了 → config.json 里 token 为空时前端
  // /api/local-bootstrap 拿到空口令，syncToServer 直接 return，/api/sync 永不执行，
  // 会话只活在前端内存里——「桌面调试每次退出对话就没了」的根因。下沉到这里两种模式都覆盖。
  try {
    const bootCfg = loadConfig(store)
    if (!(bootCfg.access_token || '').trim()) {
      bootCfg.access_token = randomBytes(16).toString('hex')
      saveConfig(store, bootCfg)
      console.log('[aivoice-server] 首次运行：已生成访问口令（手机端首次打开要输入；「手机连接」扫码可免输）')
    }
  } catch { /* 生成失败不阻塞启动：本机回环请求仍免口令可用 */ }
  configurePermissions(() => loadConfig(store), WRITE_TOOL_NAMES)
  setCuFreeMode(!!loadConfig(store).cu_free_mode)
  const sessions = new SessionStore(dataDir)
  configureWsBackup(dataDir)
  setProtectedDataDir(dataDir)
  initCuLatency(dataDir)
  setAuxUsageLogger((entry) => {
    try {
      const e = { ...entry }
      if (e.cost == null && (Number(e.prompt) > 0 || Number(e.completion) > 0)) {
        const [c] = estimateCost(loadConfig(store), String(e.model || ''), Number(e.prompt) || 0, Number(e.completion) || 0, Number(e.cached) || 0)
        e.cost = c
      }
      sessions.logUsage(e)
    } catch {
      /* ignore */
    }
  })
  const holder = { port: opts.port ?? 8080 }
  setWorkbuddyRelayPort(holder.port)
  setOpencodeRelayPort(holder.port)
  setZcodeRelayPort(holder.port)
  const app = new Hono()
  const ws = createNodeWebSocket({ app })
  app.use('*', createAuthMiddleware(store))
  const fileWatcher = createFileWatchService({ store, sessions, dataDir })
  registerWorkbuddyRoutes(app, store)
  registerOpencodeRoutes(app, store)
  registerZcodeRoutes(app, store)
  registerQuworkRoutes(app, store)
  registerRoutes(app, store, {
    get port() {
      return holder.port
    },
    tunnelState: opts.tunnelState,
    httpsState: opts.httpsState,
    desktopDist: opts.desktopDist,
    marketDir: opts.marketDir,
    ws,
    sessions,
    fileWatch: fileWatcher,
  })
  const codexGatewayToken = newGatewayInternalToken()
  const codexMcpToken = newGatewayInternalToken()
  registerCodexGatewayRoutes(app, { store, sessions, internalToken: codexGatewayToken })
  // Codex 引擎桥必须注册在 chat.ts 路由之前（app.use 精确中间件；默认 legacy 直接 next() 零影响）
  const codexBridge = registerCodexLegacyBridge(app, {
    store,
    sessions,
    dataDir,
    ...(opts._testHooks?.createCodexClient ? { createClient: opts._testHooks.createCodexClient } : {}),
    getCodexGatewayInfo: () => ({ baseUrl: `http://127.0.0.1:${holder.port}/internal/codex/v1`, token: codexGatewayToken }),
    mcpInternalToken: codexMcpToken,
  })
  registerCodexInternalMcp(app, {
    internalToken: codexMcpToken,
    store,
    sessions,
    dataDir,
    resolveTask: (meta) => codexBridge.resolveMcpTask(meta),
  })
  registerChatRoutes(app, { cfg: store, sessions, ...(opts._testHooks?.captureCuDualFrame ? { _testCaptureCuDualFrame: opts._testHooks.captureCuDualFrame } : {}) })
  registerFeishuBotRoutes(app, store, () => holder.port)
  const officeRuntime = registerOfficeRoutes(app, { cfg: store, sessions })
  scheduleMemoryPipeline(store, sessions)
  // 后台预热 Computer Use 常驻 PowerShell（仅 Windows），首次桌面操控零冷启动
  let cuWarmTimer: NodeJS.Timeout | null = null
  if (process.platform === 'win32') {
    cuWarmTimer = setTimeout(() => prewarmComputerUse(), 1500)
    cuWarmTimer.unref?.()
  }
  // 公开路由（扫码文件页 /f/、分享页 /s/）——不走口令，注册在常规资源路由之后
  registerPublicRoutes(app, { store, sessions })
  // 手机端静态资源 + SPA 兜底，必须最后注册（不能盖住上面所有路由）
  if (opts.webDist) registerWebFallback(app, opts.webDist)
  return {
    app,
    store,
    sessions,
    officeRuntime,
    codexBridge,
    fileWatcher,
    dataDir,
    cuWarmTimer,
    getCodexGatewayInfo: () => ({ baseUrl: `http://127.0.0.1:${holder.port}/internal/codex/v1`, token: codexGatewayToken }),
    getCodexMcpInfo: () => ({ token: codexMcpToken }),
    setBoundPort: (p: number) => { holder.port = p; setWorkbuddyRelayPort(p); setOpencodeRelayPort(p); setZcodeRelayPort(p) },
    injectWS: (server: Server) => ws.injectWebSocket(server),
  }
}

export interface RunningServer extends AppBundle {
  port: number
  host: string
  close: () => Promise<void>
}

export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const bundle = createApp(opts)
  const host = opts.host || '0.0.0.0'
  const server: ServerType = await new Promise((resolveListen) => {
    const s = serve({ fetch: bundle.app.fetch, hostname: host, port: opts.port ?? 8080 }, () => {
      resolveListen(s)
    })
  })
  const address = server.address()
  const boundPort = typeof address === 'object' && address ? address.port : (opts.port ?? 8080)
  bundle.setBoundPort(boundPort)
  // 飞书 bot 默认关闭；仅当 config.feishu_bot.enabled=true 时才动态载入 SDK 并建长连接
  void startFeishuBot(bundle.store, boundPort)
  if (opts.applyProviderPreset) {
    try {
      applyProvidersPreset(bundle.store)
    } catch (e: any) {
      console.warn('[aivoice-server] 运营商预设对齐跳过：', e?.message || e)
    }
  }
  bundle.injectWS(server as unknown as Server)
  // 自动化任务调度（每 20s 扫一遍，到点推送 iPhone）——长驻模式才跑
  startJobLoop(bundle.store, bundle.sessions)

  // 后台预热 PDF 渲染栈（unpdf/pdfjs + @napi-rs/canvas 首次加载约 900ms）：
  // 不阻塞启动，用户首次上传扫描件时已就绪，避免首帧把上传响应拖到 1 秒。
  void import('./lib/tools/pdfScan.js').then((m) => m.warmupPdfRender()).catch(() => {})

  // 附加监听（隧道回源 HTTP + 本地 HTTPS）必须放在公共入口：
  // 独立服务模式（cli.cjs）和 Electron 进程内模式（SCODE.exe / 桌面调试的 server.cjs）
  // 都走这里。之前只在 cli.ts 里起，桌面版开了 Sakura 隧道后扫码就报
  // `dial tcp 127.0.0.1:8443: actively refused`。
  const extra: Server[] = []
  const used = new Set<number>([boundPort])
  const listenExtra = (srv: Server, port: number, label: string, scheme: 'http' | 'https') => {
    if (port <= 0 || used.has(port)) return
    used.add(port)
    // WS 升级也要接到附加端口，否则公网语音/实时识别能打开页面却连不上 WebSocket
    bundle.injectWS(srv)
    // 端口被占（比如同时开了独立服务和桌面版）不能让 listen 的异步 error 把进程崩掉
    srv.on('error', (err: NodeJS.ErrnoException) => {
      console.warn(`[aivoice-server] ${label} 监听失败（${port}）：${err?.message || err}`)
    })
    srv.listen(port, '0.0.0.0', () => {
      console.log(`[aivoice-server] ${label} 监听 ${scheme}://0.0.0.0:${port}`)
    })
    extra.push(srv)
  }

  const cfg = loadConfig(bundle.store)
  const tnPort = Number(cfg.tunnel_port || 0)
  if (tnPort > 0) {
    listenExtra(http.createServer(getRequestListener(bundle.app.fetch)), tnPort, '隧道回源', 'http')
  }
  const hsPort = Number(cfg.https_port || 0)
  if (hsPort > 0) {
    const certFile = join(bundle.dataDir, 'certs', 'cert.pem')
    const keyFile = join(bundle.dataDir, 'certs', 'key.pem')
    if (existsSync(certFile) && existsSync(keyFile)) {
      listenExtra(
        https.createServer(
          { cert: readFileSync(certFile, 'utf8'), key: readFileSync(keyFile, 'utf8') },
          getRequestListener(bundle.app.fetch),
        ),
        hsPort,
        '本地 HTTPS',
        'https',
      )
    } else {
      console.warn('[aivoice-server] 没有本地证书（certs/cert.pem + key.pem），HTTPS 监听跳过')
    }
  }

  return {
    ...bundle,
    port: boundPort,
    host,
    close: () =>
      new Promise((resolveClose) => {
        if (bundle.cuWarmTimer) { clearTimeout(bundle.cuWarmTimer); bundle.cuWarmTimer = null }
        try { shutdownComputerUseDaemon() } catch { /* ignore */ }
        try { stopFeishuBot() } catch { /* ignore */ }
        try { void bundle.codexBridge?.dispose().catch(() => {}) } catch { /* ignore */ }
        try { bundle.officeRuntime?.dispose() } catch { /* ignore */ }
        try { bundle.fileWatcher.dispose() } catch { /* ignore */ }
        // 先掐活连接（keep-alive 空闲 socket 会让 Windows 下进程退出时触发 libuv 断言崩溃：
        // !(handle->flags & UV_HANDLE_CLOSING)）
        ;(server as any).closeAllConnections?.()
        server.close(() => {
          Promise.all([
            ...extra.map(
              (s) =>
                new Promise<void>((resolveOne) => {
                  if (!s.listening) return resolveOne()
                  s.close(() => resolveOne())
                }),
            ),
            bundle.codexBridge ? bundle.codexBridge.dispose().catch(() => {}) : Promise.resolve(),
          ]).then(() => resolveClose())
        })
      }),
  }
}
