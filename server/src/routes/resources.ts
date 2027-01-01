// 资源型路由（对齐 ios/main.py）：providers / active / perm-mode / skills / commands / hooks /
// memories / kb / billing / config-export-import / files_shares 等。
// 数据落地：配置类走 ConfigStore，会话/记忆/知识库走 SessionStore。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import {
  loadConfig, saveConfig, normalizeConfig, publicConfig, modelsUrlFor, llmHeaders, applyUpstreamModelMeta, probeMissingModelMeta, type ConfigStore,
} from '../config.js'
import { isMasterRequest } from '../auth.js'
import type { SessionStore } from '../store.js'
import { saveHook, normHooks, saveCommand, normCommands } from '../lib/integrations/extensions.js'
import type { FileWatchService } from '../lib/integrations/fileWatcher.js'
import { MemorySystem, KINDS, SCOPES } from '../lib/agent/memory.js'
import { memoryPipelineStatus, runMemoryPipeline } from '../lib/agent/memoryPipeline.js'
import { MODES } from '../lib/agent/permissions.js'
import { discoverProjectSkills, mergeSkills, skillFromMd } from '../lib/agent/skills.js'
import { summarizeUsage } from '../lib/llm/usageStats.js'

type Opts = { store: ConfigStore; sessions: SessionStore; fileWatch?: FileWatchService }
const NO_STORE = { 'Cache-Control': 'no-store' }
const bodyOf = async (c: any): Promise<Record<string, any>> => {
  try { return await c.req.json() } catch { return {} }
}
const q = (v: any) => String(v ?? '').trim()

