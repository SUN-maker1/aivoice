// 行情聚合：一句话查股票/指数/汇率。新浪财经（GBK）+ open.er-api 汇率，零 Key。
// 统一识别意图：A股/港股/美股/指数 → 新浪；币种对 → 汇率接口。
import { decodeBufferAuto } from '../common/textdecode.js'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36'
const cache = new Map<string, { t: number; data: any }>()
const TTL = 60 * 1000 // 行情 1 分钟缓存

// 热门标的中文名 → 新浪代码
const NAME_MAP: Record<string, string> = {
  茅台: 'sh600519', 贵州茅台: 'sh600519', 五粮液: 'sh000858', 宁德时代: 'sz300750',
  比亚迪: 'sz002594', 隆基绿能: 'sh601012', 招商银行: 'sh600036', 中国平安: 'sh601318',
  工商银行: 'sh601398', 中国石油: 'sh601857', 中芯国际: 'sh688981', 海康威视: 'sz002415',
  格力电器: 'sz000651', 美的集团: 'sz000333', 伊利股份: 'sh600887', 中信证券: 'sh600030',
  腾讯: 'rt_hk00700', 腾讯控股: 'rt_hk00700', 阿里巴巴: 'rt_hk09988', 阿里: 'rt_hk09988',
  小米: 'rt_hk01810', 小米集团: 'rt_hk01810', 美团: 'rt_hk03690', 京东: 'rt_hk09618',
  苹果: 'gb_aapl', 苹果公司: 'gb_aapl', 特斯拉: 'gb_tsla', 英伟达: 'gb_nvda', 微软: 'gb_msft',
  谷歌: 'gb_goog', 亚马逊: 'gb_amzn', Meta: 'gb_meta', 脸书: 'gb_meta', 奈飞: 'gb_nflx',
  上证指数: 'sh000001', 深证成指: 'sz399001', 创业板指: 'sz399006', 沪深300: 'sh000300',
  恒生指数: 'rt_hkHSI', 纳斯达克: 'gb_ixic', 道琼斯: 'gb_dji', 标普500: 'gb_inx',
}
// A股名称兜底：按新浪代码反查常用名（少量），其余用代码本身
const CODE_NAME: Record<string, string> = {
  sh600519: '贵州茅台', sh000001: '上证指数', sz399001: '深证成指', sz399006: '创业板指',
  sh000300: '沪深300', rt_hk00700: '腾讯控股', rt_hkHSI: '恒生指数', gb_aapl: '苹果',
  gb_tsla: '特斯拉', gb_nvda: '英伟达', gb_ixic: '纳斯达克', gb_dji: '道琼斯', gb_inx: '标普500',
}
const CURRENCY: Record<string, string> = {
  美元: 'USD', 人民币: 'CNY', 元: 'CNY', 欧元: 'EUR', 日元: 'JPY', 英镑: 'GBP',
  港币: 'HKD', 港元: 'HKD', 韩元: 'KRW', 澳元: 'AUD', 加元: 'CAD', 新加坡元: 'SGD',
}
const currencyCode = (s: string): string => {
  const t = s.trim().toUpperCase()
  if (CURRENCY[s]) return CURRENCY[s]!
  if (/^[A-Z]{3}$/.test(t)) return t
  return ''
}

/** 从 query 里识别标的代码或汇率对 */
function resolveSymbol(query: string): { kind: 'stock' | 'fx'; code?: string; from?: string; to?: string; label: string } | null {
  const q = String(query || '').trim()
  // 明确的交易所代码
  const codeMatch = q.match(/\b(sh|sz|rt_hk|gb)[0-9a-zA-Z]+\b/i)
  if (codeMatch) return { kind: 'stock', code: codeMatch[0].toLowerCase(), label: codeMatch[0].toUpperCase() }
  // 中文名映射（取最长匹配）
  for (const name of Object.keys(NAME_MAP).sort((a, b) => b.length - a.length)) {
    if (q.includes(name)) return { kind: 'stock', code: NAME_MAP[name], label: name }
  }
  // 汇率对：X兑Y / X换Y / X→Y / X等于多少Y / X值多少Y
  const fx = q.match(/([\u4e00-\u9fffA-Za-z]{2,6})\s*(?:兑|换|换成|对|→|汇率|等于多少|值多少|是多少|换多少)\s*([\u4e00-\u9fffA-Za-z]{2,6})/)
  if (fx) {
    const from = currencyCode(fx[1]!), to = currencyCode(fx[2]!)
    if (from && to) return { kind: 'fx', from, to, label: `${fx[1]}兑${fx[2]}` }
  }
  // "1美元等于多少人民币"：数字开头的句式
  const fx2 = q.match(/^\d*\.?\d*\s*([\u4e00-\u9fffA-Za-z]{2,6})\s*(?:等于多少|是多少|换多少|值多少)\s*([\u4e00-\u9fffA-Za-z]{2,6})/)
  if (fx2) {
    const from = currencyCode(fx2[1]!), to = currencyCode(fx2[2]!)
    if (from && to) return { kind: 'fx', from, to, label: `${fx2[1]}兑${fx2[2]}` }
  }
  // "美元 人民币" 空格分隔
  const two = q.match(/([\u4e00-\u9fff]{2,6})\s+([\u4e00-\u9fff]{2,6})/)
  if (two) {
    const from = currencyCode(two[1]!), to = currencyCode(two[2]!)
    if (from && to) return { kind: 'fx', from, to, label: `${two[1]}兑${two[2]}` }
  }
  // 单独币种 → 兑人民币
  const c = currencyCode(q.replace(/汇率|多少钱|现在|今天|多少/g, '').trim())
  if (c && c !== 'CNY') return { kind: 'fx', from: c, to: 'CNY', label: `${c}兑人民币` }
  return null
}

