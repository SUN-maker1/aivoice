// WorkBuddy FileChanged 对齐：基于 fs.watch 的工作区文件监听 + file_changed Hooks 并行派发。
// 核心安全设计：用文件内容哈希做基线（内部 AI 写入立即登记基线），只在磁盘字节真正变化时才派发；
// 防抖合并突发写入（含原子保存 rename），hook 进程并发池限流，结果通过尾部注入进入下一轮上下文（不擅自起 LLM 轮）。
import { watch, existsSync, statSync, readFileSync, type FSWatcher } from 'node:fs'
import { resolve, relative, dirname, basename, sep, isAbsolute, extname } from 'node:path'
import { createHash } from 'node:crypto'
import { loadConfig, type ConfigStore } from '../../config.js'
import type { SessionStore } from '../../store.js'
import { normHooks, runHookEntriesAsync } from './extensions.js'

export interface FileWatchServiceDeps {
  store: ConfigStore
  sessions: SessionStore
  dataDir?: string
}

export interface FileWatchServiceOptions {
  debounceMs?: number
  reconcileMs?: number
  maxWorkspaces?: number
  maxConcurrentHooks?: number
  hookCooldownMs?: number
}

export interface FileWatchBindingPlan {
  key: string
  wsId: string
  wsRoot: string
  relBase: string
  watchDir: string
  recursive: boolean
}

type BaselineEntry = { sig: string; source: 'internal' | 'external'; ts: number }

interface PendingNote {
  files: Map<string, number>
  contexts: string[]
}

interface ActiveWatcher extends FileWatchBindingPlan {
  handle: FSWatcher
}

const NOISE_SEGMENTS = new Set([
  '.git', 'node_modules', 'dist', '_verify_data', '_uicheck', '.vite', '.next',
  '__pycache__', '.cache', '.turbo', 'coverage', '.idea',
])
const MAX_HASH_BYTES = 512 * 1024
const MAX_PENDING_FILES = 200
const HASH_MISSING = '__missing__'

const baselines = new Map<string, BaselineEntry>()
const pendingNotes = new Map<string, PendingNote>()
const commandWindows = new Map<string, { count: number; touched: Set<string> }>()

function normAbs(p: string): string {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

function escapeRegExp(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

export function globPatternToRegExp(pattern: string): RegExp {
  const p = toPosix(pattern)
  let out = ''
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]!
    if (ch === '*') {
      if (p[i + 1] === '*') {
        i++
        if (p[i + 1] === '/') { i++; out += '(?:[^/]+/)*' } else out += '.*'
      } else out += '[^/]*'
    } else if (ch === '?') out += '[^/]'
    else out += escapeRegExp(ch)
  }
  return new RegExp(`^${out}$`, 'i')
}

/** matcher 支持 * / *.ts / src/**、逗号或 WorkBuddy 风格竖线分隔；非通配项同时匹配文件名与相对路径。 */
export function matchFileWatchPattern(matcher: string, relPath: string, absPath = ''): boolean {
  const m = String(matcher || '*').trim()
  if (!m || m === '*') return true
  const relPosix = toPosix(relPath)
  const base = basename(relPath)
  const absPosix = toPosix(absPath)
  const ci = process.platform === 'win32'
  for (const rawPart of m.split(/[,|]/)) {
    const part = toPosix(rawPart.trim().replace(/^\.\//, ''))
    if (!part) continue
    if (part === '*') return true
    const hasWild = part.includes('*') || part.includes('?')
    if (!hasWild) {
      const a = ci ? part.toLowerCase() : part
      const r = ci ? relPosix.toLowerCase() : relPosix
      const b = ci ? base.toLowerCase() : base
      if (a === r || a === b || r.endsWith('/' + a)) return true
      continue
    }
    const re = globPatternToRegExp(part)
    if (re.test(relPosix) || re.test(base)) return true
    if (part.includes(':') && re.test(absPosix)) return true
  }
  return false
}

export function isWatchNoisePath(relPath: string, absPath = '', dataDir = ''): boolean {
  const relPosix = toPosix(relPath)
  const segs = relPosix.split('/').filter(Boolean)
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i]!
    if (NOISE_SEGMENTS.has(s) || s.startsWith('dist-electron')) return true
  }
  const name = basename(relPath)
  if (NOISE_SEGMENTS.has(name) || name.startsWith('dist-electron') && !name.includes('.')) return true
  if (/\.(tmp|bak|swp|swx|part|crdownload|download|db|db-wal|db-shm|sqlite|sqlite-wal|sqlite-shm|log)$/i.test(name)) return true
  if (name.endsWith('~') || name === '.DS_Store' || name === 'Thumbs.db') return true
  if (dataDir && normAbs(absPath).startsWith(normAbs(dataDir) + sep)) return true
  return false
}

