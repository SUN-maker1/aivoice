import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, saveConfig as saveCfg, type ConfigStore } from '../../config.js'
import { estimateCost, providerForModel } from '../../llm.js'
import type { SessionStore } from '../../store.js'
import { llmOnce } from '../llm/llmonce.js'
import { buildThinkingWire } from '../llm/thinkingWire.js'
import { isQuotaExhausted } from '../../failover.js'
import { parseJsonObject } from '../common/jsonmode.js'

const timers = new Map<string, NodeJS.Timeout>()
const running = new Set<string>()

export function redactMemorySecrets(text: string): string {
  return String(text || '')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, 'Bearer [REDACTED_SECRET]')
    .replace(/\b(?:sk|oc_sk|ak)_[A-Za-z0-9_-]{12,}/g, '[REDACTED_SECRET]')
    .replace(/\b(api[_-]?key|token|password|passwd|secret)\s*[:=]\s*["']?[^\s,"'}]{6,}/gi, '$1=[REDACTED_SECRET]')
}

function messageText(m: any): string {
  const c = m?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((p: any) => p?.type === 'text' ? String(p.text || '') : p?.type === 'image_url' ? '[图片]' : '').filter(Boolean).join('\n')
  return ''
}

function serializeRollout(messages: any[]): string {
  const parts: string[] = []
  for (const m of messages.slice(-30)) {
    if (!m || !['user', 'assistant'].includes(m.role)) continue
    let text = messageText(m).trim()
    if (Array.isArray(m.activity)) {
      const tools = m.activity.map((a: any) => a?.label).filter(Boolean).slice(-8)
      if (tools.length) text += `\n[工具] ${tools.join('；')}`
    }
    if (text) parts.push(`${m.role === 'user' ? '用户' : '助手'}：${text}`)
  }
  return redactMemorySecrets(parts.join('\n\n')).slice(0, 18000)
}

async function callJson(store: ConfigStore, sessions: SessionStore, cfg: any, messages: Array<{ role: string; content: string }>, maxTokens: number): Promise<any | null> {
  const model = String(cfg.memory_model || cfg.routing?.summary_model || cfg.model || '').trim()
  const targetProv = providerForModel(cfg, model) || cfg
  // JSON 结构化提取属机械小任务：单次调用显式关思考（不改用户思考档），避免思考吃掉小 maxTokens 预算导致空正文重试
  const offWire = buildThinkingWire(targetProv, model, 'off')
  let usage = { prompt: 0, completion: 0, cached: 0 }
  let callErr = ''
  const answer = await llmOnce(store, cfg, messages, {
    model, maxTokens, timeoutMs: 120_000,
    provider: providerForModel(cfg, model) || undefined,
    extraBody: offWire.params,
    onUsage: (u) => { usage = u },
    onError: (m) => { callErr = m },
  })
  if (usage.prompt || usage.completion) {
    const prov = providerForModel(cfg, model) || cfg
    const [cost] = estimateCost(cfg, model, usage.prompt, usage.completion, usage.cached, String(prov.id || prov.name || ''))
    sessions.logUsage({
      ts: Date.now() / 1000, provider: String(prov.name || prov.id || ''), model,
      prompt: usage.prompt, completion: usage.completion, cached: usage.cached,
      cost, rounds: 0, conv_id: '', kind: 'memory',
    })
  }
  if (!answer) throw new Error(callErr || '记忆模型返回为空')
  const obj = parseJsonObject(redactMemorySecrets(answer))
  if (!obj) throw new Error('记忆模型返回的 JSON 无法解析')
  return obj
}

function saveRollout(db: any, convId: string, fields: Record<string, any>): void {
  const cur = db.prepare('SELECT * FROM memory_rollouts WHERE conv_id=?').get(convId) as any || {}
  const row = { ...cur, ...fields, updated: Date.now() }
  db.prepare(`INSERT INTO memory_rollouts(
    conv_id,source_updated,status,rollout_summary,rollout_slug,user_memory,project_memory,
    generated_at,last_usage,usage_count,error,retries,updated
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(conv_id) DO UPDATE SET
    source_updated=excluded.source_updated,status=excluded.status,
    rollout_summary=excluded.rollout_summary,rollout_slug=excluded.rollout_slug,
    user_memory=excluded.user_memory,project_memory=excluded.project_memory,
    generated_at=excluded.generated_at,last_usage=excluded.last_usage,
    usage_count=excluded.usage_count,error=excluded.error,retries=excluded.retries,updated=excluded.updated`).run(
    convId, Number(row.source_updated || 0), String(row.status || 'pending'),
    String(row.rollout_summary || ''), String(row.rollout_slug || ''),
    String(row.user_memory || ''), String(row.project_memory || ''),
    Number(row.generated_at || 0), Number(row.last_usage || 0), Number(row.usage_count || 0),
    String(row.error || ''), Number(row.retries || 0), row.updated,
  )
}

async function extractRollout(store: ConfigStore, sessions: SessionStore, conv: any): Promise<void> {
  const db = sessions.open()
  const cfg = loadConfig(store)
  const now = Date.now()
  saveRollout(db, conv.id, { source_updated: conv.updated, status: 'processing' })
  try {
    const messages = JSON.parse(conv.messages || '[]')
    const transcript = serializeRollout(Array.isArray(messages) ? messages : [])
    const result = await callJson(store, sessions, cfg, [
      {
        role: 'system',
        content: '你是编码助手的记忆提取器。只提取能帮助未来任务的高信号信息：稳定用户偏好、已验证的项目约定、有效命令/路径、失败原因与避坑方法。用户消息优先，助手建议未被采纳不能当事实。一次性问答、临时状态、泛泛建议不要记；没有高信号内容就返回空字段。禁止保存密钥、令牌、密码或大段工具输出。严格返回 JSON：{"rollout_summary":"会话摘要，可为空","rollout_slug":"短英文标识，可为空","user_memory":"跨项目用户偏好，可为空","project_memory":"仅属于当前工作区的项目知识，可为空"}',
      },
      { role: 'user', content: `工作区：${conv.ws_id || '无'}\n会话标题：${conv.title || ''}\n\n${transcript}` },
    ], 1600)
    const rolloutSummary = String(result.rollout_summary || '').trim().slice(0, 3000)
    const userMemory = String(result.user_memory || '').trim().slice(0, 1800)
    const projectMemory = String(result.project_memory || '').trim().slice(0, 1800)
    const noop = !rolloutSummary && !userMemory && !projectMemory
    saveRollout(db, conv.id, {
      source_updated: conv.updated,
      status: noop ? 'noop' : 'succeeded',
      rollout_summary: rolloutSummary,
      rollout_slug: String(result.rollout_slug || '').trim().slice(0, 80),
      user_memory: userMemory,
      project_memory: projectMemory,
      generated_at: Date.now(), error: '', retries: 0,
    })
  } catch (e: any) {
    const msg = String(e?.message || e)
    const quotaStop = isQuotaExhausted(0, msg) || /余额不足|额度不足|insufficient[_ ]?(?:quota|balance)/i.test(msg)
    const prev = db.prepare('SELECT retries FROM memory_rollouts WHERE conv_id=?').get(conv.id) as any
    saveRollout(db, conv.id, {
      status: 'failed', error: msg.slice(0, 300),
      retries: quotaStop ? 3 : Number(prev?.retries || 0) + 1, // 没额度就停止自动重试（retry>=3 不再自动重跑）
    })
    // 额度耗尽：写入暂停时间窗（30 分钟），后台定时调度期间不再反复发失败请求（对齐 Codex 记忆限额预检查）
    if (quotaStop) {
      try {
        const c2 = loadConfig(store)
        c2.memory_paused_until = Date.now() + 30 * 60_000
        saveCfg(store, c2)
      } catch { /* 暂停标记落盘失败不影响主流程 */ }
    }
  }
}

export async function runMemoryPhase1(store: ConfigStore, sessions: SessionStore, opts: { force?: boolean; idleMs?: number; limit?: number } = {}): Promise<number> {
  const cfg = loadConfig(store)
  if (!opts.force && cfg.memory_auto !== true) return 0
  if (!opts.force && Number(cfg.memory_paused_until || 0) > Date.now()) return 0
  const skipConvs = new Set<string>(Array.isArray(cfg.memory_skip_convs) ? cfg.memory_skip_convs.map(String) : [])
  const db = sessions.open()
  const now = Date.now()
  const idleMs = opts.idleMs ?? Math.max(30, Number(cfg.memory_idle_sec || 300)) * 1000
  const rows = db.prepare('SELECT * FROM convs ORDER BY updated DESC LIMIT 40').all() as any[]
  let done = 0
  for (const conv of rows) {
    if (done >= (opts.limit ?? 3)) break
    if (conv.parent_id) continue
    if (skipConvs.has(String(conv.id || ''))) continue // 会话级记忆开关关闭
    if (now - Number(conv.updated || 0) < idleMs) continue
    const prev = db.prepare('SELECT * FROM memory_rollouts WHERE conv_id=?').get(conv.id) as any
    if (prev?.status === 'processing' && now - Number(prev.updated || 0) < 600_000) continue
    if (prev && ['succeeded', 'noop'].includes(prev.status) && Number(prev.generated_at || 0) >= Number(conv.updated || 0)) continue
    if (prev?.status === 'failed') {
      if (Number(prev.retries || 0) >= 3) continue
      const backoff = Math.min(3600_000, 60_000 * 2 ** Number(prev.retries || 0))
      if (now - Number(prev.updated || 0) < backoff) continue
    }
    let messages: any[] = []
    try { messages = JSON.parse(conv.messages || '[]') } catch { /* 忽略 */ }
    if (!Array.isArray(messages) || messages.filter((m) => m?.role === 'user').length < 2) continue
    await extractRollout(store, sessions, conv)
    done++
  }
  return done
}

async function consolidateScope(store: ConfigStore, sessions: SessionStore, scope: 'user' | 'project', scopeId: string, force: boolean): Promise<boolean> {
  const db = sessions.open()
  const field = scope === 'user' ? 'user_memory' : 'project_memory'
  const artifactId = `${scope}:${scopeId}`
  const old = db.prepare('SELECT * FROM memory_artifacts WHERE id=?').get(artifactId) as any
  const rows = db.prepare(`SELECT * FROM memory_rollouts WHERE status='succeeded' AND ${field}<>'' ORDER BY usage_count DESC, generated_at DESC LIMIT 12`).all() as any[]
  if (!rows.length) return false
  const watermark = Math.max(...rows.map((r) => Number(r.generated_at || 0)))
  if (!force && old && watermark <= Number(old.watermark || 0)) return false
  const cfg = loadConfig(store)
  const entries = rows.map((r) => ({
    conv_id: r.conv_id, slug: r.rollout_slug, summary: r.rollout_summary,
    memory: r[field], generated_at: r.generated_at,
  }))
  const result = await callJson(store, sessions, cfg, [
    {
      role: 'system',
      content: '你是长期记忆合并器。把多条会话提取合并成简洁、可执行的记忆摘要，去重并保留已验证事实。不要编造，不要保存密钥或临时状态，不修改输入文件。严格返回 JSON：{"memory_summary":"1200 字以内，使用简短分节和条目"}',
    },
    {
      role: 'user',
      content: `范围：${scope === 'user' ? '用户（跨项目）' : `项目 ${scopeId}`}\n\n已有摘要：\n${old?.memory_summary || '（空）'}\n\n会话提取：\n${redactMemorySecrets(JSON.stringify(entries, null, 2))}`,
    },
  ], 1200)
  const summary = String(result.memory_summary || '').trim().slice(0, 3600)
  if (!summary) return false
  const now = Date.now()
  db.prepare(`INSERT INTO memory_artifacts(id,scope,scope_id,memory_summary,raw_memories,watermark,updated)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    memory_summary=excluded.memory_summary,raw_memories=excluded.raw_memories,
    watermark=excluded.watermark,updated=excluded.updated`).run(
    artifactId, scope, scopeId, summary, JSON.stringify(entries), watermark, now,
  )
  const stmt = db.prepare('UPDATE memory_rollouts SET usage_count=usage_count+1,last_usage=? WHERE conv_id=?')
  for (const r of rows) stmt.run(now, r.conv_id)
  const safeId = scopeId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) || 'project'
  const dir = join(sessions.getDataDir(), 'memories', scope === 'user' ? 'global' : safeId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'MEMORY.md'), `# 长期记忆（${scope === 'user' ? '用户' : `项目 ${scopeId}`}）\n\n${summary}\n`, 'utf-8')
  writeFileSync(join(dir, 'raw_memories.md'), `# 原始提取\n\n${entries.map((e) => `## ${e.slug || e.conv_id}\n\n${e.memory}\n\n摘要：${e.summary}\n`).join('\n')}`, 'utf-8')
  return true
}

