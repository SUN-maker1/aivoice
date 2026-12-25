// 工程地图 + 按需检索（对齐 ios/repomap.py），零依赖，按 mtime+size 增量缓存。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.py', '.go', '.rs', '.java', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.php', '.rb', '.swift', '.kt', '.scala', '.lua', '.sql'])
const SKIP_DIRS = new Set(['.git', '.svn', '.hg', 'node_modules', '__pycache__', 'dist', 'build', 'out', 'target', 'vendor_min', '.venv', 'venv', '.idea', '.vscode', '__pypackages__', 'coverage'])
const SKIP_DIR_RE = /^(?:dist|build|out|release|coverage|target|bundle)(?:[-_.].*)?$/i
const ENTRY_HINTS = ['main', 'index', 'app', 'server', 'cli', '__init__', 'makefile', 'readme']
const MAX_FILES = 900
const SCAN_FILES = 20000
const MAX_CHARS = 14000

type Doc = { rel: string; stem: string; syms: [number, string][]; imports: string[]; lines: number; text: string; score?: number }

const defPatterns: { [k: string]: RegExp[] } = {
  py: [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm, /^\s*class\s+([A-Za-z_]\w*)/gm],
  js: [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm, /^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/gm, /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\(|async|function)/gm],
  c: [/^\s*[\w\s\*]+?\b([A-Za-z_]\w*)\s*\([^;{}]*\)\s*\{/gm, /^\s*(?:extern\s+)?[\w\s\*]+?\b([A-Za-z_]\w*)\s*\(/gm, /^\s*#define\s+([A-Za-z_]\w*)/gm],
}
const jsPats: RegExp[] = defPatterns.js!
const cPats: RegExp[] = defPatterns.c!
defPatterns.ts = jsPats
defPatterns.tsx = jsPats
defPatterns.jsx = jsPats
defPatterns.mjs = jsPats
defPatterns.cjs = jsPats
defPatterns.go = cPats
defPatterns.rs = cPats
defPatterns.java = cPats
defPatterns.cpp = cPats
defPatterns.cs = cPats
const importPatterns = [
  /(?:from|import)\s+[\w./\\-]*?([\w-]{3,})\s*(?:;|\n|$|=)/gm,
  /require\(\s*['"]([\w./\\-]+)['"]\s*\)/g,
  /#include\s*[<"]([\w./\\-]+)[>"]/g,
]

function kind(path: string): string {
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase()
  return ext ? ext.slice(1) : 'txt'
}
function sourceFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    if (depth > 40 || out.length >= SCAN_FILES) return
    let entries: import('node:fs').Dirent[]
    try { entries = readdirSync(dir, { withFileTypes: true }) as import('node:fs').Dirent[] } catch { return }
    const dirs = entries.filter((e) => e.isDirectory() && !SKIP_DIRS.has(String(e.name)) && !SKIP_DIR_RE.test(String(e.name)) && !String(e.name).startsWith('.')).slice(0, 40)
    for (const e of entries) {
      if (out.length >= SCAN_FILES) break
      if (!e.isFile()) continue
      const ename = String(e.name)
      if (!EXTS.has(ename.slice(ename.lastIndexOf('.')).toLowerCase())) continue
      const p = join(dir, ename)
      try { if (statSync(p).size > 400_000) continue } catch { continue }
      out.push(p)
    }
    for (const d of dirs) walk(join(dir, d.name), depth + 1)
  }
  walk(root, 0)
  if (out.length <= MAX_FILES) return out
  const now = Date.now()
  const rank = (p: string) => {
    const rel = relative(root, p).replace(/\\/g, '/')
    const stem = p.split(/[\\/]/).pop()?.replace(/\.\w+$/, '').toLowerCase() || ''
    let score = 0
    if (ENTRY_HINTS.some((h) => stem.includes(h))) score += 30
    score += Math.max(0, 12 - rel.split('/').length * 2 + 10)
    try { score += Math.max(0, 10 - (now - statSync(p).mtimeMs) / 86400000) } catch { /* 忽略 */ }
    if (['test', 'spec', 'fixture', 'generated', '.min.', 'vendor'].some((x) => rel.toLowerCase().includes(x))) score -= 12
    return { rel, score }
  }
  return out.map(rank).sort((a, b) => (b.score - a.score) || a.rel.localeCompare(b.rel)).slice(0, MAX_FILES).map((x) => join(root, x.rel))
}
const docCache = new Map<string, Map<string, { mtime: number; size: number; doc: Doc }>>()
function loadDocs(root: string, files: string[]): Doc[] {
  const key = resolve(root)
  let cache = docCache.get(key)
  if (!cache) { cache = new Map(); docCache.set(key, cache) }
  const docs: Doc[] = []
  const seen = new Set<string>()
  for (const f of files) {
    let st: ReturnType<typeof statSync>
    try { st = statSync(f) } catch { continue }
    const rel = relative(root, f).replace(/\\/g, '/')
    seen.add(rel)
    const hit = cache.get(rel)
    if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) { docs.push(hit.doc); continue }
    let text: string
    try { text = readFileSync(f, 'utf-8') } catch { continue }
    const doc: Doc = {
      rel, stem: (f.split(/[\\/]/).pop() || '').replace(/\.\w+$/, '').toLowerCase(),
      syms: symbols(text, kind(f)), imports: importsOf(text),
      lines: text.split('\n').length, text: text.slice(0, 200_000),
    }
    cache.set(rel, { mtime: st.mtimeMs, size: st.size, doc })
    docs.push(doc)
  }
  if (cache.size > seen.size * 2) for (const r of [...cache.keys()]) if (!seen.has(r)) cache.delete(r)
  return docs
}
function symbols(text: string, k: string, limit = 14): [number, string][] {
  const pats: RegExp[] = defPatterns[k] || cPats
  const hits: [number, number, string][] = []
  for (const pat of pats) {
    pat.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = pat.exec(text)) !== null) {
      const line = text.slice(0, m.index).split('\n').length
      hits.push([line, m.index, m[1] || ''])
    }
  }
  hits.sort((a, b) => a[1] - b[1])
  const seen = new Set<string>()
  const stop = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'watch', 'computed', 'function', 'class', 'const'])
  const uniq: [number, string][] = []
  for (const [line, , name] of hits) {
    if (seen.has(name) || stop.has(name.toLowerCase())) continue
    seen.add(name)
    uniq.push([line, name])
    if (uniq.length >= limit) break
  }
  return uniq
}