/** paths 为空表示整个工作区；支持目录、单个文件和 glob 范围（限定在工作区内，除非显式传绝对路径）。 */
export function hookPathsScopeAllows(hook: Record<string, any>, absPath: string, wsRoot: string): boolean {
  const paths = Array.isArray(hook.paths)
    ? hook.paths.map((p: unknown) => String(p || '').trim()).filter(Boolean)
    : []
  if (!paths.length) return true
  const nTarget = normAbs(absPath)
  const relPosix = toPosix(relative(wsRoot, absPath))
  const absPosix = toPosix(absPath)
  for (const raw of paths) {
    if (raw.includes('*') || raw.includes('?')) {
      const re = globPatternToRegExp(raw.replace(/^\.\//, ''))
      if (isAbsolute(raw)) { if (re.test(absPosix)) return true }
      else if (!relPosix.startsWith('..') && re.test(relPosix)) return true
      continue
    }
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(wsRoot, raw)
    const nBase = normAbs(abs)
    if (nTarget === nBase || nTarget.startsWith(nBase + sep)) return true
  }
  return false
}

export function fileContentSignature(absPath: string): string {
  try {
    const st = statSync(absPath)
    if (!st.isFile()) return HASH_MISSING
    if (st.size <= MAX_HASH_BYTES) {
      return 'sha256:' + createHash('sha256').update(readFileSync(absPath)).digest('hex')
    }
    return `stat:${st.size}:${Math.round(st.mtimeMs)}`
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return HASH_MISSING
    return ''
  }
}

/** AI 文件工具写完磁盘后立即登记当前内容基线，阻止自身落盘触发 file_changed。 */
export function markInternalFileWrite(absPath: string): void {
  if (!absPath) return
  try {
    const sig = fileContentSignature(absPath)
    if (!sig) return
    baselines.set(normAbs(absPath), { sig, source: 'internal', ts: Date.now() })
    while (baselines.size > 10_000) baselines.delete(baselines.keys().next().value as string)
  } catch { /* 忽略 */ }
}

/** AI 跑 Shell 命令期间命中的路径先挂起，命令结束统一刷成内部基线，避免脚本/格式化器自触发循环。 */
export function beginInternalCommandWrites(wsRoot: string): void {
  const key = normAbs(wsRoot)
  const cur = commandWindows.get(key)
  if (cur) cur.count += 1
  else commandWindows.set(key, { count: 1, touched: new Set() })
}

export function endInternalCommandWrites(wsRoot: string): void {
  const key = normAbs(wsRoot)
  const cur = commandWindows.get(key)
  if (!cur) return
  cur.count -= 1
  if (cur.count > 0) return
  commandWindows.delete(key)
  for (const abs of cur.touched) {
    const sig = fileContentSignature(abs)
    if (sig) baselines.set(normAbs(abs), { sig, source: 'internal', ts: Date.now() })
  }
}

function insideCommandWindow(absPath: string): boolean {
  if (!commandWindows.size) return false
  const n = normAbs(absPath)
  for (const [rootKey, win] of commandWindows) {
    if (n === rootKey || n.startsWith(rootKey + sep)) { win.touched.add(absPath); return true }
  }
  return false
}

export function drainFileWatchNotes(wsId: string): string {
  const note = wsId ? pendingNotes.get(wsId) : undefined
  if (!note || (!note.files.size && !note.contexts.length)) return ''
  pendingNotes.delete(wsId)
  const parts: string[] = []
  if (note.files.size) {
    const lines = [...note.files.entries()].slice(0, 20).map(([rel, count]) =>
      `- ${rel}${count > 1 ? `（累计 ${count} 次）` : ''}`)
    parts.push(`【FileChanged 外部文件变动】自上一轮以来，工作区这些文件被外部程序/手动修改（非当前 AI 工具写入），相关 file_changed 钩子已触发：\n${lines.join('\n')}\n接下来如需修改这些文件，请先读取磁盘最新内容再改，避免覆盖外部刚写入的改动。`)
  }
  const ctx = note.contexts.join('\n').slice(0, 5000).trim()
  if (ctx) parts.push(`【file_changed 钩子反馈】\n${ctx}`)
  return parts.join('\n\n')
}

function nearestExistingDir(p: string): string {
  let cur = resolve(p)
  for (let i = 0; i < 40; i++) {
    try { if (statSync(cur).isDirectory()) return cur } catch { /* continue */ }
    const up = dirname(cur)
    if (up === cur) return cur
    cur = up
  }
  return cur
}

/** 把 hooks 的 paths 展开成物理 fs.watch 绑定（相同目录+递归方式去重合并）。 */
export function planFileWatchBindings(
  hooksIn: any[],
  workspaces: Array<{ id: string; path: string }>,
  opts: { maxWorkspaces?: number } = {},
): FileWatchBindingPlan[] {
  const maxWs = opts.maxWorkspaces ?? 16
  const wsList = workspaces.filter((w) => w && w.id && w.path).slice(0, maxWs)
  const out = new Map<string, FileWatchBindingPlan>()
  const add = (b: FileWatchBindingPlan) => { if (!out.has(b.key)) out.set(b.key, b) }
  const relBaseFor = (wsRoot: string, abs: string, fallback: string): string => {
    const rel = relative(wsRoot, abs)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) ? wsRoot : fallback
  }

  for (const h of hooksIn) {
    if (!h || h.enabled !== true || h.event !== 'file_changed') continue
    const targetWs = h.ws_id ? wsList.filter((w) => w.id === String(h.ws_id)) : wsList
    const paths = Array.isArray(h.paths) ? h.paths.map((p: unknown) => String(p || '').trim()).filter(Boolean) : []
    for (const ws of targetWs) {
      if (!paths.length) {
        const watchDir = resolve(ws.path)
        const key = `${ws.id}\0${watchDir}\0true`
        add({ key, wsId: ws.id, wsRoot: ws.path, relBase: ws.path, watchDir, recursive: true })
        continue
      }
      for (const raw of paths) {
        const abs = isAbsolute(raw) ? resolve(raw) : resolve(ws.path, raw)
        if (!isAbsolute(raw)) {
          const relCheck = relative(ws.path, abs)
          if (relCheck.startsWith('..') || isAbsolute(relCheck)) continue
        }
        const existingDir = existsSync(abs) ? (() => { try { return statSync(abs).isDirectory() } catch { return false } })() : false
        const existingFile = existsSync(abs) ? (() => { try { return statSync(abs).isFile() } catch { return false } })() : false
        let watchDir = abs
        let recursive = true
        let relBase = relBaseFor(ws.path, abs, abs)
        if (existingFile || (!existingDir && (raw.includes('*') || raw.includes('?') ? false : extname(abs) !== ''))) {
          watchDir = dirname(abs)
          recursive = false
          relBase = relBaseFor(ws.path, abs, watchDir)
        } else {
          watchDir = nearestExistingDir(abs)
          relBase = relBaseFor(ws.path, watchDir, watchDir)
        }
        if (!existsSync(watchDir)) continue
        const key = `${ws.id}\0${watchDir}\0${recursive}\0${relBase}`
        add({ key, wsId: ws.id, wsRoot: ws.path, relBase, watchDir, recursive })
      }
    }
  }
  return [...out.values()]
}

export interface FileWatchService {
  sync: () => void
  flushNow: () => Promise<void>
  status: () => Record<string, any>
  dispose: () => void
}

export function createFileWatchService(deps: FileWatchServiceDeps, options: FileWatchServiceOptions = {}): FileWatchService {
  const debounceMs = Math.max(20, options.debounceMs ?? 400)
  const reconcileMs = Math.max(500, options.reconcileMs ?? 5000)
  const maxConcurrentHooks = Math.max(1, options.maxConcurrentHooks ?? 4)
  const hookCooldownMs = Math.max(0, options.hookCooldownMs ?? 1000)
  const dataDir = deps.dataDir || deps.store.dataDir || ''

  const active = new Map<string, ActiveWatcher>()
  const pending = new Map<string, { absPath: string; relPath: string; wsId: string; wsRoot: string; relBase: string; changeType: string }>()
  let debounceTimer: NodeJS.Timeout | null = null
  let debounceStartedAt = 0
  let reconcileTimer: NodeJS.Timeout | null = null
  let disposed = false
  let flushing: Promise<void> | null = null
  let lastErrors: Array<{ watchDir: string; error: string }> = []
  const recent: Array<Record<string, any>> = []
  const lastHookRun = new Map<string, number>()
  let totalDispatched = 0

  function pushRecent(entry: Record<string, any>): void {
    recent.unshift({ at: new Date().toISOString(), ...entry })
    if (recent.length > 50) recent.length = 50
  }

  function addNote(wsId: string, relPath: string, contextText: string): void {
    if (!wsId) return
    let note = pendingNotes.get(wsId)
    if (!note) { note = { files: new Map(), contexts: [] }; pendingNotes.set(wsId, note) }
    note.files.set(relPath, (note.files.get(relPath) || 0) + 1)
    while (note.files.size > 40) note.files.delete(note.files.keys().next().value as string)
    const ctx = String(contextText || '').trim()
    if (ctx) {
      note.contexts.push(ctx.slice(0, 3000))
      if (note.contexts.length > 20) note.contexts.shift()
    }
  }

  function relevantHooksForEvent(hooks: any[], relPath: string, absPath: string, wsId: string, wsRoot: string): any[] {
    return hooks.filter((h) =>
      h.enabled === true && h.event === 'file_changed' &&
      (!h.ws_id || String(h.ws_id) === wsId) &&
      hookPathsScopeAllows(h, absPath, wsRoot) &&
      matchFileWatchPattern(String(h.matcher || '*'), relPath, absPath),
    )
  }

  function handleRawEvent(binding: ActiveWatcher, eventType: string, filename: string | Buffer | null): void {
    if (disposed || filename == null) return
    const relFromWatch = String(filename)
    if (!relFromWatch) return
    const absPath = resolve(binding.watchDir, relFromWatch)
    const relToWs = relative(binding.relBase, absPath)
    if (relToWs.startsWith('..') || isAbsolute(relToWs)) {
      // 非递归监听文件父目录时可能收到兄弟文件事件，仅放行 paths 明确命中的路径
      const probeHooks = currentHooks().filter((h) => !h.ws_id || String(h.ws_id) === binding.wsId)
      if (!probeHooks.some((h) => hookPathsScopeAllows(h, absPath, binding.wsRoot))) return
    }
    const relPath = toPosix(relative(binding.relBase, absPath))
    if (isWatchNoisePath(relPath, absPath, dataDir)) return
    if (insideCommandWindow(absPath)) return
    const hooks = currentHooks().filter((h) => !h.ws_id || String(h.ws_id) === binding.wsId)
    const matched = relevantHooksForEvent(hooks, relPath, absPath, binding.wsId, binding.wsRoot)
    if (!matched.length) return

    const mapKey = normAbs(absPath)
    const prev = pending.get(mapKey)
    if (prev) prev.changeType = eventType
    else {
      if (pending.size >= MAX_PENDING_FILES) return
      pending.set(mapKey, { absPath, relPath, wsId: binding.wsId, wsRoot: binding.wsRoot, relBase: binding.relBase, changeType: eventType })
    }
    if (!debounceTimer) {
      debounceStartedAt = Date.now()
      debounceTimer = setTimeout(() => { void flushNow() }, debounceMs)
      debounceTimer.unref?.()
    }
  }

  let hooksCache: { at: number; hooks: any[] } | null = null
  function currentHooks(): any[] {
    const now = Date.now()
    if (hooksCache && now - hooksCache.at < 1000) return hooksCache.hooks
    let list: any[] = []
    try {
      list = normHooks(loadConfig(deps.store)).filter((h) => h.event === 'file_changed')
    } catch { list = [] }
    hooksCache = { at: now, hooks: list }
    return list
  }

  function readWorkspaces(): Array<{ id: string; path: string }> {
    try {
      const rows = deps.sessions.open().prepare('SELECT id, path FROM workspaces ORDER BY ts DESC LIMIT 32').all() as any[]
      return rows.filter((r) => r?.id && r?.path && existsSync(String(r.path)))
        .map((r) => ({ id: String(r.id), path: resolve(String(r.path)) }))
    } catch { return [] }
  }

  function sync(): void {
    if (disposed) return
    hooksCache = null
    lastErrors = []
    const hooks = currentHooks().filter((h) => h.enabled === true)
    const desired = new Map<string, FileWatchBindingPlan>()
    for (const b of planFileWatchBindings(hooks, readWorkspaces(), { maxWorkspaces: options.maxWorkspaces ?? 16 })) {
      desired.set(b.key, b)
    }
    for (const [key, w] of active) {
      if (!desired.has(key)) {
        try { w.handle.close() } catch { /* ignore */ }
        active.delete(key)
      }
    }
    for (const [key, plan] of desired) {
      if (active.has(key)) continue
      try {
        const handle = watch(plan.watchDir, { recursive: plan.recursive }, (ev, fn) => {
          const w = active.get(key)
          if (w) handleRawEvent(w, String(ev || 'change'), fn)
        })
        handle.on('error', (err: any) => {
          lastErrors.push({ watchDir: plan.watchDir, error: String(err?.message || err) })
        })
        handle.unref?.()
        active.set(key, { ...plan, handle })
      } catch (err: any) {
        lastErrors.push({ watchDir: plan.watchDir, error: String(err?.message || err) })
      }
    }
  }

  async function runPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
    let idx = 0
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (idx < items.length) {
        const cur = items[idx++]
        if (cur !== undefined) await worker(cur)
      }
    })
    await Promise.all(runners)
  }

  async function flushInner(): Promise<void> {
    if (disposed || !pending.size) return
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
    const batch = [...pending.values()].slice(0, MAX_PENDING_FILES)
    pending.clear()

    const changed: Array<{ absPath: string; relPath: string; wsId: string; wsRoot: string; changeType: string }> = []
    for (const item of batch) {
      const key = normAbs(item.absPath)
      const sig = fileContentSignature(item.absPath)
      if (!sig) continue
      const prev = baselines.get(key)
      if (prev && prev.sig === sig) continue // 内容与已知基线完全一致（AI 自写或重复通知）
      baselines.set(key, { sig, source: 'external', ts: Date.now() })
      const changeType = sig === HASH_MISSING ? 'unlink' : (!prev || prev.sig === HASH_MISSING ? 'add_or_change' : 'change')
      changed.push({ ...item, changeType })
    }
    if (!changed.length) return

    const hooks = currentHooks().filter((h) => h.enabled === true)
    const jobs: Array<{ hook: any; files: typeof changed }> = []
    for (const h of hooks) {
      const filesByWs = new Map<string, typeof changed>()
      for (const f of changed) {
        if (h.ws_id && String(h.ws_id) !== f.wsId) continue
        if (!hookPathsScopeAllows(h, f.absPath, f.wsRoot)) continue
        if (!matchFileWatchPattern(String(h.matcher || '*'), f.relPath, f.absPath)) continue
        const list = filesByWs.get(f.wsId) || []
        list.push(f)
        filesByWs.set(f.wsId, list)
      }
      for (const files of filesByWs.values()) jobs.push({ hook: h, files })
    }

    // 并行钩子仍并发跑，但回注统一收集到本批次局部队列，整批跑完后一次性原子并入 pendingNotes：
    // 防止「先完成的钩子先把文件提醒带走、后完成的钩子晚一步又生成第二条外部变动提醒」的拆批竞态。
    const batchNotes: Array<{ wsId: string; relPath: string; ctxText: string }> = []
    await runPool(jobs, maxConcurrentHooks, async ({ hook, files }) => {
      const hid = String(hook.id || hook.name || '')
      const now = Date.now()
      const lastRun = lastHookRun.get(hid) || 0
      if (now - lastRun < hookCooldownMs) {
        for (const f of files) batchNotes.push({ wsId: f.wsId, relPath: f.relPath, ctxText: '' })
        pushRecent({ ws_id: files[0]!.wsId, files: files.map((f) => f.relPath).slice(0, 10), total_files: files.length, hook: String(hook.name || ''), skipped: 'cooldown' })
        return
      }
      lastHookRun.set(hid, now)
      totalDispatched += 1
      const first = files[0]!
      const filesPayload = files.map((f) => ({
        file_path: f.absPath,
        path: f.relPath,
        rel_path: f.relPath,
        change_type: f.changeType,
      }))
      const context = {
        hook_event_name: 'FileChanged',
        conv_id: '',
        ws_id: first.wsId,
        ws_root: first.wsRoot,
        file_path: first.absPath,
        path: first.relPath,
        rel_path: first.relPath,
        change_type: first.changeType,
        files: filesPayload,
        total_files: files.length,
        changed_at: new Date().toISOString(),
      }
      try {
        const out = await runHookEntriesAsync([hook], 'file_changed', first.relPath, context)
        const ctxText = String(out.additionalContext || '').trim()
        if (ctxText) {
          for (const f of files) batchNotes.push({ wsId: f.wsId, relPath: f.relPath, ctxText })
        }
        const logs = Array.isArray(out.logs) ? out.logs : []
        pushRecent({
          ws_id: files[0]!.wsId,
          files: files.map((f) => f.relPath).slice(0, 10),
          total_files: files.length,
          hook: String(hook.name || hid),
          ok: logs.every((l: any) => l?.ok !== false),
          logs: logs.slice(0, 3).map((l: any) => ({ name: String(l?.name || ''), ok: l?.ok !== false, output: String(l?.output || '').slice(0, 240) })),
          injected: Boolean(ctxText),
        })
      } catch (err: any) {
        pushRecent({ ws_id: first.wsId, files: [first.relPath], hook: String(hook.name || hid), ok: false, error: String(err?.message || err) })
      }
    })
    for (const n of batchNotes) addNote(n.wsId, n.relPath, n.ctxText)
  }

  function flushNow(): Promise<void> {
    if (flushing) {
      return flushing.then(() => pending.size ? flushNow() : undefined)
    }
    flushing = flushInner().finally(() => { flushing = null })
    return flushing
  }

  reconcileTimer = setInterval(() => { try { sync() } catch { /* ignore */ } }, reconcileMs)
  reconcileTimer.unref?.()
  sync()

  return {
    sync,
    flushNow,
    status: () => ({
      ok: true,
      debounce_ms: debounceMs,
      watchers: [...active.values()].map((w) => ({ ws_id: w.wsId, watch_dir: w.watchDir, recursive: w.recursive })),
      pending_files: pending.size,
      baselines: baselines.size,
      total_dispatched: totalDispatched,
      errors: lastErrors.slice(0, 10),
      recent: recent.slice(0, 20),
    }),
    dispose: () => {
      if (disposed) return
      disposed = true
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
      if (reconcileTimer) { clearInterval(reconcileTimer); reconcileTimer = null }
      for (const w of active.values()) { try { w.handle.close() } catch { /* ignore */ } }
      active.clear()
      pending.clear()
    },
  }
}

export function _resetFileWatchForTest(): void {
  baselines.clear()
  pendingNotes.clear()
  commandWindows.clear()
}
