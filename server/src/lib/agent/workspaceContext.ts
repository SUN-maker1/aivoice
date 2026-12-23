// 工作区上下文注入（对齐 ios/main.py 的 _ws_overview / _path_rules_for / _ws_project_profile）。
// 目的：开局就把项目结构、技术栈、构建命令、项目约定喂给模型，省掉十几轮"先摸一下工程"。
// 这些是易变内容（写文件就变），调用方应放在可缓存 system 前缀之后，不污染 prompt cache。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep, basename } from 'node:path'
import { buildMap } from './repomap.js'

const GUIDE_NAMES = ['AGENT.md', 'AGENTS.md', 'CLAUDE.md', 'aivoice.md']
const SKIP_DIRS = new Set(['node_modules', '__pycache__', 'dist', 'build', 'out', 'target', '.git', '.venv', 'venv', 'coverage'])
const SKIP_DIR_RE = /^(?:dist|build|out|release|coverage|target|bundle)(?:[-_.].*)?$/i
const MARKERS: [string, string, string[]][] = [
  ['package.json', 'Node / 前端工程', ['npm run build', 'npm test', 'npm run dev']],
  ['pyproject.toml', 'Python 工程', ['python -m pytest', 'python -m build']],
  ['requirements.txt', 'Python 工程', ['pip install -r requirements.txt', 'python -m pytest']],
  ['go.mod', 'Go 工程', ['go build ./...', 'go test ./...']],
  ['Cargo.toml', 'Rust 工程', ['cargo build', 'cargo test']],
  ['pom.xml', 'Java Maven 工程', ['mvn -q package', 'mvn test']],
  ['build.gradle', 'Java Gradle 工程', ['./gradlew build', './gradlew test']],
  ['CMakeLists.txt', 'C/C++ CMake 工程', ['cmake -B build', 'cmake --build build']],
  ['Makefile', 'Make 工程', ['make', 'make test']],
  ['makefile', 'Make 工程', ['make', 'make test']],
]
const ENTRY_HINTS = ['main.py', 'app.py', 'manage.py', 'index.js', 'index.ts', 'main.js', 'main.ts', 'src/main.ts', 'src/main.js', 'src/App.vue', 'server.js', 'app.js', 'main.go', 'main.rs', 'Main.java', 'index.html']

const overviewCache = new Map<string, { t: number; text: string }>()
const pathRulesCache = new Map<string, { t: number; text: string }>()
const CACHE_MS = 60_000

function dirTree(base: string): string {
  const lines: string[] = []
  const walk = (dir: string, prefix: string, depth: number) => {
    if (depth > 2 || lines.length >= 40) return
    let entries: import('node:fs').Dirent[]
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()) : (a.isDirectory() ? -1 : 1)))
    for (const e of entries) {
      if (lines.length >= 40) { lines.push(prefix + '…'); return }
      const name = String(e.name)
      if (name.startsWith('.') || SKIP_DIRS.has(name) || SKIP_DIR_RE.test(name)) continue
      lines.push(prefix + name + (e.isDirectory() ? '/' : ''))
      if (e.isDirectory()) walk(join(dir, name), prefix + '  ', depth + 1)
    }
  }
  walk(base, '', 0)
  const tree = lines.join('\n')
  return tree.length > 1200 ? tree.slice(0, 1200) + '\n…' : tree
}

function loadGuide(dir: string, maxChars = 4000): string {
  for (const name of GUIDE_NAMES) {
    const p = join(dir, name)
    if (!existsSync(p)) continue
    try {
      const txt = readFileSync(p, 'utf-8').slice(0, maxChars).trim()
      if (txt) return txt
    } catch { /* 忽略 */ }
    break
  }
  return ''
}

