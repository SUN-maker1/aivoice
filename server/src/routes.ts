// 骨架期实现的路由：health / server_info / config(读写) / models / ws 列表 / kb 分区。
// 每个路由的行为注释标注了 ios/main.py 中的对照位置。
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { basename, extname, join, normalize, parse, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { Hono } from 'hono'
import { openDb } from './db.js'
import {
  applyUpstreamModelMeta,
  loadConfig,
  modelsUrlFor,
  llmHeaders,
  normalizeConfig,
  probeMissingModelMeta,
  publicConfig,
  saveConfig,
  type ConfigStore,
} from './config.js'
import { isMasterRequest, isLocalTrustedRequest } from './auth.js'

const NO_STORE = { 'Cache-Control': 'no-store' }

import { registerResourceRoutes } from './routes/resources.js'
import { registerMiscRoutes } from './routes/misc.js'
import { setCuFreeMode } from './lib/tools/computerUse.js'
import { previewTicketFor } from './lib/tools/previewPage.js'
import type { NodeWebSocket } from '@hono/node-ws'
import type { SessionStore } from './store.js'
import type { FileWatchService } from './lib/integrations/fileWatcher.js'

export function registerRoutes(
  app: Hono,
  store: ConfigStore,
  opts: { port: number; tunnelState?: { running: boolean }; httpsState?: { running: boolean }; desktopDist?: string; marketDir?: string; ws?: NodeWebSocket; sessions?: SessionStore; fileWatch?: FileWatchService },
) {
  app.get('/api/desktop-ls', (c) => {
    try {
      const raw = readFileSync(join(store.dataDir, 'desktop-localstorage.json'), 'utf8')
      return c.body(raw, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    } catch {
      return c.json({}, 200, NO_STORE)
    }
  })

  // main.py:16787 — {ok, model, time}
  app.get('/api/local-bootstrap', (c) => {
    if (!isMasterRequest(store, c)) return c.json({ ok: false, error: '仅限本机回环或主口令访问' }, 403, NO_STORE)
    const cfg = loadConfig(store)
    return c.json({ ok: true, token: String(cfg.access_token || '').trim() }, 200, NO_STORE)
  })

  app.get('/api/health', (c) => {
    const cfg = loadConfig(store)
    return c.json({ ok: true, model: cfg.model ?? null, time: Math.floor(Date.now() / 1000) })
  })

  // main.py:14699 — 局域网地址 + 隧道/HTTPS 状态
  app.get('/api/server_info', (c) => {
    const cfg = loadConfig(store)
    const hsPort = Number(cfg.https_port || 0)
    const tnPort = Number(cfg.tunnel_port || 0)
    const lanPort = tnPort || opts.port
    return c.json(
      {
        lan: localIpv4().map((ip) => `http://${ip}:${lanPort}`),
        lan_https: hsPort ? localIpv4().map((ip) => `https://${ip}:${hsPort}`) : [],
        public_url: (cfg.public_url || '').trim(),
        https_port: hsPort,
        tunnel_port: tnPort,
        tunnel_active: !!opts.tunnelState?.running,
        https_active: !!opts.httpsState?.running,
        pairing_enabled: cfg.pairing_enabled !== false,
        port: opts.port,
      },
      200,
      NO_STORE,
    )
  })

  // main.py:7225/7230 — 读公开配置；写时保留 Python 侧全部校验语义
  app.get('/api/config', (c) => {
    void probeMissingModelMeta(store)
    return c.json(publicConfig(loadConfig(store), isMasterRequest(store, c)), 200, NO_STORE)
  })

  app.post('/api/config', async (c) => {
    let body: Record<string, any>
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: '请求体不是 JSON' }, 400)
    }
    if (!isMasterRequest(store, c) && (
      (body.api_key && String(body.api_key).trim() && !String(body.api_key).includes('•'))
      || (body.base_url && String(body.base_url).trim())
      || body.protocol === 'anthropic' || body.protocol === 'openai'
      || ('github_token' in body)
    )) {
      return c.json({ ok: false, error: '修改接口协议、地址或 API Key 需要主口令' }, 403)
    }
    const cfg = normalizeConfig(loadConfig(store))
    const neverEmpty = new Set(['base_url', 'model'])
    for (const key of ['base_url', 'model', 'system_prompt', 'asr_model', 'tts_model', 'tts_voice', 'search_mode', 'vision_model', 'cu_aux_model', 'cu_custom_instructions']) {
      if (key in body && typeof body[key] === 'string') {
        const value = body[key].trim()
        if (neverEmpty.has(key) && !value && (cfg[key] || '').trim()) continue
        cfg[key] = value
      }
    }
    if ('process_style' in body) {
      const ps = String(body.process_style || '').trim().toLowerCase()
      if (['flat', 'grouped', 'collapsed'].includes(ps)) cfg.process_style = ps
    }
    if ('temperature' in body) {
      const t = Number(body.temperature)
      if (Number.isFinite(t)) cfg.temperature = Math.max(0, Math.min(2, t))
    }
    if ('temperature_mode' in body) {
      const m = String(body.temperature_mode || '').trim()
      if (m === 'auto' || m === 'manual') cfg.temperature_mode = m
    }
    if ('agent_engine' in body) {
      // 切换执行内核影响命令执行/沙箱行为，按主口令红线限制；空或 legacy 即恢复默认旧引擎
      if (!isMasterRequest(store, c)) return c.json({ ok: false, error: '切换 Agent 内核引擎需要主口令' }, 403)
      const v = String(body.agent_engine || '').trim().toLowerCase()
      if (v === 'codex-rs') cfg.agent_engine = 'codex-rs'
      else if (v === 'legacy' || v === '') delete cfg.agent_engine
    }
    if ('temperature_profiles' in body && typeof body.temperature_profiles === 'object' && body.temperature_profiles) {
      const profiles: Record<string, number> = { ...(cfg.temperature_profiles || {}) }
      for (const [scene, val] of Object.entries(body.temperature_profiles)) {
        if (scene in TEMP_PROFILE_DEFAULTS) {
          const t = Number(val)
          if (Number.isFinite(t)) profiles[scene] = Math.max(0, Math.min(2, t))
        }
      }
      cfg.temperature_profiles = profiles
    }
    if ('max_tokens' in body) {
      const n = Number.parseInt(String(body.max_tokens), 10)
      if (Number.isFinite(n)) cfg.max_tokens = Math.max(0, n)
    }
    if ('tts_enabled' in body) cfg.tts_enabled = !!body.tts_enabled
    if ('cu_free_mode' in body) cfg.cu_free_mode = body.cu_free_mode === true
    if ('routing' in body && typeof body.routing === 'object' && body.routing) {
      // 显式传 model_locked 布尔值优先（支持干净解锁）；改 coding_model 但未显式指定时按旧规则顺手解锁
      const oldRouting = (cfg.routing || {}) as Record<string, any>
      const oldCoding = String(oldRouting.coding_model || '').trim()
      const hasCoding = Object.prototype.hasOwnProperty.call(body.routing, 'coding_model')
      const newCoding = hasCoding ? String(body.routing.coding_model || '').trim() : oldCoding
      const locked = typeof body.routing.model_locked === 'boolean'
        ? body.routing.model_locked
        : (!!oldRouting.model_locked && (!hasCoding || newCoding === oldCoding))
      cfg.routing = { ...oldRouting, coding_model: newCoding, model_locked: locked }
      cfg.model_locked = locked
    }
    if ('api_key' in body) {
      const rawKey = String(body.api_key).trim()
      if (rawKey && !rawKey.includes('•')) cfg.api_key = rawKey
    }
    if ('github_token' in body) {
      const rawToken = String(body.github_token).trim()
      if (rawToken && !rawToken.includes('•')) cfg.github_token = rawToken
      else if (rawToken === '') cfg.github_token = '' // 显式清空
    }
    // 把当前编辑写回“当前运营商”，保持 providers 与旧字段一致
    const active = cfg.active || {}
    for (const prov of cfg.providers || []) {
      if (prov.id === active.provider) {
        for (const f of ['base_url', 'api_key', 'vision_model', 'cu_aux_model', 'planner_model', 'asr_model', 'tts_model', 'tts_voice']) {
          if (f in cfg) prov[f] = cfg[f] ?? ''
        }
        if (body.protocol === 'anthropic' || body.protocol === 'openai') prov.protocol = body.protocol
        if (cfg.model && !prov.models.includes(cfg.model)) prov.models.push(cfg.model)
        break
      }
    }
    saveConfig(store, cfg)
    setCuFreeMode(!!cfg.cu_free_mode)
    const masterNow = isMasterRequest(store, c)

    if (body.verify) {
      try {
        const prov = (cfg.providers || []).find((p: any) => p.id === active.provider) || cfg
        const res = await fetch(modelsUrlFor(prov), { headers: llmHeaders(prov), signal: AbortSignal.timeout(15000) })
        if (!res.ok) {
          const text = (await res.text()).slice(0, 200)
          return c.json({ ok: false, error: `上游返回 ${res.status}: ${text}`, config: publicConfig(cfg, masterNow) })
        }
        const data: any = await res.json().catch(() => null)
        const items = Array.isArray(data) ? data : (data?.data || data?.models || [])
        if (prov && prov.models && items.length && applyUpstreamModelMeta(prov, items)) saveConfig(store, cfg)
        return c.json({ ok: true, config: publicConfig(cfg, masterNow) })
      } catch (e: any) {
        return c.json({ ok: false, error: `${e?.name || 'Error'}: ${e?.message || e}`, config: publicConfig(cfg, masterNow) })
      }
    }
    return c.json({ ok: true, config: publicConfig(cfg, masterNow) })
  })

  // main.py:7640 — 代理上游 /models
  app.get('/api/models', async (c) => {
    const cfg = loadConfig(store)
    const prov = (cfg.providers || []).find((p: any) => p.id === cfg.active?.provider) || cfg
    try {
      const res = await fetch(modelsUrlFor(prov), { headers: llmHeaders(prov), signal: AbortSignal.timeout(20000) })
      if (!res.ok) {
        const text = (await res.text()).slice(0, 200)
        return c.json({ ok: false, error: `上游返回 ${res.status}: ${text}`, models: [] })
      }
      const data: any = await res.json()
      const items = Array.isArray(data) ? data : (data.data || data.models || [])
      const models = [...new Set((items || []).filter((m: any) => m && (m.id || m.name)).map((m: any) => String(m.id || m.name)))].sort()
      return c.json({ ok: true, models }, 200, NO_STORE)
    } catch (e: any) {
      return c.json({ ok: false, error: `${e?.name || 'Error'}: ${e?.message || e}`, models: [] })
    }
  })

  // main.py:15917 — 工作区列表（sessions.db）
  app.get('/api/ws', (c) => {
    const out: any[] = []
    const db = openDb(store.dataDir, 'sessions.db')
    if (db) {
      try {
        const rows = db.prepare('SELECT * FROM workspaces ORDER BY ts DESC').all() as any[]
        const countStmt = db.prepare('SELECT COUNT(*) AS n FROM convs WHERE ws_id=?')
        for (const r of rows) {
          let n = 0
          try {
            n = (countStmt.get(r.id) as any).n || 0
          } catch {
            n = 0
          }
          let rules: any[] = []
          try {
            rules = JSON.parse(String(r.rules || '[]'))
            if (!Array.isArray(rules)) rules = []
          } catch {
            rules = []
          }
          out.push({
            id: r.id,
            name: r.name,
            path: r.path,
            ts: r.ts,
            n,
            exists: existsSync(String(r.path || '')),
            perm: wsPerm(r),
            grp: String(r.grp || ''),
            rules,
            preview_ticket: previewTicketFor(store, String(r.id)),
          })
        }
      } finally {
        db.close()
      }
    }
    return c.json({ ok: true, workspaces: out })
  })

  // main.py:16540 — 登记工作区；带 wsid 则只改写入权限档 / 分组 / 权限规则
  app.post('/api/ws', async (c) => {
    let body: any = {}
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: '请求体不是 JSON' }, 400)
    }
    const perm = String(body?.perm || '').trim()
    if (perm && !WS_PERMS.includes(perm)) return c.json({ ok: false, error: 'perm 只允许 ask / auto / full' }, 400)
    const wsidIn = String(body?.wsid || '').trim()
    const grpIn = String(body?.grp || '').trim().slice(0, 20)
    if (!opts.sessions) return c.json({ ok: false, error: '数据库不可用' }, 500)
    const db = opts.sessions.open()
    if (wsidIn) {
      // 只改权限规则：全量覆盖（前端把整份规则列表发回来）
      const rulesIn = body?.rules
      if (rulesIn !== undefined) {
        if (!Array.isArray(rulesIn)) return c.json({ ok: false, error: 'rules 必须是数组' }, 400)
        const clean: { tool: string; pattern: string; action: string }[] = []
        for (const r of rulesIn.slice(0, 50)) {
          if (!r || typeof r !== 'object') continue
          const act = String((r as any).action || '')
          if (!['allow', 'ask', 'deny'].includes(act)) continue
          clean.push({
            tool: String((r as any).tool || '*').slice(0, 40),
            pattern: String((r as any).pattern || '*').slice(0, 200),
            action: act,
          })
        }
        const cur = db.prepare('UPDATE workspaces SET rules=? WHERE id=?').run(JSON.stringify(clean), wsidIn)
        if (Number(cur.changes) === 0) return c.json({ ok: false, error: '工作区不存在' }, 404)
        return c.json({ ok: true, id: wsidIn, rules: clean })
      }
      if (!perm && !grpIn) return c.json({ ok: false, error: '缺少 perm 或 grp' }, 400)
      let cur: { changes: number | bigint }
      if (perm && grpIn) cur = db.prepare('UPDATE workspaces SET perm=?, grp=? WHERE id=?').run(perm, grpIn, wsidIn)
      else if (perm) cur = db.prepare('UPDATE workspaces SET perm=? WHERE id=?').run(perm, wsidIn)
      else cur = db.prepare('UPDATE workspaces SET grp=? WHERE id=?').run(grpIn, wsidIn)
      if (Number(cur.changes) === 0) return c.json({ ok: false, error: '工作区不存在' }, 404)
      return c.json({ ok: true, id: wsidIn, perm, grp: grpIn })
    }
    // 登记新工作区（同一路径只登记一次，复用已有记录）
    const rawPath = String(body?.path || '').trim()
    if (!rawPath) return c.json({ ok: false, error: '缺少文件夹路径' }, 400)
    const p = normalize(rawPath)
    let st: ReturnType<typeof statSync> | undefined
    try {
      st = statSync(p)
    } catch {
      /* 下面统一报错 */
    }
    if (!st?.isDirectory()) return c.json({ ok: false, error: '文件夹不存在：' + p }, 400)
    if (parse(p).root === p) return c.json({ ok: false, error: '整盘根目录不能作为工作区' }, 400)
    const row = db.prepare('SELECT id, name, perm FROM workspaces WHERE path=?').get(p) as any
    let wsid: string
    let name: string
    let outPerm: string
    if (row) {
      wsid = String(row.id)
      name = String(row.name || basename(p)).slice(0, 40)
      outPerm = wsPerm(row)
      if (perm && perm !== outPerm) {
        db.prepare('UPDATE workspaces SET perm=? WHERE id=?').run(perm, wsid)
        outPerm = perm
      }
      if (grpIn) db.prepare('UPDATE workspaces SET grp=? WHERE id=?').run(grpIn, wsid)
    } else {
      wsid = randomUUID().replace(/-/g, '').slice(0, 10)
      name = (String(body?.name || '').trim() || basename(p)).slice(0, 40)
      outPerm = perm || 'ask'
      db.prepare('INSERT INTO workspaces(id, path, name, ts, perm, grp) VALUES(?,?,?,?,?,?)').run(
        wsid,
        p,
        name,
        Date.now() / 1000,
        outPerm,
        grpIn || null,
      )
    }
    return c.json({ ok: true, id: wsid, name, path: p, perm: outPerm, grp: grpIn, preview_ticket: previewTicketFor(store, wsid) })
  })

  // main.py:16631 — 解除登记，不动磁盘上的文件
  app.delete('/api/ws/:wsid', (c) => {
    if (opts.sessions) {
      try {
        opts.sessions.open().prepare('DELETE FROM workspaces WHERE id=?').run(c.req.param('wsid'))
      } catch {
        /* 解除登记尽力而为 */
      }
    }
    return c.json({ ok: true }, 200, NO_STORE)
  })

  // main.py:14501 — 资料库分区清单（kb.db）
  app.get('/api/kb/folders', (c) => {
    const db = openDb(store.dataDir, 'kb.db')
    let rows: any[] = []
    if (db) {
      try {
        rows = db
          .prepare("SELECT folder, COUNT(*) AS n FROM kb_docs WHERE folder != '' GROUP BY folder ORDER BY COUNT(*) DESC, folder")
          .all()
          .map((r: any) => ({ name: r.folder || '', n: r.n }))
      } finally {
        db.close()
      }
    }
    return c.json({ folders: rows }, 200, NO_STORE)
  })

  // /desktop/ 桌面端静态资源（等价 Python 的 /desktop/{full_path} 通配 + SPA 回退）
  if (opts.desktopDist) {
    const serveDesktop = desktopStaticHandler(opts.desktopDist)
    app.get('/desktop', serveDesktop)
    app.get('/desktop/', serveDesktop)
    app.get('/desktop/*', serveDesktop)
  }

  // 资源型路由（providers/skills/commands/hooks/memories/kb/billing/share…）
  if (opts.sessions) registerResourceRoutes(app, { store, sessions: opts.sessions, fileWatch: opts.fileWatch })

  // 其余路由（pair/push/mcp/tunnel/tasks/jobs/plan/goal/preview/asr…）
  if (opts.sessions) registerMiscRoutes(app, { store, sessions: opts.sessions, port: opts.port, marketDir: opts.marketDir, ws: opts.ws })

  return app
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.map': 'application/json; charset=utf-8',
}

