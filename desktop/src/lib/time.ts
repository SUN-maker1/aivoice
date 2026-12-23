/** 消息时间戳显示：同一天只显示时间，跨天显示日期分隔 */
import { t, lang } from './i18n'

function startOfDay(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function dayKey(ts?: number): string {
  if (!ts) return ''
  return String(startOfDay(ts))
}

export function dayLabel(ts: number): string {
  const today = startOfDay(Date.now())
  const day = startOfDay(ts)
  const diff = Math.round((today - day) / 86400000)
  if (diff === 0) return t('今天')
  if (diff === 1) return t('昨天')
  const d = new Date(ts)
  if (lang.value === 'en') {
    const isThisYear = d.getFullYear() === new Date().getFullYear()
    const opts: Intl.DateTimeFormatOptions = isThisYear
      ? { month: 'short', day: 'numeric' }
      : { year: 'numeric', month: 'short', day: 'numeric' }
    return d.toLocaleDateString('en-US', opts)
  }
  const week = [t('周日'), t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六')][d.getDay()]
  const isThisYear = d.getFullYear() === new Date().getFullYear()
  // 一周内的近期消息只显示月日和星期；更早的补上年份
  if (isThisYear && diff < 7) return `${d.getMonth() + 1}月${d.getDate()}日 ${week}`
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

export function timeLabel(ts?: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/** 该条是否要显示日期分隔（第一条，或与上一条不同天） */
export function needsDivider(messages: { ts?: number }[], i: number): boolean {
  const cur = messages[i]?.ts
  if (!cur) return false
  const prev = i > 0 ? messages[i - 1]?.ts : undefined
  return !prev || dayKey(prev) !== dayKey(cur)
}
