// CU 本地虚拟文件系统（VFS）+ 自动执行流水账（journal）+ state_snapshot 交接快照 + 本地文件名速查。
// 设计对齐官方 Skydive 的 VFS（list/read/write/append/search/patch），并为不够强的模型加一份由本地代码自动写的只读流水账，
// 不靠模型自觉记笔记也不会丢真实文件路径；VFS 路径全部限制在数据目录 cu_vfs 沙箱内（journal.log 模型只读不可篡改）。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export interface VfsOpInput {
  dataDir?: string
  convId?: string
  op: string
  path?: string
  content?: string
  old_text?: string
  new_text?: string
  query?: string
}

export interface VfsOpResult {
  ok: boolean
  text: string
}

const MAX_READ_CHARS = 32_000
const MAX_WRITE_CHARS = 24_000
const JOURNAL_KEEP = 160

const journalMem = new Map<string, string[]>()
const journalHydrated = new Set<string>()
const journalChains = new Map<string, Promise<void>>()

function baseDataDir(dataDir?: string): string {
  const d = String(dataDir || '').trim()
  if (d) return d
  return path.join(os.tmpdir(), 'aivoice-cu-vfs-default')
}

function convDirName(convId?: string): string {
  const raw = String(convId || 'default')
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
  if (clean && clean === raw) return clean
  let h = 2166136261
  for (let i = 0; i < raw.length; i++) h = Math.imul(h ^ raw.charCodeAt(i), 16777619)
  return `${clean || 'c'}_${(h >>> 0).toString(16)}`
}

function convRoot(dataDir: string | undefined, convId: string | undefined): string {
  return path.join(baseDataDir(dataDir), 'cu_vfs', convDirName(convId))
}

function safeResolve(base: string, rel: string): string | null {
  const cleanRel = String(rel || '').replace(/\\/g, '/').trim()
  if (/^[a-zA-Z]:/.test(cleanRel) || cleanRel.startsWith('/')) return null
  const full = path.resolve(base, cleanRel || '.')
  const rootFull = path.resolve(base)
  if (full !== rootFull && !full.startsWith(rootFull + path.sep)) return null
  return full
}

function targetFor(input: Pick<VfsOpInput, 'dataDir' | 'convId' | 'path'>, fallbackRel = ''): { full: string | null; rel: string; err?: string } {
  let raw = String(input.path || '').trim().replace(/\\/g, '/')
  if (!raw) raw = fallbackRel
  if (raw.startsWith('./')) raw = raw.slice(2)
  const isGlobal = raw === 'global' || raw.startsWith('global/')
  const base = isGlobal
    ? path.join(baseDataDir(input.dataDir), 'cu_vfs', '_global')
    : convRoot(input.dataDir, input.convId)
  const rel = isGlobal ? (raw === 'global' || raw === 'global/' ? '.' : raw.slice(7)) : (raw || '.')
  if (!rel || rel === '.') return { full: base, rel: '.', err: undefined }
  const full = safeResolve(base, rel)
  if (!full) return { full: null, rel: raw, err: `VFS 路径无效或越出沙箱：${raw}（请用 notes.md、draft.txt、global/memory.md 这类相对路径）` }
  return { full, rel: path.relative(base, full).replace(/\\/g, '/') || '.', err: undefined }
}

function isJournalPath(rel: string): boolean {
  return rel === 'journal.log'
}

