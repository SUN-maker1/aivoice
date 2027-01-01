// MXC（Microsoft eXecution Container）内核级命令沙箱接入——对齐 Codex Windows 沙箱方案。
// 背景与决策（docs: openai.com/index/inside-the-codex-sandbox + learn.microsoft.com/windows/apps/develop/mxc）：
//   - Codex 在 Windows 的旧沙箱（管理员 ACL + 沙箱用户 + 防火墙规则）已弃用，官方全面转 MXC。
//     MXC 是微软开源的策略驱动执行容器：Windows 后端为 ProcessContainer（Win11 24H2+ 起支持），
//     部分主机回落 AppContainer 档（需 wxc-host-prep.exe 一次性管理员准备，绝不自动提权）。
//   - 不接 @microsoft/mxc-sdk（TS SDK 要求 Node 24.21+，本项目 Electron 35 是 Node 22），
//     改用 GitHub releases 的签名 CLI wxc-exec.exe 消费 JSON 执行配置（stable schema 1.0.0）。
//   - 强制层（MXC）与决策层（approval_policy / autoReview / commandRisk）并存：
//     Codex 原则「审批与沙箱相辅相成」——审批决定要不要放行，MXC 保证放行了也出不了圈。
//   - MXC 固定策略（对齐 Codex 固定项）：ui 全禁（剪贴板/输入注入/窗口）、写入限工作区 + 一次性临时目录、
//     .git 只读、dataDir 敏感文件（config.json/*.db/certs/密钥）deniedPaths 硬拒、egress/ingress 默认 deny（真断网）。
//   - 降级阶梯 fail-safe：未启用 / probe 不可靠 / 交互会话 / network·dangerous·sensitive 命令 / 完全访问模式
//     → 一律回落原用户态护栏路径（cmdSandbox.ts），绝不因沙箱不可用卡死命令；回落时在 for_model 如实标注。
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'

const MXC_SCHEMA_URL = 'https://raw.githubusercontent.com/microsoft/mxc/main/schemas/stable/mxc-config.schema.1.0.0.json'
const MXC_SCHEMA_VERSION = '1.0.0'
/** MXC process.timeout 兜底：前台 60s 转后台后命令最长可跑 15 分钟，超时由 MXC 内核侧终止 */
export const MXC_DEFAULT_TIMEOUT_MS = 900_000
/** 服务端数据目录里绝不给沙箱内进程碰的文件（与 PROTECTED_DATA_DIR 保护清单同口径的子集） */
const DATA_DIR_DENIED = ['config.json', 'sessions.db', 'sessions.db-wal', 'sessions.db-shm', 'kb.db', 'kb.db-wal', 'kb.db-shm', 'workbuddy_relay_secret.json', 'gitee-token.txt', 'certs', 'ws_backups']
/** 工作区里的凭据文件（存在才列入 deniedPaths，MXC 拒绝空指向） */
const WS_DENIED = ['.env', '.npmrc']

/** shellCmd 数组 → MXC process.commandLine 单串：解释器补绝对路径（MXC 只读授权需要确切可执行文件），含空格参数加引号 */
export function buildMxcCommandLine(shellCmd: string[], opts?: { comspec?: string; powershellPath?: string }): string {
  const first = String(shellCmd[0] || '')
  const name = first.toLowerCase().replace(/\.exe$/, '')
  let exe = first
  if (name === 'cmd') exe = opts?.comspec || process.env.ComSpec || join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
  else if (name === 'powershell') exe = opts?.powershellPath || join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (exe.includes(' ') && !/^".*"$/.test(exe)) exe = `"${exe}"`
  const rest = shellCmd.slice(1).map((a) => (/^".*"$/.test(a) || !String(a).includes(' ') ? a : `"${a}"`))
  return [exe, ...rest].join(' ')
}

/** MXC process.env 是 K=V 字符串数组；必须显式提供 SystemRoot + LOCALAPPDATA（缺失 MXC 拒启）。
 *  TEMP/TMP/LOCALAPPDATA 统一指到一次性可写临时目录，让工具的中间产物落在授权写范围内。 */
export function buildMxcEnvList(env: Record<string, any>, tmpDir: string, opts?: { systemRoot?: string }): string[] {
  const systemRoot = opts?.systemRoot || String(env.SystemRoot || process.env.SystemRoot || 'C:\\Windows')
  const overridden = new Set(['SystemRoot', 'LOCALAPPDATA', 'TEMP', 'TMP'])
  const out = [`SystemRoot=${systemRoot}`, `LOCALAPPDATA=${tmpDir}`, `TEMP=${tmpDir}`, `TMP=${tmpDir}`]
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined || v === null) continue
    if (overridden.has(k)) continue
    out.push(`${k}=${String(v)}`)
  }
  return out
}

/** 收集 MXC filesystem 三级路径（读宽写窄拒敏感，对齐 Codex :workspace profile）：
 *  readwrite = 工作区 + 一次性临时目录；readonly = .git（只读覆盖写授权）+ 相关盘根（宽读，编译器/SDK 在工作区外）；
 *  denied = dataDir 敏感文件/目录 + 工作区凭据文件（只列真实存在的，MXC 对不存在的 deny 路径可能报错）。 */
