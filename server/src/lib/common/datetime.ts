// 当前时间 / 日期换算工具。给模型一个可靠的“现在”，避免它靠系统消息里的单一时间猜。
export type TimeResult = { ok: boolean; for_model?: string; error?: string; iso?: string; unix?: number }

const TZ_ALIASES: Record<string, string> = {
  beijing: 'Asia/Shanghai', 北京: 'Asia/Shanghai', shanghai: 'Asia/Shanghai', 上海: 'Asia/Shanghai',
  tokyo: 'Asia/Tokyo', 东京: 'Asia/Tokyo', seoul: 'Asia/Seoul', 首尔: 'Asia/Seoul',
  london: 'Europe/London', 伦敦: 'Europe/London', paris: 'Europe/Paris', 巴黎: 'Europe/Paris',
  'new york': 'America/New_York', newyork: 'America/New_York', 纽约: 'America/New_York',
  ny: 'America/New_York', la: 'America/Los_Angeles', 洛杉矶: 'America/Los_Angeles',
  sydney: 'Australia/Sydney', 悉尼: 'Australia/Sydney', dubai: 'Asia/Dubai', 迪拜: 'Asia/Dubai',
  utc: 'UTC', gmt: 'UTC', 伦敦时间: 'Europe/London',
}
const WEEK_CN = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']

function resolveTz(raw: string): string {
  const t = String(raw || '').trim()
  if (!t) return ''
  const low = t.toLowerCase()
  if (TZ_ALIASES[low]) return TZ_ALIASES[low]
  if (TZ_ALIASES[t]) return TZ_ALIASES[t]
  return t // 直接当 IANA 时区名用，有效性交给 Intl 校验
}
function fmtParts(d: Date, tz: string): string {
  try {
    const opt: Intl.DateTimeFormatOptions = {
      timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, weekday: 'long',
    }
    const parts = new Intl.DateTimeFormat('zh-CN', opt).formatToParts(d)
    const g = (k: string) => parts.find((p) => p.type === k)?.value || ''
    return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')} ${g('weekday')}`
  } catch {
    return `${tz}（无效时区）`
  }
}

/** args: { tz?: string, tzs?: string[], at?: string|number } */
export function currentTime(args: Record<string, any> = {}): TimeResult {
  let d = new Date()
  const at = args.at ?? args.timestamp ?? args.ts
  if (at !== undefined && at !== null && at !== '') {
    const n = typeof at === 'number' ? at : Number(at)
    const parsed = Number.isFinite(n) ? new Date(n < 1e11 ? n * 1000 : n) : new Date(String(at))
    if (isNaN(parsed.getTime())) return { ok: false, error: '无法解析指定的时间' }
    d = parsed
  }
  const lines: string[] = []
  const iso = d.toISOString()
  const unix = Math.floor(d.getTime() / 1000)
  lines.push(`当前时间（UTC）：${fmtParts(d, 'UTC')}`)
  lines.push(`北京时间：${fmtParts(d, 'Asia/Shanghai')}`)
  lines.push(`ISO 8601：${iso}`)
  lines.push(`Unix 时间戳（秒）：${unix}`)
  lines.push(`本地系统时区：${Intl.DateTimeFormat().resolvedOptions().timeZone || '未知'} · ${fmtParts(d, '')}`)

  const tzRaw = args.tz || (Array.isArray(args.tzs) ? args.tzs : [])
  const tzs = (Array.isArray(tzRaw) ? tzRaw : [tzRaw]).map(resolveTz).filter(Boolean).slice(0, 8)
  const seen = new Set<string>()
  for (const tz of tzs) {
    if (seen.has(tz) || tz === 'UTC' || tz === 'Asia/Shanghai') continue
    seen.add(tz)
    lines.push(`${tz}：${fmtParts(d, tz)}`)
  }
  // 日期差：给了两个日期就顺便算天数
  if (args.from && args.to) {
    const a = new Date(String(args.from)), b = new Date(String(args.to))
    if (!isNaN(a.getTime()) && !isNaN(b.getTime())) {
      const days = Math.round((b.getTime() - a.getTime()) / 86400000)
      lines.push(`日期差：${args.from} → ${args.to} 相差 ${Math.abs(days)} 天（${days >= 0 ? '后者更晚' : '前者更晚'}）`)
    }
  }
  return { ok: true, for_model: lines.join('\n'), iso, unix }
}
