// 工具链自动发现（对齐 ios/toolchain.py）：扫构建脚本 → 提取工具 → PATH/磁盘查找 → 验证 → 挂 PATH。
// 核心 API 与 Python 一致：detect / format_report / which_tool / search_disk / probe /
// remembered_path / remember_path / env_with_path / scan_stale_paths / relocate_build_paths。
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { join, dirname, basename, relative, resolve, extname } from 'node:path'

const TOOL_SUFFIX = 'gcc|g\\+\\+|cc|c\\+\\+|cpp|ld|ar|objcopy|objdump|as|strip|nm|size|ranlib|readelf|gdb|addr2line|elfedit|windres|dlltool'
const TOOL_RE = new RegExp(`\\b([A-Za-z0-9_][\\w.+-]*-(?:${TOOL_SUFFIX}))\\b`, 'g')
const ASSIGN_RE = /^\s*(?:export\s+)?(?:CC|CXX|LD|AR|OBJCOPY|OBJDUMP|AS|CROSS_COMPILE|TOOLCHAIN|TOOLCHAIN_DIR|COMPILER_PATH|GCC_PATH|BIN)\s*[:?]?=\s*(\S.*)$/gm
const SKIP_DIRS = new Set(['windows', 'system32', 'syswow64', 'winsxs', '$recycle.bin', 'system volume information', 'node_modules', '.git', '.svn', '__pycache__', 'appdata', 'temp', 'tmp', 'assembly', 'microsoft.net', 'driverstore', 'installer', 'programdata', 'recovery', 'perflogs', 'config.msi'])
const PROMISING = new Set(['sdk', 'studio', 'ide', 'toolchain', 'tools', 'tool', 'bin', 'opt', 'utils', 'build', 'release', 'compiler', 'cross', 'embedded', 'gcc', 'gnu', 'elf', 'clang', 'llvm'])
const COMMON_TOOLS = new Set(['make', 'gmake', 'mingw32-make', 'nmake', 'cmake', 'ninja', 'meson', 'gcc', 'g++', 'clang', 'clang++', 'cl', 'cc', 'ld', 'ar', 'python', 'python3', 'py', 'node', 'npm', 'npx', 'yarn', 'pnpm', 'cargo', 'rustc', 'go', 'javac', 'java', 'gradle', 'mvn', 'dotnet', 'msbuild', 'idf.py', 'platformio', 'pio', 'west', 'scons'])
const KEY_TOOLS = new Set(['make', 'gmake', 'mingw32-make', 'nmake', 'cmake', 'ninja', 'meson', 'gcc', 'g++', 'clang', 'clang++', 'cl', 'cc', 'python', 'python3', 'node', 'cargo', 'rustc', 'go', 'javac', 'ld', 'ar'])
const BUILD_SCRIPTS: [RegExp, string, number][] = [
  [/^makefile$/i, 'make', 100], [/^makefile\.\w+$/i, 'make', 90], [/^\w+\.mk$/i, 'make', 85],
  [/^cmakelists\.txt$/i, 'cmake', 95], [/^build\.gradle(?:\.kts)?$/i, 'gradle', 80],
  [/^pom\.xml$/i, 'mvn', 75], [/^package\.json$/i, 'npm', 70], [/^meson\.build$/i, 'meson', 80],
  [/^sconstruct$/i, 'scons', 70], [/^build\.bat$/i, 'msbuild', 60],
]
const KIND_TOOLS: Record<string, string[]> = {
  make: ['make'], cmake: ['cmake', 'make'], gradle: ['gradle'], mvn: ['mvn'],
  npm: ['npm', 'node'], meson: ['meson', 'ninja'], scons: ['scons'], msbuild: ['msbuild'],
}
const TOOL_ENVVARS: Record<string, string[]> = {
  java: ['JAVA_HOME'], javac: ['JAVA_HOME'], mvn: ['MAVEN_HOME', 'M2_HOME'],
  gradle: ['GRADLE_HOME'], go: ['GOROOT'], cargo: ['CARGO_HOME'],
  rustc: ['CARGO_HOME', 'RUSTUP_HOME'], node: ['NODE_HOME', 'NVM_HOME'],
  npm: ['NODE_HOME'], python: ['PYTHON_HOME', 'VIRTUAL_ENV'],
  android: ['ANDROID_HOME', 'ANDROID_SDK_ROOT'], 'ndk-build': ['ANDROID_NDK_HOME'],
  cmake: ['CMAKE_HOME'], ninja: ['NINJA_HOME'], gcc: ['MINGW_HOME', 'CYGWIN_HOME'],
  'g++': ['MINGW_HOME'], make: ['MINGW_HOME', 'GNUMAKE_HOME'],
}
const VERSION_MANAGERS: [string, string][] = [
  ['NVM_HOME', 'versions/node/*/bin'], ['NVM_DIR', 'versions/node/*/bin'],
  ['CARGO_HOME', 'bin'], ['PYENV_ROOT', 'versions/*/bin'],
  ['ASDF_DATA_DIR', 'installs/*/*/bin'], ['VOLTA_HOME', 'bin'],
  ['FNM_DIR', 'versions/node/*/bin'], ['GOPATH', 'bin'],
]
const LOCAL_BINS = ['node_modules/.bin', '.venv/Scripts', '.venv/bin', 'venv/Scripts', 'vendor/bin', 'bin', 'Scripts', '.cargo/bin']
const QUICK_REL = ['bin', 'opt/bin', 'tools/bin', 'gcc/bin', 'binutils/bin', 'cross/bin']
const QUICK_REL_T = ['opt/{t}/bin', 'tools/{t}/bin', '{t}/bin', '{t}/binutils/bin']

