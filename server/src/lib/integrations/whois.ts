// 域名 Whois：走 RDAP（WHOIS 的现代 JSON 替代，IANA 官方引导）。零 Key。
// 按 TLD 选权威 RDAP 端点；Verisign 管 .com/.net，其他走 IANA bootstrap 或 rdap.org。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36'
const cache = new Map<string, { t: number; data: any }>()
const TTL = 24 * 60 * 60 * 1000

// IANA RDAP bootstrap：TLD → 端点（只列常见，其余动态拉取）
const KNOWN_RDAP: Record<string, string> = {
  com: 'https://rdap.verisign.com/com/v1', net: 'https://rdap.verisign.com/net/v1',
  org: 'https://rdap.publicinterestregistry.org/rdap',
  io: 'https://rdap.nic.io', dev: 'https://www.registry.google/rdap',
  cc: 'https://rdap.nic.cc', tv: 'https://rdap.nic.tv', app: 'https://www.registry.google/rdap',
  xyz: 'https://rdap.nic.xyz', top: 'https://rdap.nic.top', club: 'https://rdap.nic.club',
  info: 'https://rdap.identitydigital.services/rdap', biz: 'https://rdap.nic.biz',
  me: 'https://rdap.nic.me', us: 'https://rdap.nic.us', co: 'https://rdap.nic.co',
  ai: 'https://rdap.nic.ai', cn: 'https://rdap.cnnic.cn',
}
let bootstrap: Record<string, string> | null = null
async function bootstrapEndpoint(tld: string): Promise<string | null> {
  if (KNOWN_RDAP[tld]) return KNOWN_RDAP[tld]!
  if (!bootstrap) {
    try {
      const r = await fetch('https://data.iana.org/rdap/dns.json', { signal: AbortSignal.timeout(7000) })
      if (r.ok) {
        const j: any = await r.json()
        bootstrap = {}
        for (const svc of (j.services || [])) {
          const urls = svc[1]
          for (const t of svc[0]) if (urls?.[0]) bootstrap[t] = String(urls[0]).replace(/\/$/, '')
        }
      }
    } catch { bootstrap = {} }
  }
  return bootstrap?.[tld] || null
}
function eventDate(events: any[], code: string): string {
  const e = events?.find((x) => x.eventAction === code)
  return e?.eventDate ? String(e.eventDate).slice(0, 10) : ''
}
function registrarName(entities: any[]): string {
  for (const e of entities || []) {
    const roles = e.roles || []
    if (!roles.includes('registrar')) continue
    const vcard = e.vcardArray?.[1]
    if (Array.isArray(vcard)) {
      const fn = vcard.find((x: any[]) => x[0] === 'fn')
      if (fn?.[3]) return String(fn[3])
    }
    if (e.handle) return String(e.handle)
  }
  return ''
}

export type WhoisResult = { ok: boolean; for_model?: string; error?: string; domain?: string }
export async function whois(args: Record<string, any> = {}): Promise<WhoisResult> {
  let domain = String(args.domain || args.name || args.q || '').trim().toLowerCase()
  if (!domain) return { ok: false, error: '缺少要查询的 domain（域名）。' }
  domain = domain.replace(/^https?:\/\//, '').split('/')[0]!.split(':')[0]!
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return { ok: false, error: `${domain} 不是有效域名。` }
  const tld = domain.split('.').pop()!
  const hit = cache.get(domain)
  if (hit && Date.now() - hit.t < TTL) return { ...hit.data, ok: true }

  const base = await bootstrapEndpoint(tld)
  if (!base) return { ok: false, error: `暂时没有 ${tld} 域名的 RDAP 查询端点，请换个域名试试。` }
  let data: any = null
  try {
    const r = await fetch(`${base}/domain/${encodeURIComponent(domain)}`, {
      headers: { 'User-Agent': UA, 'Accept': 'application/rdap+json, application/json' },
      signal: AbortSignal.timeout(10000),
    })
    if (r.ok) data = await r.json()
    else if (r.status === 404) return { ok: false, error: `域名 ${domain} 未注册（RDAP 404）。` }
  } catch (e: any) {
    return { ok: false, error: `查询 ${domain} 失败：${e?.message || e}` }
  }
  if (!data) return { ok: false, error: `查询 ${domain} 失败，请稍后重试。` }

  const lines: string[] = []
  lines.push(`【域名 ${data.ldhName || domain} 注册信息】`)
  const registered = eventDate(data.events, 'registration')
  const expires = eventDate(data.events, 'expiration')
  const updated = eventDate(data.events, 'last changed')
  if (registered) lines.push(`注册日期：${registered}`)
  if (expires) lines.push(`到期日期：${expires}`)
  if (updated) lines.push(`最后更新：${updated}`)
  const reg = registrarName(data.entities)
  if (reg) lines.push(`注册商：${reg}`)
  if (data.status?.length) lines.push(`状态：${data.status.join('、')}`)
  const ns = (data.nameservers || []).map((n: any) => n.ldhName).filter(Boolean)
  if (ns.length) lines.push(`域名服务器：${ns.join('、')}`)
  lines.push('（数据来源：RDAP，注册人个人信息通常已按隐私政策隐藏）')
  const out = { domain: data.ldhName || domain, for_model: lines.join('\n') }
  cache.set(domain, { t: Date.now(), data: out })
  if (cache.size > 60) for (const k of [...cache.keys()].slice(0, 30)) cache.delete(k)
  return { ...out, ok: true }
}
