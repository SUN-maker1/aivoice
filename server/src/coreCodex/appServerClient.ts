// 官方 Codex Rust app-server 子进程管理器 + stdio JSON-RPC（JSON-RPC lite）客户端。
// 协议事实（已从 rust-v0.180.0 源码与 app-server --help 实测核对）：
//   - 启动参数：`codex.exe app-server --stdio`（等价 --listen stdio://），stdout 为逐行 JSON（JSONL）。
//   - 不带 "jsonrpc":"2.0" 字段；请求 { id, method, params }，通知 { method, params }，响应 { id, result | error }。
//   - 必须先 initialize（capabilities 里 experimentalApi、requestAttestation 为必填布尔），再发 initialized 通知。
//   - 服务端会主动发反向请求（id + method 同时存在），如 item/commandExecution/requestApproval；必须回 { id, result }，否则轮次永久挂起。

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { createRequire } from 'node:module'
import type { Cfg } from '../config.js'

export type NotificationHandler = (method: string, params: Cfg) => void
export type ServerRequestResponder = {
  resolve: (result: unknown) => void
  reject: (error: { code: number; message: string }) => void
}
export type ServerRequestHandler = (method: string, params: Cfg, responder: ServerRequestResponder) => void

export interface CodexAppServerOptions {
  binaryPath?: string
  /** 隔离的 CODEX_HOME（避免污染用户本机 ~/.codex 配置）；默认 <cwd>/.codex-home 或系统临时目录外不自动建，调用方建议显式传 */
  codexHome?: string
  cwd?: string
  env?: Record<string, string>
  /** 透传给 codex app-server 的额外 CLI 参数（例如 ['-c', 'model_provider="aivoice"']） */
  extraArgs?: string[]
  onNotification?: NotificationHandler
  onServerRequest?: ServerRequestHandler
  onExit?: (code: number | null, signal: string | null) => void
  clientName?: string
  clientVersion?: string
  initializeTimeoutMs?: number
}

