/** QuWork 桌面客户端（本机安装，数据目录 qurwork-desktop）本地凭据探测与模型目录。
 *
 *  与 WorkBuddy/OpenCode/ZCode 的"本机中继"不同：QuWork 的 auth_session 里直接存了
 *  官方网关（https://llm.quwork.cn/v1）的 llmToken（sk-…），所以 aivoice 直连网关即可，
 *  不需要本地中继层。
 *
 *  凭据来源：`%APPDATA%/qurwork-desktop/qurwork-desktop.sqlite` 表 auth_session.session_json
 *  = { accessToken, expiresAt(ms), llmToken, user, createdAt, updatedAt }。
 *  sqlite 打不开（版本变化/被锁）时降级为对 .sqlite 与 .sqlite-wal 的原始字节正则扫描。
 *
 *  能力检测（上下文档位 / 视觉 / 推理档位）双数据源：
 *  - 本地 `qurwork-model-runtime-cache.json`（QuWork 自己的模型配置，含 contextWindow /
 *    maxTokens / supportsImage / reasoningEfforts / defaultEffort）
 *  - 网关 `GET /v1/models` 的 ability_tags（text / 视觉 / image / video / audio）
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

export const QUWORK_PROVIDER_ID = 'quwork'
export const QUWORK_BASE_URL = 'https://llm.quwork.cn/v1'
/** 运营商标记：cfg.providers 里 quwork === 'local' 或 id === 'quwork' 即 QuWork 接入 */
export const QUWORK_MARKER = 'local'

export function isQuworkProvider(p: any): boolean {
  return !!p && (p.quwork === QUWORK_MARKER || p.id === QUWORK_PROVIDER_ID)
}

const SESSION_SCHEMA = { apiKeySearch: /"llmToken"\s*:\s*"(sk-[A-Za-z0-9_\-]{16,})"/ }

function quworkDataDir(): string {
  const env = (process.env.QUWORK_DATA_DIR || '').trim()
  if (env) return env
  if (process.platform === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'qurwork-desktop')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'qurwork-desktop')
  return join(homedir(), '.config', 'qurwork-desktop')
}

function dbPath(): string {
  return join(quworkDataDir(), 'qurwork-desktop.sqlite')
}

export function quworkInstalled(): boolean {
  return existsSync(dbPath())
}

export interface QuworkSession {
  llmToken: string
  expiresAt: number
  account?: string
}

/** 读本地 auth_session 里的 llmToken；过期（expiresAt 早于当前时间 5 分钟余量）视为未登录。 */
export function readQuworkSession(): QuworkSession | null {
  const file = dbPath()
  if (!existsSync(file)) return null
  let token = ''
  let expiresAt = 0
  let account = ''
  try {
    const db = new Database(file, { readonly: true, fileMustExist: true })
    try {
      const row = db.prepare('SELECT session_json FROM auth_session ORDER BY updated_at DESC LIMIT 1').get() as any
      if (row?.session_json) {
        const j = JSON.parse(String(row.session_json))
        token = String(j.llmToken || '')
        expiresAt = Number(j.expiresAt) || 0
        account = String(j.user?.username || j.user?.nickname || '')
      }
    } finally {
      db.close()
    }
  } catch {
    // 降级：原始字节扫描（sqlite 主库 + wal 都扫，取最新的 sk- token）
    for (const f of [file, file + '-wal']) {
      if (!existsSync(f)) continue
      try {
        const buf = readFileSync(f)
        const m = SESSION_SCHEMA.apiKeySearch.exec(buf.toString('latin1'))
        if (m?.[1]) token = m[1]
      } catch { /* 独占锁等，忽略 */ }
    }
    const em = /"expiresAt"\s*:\s*(\d{12,})/.exec(readFileSync(file).toString('latin1'))
    if (em?.[1]) expiresAt = Number(em[1])
  }
  token = token.trim()
  if (!token) return null
  // 有效期余量 5 分钟：临近过期的 token 直接当未登录处理
  if (expiresAt && expiresAt < Date.now() + 5 * 60_000) return null
  return { llmToken: token, expiresAt, account }
}