function toolHints(names: string[]): Set<string> {
  const hints = new Set<string>()
  for (const raw of names) {
    let n = String(raw).toLowerCase()
    if (n.endsWith('.exe')) n = n.slice(0, -4)
    hints.add(n)
    const parts = n.split('-')
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join('-')
      if (prefix.length >= 2 && !['gnu', 'elf', 'none', 'unknown'].includes(prefix)) hints.add(prefix)
    }
    if (parts[0] && parts[0]!.length >= 2) hints.add(parts[0]!)
  }
  return hints
}
function promising(name: string, hints?: Set<string>): boolean {
  const n = String(name).toLowerCase()
  if ([...PROMISING].some((h) => n.includes(h))) return true
  if (hints && [...hints].some((h) => n.includes(h))) return true
  return false
}
function quickRels(names: string[]): string[] {
  const out = [...QUICK_REL]
  for (const t of [...toolHints(names)].sort((a, b) => b.length - a.length)) {
    for (const pat of QUICK_REL_T) out.push(pat.replace(/\{t\}/g, t))
  }
  return out
}
function globMatch(name: string, pat: string): boolean {
  const re = new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
  return re.test(name)
}

export function findBuildScripts(root: string, limit = 40, maxDepth = 6): Record<string, any>[] {
  const out: Record<string, any>[] = []
  const levels: string[][] = [[resolve(root)]]
  const visited = new Set<string>([resolve(root)])
  let depth = 0
  while (depth < levels.length && depth < maxDepth && out.length < limit * 4) {
    const cur = levels[depth] || []
    const next: string[] = []
    for (const dir of cur) {
      let entries: import('node:fs').Dirent[]
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const e of entries) {
        const full = join(dir, String(e.name))
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(String(e.name)) && !String(e.name).startsWith('.') && !visited.has(resolve(full))) {
            visited.add(resolve(full))
            next.push(full)
          }
          continue
        }
        for (const [re, kind, prio] of BUILD_SCRIPTS) {
          if (re.test(String(e.name))) {
            let size = 0
            try { size = statSync(full).size } catch { continue }
            out.push({ path: relative(root, full).replace(/\\/g, '/'), kind, prio, size })
            break
          }
        }
        if (out.length >= limit * 4) break
      }
      if (out.length >= limit * 4) break
    }
    levels.push(next)
    depth++
  }
  out.sort((a, b) => (b.prio - a.prio) || a.path.localeCompare(b.path))
  return out.slice(0, limit)
}

