/** 模型能力 / 上下文窗口 / 思考强度的前端读取工具。
 *  权威数据来自后端 /api/config 里的 provider.model_meta，
 *  这里的推断规则只是兜底（老配置或后端未返回时用）。
 */
import { computed } from 'vue'
import { state, type ModelMeta, type Provider } from './state'
import { t } from './i18n'

/** 能力标签：短标签直接写人话，别用「图 / 画」这种一个字让人猜的写法 */
export const CAP_INFO = computed<Record<string, { label: string; short: string; hint: string }>>(() => ({
  vision: { label: t('看图'), short: t('看图'), hint: t('能识别图片') },
  image: { label: t('生图'), short: t('生图'), hint: t('能画图（需专用接口）') },
  audio: { label: t('语音'), short: t('语音'), hint: t('能听会说') },
  video: { label: t('视频'), short: t('视频'), hint: t('能生成视频（需专用接口）') },
  reasoning: { label: t('推理'), short: t('推理'), hint: t('先思考再回答') },
  realtime: { label: t('实时'), short: t('实时'), hint: t('实时语音对话') },
}))

/** 列表图例里展示的几项（生图/视频标注「需专用接口」，避免以为聊天能画图） */
export const CAP_LEGEND = ['vision', 'image', 'audio', 'reasoning'] as const

export const CAP_KEYS = Object.keys(CAP_INFO)

/** 模型档位（只做提示，不做能力判定）：轻量模型多步工具调用容易掉链子。
 *  「导入了模型却改不动代码」很多时候不是架构问题，是选了个 chat 向的 flash/mini 模型。 */
export function modelTier(m: string): 'lite' | 'pro' | '' {
  const s = (m || '').toLowerCase()
  if (!s) return ''
  if (/(flash|mini|lite|small|nano|turbo|haiku|air|fast)/.test(s)) return 'lite'
  if (/(pro|max|opus|sonnet|gpt-5|gpt-6|claude-4|qwen3-max|glm-5)/.test(s)) return 'pro'
  return ''
}

export const THINK_INFO: Record<string, { label: string; hint: string }> = {
  auto: { label: '自动', hint: '跟随模型默认行为' },
  off: { label: '关', hint: '不思考，最快出字' },
  low: { label: '轻', hint: '轻量思考' },
  medium: { label: '中', hint: '平衡速度与质量' },
  high: { label: '高', hint: '深度思考，较慢' },
  xhigh: { label: '超高', hint: '极限思考预算，最慢但最深入' },
  persistent: { label: '持续', hint: '全程深度心流：跨轮保持推理链' },
}
// 可拖档位（不含 auto/off/persistent）：滑条只保留 轻/中/高/超高 四档 + ∞ 持续；
// off/auto 仍是合法存储值（旧数据兼容），只是滑条不再提供入口
export const THINK_LEVELS = ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'persistent'] as const
export const THINK_DRAG_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const

const CAP_WORDS: Record<string, string[]> = {
  image: ['dall-e', 'dalle', 'flux', 'seedream', 'imagen', 'kolors', 'midjourney', 'sd3', 'sdxl', 'text2img', 'image-gen', 'cogview', 'wanx'],
  video: ['sora', 'veo', 'kling', 'hailuo', 'runway', 'pika', 'cogvideo'],
  vision: ['-vl', 'vl-', 'vision', '-4v', 'omni', 'gemini', 'gemma', 'claude-3', 'claude-4', 'claude-sonnet', 'claude-opus', 'claude-haiku', 'gpt-4o', 'gpt-5', 'gpt-6', 'step-1o'],
  audio: ['asr', 'whisper', 'transcribe', 'tts', 'speech', '-audio', 'audio-', 'stepaudio'],
  realtime: ['realtime'],
  reasoning: ['-think', 'thinking', 'reasoner', 'deepseek-r', 'qwq', '-r1'],
}

const CAP_BLOCK = ['search', 'ocr', 'remove', 'upscale', 'matting', 'segment', 'caption', 'embed', 'rerank', 'detect', 'parse', 'edit', 'describe']

const CTX_WORDS: [string, number][] = [
  ['gemini', 1_000_000],
  ['-1m', 1_000_000],
  ['claude', 200_000],
  ['gpt-5', 400_000],
  ['gpt-6', 400_000],
  ['gpt-4o', 128_000],
  ['kimi', 256_000],
  ['step-1o', 32_000],
]

function guessCaps(model: string) {
  const low = (model || '').toLowerCase()
  const utility = CAP_BLOCK.some((w) => low.includes(w))
  return CAP_KEYS.filter((k) => {
    if ((k === 'image' || k === 'video') && utility) return false
    return (CAP_WORDS[k] || []).some((w) => low.includes(w))
  })
}

/** 按名字猜窗口；猜不出来返回 0（未知），绝不用 128k 冒充真实上限。
 *  服务端 /api/config 会带权威的 model_meta.ctx 和 ctx_source，这里只是没加载到配置时的兜底。 */
function guessCtx(model: string) {
  const low = (model || '').toLowerCase()
  for (const [k, v] of CTX_WORDS) if (low.includes(k)) return v
  return 0
}

/** 优先用已单独加载的 providers，其次用 /api/config 带回的那份 */
export function allProviders(): Provider[] {
  if (state.providers.length) return state.providers
  const fromCfg = state.cfg.providers
  return Array.isArray(fromCfg) ? (fromCfg as Provider[]) : []
}

export function providerById(id: string): Provider | undefined {
  return allProviders().find((p) => p.id === id)
}

export function modelMeta(providerId: string, model: string): ModelMeta {
  const meta = providerById(providerId)?.model_meta?.[model]
  const inferred = guessCtx(model)
  if (!meta) {
    return { caps: guessCaps(model), ctx: inferred, ctx_source: inferred ? 'inferred' : 'unknown', thinking: 'auto' }
  }
  // 存储里可能只写了 thinking（如 { thinking: 'high' }），缺省字段必须补回推断值，不能直接当 Unknown
  const storedCtx = Number(meta.ctx) || 0
  return {
    ...meta,
    caps: Array.isArray(meta.caps) ? meta.caps : guessCaps(model),
    ctx: storedCtx || inferred,
    ctx_source: storedCtx ? meta.ctx_source || 'manual' : inferred ? 'inferred' : 'unknown',
    thinking: meta.thinking || 'auto',
  }
}

export function activeModel(): { provider: string; model: string } {
  const active = state.cfg.active || {}
  return {
    provider: active.provider || '',
    model: active.model || state.cfg.model || '',
  }
}

export function activeModelMeta(): ModelMeta {
  const { provider, model } = activeModel()
  return modelMeta(provider, model)
}

/** 128000 → 128k，1000000 → 1M */
export function fmtCtx(n: number): string {
  if (!n) return '—'
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0) + 'M'
  if (n >= 1000) return Math.round(n / 1000) + 'k'
  return String(n)
}