export function vfsOp(input: VfsOpInput): VfsOpResult {
  const op = String(input.op || '').trim().toLowerCase()
  const fallback = op === 'read' || op === 'patch' ? 'notes.md' : op === 'write' || op === 'append' ? 'notes.md' : '.'
  const t = targetFor(input, fallback)
  if (t.err || !t.full) return { ok: false, text: t.err || '路径无效' }

  try {
    if (op === 'list') {
      if (!fs.existsSync(t.full)) return { ok: true, text: `（目录为空或尚未创建：${t.rel}）` }
      const out: string[] = []
      const walk = (dir: string, relBase: string, depth: number) => {
        if (out.length >= 120 || depth > 4) return
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (out.length >= 120) break
          if (ent.name.startsWith('.')) continue
          const r = relBase === '.' ? ent.name : `${relBase}/${ent.name}`
          const f = path.join(dir, ent.name)
          if (ent.isDirectory()) {
            out.push(`${r}/`)
            walk(f, r, depth + 1)
          } else {
            let sz = 0
            try { sz = fs.statSync(f).size } catch { /* ignore */ }
            out.push(`${r}（${sz} B）`)
          }
        }
      }
      if (fs.statSync(t.full).isDirectory()) walk(t.full, t.rel === '.' ? '.' : t.rel, 0)
      else out.push(t.rel)
      return { ok: true, text: out.length ? out.join('\n') : '（空目录）' }
    }

    if (op === 'search') {
      const q = String(input.query || '').trim().toLowerCase()
      if (!q) return { ok: false, text: 'search 需要提供 query' }
      const hits: string[] = []
      const walk = (dir: string, relBase: string, depth: number) => {
        if (hits.length >= 30 || depth > 4 || !fs.existsSync(dir)) return
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (hits.length >= 30 || ent.name.startsWith('.')) continue
          const r = relBase === '.' ? ent.name : `${relBase}/${ent.name}`
          const f = path.join(dir, ent.name)
          if (ent.isDirectory()) { walk(f, r, depth + 1); continue }
          if (!/\.(md|txt|json)$/i.test(ent.name) && ent.name !== 'journal.log') continue
          let content = ''
          try { content = fs.readFileSync(f, 'utf8') } catch { continue }
          const lines = content.split(/\r?\n/)
          for (let i = 0; i < lines.length && hits.length < 30; i++) {
            if (lines[i]!.toLowerCase().includes(q)) hits.push(`${r}:${i + 1}: ${lines[i]!.slice(0, 160)}`)
          }
        }
      }
      walk(t.full, t.rel, 0)
      return { ok: true, text: hits.length ? hits.join('\n') : `未搜到包含「${input.query}」的内容` }
    }

    if (op === 'read') {
      if (!fs.existsSync(t.full) || !fs.statSync(t.full).isFile()) return { ok: true, text: `（文件尚不存在或为空：${t.rel}）` }
      const content = fs.readFileSync(t.full, 'utf8')
      return {
        ok: true,
        text: content.length > MAX_READ_CHARS
          ? content.slice(0, MAX_READ_CHARS) + `\n…（文件过长已截断前 ${MAX_READ_CHARS} 字，可用 search 检索）`
          : (content || '（空文件）'),
      }
    }

    if (isJournalPath(t.rel)) {
      return { ok: false, text: 'journal.log 是系统自动记录的真实执行流水账，模型只读不可写入或篡改' }
    }

    if (op === 'write' || op === 'append') {
      const content = String(input.content ?? '')
      if (content.length > MAX_WRITE_CHARS) return { ok: false, text: `单次写入过长（${content.length} 字 > ${MAX_WRITE_CHARS}），请精简或分段 append` }
      fs.mkdirSync(path.dirname(t.full), { recursive: true })
      if (op === 'write') fs.writeFileSync(t.full, content, 'utf8')
      else fs.appendFileSync(t.full, content, 'utf8')
      return { ok: true, text: `已${op === 'write' ? '写入' : '追加'} ${t.rel}（本次 ${content.length} 字）` }
    }

    if (op === 'patch') {
      const oldText = String(input.old_text ?? '')
      const newText = String(input.new_text ?? '')
      if (!oldText) return { ok: false, text: 'patch 需要非空 old_text（要替换的原文片段）与 new_text（替换后内容）' }
      const cur = fs.existsSync(t.full) ? fs.readFileSync(t.full, 'utf8') : ''
      const idx = cur.indexOf(oldText)
      if (idx < 0) return { ok: false, text: `patch 未在 ${t.rel} 中找到指定 old_text，未修改。可先 read 确认原文。` }
      const next = cur.slice(0, idx) + newText + cur.slice(idx + oldText.length)
      fs.writeFileSync(t.full, next, 'utf8')
      return { ok: true, text: `已更新 ${t.rel}（替换 1 处，共 ${next.length} 字）` }
    }

    return { ok: false, text: `未知 vfs 操作 ${input.op}（支持 list / read / write / append / search / patch）` }
  } catch (e: any) {
    return { ok: false, text: `VFS 操作失败：${String(e?.message || e).slice(0, 160)}` }
  }
}

