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

/** 工作区开局概览：目录树 + 工程画像 + repo map（项目 AGENTS.md 单独由 rootGuideForSystem 完整稳定注入，不再被概览刀切）。 */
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
  let out = `\n\n【工作区目录结构（前两层，更深的用 ws_list_dir / ws_glob / ws_symbols 看）】\n${tree}${profTxt}${repoTxt}`
  if (out.length > 3400) out = out.slice(0, 3400) + '\n…（概览已截断，细节用工具按需查看）'
  overviewCache.set(key, { t: now, text: out })
  if (overviewCache.size > 100) for (const k of [...overviewCache.keys()].slice(0, 30)) overviewCache.delete(k)
  return out
}

const rootGuideCache = new Map<string, { sig: string; text: string }>()

/**
 * 项目长期指引（AGENTS.md 等）：完整内容放进稳定 system 前缀（不进概览尾部刀切，也不进每轮变动的尾部块）。
 * 文件未改动时按 mtime/size 缓存字节完全一致，跨轮 prompt 缓存与轮内 compaction 都始终保留；
 * 仅在用户真的修改了 AGENTS.md 时更新。覆盖根目录 AGENTS.md / .kimi-code/AGENTS.md / 用户级 ~/.agents/AGENTS.md。
 */
export function rootGuideForSystem(wsPath: string): string {
  try {
    const base = resolve(wsPath)
    if (!existsSync(base) || !statSync(base).isDirectory()) return ''
    const home = process.env.USERPROFILE || process.env.HOME || ''
    const candidates: Array<{ p: string; label: string; max: number }> = []
    for (const name of GUIDE_NAMES) {
      const p = join(base, name)
      if (existsSync(p)) { candidates.push({ p, label: '项目 AGENTS.md', max: 40_000 }); break }
    }
    const kimiGuide = join(base, '.kimi-code', 'AGENTS.md')
    if (existsSync(kimiGuide) && !candidates.some((c) => c.p === kimiGuide)) {
      candidates.push({ p: kimiGuide, label: '.kimi-code/AGENTS.md', max: 20_000 })
    }
    if (home) {
      const globalGuide = join(home, '.agents', 'AGENTS.md')
      if (existsSync(globalGuide)) candidates.push({ p: globalGuide, label: '用户全局 AGENTS.md', max: 8_000 })
    }
    const meta = candidates.map((c) => {
      try { const st = statSync(c.p); return `${c.p}:${st.mtimeMs}:${st.size}` } catch { return c.p }
    }).join('|')
    const hit = rootGuideCache.get(base)
    if (hit && hit.sig === meta) return hit.text
    const parts: string[] = []
    for (const c of candidates) {
      try {
        let txt = readFileSync(c.p, 'utf-8')
        if (txt.length > c.max) txt = txt.slice(0, c.max) + `\n…（指引超 ${c.max} 字截断，全文在工作区可直接 ws_read_file 读取）`
        txt = txt.trim()
        if (txt) parts.push(`【${c.label}（长期约定，必须遵循）】\n${txt}`)
      } catch { /* 单文件读失败跳过 */ }
    }
    const text = parts.join('\n\n')
    rootGuideCache.set(base, { sig: meta, text })
    if (rootGuideCache.size > 100) for (const k of [...rootGuideCache.keys()].slice(0, 30)) rootGuideCache.delete(k)
    return text
  } catch {
    return ''
  }
}