interface PendingReq {
  resolve: (v: any) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

/** 按优先级探测官方 codex 二进制路径（显式参数 > AIVOICE_CODEX_BIN > npm @openai/codex-win32-x64 vendor 目录 > 本机 D 盘开发目录兜底） */
export function findCodexBinary(explicit?: string): string {
  const candidates: string[] = []
  const direct = String(explicit || '').trim() || String(process.env.AIVOICE_CODEX_BIN || '').trim()
  if (direct) candidates.push(direct)

  const isWin = process.platform === 'win32'
  const exeName = isWin ? 'codex.exe' : 'codex'
  const triple = isWin
    ? (process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc')
    : process.platform === 'darwin'
      ? (process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin')
      : (process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl')
  const pkgName = isWin
    ? (process.arch === 'arm64' ? '@openai/codex-win32-arm64' : '@openai/codex-win32-x64')
    : process.platform === 'darwin'
      ? (process.arch === 'arm64' ? '@openai/codex-darwin-arm64' : '@openai/codex-darwin-x64')
      : (process.arch === 'arm64' ? '@openai/codex-linux-arm64' : '@openai/codex-linux-x64')

  // 标准 npm 包路径解析（生产 Electron 打包后 require.resolve 指向 asar.unpacked/node_modules）
  try {
    const req = createRequire(import.meta.url)
    const pkgJson = req.resolve(`${pkgName}/package.json`)
    candidates.push(join(dirname(pkgJson), 'vendor', triple, 'bin', exeName))
    candidates.push(join(dirname(pkgJson), 'node_modules', pkgName, 'vendor', triple, 'bin', exeName))
  } catch { /* 本地未装 npm codex 包 */ }

  // 开发机 D 盘隔离安装目录（我们当前下载官方二进制的目录；仅存在时采用，不写死进运行时必需路径）
  if (isWin) {
    candidates.push(`D:\\aivoice-codex\\npm-codex\\node_modules\\${pkgName}\\vendor\\${triple}\\bin\\${exeName}`)
  }

  for (const p of candidates) {
    if (p && existsSync(p)) return p
  }
  return ''
}

export class CodexAppServerClient {
  private opts: CodexAppServerOptions
  private child: ChildProcessWithoutNullStreams | null = null
  private decoder = new TextDecoder('utf-8')
  private stdoutBuf = ''
  private pending = new Map<string, PendingReq>()
  private nextId = 1
  private closed = false
  private started = false
  private stderrTail: string[] = []

  constructor(opts: CodexAppServerOptions = {}) {
    this.opts = opts || {}
  }

  static findBinary(explicit?: string): string {
    return findCodexBinary(explicit)
  }

  isRunning(): boolean {
    return !!this.child && this.child.exitCode === null && !this.child.killed
  }

  getStderrTail(): string[] {
    return [...this.stderrTail]
  }

  async start(): Promise<void> {
    if (this.started && this.isRunning()) return
    const bin = findCodexBinary(this.opts.binaryPath)
    if (!bin) throw new Error('找不到官方 codex 二进制（请安装 @openai/codex 或设置环境变量 AIVOICE_CODEX_BIN）')
    this.closed = false
    this.stdoutBuf = ''
    this.decoder = new TextDecoder('utf-8')

    const args = ['app-server', '--stdio', ...(this.opts.extraArgs || [])]
    const env: Record<string, any> = { ...process.env, ...(this.opts.env || {}) }
    if (this.opts.codexHome) {
      mkdirSync(this.opts.codexHome, { recursive: true })
      env.CODEX_HOME = this.opts.codexHome
    }

    const child = spawn(bin, args, {
      cwd: this.opts.cwd || this.opts.codexHome || undefined,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    child.stderr.on('data', (d: Buffer) => {
      // 必须持续消费 stderr 防管道缓冲写满死锁；仅保留尾部若干行用于诊断
      const s = d.toString('utf8')
      for (const line of s.split(/\r?\n/)) {
        if (!line.trim()) continue
        this.stderrTail.push(line.slice(0, 300))
        if (this.stderrTail.length > 40) this.stderrTail.shift()
      }
    })
    child.stdout.on('data', (d: Buffer) => this.onStdoutBytes(d))
    child.on('error', (err) => {
      const e = new Error(`codex app-server 进程启动失败: ${err.message}`)
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(e) }
      this.pending.clear()
    })
    child.on('exit', (code, signal) => {
      this.started = false
      const err = new Error(`codex app-server 进程退出 (code=${code}, signal=${signal})`)
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(err) }
      this.pending.clear()
      this.opts.onExit?.(code, signal)
    })

    const initParams = {
      clientInfo: {
        name: this.opts.clientName || 'aivoice',
        title: 'AIVoice',
        version: this.opts.clientVersion || '1.2.56',
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
      },
    }
    await this.request('initialize', initParams, this.opts.initializeTimeoutMs || 30_000)
    this.notify('initialized')
    this.started = true
  }

  private onStdoutBytes(d: Buffer) {
    this.stdoutBuf += this.decoder.decode(d, { stream: true })
    let idx: number
    while ((idx = this.stdoutBuf.indexOf('\n')) >= 0) {
      const line = this.stdoutBuf.slice(0, idx).trim()
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1)
      if (!line) continue
      let msg: Cfg | null = null
      try { msg = JSON.parse(line.replace(/^\uFEFF/, '')) } catch { continue }
      if (!msg || typeof msg !== 'object') continue
      this.handleMessage(msg)
    }
  }

  private handleMessage(msg: Cfg) {
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0
    const hasId = msg.id !== undefined && msg.id !== null

    if (hasMethod && hasId) {
      // 服务端发起的反向请求（审批 / 用户输入 / elicitation 等）
      const reqId = msg.id
      const responder: ServerRequestResponder = {
        resolve: (result) => this.writeRaw({ id: reqId, result }),
        reject: (error) => this.writeRaw({ id: reqId, error }),
      }
      if (this.opts.onServerRequest) {
        try {
          this.opts.onServerRequest(msg.method, msg.params || {}, responder)
        } catch (e: any) {
          responder.reject({ code: -32603, message: String(e?.message || e) })
        }
        return
      }
      // 无处理器时绝不挂起 Codex：审批类默认拒绝，其余回方法不支持
      if (/requestApproval|applyPatchApproval|execCommandApproval/i.test(msg.method)) {
        responder.resolve({ decision: 'decline' })
      } else {
        responder.reject({ code: -32601, message: `Client does not handle ${msg.method}` })
      }
      return
    }

    if (!hasMethod && hasId) {
      const key = String(msg.id)
      const p = this.pending.get(key)
      if (!p) return
      this.pending.delete(key)
      clearTimeout(p.timer)
      if (msg.error) {
        const em = String(msg.error.message || JSON.stringify(msg.error))
        const err: any = new Error(`Codex RPC error (${msg.error.code}): ${em}`)
        err.rpcCode = msg.error.code
        err.rpcData = msg.error.data
        p.reject(err)
      } else {
        p.resolve(msg.result)
      }
      return
    }

    if (hasMethod && !hasId) {
      if (this.opts.onNotification) {
        try { this.opts.onNotification(msg.method, msg.params || {}) } catch { /* 监听器异常不影响 RPC 主通道 */ }
      }
    }
  }

  private writeRaw(obj: Cfg): void {
    const child = this.child
    if (!child || !child.stdin.writable) return
    try { child.stdin.write(JSON.stringify(obj) + '\n', 'utf8') } catch { /* 进程已退出 */ }
  }

  notify(method: string, params?: Cfg): void {
    const msg: Cfg = params !== undefined ? { method, params } : { method }
    this.writeRaw(msg)
  }

  request<T = any>(method: string, params?: Cfg, timeoutMs = 120_000): Promise<T> {
    if (!this.isRunning()) return Promise.reject(new Error('codex app-server 未在运行'))
    const id = this.nextId++
    const msg: Cfg = { id, method, ...(params !== undefined ? { params } : {}) }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id))
        reject(new Error(`codex RPC 超时: ${method}（${Math.round(timeoutMs / 1000)}s）`))
      }, timeoutMs)
      this.pending.set(String(id), { resolve, reject, timer })
      this.writeRaw(msg)
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const child = this.child
    this.child = null
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error('codex app-server client closed'))
    }
    this.pending.clear()
    if (!child) return
    try { child.stdin.end() } catch { /* ignore */ }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) { resolve(); return }
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        resolve()
      }, 1500)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }
}