function journalKey(dataDir: string | undefined, convId?: string): string {
  return `${path.resolve(baseDataDir(dataDir))}::${String(convId || 'default')}`
}

function hydrateJournal(dataDir: string | undefined, convId?: string): string[] {
  const key = journalKey(dataDir, convId)
  let arr = journalMem.get(key)
  if (arr) return arr
  arr = []
  journalMem.set(key, arr)
  if (!journalHydrated.has(key)) {
    journalHydrated.add(key)
    try {
      const f = path.join(convRoot(dataDir, convId), 'journal.log')
      if (fs.existsSync(f)) {
        const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => l.trim())
        arr.push(...lines.slice(-JOURNAL_KEEP))
      }
    } catch { /* ignore */ }
  }
  return arr
}

export function journalAdd(convId: string | undefined, dataDir: string | undefined, rawLine: string): void {
  const line = String(rawLine || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 280)
  if (!line) return
  const now = new Date()
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  const ss = String(now.getSeconds()).padStart(2, '0')
  const entry = `[${hh}:${mm}:${ss}] ${line}`
  const arr = hydrateJournal(dataDir, convId)
  arr.push(entry)
  if (arr.length > JOURNAL_KEEP) arr.splice(0, arr.length - JOURNAL_KEEP)

  if (!String(dataDir || '').trim()) return // 未指定数据目录（单元测试等场景）只写内存环形队列，不落盘避免跨次串台
  const key = journalKey(dataDir, convId)
  const file = path.join(convRoot(dataDir, convId), 'journal.log')
  const prev = journalChains.get(key) || Promise.resolve()
  const next = prev.then(async () => {
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      await fs.promises.appendFile(file, entry + '\n', 'utf8')
      // 防日志无限膨胀：超过 800KB 时保留尾部 ~2000 行重写一次
      const st = await fs.promises.stat(file).catch(() => null)
      if (st && st.size > 800_000) {
        const content = await fs.promises.readFile(file, 'utf8')
        const lines = content.split('\n').filter(Boolean).slice(-2000)
        await fs.promises.writeFile(file, lines.join('\n') + '\n', 'utf8')
      }
    } catch { /* 落盘失败绝不影响工具执行 */ }
  }).catch(() => {})
  journalChains.set(key, next)
}

export function journalTail(convId: string | undefined, dataDir: string | undefined, n = 12): string[] {
  const arr = hydrateJournal(dataDir, convId)
  return arr.slice(-Math.max(0, Math.min(JOURNAL_KEEP, n)))
}

