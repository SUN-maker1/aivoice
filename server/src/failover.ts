// 多运营商抽象层（main.py:618-810 + 7775-7823 对齐）：failover + 冷却 + 坏模型黑名单 + RPM 闸门。
// 这层是「接什么烂 API 都能跑」的护城河：上游故障/限流/额度耗尽/模型下架都有对应的记忆与避让。
import type { Cfg } from './config.js'

export const FAILOVER_MAX_PER_TURN = 2 // 一轮最多换 2 家备用（防连环降级烧 token）
export const FAILOVER_COOLDOWN_S = 600 // 5xx/超时/鉴权失败：上游故障通常是持续性的
export const RATE_LIMIT_COOLDOWN_S = 60 // 429 限流是瞬时的
export const QUOTA_COOLDOWN_S = 1800 // 余额耗尽：原地重试无意义

const _failoverCooldown = new Map<string, [number, number]>() // provider_id -> [失败时间戳, 冷却秒数]
const _modelBroken = new Map<string, number>() // "pid|model" -> 标记时间戳
const MODEL_BROKEN_TTL_S = 30 * 60 // 404 可能来自上游临时路由/未上架完成，30 分钟后允许重试

const QUOTA_ERR_RE =
  /exceeded_current_quota_error|insufficient_quota|quota_exceeded|credit balance|balance is running low|insufficient[ _-]?balance|wallet[ _-]?balance[ _-]?insufficient|insufficient[ _-]?user(?:[ _-]?balance)?|free[ _-]?usage[ _-]?limit|freeusagelimiterror|预扣费|钱包余额|余额不足|额度不足|额度已用尽|欠费/i

/**
 * 区分「额度耗尽」与「瞬时限流」：有些上游余额不足也返回 429。
 * 注意七牛云/conatus 这类中转站常在 200 的 SSE 正文里塞 error 对象
 * （code=insufficient_user_balance，message 含「预扣费额度失败…wallet balance insufficient」），
 * 此时 HTTP status 可能是 200/400，不能只靠状态码判断——正文命中额度特征就算额度耗尽。
 */
export function isQuotaExhausted(status: number, detail: string): boolean {
  if (status === 402) return true
  // 正文命中额度特征即判定为额度耗尽（七牛云等在 200/400/429 的正文里塞 error 对象）
  return !!QUOTA_ERR_RE.test(detail || '')
}

export function failoverMark(provId: string, secs = FAILOVER_COOLDOWN_S): void {
  if (provId) _failoverCooldown.set(String(provId), [Date.now() / 1000, secs])
}

export function markModelBroken(provId: string, model: string): void {
  if (!provId || !model) return
  _modelBroken.set(`${provId}|${model}`, Date.now() / 1000)
  if (_modelBroken.size > 500) {
    const now = Date.now() / 1000
    for (const [k, ts] of _modelBroken) if (now - ts > MODEL_BROKEN_TTL_S) _modelBroken.delete(k)
  }
}

export function modelIsBroken(provId: string, model: string): boolean {
  const key = `${provId || ''}|${model || ''}`
  const ts = _modelBroken.get(key)
  if (ts == null) return false
  if (Date.now() / 1000 - ts > MODEL_BROKEN_TTL_S) { _modelBroken.delete(key); return false }
  return true
}

export function failoverBanned(provId: string): boolean {
  const rec = _failoverCooldown.get(String(provId))
  if (!rec) return false
  const [ts, secs] = rec
  return Date.now() / 1000 - ts < secs
}

