// 配置读写：与 ios/main.py 的 load_config/save_config/normalize_config 行为对齐。
// mtime 缓存 + 调用方拿到的永远是副本（防止就地改污染缓存）。
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isWorkbuddyProvider, workbuddyRelayBaseUrl } from './lib/llm/workbuddyRelay.js'
import { isOpencodeProvider, opencodeRelayBaseUrl } from './lib/llm/opencodeRelay.js'
import { isZcodeProvider, zcodeRelayBaseUrl } from './lib/llm/zcodeRelay.js'

export type Cfg = Record<string, any>

export interface ConfigStore {
  configPath: string
  dataDir: string
}

export function resolveDataDir(explicit?: string): string {
  const env = (process.env.AIVOICE_DATA || '').trim()
  return (explicit || env || process.cwd()).trim()
}

export function createConfigStore(dataDir: string): ConfigStore {
  return { dataDir, configPath: join(dataDir, 'config.json') }
}

// 缓存按 configPath 隔离：旧实现全局单槽只比 mtime，两个不同目录的 config.json 同毫秒写入会互相串配置/串 Key
const cacheByPath = new Map<string, { mtime: number | null; data: Cfg }>()

export function loadConfig(store: ConfigStore): Cfg {
  let mtime: number | null = null
  try {
    mtime = statSync(store.configPath).mtimeMs
  } catch {
    mtime = null
  }
  const hit = cacheByPath.get(store.configPath)
  if (hit && mtime !== null && hit.mtime === mtime) {
    return structuredClone(hit.data)
  }
  let data: Cfg = {}
  if (existsSync(store.configPath)) {
    try {
      data = JSON.parse(readFileSync(store.configPath, 'utf-8'))
    } catch {
      data = {}
    }
  }
  cacheByPath.set(store.configPath, { mtime, data: structuredClone(data) })
  if (cacheByPath.size > 32) cacheByPath.delete(cacheByPath.keys().next().value as string)
  return structuredClone(data)
}

