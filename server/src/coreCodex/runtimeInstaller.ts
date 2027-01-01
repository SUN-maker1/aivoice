// 官方 Codex Rust 运行时按需下载与原子安装器。
// 设计背景（为什么不塞进 NSIS extraResources）：
//   官方 vendor/x86_64-pc-windows-msvc/ 未压缩约 480MB（codex.exe 单文件 394MB），打进 NSIS 会把安装包从 ~78MB 撑到 250MB+，
//   直接突破 Gitee 单附件 100MB 限制并拖垮 electron-updater 增量更新。因此安装包零增长，首次启用时按需下载到 dataDir/codex_runtime/。
// 安全与可靠性红线：
//   1. 锁定官方版本 0.180.0（win32-x64 包版本 0.180.0-win32-x64），SHA512 integrity 与 npmjs 官方源比对一致后硬编码在本文件。
//      无论走 npmmirror CDN 还是 npmjs 官方源，下载包 SHA512 必须与硬编码值字节级相等，否则拒绝解压（防镜像篡改/投毒）。
//   2. 流式写盘（不把上百 MB 塞进内存 Buffer），流式计算 SHA512；解压前检查所有 tar 条目无绝对路径/盘符/../穿越，
//      解压后检查无符号链接（防 symlink 逃逸）、package.json 版本号精确匹配、关键文件齐全、codex.exe --version 冒烟通过。
//   3. 原子目录替换（同盘 rename），失败自动回滚旧目录，绝不留半残运行时覆盖可用版本；清理临时 tgz 与 staging 目录。
//   4. 磁盘空间预检（默认至少剩余 1.5GB）与 single-flight 并发去重（同 dataDir 并发请求复用同一个安装 Promise）。

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

export const CODEX_RUNTIME_VERSION = '0.180.0'
export const CODEX_RUNTIME_WIN_PKG_VERSION = '0.180.0-win32-x64'
export const CODEX_WIN32_X64_SHA512_INTEGRITY = 'sha512-d2lvL89PG2IqUOoF66EeGOUP9swhXcXDrjcEUqf0oEwa6jUWbGGpi6pnZWugr4UsqsHNcPgMlA5JnHINRH6g0Q=='
export const DEFAULT_CODEX_RUNTIME_URLS = [
  `https://registry.npmmirror.com/@openai/codex/-/codex-${CODEX_RUNTIME_WIN_PKG_VERSION}.tgz`,
  `https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_RUNTIME_WIN_PKG_VERSION}.tgz`,
]

export interface CodexRuntimeProgress {
  phase: 'idle' | 'downloading' | 'verifying' | 'extracting' | 'ready' | 'error'
  receivedBytes: number
  totalBytes: number
  percent: number
  message: string
  error: string
  startedAt: number
  updatedAt: number
}

export interface RuntimeInstallOptions {
  dataDir: string
  urls?: string[]
  expectedIntegrity?: string
  expectedPkgVersion?: string
  minBinaryBytes?: number
  minFreeBytes?: number
  smokeTest?: boolean
  /** 生产默认 false：只要全局 findCodexBinary 已能找到可用二进制就不重复下载 */
  forceDownload?: boolean
  binaryPathOverride?: string
}

const progressByDir = new Map<string, CodexRuntimeProgress>()
const inflightByDir = new Map<string, Promise<{ ok: true; alreadyInstalled: boolean; binaryPath: string; runtime: CodexRuntimeProgress }>>()

function currentTriple(): string {
  if (process.platform === 'win32') return process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'
  return process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl'
}

export function runtimeBinaryPathIn(dataDir: string): string {
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex'
  return join(resolve(dataDir), 'codex_runtime', 'vendor', currentTriple(), 'bin', exe)
}

/** 仅检查目标 dataDir 下已安装的运行时二进制（要求存在且 >1MB 或测试阈值，不探测其他目录）。 */
export function installedRuntimeBinary(dataDir: string, minBytes = 1_000_000): string {
  const p = runtimeBinaryPathIn(dataDir)
  try {
    if (!existsSync(p)) return ''
    const st = statSync(p)
    return st.isFile() && st.size >= Math.max(1, minBytes) ? p : ''
  } catch {
    return ''
  }
}

export function getCodexRuntimeState(dataDir: string): CodexRuntimeProgress {
  const key = resolve(dataDir || '')
  const cur = progressByDir.get(key)
  if (cur) return { ...cur }
  const installed = dataDir ? installedRuntimeBinary(dataDir) : ''
  return {
    phase: installed ? 'ready' : 'idle',
    receivedBytes: 0,
    totalBytes: 0,
    percent: installed ? 100 : 0,
    message: installed ? '运行时未在本数据目录安装（或已就绪）' : '',
    error: '',
    startedAt: 0,
    updatedAt: Date.now(),
  }
}