function desktopStaticHandler(distDir: string) {
  const root = resolve(distDir)
  return async (c: any) => {
    const url = new URL(c.req.url)
    let rel = decodeURIComponent(url.pathname.replace(/^\/desktop\/?/, ''))
    if (rel.includes('..')) return c.body('forbidden', 403)
    let file = normalize(join(root, rel))
    if (!file.startsWith(root + sep) && file !== root) return c.body('forbidden', 403)
    if (!existsSync(file) || !statSync(file).isFile()) {
      // SPA 回退：非资源路径（无扩展名）都落到 index.html
      if (extname(rel) !== '') return c.body('not found', 404)
      file = join(root, 'index.html')
      if (!existsSync(file)) return c.body('not found', 404)
    }
    const type = MIME[extname(file).toLowerCase()] || 'application/octet-stream'
    return c.body(createReadStream(file), 200, { 'Content-Type': type })
  }
}

// main.py:4122 — 工作区写入权限档位，非法/缺失按 ask
const WS_PERMS = ['ask', 'auto', 'full']
function wsPerm(row: any): string {
  const p = String(row?.perm || '').trim()
  return WS_PERMS.includes(p) ? p : 'ask'
}

// 与 ios/main.py 的 local_ipv4() 等价：本机 IPv4 地址列表
function localIpv4(): string[] {
  const out = new Set<string>()
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const ni of list || []) {
        if (ni.family === 'IPv4' && !ni.internal) out.add(ni.address)
      }
    }
  } catch {
    /* ignore */
  }
  return [...out]
}

const TEMP_PROFILE_DEFAULTS: Record<string, number> = {
  chat: 0.7,
  agent: 0.3,
  readonly: 0.1,
  plan: 0.2,
}