const JS_OUTLINE_EXTRA: RegExp[] = [
  /^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*[=:]/gm,
  /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
]
const OUTLINE_EXTRA: Record<string, RegExp[]> = {}
for (const ek of ['ts', 'tsx', 'js', 'jsx', 'vue', 'mjs', 'cjs']) OUTLINE_EXTRA[ek] = JS_OUTLINE_EXTRA
function outlineSyms(text: string, path: string, limit: number): [number, string][] {
  const k = kind(path)
  const base = symbols(text, k, limit)
  const extraPats = OUTLINE_EXTRA[k]
  if (!extraPats) return base
  const all: [number, number, string][] = base.map(([line, name], idx) => [line, idx, name])
  for (const pat of extraPats) {
    pat.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = pat.exec(text)) !== null) {
      const line = text.slice(0, m.index).split('\n').length
      all.push([line, 100000 + m.index, m[1] || ''])
    }
  }
  all.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]))
  const seen = new Set<string>()
  const out: [number, string][] = []
  for (const [line, , name] of all) {
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push([line, name])
    if (out.length >= limit) break
  }
  return out
}

/** 编辑器符号大纲：当前文件内最多 400 个顶层定义（函数/类/常量/interface/type，按行号升序） */
export function fileOutline(text: string, path: string): { name: string; line: number }[] {
  return outlineSyms(String(text || ''), path, 400).map(([line, name]) => ({ name, line })).sort((a, b) => a.line - b.line)
}