export function collectMxcPaths(opts: { workspace: string; tmpDir: string; dataDir?: string; systemRoot?: string; exists?: (p: string) => boolean }): { readwritePaths: string[]; readonlyPaths: string[]; deniedPaths: string[] } {
  const exists = opts.exists || existsSync
  const ws = resolve(opts.workspace)
  const tmp = resolve(opts.tmpDir)
  const readwritePaths = [ws, tmp]
  const readonlyPaths: string[] = []
  const gitDir = join(ws, '.git')
  if (exists(gitDir)) readonlyPaths.push(gitDir)
  // 盘根只读授权：Codex 同款「宽读」——编译器/工具链/依赖仓库常在工作区外，只读递归授权受用户 OS 权限约束
  const roots = new Set<string>()
  for (const p of [ws, tmp, opts.systemRoot || process.env.SystemRoot || '', process.env.USERPROFILE || '']) {
    if (!p) continue
    const root = parse(resolve(p)).root
    if (root && exists(root)) roots.add(root)
  }
  readonlyPaths.push(...roots)
  const deniedPaths: string[] = []
  const dd = opts.dataDir ? resolve(opts.dataDir) : ''
  for (const name of DATA_DIR_DENIED) {
    const p = dd ? join(dd, name) : ''
    if (p && exists(p)) deniedPaths.push(p)
  }
  for (const name of WS_DENIED) {
    const p = join(ws, name)
    if (exists(p)) deniedPaths.push(p)
  }
  return { readwritePaths, readonlyPaths, deniedPaths }
}

export interface MxcConfigInput {
  shellCmd: string[]
  workspace: string
  env: Record<string, any>
  tmpDir: string
  paths: { readwritePaths: string[]; readonlyPaths: string[]; deniedPaths: string[] }
  timeoutMs?: number
  systemRoot?: string
}

/** 构造 MXC stable schema 1.0.0 的完整执行配置（wxc-exec.exe <config.json> 消费） */
export function buildMxcConfig(input: MxcConfigInput): Record<string, any> {
  const systemRoot = input.systemRoot || String(input.env.SystemRoot || process.env.SystemRoot || 'C:\\Windows')
  const comspec = String(input.env.ComSpec || join(systemRoot, 'System32', 'cmd.exe'))
  return {
    $schema: MXC_SCHEMA_URL,
    version: MXC_SCHEMA_VERSION,
    containment: 'process',
    process: {
      commandLine: buildMxcCommandLine(input.shellCmd, { comspec }),
      cwd: resolve(input.workspace),
      env: buildMxcEnvList(input.env, input.tmpDir, { systemRoot }),
      timeout: Math.max(5_000, input.timeoutMs ?? MXC_DEFAULT_TIMEOUT_MS),
    },
    filesystem: {
      readonlyPaths: input.paths.readonlyPaths,
      readwritePaths: input.paths.readwritePaths,
      ...(input.paths.deniedPaths.length ? { deniedPaths: input.paths.deniedPaths } : {}),
    },
    network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    ui: { disable: true, clipboard: 'none', injection: false },
  }
}

export interface MxcProbeResult { supported: boolean; reliable: boolean; needsHostPrep: boolean; warnings: string[] }

/** 解析 wxc-exec.exe --probe 输出：优先 JSON（isSupported/availableMethods），文本兜底；解析不出 → supported=false（fail-safe） */
export function parseProbeOutput(raw: string): MxcProbeResult {
  const text = String(raw || '')
  const needsHostPrep = /host.?prep/i.test(text)
  const warnings: string[] = []
  const m = text.match(/\{[\s\S]*\}/)
  if (m) {
    try {
      const obj = JSON.parse(m[0]) as any
      if (obj && typeof obj === 'object') {
        for (const w of obj.warnings || obj.Warnings || []) warnings.push(String(w))
        const flag = obj.isSupported ?? obj.IsSupported ?? obj.supported
        const methods: string[] = obj.availableMethods || obj.AvailableMethods || obj.methods || []
        const hasPc = Array.isArray(methods) && methods.some((x) => String(x).toLowerCase().includes('processcontainer'))
        if (flag !== undefined) return { supported: flag === true && (!Array.isArray(methods) || !methods.length || hasPc), reliable: true, needsHostPrep, warnings }
        if (hasPc) return { supported: true, reliable: true, needsHostPrep, warnings }
        return { supported: false, reliable: false, needsHostPrep, warnings }
      }
    } catch { /* 落到文本兜底 */ }
  }
  const negative = /(unavailable|not supported|requires (?:admin|elevation|preparation)|probe error|no such file|cannot find)/i.test(text)
  return { supported: /processcontainer/i.test(text) && !negative, reliable: false, needsHostPrep, warnings }
}