async function fetchSina(code: string): Promise<string | null> {
  try {
    const r = await fetch(`https://hq.sinajs.cn/list=${code}`, {
      headers: { 'User-Agent': UA, 'Referer': 'https://finance.sina.com.cn' },
      signal: AbortSignal.timeout(7000),
    })
    const buf = Buffer.from(await r.arrayBuffer())
    return decodeBufferAuto(buf)
  } catch { return null }
}
const num = (v: string | undefined): number => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const signText = (pct: number): string => pct > 0 ? '涨' : pct < 0 ? '跌' : '平'

function parseStock(code: string, raw: string, label: string): string | null {
  const m = raw.match(/="([^"]*)"/)
  if (!m || !m[1]) return null
  const f = m[1].split(',')
  const name = CODE_NAME[code] || label
  const lines: string[] = []
  if (code.startsWith('gb')) {
    // 美股: 名称,现价,涨跌幅,时间,涨跌额,昨收? ...
    const price = num(f[1]), pct = num(f[2]), chg = num(f[4]), time = f[3] || ''
    if (!price) return null
    lines.push(`【${name} ${code.slice(3).toUpperCase()}】`)
    lines.push(`现价 ${price} 美元 · ${signText(pct)} ${Math.abs(pct).toFixed(2)}%（${chg >= 0 ? '+' : ''}${chg}）`)
    if (time) lines.push(`时间：${time}`)
  } else if (code.startsWith('rt_hk')) {
    // 港股: 英文名,中文名,今开,昨收,最高,最低,现价,涨跌额,涨跌幅,...
    const cname = f[1] || name, price = num(f[6]), chg = num(f[7]), pct = num(f[8])
    if (!price) return null
    lines.push(`【${cname} ${code.slice(5).toUpperCase()}】`)
    lines.push(`现价 ${price} 港元 · ${signText(pct)} ${Math.abs(pct).toFixed(2)}%（${chg >= 0 ? '+' : ''}${chg}）`)
  } else {
    // A股/指数: 名,今开,昨收,现价,最高,最低,...,成交量,成交额  (指数的现价字段位置不同)
    const cname = f[0] || name, prev = num(f[2]), price = num(f[3]), high = num(f[4]), low = num(f[5])
    const isIndex = /^(sh000|sz399)/.test(code)
    const cur = isIndex ? num(f[3]) : price // 指数：f[3] 是现价
    if (!cur) return null
    const chg = cur - prev
    const pct = prev ? chg / prev * 100 : 0
    lines.push(`【${cname} ${code.toUpperCase()}】`)
    lines.push(`现价 ${cur.toFixed(2)} · ${signText(pct)} ${Math.abs(pct).toFixed(2)}%（${chg >= 0 ? '+' : ''}${chg.toFixed(2)}）`)
    if (high && low) lines.push(`今开 ${num(f[1]).toFixed(2)} · 最高 ${high.toFixed(2)} · 最低 ${low.toFixed(2)} · 昨收 ${prev.toFixed(2)}`)
  }
  lines.push('（数据来源：新浪财经，可能延迟，仅供参考）')
  return lines.join('\n')
}

async function fetchFx(from: string, to: string): Promise<string | null> {
  try {
    const r = await fetch(`https://open.er-api.com/v6/latest/${from}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) })
    if (!r.ok) return null
    const j: any = await r.json()
    const rate = j?.rates?.[to]
    if (typeof rate !== 'number') return null
    const time = j.time_last_update_utc || ''
    return `【汇率 ${from} → ${to}】\n1 ${from} = ${rate.toFixed(4)} ${to}\n反向：1 ${to} = ${(1 / rate).toFixed(4)} ${from}${time ? `\n更新：${time}` : ''}\n（数据来源：ExchangeRate-API）`
  } catch { return null }
}

export type MarketResult = { ok: boolean; for_model?: string; error?: string; kind?: string }
export async function market(args: Record<string, any> = {}): Promise<MarketResult> {
  const query = String(args.query || args.symbol || args.q || '').trim()
  const explicitCode = String(args.code || '').trim()
  if (!query && !explicitCode) return { ok: false, error: '缺少要查询的内容（如「茅台股价」「美元兑人民币」或股票代码）。' }
  const resolved = explicitCode
    ? { kind: 'stock' as const, code: explicitCode, label: explicitCode.toUpperCase() }
    : resolveSymbol(query)
  if (!resolved) return { ok: false, error: `没识别出「${query}」是股票还是汇率。请说清股票名/代码（如 茅台、sh600519、AAPL）或币种对（如 美元兑人民币）。` }

  const key = resolved.kind === 'stock' ? `stk:${resolved.code}` : `fx:${resolved.from}-${resolved.to}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.t < TTL) return { ...hit.data, ok: true }

  let data: string | null = null
  if (resolved.kind === 'stock') data = parseStock(resolved.code!, (await fetchSina(resolved.code!)) || '', resolved.label)
  else data = await fetchFx(resolved.from!, resolved.to!)
  if (!data) return { ok: false, error: `暂时取不到「${resolved.label}」的行情，请检查代码/币种是否正确，或稍后再试。` }
  const out = { for_model: data, kind: resolved.kind }
  cache.set(key, { t: Date.now(), data: out })
  if (cache.size > 60) for (const k of [...cache.keys()].slice(0, 30)) cache.delete(k)
  return { ...out, ok: true }
}
