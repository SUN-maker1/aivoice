// IP 归属查询：ip-api.com 免费公开接口（零 Key，中文，45 次/分钟）。不传 IP 查本机公网 IP。
const FIELDS = 'status,message,country,regionName,city,district,isp,org,as,asname,query,lat,lon,timezone,zip,mobile,proxy'
const cache = new Map<string, { t: number; data: any }>()
const TTL = 6 * 60 * 1000

async function queryIp(ip: string): Promise<any | null> {
  try {
    const url = `http://ip-api.com/json/${encodeURIComponent(ip)}?lang=zh-CN&fields=${FIELDS}`
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) })
    if (!r.ok) return null
    return await r.json()
  } catch { return null }
}
/** 不传 IP 时用多个服务探测本机公网 IP */
async function myPublicIp(): Promise<string | null> {
  for (const url of ['https://api.ipify.org?format=json', 'https://ipinfo.io/ip', 'https://icanhazip.com']) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(6000) })
      if (!r.ok) continue
      const txt = (await r.text()).trim()
      const ip = txt.startsWith('{') ? (JSON.parse(txt).ip || '') : txt
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip
    } catch { /* 试下一个 */ }
  }
  return null
}
const isPrivate = (ip: string): boolean => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|localhost)/i.test(ip)

export type IpResult = { ok: boolean; for_model?: string; error?: string; ip?: string }
export async function ipLookup(args: Record<string, any> = {}): Promise<IpResult> {
  let ip = String(args.ip || args.address || '').trim()
  if (!ip || /^(me|my|本机|自己|当前)$/i.test(ip)) {
    ip = (await myPublicIp()) || ''
    if (!ip) return { ok: false, error: '无法探测本机公网 IP，请明确提供一个 IP 地址。' }
  }
  if (isPrivate(ip)) return { ok: false, error: `${ip} 是内网/本地地址，查不到公网归属信息。` }
  const hit = cache.get(ip)
  if (hit && Date.now() - hit.t < TTL) return { ...hit.data, ok: true }

  const data = await queryIp(ip)
  if (!data || data.status !== 'success') {
    return { ok: false, error: `查不到 IP ${ip} 的归属信息${data?.message ? `（${data.message}）` : ''}。` }
  }
  const lines: string[] = []
  lines.push(`【IP ${data.query || ip} 归属】`)
  lines.push(`位置：${[data.country, data.regionName, data.city, data.district].filter(Boolean).join(' · ') || '未知'}`)
  if (data.zip) lines.push(`邮编：${data.zip}`)
  if (data.lat != null && data.lon != null) lines.push(`经纬度：${data.lat}, ${data.lon}`)
  lines.push(`网络：${[data.isp, data.org].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' / ') || '未知'}`)
  if (data.as || data.asname) lines.push(`ASN：${data.as || ''} ${data.asname || ''}`.trim())
  if (data.timezone) lines.push(`时区：${data.timezone}`)
  const flags = [data.mobile ? '移动网络' : '', data.proxy ? '代理/VPN/数据中心' : ''].filter(Boolean)
  if (flags.length) lines.push(`标记：${flags.join('、')}`)
  lines.push('（数据来源：ip-api.com）')
  const out = { ip: data.query || ip, for_model: lines.join('\n') }
  cache.set(ip, { t: Date.now(), data: out })
  if (cache.size > 60) for (const k of [...cache.keys()].slice(0, 30)) cache.delete(k)
  return { ...out, ok: true }
}