function setState(dataDir: string, patch: Partial<CodexRuntimeProgress>): CodexRuntimeProgress {
  const key = resolve(dataDir)
  const prev = progressByDir.get(key) || {
    phase: 'idle' as const, receivedBytes: 0, totalBytes: 0, percent: 0, message: '', error: '', startedAt: Date.now(), updatedAt: Date.now(),
  }
  const next: CodexRuntimeProgress = { ...prev, ...patch, updatedAt: Date.now() }
  progressByDir.set(key, next)
  return next
}

/** 检查目标目录所在磁盘剩余空间是否 ≥ minBytes（statfsSync；沿父目录向上找已存在祖先）。 */
export function checkDiskFreeSpace(targetDir: string, minBytes: number): { ok: boolean; freeBytes: number; message: string } {
  let dir = resolve(targetDir || '.')
  while (!existsSync(dir)) {
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  try {
    const st = statfsSync(dir)
    const free = Number(st.bavail) * Number(st.bsize)
    if (Number.isFinite(free) && minBytes > 0 && free < minBytes) {
      const freeGb = (free / 1073741824).toFixed(1)
      const needGb = (minBytes / 1073741824).toFixed(1)
      return { ok: false, freeBytes: free, message: `磁盘剩余空间不足（剩余 ${freeGb} GB，安装 Codex 运行时至少需要 ${needGb} GB 可用空间），请清理磁盘或设置 AIVOICE_CODEX_BIN 指向其他盘` }
    }
    return { ok: true, freeBytes: free, message: '' }
  } catch {
    // statfs 不可用时不阻断安装（下载失败会如实报错）
    return { ok: true, freeBytes: 0, message: '' }
  }
}

export function sha512IntegrityOfBuffer(buf: Buffer | Uint8Array): string {
  return 'sha512-' + createHash('sha512').update(buf).digest('base64')
}

async function sha512IntegrityOfFile(filePath: string): Promise<string> {
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer)
  return 'sha512-' + hash.digest('base64')
}

function findSystemTar(): string {
  if (process.platform === 'win32') {
    const sysTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    if (existsSync(sysTar)) return sysTar // 优先用 Windows 原生 bsdtar，避开 PATH 中 Git GNU tar 的盘符/参数差异
  }
  return 'tar'
}

function runProcess(file: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) { try { child.kill() } catch { /* ignore */ } }
    }, timeoutMs)
    timer.unref?.()
    child.stdout.on('data', (d: Buffer) => { if (out.length < 65536) out += d.toString('utf8') })
    child.stderr.on('data', (d: Buffer) => { if (err.length < 65536) err += d.toString('utf8') })
    child.on('error', (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectP(e)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveP({ code: code ?? 1, stdout: out, stderr: err })
    })
  })
}

/** 校验 tar 条目路径安全（防绝对路径、Windows 盘符、../ 目录穿越；仅允许 package/ 下内容）。 */
export function assertSafeTarEntries(entries: string[]): void {
  if (!entries.length) throw new Error('tar 包为空')
  for (const raw of entries) {
    const p = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!p || p.endsWith('/')) continue // 目录条目
    if (p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.split('/').includes('..')) {
      throw new Error(`tar 包含非法路径条目：${raw.slice(0, 120)}`)
    }
    if (p !== 'package' && !p.startsWith('package/')) {
      throw new Error(`tar 包含非预期根目录条目：${raw.slice(0, 120)}`)
    }
  }
}

function assertNoSymlinks(dir: string): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = lstatSync(p)
    if (st.isSymbolicLink()) throw new Error(`运行时目录包含不允许的符号链接：${p}`)
    if (st.isDirectory()) assertNoSymlinks(p)
  }
}

