// LSP 语义能力（对齐 ios/lspclient.py）：跳定义 / 找引用 / 类型诊断。
// Node 生态里 pyright / typescript-language-server 本身就是 Node 程序，翻译后更自然。
// 注意：依赖目标机器的 language server 二进制；不可用时上层工具按 Python 同款逻辑降级到 grep。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, extname } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const SERVERS: Record<string, string[][]> = {
  python: [
    ['pyright-langserver', '--stdio'],
    ['pylsp'],
    ['npx', '-y', '-p', 'pyright@1.1.390', 'pyright-langserver', '--stdio'],
  ],
  typescript: [['typescript-language-server', '--stdio'], ['npx', '-y', 'typescript-language-server@5.0.3', '--stdio']],
  javascript: [['typescript-language-server', '--stdio'], ['npx', '-y', 'typescript-language-server@5.0.3', '--stdio']],
  go: [['gopls']],
  rust: [['rust-analyzer']],
}
const EXT_LANG: Record<string, string> = {
  '.py': 'python', '.pyi': 'python',
  '.ts': 'typescript', '.tsx': 'typescript',
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.go': 'go', '.rs': 'rust',
}
const LANG_ID: Record<string, string> = { python: 'python', typescript: 'typescript', javascript: 'javascript', go: 'go', rust: 'rust' }
const IDLE_TTL = 300_000

export const langOf = (path: string): string => EXT_LANG[extname(path || '').toLowerCase()] || ''
export function toUri(path: string): string {
  try { return pathToFileURL(resolve(path)).href } catch { return 'file:///' + String(path).replace(/\\/g, '/').replace(/^\/+/, '') }
}
export function fromUri(uri: string): string {
  if (!String(uri || '').startsWith('file:')) return uri
  try { return fileURLToPath(uri) } catch { return decodeURIComponent(uri.slice(5)) }
}

function resolveExe(name: string): string | null {
  if (process.env.AIVOICE_NODE && name === 'node') return process.env.AIVOICE_NODE
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf-8', windowsHide: true })
  const first = (probe.stdout || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean)
  return first || null
}

class LspServer {
  proc: ReturnType<typeof spawn> | null = null
  private id = 0
  private pending = new Map<number, { resolve: (v: any) => void; timer: NodeJS.Timeout }>()
  private diagnostics = new Map<string, any[]>()
  private buf = Buffer.alloc(0)
  private lastUsed = Date.now()
  private failed = false
  constructor(public root: string, public lang: string, public cmd: string[]) {}

