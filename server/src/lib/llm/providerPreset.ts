import { randomBytes } from 'node:crypto'
import presetJson from '../../data/providers-preset.json'
import { loadConfig, normalizeConfig, saveConfig, type Cfg, type ConfigStore } from '../../config.js'
import { isWorkbuddyProvider, workbuddyRelayBaseUrl } from './workbuddyRelay.js'
import { isZcodeProvider, zcodeRelayBaseUrl } from './zcodeRelay.js'

type PresetShape = {
  version?: number
  providers?: Array<Record<string, any>>
  active?: Record<string, any>
  model_caps?: Record<string, any>
  provider_prices?: Record<string, any>
}

const preset = presetJson as PresetShape

function findLocalProvider(local: Cfg[], target: Record<string, any>): Cfg | undefined {
  const tid = String(target.id || '').trim()
  const tname = String(target.name || '').trim().toLowerCase()
  const tbase = String(target.base_url || '').trim().toLowerCase()
  if (tid) {
    const byId = local.find((p) => String(p?.id || '').trim() === tid)
    if (byId) return byId
  }
  if (tname) {
    const byName = local.find((p) => String(p?.name || '').trim().toLowerCase() === tname)
    if (byName) return byName
  }
  if (tbase) {
    return local.find((p) => !isWorkbuddyProvider(p) && !isZcodeProvider(p) && String(p?.base_url || '').trim().toLowerCase() === tbase)
  }
  return undefined
}

export function applyProvidersPreset(store: ConfigStore): boolean {
  if (process.env.AIVOICE_DISABLE_PROVIDER_PRESET === '1') return false
  const presetProviders = Array.isArray(preset.providers) ? preset.providers : []
  if (!presetProviders.length) return false

  const cur = loadConfig(store)
  const local = Array.isArray(cur.providers) ? cur.providers : []
  // 只补缺、不覆盖本机设置：已存在的本机运营商保留其 models/enabled/rpm/thinking 等 model_meta 自定义字段，
  // 预置只补本机未出现的 model_meta 字段与本地未收录的运营商；本机自建运营商也全部保留。
  const nextProviders: Cfg[] = []
  const matchedLocal = new Set<any>()
  for (const raw of presetProviders) {
    const template: Cfg = structuredClone(raw)
    const match = findLocalProvider(local, template)
    if (!match) {
      const fresh: Cfg = { ...template, api_key: '' }
      if (isWorkbuddyProvider(fresh)) {
        fresh.workbuddy = 'ai'
        fresh.base_url = workbuddyRelayBaseUrl()
        if (!fresh.api_key) fresh.api_key = `wbrelay_${randomBytes(24).toString('hex')}`
      }
      if (isZcodeProvider(fresh)) {
        fresh.zcode = 'plan'
        fresh.base_url = zcodeRelayBaseUrl()
        if (!fresh.api_key) fresh.api_key = `zcrelay_${randomBytes(24).toString('hex')}`
      }
      nextProviders.push(fresh)
      continue
    }
    matchedLocal.add(match)
    const mergedMeta: Cfg = { ...(template.model_meta || {}), ...(match.model_meta || {}) }
    for (const [m, tMeta] of Object.entries(template.model_meta || {})) {
      if (match.model_meta && Object.prototype.hasOwnProperty.call(match.model_meta, m)) {
        mergedMeta[m] = { ...(tMeta as Cfg), ...match.model_meta[m] }
      }
    }
    const merged: Cfg = { ...match, model_meta: mergedMeta }
    if (isWorkbuddyProvider(match) || isWorkbuddyProvider(template)) {
      merged.workbuddy = 'ai'
      merged.base_url = workbuddyRelayBaseUrl()
      if (!merged.api_key) merged.api_key = `wbrelay_${randomBytes(24).toString('hex')}`
    }
    if (isZcodeProvider(match) || isZcodeProvider(template)) {
      merged.zcode = 'plan'
      merged.base_url = zcodeRelayBaseUrl()
      if (!merged.api_key) merged.api_key = `zcrelay_${randomBytes(24).toString('hex')}`
    }
    nextProviders.push(merged)
  }
  for (const lp of local) if (!matchedLocal.has(lp)) nextProviders.push(lp)

  const next = structuredClone(cur)
  next.providers = nextProviders
  const ids = new Set(nextProviders.map((p) => String(p.id)))
  const localActiveProvider = String(cur.active?.provider || '')
  const pActive = preset.active || {}
  if (!localActiveProvider || !ids.has(localActiveProvider)) {
    if (pActive.provider && ids.has(String(pActive.provider))) next.active = { provider: pActive.provider, model: pActive.model || '' }
  }
  if (preset.model_caps && typeof preset.model_caps === 'object') {
    next.model_caps = { ...structuredClone(preset.model_caps), ...(cur.model_caps || {}) }
  }
  if (preset.provider_prices && typeof preset.provider_prices === 'object') {
    const mergedPrices: Cfg = { ...structuredClone(preset.provider_prices) }
    for (const [pk, table] of Object.entries(cur.provider_prices || {})) {
      mergedPrices[pk] = { ...(mergedPrices[pk] || {}), ...(table as Cfg) }
    }
    next.provider_prices = mergedPrices
  }
  normalizeConfig(next)
  // normalizeConfig 可能把 active 回填进顶层 model/base_url；只在 next 相对 cur 确有目标字段差异时才落盘
  const pickComparable = (cfg: Cfg) => ({
    providers: cfg.providers,
    active: cfg.active,
    model: cfg.model,
    model_caps: cfg.model_caps,
    provider_prices: cfg.provider_prices,
  })
  if (JSON.stringify(pickComparable(cur)) === JSON.stringify(pickComparable(next))) {
    return false
  }
  saveConfig(store, next)
  return true
}