export async function runMemoryPhase2(store: ConfigStore, sessions: SessionStore, opts: { force?: boolean } = {}): Promise<number> {
  const db = sessions.open()
  const userCount = (db.prepare("SELECT COUNT(*) AS n FROM memory_rollouts WHERE status='succeeded' AND user_memory<>''").get() as any)?.n || 0
  let done = 0
  if (userCount && await consolidateScope(store, sessions, 'user', '', !!opts.force)) done++
  const projects = db.prepare("SELECT DISTINCT convs.ws_id AS ws_id FROM memory_rollouts JOIN convs ON convs.id=memory_rollouts.conv_id WHERE memory_rollouts.status='succeeded' AND project_memory<>'' AND convs.ws_id<>''").all() as any[]
  for (const p of projects) {
    if (await consolidateScope(store, sessions, 'project', String(p.ws_id || ''), !!opts.force)) done++
  }
  return done
}

export async function runMemoryPipeline(store: ConfigStore, sessions: SessionStore, opts: { force?: boolean; idleMs?: number; limit?: number } = {}): Promise<{ extracted: number; consolidated: number }> {
  const key = store.dataDir
  if (running.has(key)) return { extracted: 0, consolidated: 0 }
  running.add(key)
  try {
    const extracted = await runMemoryPhase1(store, sessions, opts)
    const consolidated = await runMemoryPhase2(store, sessions, { force: opts.force })
    return { extracted, consolidated }
  } finally {
    running.delete(key)
  }
}