function projectProfile(base: string): string {
  const roots: string[] = [base]
  try {
    for (const e of readdirSync(base, { withFileTypes: true })) {
      if (roots.length >= 16) break
      const name = String(e.name)
      if (!e.isDirectory() || name.startsWith('.') || SKIP_DIRS.has(name) || SKIP_DIR_RE.test(name)) continue
      if (/^(dist|build|out|release|coverage)/i.test(name)) continue
      roots.push(join(base, name))
    }
  } catch { return '' }
  const stacks = new Set<string>()
  const cmds: string[] = []
  const entries: string[] = []
  for (const root of roots) {
    let names: Set<string>
    try { names = new Set(readdirSync(root)) } catch { continue }
    for (const [marker, label, cs] of MARKERS) {
      const ok = marker.startsWith('*') ? false : names.has(marker)
      if (!ok) continue
      stacks.add(label)
      for (const c of cs) if (!cmds.includes(c)) cmds.push(c)
    }
    for (const h of ENTRY_HINTS) if (names.has(h) && !entries.includes(h)) entries.push(h)
  }
  // 从 package.json 看是不是 Vue / React / Electron
  try {
    const pkg = JSON.parse(readFileSync(join(base, 'package.json'), 'utf-8'))
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
    const fw: string[] = []
    if (deps.vue) fw.push('Vue3')
    if (deps.react) fw.push('React')
    if (deps.electron || deps['electron-builder']) fw.push('Electron')
    if (deps.vite) fw.push('Vite')
    if (fw.length) stacks.add(fw.join(' + '))
  } catch { /* 忽略 */ }
  const parts: string[] = []
  if (stacks.size) parts.push('技术栈：' + [...stacks].join('、'))
  if (entries.length) parts.push('入口文件：' + entries.slice(0, 8).join('、'))
  if (cmds.length) parts.push('建议命令：' + cmds.slice(0, 8).join(' / '))
  return parts.join('\n')
}

/** 工作区开局概览：目录树 + 工程画像 + repo map + AGENTS.md 指引。带 60s 缓存。 */
export function workspaceOverview(wsId: string, wsPath: string): string {
  const key = `${wsId}\u0001${wsPath}`
  const hit = overviewCache.get(key)
  const now = Date.now()
  if (hit && now - hit.t < CACHE_MS) return hit.text
  const base = resolve(wsPath)
  if (!existsSync(base) || !statSync(base).isDirectory()) return ''
  const tree = dirTree(base)
  const profile = projectProfile(base)
  const profTxt = profile ? `\n\n【工程画像（开局自动识别，可直接用）】\n${profile}` : ''
  let repoTxt = ''
  try { repoTxt = buildMap(base, 1800) } catch { /* 忽略 */ }
  const guide = loadGuide(base, 1500)
  const guideTxt = guide ? `\n\n【项目指引（用户写给 AI 的长期约定，必须遵循）】\n${guide}` : ''
  let out = `\n\n【工作区目录结构（前两层，更深的用 ws_list_dir / ws_glob / ws_symbols 看）】\n${tree}${profTxt}${repoTxt}${guideTxt}`
  // 硬顶 3800 字符：超大 SDK 的目录树 + 地图 + 指引不叠加失控
  if (out.length > 3800) out = out.slice(0, 3800) + '\n…（概览已截断，细节用工具按需查看）'
  overviewCache.set(key, { t: now, text: out })
  if (overviewCache.size > 100) for (const k of [...overviewCache.keys()].slice(0, 30)) overviewCache.delete(k)
  return out
}

/** 路径级规范：读某个文件时，把它所在目录及各级父目录的 AGENT.md 一起带出来（跳过根目录那份，避免重复）。 */
export function pathRules(wsId: string, wsPath: string, rel: string): string {
  try {
    const base = resolve(wsPath)
    const target = resolve(base, rel)
    if (!target.startsWith(base + sep)) return ''
    const relDir = relative(base, target).replace(/\\/g, '/')
    const partsDir = relDir.includes('/') ? relDir.slice(0, relDir.lastIndexOf('/')).split('/') : []
    if (!partsDir.length) return '' // 根目录的指引已经在开局概览里
    const out: string[] = []
    let cur = base
    for (const seg of partsDir) {
      cur = join(cur, seg)
      for (const name of GUIDE_NAMES) {
        const gp = join(cur, name)
        if (!existsSync(gp)) continue
        const key = `${wsId}\u0001${gp}`
        const hit = pathRulesCache.get(key)
        let txt = ''
        if (hit && Date.now() - hit.t < CACHE_MS) txt = hit.text
        else {
          try { txt = readFileSync(gp, 'utf-8').slice(0, 3000).trim() } catch { /* 忽略 */ }
          pathRulesCache.set(key, { t: Date.now(), text: txt })
        }
        if (txt) out.push(`【目录规范 ${seg}/${name}】\n${txt}`)
        break // 一个目录只认优先级最高的那份
      }
    }
    return out.length ? '\n\n' + out.join('\n\n') : ''
  } catch { return '' }
}

export function clearWorkspaceContextCache(): void {
  overviewCache.clear()
  pathRulesCache.clear()
}
export { basename }
