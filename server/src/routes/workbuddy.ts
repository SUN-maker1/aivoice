import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import { loadConfig, saveConfig, publicConfig, type ConfigStore } from '../config.js'
import { isMasterRequest } from '../auth.js'
import {
  WORKBUDDY_PROVIDER_ID,
  WORKBUDDY_RELAY_BASE_PATH,
  buildWorkbuddyOpenAIModels,
  callWorkbuddyChatRaw,
  collectWorkbuddyCompletion,
  createWorkbuddyCleanStream,
  getWorkbuddyStatus,
  getWorkbuddyToken,
  handleNonSseUpstreamJson,
  invalidateWorkbuddyTokenCache,
  isWorkbuddyProvider,
  loadWorkbuddyCatalog,
  workbuddyRelayBaseUrl,
} from '../lib/llm/workbuddyRelay.js'

const NO_STORE = { 'Cache-Control': 'no-store' }

function maskKey(k: string): string {
  return k ? '••••••••' : ''
}

function localRelayAuthorized(store: ConfigStore, authHeader: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(String(authHeader || '').trim())
  if (!m) return false
  const given = m[1]!.trim()
  const cfg = loadConfig(store)
  const prov = (cfg.providers || []).find((p: any) => isWorkbuddyProvider(p))
  const expected = String(prov?.api_key || '').trim()
  return !!expected && given === expected
}

