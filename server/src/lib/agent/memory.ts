// 分层记忆业务逻辑（对齐 ios/memory.py）。数据存取委托给 SessionStore 的 mem* 方法。
import { randomBytes } from 'node:crypto'
import type { SessionStore } from '../../store.js'

export const KINDS = ['fact', 'preference', 'decision', 'person', 'project', 'note'] as const
export const SCOPES = ['user', 'project'] as const

export class MemorySystem {
  constructor(private store: SessionStore) {}

  list(scope = 'user', scopeId = '', limit = 200): any[] {
    return this.store.memList(scope, scopeId, limit)
  }
  allScopes(limit = 500): any[] { return this.store.memAll(limit) }
  get(mid: string): any | null { return this.store.memGet(mid) }

  add(content: string, opts: {
    scope?: string; scope_id?: string; kind?: string; tags?: string[];
    pinned?: boolean; mid?: string; dedupe?: boolean
  } = {}): { row: any | null; err: string; created: boolean } {
    let c = String(content || '').trim().slice(0, 1000)
    if (!c) return { row: null, err: '记忆内容不能为空', created: false }
    const scope = (SCOPES as readonly string[]).includes(opts.scope || '') ? opts.scope! : 'user'
    const kind = (KINDS as readonly string[]).includes(opts.kind || '') ? opts.kind! : 'note'
    const tags = (opts.tags || []).map((t) => String(t).trim().slice(0, 30)).filter(Boolean).slice(0, 10)
    const scopeId = opts.scope_id || ''

    if (opts.dedupe !== false) {
      const dup = this.store.memList(scope, scopeId, 500).find((m) => m.content === c)
      if (dup) {
        this.store.memBumpHits([dup.id])
        return { row: this.store.memGet(dup.id), err: '', created: false }
      }
    }
    let mid = opts.mid || ('mem' + String(Date.now()).slice(-12) + randomBytes(2).toString('hex'))
    if (mid.startsWith('mem') && mid.length > 20) mid = mid.slice(0, 20)
    const row = this.store.memAdd({
      id: mid, content: c, scope, scope_id: scopeId, kind, tags, pinned: !!opts.pinned,
    })
    return { row, err: '', created: true }
  }

  update(mid: string, fields: Record<string, any>): { row: any | null; err: string } {
    const clean: Record<string, any> = {}
    for (const [k, v] of Object.entries(fields)) {
      if (!['content', 'kind', 'tags', 'pinned', 'scope', 'scope_id'].includes(k)) continue
      if (k === 'content') {
        const c = String(v || '').trim().slice(0, 1000)
        if (!c) return { row: null, err: '内容不能为空' }
        clean[k] = c
      } else if (k === 'kind') {
        if ((KINDS as readonly string[]).includes(String(v))) clean[k] = v
      } else if (k === 'scope') {
        if ((SCOPES as readonly string[]).includes(String(v))) clean[k] = v
      } else if (k === 'tags') {
        clean[k] = (Array.isArray(v) ? v : []).map((t: any) => String(t).trim().slice(0, 30)).filter(Boolean).slice(0, 10)
      } else if (k === 'pinned') {
        clean[k] = !!v
      } else {
        clean[k] = v
      }
    }
    return this.store.memUpdate(mid, clean)
  }

  delete(mid: string): boolean { return this.store.memDelete(mid) }
  togglePin(mid: string): any | null { return this.store.memTogglePin(mid) }

  listArtifacts(wsId = ''): any[] {
    const rows = this.store.open().prepare(
      'SELECT * FROM memory_artifacts WHERE (scope=? AND scope_id=?) OR (scope=? AND scope_id=?) ORDER BY scope, scope_id',
    ).all('user', '', 'project', wsId) as any[]
    return rows.filter((r) => String(r.memory_summary || '').trim())
  }

  injectText(wsId = '', budget = 6000): string {
    const user = this.list('user', '', 200)
    const proj = wsId ? this.list('project', wsId, 200) : []
    const entries: Array<{ line: string; id?: string }> = [...user, ...proj].map((m) => ({
      id: m.id,
      line: `- [${m.scope === 'user' ? '用户记忆' : '项目记忆'}/${m.kind}${m.pinned ? '/置顶' : ''}] ${m.content}`,
    }))
    for (const a of this.listArtifacts(wsId)) {
      const tag = a.scope === 'user' ? '用户记忆整理' : '项目记忆整理'
      entries.push({ line: `- [${tag}] ${String(a.memory_summary).trim()}` })
    }
    if (!entries.length) return ''
    const lines: string[] = []
    const usedIds: string[] = []
    let used = 0, omitted = 0
    for (const entry of entries) {
      if (used + entry.line.length > budget) { omitted++; continue }
      lines.push(entry.line)
      used += entry.line.length
      if (entry.id) usedIds.push(entry.id)
    }
    if (usedIds.length) this.store.memBumpHits(usedIds)
    const head = '【长期记忆】以下是你记住的事实与偏好，回答时自然遵循（不要复述这些条目）：\n'
    const tail = omitted ? `\n（还有 ${omitted} 条记忆因篇幅未注入，可在对话里让我按需查询。）` : ''
    return head + lines.join('\n') + tail
  }

  migrateLegacy(notes: string[]): number {
    let added = 0
    for (const n of notes || []) {
      const r = this.add(String(n).trim(), { scope: 'user', kind: 'preference', dedupe: true })
      if (r.created) added++
    }
    return added
  }

  summaryGet(convId: string, md5: string): string {
    return convId && md5 ? this.store.summaryGet(convId, md5) : ''
  }
  summarySave(convId: string, md5: string, summary: string): void {
    if (convId && md5 && summary) this.store.summarySave(convId, md5, summary)
  }
}
