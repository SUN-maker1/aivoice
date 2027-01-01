import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import { loadConfig, saveConfig, publicConfig, type ConfigStore } from '../config.js'
import { isMasterRequest } from '../auth.js'
import {
  ZCODE_PROVIDER_ID,
  ZCODE_RELAY_BASE_PATH,
  ZcodeUpstreamError,
  buildZcodeOpenAIModels,
  buildZcodeOpenAIModelsLive,
  getZcodeStatus,
  getZcodeToken,
  isZcodeProvider,
  loadZcodeCatalog,
  probeZcodeCatalog,
  clearZcodeModelProbeCache,
  runZcodeChatCompletion,
  zcodePriceEntry,
  zcodeRelayBaseUrl,
} from '../lib/llm/zcodeRelay.js'

const NO_STORE = { 'Cache-Control': 'no-store' }

function maskKey(k: string): string {
  return k ? '••••••••' : ''
}

function jsonError(status: number, message: string, type = 'zcode_upstream_error', code?: string | number): Response {
  return new Response(JSON.stringify({
    error: { message, type, ...(code !== undefined ? { code: String(code) } : {}) },
    ...(code !== undefined ? { code } : {}),
    msg: message,
  }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE },
  })
}

function localRelayAuthorized(store: ConfigStore, authHeader: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(String(authHeader || '').trim())
  if (!m) return false
  const given = m[1]!.trim()
  const cfg = loadConfig(store)
  const prov = (cfg.providers || []).find((p: any) => isZcodeProvider(p))
  const expected = String(prov?.api_key || '').trim()
  return !!expected && given === expected
}

/** 把 ZCode 目录里的上下文窗口与视觉能力同步回已保存的运营商元数据（如 GLM-5.4 = 1M + vision）：
 *  只改非 manual 的模型（用户在 aivoice 里手改过的 ctx/caps 永不覆盖）；服务启动 / 查 ZCode 状态时自愈旧的 200K 值
 *  与旧探测留下的缺 vision 脏 caps（目录合并规则显示 supportsImage=true 时补 ['reasoning','vision']）。 */
export function syncZcodeProviderModelMeta(store: ConfigStore): boolean {
  try {
    const cfg = loadConfig(store)
    const prov = (cfg.providers || []).find((p: any) => isZcodeProvider(p))
    const meta = prov && prov.model_meta && typeof prov.model_meta === 'object' ? prov.model_meta : null
    if (!meta) return false
    const cat = new Map(loadZcodeCatalog().map((m) => [String(m.id).toUpperCase(), m]))
    let changed = false
    for (const mid of Object.keys(meta)) {
      const m = cat.get(String(mid).toUpperCase())
      let cur = meta[mid]
      if (!m || !cur || typeof cur !== 'object') continue
      if (cur.ctx_source !== 'manual' && m.ctx && Number(cur.ctx) !== Number(m.ctx)) {
        meta[mid] = { ...cur, ctx: m.ctx, ctx_source: 'upstream' }
        cur = meta[mid]
        changed = true
      }
      // caps 自愈：非 manual 且目录判定 vision 但落盘 caps 缺 vision（旧探测/旧目录版本残留）时补齐
      if (cur.caps_source !== 'manual' && Array.isArray(cur.caps) && m.vision && !cur.caps.includes('vision')) {
        meta[mid] = { ...cur, caps: [...new Set([...cur.caps.filter((c: any) => c !== 'text-only'), 'vision'])], caps_source: 'upstream' }
        changed = true
      }
    }
    if (changed) saveConfig(store, cfg)
    return changed
  } catch {
    return false
  }
}