  async start(): Promise<boolean> {
    if (this.proc && !this.failed) return true
    if (this.failed) return false
    try {
      const [bin, ...args] = this.cmd
      const proc = spawn(bin!, args, { cwd: this.root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      this.proc = proc
      proc.stdout!.on('data', (chunk: Buffer) => this.read(chunk))
      proc.on('error', () => { this.failed = true })
      proc.on('exit', () => { this.flushPending(null) })
      const init = await this.request('initialize', {
        processId: process.pid, rootUri: toUri(this.root),
        capabilities: { textDocument: { publishDiagnostics: { relatedInformation: false } } },
        workspaceFolders: [{ uri: toUri(this.root), name: this.root.split(/[\\/]/).pop() }],
      }, 20000)
      if (init == null) { await this.stop(); return false }
      await this.notify('initialized', {})
      return true
    } catch { this.failed = true; await this.stop(); return false }
  }

  private read(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk])
    while (true) {
      const headerEnd = this.buf.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const header = this.buf.subarray(0, headerEnd).toString('utf-8')
      const lm = header.match(/Content-Length:\s*(\d+)/i)
      if (!lm) { this.buf = this.buf.subarray(headerEnd + 4); continue }
      const len = parseInt(lm[1] || '0', 10)
      const start = headerEnd + 4
      if (this.buf.length < start + len) return
      const body = this.buf.subarray(start, start + len).toString('utf-8')
      this.buf = this.buf.subarray(start + len)
      let msg: any
      try { msg = JSON.parse(body) } catch { continue }
      const mid = msg?.id
      if (typeof mid === 'number') {
        const p = this.pending.get(mid)
        if (p) { clearTimeout(p.timer); this.pending.delete(mid); p.resolve(msg) }
        continue
      }
      if (msg?.method === 'textDocument/publishDiagnostics') {
        this.diagnostics.set(String(msg.params?.uri || ''), msg.params?.diagnostics || [])
      }
    }
  }
  private flushPending(v: any): void {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.resolve(v) }
    this.pending.clear()
  }
  private send(obj: any): boolean {
    if (!this.proc?.stdin) return false
    const payload = JSON.stringify(obj)
    const raw = `Content-Length: ${Buffer.byteLength(payload, 'utf-8')}\r\n\r\n${payload}`
    try { this.proc.stdin.write(raw, 'utf-8'); return true } catch { return false }
  }
  request(method: string, params: any, timeoutMs = 15000): Promise<any> {
    if (!this.proc || this.proc.exitCode != null) return Promise.resolve(null)
    this.lastUsed = Date.now()
    const mid = ++this.id
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => { this.pending.delete(mid); resolvePromise(null) }, timeoutMs)
      this.pending.set(mid, { resolve: (msg) => resolvePromise(msg?.error ? null : (msg?.result ?? null)), timer })
      if (!this.send({ jsonrpc: '2.0', id: mid, method, params })) {
        clearTimeout(timer); this.pending.delete(mid); resolvePromise(null)
      }
    })
  }
  async notify(method: string, params: any): Promise<void> {
    this.send({ jsonrpc: '2.0', method, params })
    if (method === 'initialized') await new Promise((r) => setTimeout(r, 50))
  }
  async openFile(absPath: string): Promise<void> {
    const uri = toUri(absPath)
    let text = ''
    try { text = readFileSync(absPath, 'utf-8') } catch { /* 忽略 */ }
    await this.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: LANG_ID[this.lang] || 'plaintext', version: 1, text },
    })
    await new Promise((r) => setTimeout(r, 350))
  }
  diagnosticsOf(absPath: string): any[] { this.lastUsed = Date.now(); return this.diagnostics.get(toUri(absPath)) || [] }
  idle(): boolean { return Date.now() - this.lastUsed > IDLE_TTL }
  async stop(): Promise<void> {
    this.flushPending(null)
    const proc = this.proc
    this.proc = null
    if (proc && proc.exitCode == null) {
      try { proc.kill() } catch { /* 忽略 */ }
    }
  }
}

class LspManager {
  private servers = new Map<string, LspServer>()
  private dead = new Set<string>()
  async get(root: string, lang: string): Promise<LspServer | null> {
    const key = `${resolve(root)}\u0001${lang}`
    if (this.dead.has(key)) return null
    let srv = this.servers.get(key)
    if (srv?.idle()) { await srv.stop(); srv = undefined }
    if (!srv) {
      const cmd = this.pickCmd(lang)
      if (!cmd) { this.dead.add(key); return null }
      srv = new LspServer(resolve(root), lang, cmd)
      this.servers.set(key, srv)
    }
    if (await srv.start()) return srv
    this.dead.add(key)
    this.servers.delete(key)
    return null
  }
  private pickCmd(lang: string): string[] | null {
    for (const cmd of SERVERS[lang] || []) {
      const resolved = resolveExe(cmd[0]!)
      if (resolved) return [resolved, ...cmd.slice(1)]
    }
    return null
  }
  async cleanup(): Promise<void> {
    for (const s of this.servers.values()) await s.stop()
    this.servers.clear()
  }
}
const manager = new LspManager()