/** 路径级规范：读某个文件时，把它所在目录及各级父目录的 AGENT.md 一起带出来（跳过根目录那份，避免重复）。 */
export function pathRules(wsId: string, wsPath: string, rel: string): string {
  try {
    const base = resolve(wsPath)
    const target = resolve(base, rel)
    if (!target.startsWith(base + sep)) return ''
    const relDir = relative(base, target).replace(/\\/g, '/')
    const partsDir = relDir.includes('/') ? relDir.slice(0, relDir.lastIndexOf('/')).split('/') : []
    if (!partsDir.length) return '' // 根目录的指引已经在 system 前缀里（rootGuideForSystem）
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

export { basename }

// ── Claude Code 式按需规则：.claude/rules/*.md / .aivoice/rules/*.md 支持 frontmatter `paths:` ──
// 有 `paths` 的规则在工具读/写/搜到匹配文件路径时懒加载（附在工具结果尾部，不进 system 前缀，不击穿 prompt cache）；
// 无 `paths`（或显式 alwaysApply: true）的规则视为常驻规则，进入稳定 system 前缀。
// 子目录 AGENTS.md 懒加载一并扩展到此（读/写/搜工具均触发，同一会话按 mtime 去重，不重复刷上下文）。
interface RuleFileEntry {
  id: string
  relLabel: string
  paths: string[]
  always: boolean
  body: string
  mtimeMs: number
}

const RULE_DIR_NAMES = ['.claude/rules', '.aivoice/rules'] as const
const MAX_LAZY_RULES_CHARS = 18_000 // 单次工具结果最多附 1.8 万字新规则，超出留待下次触发，防一次 grep 灌入全部规则
const MAX_ALWAYS_RULES_CHARS = 20_000
const MAX_RULE_FILE_BODY_CHARS = 30_000
const sessionInjected = new Map<string, Map<string, number>>() // sessionKey -> (ruleFilePath -> 已注入 mtimeMs)
const ruleScanCache = new Map<string, { sig: string; entries: RuleFileEntry[] }>()

/** 花括号展开（支持一层或多层 {a,b}，上限 64 分支防爆炸） */
function expandBraces(pattern: string): string[] {
  const m = pattern.match(/\{([^{}]+)\}/)
  if (!m || m.index === undefined) return [pattern]
  const head = pattern.slice(0, m.index)
  const tail = pattern.slice(m.index + m[0].length)
  const parts = String(m[1] || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (!parts.length) return [head + tail]
  const out: string[] = []
  for (const part of parts) {
    for (const sub of expandBraces(head + part + tail)) {
      out.push(sub)
      if (out.length >= 64) return out
    }
  }
  return out
}

/** Claude Code paths glob：`**` 跨目录、`*` 单层、不支持含 `/` 前缀的 `*` 裸模式则匹配任意深度文件名 */
export function globRuleMatch(relPath: string, pattern: string): boolean {
  const norm = (s: string) => String(s || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const rel = norm(relPath)
  if (!rel || rel === '..' || rel.startsWith('../')) return false
  let p = norm(String(pattern || '').trim())
  if (!p) return false
  if (p.endsWith('/')) p += '**'
  const prefix = p.includes('/') ? '^' : '^(?:.*/)?'
  for (const ex of expandBraces(p)) {
    // **/ -> 占位2 -> (?:.*/)?；/** -> 占位3 -> (?:/.*)?（保证 server/** 同时匹配目录本身与内部文件）
    let body = ex
      .replace(/\*\*/g, '\u0001')
      .replace(/\u0001\//g, '\u0002')
      .replace(/\/\u0001/g, '\u0003')
      .replace(/\u0001/g, '.*')
    body = body.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
    body = body.replace(/\u0002/g, '(?:.*/)?').replace(/\u0003/g, '(?:/.*)?')
    try {
      if (new RegExp(prefix + body + '$', 'i').test(rel)) return true
    } catch { /* 忽略非法 glob */ }
  }
  return false
}

function unquoteRuleVal(v: string): string {
  const s = v.trim().replace(/\s+#.*$/, '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1).trim()
  return s
}

export function parseRuleMarkdown(raw: string): { paths: string[]; always: boolean; body: string } {
  const src = String(raw || '').replace(/\r\n/g, '\n')
  const m = src.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/)
  if (!m) return { paths: [], always: true, body: src.trim() }
  const fm = m[1] || ''
  const body = src.slice(m[0].length).trim()
  const lines = fm.split('\n')
  const paths: string[] = []
  let always = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] || ''
    const kv = line.match(/^(paths|alwaysApply|always)\s*:\s*(.*)$/)
    if (!kv) continue
    if (kv[1] === 'alwaysApply' || kv[1] === 'always') {
      if (/^(true|yes|1)$/i.test(kv[2]!.trim())) always = true
      continue
    }
    const val = kv[2]!.trim()
    if (val.startsWith('[') && val.endsWith(']')) {
      for (const part of val.slice(1, -1).split(',')) {
        const item = unquoteRuleVal(part)
        if (item) paths.push(item)
      }
    } else if (val) {
      for (const part of val.split(',')) {
        const item = unquoteRuleVal(part)
        if (item) paths.push(item)
      }
    } else {
      // YAML 多行列表：paths:\n  - "a/**"\n  - b/*
      while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1] || '')) {
        const item = unquoteRuleVal((lines[++i] || '').replace(/^\s+-\s+/, ''))
        if (item) paths.push(item)
      }
    }
  }
  return { paths: [...new Set(paths)], always: paths.length === 0 || always, body }
}

function collectMdFiles(dir: string, depth = 0): string[] {
  if (depth > 4) return []
  let ents: import('node:fs').Dirent[] = []
  try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const out: string[] = []
  for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...collectMdFiles(p, depth + 1))
    else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(p)
  }
  return out
}

