import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import { loadConfig, saveConfig, publicConfig, type ConfigStore } from '../config.js'
import { isMasterRequest } from '../auth.js'
import {
  OPENCODE_PROVIDER_ID,
  OPENCODE_RELAY_BASE_PATH,
  buildOpencodeOpenAIModels,
  collectOpencodeCompletion,
  createOpencodeSseStream,
  fetchOpencodeFreeModels,
  getOpencodeStatus,
  isOpencodeProvider,
  opencodeRelayBaseUrl,
  resetOpencodeServerCache,
} from '../lib/llm/opencodeRelay.js'

const NO_STORE = { 'Cache-Control': 'no-store' }

function maskKey(k: string): string {
  return k ? '••••••••' : ''
}

function localRelayAuthorized(store: ConfigStore, authHeader: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(String(authHeader || '').trim())
  if (!m) return false
  const given = m[1]!.trim()
  const cfg = loadConfig(store)
  const prov = (cfg.providers || []).find((p: any) => isOpencodeProvider(p))
  const expected = String(prov?.api_key || '').trim()
  return !!expected && given === expected
}

export function registerOpencodeRoutes(app: Hono, store: ConfigStore): void {
  app.get(`${OPENCODE_RELAY_BASE_PATH}/models`, async (c) => {
    if (!localRelayAuthorized(store, c.req.header('authorization') || '')) {
      return c.json({ error: { message: 'local relay unauthorized', type: 'invalid_request_error' } }, 401, NO_STORE)
    }
    try {
      return c.json(await buildOpencodeOpenAIModels(), 200, NO_STORE)
    } catch (e: any) {
      return c.json({ error: { message: e?.message || String(e), type: 'opencode_upstream_error' } }, 502, NO_STORE)
    }
  })

  app.post(`${OPENCODE_RELAY_BASE_PATH}/chat/completions`, async (c) => {
    if (!localRelayAuthorized(store, c.req.header('authorization') || '')) {
      return c.json({ error: { message: 'local relay unauthorized', type: 'invalid_request_error' } }, 401, NO_STORE)
    }
    let body: Record<string, any>
    try { body = await c.req.json() } catch { return c.json({ error: { message: '请求体不是 JSON' } }, 400, NO_STORE) }
    if (!body.model) return c.json({ error: { message: '缺少 model' } }, 400, NO_STORE)
    const wantStream = body.stream === true

    if (wantStream) {
      return new Response(createOpencodeSseStream({ dataDir: store.dataDir, payload: body, signal: c.req.raw.signal }), {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive',
        },
      })
    }
    try {
      const completion = await collectOpencodeCompletion({ dataDir: store.dataDir, payload: body, signal: c.req.raw.signal })
      return c.json(completion, 200, NO_STORE)
    } catch (e: any) {
      if (c.req.raw.signal.aborted) return new Response('', { status: 499 })
      return c.json({ error: { message: e?.message || String(e), type: e?.code === 'upstream_empty_stream' ? 'upstream_empty_stream' : 'opencode_upstream_error' } }, 502, NO_STORE)
    }
  })

  app.get('/api/opencode/status', async (c) => {
    const st = await getOpencodeStatus(store.dataDir)
    const cfg = loadConfig(store)
    const prov = (cfg.providers || []).find((p: any) => isOpencodeProvider(p))
    return c.json({
      ok: true,
      ...st,
      providerAdded: !!prov,
      providerModels: prov ? prov.models || [] : [],
    }, 200, NO_STORE)
  })

  app.post('/api/opencode/enable', async (c) => {
    if (!isMasterRequest(store, c)) return c.json({ ok: false, error: '接入或修改模型运营商需要主口令' }, 403, NO_STORE)
    let b: Record<string, any> = {}
    try { b = await c.req.json() } catch { /* 允许空 body */ }

    resetOpencodeServerCache()
    let catalog
    try {
      catalog = await fetchOpencodeFreeModels(true)
    } catch (e: any) {
      return c.json({ ok: false, error: e?.message || String(e) }, 400, NO_STORE)
    }

    const freeModels = catalog.map((m) => m.id)
    const cfg = loadConfig(store)
    const providers: any[] = Array.isArray(cfg.providers) ? cfg.providers : []
    const prevIdx = providers.findIndex((p) => isOpencodeProvider(p))
    const prev = prevIdx >= 0 ? providers[prevIdx] : null
    const prevModels: string[] = prev && Array.isArray(prev.models) ? prev.models.map(String) : []
    const nextModels = prevModels.length
      ? [...new Set([...prevModels.filter((m: string) => freeModels.includes(m)), ...freeModels])]
      : freeModels

    const prevMeta = (prev && typeof prev.model_meta === 'object' && prev.model_meta) || {}
    const nextMeta: Record<string, any> = { ...prevMeta }
    for (const m of catalog) {
      const old = nextMeta[m.id] && typeof nextMeta[m.id] === 'object' ? nextMeta[m.id] : {}
      nextMeta[m.id] = {
        ...old,
        ctx: m.ctx,
        ctx_source: old.ctx_source === 'manual' ? 'manual' : 'upstream',
        caps: Array.isArray(old.caps) && old.caps_source === 'manual' ? old.caps : (m.vision ? ['vision', 'reasoning'] : ['reasoning']),
        caps_source: Array.isArray(old.caps) && old.caps_source === 'manual' ? 'manual' : 'upstream',
      }
    }

    const apiKey = prev?.api_key && !String(prev.api_key).includes('•') && String(prev.api_key) !== '***'
      ? String(prev.api_key)
      : `ocrelay_${randomBytes(24).toString('hex')}`
    const id = prev?.id || OPENCODE_PROVIDER_ID
    const entry: Record<string, any> = {
      ...(prev || {}),
      id,
      opencode: 'ai',
      name: 'OpenCode 免费模型',
      protocol: 'openai',
      base_url: opencodeRelayBaseUrl(),
      api_key: apiKey,
      models: nextModels,
      model_meta: nextMeta,
      enabled: true,
    }
    if (prevIdx >= 0) providers[prevIdx] = entry
    else providers.push(entry)
    cfg.providers = providers

    const prices = { ...(cfg.provider_prices || {}) }
    const ocPrices = { ...(prices[id] || {}) }
    const globalPrices = { ...(cfg.prices || {}) }
    for (const m of freeModels) {
      if (!ocPrices[m]) ocPrices[m] = { in: 0, cached_in: 0, out: 0, source: 'OpenCode 免费额度' }
      if (!globalPrices[m]) globalPrices[m] = { in: 0, cached_in: 0, out: 0, source: 'OpenCode 免费额度' }
    }
    prices[id] = ocPrices
    cfg.provider_prices = prices
    cfg.prices = globalPrices

    if (b.activate === true && nextModels.length) {
      cfg.active = { provider: id, model: nextModels[0]! }
      cfg.base_url = entry.base_url
      cfg.api_key = apiKey
      cfg.model = nextModels[0]!
    }

    saveConfig(store, cfg)
    return c.json({
      ok: true,
      provider: { ...entry, api_key: maskKey(apiKey), has_key: true },
      models: nextModels,
      freeModels,
      config: publicConfig(loadConfig(store), isMasterRequest(store, c)),
    }, 200, NO_STORE)
  })
}