/** 工作区符号名检索（复用 mtime 缓存文档，精确 > 前缀 > 子串） */
export function workspaceSymbolSearch(root: string, query: string, limit = 60): { name: string; path: string; line: number }[] {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return []
  const docs = loadDocs(root, sourceFiles(root))
  const out: { name: string; path: string; line: number; score: number }[] = []
  for (const d of docs) {
    for (const [line, name] of outlineSyms(d.text, d.rel, 100)) {
      const nl = name.toLowerCase()
      if (!nl.includes(q)) continue
      const score = (nl === q ? 100 : nl.startsWith(q) ? 60 : 20) - Math.min(10, d.rel.split('/').length)
      out.push({ name, path: d.rel, line, score })
    }
  }
  out.sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path) || a.line - b.line)
  const seen = new Set<string>()
  const uniq: { name: string; path: string; line: number }[] = []
  for (const it of out) {
    const k = `${it.name}|${it.path}|${it.line}`
    if (seen.has(k)) continue
    seen.add(k)
    uniq.push({ name: it.name, path: it.path, line: it.line })
    if (uniq.length >= Math.max(1, Math.min(200, limit))) break
  }
  return uniq
}
function importsOf(text: string): string[] {
  const names = new Set<string>()
  for (const pat of importPatterns) {
    pat.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = pat.exec(text)) !== null) {
      let raw = (m[1] || '').replace(/\\/g, '/').split('/').pop() || ''
      raw = raw.replace(/\.\w+$/, '')
      if (raw.length >= 3) names.add(raw.toLowerCase())
    }
  }
  return [...names].sort()
}
function signature(files: string[]): string {
  try {
    const st = files.map((f) => { const s = statSync(f); return [s.mtimeMs, s.size] as [number, number] })
    return `${files.length}:${Math.max(0, ...st.map((x) => x[0]))}:${st.reduce((a, x) => a + x[1], 0)}`
  } catch { return String(files.length) }
}
const mapCache = new Map<string, { now: number; sig: string; out: string }>()

export function buildMap(root: string, budget = MAX_CHARS): string {
  const key = resolve(root)
  let files: string[]
  try { files = sourceFiles(root) } catch { return '' }
  if (!files.length) return ''
  const sig = signature(files)
  const hit = mapCache.get(key)
  const now = Date.now()
  if (hit && now - hit.now < 300000 && hit.sig === sig) return hit.out
  const docs = loadDocs(root, files)
  const nameDocs = new Map<string, string[]>()
  for (const d of docs) for (const [, sym] of d.syms) {
    const k = sym.toLowerCase()
    if (!nameDocs.has(k)) nameDocs.set(k, [])
    nameDocs.get(k)!.push(d.rel)
  }
  for (const d of docs) {
    const refs = d.imports.reduce((n, x) => n + Math.max(0, (nameDocs.get(x)?.length || 0) - 1), 0)
    const entry = ENTRY_HINTS.some((h) => d.stem.includes(h)) ? 6 : 0
    const depth = d.rel.split('/').length
    d.score = refs * 3 + entry + Math.max(0, 8 - depth) + Math.min(6, Math.floor(d.syms.length / 3))
  }
  docs.sort((a, b) => ((b.score || 0) - (a.score || 0)) || a.rel.localeCompare(b.rel))
  const lines: string[] = []
  for (const d of docs.slice(0, 60)) {
    if (lines.reduce((n, x) => n + x.length + 1, 0) > budget) break
    const syms = d.syms.slice(0, 8).map(([ln, n]) => `${n}:${ln}`).join(', ')
    lines.push(`${d.rel} (${d.lines} 行)` + (syms ? ` · ${syms}` : ''))
  }
  let body = lines.join('\n')
  if (body.length > budget) body = body.slice(0, budget) + '\n…（地图已截断）'
  const out = '\n\n【工程地图（自动提取，按引用热度排序；更深的符号用 ws_symbols 查）】\n'
    + body + '\n说明：地图只是路标，改代码前先用 ws_read_file 读真实内容；不要按地图里的行号盲改。'
  mapCache.set(key, { now, sig, out })
  return out
}

export function find(query: string, root: string, limit = 12): { rel: string; score: number; hits: string[] }[] {
  const q = (String(query || '').match(/[\w\u4e00-\u9fff-]{2,}/g) || []).map((x) => x.toLowerCase()).slice(0, 8)
  if (!q.length) return []
  const docs = loadDocs(root, sourceFiles(root))
  const out: { rel: string; score: number; hits: string[] }[] = []
  for (const d of docs) {
    const low = d.text.toLowerCase()
    let score = 0
    for (const tok of q) {
      if (d.stem.includes(tok)) score += 8
      if (d.rel.toLowerCase().includes(tok)) score += 3
      score += Math.min(20, low.split(tok).length - 1)
    }
    if (score <= 0) continue
    const hits: string[] = []
    let i = 1
    for (const line of d.text.split('\n')) {
      if (q.some((tok) => line.toLowerCase().includes(tok))) hits.push(`${i}: ${line.trim().slice(0, 160)}`)
      if (hits.length >= 3) break
      i++
    }
    out.push({ rel: d.rel, score, hits })
  }
  out.sort((a, b) => b.score - a.score)
  return out.slice(0, limit)
}