function scanRuleFiles(base: string): RuleFileEntry[] {
  const files: string[] = []
  for (const rd of RULE_DIR_NAMES) files.push(...collectMdFiles(join(base, rd)))
  const sigParts: string[] = []
  const stats: Array<{ p: string; mtimeMs: number }> = []
  for (const p of files) {
    try {
      const st = statSync(p)
      if (st.isFile()) { sigParts.push(`${p}:${st.mtimeMs}:${st.size}`); stats.push({ p, mtimeMs: st.mtimeMs }) }
    } catch { /* 忽略 */ }
  }
  const sig = sigParts.join('|')
  const hit = ruleScanCache.get(base)
  if (hit && hit.sig === sig) return hit.entries
  const entries: RuleFileEntry[] = []
  for (const { p, mtimeMs } of stats) {
    try {
      const raw = readFileSync(p, 'utf-8')
      const parsed = parseRuleMarkdown(raw)
      if (!parsed.body) continue
      const relLabel = relative(base, p).split(sep).join('/')
      entries.push({
        id: p, relLabel, paths: parsed.paths, always: parsed.always,
        body: parsed.body.length > MAX_RULE_FILE_BODY_CHARS
          ? parsed.body.slice(0, MAX_RULE_FILE_BODY_CHARS) + `\n…（规则过长已截断，全文见 ${relLabel}）`
          : parsed.body,
        mtimeMs,
      })
    } catch { /* 单文件解析失败跳过 */ }
  }
  ruleScanCache.set(base, { sig, entries })
  if (ruleScanCache.size > 100) for (const k of [...ruleScanCache.keys()].slice(0, 30)) ruleScanCache.delete(k)
  return entries
}

/** 常驻规则（无 paths 或 alwaysApply: true）：由调用方拼进稳定 system 前缀（字节按文件签名稳定） */
export function alwaysRulesForSystem(wsPath: string): string {
  try {
    const base = resolve(wsPath)
    if (!existsSync(base) || !statSync(base).isDirectory()) return ''
    const entries = scanRuleFiles(base).filter((e) => e.always)
    if (!entries.length) return ''
    let out = ''
    for (const e of entries) {
      const chunk = `【常驻规则 ${e.relLabel}】\n${e.body}\n\n`
      if ((out + chunk).length > MAX_ALWAYS_RULES_CHARS) {
        out += `【常驻规则过多已截断，其余请按需读取规则目录文件】\n\n`
        break
      }
      out += chunk
    }
    return out ? `\n\n${out.trim()}` : ''
  } catch { return '' }
}

/** 稳定的工作区路径基准提示：只随工作区绝对路径变化，拼进 system 前缀。
 *  防止模型把工作区目录名（或其末两级路径）再次拼进相对路径，静默建出 <base>/<name>/<name>/... 嵌套目录。 */