export function scheduleMemoryPipeline(store: ConfigStore, sessions: SessionStore): void {
  const cfg = loadConfig(store)
  if (cfg.memory_auto !== true || timers.has(store.dataDir) || running.has(store.dataDir)) return
  const timer = setTimeout(() => {
    timers.delete(store.dataDir)
    void runMemoryPipeline(store, sessions).catch(() => {})
  }, 1500)
  timer.unref?.()
  timers.set(store.dataDir, timer)
}

export function memoryPipelineStatus(store: ConfigStore, sessions: SessionStore): Record<string, any> {
  const cfg = loadConfig(store)
  const db = sessions.open()
  const rollouts = db.prepare('SELECT conv_id,source_updated,status,rollout_slug,error,retries,generated_at,usage_count FROM memory_rollouts ORDER BY updated DESC LIMIT 20').all()
  const artifacts = db.prepare('SELECT id,scope,scope_id,memory_summary,watermark,updated FROM memory_artifacts ORDER BY updated DESC').all()
  return {
    enabled: cfg.memory_auto === true,
    running: running.has(store.dataDir),
    idle_sec: Math.max(30, Number(cfg.memory_idle_sec || 300)),
    paused_until: Number(cfg.memory_paused_until || 0) || 0,
    skip_convs: Array.isArray(cfg.memory_skip_convs) ? cfg.memory_skip_convs.map(String) : [],
    rollouts, artifacts,
  }
}