async function downloadToFile(url: string, filePath: string, dataDir: string, timeoutMs = 600_000): Promise<number> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('下载超时')), timeoutMs)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'AIVoice/1.2' }, redirect: 'follow', signal: ac.signal })
    if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}`)
    const total = Number(res.headers.get('content-length')) || 0
    setState(dataDir, { phase: 'downloading', receivedBytes: 0, totalBytes: total, percent: 0, message: '正在下载官方 Codex 运行时…', error: '' })
    const out = createWriteStream(filePath, { flags: 'w' })
    let received = 0
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        if (ac.signal.aborted) throw new Error('下载已中止')
        received += chunk.byteLength
        if (!out.write(Buffer.from(chunk))) {
          await new Promise<void>((r) => out.once('drain', () => r()))
        }
        const pct = total > 0 ? Math.min(99, Math.floor((received * 100) / total)) : 0
        setState(dataDir, { phase: 'downloading', receivedBytes: received, totalBytes: total, percent: pct })
      }
    } finally {
      await new Promise<void>((r) => out.end(() => r()))
    }
    return received
  } finally {
    clearTimeout(timer)
  }
}

async function installFromOneUrl(
  url: string,
  opts: RuntimeInstallOptions & { expectedIntegrity: string; expectedPkgVersion: string; minBinaryBytes: number },
  triple: string,
  workBase: string,
): Promise<string> {
  const tag = randomBytes(5).toString('hex')
  const tgzPath = join(workBase, `dl-${tag}.tgz`)
  const stagingDir = join(workBase, `stage-${tag}`)
  const runtimeRoot = join(resolve(opts.dataDir), 'codex_runtime')
  const nextRoot = join(workBase, `next-${tag}`)
  const backupRoot = join(workBase, `old-${tag}`)
  let movedOld = false
  let movedNext = false

  try {
    await downloadToFile(url, tgzPath, opts.dataDir)

    setState(opts.dataDir, { phase: 'verifying', percent: 99, message: '正在校验官方 SHA512 完整性…' })
    const actualIntegrity = await sha512IntegrityOfFile(tgzPath)
    if (actualIntegrity !== opts.expectedIntegrity) {
      throw new Error(`SHA512 完整性校验失败（期望 ${opts.expectedIntegrity.slice(0, 18)}…，实际 ${actualIntegrity.slice(0, 18)}…），已拒绝安装`)
    }

    setState(opts.dataDir, { phase: 'extracting', message: '正在安全解压并验证运行时…' })
    mkdirSync(stagingDir, { recursive: true })
    const tarBin = findSystemTar()
    const listRes = await runProcess(tarBin, ['-tzf', tgzPath], 60_000)
    if (listRes.code !== 0) throw new Error(`tar 列表读取失败：${listRes.stderr.slice(0, 300)}`)
    assertSafeTarEntries(listRes.stdout.split(/\r?\n/).filter(Boolean))

    const extractArgs = process.platform === 'win32'
      ? ['-xzf', tgzPath, '-C', stagingDir]
      : ['-xzf', tgzPath, '-C', stagingDir, '--no-same-owner']
    const extRes = await runProcess(tarBin, extractArgs, 180_000)
    if (extRes.code !== 0) throw new Error(`tar 解压失败：${extRes.stderr.slice(0, 300)}`)

    const pkgDir = join(stagingDir, 'package')
    const pkgJsonPath = join(pkgDir, 'package.json')
    if (!existsSync(pkgJsonPath)) throw new Error('解压包缺少 package/package.json')
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    if (pkgJson.version !== opts.expectedPkgVersion) {
      throw new Error(`包版本不符（期望 ${opts.expectedPkgVersion}，实际 ${pkgJson.version}）`)
    }

    const extractedVendorRoot = join(pkgDir, 'vendor')
    const extractedTripleDir = join(extractedVendorRoot, triple)
    assertNoSymlinks(extractedTripleDir)
    const exeName = process.platform === 'win32' ? 'codex.exe' : 'codex'
    const extractedBin = join(extractedTripleDir, 'bin', exeName)
    if (!existsSync(extractedBin) || statSync(extractedBin).size < opts.minBinaryBytes) {
      throw new Error('解压后缺少有效的 codex 主程序文件')
    }
    if (!existsSync(join(extractedTripleDir, 'codex-package.json'))) {
      throw new Error('解压后缺少 codex-package.json 清单文件')
    }

    if (opts.smokeTest !== false) {
      const smoke = await runProcess(extractedBin, ['--version'], 15_000)
      if (smoke.code !== 0 || !smoke.stdout.includes(opts.expectedPkgVersion.split('-')[0]!)) {
        throw new Error(`codex --version 冒烟验证未通过：${(smoke.stdout + smoke.stderr).slice(0, 200)}`)
      }
    }

    // 原子替换：next 准备就绪后，旧目录改名备份，next 改名就位；失败则恢复旧目录。
    // 目录层级严格对齐 <dataDir>/codex_runtime/vendor/<triple>/bin/codex.exe（package/vendor 整棵移入 nextRoot/vendor，保留 <triple> 子目录！）
    mkdirSync(nextRoot, { recursive: true })
    renameSync(extractedVendorRoot, join(nextRoot, 'vendor'))
    writeFileSync(join(nextRoot, 'install-info.json'), JSON.stringify({
      version: opts.expectedPkgVersion, integrity: opts.expectedIntegrity, installedAt: new Date().toISOString(), source: url,
    }, null, 2), 'utf8')

    mkdirSync(resolve(opts.dataDir), { recursive: true })
    if (existsSync(runtimeRoot)) {
      renameSync(runtimeRoot, backupRoot)
      movedOld = true
    }
    renameSync(nextRoot, runtimeRoot)
    movedNext = true

    // 安装成功：清理备份目录（若旧 codex.exe 仍在运行导致 Windows 占用，稍后 best-effort 清理，不阻断）
    if (movedOld && existsSync(backupRoot)) {
      try { rmSync(backupRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }) } catch { /* ignore */ }
    }
    return runtimeBinaryPathIn(opts.dataDir)
  } finally {
    // 回滚与现场清理（若失败且已移动旧目录，恢复旧目录）
    if (!movedNext && movedOld && existsSync(backupRoot) && !existsSync(runtimeRoot)) {
      try { renameSync(backupRoot, runtimeRoot) } catch { /* ignore */ }
    }
    try { rmSync(tgzPath, { force: true, maxRetries: 3, retryDelay: 300 }) } catch { /* ignore */ }
    try { rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }) } catch { /* ignore */ }
    try { if (existsSync(nextRoot)) rmSync(nextRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

/** 幂等安装/复用官方 Codex 运行时（single-flight：同一 dataDir 并发调用共享同一个 Promise）。 */
export function ensureCodexRuntimeInstalled(opts: RuntimeInstallOptions): Promise<{ ok: true; alreadyInstalled: boolean; binaryPath: string; runtime: CodexRuntimeProgress }> {
  const dataDir = resolve(opts.dataDir)
  const key = dataDir
  const running = inflightByDir.get(key)
  if (running) return running

  const task = (async () => {
    if (!opts.forceDownload) {
      const localInstalled = installedRuntimeBinary(dataDir, opts.minBinaryBytes ?? 1_000_000)
      if (localInstalled) {
        const st = setState(dataDir, { phase: 'ready', percent: 100, message: 'Codex 运行时本机已就绪', error: '' })
        return { ok: true as const, alreadyInstalled: true, binaryPath: localInstalled, runtime: st }
      }
    }

    if (process.platform !== 'win32' || process.arch !== 'x64') {
      const msg = `当前系统 ${process.platform}/${process.arch} 未配置内置自动安装包，请手动下载官方 Codex 并设置环境变量 AIVOICE_CODEX_BIN 指向可执行文件路径`
      setState(dataDir, { phase: 'error', error: msg, message: msg })
      throw new Error(msg)
    }

    const disk = checkDiskFreeSpace(dataDir, opts.minFreeBytes ?? 1_500_000_000)
    if (!disk.ok) {
      setState(dataDir, { phase: 'error', error: disk.message, message: disk.message })
      throw new Error(disk.message)
    }

    setState(dataDir, { phase: 'downloading', receivedBytes: 0, totalBytes: 0, percent: 0, message: '准备下载官方 Codex 运行时…', error: '', startedAt: Date.now() })

    const merged = {
      ...opts,
      dataDir,
      expectedIntegrity: opts.expectedIntegrity || CODEX_WIN32_X64_SHA512_INTEGRITY,
      expectedPkgVersion: opts.expectedPkgVersion || CODEX_RUNTIME_WIN_PKG_VERSION,
      minBinaryBytes: opts.minBinaryBytes ?? 1_000_000,
    }
    const urls = (opts.urls && opts.urls.length ? opts.urls : DEFAULT_CODEX_RUNTIME_URLS).filter(Boolean)
    const workBase = join(dataDir, '.codex_runtime_work')
    mkdirSync(workBase, { recursive: true })

    const errs: string[] = []
    try {
      for (const url of urls) {
        try {
          const bin = await installFromOneUrl(url, merged, currentTriple(), workBase)
          const st = setState(dataDir, { phase: 'ready', percent: 100, message: `Codex 运行时 ${CODEX_RUNTIME_VERSION} 安装完成`, error: '' })
          return { ok: true as const, alreadyInstalled: false, binaryPath: bin, runtime: st }
        } catch (e: any) {
          const msg = String(e?.message || e).slice(0, 300)
          errs.push(`${url.includes('npmmirror') ? 'npmmirror' : 'npmjs'}：${msg}`)
        }
      }
      const failMsg = `Codex 运行时安装失败：${errs.join('；') || '未知错误'}`
      setState(dataDir, { phase: 'error', error: failMsg, message: failMsg })
      throw new Error(failMsg)
    } finally {
      try { if (existsSync(workBase)) rmSync(workBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }) } catch { /* ignore */ }
    }
  })()

  inflightByDir.set(key, task)
  task.then(
    () => { if (inflightByDir.get(key) === task) inflightByDir.delete(key) },
    () => { if (inflightByDir.get(key) === task) inflightByDir.delete(key) },
  )
  return task
}