/** 组装官方 Skydive 风格的 state_snapshot（换 WS / 重连 / 新会话续跑时一次性注入，替代丢细节的压缩摘要） */
export function buildStateSnapshot(opts: {
  convId?: string
  dataDir?: string
  goal: string
  extraBrief?: string
  journalLines?: number
  notesChars?: number
}): string {
  const notesRes = opts.dataDir ? vfsOp({ dataDir: opts.dataDir, convId: opts.convId, op: 'read', path: 'notes.md' }) : { ok: true, text: '' }
  const notes = notesRes.ok && !notesRes.text.startsWith('（文件尚不存在') ? notesRes.text.slice(0, opts.notesChars ?? 3200) : ''
  const jl = journalTail(opts.convId, opts.dataDir, opts.journalLines ?? 14)
  const parts: string[] = []
  parts.push(`【任务状态快照 state_snapshot（本地持久化 VFS 与真实执行流水账，续跑请以此为准）】`)
  parts.push(`用户原始目标：${opts.goal.slice(0, 500)}`)
  if (notes) parts.push(`任务笔记 notes.md（模型自记关键路径/结论）：\n${notes}`)
  if (jl.length) parts.push(`最近真实执行流水账 journal（本地代码逐条记录，代表工具实际执行结果而非模型自述）：\n${jl.join('\n')}`)
  if (opts.extraBrief?.trim()) parts.push(`本轮刚执行结果：\n${opts.extraBrief.trim().slice(0, 900)}`)
  parts.push('续跑纪律：已完成且流水账/笔记确认成功的步骤不要重做；文件/消息类目标必须以最新画面里出现文件气泡/消息气泡为准，未亲眼确认不得声称已发送。')
  return parts.join('\n\n').slice(0, 6_800)
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB'
  return Math.max(1, Math.round(n / 1024)) + 'KB'
}

/** 只读本地文件名速查：解决「把桌面上的 xx 文件发出去」第一步不知道完整路径（纯本地零模型 token） */
export function findLocalFiles(query: string, opts?: { maxResults?: number; timeBudgetMs?: number }): { ok: boolean; text: string; files: string[] } {
  const q = String(query || '').trim()
  if (!q) return { ok: false, text: 'find_file 需要 query（文件名或其中的关键字）', files: [] }
  const home = os.homedir()
  const publicRoot = process.env.PUBLIC || 'C:\\Users\\Public'
  const rootsRaw = [
    path.join(home, 'Desktop'),
    process.env.OneDrive ? path.join(process.env.OneDrive, 'Desktop') : '',
    process.env.OneDriveCommercial ? path.join(process.env.OneDriveCommercial, 'Desktop') : '',
    path.join(publicRoot, 'Desktop'),
    path.join(home, 'Downloads'),
  ].filter(Boolean)
  const roots: string[] = []
  for (const r of rootsRaw) {
    try { if (fs.existsSync(r) && fs.statSync(r).isDirectory() && !roots.includes(r)) roots.push(r) } catch { /* ignore */ }
  }
  const ql = q.toLowerCase()
  const qBase = ql.replace(/\.[a-z0-9]{1,8}$/i, '')
  const scored: Array<{ file: string; score: number }> = []
  const deadline = Date.now() + (opts?.timeBudgetMs ?? 350)
  let visited = 0

  const skipDir = (name: string) => {
    const n = name.toLowerCase()
    return n.startsWith('.') || ['node_modules', '$recycle.bin', 'system volume information', 'appdata', '.git', 'temp'].includes(n)
  }

  const walk = (dir: string, depth: number) => {
    if (depth > 3 || visited > 25_000 || Date.now() > deadline) return
    let ents: fs.Dirent[] = []
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    const subdirs: string[] = []
    for (const ent of ents) {
      if (++visited > 25_000 || Date.now() > deadline) break
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (!skipDir(ent.name)) subdirs.push(full)
        continue
      }
      if (!ent.isFile()) continue
      const name = ent.name.toLowerCase()
      const stem = name.replace(/\.[a-z0-9]{1,8}$/i, '')
      let score = 0
      if (name === ql) score = 120
      else if (stem === qBase || name === qBase) score = 105
      else if (stem.startsWith(qBase) && qBase.length >= 2) score = 70
      else if (name.includes(ql)) score = 50
      if (score > 0) scored.push({ file: full, score })
    }
    for (const s of subdirs) walk(s, depth + 1)
  }
  for (const r of roots) walk(r, 0)
  scored.sort((a, b) => (b.score - a.score) || (a.file.length - b.file.length))
  const limit = opts?.maxResults ?? 6
  const top: string[] = []
  const lines: string[] = []
  for (const s of scored) {
    if (top.length >= limit) break
    if (top.some((p) => p.toLowerCase() === s.file.toLowerCase())) continue
    top.push(s.file)
    let sz = ''
    try { sz = `（${formatBytes(fs.statSync(s.file).size)}）` } catch { /* ignore */ }
    lines.push(`${top.length}. ${s.file} ${sz}`.trim())
  }
  if (!top.length) {
    return {
      ok: false,
      files: [],
      text: `在桌面（含 OneDrive 桌面）和下载目录未搜到文件名匹配「${q}」的文件。可直接用 bash/ws_run_command 或 PowerShell 在更大范围精确查找，严禁编造路径。`,
    }
  }
  return {
    ok: true,
    files: top,
    text: `找到 ${top.length} 个匹配文件（绝对路径可直接用于 key(files=[...]) 或文件对话框）：\n${lines.join('\n')}`,
  }
}