// —— 降级模型挑选（_failover_model_score / _pick_failover_model 对齐）——
const FAST_HINTS: Array<[string, number]> = [['highspeed', 45], ['flash-lite', 42], ['lite', 35], ['turbo', 35], ['mini', 30], ['flash', 28]]
const SLOW_HINTS: Array<[string, number]> = [['-preview', 35], ['k3', 25], ['reasoner', 30], ['-pro', 15], ['thinking', 20]]
// 出现这些词的模型多半是检索/识别/编辑/非文本对话类模型，不能当降级目标
const CAP_BLOCK = [
  'search', 'ocr', 'remove', 'upscale', 'matting', 'segment', 'caption', 'embed', 'rerank', 'moderation', 'detect', 'parse', 'edit', 'describe',
  'realtime', 'tts', 'asr', 'audio', 'speech', 'voice', 'image-gen', 'text2img', 'imagegen', 'dall-e', 'flux', 'seedream', 'imagen', 'lyria',
  'sora', 'veo', 'kling', 'video-gen', 'cogvideo', ':batch', ':tee', 'batch-only', 'guard', 'intent-detect',
]
const NON_CHAT_SUFFIX_RE = /(?:-image|-image-highspeed|tts-next|-tts|-asr|embeddings?)(?:$|[:@])/i

/** 判断是否为不适合做主对话自动降级的专用/非同步对话模型 */
export function isNonChatFailoverModel(model: string): boolean {
  const low = String(model || '').toLowerCase()
  if (!low) return true
  return CAP_BLOCK.some((w) => low.includes(w)) || NON_CHAT_SUFFIX_RE.test(low)
}

export function failoverModelScore(m: string, prov: Cfg, cfg?: Cfg | null): number {
  if (!m) return -9999
  const routing = (cfg || {}).routing || {}
  const prefer = ((routing.failover_prefer || []) as any[]).map((x) => String(x).toLowerCase()).filter(Boolean)
  // 只读当前模型的 thinking，绝不调 providerModelMeta(prov) 重建全运营商模型表（否则 N 个模型算分退化为 O(N²)，单次候选排序 ~820ms）
  const storedThinking = String((prov.model_meta?.[m] || {}).thinking || '')
  const low = m.toLowerCase()
  let score = 0
  prefer.forEach((p, idx) => {
    if (low.includes(p)) score += 1000 - idx
  })
  for (const [k, w] of FAST_HINTS) {
    if (low.includes(k)) {
      score += w
      break
    }
  }
  for (const [k, w] of SLOW_HINTS) {
    if (low.includes(k)) score -= w
  }
  if (storedThinking === 'high') score -= 20
  return score
}

export function pickFailoverModel(prov: Cfg, want = '', cfg?: Cfg | null): string {
  const models = (prov.models || []).map(String).filter(Boolean)
  if (!models.length) return ''
  const routing = (cfg || {}).routing || {}
  const exclude = ((routing.failover_exclude || []) as any[]).map((x) => String(x).toLowerCase()).filter(Boolean)
  const usable = models.filter((m: string) => !isNonChatFailoverModel(m))
  if (!usable.length) return ''
  let pool = usable.filter((m: string) => !exclude.some((x) => m.toLowerCase().includes(x)))
  if (!pool.length) pool = usable
  const pid = String(prov.id || '')
  // 同名优先，但先排除已确认下架（404）的坏模型
  if (want && models.includes(want) && !modelIsBroken(pid, want)) return want
  const alive = pool.filter((m: string) => !modelIsBroken(pid, m))
  if (!alive.length) return ''
  let best = ''
  let bestScore = -Infinity
  for (const m of alive) {
    const s = failoverModelScore(m, prov, cfg)
    if (!best || s > bestScore) { best = m; bestScore = s }
  }
  return best
}

/** 备用运营商候选：排除首发、tried、冷却中、无模型的（main.py:8831-8841 对齐）；候选模型与分数先预计算一次再排序 */
export function failoverCandidates(cfg: Cfg, tried: Set<string>): Cfg[] {
  const scored: Array<{ p: Cfg; score: number }> = (cfg.providers || [])
    .filter((p: Cfg) => !tried.has(String(p.id)) && (p.models || []).length && !failoverBanned(String(p.id || '')))
    .map((p: Cfg) => ({ p, score: failoverModelScore(pickFailoverModel(p, '', cfg), p, cfg) }))
  scored.sort((a, b) => b.score - a.score)
  return scored.map((x) => x.p)
}