export function saveConfig(store: ConfigStore, cfg: Cfg): void {
  const tmp = `${store.configPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf-8')
  try {
    try {
      renameSync(tmp, store.configPath)
    } catch {
      copyFileSync(tmp, store.configPath)
    }
  } finally {
    rmSync(tmp, { force: true })
  }
  cacheByPath.delete(store.configPath)
}

export function maskKey(key: string): string {
  key = (key || '').trim()
  if (!key) return ''
  return key.length > 10 ? key.slice(0, 4) + '•'.repeat(6) + key.slice(-4) : '•'.repeat(8)
}

export function urllibHost(url: string): string {
  try {
    return (url || '').trim().replace(/^https?:\/\//, '').split('/')[0] || ''
  } catch {
    return ''
  }
}

const PROVIDER_FIELDS = ['base_url', 'api_key', 'vision_model', 'cu_aux_model', 'planner_model', 'asr_model', 'tts_model', 'tts_voice']

export function normalizeConfig(cfg: Cfg): Cfg {
  let providers = Array.isArray(cfg.providers) ? cfg.providers : []
  if (!providers.length) {
    providers = [
      {
        id: 'default',
        name: urllibHost(cfg.base_url || '') || '默认运营商',
        base_url: cfg.base_url || '',
        api_key: cfg.api_key || '',
        models: cfg.model ? [cfg.model] : [],
        vision_model: cfg.vision_model || '',
        cu_aux_model: cfg.cu_aux_model || '',
        planner_model: cfg.planner_model || '',
        asr_model: cfg.asr_model || '',
        tts_model: cfg.tts_model || '',
        tts_voice: cfg.tts_voice || '',
      },
    ]
  }
  for (const p of providers) {
    if (!Array.isArray(p.models)) p.models = []
    if (typeof p.model_meta !== 'object' || !p.model_meta) p.model_meta = {}
    p.protocol = p.protocol === 'anthropic' ? 'anthropic' : 'openai'
    if (['', '默认运营商', 'https:', 'http:', 'https', 'http'].includes(p.name) && p.base_url) {
      p.name = urllibHost(p.base_url)
    }
    for (const f of PROVIDER_FIELDS) if (!(f in p)) p[f] = ''
  }
  const active = typeof cfg.active === 'object' && cfg.active ? cfg.active : {}
  const ids = new Set(providers.map((p: any) => p.id))
  const pid = ids.has(active.provider) ? active.provider : providers[0].id
  const cur = providers.find((p: any) => p.id === pid)
  const model = active.model || cfg.model || cur.models[0] || ''
  cfg.providers = providers
  cfg.active = { provider: pid, model }
  cfg.base_url = cur.base_url || ''
  cfg.api_key = cur.api_key || ''
  cfg.model = model
  // 跨运营商模型类辅助字段随当前运营商清空/切换，避免旧运营商的 vision/cu_aux 残留串到新家计费；
  // 语音字段（asr/tts）保持回落，避免没配语音子字段的运营商清掉用户全局语音识别/合成模型。
  for (const f of ['vision_model', 'cu_aux_model']) cfg[f] = cur[f] || ''
  for (const f of ['planner_model', 'asr_model', 'tts_model', 'tts_voice']) {
    if (cur[f]) cfg[f] = cur[f]
  }
  return cfg
}

export function publicConfig(cfg: Cfg, includeMasterSecrets = true): Cfg {
  cfg = normalizeConfig(structuredClone(cfg))
  const key = cfg.api_key || ''
  const out: Cfg = {}
  for (const [k, v] of Object.entries(cfg)) {
    if (!['api_key', 'github_token', 'providers', 'mcp_servers', 'skills'].includes(k)) out[k] = v
  }
  out.api_key = maskKey(key)
  out.temperature_mode = cfg.temperature_mode === 'manual' ? 'manual' : 'auto'
  out.has_key = !!key
  // GitHub token 只回显掩码，避免明文泄露到前端；agent_search 用它给公开 API 提额并解锁代码搜索
  out.github_token = maskKey(String(cfg.github_token || ''))
  out.has_github_token = !!(cfg.github_token || '').trim()
  out.access_token = includeMasterSecrets ? (cfg.access_token || '').trim() : ''
  out.has_access_token = !!(cfg.access_token || '').trim()
  out.vapid_public = (cfg.vapid_public || '').trim()
  out.push_count = Array.isArray(cfg.push_subscriptions) ? cfg.push_subscriptions.length : 0
  // 飞书 BOT 的 app_secret / encrypt_key 绝不明文下发（手机端等非主身份也能读 /api/config），只回布尔标记
  const fb = cfg.feishu_bot
  if (fb && typeof fb === 'object') {
    out.feishu_bot = {
      ...fb,
      app_secret: '',
      encrypt_key: '',
      has_secret: !!String(fb.app_secret || '').trim(),
      has_encrypt_key: !!String(fb.encrypt_key || '').trim(),
    }
  }
  out.providers = cfg.providers.map((p: any) => ({
    id: p.id,
    name: p.name || p.id,
    base_url: p.base_url || '',
    protocol: p.protocol === 'anthropic' ? 'anthropic' : 'openai',
    api_key: maskKey(p.api_key || ''),
    has_key: !!(p.api_key || '').trim(),
    models: p.models || [],
    model_meta: providerModelMeta(p),
    vision_model: p.vision_model || '',
    cu_aux_model: p.cu_aux_model || '',
    planner_model: p.planner_model || '',
  }))
  return out
}

export const LLM_USER_AGENT = 'AIVoice/1.2'

export function providerProtocol(prov: Cfg | null | undefined): 'openai' | 'anthropic' {
  return prov?.protocol === 'anthropic' ? 'anthropic' : 'openai'
}

export function anthropicApiRoot(baseUrl: string): string {
  let url = (baseUrl || '').trim().replace(/\/+$/, '')
  if (!url) throw new Error('请先在设置中填写 Base URL')
  if (/^wss?:\/\//i.test(url)) throw new Error('Anthropic Messages 协议需要 https:// 开头的 HTTP 地址，不能填 wss://')
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url
  for (const suffix of ['/chat/completions', '/responses', '/messages', '/completions', '/models']) {
    if (url.endsWith(suffix)) {
      url = url.slice(0, -suffix.length)
      break
    }
  }
  if (!/\/v\d+[a-z0-9]*$/i.test(url)) url += '/v1'
  return url
}

export function chatCompletionsUrl(prov: Cfg): string {
  if (isWorkbuddyProvider(prov)) return `${workbuddyRelayBaseUrl()}/chat/completions`
  if (isOpencodeProvider(prov)) return `${opencodeRelayBaseUrl()}/chat/completions`
  if (isZcodeProvider(prov)) return `${zcodeRelayBaseUrl()}/chat/completions`
  if (providerProtocol(prov) === 'anthropic') return `${anthropicApiRoot(prov.base_url || '')}/messages`
  return `${apiRoot(prov)}/chat/completions`
}

export function modelsUrlFor(prov: Cfg): string {
  if (isWorkbuddyProvider(prov)) return `${workbuddyRelayBaseUrl()}/models`
  if (isOpencodeProvider(prov)) return `${opencodeRelayBaseUrl()}/models`
  if (isZcodeProvider(prov)) return `${zcodeRelayBaseUrl()}/models`
  if (providerProtocol(prov) === 'anthropic') return `${anthropicApiRoot(prov.base_url || '')}/models`
  return `${apiRoot(prov)}/models`
}

export function llmHeaders(prov: Cfg, stream = false): Record<string, string> {
  if (providerProtocol(prov) !== 'anthropic') {
    return { ...authHeaders(prov), Accept: stream ? 'text/event-stream' : 'application/json' }
  }
  const key = String(prov.api_key || '').trim()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    'User-Agent': LLM_USER_AGENT,
    'anthropic-version': '2023-06-01',
  }
  if (key) {
    headers['x-api-key'] = key
    if (!/api\.anthropic\.com/i.test(String(prov.base_url || ''))) headers.Authorization = `Bearer ${key}`
  }
  return headers
}

export function apiRoot(cfg: Cfg): string {
  let url = (cfg.base_url || '').trim().replace(/\/+$/, '')
  if (!url) throw new Error('请先在设置中填写 Base URL')
  if (/^wss?:\/\//i.test(url)) throw new Error('wss:// 是 WebSocket 实时语音端点，普通文本对话请填写 https:// 开头的 HTTP 接口地址')
  if (!/^https?:\/\//.test(url)) url = 'https://' + url
  for (const suffix of ['/chat/completions', '/responses', '/completions', '/models', '/audio/speech', '/audio/transcriptions']) {
    if (url.endsWith(suffix)) {
      url = url.slice(0, -suffix.length)
      break
    }
  }
  if (!/\/v\d+[a-z0-9]*$/.test(url)) url += '/v1'
  return url
}

export function authHeaders(cfg: Cfg): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': LLM_USER_AGENT,
  }
  const key = (cfg.api_key || '').trim()
  if (key) headers.Authorization = `Bearer ${key}`
  return headers
}

/** 只合并写入指定 (providerId, model) 的思考参数编码学习结果，绝不触碰用户思考档位或其它配置字段 */
export function thinkingWireSave(store: ConfigStore, pid: string, model: string, wire: Cfg): void {
  if (!pid || !model || !wire || typeof wire !== 'object') return
  try {
    const fresh = loadConfig(store)
    const p = (fresh.providers || []).find((x: Cfg) => String(x.id || '') === String(pid))
    if (!p) return
    p.model_meta = p.model_meta && typeof p.model_meta === 'object' ? p.model_meta : {}
    const prev = p.model_meta[model] && typeof p.model_meta[model] === 'object' ? p.model_meta[model] : {}
    const prevWire = prev.thinking_wire && typeof prev.thinking_wire === 'object' ? prev.thinking_wire : {}
    const nextLevelParams = { ...(prevWire.levelParams || {}), ...(wire.levelParams || {}) }
    const nextLevelClamped = { ...(prevWire.levelClamped || {}), ...(wire.levelClamped || {}) }
    const nextLevelApplied = { ...(prevWire.levelApplied || {}), ...(wire.levelApplied || {}) }
    const nextLevelNotes = { ...(prevWire.levelNotes || {}), ...(wire.levelNotes || {}) }
    const sameParams = JSON.stringify(prevWire.levelParams || {}) === JSON.stringify(nextLevelParams)
    const sameClamped = JSON.stringify(prevWire.levelClamped || {}) === JSON.stringify(nextLevelClamped)
    const sameApplied = JSON.stringify(prevWire.levelApplied || {}) === JSON.stringify(nextLevelApplied)
    const sameNotes = JSON.stringify(prevWire.levelNotes || {}) === JSON.stringify(nextLevelNotes)
    const sameStyle = prevWire.style === wire.style && prevWire.protocol === wire.protocol
    if (sameParams && sameClamped && sameApplied && sameNotes && sameStyle) return
    const nextWire = {
      ...prevWire,
      ...wire,
      levelParams: nextLevelParams,
      levelClamped: nextLevelClamped,
      levelApplied: nextLevelApplied,
      levelNotes: nextLevelNotes,
      at: Math.floor(Date.now() / 1000),
    }
    p.model_meta[model] = { ...prev, thinking_wire: nextWire }
    saveConfig(store, fresh)
  } catch {
    /* 学习缓存落盘失败不影响对话 */
  }
}

/** 读取已学习验证成功的模型级参数偏好（省略 temperature、max_completion_tokens 等），只读不触发写盘 */
export function modelParamPrefsOf(prov: Cfg, model: string): Cfg {
  const raw = prov?.model_meta?.[model]?.param_prefs
  return raw && typeof raw === 'object' ? { ...raw } : {}
}

/** 只把经上游 200 验证通过的参数偏好合并写进 model_meta[model].param_prefs；重读最新 config，不碰用户 thinking 或其它字段。 */
export function saveModelParamPrefs(store: ConfigStore, pid: string, model: string, patch: Cfg): boolean {
  if (!pid || !model || !patch || typeof patch !== 'object') return false
  try {
    const fresh = loadConfig(store)
    const p = (fresh.providers || []).find((x: Cfg) => String(x.id || '') === String(pid))
    if (!p) return false
    p.model_meta = p.model_meta && typeof p.model_meta === 'object' ? p.model_meta : {}
    const prevMeta = p.model_meta[model] && typeof p.model_meta[model] === 'object' ? p.model_meta[model] : {}
    const prevPrefs = prevMeta.param_prefs && typeof prevMeta.param_prefs === 'object' ? prevMeta.param_prefs : {}
    const nextPrefs: Cfg = { ...prevPrefs }
    if (patch.omitTemperature) nextPrefs.omitTemperature = true
    if (patch.omitStreamOptions) nextPrefs.omitStreamOptions = true
    if (patch.omitPromptCacheKey) nextPrefs.omitPromptCacheKey = true
    if (patch.maxTokensKey === 'max_completion_tokens') nextPrefs.maxTokensKey = 'max_completion_tokens'
    if (JSON.stringify(prevPrefs) === JSON.stringify(nextPrefs)) return false
    nextPrefs.at = Math.floor(Date.now() / 1000)
    p.model_meta[model] = { ...prevMeta, param_prefs: nextPrefs }
    saveConfig(store, fresh)
    return true
  } catch {
    return false
  }
}

// —— modelmeta（内联，与 ios/modelmeta.py 对齐）——
// text-only 是「上游明确只吃文本」的否定信号（extractUpstreamCaps 产出），必须放行过 providerModelMeta 的过滤
const CAP_KEYS = ['vision', 'image', 'audio', 'video', 'reasoning', 'realtime', 'text-only']
const CAP_RULES: Array<[string, string[]]> = [
  ['image', ['dall-e', 'dalle', 'flux', 'seedream', 'imagen', 'kolors', 'midjourney', 'mj-', 'sd3', 'sdxl', 'stable-diffusion', 'text2img', 'txt2img', 'image-gen', 'imagegen', 'cogview', 'ideogram', 'recraft', 'playground-v', 'wanx', 'janus', 'bailu-image', '-image', 'text-to-image', 'step-1x']],
  ['video', ['sora', 'veo', 'kling', 'hailuo', 'runway', 'pika', 'cogvideo', 'video-gen']],
  ['vision', ['-vl', 'vl-', 'vision', '-4v', '4.5v', 'omni', 'multimodal', 'pixtral', 'llava', 'internvl', 'minicpm-v', 'gemini', 'gemma', 'claude-3', 'claude-4', 'claude-sonnet', 'claude-opus', 'claude-haiku', 'gpt-4o', 'gpt-4.1', 'gpt-5', 'gpt-6', 'step-1o', 'step-1x', 'step-1v', 'qwen-vl', 'qwen2-vl', 'qwen2.5-vl', 'qwen3-vl', 'doubao-vision', 'yi-vision', 'sensenova', 'sense-nova', 'bailu-2.7-vl', 'bailu-2.8-vl']],
  ['audio', ['asr', 'whisper', 'transcribe', 'sensevoice', 'paraformer', 'tts', 'speech', '-audio', 'audio-', 'stepaudio', 'cosyvoice', 'voice-clone']],
  ['realtime', ['realtime', 'live-audio', 'speech-to-speech']],
  ['reasoning', ['-think', 'thinking', 'reasoner', 'deepseek-r', 'qwq', '-r1', 'r1-', 'o1-', 'o3-', 'o4-']],
]
const CAP_BLOCK = ['search', 'ocr', 'remove', 'upscale', 'matting', 'segment', 'caption', 'embed', 'rerank', 'moderation', 'detect', 'parse', 'edit', 'describe']
const CTX_RULES: Array<[string, number]> = [
  ['bailu-2.7-1m', 1_000_000], ['-1m', 1_000_000], ['1m-', 1_000_000],
  ['sensenova', 1_000_000], ['gemini', 1_000_000], ['claude', 200_000], ['gpt-4.1', 1_000_000],
  ['gpt-5', 400_000], ['gpt-6', 400_000], ['o1', 200_000], ['o3', 200_000], ['o4', 200_000],
  ['gpt-4o', 128_000], ['k3', 256_000], ['kimi', 256_000], ['deepseek', 128_000], ['glm', 128_000],
  ['qwen', 131_072], ['grok', 131_072], ['spark', 128_000], ['step-3', 128_000],
  ['step-5', 128_000], ['step-1o', 32_000], ['step-audio', 32_000],
]
const THINK_LEVELS = ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'persistent']

export function inferCaps(model: string): string[] {
  const low = (model || '').toLowerCase()
  if (!low) return []
  const utility = CAP_BLOCK.some((w) => low.includes(w))
  const caps: string[] = []
  for (const [cap, words] of CAP_RULES) {
    if ((cap === 'image' || cap === 'video') && utility) continue
    if (words.some((w) => low.includes(w))) caps.push(cap)
  }
  if (caps.includes('image') && caps.includes('vision')) caps.splice(caps.indexOf('vision'), 1)
  return caps
}

export function inferCtx(model: string): number {
  const low = (model || '').toLowerCase()
  for (const [key, size] of CTX_RULES) {
    if (low.includes(key)) return size
  }
  return 0
}

/** 上游 /models 单条记录里的上下文窗口（AMD / OpenRouter / vLLM 等返回 context_length） */
export function extractUpstreamCtx(m: any): number {
  if (!m || typeof m !== 'object') return 0
  const raw = m.context_length ?? m.context_window ?? m.max_context_tokens ?? m.max_input_tokens ?? m.top_provider?.context_length ?? m.limits?.max_context_tokens
  const n = Math.trunc(Number(raw))
  return Number.isFinite(n) && n >= 1000 && n <= 20_000_000 ? n : 0
}

/** 上游 /models 单条记录里的多模态/思考能力。
 *  OpenRouter 双数据源：architecture.input_modalities 报 vision，supported_parameters 报 reasoning；
 *  部分 vLLM 只有 modalities。任一信息源说话就是决定性结论，都没说返回 null（保持按名字推断）。
 *  模态没报（inputs 为空）时绝不产出 text-only：那是「上游没说」，不是「上游说不支持」——
 *  旧实现把「只报了 supported_parameters」的中转站模型（如 ZCode 的 GLM-5.4）错标成无视觉。
 *  返回空集也一律回 null，绝不落空数组 caps（空数组会被 capsCustom 当成「明确无能力」误判盲）。 */
export function extractUpstreamCaps(m: any): string[] | null {
  if (!m || typeof m !== 'object') return null
  const arch = m.architecture || {}
  const inputs: string[] = Array.isArray(arch.input_modalities)
    ? arch.input_modalities
    : Array.isArray(m.modalities)
      ? m.modalities
      : []
  const supported: string[] = Array.isArray(m.supported_parameters) ? m.supported_parameters : []
  if (!inputs.length && !supported.length) return null
  const out: string[] = []
  if (inputs.length) out.push(inputs.includes('image') ? 'vision' : 'text-only')
  if (supported.includes('reasoning')) out.push('reasoning')
  return out.length ? out : null
}

/** 把上游 /models 返回的窗口与多模态能力写进 provider.model_meta；
 *  用户手动填过的 manual 窗口不覆盖；已手动设置过 caps 的也不覆盖（尊重用户在设置页的选择） */
export function applyUpstreamModelMeta(p: Cfg, items: any[]): number {
  if (!p || !Array.isArray(items) || !items.length) return 0
  const meta = { ...(p.model_meta || {}) }
  let updated = 0
  for (const m of items) {
    const id = String(m?.id || m?.name || '').trim()
    if (!id) continue
    const prev = meta[id] && typeof meta[id] === 'object' ? meta[id] : {}
    const patch: Cfg = {}
    const ctx = extractUpstreamCtx(m)
    if (ctx && prev.ctx_source !== 'manual' && !(prev.ctx === ctx && prev.ctx_source === 'upstream')) {
      patch.ctx = ctx
      patch.ctx_source = 'upstream'
    }
    const caps = extractUpstreamCaps(m)
    // caps 合并语义：上游此刻有决定性信号就更新，但用户手填的（caps_source=manual）永不覆盖。
    // 旧数据没有 caps_source 标记——它们都是上游刷新写入的，按 upstream 对待（可升级，比如补 reasoning 标）
    if (caps && (prev as Cfg).caps_source !== 'manual') {
      patch.caps = caps
      patch.caps_source = 'upstream'
    }
    if (!Object.keys(patch).length) continue
    meta[id] = { ...prev, ...patch }
    updated++
  }
  if (updated) p.model_meta = meta
  return updated
}

const probeLastAt = new Map<string, number>()
const probeInflight = new Map<string, Promise<void>>()

/** 后台自动补齐上游模型窗口：对尚无 upstream/manual ctx 的运营商静默拉一次 /models（每家 5 分钟冷却） */
export function probeMissingModelMeta(store: ConfigStore, onlyProviderId?: string): Promise<void> {
  const cfg = loadConfig(store)
  const now = Date.now()
  const targets = (cfg.providers || []).filter((p: Cfg) => {
    if (!p?.id || !p.base_url) return false
    if (onlyProviderId && p.id !== onlyProviderId) return false
    if (probeInflight.has(p.id)) return true
    if (now - (probeLastAt.get(p.id) || 0) < 300_000) return false
    const meta = p.model_meta || {}
    return (p.models || []).some((m: string) => meta[m]?.ctx_source !== 'manual' && meta[m]?.ctx_source !== 'upstream')
  })
  const httpTargets = targets.filter((p: Cfg) => !/^wss?:\/\//i.test(String(p.base_url || '')))
  if (!httpTargets.length) return Promise.resolve()
  return Promise.all(httpTargets.map((p: Cfg) => {
    const running = probeInflight.get(p.id)
    if (running) return running
    probeLastAt.set(p.id, now)
    const task = (async () => {
      try {
        const res = await fetch(modelsUrlFor(p), {
          headers: llmHeaders(p),
          signal: AbortSignal.timeout(8000),
        })
        if (!res.ok) return
        const data: any = await res.json()
        const items = Array.isArray(data) ? data : data?.data || []
        const fresh = loadConfig(store)
        const target = (fresh.providers || []).find((x: Cfg) => x.id === p.id)
        if (target && applyUpstreamModelMeta(target, items)) saveConfig(store, fresh)
      } catch { /* 上游无 /models 或超时：保留现有推断/手填值 */ } finally {
        probeInflight.delete(p.id)
      }
    })()
    probeInflight.set(p.id, task)
    return task
  })).then(() => undefined)
}

export function providerModelMeta(prov: Cfg): Cfg {

  const stored = typeof prov.model_meta === 'object' && prov.model_meta ? prov.model_meta : {}
  const out: Cfg = {}
  for (const model of prov.models || []) {
    const meta = typeof stored[model] === 'object' && stored[model] ? stored[model] : {}
    const rawCaps = meta.caps
    let caps: string[]
    let customCaps: boolean
    if (Array.isArray(rawCaps)) {
      caps = rawCaps.filter((c: any) => CAP_KEYS.includes(c))
      customCaps = true
    } else {
      caps = inferCaps(model)
      customCaps = false
    }
    const rawCtx = meta.ctx
    let ctx: number
    let ctxSource: string
    if (typeof rawCtx === 'number' && rawCtx >= 1000 && rawCtx <= 10_000_000) {
      ctx = Math.trunc(rawCtx)
      ctxSource = meta.ctx_source === 'manual' ? 'manual' : 'upstream'
    } else {
      ctx = inferCtx(model)
      ctxSource = ctx ? 'inferred' : 'unknown'
    }
    const thinking = THINK_LEVELS.includes(meta.thinking) ? meta.thinking : 'auto'
    out[model] = { caps, ctx, ctx_source: ctxSource, thinking, custom: customCaps || !!rawCtx, capsCustom: customCaps }
  }
  return out
}

// —— 模型能力记忆（main.py:348-394 对齐）：探测过的能力结论落盘 config.json.model_caps ——
// 「同一运营商+模型」只需要探一次（原生 tools 能不能用），避免每轮浪费一次 400 往返。
export function capsKey(pid: string, model: string): string {
  return `${pid}|${model}`
}

export function capsOf(cfg: Cfg, pid: string, model: string): Cfg {
  const caps = cfg.model_caps
  if (!caps || typeof caps !== 'object' || !pid) return {}
  const row = caps[capsKey(pid, model)]
  return row && typeof row === 'object' ? row : {}
}

/** 只在结论变化时落盘，避免每轮对话都重写 config.json。
 *  注意：调用方传入的 cfg 往往是回合开始时的旧快照——落盘必须重读最新磁盘配置、只合并 model_caps，
 *  否则会把对话期间用户新加的模型/运营商/active 整份回滚覆盖（曾导致手动加的模型重启后消失）。 */
export function capsSave(store: ConfigStore, cfg: Cfg, pid: string, model: string, kv: Cfg): void {
  if (!pid || !model) return
  const key = capsKey(pid, model)
  const entry = { ...(kv || {}), at: Math.floor(Date.now() / 1000) }
  if (cfg && typeof cfg === 'object') {
    cfg.model_caps = { ...(cfg.model_caps || {}), [key]: entry }
  }
  try {
    const fresh = loadConfig(store)
    const caps = fresh.model_caps && typeof fresh.model_caps === 'object' ? { ...fresh.model_caps } : {}
    const cur = caps[key] && typeof caps[key] === 'object' ? caps[key] : {}
    if (Object.entries(kv).every(([k, v]) => cur[k] === v)) return
    caps[key] = entry
    fresh.model_caps = caps
    saveConfig(store, fresh)
  } catch {
    /* 保存失败不阻塞对话 */
  }
}

/** 超窗自动学习窗口上限：重读最新磁盘配置只合并该模型的 ctx，绝不覆盖用户 manual 窗口与 thinking 设置 */
export function learnContextWindowSave(store: ConfigStore, pid: string, model: string, ctx: number): void {
  if (!pid || !model || !Number.isFinite(ctx) || ctx < 4000 || ctx > 20_000_000) return
  try {
    const fresh = loadConfig(store)
    const p = (fresh.providers || []).find((x: Cfg) => String(x.id || '') === String(pid))
    if (!p) return
    p.model_meta = p.model_meta && typeof p.model_meta === 'object' ? p.model_meta : {}
    const prev = p.model_meta[model] && typeof p.model_meta[model] === 'object' ? p.model_meta[model] : {}
    if (prev.ctx_source === 'manual') return
    const nextCtx = Math.trunc(ctx)
    if (prev.ctx === nextCtx && prev.ctx_source === 'auto_shrink') return
    p.model_meta[model] = { ...prev, ctx: nextCtx, ctx_source: 'auto_shrink' }
    saveConfig(store, fresh)
  } catch {
    /* 学习失败不影响本轮重试 */
  }
}

/** 忘掉结论（下次重新试探，别被错误记忆锁死） */
export function capsClear(store: ConfigStore, cfg: Cfg, pid: string, model: string): void {
  if (!pid || !model) return
  const key = capsKey(pid, model)
  if (cfg?.model_caps && typeof cfg.model_caps === 'object') delete cfg.model_caps[key]
  try {
    const fresh = loadConfig(store)
    if (!fresh.model_caps || typeof fresh.model_caps !== 'object' || !(key in fresh.model_caps)) return
    const caps = { ...fresh.model_caps }
    delete caps[key]
    fresh.model_caps = caps
    saveConfig(store, fresh)
  } catch {
    /* ignore */
  }
}