export function registerZcodeRoutes(app: Hono, store: ConfigStore): void {
  // 启动即校准已保存的 ZCode 模型上下文窗口（旧版把 ctx 硬截成 200K，目录里 GLM-5.4 实际是 1M）
  syncZcodeProviderModelMeta(store)
  app.get(`${ZCODE_RELAY_BASE_PATH}/models`, async (c) => {
    if (!localRelayAuthorized(store, c.req.header('authorization') || '')) {
      return jsonError(401, 'local relay unauthorized', 'invalid_request_error')
    }
    try {
      return c.json(await buildZcodeOpenAIModelsLive(), 200, NO_STORE)
    } catch (e: any) {
      return c.json({ object: 'list', data: buildZcodeOpenAIModels(loadZcodeCatalog()).data }, 200, NO_STORE)
    }
  })

  app.post(`${ZCODE_RELAY_BASE_PATH}/chat/completions`, async (c) => {
    if (!localRelayAuthorized(store, c.req.header('authorization') || '')) {
      return jsonError(401, 'local relay unauthorized', 'invalid_request_error')
    }
    let body: Record<string, any>
    try { body = await c.req.json() } catch { return jsonError(400, '请求体不是 JSON', 'invalid_request_error') }
    if (!body.model) return jsonError(400, '缺少 model', 'invalid_request_error')
    try {
      const result = await runZcodeChatCompletion({
        payload: body,
        signal: c.req.raw.signal,
      })
      if (result.mode === 'stream') {
        return new Response(result.stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
            Connection: 'keep-alive',
          },
        })
      }
      return c.json(result.body, 200, NO_STORE)
    } catch (e: any) {
      if (c.req.raw.signal.aborted) return new Response('', { status: 499 })
      const status = e instanceof ZcodeUpstreamError ? e.status : (e?.code === 'upstream_empty_stream' ? 502 : 502)
      const type = e instanceof ZcodeUpstreamError ? e.type : (e?.code === 'upstream_empty_stream' ? 'upstream_empty_stream' : 'zcode_upstream_error')
      return jsonError(status, e?.message || String(e), type, e instanceof ZcodeUpstreamError ? e.code : undefined)
    }
  })

  app.get('/api/zcode/status', async (c) => {
    const forceProbe = c.req.query('refresh') === '1'
    if (forceProbe) clearZcodeModelProbeCache()
    const st = await getZcodeStatus({ probe: c.req.query('probe') !== '0' })
    syncZcodeProviderModelMeta(store)
    const cfg = loadConfig(store)
    const prov = (cfg.providers || []).find((p: any) => isZcodeProvider(p))
    return c.json({
      ok: true,
      ...st,
      providerAdded: !!prov,
      providerModels: prov ? (prov.models || []) : [],
    }, 200, NO_STORE)
  })

  app.post('/api/zcode/enable', async (c) => {
    if (!isMasterRequest(store, c)) return c.json({ ok: false, error: '接入或修改模型运营商需要主口令' }, 403, NO_STORE)
    let b: Record<string, any> = {}
    try { b = await c.req.json() } catch { /* 允许空 body */ }

    try {
      await getZcodeToken({ forceRefresh: true })
    } catch (e: any) {
      return c.json({ ok: false, error: e?.message || String(e) }, 400, NO_STORE)
    }

    clearZcodeModelProbeCache()
    let probeRes: { available: Array<{ id: string; ctx: number; vision: boolean }>; unavailable: Array<{ id: string; message: string; status: number }> }
    try {
      probeRes = await probeZcodeCatalog(true)
    } catch (e: any) {
      return c.json({ ok: false, error: e?.message || String(e) }, 400, NO_STORE)
    }
    if (!probeRes.available.length) {
      const why = probeRes.unavailable.map((u) => `${u.id}（${u.message}）`).join('；')
      return c.json({
        ok: false,
        error: `当前账号下内置模型暂时都不可用，请确认已在 ZCode 客户端领取并开通套餐额度${why ? `。详情：${why}` : ''}`,
        unavailableModels: probeRes.unavailable,
      }, 400, NO_STORE)
    }

    const freeModels = probeRes.available.map((m) => m.id)
    const cfg = loadConfig(store)
    const providers: any[] = Array.isArray(cfg.providers) ? cfg.providers : []
    const prevIdx = providers.findIndex((p) => isZcodeProvider(p))
    const prev = prevIdx >= 0 ? providers[prevIdx] : null
    const prevModels: string[] = prev && Array.isArray(prev.models) ? prev.models.map(String) : []
    // 保留用户手动加过的目录内模型，同时确保当前套餐实测可用的模型排在前面
    const catalogIds = loadZcodeCatalog().map((m) => m.id)
    const nextModels = [...new Set([...freeModels, ...prevModels.filter((m) => catalogIds.includes(m) && !probeRes.unavailable.some((u) => u.id === m))])]

    const prevMeta = (prev && typeof prev.model_meta === 'object' && prev.model_meta) || {}
    const nextMeta: Record<string, any> = { ...prevMeta }
    for (const m of probeRes.available) {
      const old = nextMeta[m.id] && typeof nextMeta[m.id] === 'object' ? nextMeta[m.id] : {}
      // 用户在 aivoice 模型设置里手改过的上下文窗口（manual）永远保留，不被探测值覆盖
      const keepManualCtx = old.ctx_source === 'manual'
      nextMeta[m.id] = {
        ...old,
        ctx: keepManualCtx ? old.ctx : m.ctx,
        ctx_source: keepManualCtx ? 'manual' : 'upstream',
        caps: Array.isArray(old.caps) && old.caps_source === 'manual' ? old.caps : (m.vision ? ['reasoning', 'vision'] : ['reasoning']),
        caps_source: Array.isArray(old.caps) && old.caps_source === 'manual' ? 'manual' : 'upstream',
      }
    }

    const apiKey = prev?.api_key && !String(prev.api_key).includes('•') && String(prev.api_key) !== '***'
      ? String(prev.api_key)
      : `zcrelay_${randomBytes(24).toString('hex')}`
    const id = prev?.id || ZCODE_PROVIDER_ID
    const entry: Record<string, any> = {
      ...(prev || {}),
      id,
      zcode: 'plan',
      name: 'ZCode 套餐额度',
      protocol: 'openai',
      base_url: zcodeRelayBaseUrl(),
      api_key: apiKey,
      models: nextModels,
      model_meta: nextMeta,
      enabled: true,
    }
    if (prevIdx >= 0) providers[prevIdx] = entry
    else providers.push(entry)
    cfg.providers = providers

    const prices = { ...(cfg.provider_prices || {}) }
    const zcPrices = { ...(prices[id] || {}) }
    const globalPrices = { ...(cfg.prices || {}) }
    for (const m of freeModels) {
      if (!zcPrices[m]) zcPrices[m] = { ...zcodePriceEntry() }
      if (!globalPrices[m]) globalPrices[m] = { ...zcodePriceEntry() }
    }
    prices[id] = zcPrices
    cfg.provider_prices = prices
    cfg.prices = globalPrices

    // 默认不抢占当前正在使用的模型；用户显式勾选「接入后立即切换」才改 active
    if (b.activate === true && nextModels.length) {
      const pickModel = freeModels.includes('GLM-5.4') ? 'GLM-5.4' : nextModels[0]!
      cfg.active = { provider: id, model: pickModel }
      cfg.base_url = entry.base_url
      cfg.api_key = apiKey
      cfg.model = pickModel
    }

    saveConfig(store, cfg)
    return c.json({
      ok: true,
      provider: { ...entry, api_key: maskKey(apiKey), has_key: true },
      models: nextModels,
      freeModels,
      unavailableModels: probeRes.unavailable,
      config: publicConfig(loadConfig(store), isMasterRequest(store, c)),
    }, 200, NO_STORE)
  })
}
