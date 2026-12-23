// 翻译：MyMemory 免费公开接口（零 Key）。单次上限 500 字符，长文本按句切分后分段翻译再拼接。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36'
const API = 'https://api.mymemory.translated.net/get'
const SEG_LIMIT = 460 // 留余量，低于 500 硬上限

// 语言名 → MyMemory langpair 代码
const LANGS: Record<string, string> = {
  中文: 'zh-CN', 简体中文: 'zh-CN', 中文简体: 'zh-CN', 汉语: 'zh-CN', 普通话: 'zh-CN',
  英文: 'en', 英语: 'en', 英语语: 'en', 日文: 'ja', 日语: 'ja', 韩文: 'ko', 韩语: 'ko',
  法文: 'fr', 法语: 'fr', 德文: 'de', 德语: 'de', 西班牙文: 'es', 西班牙语: 'es',
  俄文: 'ru', 俄语: 'ru', 葡萄牙文: 'pt', 葡萄牙语: 'pt', 意大利文: 'it', 意大利语: 'it',
  阿拉伯文: 'ar', 阿拉伯语: 'ar', 泰文: 'th', 泰语: 'th', 越南文: 'vi', 越南语: 'vi',
  繁体中文: 'zh-TW', 繁体: 'zh-TW', 粤语: 'zh-TW',
}
const normLang = (raw: string): string => {
  const t = String(raw || '').trim().toLowerCase()
  if (!t) return ''
  if (LANGS[raw]) return LANGS[raw]!
  if (LANGS[t]) return LANGS[t]!
  // 已是代码：zh / zh-cn / en / en-us / auto 等
  if (/^[a-z]{2,3}([-_][a-z0-9]{2,4})?$/i.test(t)) return t.replace('_', '-')
  return ''
}
/** 从文本粗略判断源语言（中文/日文/韩文/英文），用于 auto 检测 */
function detectLang(text: string): string {
  const s = String(text || '')
  if (/[\u3040-\u30ff]/.test(s)) return 'ja'
  if (/[\uac00-\ud7af]/.test(s)) return 'ko'
  if (/[\u4e00-\u9fff]/.test(s)) return 'zh-CN'
  return 'en'
}
/** 把长文本切成 <=SEG_LIMIT 的片段，优先在句末/换行处切，保证每段都达标 */
function splitText(text: string): string[] {
  if (text.length <= SEG_LIMIT) return [text]
  // 候选切点：句末标点与换行（保留标点在段内）
  const units = text.match(/[^。！？.!?；;\n]*[。！？.!?；;\n]?/g)?.filter(Boolean) || [text]
  const parts: string[] = []
  let buf = ''
  for (const unit of units) {
    if (unit.length > SEG_LIMIT) { // 单个超长句：按逗号或硬切
      if (buf) { parts.push(buf); buf = '' }
      let rest = unit
      while (rest.length > SEG_LIMIT) {
        let cut = rest.lastIndexOf('，', SEG_LIMIT)
        if (cut < SEG_LIMIT * 0.5) cut = rest.lastIndexOf(',', SEG_LIMIT)
        if (cut < SEG_LIMIT * 0.5) cut = SEG_LIMIT
        parts.push(rest.slice(0, cut))
        rest = rest.slice(cut)
      }
      buf = rest
      continue
    }
    if (buf.length + unit.length > SEG_LIMIT) { parts.push(buf); buf = '' }
    buf += unit
  }
  if (buf) parts.push(buf)
  return parts
}

async function translateSeg(text: string, from: string, to: string): Promise<string | null> {
  try {
    const url = `${API}?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(from)}|${encodeURIComponent(to)}`
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) })
    if (!r.ok) return null
    const j: any = await r.json()
    const out = j?.responseData?.translatedText
    if (typeof out !== 'string' || /QUERY LENGTH LIMIT|INVALID|QUERY TRANSLATION LIMIT/i.test(out)) return null
    // MyMemory 有时把 HTML 实体原样返回
    return out.replace(/&(?:amp|lt|gt|quot|#39);/g, (m: string) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" } as Record<string, string>)[m] || m)
  } catch { return null }
}

export type TranslateResult = { ok: boolean; for_model?: string; error?: string; from?: string; to?: string }
/** args: { text, from?, to? } —— from/to 传 'auto' 或省略则自动检测 */
export async function translate(args: Record<string, any> = {}): Promise<TranslateResult> {
  const text = String(args.text || args.q || '').trim()
  if (!text) return { ok: false, error: '缺少要翻译的 text。' }
  if (text.length > 6000) return { ok: false, error: '文本过长（上限 6000 字符），请分段翻译。' }
  let to = normLang(String(args.to || args.target || ''))
  if (!to) to = /[\u4e00-\u9fff]/.test(text) ? 'en' : 'zh-CN' // 中文→英，其他→中
  let fromRaw = String(args.from || args.source || '').trim()
  let from = fromRaw && !/^(auto|自动)$/i.test(fromRaw) ? normLang(fromRaw) : ''
  if (!from) from = detectLang(text) === 'zh-CN' && to.startsWith('zh') ? 'en' : detectLang(text)
  if (from === to) return { ok: false, error: `源语言和目标语言相同（${to}），无需翻译。` }

  const segments = splitText(text)
  // MyMemory 免费接口对并发敏感，必须串行；每段之间留 350ms 避免限流
  const results: Array<string | null> = []
  for (let i = 0; i < segments.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 350))
    let out = await translateSeg(segments[i]!, from, to)
    if (out === null) { await new Promise((r) => setTimeout(r, 600)); out = await translateSeg(segments[i]!, from, to) }
    results.push(out)
  }
  if (results.every((r) => r === null)) return { ok: false, error: '翻译服务暂时不可用，请稍后再试，或让我直接翻译（质量可能略低）。' }
  const translated = results.map((r, i) => r ?? segments[i]).join('\n')
  return { ok: true, from, to, for_model: `【${from} → ${to} 翻译】\n${translated}` }
}