export function workspacePathBaseRule(wsPath: string): string {
  try {
    const base = resolve(wsPath)
    const name = basename(base)
    if (!name) return ''
    const parentName = basename(resolve(base, '..'))
    const prefixes = parentName && parentName !== name
      ? `\`${name}/\` 或 \`${parentName}/${name}/\``
      : `\`${name}/\``
    return `\n\n【工作区路径基准（必须遵循）】当前工作区根目录就是 \`${base}\`（目录名 \`${name}\`）。所有 ws_* 工具参数与 shell 命令里的相对路径一律以该根目录为起点，禁止再重复拼入 ${prefixes} 前缀：写 \`_tmp_ref/a.png\` 而不是 \`${name}/_tmp_ref/a.png\`${parentName && parentName !== name ? ` 或 \`${parentName}/${name}/_tmp_ref/a.png\`` : ''}。项目文档里写的「工作副本：<路径>/」若指当前工作区本身，同样不要带进相对路径。`
  } catch {
    return ''
  }
}

/** 规范化工作区内相对路径为正斜杠相对路径；越界返回 '' */
function normalizeWorkspaceRel(base: string, raw: string): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  const abs = resolve(base, s)
  if (abs !== base && !abs.startsWith(base + sep)) return ''
  if (abs === base) return ''
  return relative(base, abs).split(sep).join('/')
}

/** 子目录 AGENTS.md / AGENT.md / CLAUDE.md / aivoice.md 文件（跳过根目录，与 pathRules 同优先级与截断） */
function dirGuideEntriesForRel(base: string, rel: string): Array<{ key: string; text: string }> {
  const parts = rel ? rel.split('/') : []
  const out: Array<{ key: string; text: string; depth: number }> = []
  // k = parts.length 时也查一层（兼容传入目录路径，多查一个不存在的子文件目录开销极小且 existsSync 快）
  for (let k = 1; k <= Math.max(parts.length, 1); k++) {
    const dirSegs = parts.slice(0, k)
    if (!dirSegs.length) continue
    const curDir = join(base, ...dirSegs)
    for (const name of GUIDE_NAMES) {
      const gp = join(curDir, name)
      if (!existsSync(gp)) continue
      try {
        if (!statSync(gp).isFile()) break
        let txt = readFileSync(gp, 'utf-8').slice(0, 3000).trim()
        if (txt.length >= 3000) txt += `\n…（目录规范超 3000 字截断，全文用 ws_read_file 读 ${dirSegs.join('/')}/${name}）`
        if (txt) out.push({ key: gp, text: `【目录规范 ${dirSegs.join('/')}/${name}】\n${txt}`, depth: k })
      } catch { /* 忽略 */ }
      break // 一个目录只取优先级最高的一份
    }
  }
  out.sort((a, b) => a.depth - b.depth || a.key.localeCompare(b.key))
  return out.map(({ key, text }) => ({ key, text }))
}

/**
 * 按工具触碰的路径收集懒加载规则（子目录 AGENTS.md + 命中 paths 的规则文件）。
 * 按 sessionKey 记录已注入文件 mtime：同会话内容未变不重复附；规则块只附在工具结果尾部，不进 system 前缀。
 */
export function lazyRulesForToolPaths(
  wsId: string,
  wsPath: string,
  relPaths: string[],
  opts: { sessionKey?: string } = {},
): string {
  void wsId
  try {
    const base = resolve(wsPath)
    if (!existsSync(base) || !statSync(base).isDirectory()) return ''
    const rels = [...new Set(relPaths.map((r) => normalizeWorkspaceRel(base, r)).filter(Boolean))]
    if (!rels.length) return ''
    const sessionKey = String(opts.sessionKey || '').trim()
    let seenMap: Map<string, number> | null = null
    if (sessionKey) {
      seenMap = sessionInjected.get(sessionKey) || new Map<string, number>()
      sessionInjected.set(sessionKey, seenMap)
      if (sessionInjected.size > 200) {
        const oldest = sessionInjected.keys().next().value
        if (oldest !== undefined) sessionInjected.delete(oldest)
      }
    }
    const alreadyInjected = (id: string, mtimeMs: number): boolean => {
      if (!seenMap) return false
      return seenMap.get(id) === mtimeMs
    }
    const markInjected = (id: string, mtimeMs: number) => {
      if (!seenMap) return
      if (seenMap.size > 500) for (const k of [...seenMap.keys()].slice(0, 100)) seenMap.delete(k)
      seenMap.set(id, mtimeMs)
    }

    const chunks: string[] = []
    const emitted = new Set<string>()
    // 1) 子目录 AGENTS.md 懒加载（深度浅到深）
    const guides: Array<{ key: string; text: string; depth: number; mtimeMs: number }> = []
    for (const rel of rels) {
      for (const g of dirGuideEntriesForRel(base, rel)) {
        if (emitted.has(g.key)) continue
        emitted.add(g.key)
        let mt = 0
        try { mt = statSync(g.key).mtimeMs } catch { /* 默认 0 */ }
        guides.push({ ...g, depth: g.key.split(sep).length, mtimeMs: mt })
      }
    }
    guides.sort((a, b) => a.depth - b.depth || a.key.localeCompare(b.key))
    for (const g of guides) {
      if (alreadyInjected(g.key, g.mtimeMs)) continue
      chunks.push(g.text)
      markInjected(g.key, g.mtimeMs)
    }

    // 2) .claude/rules 等 paths 规则（按规则文件相对路径排序，输出字节稳定）
    const matched: RuleFileEntry[] = []
    for (const e of scanRuleFiles(base)) {
      if (e.always || !e.paths.length) continue
      const hit = rels.some((rel) => e.paths.some((p) => globRuleMatch(rel, p) || globRuleMatch(rel + '/_sub_', p)))
      if (hit) matched.push(e)
    }
    matched.sort((a, b) => a.relLabel.localeCompare(b.relLabel))

    let totalLen = chunks.reduce((n, s) => n + s.length + 2, 0)
    for (const e of matched) {
      if (alreadyInjected(e.id, e.mtimeMs)) continue
      let body = e.body
      let truncated = false
      const piece = () => `【按需规则 ${e.relLabel}（命中路径 paths，修改对应代码须遵守）】\n${body}`
      if (totalLen + piece().length + 2 > MAX_LAZY_RULES_CHARS && totalLen > 0) continue // 本次装不下则不标已注入，留给下次
      if (body.length > MAX_LAZY_RULES_CHARS) { body = body.slice(0, MAX_LAZY_RULES_CHARS - 120); truncated = true }
      const text = truncated
        ? `【按需规则 ${e.relLabel}（命中路径 paths，修改对应代码须遵守）】\n${body}\n…（单块超长已截断，完整文件用 ws_read_file 读 ${e.relLabel}）`
        : piece()
      totalLen += text.length + 2
      chunks.push(text)
      markInjected(e.id, e.mtimeMs)
    }
    return chunks.length ? `\n\n${chunks.join('\n\n')}` : ''
  } catch { return '' }
}

export function clearWorkspaceContextCache(): void {
  overviewCache.clear()
  pathRulesCache.clear()
  rootGuideCache.clear()
  ruleScanCache.clear()
  sessionInjected.clear()
}
