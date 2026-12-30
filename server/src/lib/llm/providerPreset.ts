import { randomBytes } from 'node:crypto'
import presetJson from '../../data/providers-preset.json'
import { loadConfig, normalizeConfig, saveConfig, type Cfg, type ConfigStore } from '../../config.js'
import { isWorkbuddyProvider, workbuddyRelayBaseUrl } from './workbuddyRelay.js'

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
    return local.find((p) => !isWorkbuddyProvider(p) && String(p?.base_url || '').trim().toLowerCase() === tbase)
  }
  return undefined
}

export function applyProvidersPreset(store: ConfigStore): boolean {
  if (process.env.AIVOICE_DISABLE_PROVIDER_PRESET === '1') return false
  const presetProviders = Array.isArray(preset.providers) ? preset.providers : []
  if (!presetProviders.length) return false

  const cur = loadConfig(store)
  const local = Array.isArray(cur.providers) ? cur.providers : []
  const nextProviders: Cfg[] = presetProviders.map((raw) => {
    const entry: Cfg = { ...structuredClone(raw), api_key: '' }
    const match = findLocalProvider(local, entry)
    const localKey = String(match?.api_key || '').trim()
    if (localKey && !localKey.includes('•') && localKey !== '***') entry.api_key = localKey
    if (isWorkbuddyProvider(entry)) {
      entry.workbuddy = 'ai'
      entry.base_url = workbuddyRelayBaseUrl()
      if (!entry.api_key) entry.api_key = `wbrelay_${randomBytes(24).toString('hex')}`
    }
    return entry
  })

  const next = structuredClone(cur)
  next.providers = nextProviders
  const ids = new Set(nextProviders.map((p) => p.id))
  const pActive = preset.active || {}
  if (pActive.provider && ids.has(pActive.provider)) {
    next.active = { provider: pActive.provider, model: pActive.model || '' }
  }
  if (preset.model_caps && typeof preset.model_caps === 'object') next.model_caps = structuredClone(preset.model_caps)
  if (preset.provider_prices && typeof preset.provider_prices === 'object') {
    next.provider_prices = structuredClone(preset.provider_prices)
  }
  normalizeConfig(next)

  const snapshot = (cfg: Cfg, providers: Cfg[]) => JSON.stringify({
    providers,
    active: cfg.active,
    base_url: cfg.base_url,
    model: cfg.model,
    model_caps: cfg.model_caps,
    provider_prices: cfg.provider_prices,
  })
  if (snapshot(cur, local) === snapshot(next, nextProviders)) {
    return false
  }
  saveConfig(store, next)
  return true
}
