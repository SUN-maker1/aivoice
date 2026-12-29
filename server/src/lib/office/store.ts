// Office SQLite 持久化：表建在 sessions.db（复用 SessionStore 连接与 WAL 配置），与主聊天 convs 隔离。
import type { SessionStore } from '../../store.js'

type Cfg = Record<string, any>

export class OfficeRepository {
  private ready = false
  constructor(private sessions: SessionStore) {}

  private db() {
    const db = this.sessions.open()
    if (!this.ready) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS office_characters(
          id TEXT PRIMARY KEY, ord INTEGER DEFAULT 0, data TEXT NOT NULL, updated REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS office_tasks(
          id TEXT PRIMARY KEY, character_id TEXT, group_id TEXT, status TEXT, updated REAL NOT NULL, data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS office_tasks_updated ON office_tasks(updated DESC);
        CREATE INDEX IF NOT EXISTS office_tasks_char ON office_tasks(character_id, updated DESC);
        CREATE TABLE IF NOT EXISTS office_groups(
          id TEXT PRIMARY KEY, status TEXT, updated REAL NOT NULL, data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS office_meetings(
          id TEXT PRIMARY KEY, status TEXT, updated REAL NOT NULL, data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS office_messages(
          id TEXT PRIMARY KEY, character_id TEXT, task_id TEXT, role TEXT, content TEXT, ts REAL NOT NULL, meta TEXT
        );
        CREATE INDEX IF NOT EXISTS office_messages_char ON office_messages(character_id, ts);
        CREATE TABLE IF NOT EXISTS office_kv(
          key TEXT PRIMARY KEY, value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS office_routines(
          id TEXT PRIMARY KEY, enabled INTEGER DEFAULT 1, next_run REAL, updated REAL NOT NULL, data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS office_blackboard(
          id TEXT PRIMARY KEY, ts REAL NOT NULL, pinned INTEGER DEFAULT 0, data TEXT NOT NULL
        );
      `)
      this.ready = true
    }
    return db
  }

  loadCharacters(): Cfg[] {
    return this.db().prepare('SELECT data FROM office_characters ORDER BY ord ASC, updated ASC').all()
      .map((r: any) => { try { return JSON.parse(r.data) } catch { return null } })
      .filter(Boolean)
  }

  saveCharacter(c: Cfg, ord?: number): void {
    const db = this.db()
    const cur = ord ?? Number((db.prepare('SELECT ord FROM office_characters WHERE id=?').get(c.id) as any)?.ord || 0)
    const maxOrd = Number((db.prepare('SELECT COALESCE(MAX(ord),0) m FROM office_characters').get() as any)?.m || 0)
    db.prepare('INSERT OR REPLACE INTO office_characters(id, ord, data, updated) VALUES(?,?,?,?)')
      .run(c.id, cur || maxOrd + 1, JSON.stringify(c), Date.now() / 1000)
  }

  deleteCharacter(id: string): void {
    const db = this.db()
    db.prepare('DELETE FROM office_characters WHERE id=?').run(id)
    db.prepare('DELETE FROM office_messages WHERE character_id=?').run(id)
  }

  loadTasks(limit = 120): Cfg[] {
    return this.db().prepare('SELECT data FROM office_tasks ORDER BY updated DESC LIMIT ?').all(Math.max(1, Math.min(500, limit)))
      .map((r: any) => { try { return JSON.parse(r.data) } catch { return null } })
      .filter(Boolean)
  }

  saveTask(t: Cfg): void {
    this.db().prepare('INSERT OR REPLACE INTO office_tasks(id, character_id, group_id, status, updated, data) VALUES(?,?,?,?,?,?)')
      .run(t.id, t.characterId || '', t.groupId || '', t.status || 'queued', Date.now() / 1000, JSON.stringify(t))
  }

  deleteTasks(ids: string[]): void {
    if (!ids.length) return
    const db = this.db()
    const stmt = db.prepare('DELETE FROM office_tasks WHERE id=?')
    const runAll = db.transaction((list: string[]) => { for (const id of list) stmt.run(id) })
    runAll(ids)
  }

  loadGroups(limit = 60): Cfg[] {
    return this.db().prepare('SELECT data FROM office_groups ORDER BY updated DESC LIMIT ?').all(Math.max(1, Math.min(300, limit)))
      .map((r: any) => { try { return JSON.parse(r.data) } catch { return null } })
      .filter(Boolean)
  }

  saveGroup(g: Cfg): void {
    this.db().prepare('INSERT OR REPLACE INTO office_groups(id, status, updated, data) VALUES(?,?,?,?)')
      .run(g.id, g.status || 'planning', Date.now() / 1000, JSON.stringify(g))
  }

  loadMeetings(limit = 30): Cfg[] {
    return this.db().prepare('SELECT data FROM office_meetings ORDER BY updated DESC LIMIT ?').all(Math.max(1, Math.min(200, limit)))
      .map((r: any) => { try { return JSON.parse(r.data) } catch { return null } })
      .filter(Boolean)
  }

  saveMeeting(m: Cfg): void {
    this.db().prepare('INSERT OR REPLACE INTO office_meetings(id, status, updated, data) VALUES(?,?,?,?)')
      .run(m.id, m.status || 'running', Date.now() / 1000, JSON.stringify(m))
  }

  loadMessages(characterId: string, limit = 120): Cfg[] {
    const rows = this.db().prepare('SELECT * FROM office_messages WHERE character_id=? ORDER BY ts DESC LIMIT ?')
      .all(characterId, Math.max(1, Math.min(500, limit))) as any[]
    return rows.reverse().map((r) => {
      let meta: Cfg = {}
      try { meta = r.meta ? JSON.parse(r.meta) : {} } catch { /* ignore */ }
      return { id: r.id, characterId: r.character_id, taskId: r.task_id || '', role: r.role, content: r.content, ts: r.ts, ...meta }
    })
  }

  addMessage(m: { id: string; characterId: string; taskId?: string; role: string; content: string; ts?: number; meta?: Cfg }): void {
    const ts = m.ts ?? Date.now()
    const db = this.db()
    db.prepare('INSERT OR REPLACE INTO office_messages(id, character_id, task_id, role, content, ts, meta) VALUES(?,?,?,?,?,?,?)')
      .run(m.id, m.characterId, m.taskId || '', m.role, m.content, ts, JSON.stringify(m.meta || {}))
    db.prepare(`DELETE FROM office_messages WHERE character_id=? AND id NOT IN (
      SELECT id FROM office_messages WHERE character_id=? ORDER BY ts DESC LIMIT 300
    )`).run(m.characterId, m.characterId)
  }

  clearMessages(characterId: string): void {
    this.db().prepare('DELETE FROM office_messages WHERE character_id=?').run(characterId)
  }

  loadRoutines(): Cfg[] {
    return this.db().prepare('SELECT data FROM office_routines ORDER BY updated DESC').all()
      .map((r: any) => { try { return JSON.parse(r.data) } catch { return null } })
      .filter(Boolean)
  }

  saveRoutine(r: Cfg): void {
    this.db().prepare('INSERT OR REPLACE INTO office_routines(id, enabled, next_run, updated, data) VALUES(?,?,?,?,?)')
      .run(r.id, r.enabled ? 1 : 0, Number(r.nextRunAt || 0), Date.now() / 1000, JSON.stringify(r))
  }

  deleteRoutine(id: string): void {
    this.db().prepare('DELETE FROM office_routines WHERE id=?').run(id)
  }

  loadBlackboard(limit = 80): Cfg[] {
    return this.db().prepare('SELECT data FROM office_blackboard ORDER BY ts DESC LIMIT ?').all(Math.max(1, Math.min(200, limit)))
      .map((r: any) => { try { return JSON.parse(r.data) } catch { return null } })
      .filter(Boolean)
  }

  saveBlackboardEntry(e: Cfg): void {
    this.db().prepare('INSERT OR REPLACE INTO office_blackboard(id, ts, pinned, data) VALUES(?,?,?,?)')
      .run(e.id, Number(e.ts || Date.now()), e.pinned ? 1 : 0, JSON.stringify(e))
  }

  deleteBlackboardEntry(id: string): void {
    this.db().prepare('DELETE FROM office_blackboard WHERE id=?').run(id)
  }

  pruneBlackboard(keepUnpinned = 50): void {
    this.db().prepare(`DELETE FROM office_blackboard WHERE pinned=0 AND id NOT IN (
      SELECT id FROM office_blackboard WHERE pinned=0 ORDER BY ts DESC LIMIT ?
    )`).run(keepUnpinned)
  }

  getKv<T>(key: string, fallback: T): T {
    try {
      const r = this.db().prepare('SELECT value FROM office_kv WHERE key=?').get(key) as any
      return r?.value ? JSON.parse(r.value) : fallback
    } catch {
      return fallback
    }
  }

  setKv(key: string, value: unknown): void {
    this.db().prepare('INSERT OR REPLACE INTO office_kv(key, value) VALUES(?,?)').run(key, JSON.stringify(value))
  }
}