/** 网关模型列表（GET /v1/models）。 */
export async function fetchQuworkGatewayModels(token: string, timeoutMs = 15_000): Promise<Array<{ id: string; tags: string[] }>> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${QUWORK_BASE_URL}/models`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`模型列表请求失败 HTTP ${res.status}`)
    const j: any = await res.json()
    const data = Array.isArray(j?.data) ? j.data : []
    return data.map((m: any) => ({ id: String(m.id || ''), tags: Array.isArray(m.ability_tags) ? m.ability_tags.map(String) : [] })).filter((m: any) => m.id)
  } finally {
    clearTimeout(timer)
  }
}

/** 聊天可用模型过滤：剔除生图 / 视频 / 语音 / 向量等非 chat 模型。
 *  规则 = ability_tags 带 image/video/audio 或命中非 chat 命名的一律剔除；
 *  无 tags 时按已知 chat 模型族前缀放行（Doubao-Seed-2.0、qwen4、mentor 等）。 */
const QUWORK_NON_CHAT_RE = /(seedream|seedance|image|tts|embed|rerank|happyhorse|happywan|wan\d|viduq|coze|asr|speech|voiceclone|voicedesign|whisper|minimax-h\d)/i
const QUWORK_CHAT_FAMILY_RE = /^(glm|deepseek|kimi|qwen\d|qwq|minimax-m|doubao-seed-2|mentor-v)/i

export function isQuworkChatModel(id: string, tags: string[]): boolean {
  const s = String(id || '')
  if (QUWORK_NON_CHAT_RE.test(s)) return false
  const t = tags.map((x) => String(x).toLowerCase())
  if (t.some((x) => x === 'image' || x === 'video' || x === 'audio')) return false
  if (t.includes('text')) return true
  return QUWORK_CHAT_FAMILY_RE.test(s)
}

/** 本地 runtime cache（QuWork 自己的模型配置）→ 模型元数据。 */
export interface QuworkModelMetaInfo {
  ctx: number
  maxTokens: number
  vision: boolean
  efforts: string[]
  defaultEffort: string
  name: string
  description: string
}

export function loadQuworkRuntimeMeta(): Map<string, QuworkModelMetaInfo> {
  const out = new Map<string, QuworkModelMetaInfo>()
  // prod 缓存固定文件名；目录里若有其它 schema 版本文件也兜底扫一遍
  const candidates = ['qurwork-model-runtime-cache.json']
  const dir = quworkDataDir()
  if (existsSync(dir)) {
    try {
      for (const f of readdirSync(dir)) if (f.includes('model-runtime') && f.endsWith('.json') && !candidates.includes(f)) candidates.push(f)
    } catch { /* 目录读不了就算了 */ }
  }
  for (const f of candidates) {
    const file = join(dir, f)
    if (!existsSync(file)) continue
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const providers = Array.isArray(raw?.model?.providers) ? raw.model.providers : (Array.isArray(raw?.providers) ? raw.providers : [])
      for (const prov of providers) {
        const baseURL = String(prov?.baseURL || '')
        // 只认 QuWork 官方网关那份（防止未来出现第三方 provider 混入）
        if (baseURL && !/quwork\.cn/i.test(baseURL)) continue
        for (const m of Array.isArray(prov?.models) ? prov.models : []) {
          const id = String(m?.id || '')
          if (!id || out.has(id)) continue
          out.set(id, {
            ctx: Number(m?.contextWindow) || 0,
            maxTokens: Number(m?.maxTokens) || 0,
            vision: m?.supportsImage === true || !!m?.supportsImage,
            efforts: m?.reasoningEfforts && typeof m.reasoningEfforts === 'object' ? Object.keys(m.reasoningEfforts) : [],
            defaultEffort: String(m?.defaultEffort || ''),
            name: String(m?.name || ''),
            description: String(m?.description || ''),
          })
        }
      }
    } catch { /* 缓存损坏忽略 */ }
  }
  return out
}

/** QuWork 自己设置的默认模型（runtime cache 顶层 defaultModel.modelId）。 */
export function loadQuworkPreferredModel(): string {
  const file = join(quworkDataDir(), 'qurwork-model-runtime-cache.json')
  if (!existsSync(file)) return ''
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return String(raw?.model?.defaultModel?.modelId || raw?.defaultModel?.modelId || '')
  } catch {
    return ''
  }
}

/** 状态探测：本地安装 / 登录 / 网关可用性 + 聊天模型清单（带 ctx / vision / efforts）。 */
export async function getQuworkStatus(opts: { probe?: boolean } = {}): Promise<Record<string, any>> {
  const installed = quworkInstalled()
  if (!installed) return { ok: true, installed: false, loggedIn: false, error: '' }
  const session = readQuworkSession()
  if (!session) {
    return { ok: true, installed: true, loggedIn: false, error: '未读到有效的 QuWork 登录凭据（可能未登录或已过期），请打开 QuWork 客户端重新登录。' }
  }
  const base: Record<string, any> = {
    ok: true,
    installed: true,
    loggedIn: true,
    account: session.account || '',
    expiresAt: session.expiresAt || 0,
    error: '',
  }
  if (opts.probe === false) return base
  try {
    const models = await fetchQuworkGatewayModels(session.llmToken)
    const runtime = loadQuworkRuntimeMeta()
    const chat = models.filter((m) => isQuworkChatModel(m.id, m.tags))
    const modelInfo = chat.map((m) => {
      const r = runtime.get(m.id)
      const vision = !!(r?.vision || m.tags.some((x) => /视觉|vision/i.test(x)))
      return {
        id: m.id,
        ctx: r?.ctx || 0,
        vision,
        efforts: r?.efforts || [],
        defaultEffort: r?.defaultEffort || '',
        description: r?.description || '',
      }
    })
    return { ...base, models: chat.map((m) => m.id), modelInfo }
  } catch (e: any) {
    return { ...base, models: [], modelInfo: [], error: `模型网关探测失败：${e?.message || String(e)}` }
  }
}