export function _resetCuVfsForTest(): void {
  journalMem.clear()
  journalHydrated.clear()
  journalChains.clear()
}

/** 把一次工具执行压缩成一行流水账（重点保留文件路径、按键、坐标、ok/verified/是否变化，供 state_snapshot 与尾部注入复用） */
export function formatCuJournalLine(action: string, args: Record<string, any>, res: Record<string, any>): string {
  const a = String(action || args.action || '').toLowerCase()
  let desc = a
  const filesFrom = (o: any): string[] => Array.isArray(o?.files) ? o.files.map((x: any) => String(x || '')).filter(Boolean) : []
  if (a === 'key') {
    const fs = filesFrom(args)
    desc = `key(${args.keys || ''})${fs.length ? ` files=[${fs.join(' | ')}]` : ''}`
  } else if (a === 'type') {
    desc = `type("${String(args.text || '').slice(0, 24)}")`
  } else if (a === 'click') {
    desc = `click(${args.target ? `target=${String(args.target).slice(0, 20)}` : `${args.x ?? '?'},${args.y ?? '?'}`})`
  } else if (a === 'batch') {
    const st = Array.isArray(args.steps) ? args.steps : []
    const fSet = new Set<string>()
    for (const s of st) for (const f of filesFrom(s)) fSet.add(f)
    const acts = st.map((s: any) => String(s?.action || '')).slice(0, 10).join(',')
    desc = `batch[${acts}${st.length > 10 ? `…共${st.length}步` : ''}]${fSet.size ? ` files=[${[...fSet].join(' | ')}]` : ''}`
  } else if (a === 'vfs') {
    desc = `vfs(${args.op || 'read'} ${args.path || 'notes.md'})`
  } else if (a === 'find_file') {
    desc = `find_file("${String(args.query || args.text || '').slice(0, 30)}")`
  } else if (args.target || args.match || args.query) {
    desc = `${a}(${String(args.target || args.match || args.query).slice(0, 28)})`
  }
  const status = res?.interrupted === 'human_takeover' ? '人工接管中断' : res?.ok === false ? '失败' : 'ok'
  const bits: string[] = []
  const fp = Number(res?.files_pasted) || 0
  if (fp > 0) bits.push(`${fp}文件入剪贴板未核验`)
  if (res?.verified === true) bits.push('verified:true')
  if (res?.stale_display_input) bits.push('stale_display_input')
  if (res?.observe_changed === false) bits.push('画面无变化')
  if (a === 'find_file' && res?.ok !== false) {
    const m = String(res?.for_model || '').match(/[A-Za-z]:\\[^\s\n]+/g)
    if (m?.length) bits.push(`路径=${m.slice(0, 3).join(',')}`)
  }
  const brief = String(res?.summary || res?.error || '').slice(0, 48)
  return `${desc} → ${status}${bits.length ? `（${bits.join('，')}）` : ''}${brief ? `｜${brief}` : ''}`
}
