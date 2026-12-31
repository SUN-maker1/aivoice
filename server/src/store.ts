// sessions.db 读写层 + /api/sync 语义（main.py:13343-13664 对齐）。
// better-sqlite3 同步 API 单线程执行，等价 Python 的 _db_lock + check_same_thread=False。
import Database from 'better-sqlite3'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Cfg } from './config.js'
import { SemanticIndex } from './lib/agent/semantic.js'
import { chunkText } from './lib/agent/kbchunk.js'

export class SessionStore {
  private db: Database.Database | null = null
  // 语义索引缓存：按 kb 文档数/最后更新时间做失效键，避免每次检索都全量 fit
  private kbSem: SemanticIndex | null = null
  private kbSemKey = ''
  constructor(private dataDir: string) {}

  /** 数据目录（sessions.db 所在处；compact_archive 等运行时目录挂这里） */
  getDataDir(): string {
    return this.dataDir
  }

  open(): Database.Database {
    if (this.db) return this.db
    mkdirSync(this.dataDir, { recursive: true })
    const path = join(this.dataDir, 'sessions.db')
    const existed = existsSync(path)
    this.db = new Database(path)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('busy_timeout = 5000')
    this.initSchema()
    if (!existed) this.seed()
    return this.db
  }

  private initSchema(): void {
    const db = this.db!
    db.exec(`
      CREATE TABLE IF NOT EXISTS convs(
        id TEXT PRIMARY KEY, title TEXT, updated INTEGER,
        starred INTEGER DEFAULT 0, messages TEXT, device TEXT, folder TEXT
      );
      CREATE TABLE IF NOT EXISTS tombstones(id TEXT PRIMARY KEY, ts INTEGER, rev INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS sync_state(id INTEGER PRIMARY KEY CHECK(id=1), rev INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS usage_log(
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, provider TEXT, model TEXT,
        prompt INTEGER, completion INTEGER, cached INTEGER, cost REAL, rounds INTEGER, conv_id TEXT
      );
      CREATE INDEX IF NOT EXISTS usage_log_ts ON usage_log(ts);
      CREATE TABLE IF NOT EXISTS agent_snapshots(
        conv_id TEXT PRIMARY KEY, ts REAL, data TEXT
      );
      CREATE TABLE IF NOT EXISTS goals(
        conv_id TEXT PRIMARY KEY, ts REAL, data TEXT
      );
      CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, path TEXT, name TEXT, ts REAL);
      -- L0 迁移补齐：知识库 / 记忆 / 会话摘要 / 分享
      CREATE TABLE IF NOT EXISTS kb_docs(
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, title TEXT, folder TEXT,
        source TEXT, chars INTEGER, truncated INTEGER, text TEXT
      );
      -- 知识库切片：每篇文档入库时按段落切成可检索的块，语义索引建立在块上
      CREATE TABLE IF NOT EXISTS kb_chunks(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id INTEGER NOT NULL, ord INTEGER NOT NULL,
        text TEXT NOT NULL, chars INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kb_chunks_doc ON kb_chunks(doc_id, ord);
      -- 上传的原始表格：保存字节到数据目录，用 file_id 让模型按行/列查询
      CREATE TABLE IF NOT EXISTS uploads(
        id TEXT PRIMARY KEY, name TEXT, ext TEXT, path TEXT,
        chars INTEGER, created REAL
      );
      CREATE TABLE IF NOT EXISTS memories(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL DEFAULT 'user',
        scope_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'note',
        content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0, hits INTEGER NOT NULL DEFAULT 0,
        ts REAL NOT NULL, updated REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memories_scope ON memories(scope, scope_id);
      CREATE TABLE IF NOT EXISTS session_summaries(
        conv_id TEXT PRIMARY KEY, md5 TEXT, summary TEXT, ts REAL
      );
      CREATE TABLE IF NOT EXISTS memory_rollouts(
        conv_id TEXT PRIMARY KEY, source_updated INTEGER, status TEXT DEFAULT 'pending',
        rollout_summary TEXT, rollout_slug TEXT, user_memory TEXT, project_memory TEXT,
        generated_at REAL DEFAULT 0, last_usage REAL DEFAULT 0, usage_count INTEGER DEFAULT 0,
        error TEXT, retries INTEGER DEFAULT 0, updated REAL
      );
      CREATE INDEX IF NOT EXISTS memory_rollouts_status ON memory_rollouts(status, generated_at);
      CREATE TABLE IF NOT EXISTS memory_artifacts(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT NOT NULL DEFAULT '',
        memory_summary TEXT, raw_memories TEXT, watermark REAL DEFAULT 0, updated REAL
      );
      CREATE TABLE IF NOT EXISTS shares(
        id TEXT PRIMARY KEY, title TEXT, conv TEXT, created INTEGER
      );
      CREATE TABLE IF NOT EXISTS file_shares(
        id TEXT PRIMARY KEY, path TEXT, note TEXT, ts REAL
      );
      CREATE TABLE IF NOT EXISTS turn_checkpoints(
        task_id TEXT PRIMARY KEY, conv_id TEXT, status TEXT DEFAULT 'running',
        body TEXT, state TEXT, updated REAL
      );
      CREATE INDEX IF NOT EXISTS turn_checkpoints_conv ON turn_checkpoints(conv_id, updated);
      CREATE TABLE IF NOT EXISTS conv_context(
        conv_id TEXT PRIMARY KEY, ts REAL, data TEXT
      );
    `)
    // 旧库迁移：逐列补（SQLite 不支持 IF NOT EXISTS 加列）
    const addCol = (table: string, col: string, ddl: string) => {
      try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`)
      } catch {
        /* 已存在 */
      }
    }
    addCol('convs', 'folder', 'TEXT')
    addCol('convs', 'ws_id', 'TEXT')
    addCol('convs', 'parent_id', 'TEXT')
    addCol('convs', 'rev', 'INTEGER DEFAULT 0')
    addCol('tombstones', 'rev', 'INTEGER DEFAULT 0')
    addCol('workspaces', 'perm', 'TEXT')
    addCol('workspaces', 'grp', 'TEXT')
    addCol('workspaces', 'rules', 'TEXT')
    // 用量来源：chat=主对话循环，agent=子代理，summary=摘要压缩，review=复核，
    // plan=规划，workflow=多路工作流。此前子代理/复核/摘要完全不记账，
    // 界面显示的消耗比真实账单低一截，也没法定位钱花在哪。
    addCol('usage_log', 'kind', "TEXT DEFAULT 'chat'")
    // 耗时/稳定性埋点（2026-12-16）：每轮回答的体验指标，事后可查是哪家/哪个模型/哪一轮慢。
    // ttft_ms=首轮首字延迟；ttft_avg_ms=各工具轮首字均值；gen_ms=累计流式生成耗时；
    // tps=输出速度；retries/retry_reasons=同家重试次数与原因；failovers=降级切换次数；status=ok/error/stopped/limit。
    addCol('usage_log', 'ttft_ms', 'INTEGER DEFAULT 0')
    addCol('usage_log', 'ttft_avg_ms', 'INTEGER DEFAULT 0')
    addCol('usage_log', 'gen_ms', 'INTEGER DEFAULT 0')
    addCol('usage_log', 'tps', 'REAL DEFAULT 0')
    addCol('usage_log', 'retries', 'INTEGER DEFAULT 0')
    addCol('usage_log', 'retry_reasons', "TEXT DEFAULT ''")
    addCol('usage_log', 'failovers', 'INTEGER DEFAULT 0')
    addCol('usage_log', 'status', "TEXT DEFAULT 'ok'")
    addCol('usage_log', 'reasoning_tokens', 'INTEGER DEFAULT 0')
    db.prepare('INSERT OR IGNORE INTO sync_state(id, rev) VALUES(1, 0)').run()
    // 进程崩溃/强杀会留下未正常删除的 running 断点；超过 1 小时（与断点恢复路由有效期一致）自动清理，防旧断点复活
    try { db.prepare('DELETE FROM turn_checkpoints WHERE updated < ?').run(Date.now() / 1000 - 3600) } catch { /* ignore */ }
  }

  /** 全新空库：登记当前工作区根，行为对齐 Python 初始化 */
  private seed(): void {
    // Python 端首启有更多引导；骨架期保持空库即可，工作区由 /api/ws 登记
  }

  close(): void {
    this.db?.close()
    this.db = null
  }

  // —— /api/sync（main.py:13563，逐行对齐）——
  sync(body: Cfg): Cfg {
    const db = this.open()
    const convsIn: any[] = Array.isArray(body.convs) ? body.convs : []
    const deletedIn: any[] = Array.isArray(body.deleted_ids) ? body.deleted_ids : []
    const since = Math.trunc(Number(body.since) || 0)
    const clientRev = Math.trunc(Number(body.rev) || 0)
    const device = String(body.device || 'web').slice(0, 40)
    const now = Date.now()
    const outConvs: any[] = []
    let outDeleted: string[] = []

    const tx = db.transaction(() => {
      let curRev = (db.prepare('SELECT rev FROM sync_state WHERE id=1').get() as any)?.rev ?? 0
      const bump = () => ++curRev

      for (const rawCid of deletedIn.slice(0, 100)) {
        const cid = String(rawCid).slice(0, 64)
        const rv = bump()
        db.prepare('DELETE FROM convs WHERE id=?').run(cid)
        db.prepare('INSERT OR REPLACE INTO tombstones(id, ts, rev) VALUES(?, ?, ?)').run(cid, now, rv)
      }
      for (const c of convsIn.slice(0, 300)) {
        if (!c || typeof c !== 'object' || !c.id) continue
        const cid = String(c.id).slice(0, 64)
        const updated = Math.trunc(Number(c.ts) || 0)
        const row = db.prepare('SELECT updated FROM convs WHERE id=?').get(cid) as any
        const tomb = db.prepare('SELECT ts FROM tombstones WHERE id=?').get(cid) as any
        if (row && row.updated >= updated) continue // 同 ts 视为幂等重推
        if (tomb && tomb.ts > updated) continue // 已在其它设备删除，不复活
        const rv = bump()
        db.prepare(
          `INSERT INTO convs(id,title,updated,starred,messages,device,folder,ws_id,parent_id,rev) VALUES(?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET title=excluded.title, updated=excluded.updated,
           starred=excluded.starred, messages=excluded.messages, device=excluded.device, folder=excluded.folder,
           ws_id=excluded.ws_id, parent_id=excluded.parent_id, rev=excluded.rev`,
        ).run(
          cid,
          String(c.title || '').slice(0, 80),
          updated,
          c.starred ? 1 : 0,
          JSON.stringify(c.messages || []),
          device,
          String(c.folder || '').trim().slice(0, 40) || null,
          String(c.ws || '').trim().slice(0, 32) || null,
          String(c.parentId || '').trim().slice(0, 64) || null,
          rv,
        )
      }
      db.prepare('INSERT OR REPLACE INTO sync_state(id, rev) VALUES(1, ?)').run(curRev)
      let rows: any[]
      if (clientRev > 0) {
        rows = db.prepare('SELECT * FROM convs WHERE rev > ? AND rev > 0 ORDER BY updated DESC').all(clientRev)
        outDeleted = (db.prepare('SELECT id FROM tombstones WHERE rev > ?').all(clientRev) as any[]).map((r) => r.id)
      } else {
        rows = db.prepare('SELECT * FROM convs ORDER BY updated DESC').all()
        outDeleted = (db.prepare('SELECT id FROM tombstones WHERE ts > ?').all(since) as any[]).map((r) => r.id)
      }
      for (const r of rows as any[]) {
        let msgs: any[] = []
        try {
          msgs = JSON.parse(r.messages || '[]')
        } catch {
          msgs = []
        }
        outConvs.push({
          id: r.id,
          title: r.title,
          ts: r.updated,
          starred: !!r.starred,
          folder: r.folder || '',
          ws: r.ws_id || '',
          parentId: r.parent_id || '',
          messages: msgs,
        })
      }
      db.prepare('DELETE FROM tombstones WHERE ts < ?').run(now - 7 * 86400 * 1000)
      return curRev
    })
    const curRev = tx()
    return { ok: true, convs: outConvs, deleted_ids: outDeleted, now, rev: curRev }
  }

  // ============ L0 数据层：记忆 / 知识库 / 分享 / 摘要 ============

  // —— 分层记忆（对齐 memory.py）——
  private memRow(r: any): Cfg {
    let tags: any[] = []
    try { tags = JSON.parse(r.tags || '[]') } catch { /* 忽略坏数据 */ }
    const normTs = (v: any) => {
      const n = Number(v) || 0
      return n > 0 && n < 1e12 ? n * 1000 : n
    }
    return {
      id: r.id, scope: r.scope, scope_id: r.scope_id, kind: r.kind,
      content: r.content, tags, pinned: !!r.pinned, hits: r.hits,
      ts: normTs(r.ts), updated: normTs(r.updated),
    }
  }
  memList(scope = 'user', scopeId = '', limit = 200): Cfg[] {
    const db = this.open()
    const rows = db.prepare(
      'SELECT * FROM memories WHERE scope=? AND scope_id=? ORDER BY pinned DESC, updated DESC LIMIT ?',
    ).all(scope, scopeId, Math.max(1, Math.min(limit, 500))) as any[]
    return rows.map((r) => this.memRow(r))
  }
  memAll(limit = 500): Cfg[] {
    const db = this.open()
    const rows = db.prepare('SELECT * FROM memories ORDER BY pinned DESC, updated DESC LIMIT ?').all(Math.max(1, Math.min(limit, 1000))) as any[]
    return rows.map((r) => this.memRow(r))
  }
  memGet(id: string): Cfg | null {
    const r = this.open().prepare('SELECT * FROM memories WHERE id=?').get(id) as any
    return r ? this.memRow(r) : null
  }
  memAdd(e: { id: string; content: string; scope?: string; scope_id?: string; kind?: string; tags?: any[]; pinned?: boolean }): Cfg {
    const db = this.open()
    const now = Date.now()
    db.prepare(
      `INSERT OR REPLACE INTO memories(id,scope,scope_id,kind,content,tags,pinned,hits,ts,updated)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      e.id, e.scope || 'user', e.scope_id || '', e.kind || 'note', e.content,
      JSON.stringify(e.tags || []), e.pinned ? 1 : 0, 0, now, now,
    )
    return this.memGet(e.id)!
  }
  memUpdate(id: string, fields: Cfg): { row: Cfg | null; err: string } {
    const allowed = ['content', 'kind', 'tags', 'pinned', 'scope', 'scope_id']
    const sets: string[] = []
    const vals: any[] = []
    for (const k of allowed) {
      if (!(k in fields)) continue
      let v = (fields as any)[k]
      if (k === 'tags') v = JSON.stringify(Array.isArray(v) ? v : [])
      if (k === 'pinned') v = v ? 1 : 0
      sets.push(`${k}=?`)
      vals.push(v)
    }
    if (!sets.length) return { row: this.memGet(id), err: '' }
    sets.push('updated=?')
    vals.push(Date.now(), id)
    try {
      this.open().prepare(`UPDATE memories SET ${sets.join(',')} WHERE id=?`).run(...vals)
      return { row: this.memGet(id), err: '' }
    } catch (e: any) {
      return { row: null, err: e?.message || String(e) }
    }
  }
  memDelete(id: string): boolean {
    return this.open().prepare('DELETE FROM memories WHERE id=?').run(id).changes > 0
  }
  memTogglePin(id: string): Cfg | null {
    const db = this.open()
    const r = db.prepare('SELECT pinned FROM memories WHERE id=?').get(id) as any
    if (!r) return null
    db.prepare('UPDATE memories SET pinned=?, updated=? WHERE id=?').run(r.pinned ? 0 : 1, Date.now(), id)
    return this.memGet(id)
  }
  memBumpHits(ids: string[]): void {
    const db = this.open()
    const stmt = db.prepare('UPDATE memories SET hits=hits+1 WHERE id=?')
    for (const id of ids) { try { stmt.run(id) } catch { /* 忽略 */ } }
  }
  summaryGet(convId: string, md5: string): string {
    const r = this.open().prepare('SELECT summary FROM session_summaries WHERE conv_id=? AND md5=?').get(convId, md5) as any
    return r?.summary || ''
  }
  summarySave(convId: string, md5: string, summary: string): void {
    this.open().prepare(
      'INSERT OR REPLACE INTO session_summaries(conv_id,md5,summary,ts) VALUES(?,?,?,?)',
    ).run(convId, md5, summary, Date.now())
  }
  snapshotGet(convId: string): Cfg | null {
    if (!convId) return null
    try {
      const r = this.open().prepare('SELECT data FROM agent_snapshots WHERE conv_id=?').get(convId) as any
      return r?.data ? JSON.parse(r.data) : null
    } catch {
      return null
    }
  }
  snapshotSave(convId: string, data: Cfg): void {
    if (!convId) return
    this.open().prepare(
      'INSERT INTO agent_snapshots(conv_id, ts, data) VALUES (?, ?, ?) ON CONFLICT(conv_id) DO UPDATE SET ts=excluded.ts, data=excluded.data',
    ).run(convId, Date.now() / 1000, JSON.stringify(data))
  }

  // —— 回合级断点（Codex rollout 轻量版）：每轮工具结束落盘，进程重启后可接着跑 ——
  turnCheckpointSave(taskId: string, convId: string, status: string, body: Cfg, state: Cfg): void {
    if (!taskId) return
    try {
      this.open().prepare(
        `INSERT INTO turn_checkpoints(task_id, conv_id, status, body, state, updated) VALUES(?,?,?,?,?,?)
         ON CONFLICT(task_id) DO UPDATE SET status=excluded.status, state=excluded.state, updated=excluded.updated`,
      ).run(taskId, convId || '', status, JSON.stringify(body || {}), JSON.stringify(state || {}), Date.now() / 1000)
    } catch { /* 断点落盘失败不影响对话 */ }
  }
  turnCheckpointGet(taskId: string): { conv_id: string; status: string; body: Cfg; state: Cfg; updated: number } | null {
    if (!taskId) return null
    try {
      const r = this.open().prepare('SELECT conv_id, status, body, state, updated FROM turn_checkpoints WHERE task_id=?').get(taskId) as any
      if (!r) return null
      return { conv_id: r.conv_id, status: r.status, body: JSON.parse(r.body || '{}'), state: JSON.parse(r.state || '{}'), updated: Number(r.updated) || 0 }
    } catch {
      return null
    }
  }
  turnCheckpointDelete(taskId: string): void {
    try { this.open().prepare('DELETE FROM turn_checkpoints WHERE task_id=?').run(taskId) } catch { /* ignore */ }
  }
  turnCheckpointLatestForConv(convId: string, maxAgeSec = 3600): { body: string } | null {
    if (!convId) return null
    try {
      const r = this.open().prepare("SELECT body FROM turn_checkpoints WHERE conv_id=? AND status='running' AND updated>=? ORDER BY updated DESC LIMIT 1")
        .get(convId, Date.now() / 1000 - maxAgeSec) as any
      if (!r?.body) return null
      return { body: String(r.body) }
    } catch { return null }
  }

  /** 跨用户回合持久化的完整工具消息序列（含 assistant.tool_calls 与 tool 结果），供下一轮恢复而非只回传正文 */
  convContextSave(convId: string, messages: any[]): void {
    if (!convId || !Array.isArray(messages)) return
    try {
      this.open().prepare(
        'INSERT INTO conv_context(conv_id, ts, data) VALUES(?,?,?) ON CONFLICT(conv_id) DO UPDATE SET ts=excluded.ts, data=excluded.data',
      ).run(convId, Date.now() / 1000, JSON.stringify(messages))
    } catch { /* 持久化失败退回无状态模式，不影响本轮 */ }
  }
  convContextGet(convId: string): any[] | null {
    if (!convId) return null
    try {
      const r = this.open().prepare('SELECT data FROM conv_context WHERE conv_id=?').get(convId) as any
      if (!r) return null
      const parsed = JSON.parse(r.data || '[]')
      return Array.isArray(parsed) && parsed.length ? parsed : null
    } catch {
      return null
    }
  }
  convContextDelete(convIds: string[]): void {
    if (!Array.isArray(convIds) || !convIds.length) return
    try {
      const stmt = this.open().prepare('DELETE FROM conv_context WHERE conv_id=?')
      for (const id of convIds) if (id) stmt.run(String(id))
    } catch { /* ignore */ }
  }

  // —— 知识库文档（对齐 main.py kb_* 路由）——
  kbList(folder = '', limit = 200): Cfg[] {
    const db = this.open()
    const sql = folder
      ? 'SELECT id,title,folder,source,chars,truncated,ts FROM kb_docs WHERE folder=? ORDER BY ts DESC LIMIT ?'
      : 'SELECT id,title,folder,source,chars,truncated,ts FROM kb_docs ORDER BY ts DESC LIMIT ?'
    const rows = (folder ? db.prepare(sql).all(folder, limit) : db.prepare(sql).all(limit)) as any[]
    return rows
  }
  kbGet(id: number): Cfg | null {
    return (this.open().prepare('SELECT * FROM kb_docs WHERE id=?').get(id) as Cfg) || null
  }
  kbAdd(d: { title: string; folder?: string; source?: string; chars: number; truncated?: boolean; text: string }): number {
    const db = this.open()
    const r = db.prepare(
      'INSERT INTO kb_docs(ts,title,folder,source,chars,truncated,text) VALUES(?,?,?,?,?,?,?)',
    ).run(Date.now(), d.title, d.folder || '', d.source || '', d.chars, d.truncated ? 1 : 0, d.text)
    const id = Number(r.lastInsertRowid)
    try {
      const ins = db.prepare('INSERT INTO kb_chunks(doc_id,ord,text,chars) VALUES(?,?,?,?)')
      const tx = db.transaction(() => {
        for (const c of chunkText(d.text)) ins.run(id, c.ord, c.text, c.chars)
      })
      tx()
    } catch { /* 切块失败不影响文档本身入库，检索会退回整篇 LIKE */ }
    this.kbSemKey = ''
    return id
  }
  kbDelete(id: number): boolean {
    const db = this.open()
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM kb_chunks WHERE doc_id=?').run(id)
      return db.prepare('DELETE FROM kb_docs WHERE id=?').run(id).changes > 0
    })
    const ok = tx()
    this.kbSemKey = ''
    return ok
  }
  kbSearchLike(q: string, limit = 20): Cfg[] {
    const like = `%${q}%`
    const rows = this.open().prepare(
      `SELECT id,title,folder,ts,chars,truncated,text FROM kb_docs
       WHERE title LIKE ? OR text LIKE ? ORDER BY ts DESC LIMIT ?`,
    ).all(like, like, limit) as any[]
    return rows
  }

  /** 语义检索：建立在 kb_chunks 上的 TF-IDF 相似度 + 精确 LIKE 兜底。
   *  返回块级片段（title 带页码/块序），命中哪段返回哪段，不再整篇截前 500 字。 */
  kbSearchChunks(q: string, limit = 8): Cfg[] {
    const db = this.open()
    const query = String(q || '').trim()
    if (!query) return []
    // 迁移兼容：已有文档但还没切片（旧库升级）时补切一次
    const pending = db.prepare(
      `SELECT d.id, d.text FROM kb_docs d
       WHERE NOT EXISTS(SELECT 1 FROM kb_chunks c WHERE c.doc_id=d.id) AND LENGTH(d.text)>0`,
    ).all() as any[]
    if (pending.length) {
      const ins = db.prepare('INSERT INTO kb_chunks(doc_id,ord,text,chars) VALUES(?,?,?,?)')
      db.transaction(() => {
        for (const d of pending) {
          for (const c of chunkText(String(d.text || ''))) ins.run(d.id, c.ord, c.text, c.chars)
        }
      })()
      this.kbSemKey = ''
    }
    // 索引失效键：块数 + 最后一块 id + 文档数；任一变化即重建
    const stat = db.prepare('SELECT COUNT(*) n, COALESCE(MAX(id),0) mx FROM kb_chunks').get() as any
    const dstat = db.prepare('SELECT COUNT(*) n, COALESCE(MAX(ts),0) mx FROM kb_docs').get() as any
    const key = `${stat?.n || 0}:${stat?.mx || 0}:${dstat?.n || 0}:${dstat?.mx || 0}`
    if (!this.kbSem || this.kbSemKey !== key) {
      const rows = db.prepare(
        `SELECT c.id, d.title, c.text FROM kb_chunks c JOIN kb_docs d ON d.id=c.doc_id`,
      ).all() as any[]
      const idx = new SemanticIndex()
      if (idx.fit(rows.map((r) => ({ id: Number(r.id), title: String(r.title || ''), text: String(r.text || '') })))) {
        this.kbSem = idx
      } else {
        this.kbSem = idx // fit 失败也占位，query 会返回空，走 LIKE 兜底
      }
      this.kbSemKey = key
    }

    const hits = this.kbSem!.query(query, Math.max(limit * 2, 10))
    const out: Cfg[] = []
    const seen = new Set<number>()
    // 语义命中：按块 id 回表取所属文档与块文本
    if (hits.length) {
      const ids = hits.map((h) => h.id)
      const ph = ids.map(() => '?').join(',')
      const chunkRows = db.prepare(
        `SELECT c.id, c.doc_id, c.ord, c.text, d.title, d.folder
         FROM kb_chunks c JOIN kb_docs d ON d.id=c.doc_id WHERE c.id IN (${ph})`,
      ).all(...ids) as any[]
      const byId = new Map(chunkRows.map((r) => [Number(r.id), r]))
      for (const h of hits) {
        const row = byId.get(h.id)
        if (!row) continue
        seen.add(Number(row.id))
        out.push({
          doc_id: row.doc_id, chunk_id: row.id, ord: row.ord,
          title: row.title, folder: row.folder, text: row.text, score: h.score,
        })
      }
    }
    // 精确 LIKE 兜底（中文 3-8 字关键词 LIKE 命中率往往高于 n-gram 相似度）
    const like = `%${query}%`
    const likeRows = db.prepare(
      `SELECT c.id, c.doc_id, c.ord, c.text, d.title, d.folder
       FROM kb_chunks c JOIN kb_docs d ON d.id=c.doc_id
       WHERE c.text LIKE ? OR d.title LIKE ? ORDER BY d.ts DESC LIMIT ?`,
    ).all(like, like, limit + 5) as any[]
    for (const r of likeRows) {
      if (seen.has(Number(r.id))) continue
      seen.add(Number(r.id))
      out.push({
        doc_id: r.doc_id, chunk_id: r.id, ord: r.ord,
        title: r.title, folder: r.folder, text: r.text, score: 0, exact: true,
      })
    }
    // 精确命中优先，其余按相似度；块太多时保留 top N
    out.sort((a, b) => (b.exact ? 1 : 0) - (a.exact ? 1 : 0) || Number(b.score || 0) - Number(a.score || 0))
    return out.slice(0, limit)
  }

  // —— 上传原始文件（表格按行查询用）——
  uploadSave(d: { id: string; name: string; ext: string; path: string; chars: number }): void {
    this.open().prepare(
      'INSERT OR REPLACE INTO uploads(id,name,ext,path,chars,created) VALUES(?,?,?,?,?,?)',
    ).run(d.id, d.name, d.ext, d.path, d.chars, Date.now())
  }
  uploadGet(id: string): Cfg | null {
    return (this.open().prepare('SELECT * FROM uploads WHERE id=?').get(id) as Cfg) || null
  }

  // —— 分享（文件/会话）——
  shareGet(id: string): Cfg | null {
    return (this.open().prepare('SELECT * FROM shares WHERE id=?').get(id) as Cfg) || null
  }
  shareSave(id: string, title: string, conv: string): void {
    this.open().prepare('INSERT OR REPLACE INTO shares(id,title,conv,created) VALUES(?,?,?,?)')
      .run(id, title, conv, Date.now())
  }
  fileShareGet(id: string): Cfg | null {
    return (this.open().prepare('SELECT * FROM file_shares WHERE id=?').get(id) as Cfg) || null
  }
  fileShareSave(id: string, path: string, note = ''): void {
    this.open().prepare('INSERT OR REPLACE INTO file_shares(id,path,note,ts) VALUES(?,?,?,?)')
      .run(id, path, note, Date.now())
  }

  // —— usage 记账（main.py:_log_usage）——
  logUsage(entry: Cfg): void {
    try {
      const db = this.open()
      db.prepare(
        `INSERT INTO usage_log(ts, provider, model, prompt, completion, cached, cost, rounds, conv_id, kind,
          ttft_ms, ttft_avg_ms, gen_ms, tps, retries, retry_reasons, failovers, status, reasoning_tokens)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        entry.ts ?? Date.now() / 1000,
        String(entry.provider || ''),
        String(entry.model || ''),
        Math.trunc(Number(entry.prompt) || 0),
        Math.trunc(Number(entry.completion) || 0),
        Math.trunc(Number(entry.cached) || 0),
        entry.cost == null ? null : Number(entry.cost),
        Math.trunc(Number(entry.rounds) || 0),
        String(entry.conv_id || ''),
        String(entry.kind || 'chat'),
        Math.max(0, Math.trunc(Number(entry.ttft_ms) || 0)),
        Math.max(0, Math.trunc(Number(entry.ttft_avg_ms) || 0)),
        Math.max(0, Math.trunc(Number(entry.gen_ms) || 0)),
        Math.max(0, Number(entry.tps) || 0),
        Math.max(0, Math.trunc(Number(entry.retries) || 0)),
        String(entry.retry_reasons || '').slice(0, 200),
        Math.max(0, Math.trunc(Number(entry.failovers) || 0)),
        String(entry.status || 'ok').slice(0, 20),
        Math.max(0, Math.trunc(Number(entry.reasoning_tokens) || 0)),
      )
    } catch {
      /* 记账失败不阻塞对话 */
    }
  }

  /** 按时间区间取用量记录（新的在前），供 /api/billing/usage 聚合与耗时列表用 */
  usageRows(fromTs: number, toTs: number, limit = 5000): Cfg[] {
    try {
      return this.open().prepare(
        `SELECT ts, provider, model, prompt, completion, cached, cost, rounds, conv_id, kind,
          ttft_ms, ttft_avg_ms, gen_ms, tps, retries, retry_reasons, failovers, status, reasoning_tokens
         FROM usage_log WHERE ts>=? AND ts<=? ORDER BY ts DESC LIMIT ?`,
      ).all(fromTs, toTs, limit) as Cfg[]
    } catch {
      return []
    }
  }
}
