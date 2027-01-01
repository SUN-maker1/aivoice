import type { Hono } from 'hono'
import { loadConfig, saveConfig, publicConfig } from '../config.js'
import { isMasterRequest } from '../auth.js'
import {
  QUWORK_BASE_URL,
  QUWORK_PROVIDER_ID,
  fetchQuworkGatewayModels,
  getQuworkStatus,
  isQuworkChatModel,
  isQuworkProvider,
  loadQuworkPreferredModel,
  loadQuworkRuntimeMeta,
  readQuworkSession,
} from '../lib/llm/quworkLocal.js'

const NO_STORE = { 'Cache-Control': 'no-store' }

function maskKey(k: string): string {
  return k ? '••••••••' : ''
}

function jsonError(status: number, message: string, type = 'quwork_error'): Response {
  return new Response(JSON.stringify({ ok: false, error: { message, type }, msg: message }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE },
  })
}

/** 把模型清单 + 本地 runtime cache 检测出的能力（上下文档位 / 视觉 / 推理档）写成 model_meta。
 *  用户手改过（ctx_source/caps_source === 'manual'）的字段永不覆盖。 */
function buildQuworkModelMeta(
  prevMeta: Record<string, any>,
  models: Array<{ id: string; ctx: number; vision: boolean; efforts: string[]; defaultEffort: string }>,
): Record<string, any> {
  const next: Record<string, any> = { ...(prevMeta && typeof prevMeta === 'object' ? prevMeta : {}) }
  for (const m of models) {
    const old = next[m.id] && typeof next[m.id] === 'object' ? next[m.id] : {}
    const keepManualCtx = old.ctx_source === 'manual'
    const keepManualCaps = old.caps_source === 'manual'
    const caps = keepManualCaps && Array.isArray(old.caps)
      ? old.caps
      : m.vision ? ['reasoning', 'vision'] : ['reasoning']
    next[m.id] = {
      ...old,
      ...(keepManualCtx ? {} : m.ctx ? { ctx: m.ctx, ctx_source: 'upstream' } : {}),
      caps,
      ...(keepManualCaps ? {} : { caps_source: 'upstream' }),
    }
  }
  return next
}

export function registerQuworkRoutes(app: Hono, store: import('../config.js').ConfigStore): void {
  app.get('/api/quwork/status', async (c) => {
    const st = await getQuworkStatus({ probe: c.req.query('probe') !== '0' })
    const cfg = loadConfig(store)
    const prov = (cfg.providers || []).find((p: any) => isQuworkProvider(p))
    return c.json({
      ...st,
      providerAdded: !!prov,
      providerModels: prov ? (prov.models || []) : [],
    }, 200, NO_STORE)
  })

  app.post('/api/quwork/enable', async (c) => {
    if (!isMasterRequest(store, c)) return c.json({ ok: false, error: '接入或修改模型运营商需要主口令' }, 403, NO_STORE)
    let b: Record<string, any> = {}
    try { b = await c.req.json() } catch { /* 允许空 body */ }

    const session = readQuworkSession()
    if (!session) {
      return c.json({ ok: false, error: '未检测到本机 QuWork 登录凭据，请先打开 QuWork 客户端登录后再试。' }, 400, NO_STORE)
    }

    let gateway: Array<{ id: string; tags: string[] }>
    try {
      gateway = await fetchQuworkGatewayModels(session.llmToken)
    } catch (e: any) {
      return c.json({ ok: false, error: `QuWork 模型网关探测失败：${e?.message || String(e)}。请确认网络正常、QuWork 客户端可正常使用。` }, 400, NO_STORE)
    }
    const chat = gateway.filter((m) => isQuworkChatModel(m.id, m.tags))
    if (!chat.length) {
      return c.json({ ok: false, error: '当前账号下没有可用的聊天模型，请确认 QuWork 客户端能正常对话。' }, 400, NO_STORE)
    }

    // 能力检测：本地 runtime cache 优先（ctx/vision/efforts），网关 ability_tags 兜底补视觉
    const runtime = loadQuworkRuntimeMeta()
    const models = chat.map((m) => {
      const r = runtime.get(m.id)
      return {
        id: m.id,
        ctx: r?.ctx || 0,
        vision: !!(r?.vision || m.tags.some((x) => /视觉|vision/i.test(x))),
        efforts: r?.efforts || [],
        defaultEffort: r?.defaultEffort || '',
      }
    })
    // 默认模型（QuWork 自己的 defaultModel）排最前，其余按网关顺序
    const preferred = loadQuworkPreferredModel()
    const ordered = models.slice()
    if (preferred) {
      const i = ordered.findIndex((m) => m.id === preferred)
      if (i > 0) ordered.unshift(...ordered.splice(i, 1))
    }

    const cfg = loadConfig(store)
    const providers: any[] = Array.isArray(cfg.providers) ? cfg.providers : []
    const prevIdx = providers.findIndex((p) => isQuworkProvider(p))
    const prev = prevIdx >= 0 ? providers[prevIdx] : null
    const prevModels: string[] = prev && Array.isArray(prev.models) ? prev.models.map(String) : []
    const orderedIds = ordered.map((m) => m.id)
    // 保留用户手动加过的模型；新检测清单排前面
    const nextModels = [...new Set([...orderedIds, ...prevModels])]

    const nextMeta = buildQuworkModelMeta(prev?.model_meta || {}, ordered)
    const id = prev?.id || QUWORK_PROVIDER_ID
    const entry: Record<string, any> = {
      ...(prev || {}),
      id,
      quwork: 'local',
      name: 'QuWork 模型',
      protocol: 'openai',
      base_url: QUWORK_BASE_URL,
      api_key: session.llmToken,
      models: nextModels,
      model_meta: nextMeta,
      enabled: true,
    }
    if (prevIdx >= 0) providers[prevIdx] = entry
    else providers.push(entry)
    cfg.providers = providers

    // 默认不抢占当前正在使用的模型；显式 activate 才切换
    if (b.activate === true && nextModels.length) {
      const pickModel = orderedIds[0] || nextModels[0]!
      cfg.active = { provider: id, model: pickModel }
      cfg.base_url = entry.base_url
      cfg.api_key = session.llmToken
      cfg.model = pickModel
    }

    saveConfig(store, cfg)
    return c.json({
      ok: true,
      provider: { ...entry, api_key: maskKey(session.llmToken), has_key: true },
      models: nextModels,
      modelInfo: ordered,
      expiresAt: session.expiresAt || 0,
      config: publicConfig(loadConfig(store), isMasterRequest(store, c)),
    }, 200, NO_STORE)
  })
}
