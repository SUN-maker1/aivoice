// AI 写入前的备份栈（ios/main.py _ws_backup_save 的 TS 移植）：写入前把旧文件存进
// 数据目录的 ws_backups/（每个文件最多 20 份），供「撤销改动」/api/ws/revert 还原。
// 备份失败不阻塞写入——丢回滚能力总比丢写入强。
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { diffLines } from 'diff'

type Stack = { f: string; ts: number; turn?: string; startTs?: number; p?: string; created?: boolean }[]
export interface TurnCheckpoint {
  ts: number
  startTs: number
  turn: string
  files: string[]
}
const MAX_PER_FILE = 20

let activeTurn = { id: '', startTs: 0 }
/** 对话主循环每轮开始时标记当前轮次，备份栈据此把同一轮的多次写文件归成一个检查点。 */
export function setBackupTurn(turnId: string, startTs = Date.now() / 1000): void {
  activeTurn = { id: turnId || '', startTs }
}

export class WsBackup {
  private dir: string
  private indexPath: string
  private map = new Map<string, Stack>()
  private loaded = false

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'ws_backups')
    this.indexPath = join(this.dir, 'index.json')
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = JSON.parse(readFileSync(this.indexPath, 'utf8'))
      for (const [k, v] of Object.entries(raw)) if (Array.isArray(v)) this.map.set(k, v as Stack)
    } catch {
      /* 索引丢了就从空栈开始 */
    }
  }

  private persist(): void {
    try {
      mkdirSync(this.dir, { recursive: true })
      const obj: Record<string, Stack> = {}
      for (const [k, v] of this.map) obj[k] = v
      writeFileSync(this.indexPath, JSON.stringify(obj), 'utf8')
    } catch {
      /* 尽力而为 */
    }
  }

  /** 写入前调用：把旧文件内容存进备份栈；目标不存在时记一条 created 标记（供整轮回滚删除新文件） */
  save(wsId: string, rel: string, target: string): void {
    try {
      const existed = existsSync(target) && statSync(target).isFile()
      let fn = ''
      if (existed) {
        mkdirSync(this.dir, { recursive: true })
        fn = randomBytes(16).toString('hex') + '.bak'
        // 先写临时文件再改名，防中途崩溃留下半个备份
        const tmp = join(this.dir, fn + '.tmp')
        writeFileSync(tmp, readFileSync(target))
        renameSync(tmp, join(this.dir, fn))
      }
      this.load()
      const key = `${wsId}|${rel}`
      const st = this.map.get(key) || []
      st.push({
        f: fn,
        ts: Date.now() / 1000,
        p: target,
        ...(activeTurn.id ? { turn: activeTurn.id, startTs: activeTurn.startTs } : {}),
        ...(!existed ? { created: true } : {}),
      })
      while (st.length > MAX_PER_FILE) {
        const old = st.shift()!
        if (old.f) {
          try { unlinkSync(join(this.dir, old.f)) } catch { /* 文件可能已没 */ }
        }
      }
      this.map.set(key, st)
      this.persist()
    } catch {
      /* 备份失败不阻塞写入 */
    }
  }

  /** 按轮次列出工作区检查点（旧的无 turn 备份按 15 秒窗口归组） */
  listCheckpoints(wsId: string): TurnCheckpoint[] {
    this.load()
    const prefix = `${wsId}|`
    const groups = new Map<string, { ts: number; startTs: number; turn: string; files: Set<string> }>()
    for (const [key, st] of this.map) {
      if (!key.startsWith(prefix)) continue
      const rel = key.slice(prefix.length)
      for (const ent of st) {
        const gid = ent.turn || `legacy-${Math.floor(ent.ts / 15)}`
        let g = groups.get(gid)
        const entStart = ent.startTs || ent.ts
        if (!g) {
          g = { ts: ent.ts, startTs: entStart, turn: gid, files: new Set() }
          groups.set(gid, g)
        }
        g.ts = Math.max(g.ts, ent.ts)
        g.startTs = Math.min(g.startTs, entStart)
        g.files.add(rel)
      }
    }
    return [...groups.values()]
      .map((g) => ({ ts: g.ts, startTs: g.startTs, turn: g.turn, files: [...g.files] }))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 30)
  }

  /** 把某一轮改动过的所有文件还原到该轮首次写入之前（新建文件则删除） */
  restoreCheckpoint(wsId: string, ts: number): { restored: string[]; failed: string[] } {
    this.load()
    const cp = this.listCheckpoints(wsId).find((c) => Math.abs(c.ts - ts) < 0.001)
    const restored: string[] = []
    const failed: string[] = []
    if (!cp) return { restored, failed }
    const prefix = `${wsId}|`
    for (const rel of cp.files) {
      const key = prefix + rel
      const st = this.map.get(key) || []
      const inTurn = st.filter((e) => (e.turn || `legacy-${Math.floor(e.ts / 15)}`) === cp.turn).sort((a, b) => a.ts - b.ts)
      const first = inTurn[0]
      if (!first) continue
      try {
        const target = first.p || ''
        if (!target) throw new Error('missing path')
        if (first.created) {
          if (existsSync(target)) unlinkSync(target)
        } else {
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(target, readFileSync(join(this.dir, first.f)))
        }
        restored.push(rel)
      } catch {
        failed.push(rel)
      }
    }
    this.persist()
    return { restored, failed }
  }

  private checkpointEntries(wsId: string, ts: number, rel = ''): Array<{ rel: string; ent: Stack[number]; cp: TurnCheckpoint }> {
    const cp = this.listCheckpoints(wsId).find((c) => Math.abs(c.ts - ts) < 0.001)
    if (!cp) return []
    const prefix = `${wsId}|`
    const out: Array<{ rel: string; ent: Stack[number]; cp: TurnCheckpoint }> = []
    for (const file of cp.files) {
      if (rel && file !== rel) continue
      const st = this.map.get(prefix + file) || []
      const inTurn = st.filter((e) => (e.turn || `legacy-${Math.floor(e.ts / 15)}`) === cp.turn).sort((a, b) => a.ts - b.ts)
      if (inTurn[0]) out.push({ rel: file, ent: inTurn[0], cp })
    }
    return out
  }

  diffCheckpoint(wsId: string, ts: number, rel = ''): Array<{ path: string; created: boolean; added: number; removed: number; diff: Array<{ t: string; s: string }>; truncated: boolean }> {
    this.load()
    return this.checkpointEntries(wsId, ts, rel).map(({ rel, ent }) => {
      const target = ent.p || ''
      const before = ent.created || !ent.f ? Buffer.alloc(0) : readFileSync(join(this.dir, ent.f))
      const after = target && existsSync(target) ? readFileSync(target) : Buffer.alloc(0)
      const parts = diffLines(before.toString('utf8'), after.toString('utf8'))
      const diff: Array<{ t: string; s: string }> = []
      let added = 0, removed = 0
      for (const part of parts) {
        const t = part.added ? '+' : part.removed ? '-' : ' '
        const lines = String(part.value || '').replace(/\n$/, '').split('\n')
        if (part.added) added += lines.length
        if (part.removed) removed += lines.length
        for (const s of lines) {
          if (diff.length >= 240) break
          diff.push({ t, s })
        }
      }
      return { path: rel, created: !!ent.created, added, removed, diff, truncated: diff.length >= 240 }
    })
  }

  restoreFileCheckpoint(wsId: string, ts: number, rel: string): { restored: string[]; failed: string[] } {
    this.load()
    const entries = this.checkpointEntries(wsId, ts, rel)
    const restored: string[] = []
    const failed: string[] = []
    for (const { rel, ent } of entries) {
      try {
        const target = ent.p || ''
        if (!target) throw new Error('missing path')
        if (ent.created) {
          if (existsSync(target)) unlinkSync(target)
        } else {
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(target, readFileSync(join(this.dir, ent.f)))
        }
        restored.push(rel)
      } catch {
        failed.push(rel)
      }
    }
    this.persist()
    return { restored, failed }
  }

  /** 弹出最近一份备份（撤销最近一次改动）。返回 null = 没有可回滚的备份。 */
  pop(wsId: string, rel: string): Buffer | null {
    this.load()
    const key = `${wsId}|${rel}`
    const st = this.map.get(key) || []
    if (!st.length) return null
    const ent = st.pop()!
    let data: Buffer | null = null
    try {
      if (ent.created) {
        if (ent.p && existsSync(ent.p)) unlinkSync(ent.p)
        data = Buffer.alloc(0)
      } else if (ent.f) {
        data = readFileSync(join(this.dir, ent.f))
      }
    } catch {
      data = null
    }
    if (ent.f) {
      try { unlinkSync(join(this.dir, ent.f)) } catch { /* 尽力而为 */ }
    }
    this.map.set(key, st)
    this.persist()
    return data
  }

  count(wsId: string, rel: string): number {
    this.load()
    return (this.map.get(`${wsId}|${rel}`) || []).length
  }

  /** 清掉磁盘上索引里已经不存在的孤儿 .bak（启动时调用一次即可） */
  gc(): void {
    try {
      this.load()
      const alive = new Set<string>()
      for (const st of this.map.values()) for (const ent of st) if (ent.f) alive.add(ent.f)
      for (const f of readdirSync(this.dir)) {
        if (!f.endsWith('.bak') || alive.has(f)) continue
        try {
          unlinkSync(join(this.dir, f))
        } catch {
          /* 删不掉算了 */
        }
      }
    } catch {
      /* 目录不存在等场景直接跳过 */
    }
  }
}

// 进程内单例：index.ts 启动时 configureWsBackup(dataDir)，tools/misc 直接用 wsBackup() 拿。
let instance: WsBackup | null = null
export function configureWsBackup(dataDir: string): void {
  instance = new WsBackup(dataDir)
  instance.gc()
}
export function wsBackup(): WsBackup | null {
  return instance
}