export function registerWorkbuddyRoutes(app: Hono, store: ConfigStore): void {
  app.get(`${WORKBUDDY_RELAY_BASE_PATH}/models`, (c) => {
    if (!localRelayAuthorized(store, c.req.header('authorization') || '')) {
      return c.json({ error: { message: 'local relay unauthorized', type: 'invalid_request_error' } }, 401, NO_STORE)
    }
    return c.json(buildWorkbuddyOpenAIModels(), 200, NO_STORE)
  })

  app.post(`${WORKBUDDY_RELAY_BASE_PATH}/chat/completions`, async (c) => {
    if (!localRelayAuthorized(store, c.req.header('authorization') || '')) {
      return c.json({ error: { message: 'local relay unauthorized', type: 'invalid_request_error' } }, 401, NO_STORE)
    }
    let body: Record<string, any>
    try { body = await c.req.json() } catch { return c.json({ error: { message: '请求体不是 JSON' } }, 400, NO_STORE) }
    if (!body.model) return c.json({ error: { message: '缺少 model' } }, 400, NO_STORE)
    const wantStream = body.stream === true

    try {
      const upstream = await callWorkbuddyChatRaw(store.dataDir, body, c.req.raw.signal)
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => '')
        return new Response(text || JSON.stringify({ error: { message: `上游返回 ${upstream.status}` } }), {
          status: upstream.status || 502,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        })
      }
      const model = String(body.model)
      const ct = String(upstream.headers.get('content-type') || '').toLowerCase()
      if (!ct.includes('text/event-stream')) {
        const rawText = await upstream.text().catch(() => '')
        let json: any = null
        try { json = rawText ? JSON.parse(rawText) : null } catch { /* 非 JSON 文本 */ }
        const res = handleNonSseUpstreamJson(json, rawText, model, wantStream)
        if (!res.ok) {
          return c.json({ code: res.code ?? null, msg: res.message, error: { message: res.message } }, 502, NO_STORE)
        }
        if (wantStream) {
          return new Response((res.body as any).__sseRaw as string, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform' },
          })
        }
        return c.json(res.body, 200, NO_STORE)
      }
      if (wantStream) {
        return new Response(createWorkbuddyCleanStream(upstream.body, model), {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
            Connection: 'keep-alive',
          },
        })
      }
      const completion = await collectWorkbuddyCompletion(upstream.body, model)
      return new Response(JSON.stringify(completion), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      })
    } catch (e: any) {
      if (c.req.raw.signal.aborted) return new Response('', { status: 499 })
      const payload = e?.payload && typeof e.payload === 'object' ? e.payload : { error: { message: e?.message || String(e) } }
      return c.json(payload, 502, NO_STORE)
    }
  })

  app.get('/api/workbuddy/status', async (c) => {
    const st = await getWorkbuddyStatus(store.dataDir)
    const cfg = loadConfig(store)
    const prov = (cfg.providers || []).find((p: any) => isWorkbuddyProvider(p))
    return c.json({
      ok: true,
      ...st,
      providerAdded: !!prov,
      providerModels: prov ? prov.models || [] : [],
    }, 200, NO_STORE)
  })

  app.post('/api/workbuddy/enable', async (c) => {
    if (!isMasterRequest(store, c)) return c.json({ ok: false, error: '接入或修改模型运营商需要主口令' }, 403, NO_STORE)
    let b: Record<string, any> = {}
    try { b = await c.req.json() } catch { /* 允许空 body */ }

    try {
      invalidateWorkbuddyTokenCache()
      await getWorkbuddyToken(store.dataDir, true)
    } catch (e: any) {
      return c.json({ ok: false, error: e?.message || String(e) }, 400, NO_STORE)
    }

    const catalog = loadWorkbuddyCatalog(true).models
    const freeModels = catalog.filter((m) => m.credits === 'x0.00' && m.tools && !m.paywall).map((m) => m.id)
    const cheapExtra = ['hy4flash', 'glm-5.3-flash', 'minimax-m3.1-flash', 'kimi-k3.2-flash']
      .filter((id) => catalog.some((m) => m.id === id))
    const defaultModels = [...new Set([...freeModels, ...cheapExtra])]
      .length ? [...new Set([...freeModels, ...cheapExtra])] : catalog.filter((m) => m.tools && !m.paywall).slice(0, 3).map((m) => m.id)

    const cfg = loadConfig(store)
    const providers: any[] = Array.isArray(cfg.providers) ? cfg.providers : []
    const prevIdx = providers.findIndex((p) => isWorkbuddyProvider(p))
    const prev = prevIdx >= 0 ? providers[prevIdx] : null
    const prevModels: string[] = prev && Array.isArray(prev.models) ? prev.models.map(String) : []
    const nextModels = prevModels.length ? [...new Set([...prevModels, ...defaultModels])] : defaultModels

    const prevMeta = (prev && typeof prev.model_meta === 'object' && prev.model_meta) || {}
    const nextMeta: Record<string, any> = { ...prevMeta }
    for (const m of catalog) {
      const old = nextMeta[m.id] && typeof nextMeta[m.id] === 'object' ? nextMeta[m.id] : {}
      const manualCaps = old.caps_source === 'manual' && Array.isArray(old.caps)
      nextMeta[m.id] = {
        ...old,
        ctx: m.ctx,
        ctx_source: old.ctx_source === 'manual' ? 'manual' : 'upstream',
        caps: manualCaps ? old.caps : (m.vision ? ['vision', 'reasoning'] : ['reasoning']),
        caps_source: manualCaps ? 'manual' : 'upstream',
      }
    }

    const apiKey = prev?.api_key && !String(prev.api_key).includes('•') && String(prev.api_key) !== '***'
      ? String(prev.api_key)
      : `wbrelay_${randomBytes(24).toString('hex')}`
    const id = prev?.id || WORKBUDDY_PROVIDER_ID
    const entry: Record<string, any> = {
      ...(prev || {}),
      id,
      workbuddy: 'ai',
      name: 'WorkBuddy AI 免费模型',
      protocol: 'openai',
      base_url: workbuddyRelayBaseUrl(),
      api_key: apiKey,
      models: nextModels,
      model_meta: nextMeta,
      enabled: true,
    }
    if (prevIdx >= 0) providers[prevIdx] = entry
    else providers.push(entry)
    cfg.providers = providers

    const prices = { ...(cfg.provider_prices || {}) }
    const wbPrices = { ...(prices[id] || {}) }
    const globalPrices = { ...(cfg.prices || {}) }
    for (const m of nextModels) {
      if (!wbPrices[m]) wbPrices[m] = { in: 0, cached_in: 0, out: 0, source: 'WorkBuddy AI 额度内免费' }
      if (!globalPrices[m]) globalPrices[m] = { in: 0, cached_in: 0, out: 0, source: 'WorkBuddy AI 额度内免费' }
    }
    prices[id] = wbPrices
    cfg.provider_prices = prices
    cfg.prices = globalPrices

    if (b.activate === true && defaultModels.length) {
      cfg.active = { provider: id, model: defaultModels[0]! }
      cfg.base_url = entry.base_url
      cfg.api_key = apiKey
      cfg.model = defaultModels[0]!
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
