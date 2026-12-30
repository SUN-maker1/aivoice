// 压缩历史原始存档（对齐 Kimi Code wire.jsonl 只读追加 + 行号级恢复指针）。
// compaction 把早期历史裁出窗口时，原文按消息一行一行追加到本文件；摘要脚注里给出
// 行号范围，模型缺精确路径/报错原文/命令返回值时用 ws_recall 按行号取回，
// 不必重跑昂贵命令，也不必把原文塞回上下文。
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const DIR_NAME = 'compact_archive'
/** 单行 JSON 的 content 上限：超大工具输出截断留标记，防止存档文件滚到几百 MB */
const MAX_LINE_CHARS = 60_000
/** 单会话存档文件上限，超出后停止追加（存档是尽力而为，摘要才是主通道） */
const MAX_FILE_BYTES = 20 * 1024 * 1024

function safeId(convId: string): string {
  return String(convId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'unknown'
}
function archiveDir(dataDir: string): string {
  return join(dataDir, DIR_NAME)
}
export function archivePath(dataDir: string, convId: string): string {
  return join(archiveDir(dataDir), `${safeId(convId)}.jsonl`)
}

/** path → 已存档行数（进程内缓存；重启后按文件实际行数重建） */
const COUNTS = new Map<string, number>()

function countLines(path: string): number {
  if (!existsSync(path)) return 0
  const raw = readFileSync(path)
  let n = 0
  for (let i = 0; i < raw.length; i++) if (raw[i] === 0x0a) n++
  return n
}
function knownCount(path: string): number {
  if (!COUNTS.has(path)) COUNTS.set(path, countLines(path))
  return COUNTS.get(path)!
}

export interface ArchiveAppendResult {
  /** 本次追加的首行号（1 起）；appended=0 时为 0 */
  first: number
  appended: number
  /** 追加后存档总行数 */
  total: number
  /** 本次请求覆盖的消息在存档中的最早行号（含此前已存档命中，供 recall 指针） */
  firstAny?: number
  /** 本次请求覆盖的消息在存档中的最晚行号 */
  lastAny?: number
}

function fmtArchiveMsg(m: any, scopeTag?: string): { role: string; text: string } {
  const role = String(m?.role || '?')
  let text = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')
  if (Array.isArray(m?.tool_calls) && m.tool_calls.length) {
    text += `\n[tool_calls] ${m.tool_calls.map((tc: any) => `${tc?.function?.name || ''}(${String(tc?.function?.arguments || '').slice(0, 300)})`).join('; ')}`
  }
  if (text.length > MAX_LINE_CHARS) text = `${text.slice(0, MAX_LINE_CHARS)}\n…（本条已截断，原文过长）`
  return { role, text: scopeTag ? text : text }
}
function msgHash(role: string, text: string): string {
  return createHash('md5').update(role + '\u0001' + text).digest('hex')
}

/** 每个存档文件维护 hash -> 行号 映射（懒加载解析现有 JSONL；append 后增量更新），避免按行数 slice(prev) 在混合来源/非单调 dropped 下错位 */
const HASH_INDEX = new Map<string, Map<string, number>>()
function hashIdxFor(path: string): Map<string, number> {
  let m = HASH_INDEX.get(path)
  if (m) return m
  m = new Map()
  if (existsSync(path)) {
    try {
      const lines = readFileSync(path, 'utf-8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i]
        if (!ln || !ln.trim()) continue
        try {
          const o = JSON.parse(ln)
          const h = msgHash(String(o.role || '?'), String(o.text || ''))
          if (!m.has(h)) m.set(h, i + 1)
        } catch { /* 跳过坏行 */ }
      }
    } catch { /* ignore */ }
  }
  HASH_INDEX.set(path, m)
  return m
}

function appendItemsDedup(dataDir: string, path: string, items: any[], scopeTag?: string): ArchiveAppendResult {
  const prev = countLines(path) // 以真实文件行数为准（多 store 实例/并发会话也不会错账）
  if (!items || !items.length) return { first: 0, appended: 0, total: prev }
  const hmap = hashIdxFor(path)
  if (hmap.size < prev) {
    // 外部写过但内存索引未覆盖（例如外部文件被替换）：按文件行数保守去重
  }
  const toWrite: Array<{ n: number; role: string; text: string }> = []
  const lineNums: number[] = []
  for (const m of items) {
    const { role, text } = fmtArchiveMsg(m, scopeTag)
    const h = msgHash(role, text)
    const exist = hmap.get(h)
    if (exist && exist <= prev + toWrite.length) {
      lineNums.push(exist)
      continue
    }
    const n = prev + toWrite.length + 1
    toWrite.push({ n, role, text })
    hmap.set(h, n)
    lineNums.push(n)
  }
  if (!toWrite.length) {
    COUNTS.set(path, prev)
    LOOP_COUNTS.set(path, prev)
    return { first: 0, appended: 0, total: prev, firstAny: Math.min(...lineNums), lastAny: Math.max(...lineNums) }
  }
  try {
    if (existsSync(path) && statSync(path).size > MAX_FILE_BYTES) return { first: 0, appended: 0, total: prev }
    mkdirSync(archiveDir(dataDir), { recursive: true })
    const lines = toWrite.map((o) => JSON.stringify(scopeTag ? { ...o, scope: scopeTag } : o))
    appendFileSync(path, lines.join('\n') + '\n', 'utf-8')
    COUNTS.set(path, prev + toWrite.length)
    LOOP_COUNTS.set(path, prev + toWrite.length)
    return { first: toWrite[0]!.n, appended: toWrite.length, total: prev + toWrite.length, firstAny: Math.min(...lineNums), lastAny: Math.max(...lineNums) }
  } catch {
    return { first: 0, appended: 0, total: prev }
  }
}

/**
 * 把被裁历史追加进存档。调用方传「完整 dropped 前缀」即可——内部按已存档行数跳过
 * 头部，只追加尾部增量；同一批消息重复调用是幂等的。单条消息一行 JSON：{n, role, text}。
 */
export function archiveAppend(dataDir: string, convId: string, dropped: any[]): ArchiveAppendResult {
  return appendItemsDedup(dataDir, archivePath(dataDir, convId), dropped)
}

export interface ArchiveEntry {
  n: number
  role: string
  text: string
}

/** 按 1 起行号取回存档条目；index 超界返回空 entries（total 始终给出总数）。 */
export function archiveRead(dataDir: string, convId: string, index: number, count: number): { entries: ArchiveEntry[]; total: number } {
  const path = archivePath(dataDir, convId)
  const total = knownCount(path)
  const out: ArchiveEntry[] = []
  if (!total || index < 1 || index > total) return { entries: out, total }
  try {
    const lines = readFileSync(path, 'utf-8').split('\n')
    const end = Math.min(total, index - 1 + Math.max(1, Math.min(50, count)))
    for (let i = index - 1; i < end; i++) {
      const ln = lines[i]
      if (!ln) continue
      try {
        const obj = JSON.parse(ln)
        out.push({ n: Number(obj.n) || i + 1, role: String(obj.role || '?'), text: String(obj.text || '') })
      } catch {
        out.push({ n: i + 1, role: '?', text: ln.slice(0, 1000) })
      }
    }
  } catch { /* 读失败按空处理 */ }
  return { entries: out, total }
}

/** 供摘要脚注：当前会话已存档行数（无存档返回 0） */
export function archiveTotal(dataDir: string, convId: string): number {
  return knownCount(archivePath(dataDir, convId))
}

// —— 轮内压缩段存档（<conv>-loop.jsonl）：与跨轮单调前缀存档分离，绝不用 prev 跳过重逻辑 ——
const LOOP_COUNTS = new Map<string, number>()
function loopArchivePath(dataDir: string, convId: string): string {
  return join(archiveDir(dataDir), `${safeId(convId)}-loop.jsonl`)
}
function knownLoopCount(path: string): number {
  if (!LOOP_COUNTS.has(path)) LOOP_COUNTS.set(path, countLines(path))
  return LOOP_COUNTS.get(path)!
}

/** 把本轮内被压缩移出的完整消息组追加进轮内存档（每次只传「本次新裁出的段」一次） */
export function archiveAppendLoop(dataDir: string, convId: string, items: any[]): ArchiveAppendResult {
  return appendItemsDedup(dataDir, loopArchivePath(dataDir, convId), items, 'turn')
}

export function archiveReadLoop(dataDir: string, convId: string, index: number, count: number): { entries: ArchiveEntry[]; total: number } {
  const path = loopArchivePath(dataDir, convId)
  const total = knownLoopCount(path)
  const out: ArchiveEntry[] = []
  if (!total || index < 1 || index > total) return { entries: out, total }
  try {
    const lines = readFileSync(path, 'utf-8').split('\n')
    const end = Math.min(total, index - 1 + Math.max(1, Math.min(50, count)))
    for (let i = index - 1; i < end; i++) {
      const ln = lines[i]
      if (!ln) continue
      try {
        const obj = JSON.parse(ln)
        out.push({ n: Number(obj.n) || i + 1, role: String(obj.role || '?'), text: String(obj.text || '') })
      } catch {
        out.push({ n: i + 1, role: '?', text: ln.slice(0, 1000) })
      }
    }
  } catch { /* ignore */ }
  return { entries: out, total }
}