function locations(result: any): { path: string; line: number; character: number }[] {
  const items = Array.isArray(result) ? result : (result ? [result] : [])
  const out: { path: string; line: number; character: number }[] = []
  const seen = new Set<string>()
  for (const it of items) {
    if (!it || typeof it !== 'object') continue
    const start = it.range?.start || {}
    const line = Number(start.line ?? -1)
    const char = Number(start.character ?? 0)
    if (line < 0) continue
    const path = fromUri(String(it.uri || ''))
    const k = `${path}\u0001${line}\u0001${char}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ path, line: line + 1, character: char + 1 })
  }
  return out
}

export async function definition(root: string, relPath: string, line: number, character: number): Promise<any | null> {
  const lang = langOf(relPath)
  if (!lang) return null
  const srv = await manager.get(root, lang)
  if (!srv) return null
  const target = resolve(root, relPath)
  if (!existsSync(target)) return null
  await srv.openFile(target)
  const result = await srv.request('textDocument/definition', {
    textDocument: { uri: toUri(target) },
    position: { line: Math.max(0, line - 1), character: Math.max(0, character - 1) },
  })
  const locs = locations(result)
  return locs.length ? { locations: locs, server: srv.cmd[0] } : null
}
export async function references(root: string, relPath: string, line: number, character: number, includeDeclaration = false): Promise<any | null> {
  const lang = langOf(relPath)
  if (!lang) return null
  const srv = await manager.get(root, lang)
  if (!srv) return null
  const target = resolve(root, relPath)
  if (!existsSync(target)) return null
  await srv.openFile(target)
  const result = await srv.request('textDocument/references', {
    textDocument: { uri: toUri(target) },
    position: { line: Math.max(0, line - 1), character: Math.max(0, character - 1) },
    context: { includeDeclaration: !!includeDeclaration },
  })
  const locs = locations(result)
  return locs.length ? { locations: locs, server: srv.cmd[0] } : null
}
function pyrightItems(data: any): any[] {
  return (data?.generalDiagnostics || []).filter((d: any) => d && typeof d === 'object').map((d: any) => {
    const start = d.range?.start || {}
    const sev = String(d.severity || 'warning').toLowerCase()
    const item: any = {
      severity: sev === 'error' ? 1 : 2,
      message: String(d.message || '').slice(0, 600),
      line: Math.trunc(Number(start.line ?? 0)) + 1,
      character: Math.trunc(Number(start.character ?? 0)) + 1,
      code: String(d.rule || d.code || '').slice(0, 80),
    }
    if (d.file) item.file = resolve(String(d.file))
    return item
  })
}
function pyrightCmd(targets: string[]): string[] | null {
  const npx = resolveExe('npx')
  if (!npx) return null
  return [npx, '-y', '-p', 'pyright@1.1.390', 'pyright', '--outputjson', ...targets]
}
export async function diagnostics(root: string, relPath: string): Promise<any | null> {
  const lang = langOf(relPath)
  if (!lang) return null
  const target = resolve(root, relPath)
  if (!existsSync(target)) return null
  if (lang === 'python') {
    const cmd = pyrightCmd([target])
    if (!cmd) return null
    try {
      const stdout = await new Promise<string>((resolveOut, reject) => {
        const spawnArgs = cmd.slice(1).map((a) => process.platform === 'win32' && /\s/.test(a) ? `"${a.replace(/^"|"$/g, '')}"` : a)
        const p = spawn(cmd[0]!, spawnArgs, { cwd: root, windowsHide: true, shell: process.platform === 'win32' })
        let buf = '', err = ''
        const timer = setTimeout(() => {
          try {
            if (p.pid && process.platform === 'win32') spawn('taskkill', ['/T', '/F', '/PID', String(p.pid)], { windowsHide: true }).on('error', () => {})
            else p.kill()
          } catch { /* ignore */ }
          reject(new Error('pyright timeout'))
        }, 60_000)
        p.stdout.on('data', (d) => { buf = (buf + String(d)).slice(0, 16 * 1024 * 1024) })
        p.stderr.on('data', (d) => { err = (err + String(d)).slice(0, 8000) })
        p.on('error', (e) => { clearTimeout(timer); reject(e) })
        p.on('close', () => { clearTimeout(timer); resolveOut(buf || err) })
      })
      return { diagnostics: pyrightItems(JSON.parse(stdout || '{}')), server: 'pyright' }
    } catch { return null }
  }
  const srv = await manager.get(root, lang)
  if (!srv) return null
  await srv.openFile(target)
  const out = srv.diagnosticsOf(target).filter((d) => d && typeof d === 'object').map((d) => {
    const start = d.range?.start || {}
    return {
      severity: Number(d.severity || 3),
      message: String(d.message || '').slice(0, 600),
      line: Math.trunc(Number(start.line ?? 0)) + 1,
      character: Math.trunc(Number(start.character ?? 0)) + 1,
      code: String(d.code || '').slice(0, 80),
    }
  })
  return { diagnostics: out, server: srv.cmd[0] }
}
export async function cleanupLsp(): Promise<void> { await manager.cleanup() }