export function extractTools(text: string): string[] {
  const out = new Set<string>()
  let m: RegExpExecArray | null
  TOOL_RE.lastIndex = 0
  while ((m = TOOL_RE.exec(text)) !== null) out.add(m[1]!)
  ASSIGN_RE.lastIndex = 0
  while ((m = ASSIGN_RE.exec(text)) !== null) {
    const val = (m[1] || '').trim()
    const first = val.split(/\s+/)[0] || ''
    let name = first.replace(/^\.\//, '').replace(/\\/g, '/').split('/').pop() || ''
    if (name.endsWith('.exe')) name = name.slice(0, -4)
    if (name && (COMMON_TOOLS.has(name) || TOOL_RE.test(name))) out.add(name)
  }
  return [...out]
}

export function scanProject(root: string, maxFiles = 24): { scripts: Record<string, any>[]; tools: string[] } {
  const scripts = findBuildScripts(root).slice(0, maxFiles)
  const tools: string[] = []
  const seen = new Set<string>()
  const read: Record<string, any>[] = []
  for (const s of scripts) {
    const p = join(root, s.path)
    try {
      if (statSync(p).size > 2_000_000) continue
      s._abs = p
      read.push(s)
      for (const t of extractTools(readFileSync(p, 'utf-8'))) {
        if (!seen.has(t)) { seen.add(t); tools.push(t) }
      }
    } catch { /* 忽略 */ }
  }
  return { scripts: read, tools }
}

function candidates(name: string): string[] {
  const out = [name]
  if (process.platform === 'win32' && !name.endsWith('.exe')) out.push(name + '.exe')
  return out
}
export function whichTool(name: string): string | null {
  for (const cand of candidates(name)) {
    const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cand], { encoding: 'utf-8', windowsHide: true })
    const hit = (probe.stdout || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean)
    if (hit) return hit
  }
  return null
}
function fromEnvvar(name: string): string | null {
  for (const env of TOOL_ENVVARS[name] || []) {
    const root = process.env[env]
    if (!root) continue
    for (const rel of ['bin', 'Scripts', '']) {
      for (const cand of candidates(name)) {
        const p = join(root, rel, cand)
        if (existsSync(p)) return p
      }
    }
  }
  return null
}
function fromLocalBins(name: string, workspace?: string): string | null {
  if (!workspace) return null
  let cur = resolve(workspace)
  for (let i = 0; i < 4; i++) {
    for (const rel of LOCAL_BINS) {
      for (const cand of candidates(name)) {
        const p = join(cur, rel, cand)
        if (existsSync(p)) return p
      }
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}
function fromVersionManager(name: string): string | null {
  for (const [env, relGlob] of VERSION_MANAGERS) {
    const root = process.env[env]
    if (!root) continue
    const base = join(root, relGlob.split('*')[0] || '')
    if (!existsSync(base)) continue
    try {
      for (const e of readdirSync(base, { withFileTypes: true })) {
        for (const cand of candidates(name)) {
          const p = join(base, String(e.name), cand)
          if (existsSync(p)) return p
        }
      }
    } catch { /* 忽略 */ }
  }
  return null
}
export function searchDisk(names: string[], opts: { budget?: number; roots?: string[] } = {}): Record<string, string> {
  const budgetMs = (opts.budget ?? 12) * 1000
  const deadline = Date.now() + budgetMs
  const roots = opts.roots || []
  const hints = toolHints(names)
  const rels = quickRels(names)
  const found: Record<string, string> = {}
  const seek = (base: string, depth: number) => {
    if (Date.now() > deadline || Object.keys(found).length >= names.length) return
    if (depth > 5) return
    for (const rel of rels) {
      for (const name of names) {
        if (found[name]) continue
        const p = join(base, rel, ...candidates(name))
        if (existsSync(p)) { found[name] = p; return }
      }
    }
    let entries: import('node:fs').Dirent[]
    try { entries = readdirSync(base, { withFileTypes: true }) } catch { return }
    const dirs = entries.filter((e) => e.isDirectory() && promising(String(e.name), hints)).slice(0, 30)
    for (const d of dirs) seek(join(base, String(d.name)), depth + 1)
  }
  for (const r of roots) { if (Date.now() <= deadline) seek(r, 0) }
  return found
}
export function discoverTool(name: string, workspace?: string, useDisk = false, budget = 2): string | null {
  return whichTool(name) || fromLocalBins(name, workspace) || fromEnvvar(name) || fromVersionManager(name)
    || (useDisk ? searchDisk([name], { budget, roots: workspace ? [workspace] : [] })[name] || null : null)
}
export function probe(path: string, timeoutSec = 6): { ok: boolean; version: string; error: string } {
  for (const flag of ['--version', '-v', 'version', '-V']) {
    try {
      const p = spawnSync(path, [flag], { encoding: 'utf-8', timeout: timeoutSec * 1000, windowsHide: true, maxBuffer: 1024 * 1024 })
      if (p.error && (p.error as any).code === 'ETIMEDOUT') continue
      const text = ((p.stdout || '') + (p.stderr || '')).trim()
      if (text) return { ok: true, version: text.split(/\r?\n/)[0]!.trim().slice(0, 160), error: '' }
      if (p.status === 0) return { ok: true, version: '', error: '' }
    } catch { return { ok: false, version: '', error: '无法执行（可能缺 DLL 或架构不匹配）' } }
  }
  return { ok: false, version: '', error: '跑起来了但没有版本输出' }
}

// —— PATH 缓存（进程级）——
const wsPath = new Map<string, string[]>()
function normKey(wsRoot: string): string {
  const p = String(wsRoot || '')
  if (!p) return ''
  try { return resolve(realpathSync(p)).toLowerCase() } catch {
    try { return resolve(p).toLowerCase() } catch { return p.replace(/\//g, '\\').toLowerCase() }
  }
}
export function rememberPath(wsRoot: string, dirs: string[]): void {
  if (!wsRoot) return
  const key = normKey(wsRoot)
  const cur = wsPath.get(key) || []
  wsPath.set(key, cur)
  for (const d of dirs) if (d && !cur.includes(d)) cur.push(d)
}
export function rememberedPath(wsRoot: string): string[] {
  return [...(wsPath.get(normKey(wsRoot)) || [])]
}
export function envWithPath(wsRoot: string, baseEnv?: Record<string, string>): Record<string, string> {
  const env = { ...(baseEnv || (process.env as Record<string, string>)) }
  const extra = rememberedPath(wsRoot)
  if (!extra.length) return env
  // Windows 进程环境键常为 Path（GUI/Electron 启动）；若再写 env.PATH 会并存两个键并在 spawn 时互相覆盖
  const pathKey = process.platform === 'win32'
    ? (Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH')
    : 'PATH'
  if (process.platform === 'win32') {
    for (const k of Object.keys(env)) if (k !== pathKey && k.toUpperCase() === 'PATH') delete env[k]
  }
  const cur = env[pathKey] || ''
  env[pathKey] = [...extra, ...(cur ? [cur] : [])].join(process.platform === 'win32' ? ';' : ':')
  return env
}

function buildHint(root: string, scripts: Record<string, any>[], resolved: Record<string, string>): string {
  const mk = scripts.find((s) => s.kind === 'make')
  if (mk) return 'make all -j4'
  const cm = scripts.find((s) => s.kind === 'cmake')
  if (cm) return 'cmake -S . -B build && cmake --build build -j4'
  const npm = scripts.find((s) => s.kind === 'npm')
  if (npm) return 'npm run build'
  const gr = scripts.find((s) => s.kind === 'gradle')
  if (gr) return 'gradle build'
  return 'make -j4'
}
function makeTargets(root: string, scripts: Record<string, any>[]): string[] {
  const out = new Set<string>()
  for (const s of scripts) {
    if (s.kind !== 'make') continue
    try {
      const text = readFileSync(join(root, s.path), 'utf-8')
      for (const m of text.matchAll(/^([A-Za-z_][\w.-]*)\s*:/gm)) {
        const t = m[1]!
        if (t === 'all' || t === 'clean' || t === 'flash' || t.includes('%')) out.add(t)
      }
    } catch { /* 忽略 */ }
  }
  return [...out].slice(0, 12)
}
function mapSourceToBuild(root: string, scripts: Record<string, any>[]): Record<string, string[]> {
  const map: Record<string, string[]> = {}
  try {
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (!e.isFile() || !['.c', '.cpp', '.cc', '.s'].includes(extname(String(e.name)).toLowerCase())) continue
      map[String(e.name)] = scripts.filter((s) => s.kind === 'make').map((s) => dirname(join(root, s.path)))
    }
  } catch { /* 忽略 */ }
  return map
}

export function detect(root: string, _budget = 12): Record<string, any> {
  const scan = scanProject(root)
  const tools = scan.tools
  const report: Record<string, any> = {
    scripts: scan.scripts, required: tools, found: [], missing: [], path_dirs: [],
    build_hint: '', shim: '', targets: [], source_build_map: {},
  }
  const kinds = new Set(scan.scripts.map((s) => s.kind))
  if (!tools.length && !kinds.size) return report
  const implied: string[] = []
  for (const k of kinds) for (const t of KIND_TOOLS[k] || []) if (!tools.includes(t) && !implied.includes(t)) implied.push(t)

  const resolved: Record<string, string> = {}
  for (const t of [...tools, ...implied]) {
    const hit = discoverTool(t, root)
    if (hit) resolved[t] = hit
  }
  const missingNow = [...tools, ...implied].filter((t) => !resolved[t])
  if (missingNow.length) {
    const roots: string[] = [resolve(root)]
    if (process.platform === 'win32') roots.push(resolve(root).slice(0, 3))
    Object.assign(resolved, searchDisk(missingNow, { budget: _budget, roots }))
  }
  const dirs: string[] = []
  for (const name of tools) {
    const path = resolved[name]
    if (!path) { report.missing.push(name); continue }
    const item: Record<string, any> = { name, path }
    if (KEY_TOOLS.has(name)) Object.assign(item, probe(path))
    report.found.push(item)
    const d = dirname(path)
    if (!dirs.includes(d)) dirs.push(d)
  }
  for (const name of implied) {
    const path = resolved[name]
    if (path) {
      const d = dirname(path)
      if (!dirs.includes(d)) dirs.push(d)
      if (!report.found.some((f: any) => f.name === name)) {
        const item: Record<string, any> = { name, path }
        if (KEY_TOOLS.has(name)) Object.assign(item, probe(path))
        report.found.push(item)
      }
    }
  }
  report.path_dirs = dirs
  if (dirs.length) rememberPath(root, dirs)
  report.build_hint = buildHint(root, scan.scripts, resolved)
  report.targets = makeTargets(root, scan.scripts)
  report.source_build_map = mapSourceToBuild(root, scan.scripts)
  const mk = scan.scripts.find((s) => s.kind === 'make')
  if (mk && report.build_hint.startsWith('make') && dirname(join(root, mk.path)) !== resolve(root)) {
    const rel = relative(resolve(root), dirname(join(root, mk.path))).replace(/\\/g, '/')
    if (rel && rel !== '.') report.build_hint = `cd ${rel} && ${report.build_hint}`
  }
  return report
}

export function formatReport(rep: Record<string, any>): string {
  const lines: string[] = []
  if (rep.scripts?.length) lines.push('构建脚本：' + rep.scripts.slice(0, 8).map((s: any) => s.path).join('、'))
  if (rep.found?.length) {
    lines.push('已就绪的工具：')
    for (const f of rep.found) lines.push(`  - ${f.name} → ${f.path}${f.version ? `（${f.version}）` : ''}`)
  }
  if (rep.missing?.length) lines.push('没找到：' + rep.missing.join('、'))
  if (rep.path_dirs?.length) lines.push('已加入本会话 PATH：' + rep.path_dirs.join(process.platform === 'win32' ? ';' : ':'))
  if (rep.shim) lines.push(`（make 别名已就绪：${rep.shim}）`)
  if (rep.source_build_map && Object.keys(rep.source_build_map).length) {
    lines.push('源码→构建配置映射：')
    for (const [src, builds] of Object.entries(rep.source_build_map)) {
      for (const b of (builds as string[]).slice(0, 3)) lines.push(`  - ${src} → 在 ${basename(b)} 目录执行：make all -j4（完整路径 ${b}）`)
    }
  }
  if (rep.targets?.length) lines.push('可用构建目标：' + rep.targets.slice(0, 12).join('、'))
  if (rep.build_hint) lines.push(`建议构建命令：${rep.build_hint}`)
  return lines.length ? lines.join('\n') : '没有识别到构建脚本，也没有可用的工具链。'
}

// —— 构建配置路径迁移 ——
const ABS_PATH_RE = /([A-Za-z]:[\\/][^\s"'()]+)/g
const CFG_PATTERNS = ['*.mk', 'makefile', 'Makefile', '*.bat', '*.sh', 'CMakeLists.txt', '*.cmake', '*.pro', '*.vcxproj', '*.sln', 'package.json', 'pom.xml', 'build.gradle', 'build.gradle.kts']
function cfgFiles(base: string): string[] {
  const out = new Set<string>()
  const walk = (dir: string, depth: number) => {
    if (depth > 8) return
    let entries: import('node:fs').Dirent[]
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(dir, String(e.name))
      if (e.isDirectory()) { if (!SKIP_DIRS.has(String(e.name))) walk(p, depth + 1); continue }
      if (CFG_PATTERNS.some((pat) => globMatch(String(e.name), pat))) out.add(p)
    }
  }
  walk(base, 0)
  return [...out].sort()
}
export function scanStalePaths(buildDir: string, workspace?: string): Record<string, any> {
  const bdir = resolve(buildDir)
  const ws = workspace ? resolve(workspace) : bdir
  const wsPrefix = ws.replace(/\\/g, '/').replace(/\/$/, '')
  const files: Record<string, number> = {}
  const prefixes: Record<string, number> = {}
  for (const f of cfgFiles(bdir)) {
    let text: string
    try { text = readFileSync(f, 'utf-8') } catch { continue }
    let n = 0
    for (const m of text.matchAll(ABS_PATH_RE)) {
      const norm = (m[1] || '').replace(/\\/g, '/').replace(/\/$/, '')
      if (norm.toLowerCase().startsWith(wsPrefix.toLowerCase())) continue
      if (!norm.slice(3).includes('/')) continue
      const anchor = basename(ws)
      const idx = norm.toLowerCase().lastIndexOf('/' + anchor.toLowerCase())
      const prefix = idx >= 0 ? norm.slice(0, idx + 1 + anchor.length) : norm.slice(0, norm.lastIndexOf('/'))
      prefixes[prefix] = (prefixes[prefix] || 0) + 1
      n++
    }
    if (n) files[f] = n
  }
  return { files, prefixes, total: Object.values(files).reduce((a, b) => a + b, 0) }
}
export function relocateBuildPaths(buildDir: string, workspace?: string, oldPrefix = '', dryRun = false, backup = true): Record<string, any> {
  const ws = workspace ? resolve(workspace) : resolve(buildDir)
  let newPrefix = ws.replace(/\\/g, '/').replace(/\/$/, '')
  const scan = scanStalePaths(buildDir, ws)
  if (!scan.total) return { ok: true, changed: 0, files: 0, msg: '没有需要迁移的绝对路径' }
  let prefix = oldPrefix.replace(/\\/g, '/').replace(/\/$/, '')
  if (!prefix && Object.keys(scan.prefixes).length) {
    prefix = (Object.entries(scan.prefixes as Record<string, number>).sort((a, b) => b[1] - a[1])[0] as [string, number])[0]
  }
  if (!prefix) return { ok: false, changed: 0, msg: '无法确定旧路径前缀，请显式传 old_prefix' }
  const anchor = basename(ws)
  if (prefix.toLowerCase().endsWith('/' + anchor.toLowerCase()) && !newPrefix.toLowerCase().endsWith('/' + anchor.toLowerCase())) newPrefix += '/' + anchor
  let changedFiles = 0, changedCount = 0
  const backups: string[] = []
  for (const fpath of Object.keys(scan.files)) {
    let text: string
    try { text = readFileSync(fpath, 'utf-8') } catch { continue }
    const newPrefixWin = process.platform === 'win32' ? newPrefix.replace(/\//g, '\\') : newPrefix
    let newText = text.split(prefix).join(newPrefix)
    newText = newText.split(prefix.replace(/\//g, '\\')).join(newPrefixWin)
    if (newText === text) continue
    changedCount += text.split(prefix).length - 1 + (text.split(prefix.replace(/\//g, '\\')).length - 1)
    if (!dryRun) {
      if (backup) {
        const bakdir = join(dirname(fpath), '.pathbak')
        mkdirSync(bakdir, { recursive: true })
        const bak = join(bakdir, basename(fpath) + '.bak')
        if (!existsSync(bak)) { copyFileSync(fpath, bak); backups.push(bak) }
      }
      writeFileSync(fpath, newText, 'utf-8')
    }
    changedFiles++
  }
  return {
    ok: true, changed: changedCount, files: changedFiles, old_prefix: prefix, new_prefix: newPrefix,
    backups, dry_run: dryRun,
    msg: `${dryRun ? '预览' : '完成'}：${changedFiles} 个文件 ${changedCount} 处，${prefix} → ${newPrefix}` + (backups.length ? `（备份 ${backups.length} 份）` : ''),
  }
}
export const keyTools = KEY_TOOLS