// —— 同运营商限流闸门（60 秒滑动窗口，_await_provider_slot 对齐）——
const DEFAULT_PROVIDER_RPM = 60.0
const PROVIDER_RPM_BY_KEY: Array<[string, number]> = [
  ['kimi', 3.0], ['moonshot', 3.0],
  // AMD OneClick 免费通道实测硬限 4 RPM（超限返回 retry in ~55s），提前排队避免白撞 429
  ['amd', 4.0], ['radeon', 4.0], ['oneclick', 4.0],
]
const MAX_QUEUE_WAIT_S = 20.0
const _providerReqs = new Map<string, number[]>()

export function providerRpm(prov: Cfg): number {
  const explicit = Number(prov?.rpm)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  const hay = `${prov?.id || ''} ${prov?.name || ''} ${prov?.base_url || ''}`.toLowerCase()
  for (const [k, rpm] of PROVIDER_RPM_BY_KEY) {
    if (hay.includes(k)) return rpm
  }
  return DEFAULT_PROVIDER_RPM
}

export function providerReqKey(prov: Cfg | null | undefined, model = ''): string {
  const base = String(prov?.id || prov?.name || 'default')
  // 运营商限流几乎总是按模型计（同一家 deepseek 满员不影响 qwen）——按模型分窗，容量不再互相挤占
  const m = String(model || '').trim()
  return m ? `${base}|${m}` : base
}

/** 非阻塞查询当前窗口还需等待多少秒才有空位（0 = 有空位）；供 CU 后台判定决定是否跳过本次模型调用 */
export function providerSlotWait(provId: string, rpm: number): number {
  const now = Date.now() / 1000
  const win = (_providerReqs.get(provId) || []).filter((t) => now - t < 60)
  if (win.length < rpm) return 0
  return Math.max(0, 60 - (now - win[0]!))
}

/** 登记一次已发出的运营商请求（供 cuDecide / 视觉定位等直连 llmOnce 的 CU 辅助调用共享同一 RPM 窗口） */
export function registerProviderRequest(provId: string): void {
  if (!provId) return
  const now = Date.now() / 1000
  const win = (_providerReqs.get(provId) || []).filter((t) => now - t < 60)
  win.push(now)
  _providerReqs.set(provId, win)
}

/** 等一个请求窗口位；返回排队秒数（>0.5 时调用方应发 rate_limited 事件）。窗口满且等待超 20s 直接放行（撞 429 由 failover 兜底） */
export async function awaitProviderSlot(provId: string, rpm: number, shouldAbort?: () => boolean): Promise<number> {
  const startMs = Date.now()
  const maxQueueMs = MAX_QUEUE_WAIT_S * 1000
  const cap = Math.max(1, Number(rpm) || DEFAULT_PROVIDER_RPM)
  while (true) {
    const now = Date.now() / 1000
    const elapsedMs = Date.now() - startMs
    if (shouldAbort?.()) return Number((elapsedMs / 1000).toFixed(2))
    const win = (_providerReqs.get(provId) || []).filter((t) => now - t < 60)
    if (win.length < cap) {
      // 检查与占位在同一同步 tick 完成，并发调用不会同时看到空位后一起放行
      win.push(now)
      _providerReqs.set(provId, win)
      return Number((elapsedMs / 1000).toFixed(2))
    }
    const untilFreeMs = Math.max(0, (win[0]! + 60 - now) * 1000)
    // 保留原契约：下一个空位本身要排 >20s 时立即放行（返回 0 不触发假限流等待事件），撞 429 由上层 Retry-After 兜底；
    // 累计排队满 20s 同样放行。只有 <20s 内能腾出位时才睡一小段再复核（避免并发惊群同时挤占同一空位）。
    if (untilFreeMs > maxQueueMs || elapsedMs >= maxQueueMs) {
      win.push(now)
      _providerReqs.set(provId, win)
      return 0
    }
    const sleepMs = Math.min(150, Math.max(20, untilFreeMs + 20), maxQueueMs - elapsedMs)
    await new Promise((r) => setTimeout(r, sleepMs))
  }
}