/** 定位 wxc-exec.exe：优先显式配置路径，其次 PATH（where）。找不到返回 null */
export function resolveMxcExecPath(cfg?: Record<string, any>): string | null {
  const explicit = String(cfg?.sandbox_mxc_exec_path || '').trim()
  if (explicit) return existsSync(explicit) ? explicit : null
  try {
    const r = spawnSync('where', ['wxc-exec.exe'], { timeout: 3_000, encoding: 'utf8', windowsHide: true })
    const first = String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).find((s) => s && existsSync(s))
    return first || null
  } catch { return null }
}

let probeCache: { key: string; at: number; info: MxcProbeResult } | null = null
export function resetMxcProbeCacheForTests(): void { probeCache = null }

/** 探测本机 MXC 支持（10 分钟缓存；probe 是一次性 spawnSync，只在首个 MXC 命令上阻塞主进程几秒） */
export function probeMxc(execPath: string, opts?: { timeoutMs?: number; force?: boolean }): MxcProbeResult & { execPath: string } {
  const key = execPath
  if (!opts?.force && probeCache && probeCache.key === key && Date.now() - probeCache.at < 10 * 60_000) {
    return { ...probeCache.info, execPath }
  }
  let raw = ''
  try {
    const r = spawnSync(execPath, ['--probe'], { timeout: Math.max(2_000, opts?.timeoutMs ?? 6_000), encoding: 'utf8', windowsHide: true })
    raw = `${r.stdout || ''}\n${r.stderr || ''}`
    if (!r.stdout && !r.stderr && r.error) raw = `probe error: ${String((r.error as any)?.message || r.error)}`
  } catch (e: any) { raw = `probe error: ${e?.message || e}` }
  const info = parseProbeOutput(raw)
  probeCache = { key, at: Date.now(), info }
  return { ...info, execPath }
}

export interface MxcGateInput { mode?: string; interactive?: boolean; bypass?: boolean; fullSandbox?: boolean; risk?: string; platform?: string }

/** 决策层：哪些命令允许进 MXC（纯函数，不碰 fs/网络）。返回 reason 供回落时标注 */
export function shouldRunUnderMxc(input: MxcGateInput): { use: boolean; reason: string } {
  const mode = String(input.mode || 'off').trim().toLowerCase()
  if (mode !== 'auto' && mode !== 'on') return { use: false, reason: 'sandbox_mxc 未启用（off）' }
  const pf = input.platform || process.platform
  if (pf !== 'win32') return { use: false, reason: '非 Windows 平台' }
  if (input.interactive) return { use: false, reason: '交互式会话需要 stdin 逐字交互，MXC one-shot 不支持' }
  if (input.bypass || input.fullSandbox) return { use: false, reason: '完全访问模式显式绕过沙箱' }
  if (input.risk === 'network' || input.risk === 'dangerous' || input.risk === 'sensitive') {
    return { use: false, reason: `${input.risk} 级风险命令保留现有审批链路（MXC 默认断网会掐死联网命令）` }
  }
  return { use: true, reason: '' }
}

export interface MxcSpawnInput { shellCmd: string[]; workspace: string; env: Record<string, any>; dataDir?: string; timeoutMs?: number; execPath?: string; debug?: boolean }

/** 在 MXC ProcessContainer 中启动命令。任何一步失败返回 error 字符串（调用方回落原路径） */
export function spawnUnderMxc(input: MxcSpawnInput): { proc: ChildProcess; execPath: string; configPath: string } | { error: string } {
  const execPath = input.execPath && existsSync(input.execPath) ? input.execPath : resolveMxcExecPath()
  if (!execPath) return { error: '未找到 wxc-exec.exe（从 microsoft/mxc GitHub releases 下载放入 PATH，或配置 sandbox_mxc_exec_path）' }
  const probe = probeMxc(execPath)
  if (!probe.supported) {
    return { error: probe.needsHostPrep
      ? '主机未完成 MXC 一次性准备：请管理员运行 wxc-host-prep.exe（见 microsoft/mxc 文档 host-prep），不自动提权'
      : 'MXC ProcessContainer 在本机不可用（需 Win11 24H2+）' }
  }
  let tmpDir = ''
  try { tmpDir = mkdtempSync(join(tmpdir(), 'aivoice-mxc-')) } catch (e: any) { return { error: `创建沙箱临时目录失败：${e?.message || e}` } }
  const paths = collectMxcPaths({ workspace: input.workspace, tmpDir, dataDir: input.dataDir })
  const config = buildMxcConfig({ shellCmd: input.shellCmd, workspace: input.workspace, env: input.env, timeoutMs: input.timeoutMs, tmpDir, paths })
  const configPath = join(tmpDir, 'workload.json')
  try { writeFileSync(configPath, JSON.stringify(config, null, 2)) } catch (e: any) { return { error: `写 MXC 配置失败：${e?.message || e}` } }
  const proc = spawn(execPath, input.debug ? ['--debug', configPath] : [configPath], {
    cwd: input.workspace,
    env: input.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  // 配置与临时目录随进程退出清理（一次性沙箱，不留主机状态——对齐 Codex 弃旧沙箱的理由）
  proc.once('exit', () => { try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ } })
  return { proc, execPath, configPath }
}