export function registerResourceRoutes(app: Hono, opts: Opts): void {
  const { store, sessions } = opts
  const masterOnly = (c: any) => isMasterRequest(store, c)

  // ============ 配置导入/导出（含全部明文 API Key，仅主口令可用） ============
  app.get('/api/config/export', (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '导出完整配置需要主口令' }, 403, NO_STORE)
    const cfg = loadConfig(store)
    return c.json({ ok: true, config: cfg }, 200, NO_STORE)
  })
  app.post('/api/config/import', async (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '导入完整配置需要主口令' }, 403, NO_STORE)
    const b = await bodyOf(c)
    const incoming = b.config && typeof b.config === 'object' ? b.config : b
    try {
      const merged = normalizeConfig({ ...loadConfig(store), ...incoming })
      saveConfig(store, merged)
      return c.json({ ok: true }, 200, NO_STORE)
    } catch (e: any) { return c.json({ ok: false, error: e?.message || String(e) }, 400) }
  })

  // ============ 模型运营商 ============
  app.get('/api/providers', (c) => {
    const cfg = loadConfig(store)
    void probeMissingModelMeta(store)
    return c.json((cfg.providers || []).map((p: any) => publicProvider(p)), 200, NO_STORE)
  })
  app.post('/api/providers', async (c) => {
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const providers: any[] = Array.isArray(cfg.providers) ? cfg.providers : []
    const id = q(b.id) || ('p' + Date.now().toString(36))
    const idx = providers.findIndex((p) => p.id === id)
    const prev = idx >= 0 ? providers[idx] : null
    const prevKey = String(prev?.api_key || '')
    const rawKey = q(b.api_key)
    const isMaskedKey = rawKey.includes('•') || rawKey === '***'
    const nextKey = b.clear_api_key === true ? '' : (rawKey && !isMaskedKey ? rawKey : prevKey)
    const nextBaseUrl = q(b.base_url) || String(prev?.base_url || '')
    const baseChanged = !!prev && nextBaseUrl !== String(prev.base_url || '')
    const protocolChanged = (b.protocol === 'anthropic' || b.protocol === 'openai') && b.protocol !== (prev?.protocol === 'anthropic' ? 'anthropic' : 'openai')
    if (!masterOnly(c) && (idx < 0 || baseChanged || protocolChanged || (rawKey && !isMaskedKey && rawKey !== prevKey) || b.clear_api_key === true)) {
      return c.json({ ok: false, error: '新增运营商或修改协议 / 接口地址 / API Key 需要主口令' }, 403, NO_STORE)
    }
    const prevModels: string[] = idx >= 0 && Array.isArray(prev.models) ? prev.models.map(String) : []
    const nextModels: string[] = Array.isArray(b.models) ? [...new Set<string>(b.models.map(String))] : prevModels
    const prevManual: string[] = idx >= 0 && Array.isArray(prev.manual_models) ? prev.manual_models.map(String) : []
    // 手动新增/删除的模型记入 manual_models，防止 /refresh 用上游 /models 全量覆盖时冲掉手动添加项
    const addedManual = Array.isArray(b.models) ? nextModels.filter((m) => !prevModels.includes(m)) : []
    const removed = prevModels.filter((m) => !nextModels.includes(m))
    const manualModels = [...new Set([...prevManual.filter((m) => !removed.includes(m)), ...addedManual])]
    const entry = {
      ...(prev || {}),
      id,
      name: q(b.name) || (prev ? prev.name : '') || id,
      // 局部更新（如只加模型 ID）时未带的字段要保留原值，不能被清空；掩码回显绝不写回磁盘
      base_url: nextBaseUrl,
      api_key: nextKey,
      protocol: b.protocol === 'anthropic' || b.protocol === 'openai' ? b.protocol : (prev?.protocol === 'anthropic' ? 'anthropic' : 'openai'),
      models: nextModels,
      manual_models: manualModels,
      enabled: b.enabled !== false,
    }
    if (idx >= 0) providers[idx] = entry
    else providers.push(entry)
    cfg.providers = providers
    saveConfig(store, cfg)
    return c.json({ ok: true, provider: publicProvider(entry) }, 200, NO_STORE)
  })
  app.delete('/api/providers/:id', (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '删除运营商需要主口令' }, 403, NO_STORE)
    const cfg = loadConfig(store)
    const removedId = c.req.param('id')
    cfg.providers = (cfg.providers || []).filter((p: any) => p.id !== removedId)
    if (!cfg.providers.length) {
      cfg.base_url = ''
      cfg.api_key = ''
      cfg.model = ''
      cfg.active = { provider: '', model: '' }
    } else if (cfg.active?.provider === removedId || !(cfg.providers || []).some((p: any) => p.id === cfg.active?.provider)) {
      const first = cfg.providers[0]
      cfg.active = { provider: first.id, model: first.models?.[0] || '' }
      cfg.base_url = String(first.base_url || '')
      cfg.api_key = String(first.api_key || '')
      cfg.model = cfg.active.model
    }
    saveConfig(store, cfg)
    return c.json({ ok: true }, 200, NO_STORE)
  })
  app.post('/api/providers/:id/model_meta', async (c) => {
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const p = (cfg.providers || []).find((x: any) => x.id === c.req.param('id'))
    if (!p) return c.json({ ok: false, error: '运营商不存在' }, 404)
    const meta = { ...(p.model_meta || {}) }
    const model = q(b.model)
    if (!model) return c.json({ ok: false, error: '缺少 model' }, 400)
    const nextMeta: Record<string, any> = { ...(meta[model] || {}) }
    // 白名单字段更新：不允许外部直接塞 thinking_wire/caps_source 等内部学习字段
    if ('thinking' in b) {
      const THINK_SET = new Set(['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'persistent'])
      if (!THINK_SET.has(String(b.thinking))) return c.json({ ok: false, error: '非法思考档位' }, 400)
      nextMeta.thinking = String(b.thinking)
    }
    if ('caps' in b) {
      if (Array.isArray(b.caps)) {
        nextMeta.caps = b.caps.filter((x: any) => ['vision', 'image', 'audio', 'video', 'reasoning', 'realtime'].includes(String(x)))
        nextMeta.caps_source = 'manual'
      } else if (b.caps === null) {
        delete nextMeta.caps
        delete nextMeta.caps_source
      }
    }
    if ('ctx' in b) {
      if (b.ctx === null || b.ctx === '') {
        delete nextMeta.ctx
        delete nextMeta.ctx_source
      } else if (typeof b.ctx === 'number' && Number.isFinite(b.ctx) && b.ctx >= 1000 && b.ctx <= 10_000_000) {
        nextMeta.ctx = Math.trunc(b.ctx)
        nextMeta.ctx_source = 'manual'
      } else {
        return c.json({ ok: false, error: '上下文窗口需在 1000 ~ 10,000,000 之间' }, 400)
      }
    }
    meta[model] = nextMeta
    p.model_meta = meta
    saveConfig(store, cfg)
    return c.json({ ok: true }, 200, NO_STORE)
  })
  app.post('/api/providers/:id/refresh', async (c) => {
    const cfg = loadConfig(store)
    const p = (cfg.providers || []).find((x: any) => x.id === c.req.param('id'))
    if (!p) return c.json({ ok: false, error: '运营商不存在' }, 404)
    try {
      const res = await fetch(modelsUrlFor(p), { headers: llmHeaders(p), signal: AbortSignal.timeout(15000) })
      if (!res.ok) return c.json({ ok: false, error: `HTTP ${res.status}` }, 200, NO_STORE)
      const data: any = await res.json()
      const items = Array.isArray(data) ? data : (data.data || data.models || [])
      const models = items.map((m: any) => String(m.id || m.name || '')).filter(Boolean)
      if (models.length) {
        const manual = new Set<string>(Array.isArray(p.manual_models) ? p.manual_models.map(String) : [])
        const activeModel = cfg.active?.provider === p.id ? String(cfg.active?.model || '') : ''
        if (activeModel) manual.add(activeModel)
        p.manual_models = [...manual]
        p.models = [...new Set([...models, ...manual])]
        applyUpstreamModelMeta(p, items)
        saveConfig(store, cfg)
      }
      return c.json({ ok: true, models }, 200, NO_STORE)
    } catch (e: any) { return c.json({ ok: false, error: e?.message || String(e) }, 200, NO_STORE) }
  })

  // 手动选模型后锁定，避免工作区编码路由覆盖（对齐 main.py /api/active + apply_active）：
  // 切模型 = 切运营商：base_url/api_key/视觉/规划/语音字段全部跟到新运营商，
  // 只改 model 名字不换端点的话，请求会打到旧运营商报 model not found。
  app.post('/api/active', async (c) => {
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const pid = q(b.provider)
    const model = q(b.model)
    const prov = (cfg.providers || []).find((p: any) => String(p.id) === pid)
    if (!prov) return c.json({ ok: false, error: '运营商不存在' }, 400, NO_STORE)
    if (model && Array.isArray(prov.models) && !prov.models.includes(model)) {
      prov.models.push(model)
      prov.manual_models = [...new Set([...(Array.isArray(prov.manual_models) ? prov.manual_models : []), model])]
    }
    cfg.active = { provider: pid, model }
    cfg.base_url = String(prov.base_url || '')
    cfg.api_key = String(prov.api_key || '')
    cfg.model = model
    for (const f of ['vision_model', 'cu_aux_model', 'planner_model', 'asr_model', 'tts_model', 'tts_voice']) {
      if ((prov as any)[f]) (cfg as any)[f] = (prov as any)[f]
    }
    cfg.model_locked = true
    const routing = (cfg.routing || {}) as any
    routing.model_locked = true
    cfg.routing = routing
    saveConfig(store, cfg)
    return c.json({ ok: true, model: cfg.model, model_locked: true, config: publicConfig(cfg, masterOnly(c)) }, 200, NO_STORE)
  })
  app.post('/api/perm-mode', async (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '切换权限档位需要主口令（可在电脑端操作）' }, 403, NO_STORE)
    const b = await bodyOf(c)
    const mode = q(b.mode)
    /* 白名单直接用 MODES，不要再手写一份——
       之前这里硬编码 ['default','plan','auto','bypass']，前端加 acceptEdits 后
       每次选「接受编辑」都被 400 拒掉，界面上表现就是「选了没反应」。
       档位增删只改 lib/permissions.ts 一处。 */
    if (!(MODES as readonly string[]).includes(mode)) return c.json({ ok: false, error: '非法模式' }, 400)
    const cfg = loadConfig(store)
    cfg.perm_mode = mode
    saveConfig(store, cfg)
    return c.json({ ok: true, mode }, 200, NO_STORE)
  })

  // ============ 技能 ============
  app.get('/api/skills', (c) => {
    const cfg = loadConfig(store)
    return c.json(normSkills(cfg), 200, NO_STORE)
  })
  app.post('/api/skills', async (c) => {
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const skills = normSkills(cfg)
    const id = q(b.id) || ('sk' + Date.now().toString(36))
    const idx = skills.findIndex((s) => s.id === id)
    const entry = {
      ...(idx >= 0 ? skills[idx] : {}), id,
      name: q(b.name), desc: q(b.desc).slice(0, 500), content: q(b.content),
      allowed_tools: Array.isArray(b.allowed_tools) ? b.allowed_tools : [],
      enabled: b.enabled !== false,
    }
    if (idx >= 0) skills[idx] = entry
    else skills.push(entry)
    cfg.skills = skills
    saveConfig(store, cfg)
    return c.json({ ok: true, id }, 200, NO_STORE)
  })
  app.post('/api/skills/:id/toggle', (c) => {
    const cfg = loadConfig(store)
    const skills = normSkills(cfg)
    const s = skills.find((x) => x.id === c.req.param('id'))
    if (!s) return c.json({ ok: false, error: '技能不存在' }, 404)
    s.enabled = !s.enabled
    saveConfig(store, cfg)
    return c.json({ ok: true, enabled: s.enabled }, 200, NO_STORE)
  })
  app.delete('/api/skills/:id', (c) => {
    const cfg = loadConfig(store)
    cfg.skills = normSkills(cfg).filter((s) => s.id !== c.req.param('id'))
    saveConfig(store, cfg)
    return c.json({ ok: true }, 200, NO_STORE)
  })
  app.post('/api/skills/import', async (c) => {
    const b = await bodyOf(c)
    const text = q(b.content || b.text)
    if (!text) return c.json({ ok: false, error: '缺少技能内容' }, 400)
    try {
      const sk = skillFromMd(text, b.source || 'import', q(b.path))
      const cfg = loadConfig(store)
      const skills = normSkills(cfg)
      const id = 'sk' + Date.now().toString(36)
      skills.push({ id, ...sk, enabled: true })
      cfg.skills = skills
      saveConfig(store, cfg)
      return c.json({ ok: true, id, skill: sk }, 200, NO_STORE)
    } catch (e: any) { return c.json({ ok: false, error: e?.message || String(e) }, 400) }
  })
  app.get('/api/skills/discovered', (c) => {
    const wsId = q(c.req.query('ws_id'))
    const db = sessions.open()
    const row = db.prepare('SELECT path FROM workspaces WHERE id=?').get(wsId) as any
    const found = row ? discoverProjectSkills(String(row.path)) : []
    return c.json({ ok: true, skills: found }, 200, NO_STORE)
  })
  app.get('/api/skills/all', (c) => {
    const cfg = loadConfig(store)
    const wsId = q(c.req.query('ws_id'))
    const db = sessions.open()
    const row = db.prepare('SELECT path FROM workspaces WHERE id=?').get(wsId) as any
    const proj = row ? discoverProjectSkills(String(row.path)) : []
    return c.json(mergeSkills(normSkills(cfg), proj), 200, NO_STORE)
  })
  // 技能建议的真身在 misc.ts：这里原有两条空壳 GET/POST，因本文件先注册而永久遮蔽真实现
  // （建议列表恒为空、dismiss 不生效）。已删除，禁止再回填占位路由。

  // ============ 斜杠命令 ============
  app.get('/api/commands', (c) => c.json(normCommands(loadConfig(store)), 200, NO_STORE))
  app.post('/api/commands', async (c) => {
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const r = saveCommand(cfg, b, q(b.id))
    saveConfig(store, cfg)
    return c.json(r, 200, NO_STORE)
  })
  app.post('/api/commands/:id/toggle', (c) => {
    const cfg = loadConfig(store)
    const cmd = normCommands(cfg).find((x) => x.id === c.req.param('id'))
    if (!cmd) return c.json({ ok: false, error: '命令不存在' }, 404)
    cmd.enabled = !cmd.enabled
    saveConfig(store, cfg)
    return c.json({ ok: true, enabled: cmd.enabled }, 200, NO_STORE)
  })
  app.delete('/api/commands/:id', (c) => {
    const cfg = loadConfig(store)
    cfg.commands = normCommands(cfg).filter((x) => x.id !== c.req.param('id'))
    saveConfig(store, cfg)
    return c.json({ ok: true }, 200, NO_STORE)
  })

  // ============ Hooks ============
  app.get('/api/hooks', (c) => c.json(normHooks(loadConfig(store)), 200, NO_STORE))
  app.get('/api/hooks/file-watch/status', (c) => c.json(opts.fileWatch ? opts.fileWatch.status() : { ok: true, watchers: [], disabled: true }, 200, NO_STORE))
  app.post('/api/hooks/file-watch/sync', (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '操作文件监听需要主口令' }, 403, NO_STORE)
    opts.fileWatch?.sync()
    return c.json(opts.fileWatch ? opts.fileWatch.status() : { ok: true, disabled: true }, 200, NO_STORE)
  })
  app.post('/api/hooks', async (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '新增或修改 Hook 需要主口令（可在电脑端设置 → 扩展中操作）' }, 403, NO_STORE)
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const r = saveHook(cfg, b, q(b.id))
    if (r.ok) {
      saveConfig(store, cfg)
      opts.fileWatch?.sync()
    }
    return c.json(r, 200, NO_STORE)
  })
  app.post('/api/hooks/:id/toggle', (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '启停 Hook 需要主口令' }, 403, NO_STORE)
    const cfg = loadConfig(store)
    const h = normHooks(cfg).find((x) => x.id === c.req.param('id'))
    if (!h) return c.json({ ok: false, error: '钩子不存在' }, 404)
    h.enabled = !h.enabled
    saveConfig(store, cfg)
    opts.fileWatch?.sync()
    return c.json({ ok: true, enabled: h.enabled }, 200, NO_STORE)
  })
  app.delete('/api/hooks/:id', (c) => {
    if (!masterOnly(c)) return c.json({ ok: false, error: '删除 Hook 需要主口令' }, 403, NO_STORE)
    const cfg = loadConfig(store)
    cfg.hooks = normHooks(cfg).filter((x) => x.id !== c.req.param('id'))
    saveConfig(store, cfg)
    opts.fileWatch?.sync()
    return c.json({ ok: true }, 200, NO_STORE)
  })

  // ============ 记忆 ============
  const mem = new MemorySystem(sessions)
  app.get('/api/memories', (c) => {
    const scope = q(c.req.query('scope')) || 'user'
    const scopeId = q(c.req.query('scope_id')) || q(c.req.query('ws_id'))
    const limit = Math.trunc(Number(c.req.query('limit')) || 200)
    return c.json(mem.list(scope, scopeId, limit), 200, NO_STORE)
  })
  app.post('/api/memories', async (c) => {
    const b = await bodyOf(c)
    const r = mem.add(q(b.content), {
      scope: q(b.scope) || undefined, scope_id: q(b.scope_id) || undefined,
      kind: q(b.kind) || undefined, tags: Array.isArray(b.tags) ? b.tags : [],
      pinned: !!b.pinned, dedupe: b.dedupe !== false,
    })
    return c.json({ ok: !r.err, item: r.row, error: r.err }, 200, NO_STORE)
  })
  app.post('/api/memories/migrate', async (c) => {
    const cfg = loadConfig(store)
    const added = mem.migrateLegacy(Array.isArray(cfg.memory_notes) ? cfg.memory_notes : [])
    return c.json({ ok: true, added }, 200, NO_STORE)
  })
  app.get('/api/memories/pipeline', (c) => c.json({ ok: true, ...memoryPipelineStatus(store, sessions) }, 200, NO_STORE))
  // 按会话开关记忆提取（对齐 Codex /memories 的会话级读/写开关）：enabled=false 把会话加入跳过名单
  app.post('/api/memories/conv', async (c) => {
    const b = await bodyOf(c)
    const convId = q(b.conv_id).slice(0, 120)
    if (!convId) return c.json({ ok: false, error: '需要 conv_id' }, 200, NO_STORE)
    const cfg = loadConfig(store)
    const cur = Array.isArray(cfg.memory_skip_convs) ? cfg.memory_skip_convs.map(String) : []
    const enabled = b.enabled !== false
    const next = enabled ? cur.filter((x) => x !== convId) : [...new Set([...cur, convId])].slice(-500)
    cfg.memory_skip_convs = next
    saveConfig(store, cfg)
    return c.json({ ok: true, conv_id: convId, enabled, skip_convs: next }, 200, NO_STORE)
  })
  app.post('/api/memories/pipeline', async (c) => {
    try {
      const result = await runMemoryPipeline(store, sessions, { force: true })
      return c.json({ ok: true, ...result, ...memoryPipelineStatus(store, sessions) }, 200, NO_STORE)
    } catch (e: any) {
      return c.json({ ok: false, error: String(e?.message || e).slice(0, 300) }, 200, NO_STORE)
    }
  })
  app.patch('/api/memories/:id', async (c) => {
    const b = await bodyOf(c)
    const r = mem.update(c.req.param('id'), b)
    return c.json({ ok: !r.err, item: r.row, error: r.err }, 200, NO_STORE)
  })
  app.post('/api/memories/:id/pin', (c) => c.json({ ok: true, item: mem.togglePin(c.req.param('id')) }, 200, NO_STORE))
  app.delete('/api/memories/:id', (c) => c.json({ ok: mem.delete(c.req.param('id')) }, 200, NO_STORE))

  // 兼容旧 /api/memory 单条接口
  app.get('/api/memory', (c) => c.json(mem.list(q(c.req.query('scope')) || 'user'), 200, NO_STORE))
  app.post('/api/memory', async (c) => {
    const b = await bodyOf(c)
    const r = mem.add(q(b.content), { scope: q(b.scope) || 'user', kind: q(b.kind) || 'note' })
    return c.json({ ok: !r.err, item: r.row }, 200, NO_STORE)
  })
  app.delete('/api/memory/:id', (c) => c.json({ ok: mem.delete(c.req.param('id')) }, 200, NO_STORE))

  // ============ 知识库 ============
  app.get('/api/kb/docs', (c) => {
    const query = q(c.req.query('q'))
    const folder = q(c.req.query('folder'))
    const docs = query ? sessions.kbSearchLike(query, 50) : sessions.kbList(folder, 200)
    return c.json({ ok: true, docs }, 200, NO_STORE)
  })
  app.post('/api/kb/docs', async (c) => {
    const b = await bodyOf(c)
    const text = q(b.text)
    if (!text) return c.json({ ok: false, error: '缺少正文' }, 400)
    const id = sessions.kbAdd({ title: q(b.title) || '未命名', folder: q(b.folder), source: q(b.source), chars: text.length, truncated: !!b.truncated, text })
    return c.json({ ok: true, id, chars: text.length }, 200, NO_STORE)
  })
  app.get('/api/kb/docs/:id', (c) => {
    const doc = sessions.kbGet(Number(c.req.param('id')))
    return doc ? c.json(doc, 200, NO_STORE) : c.json({ ok: false, error: '不存在' }, 404)
  })
  app.delete('/api/kb/docs/:id', (c) => c.json({ ok: sessions.kbDelete(Number(c.req.param('id'))) }, 200, NO_STORE))
  // KB 分区清单的真身在 routes.ts（返回 {name,n}，前端 KbFolder 依赖这个结构）；
  // 这里的同名版本返回字符串数组且被 Hono 先注册者遮蔽，属于死代码，已删除。

  // ============ 计费/单价 ============
  app.get('/api/billing/balance', (c) => c.json({ ok: true, balance: null, note: 'TS 后端不查询运营商余额' }, 200, NO_STORE))
  app.get('/api/billing/prices', (c) => {
    const pk = q(c.req.query('provider'))
    if (pk) {
      const cfg = loadConfig(store)
      return c.json({ provider: pk, prices: cfg.provider_prices?.[pk] || {}, global_prices: cfg.prices || {} }, 200, NO_STORE)
    }
    return c.json(loadConfig(store).prices || {}, 200, NO_STORE)
  })
  app.post('/api/billing/prices', async (c) => {
    const b = await bodyOf(c)
    const cfg = loadConfig(store)
    const pk = q(b.provider)
    if (pk) {
      const provider_prices = { ...(cfg.provider_prices || {}) }
      const table = { ...(provider_prices[pk] || {}) }
      if (b.clear) delete table[q(b.model)]
      else table[q(b.model)] = { in: Number(b.in) || 0, cached_in: Number(b.cached_in) || 0, out: Number(b.out) || 0, source: q(b.source) || `运营商 ${pk} 自定义单价` }
      provider_prices[pk] = table
      cfg.provider_prices = provider_prices
    } else {
      const prices = { ...(cfg.prices || {}) }
      if (b.clear) delete prices[q(b.model)]
      else prices[q(b.model)] = { in: Number(b.in) || 0, cached_in: Number(b.cached_in) || 0, out: Number(b.out) || 0, source: q(b.source) || '自定义单价' }
      cfg.prices = prices
    }
    saveConfig(store, cfg)
    return c.json({ ok: true }, 200, NO_STORE)
  })
  app.get('/api/billing/usage', (c) => {
    const qs = c.req.query() as Record<string, string | undefined>
    const days = Math.max(1, Math.min(365, Math.trunc(Number(qs.days) || 30)))
    // 本地日界：start/end 为 YYYY-MM-DD（日历热力图用），否则取最近 N 天（含今天）
    const parseDay = (s: string | undefined, endOfDay: boolean): number => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''))
      if (!m) return NaN
      const d = endOfDay
        ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999)
        : new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0)
      return d.getTime() / 1000
    }
    const s = parseDay(qs.start, false)
    const e = parseDay(qs.end, true)
    let fromTs: number
    let toTs: number
    if (Number.isFinite(s) && Number.isFinite(e) && e >= s) {
      fromTs = s
      toTs = e
    } else {
      const now = new Date()
      fromTs = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)).getTime() / 1000
      toTs = Date.now() / 1000 + 1
    }
    const rows = sessions.usageRows(fromTs, toTs, 5000)
    const stats = summarizeUsage(rows, { recentLimit: 40 })
    return c.json({ ok: true, days, ...stats, items: rows.slice(0, 500) }, 200, NO_STORE)
  })
  app.post('/api/billing/prices/refresh', (c) => c.json({ ok: true, note: '内置单价已是最新' }, 200, NO_STORE))

  // ============ 分享 ============
  app.get('/api/files_shares', (c) => {
    const db = sessions.open()
    return c.json(db.prepare('SELECT * FROM file_shares ORDER BY ts DESC').all(), 200, NO_STORE)
  })
  app.post('/api/files_shares', async (c) => {
    const b = await bodyOf(c)
    const id = q(b.id) || ('fs_' + Date.now().toString(36))
    sessions.fileShareSave(id, q(b.path), q(b.note))
    return c.json({ ok: true, id }, 200, NO_STORE)
  })
  app.delete('/api/files_shares/:id', (c) => {
    sessions.open().prepare('DELETE FROM file_shares WHERE id=?').run(c.req.param('id'))
    return c.json({ ok: true }, 200, NO_STORE)
  })
  app.post('/api/share', async (c) => {
    const b = await bodyOf(c)
    // 前端发的是 { title, messages: [...] }（对齐 python 的 create_share）；兼容旧的 conv 字符串
    const msgs = Array.isArray(b.messages)
      ? b.messages
      : typeof b.conv === 'string' && b.conv.trim()
        ? (() => { try { return JSON.parse(b.conv) } catch { return [] } })()
        : []
    const list = (Array.isArray(msgs) ? msgs : []).filter((m: any) => m && typeof m === 'object' && String(m.content || '').trim()).slice(0, 200)
    const id = q(b.id) || randomBytes(6).toString('hex')
    sessions.shareSave(id, q(b.title) || '分享会话', JSON.stringify(list))
    return c.json({ ok: true, id }, 200, NO_STORE)
  })
}

function publicProvider(p: any): any {
  if (!p) return p
  return { ...p, api_key: p.api_key ? '***' : '' }
}
function normSkills(cfg: any): any[] {
  if (!Array.isArray(cfg.skills)) cfg.skills = []
  return cfg.skills.filter((s: any) => s && typeof s === 'object')
}
