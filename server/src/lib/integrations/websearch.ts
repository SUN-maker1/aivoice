// 轻量联网检索（对齐 ios/websearch.py）：Bing RSS + 科技新闻 RSS，零 API Key。
// 用 Node 全局 fetch 替代 httpx；XML 用正则解析（无 DOM 依赖）。
// agent_search 统一入口：在此之上融合 GitHub / 维基 / ArXiv 等扩展来源。
import { githubSearch, wikiSearch, arxivSearch, wantsGithub, wantsArxiv, wantsWiki } from './searchSources.js'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
const HEADERS: Record<string, string> = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
}
const FEEDS: [string, string][] = [
  ['IT之家', 'https://www.ithome.com/rss/'],
  ['cnBeta', 'https://rss.cnbeta.com.tw/'],
  ['爱范儿', 'https://www.ifanr.com/feed'],
  ['少数派', 'https://sspai.com/feed'],
]
const NEWS_HINTS = ['新闻', '热点', '大事', '发生了什么', '头条', '动态', '快讯', '发布会', '新品', '财报', '业绩', '融资', '销量', '官宣', '今天', '今日', '最近', 'latest news', 'headline']
const JUNK_HOSTS = ['toutiao.com', 'rili.com.cn', 'yyxw.com', 'tthuangli.com', 'hao123.com', 'so.com', 'baidu.com/s?', 'bing.com', 'sogou.com', '163.com/', 'sina.com.cn/']
const MAX_SOURCES = 3
const CACHE_TTL = 90
const WS_RE = /\s+/g
const TAG_RE = /<[^>]+>/g
const NOISE_RE = /<(script|style|noscript|svg|header|footer|nav|aside|form|iframe)[^>]*>[\s\S]*?<\/\1>/gi
const BLOCK_RE = /<\/?(p|div|br|li|h[1-6]|tr|section|article)[^>]*>/gi
const TAIL_PARTICLES = /(?:是|的|了|呢|吗|吧|啊|呀|嘛|哦|么|看|说|讲)+$/
const SUFFIX_RE = /(最新|最近|今天|今日|现在|目前|财报|业绩|数据|新闻|消息|股价|价格|情况|发布|销量|融资|什么时候|啥时候|何时|多久|是什么|是多少|多少钱|多高|多大|怎么样|有哪些|什么|如何|多少|上市|近况|现状|动态|进展)+$/
const TIME_WORDS = ['今天', '今日', '现在', '目前', '最新', '最近', '近期', '刚刚', '本周', '这周', '上周', '昨天', '明天', '后天', '今年', '本月', '上月', '实时', '当前', '新闻', '热点', '股价', '汇率', '天气', '比分', '发布', '上市', '价格', '多少钱', '涨', '跌', '近况', '现状', '动态', '动向', '进展', '最新消息', '怎么了', '发生什么', '官宣', '当选', '上任', '辞职', '去世', '婚', '离婚', '判', '被捕', '访华', '访美']
const EN_WORDS = ['today', 'now', 'latest', 'current', 'news', 'price', 'weather', 'release']
const NO_SEARCH_RE = /(写个|写一个|帮我写|生成一段|写代码|代码|函数|脚本|报错|异常|debug|算法|排序|正则|翻译|润色|改写|续写|作文|笑话|谜语|诗|歌词|数学|计算一下|求导|积分|怎么实现|如何实现|原理是什么|解释一下|是什么意思)/
const MAYBE_SEARCH_RE = /(近况|现状|最新动态|最近怎样|现在怎样|怎么样|怎样|值得|推荐|评测|对比|哪家|哪个|哪款|新品|新款)/
const SMALLTALK_RE = /^(你好|您好|hi|hello|hey|在吗|在不在|谢谢|多谢|谢了|好的|好|ok|okay|嗯|哦|哈+|测试|test|你是谁|你能做什么|介绍一下你自己)[\s!！。.?？~]*$/i
const TRUST_HOSTS: [string, number][] = [['baike.baidu.com', 2], ['wikipedia.org', 2], ['nvidia.cn', 2], ['ithome.com', 2], ['cnbeta.com.tw', 2], ['ifanr.com', 1.5], ['sspai.com', 1.5], ['zhihu.com', 1], ['gov.cn', 2]]

type Hit = { title: string; url: string; snippet: string; date: string; from: string; _score?: number }
const cache = new Map<string, { t: number; data: any }>()

const clean = (text: string): string => {
  let t = String(text || '').replace(TAG_RE, ' ')
  t = t.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (m) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' } as Record<string, string>)[m] || m)
  return t.replace(WS_RE, ' ').trim()
}
function dateOf(raw: string): string {
  if (!raw) return ''
  const s = String(raw).trim()
  const iso = s.match(/(\d{4})-(\d{2})-(\d{2})/)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
  const m = s.replace(/^周[一二三四五六日天][,，]?\s*/, '').match(/(\d{1,2})\s+([A-Za-z]+|\d{1,2}月)\s+(\d{4})/)
  if (m) {
    const months: Record<string, number> = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 }
    const rm = m[2] || ''
    const mon = rm.endsWith('月') ? parseInt(rm) : (months[rm.slice(0, 3)] || 0)
    if (mon) return `${m[3]}-${String(mon).padStart(2, '0')}-${String(parseInt(m[1] || '0')).padStart(2, '0')}`
  }
  return s.slice(0, 16)
}
export function stripFiller(q: string): string {
  let s = String(q || '').replace(/[？?！!。，,、]+/g, ' ')
  s = s.replace(/(请问|帮我|麻烦|你知道|我想知道|告诉我|查一下|搜一下|搜索|查查|有没有|有什么|有哪些|怎么样|如何|是什么|什么时候|啥时候|何时|吗|呢|吧)/g, ' ')
  s = s.replace(WS_RE, ' ').trim()
  for (let i = 0; i < 3; i++) {
    s = s.replace(WS_RE, ' ').trim()
    const n = s.replace(TAIL_PARTICLES, '').trim()
    if (n === s) break
    s = n
  }
  return s.replace(/^(他|她|它|你|我|俺|其|这个|那个|这人|那人)的?/, '').trim() || ''
}
function isJunk(url: string): boolean {
  const low = String(url || '').toLowerCase()
  if (JUNK_HOSTS.some((h) => low.includes(h))) return true
  let path = ''
  try { path = new URL(low).pathname } catch { return false }
  return ['', '/', '/index.html', '/index.htm'].includes(path)
}
function unwrapBing(url: string): string {
  if (!url.includes('bing.com/ck/a')) return url
  try {
    const u = new URL(url).searchParams.get('u') || ''
    const raw = u.startsWith('a1') ? u.slice(2) : u
    return raw.startsWith('http') ? decodeURIComponent(raw) : url
  } catch { return url }
}
export function parseRss(xml: string, limit: number): Hit[] {
  const items: Hit[] = []
  const blocks = String(xml || '').match(/<item[\s\S]*?<\/item>/gi) || []
  for (const b of blocks) {
    const field = (name: string) => {
      const m = b.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'))
      return m ? clean(m[1] || '') : ''
    }
    const title = field('title')
    let link = field('link')
    if (!link) {
      const guid = field('guid')
      link = guid.startsWith('http') ? guid : ''
    }
    if (title && link.startsWith('http')) {
      items.push({
        title: title.slice(0, 160), url: unwrapBing(link), snippet: (field('description') || field('summary')).slice(0, 240),
        date: dateOf(field('pubDate') || field('published')), from: '',
      })
    }
    if (items.length >= limit) break
  }
  return items
}
export function keywords(query: string): string[] {
  const parts = stripFiller(query).split(/[\s,，、]+/)
  const words: string[] = []
  for (const p of parts) {
    if (p.length < 2) continue
    const core = p.replace(SUFFIX_RE, '')
    words.push(core.length >= 2 ? core : p)
  }
  return [...new Set(words)].sort((a, b) => b.length - a.length).slice(0, 4)
}
export function extractText(page: string, limit = 1500): string {
  let p = String(page || '').replace(NOISE_RE, ' ').replace(BLOCK_RE, '\n')
  const text = clean(p.replace(/\n/g, ' \n '))
  return text.split('\n').map((l) => l.trim()).filter((l) => l.length > 24).join('\n').slice(0, limit)
}
const recencyBonus = (dateText: string): number => {
  const m = String(dateText || '').match(/(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return 0
  const days = Math.floor((Date.now() - new Date(`${m[1]}-${m[2]}-${m[3]}`).getTime()) / 86400000)
  if (days <= 0) return 4
  if (days <= 2) return 3.2
  if (days <= 7) return 2.2
  if (days <= 30) return 1
  return -0.5
}
const trustBonus = (url: string): number => {
  const low = String(url || '').toLowerCase()
  for (const [host, b] of TRUST_HOSTS) if (low.includes(host)) return b
  return 0
}
export function rankHits(hits: Hit[], queries: string[]): Hit[] {
  const tokens: string[] = []
  for (const q of queries) for (const tk of String(q || '').split(/[\s,，、]+/)) if (tk.trim().length >= 2) tokens.push(tk.trim())
  const uniq = [...new Set(tokens)]
  for (const h of hits) {
    let blob = `${h.title} ${h.snippet || ''} ${decodeURIComponent(h.url || '')}`.toLowerCase()
    let score = 0
    for (const tk of uniq) if (blob.includes(tk.toLowerCase())) score += 3 + Math.min(tk.length, 6) * 0.6
    for (const tk of uniq) if (h.title.toLowerCase().includes(tk.toLowerCase())) score += 2
    score += recencyBonus(h.date) + trustBonus(h.url)
    h._score = Math.round(score * 100) / 100
  }
  return hits.sort((a, b) => (b._score || 0) - (a._score || 0))
}

async function get(url: string, timeoutMs = 12000): Promise<string | null> {
  try {
    const r = await fetch(url, { headers: HEADERS, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
    if (r.ok) return await r.text()
  } catch { /* 忽略 */ }
  return null
}
export async function bingSearch(query: string, limit = 5, fresh = false): Promise<Hit[]> {
  const q = encodeURIComponent(query)
  const extra = fresh ? '&filters=ex1%3a%22ez2%22' : ''
  const xml = await get(`https://cn.bing.com/search?q=${q}&format=rss&setlang=zh-Hans${extra}`, 14000)
  if (!xml) return []
  return parseRss(xml, limit + 3).slice(0, limit).map((h) => ({ ...h, from: 'Bing' }))
}
export async function newsHeadlines(query: string, limit = 8): Promise<Hit[]> {
  const results = await Promise.all(FEEDS.map(([, url]) => get(url, 10000)))
  const pool: Hit[] = []
  FEEDS.forEach(([name], i) => {
    const xml = results[i]
    if (xml) for (const h of parseRss(xml, 12)) pool.push({ ...h, from: name })
  })
  const keys = keywords(query).filter((w) => !['新闻', '热点', '今天', '今日', '最新', '科技', '资讯', '动态'].includes(w))
  if (keys.length) {
    const matched = pool.filter((h) => keys.some((k) => h.title.includes(k) || (h.snippet || '').includes(k)))
    if (matched.length >= 3) return matched.slice(0, limit)
  }
  return pool.slice(0, limit)
}
async function fetchPage(url: string): Promise<string> {
  const res = await get(url, 8000)
  if (!res) return ''
  return extractText(res)
}
export async function buildContext(query: string, limit = MAX_SOURCES, wantNews = false, queries: string[] = []): Promise<any> {
  const started = Date.now()
  const core = stripFiller(query) || query
  const planQueries = queries.filter((q) => q && q.trim()).slice(0, 4)
  const key = `${wantNews ? 'n' : 'w'}:${core}|${planQueries.join('|')}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.t < CACHE_TTL * 1000) return { ...hit.data, cached: true, elapsed: Math.round((Date.now() - started) / 10) / 100 }

  let hits: Hit[] = []
  if (wantNews) {
    const [feeds, bing] = await Promise.all([
      newsHeadlines(query, limit + 1).catch(() => [] as Hit[]),
      bingSearch(core, 3, true).catch(() => [] as Hit[]),
    ])
    hits = [...feeds, ...bing.filter((h) => !isJunk(h.url))]
  } else {
    const kws = keywords(core)
    const main = kws[0] || ''
    const sq: string[] = []
    for (const q of planQueries) if (q && !sq.includes(q)) sq.push(q)
    if (main && !sq.includes(main)) sq.push(main)
    if (!sq.length) sq.push(core)
    const results = await Promise.all(sq.slice(0, 4).map((q) => bingSearch(q, limit + 1).catch(() => [] as Hit[])))
    for (const res of results) hits.push(...res.filter((h) => !isJunk(h.url)))
    if (hits.length < 2) hits.push(...await newsHeadlines(core, 5).catch(() => [] as Hit[]))
  }
  if (wantNews && hits.length < 3) hits.push(...await newsHeadlines('科技新闻', 8).catch(() => [] as Hit[]))

  const seen = new Set<string>()
  hits = hits.filter((h) => !seen.has(h.url) && !!seen.add(h.url))
  const kws = keywords(core)
  const coreKey = kws[0] || planQueries[0] || ''
  if (coreKey.length >= 2) {
    const probe = coreKey.slice(0, 6)
    const related = hits.filter((h) => h.title.includes(probe) || (h.snippet || '').includes(probe) || decodeURIComponent(h.url).includes(probe))
    if (related.length) hits = related
  }
  hits = rankHits(hits, planQueries.length ? planQueries : [core, coreKey]).slice(0, Math.max(limit, 3))
  if (!hits.length) {
    const retry = (planQueries.slice(0, 1).length ? planQueries.slice(0, 1) : [coreKey || core]).flatMap((b) => [`${b} 最新`, `${b} 2026`])
    const second = await Promise.all(retry.slice(0, 3).map((q) => bingSearch(q, limit + 2, true).catch(() => [] as Hit[])))
    for (const res of second) hits.push(...res.filter((h) => !isJunk(h.url)))
    if (!hits.length) hits.push(...await newsHeadlines(coreKey || core, 6).catch(() => [] as Hit[]))
    const seen2 = new Set<string>()
    hits = hits.filter((h) => !seen2.has(h.url) && !!seen2.add(h.url))
  }
  if (!hits.length) return { sources: [], context: '', query: core, elapsed: Math.round((Date.now() - started) / 10) / 100 }

  const pages = await Promise.race([
    Promise.all(hits.map((h) => fetchPage(h.url).catch(() => ''))),
    new Promise<string[]>((r) => setTimeout(() => r([]), 2500)),
  ])
  const sources: any[] = []
  const blocks: string[] = []
  let budget = 4200
  hits.forEach((h, i) => {
    const body = (pages[i] || '').trim().slice(0, 1200) || h.snippet || ''
    const metas = [h.from, h.date].filter(Boolean).join(' · ')
    sources.push({ index: i + 1, title: h.title, url: h.url, site: h.from, date: h.date })
    const block = `[${i + 1}] ${h.title}${metas ? `（${metas}）` : ''}\nURL: ${h.url}\n${body}`
    if (budget - block.length < 200) return
    budget -= block.length
    blocks.push(block)
  })
  const data = { sources, context: blocks.join('\n\n'), query: core, elapsed: Math.round((Date.now() - started) / 10) / 100 }
  cache.set(key, { t: Date.now(), data })
  if (cache.size > 40) for (const k of [...cache.keys()].slice(0, 20)) cache.delete(k)
  return data
}

export function shouldSearch(text: string): boolean {
  const low = String(text || '').toLowerCase()
  if (TIME_WORDS.some((w) => text.includes(w))) return true
  if (EN_WORDS.some((w) => low.includes(w))) return true
  return /20(2[5-9]|3\d)\s*年?/.test(text)
}
export function autoSearch(text: string, hasImage = false): boolean {
  const t = String(text || '').trim()
  if (!t) return false
  if (shouldSearch(t)) return true
  if (hasImage) return false
  if (SMALLTALK_RE.test(t)) return false
  if (NO_SEARCH_RE.test(t)) return false
  return true
}
export function wantsNews(text: string): boolean {
  const low = String(text || '').toLowerCase()
  return NEWS_HINTS.some((w) => low.includes(w.toLowerCase()))
}

// —— agent_search：一个入口，按意图自动挑来源并融合 ——
export type AgentSearchOpts = { limit?: number; token?: string; sources?: string[] }
/** 根据问题文本推断这次要查哪些来源。总带网页兜底；命中专项意图才附加对应来源。 */
export function planSources(text: string): string[] {
  const src = ['web']
  // 天气/气温问句里的「今天」是实时而非新闻，查科技 RSS 没有帮助，去掉 news 意图
  const weatherQ = /天气|气温|温度|下雨|下雪|台风|空气质量|aqi/i.test(String(text || ''))
  if (wantsNews(text) && !weatherQ) src.push('news')
  if (wantsGithub(text)) src.push('github')
  if (wantsArxiv(text)) src.push('arxiv')
  if (wantsWiki(text)) src.push('wiki')
  return src
}
/** 统一搜资料入口：网页/新闻 + 按意图附加 GitHub/维基/ArXiv，去重排序后返回带来源的上下文。 */
/** 去掉「去 github 搜一下 vue 的 issue」里的来源引导词，留下真正的检索主体。 */
export function cleanQuery(text: string): string {
  let s = String(text || '').trim()
  // 引导词：来源名（github/维基/网上…）+ 可选方位词（上/里）+ 可选动词（搜/查/找…）+ 可选「的」
  // 动词设为可选，这样「github 上的 vue」这种没有动词的说法也能去掉引导词
  s = s.replace(/^(帮我|请|麻烦)?(去|到|上)?\s*(github|git\s*hub|维基百科|wikipedia|arxiv|网上|网)\s*(上|里面|里)?\s*(帮我)?\s*(搜搜|搜一下|搜索一下|搜索|搜|查查|查一下|查|找找|找一下|找|看看|看下|了解一下)?\s*(的)?\s*/i, '')
  s = s.replace(/^(的)?(相关)?(资料|信息|内容|东西)\s*/i, '')
  s = stripFiller(s)
  s = s.replace(/\s*的\s*/g, ' ')
  // 去掉来源类型词（选择来源时已经用过，传给具体 API 反而干扰检索）
  s = s.replace(/(资料|信息|内容|东西|仓库|代码库|开源项目|源码|论文|文献|词条)$/i, '').replace(/\s+/g, ' ').trim()
  return s || String(text || '').trim()
}

export async function buildAgentContext(query: string, opts: AgentSearchOpts = {}): Promise<any> {
  const started = Date.now()
  const q = String(query || '').trim()
  const subject = cleanQuery(q) // 检索主体：去掉「去github搜一下」等引导词
  const limit = Math.max(1, Math.min(Number(opts.limit) || 4, 6))
  const planned = opts.sources && opts.sources.length ? opts.sources.slice(0, 6) : planSources(q)
  const wantNews = planned.includes('news')
  const key = `agent:${planned.join('+')}:${limit}:${subject}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.t < CACHE_TTL * 1000) return { ...hit.data, cached: true, sources_used: planned, elapsed: Math.round((Date.now() - started) / 10) / 100 }

  // 1) 网页主检索（无网时基线与扩展都不会抛，各自降级）
  const base = await buildContext(subject, limit, wantNews).catch(() => ({ sources: [] as any[], context: '', query: subject }))
  const allHits: Hit[] = []
  const seen = new Set<string>()
  for (const s of base.sources || []) if (s?.url && !seen.has(s.url)) { seen.add(s.url); allHits.push({ title: s.title, url: s.url, snippet: '', date: s.date || '', from: s.site || '' }) }

  // 2) 扩展来源并行拉取（用清理后的主体词，避免把「github/搜一下」也搜进去）
  const jobs: Promise<Hit[]>[] = []
  if (planned.includes('github')) jobs.push(githubSearch(subject, { token: opts.token, limit }).catch(() => []))
  if (planned.includes('wiki')) jobs.push(wikiSearch(subject, Math.min(limit, 3)).catch(() => []))
  if (planned.includes('arxiv')) jobs.push(arxivSearch(subject, Math.min(limit, 3)).catch(() => []))
  const batches = await Promise.all(jobs)
  for (const batch of batches) for (const h of batch) if (h.url && !seen.has(h.url)) { seen.add(h.url); allHits.push(h) }

  // 3) 统一排序（网页结果 snippet 已在 buildContext 里，这里用标题/URL 参与排序）
  const ranked = rankHits(allHits, [subject, ...keywords(subject)]).slice(0, Math.max(limit + 2, 5))
  const sources = ranked.map((h, i) => ({ index: i + 1, title: h.title, url: h.url, site: h.from, date: h.date }))
  const blocks = ranked.map((h, i) => {
    const metas = [h.from, h.date].filter(Boolean).join(' · ')
    return `[${i + 1}] ${h.title}${metas ? `（${metas}）` : ''}\nURL: ${h.url}\n${String(h.snippet || '').slice(0, 320)}`
  })
  const data = {
    sources,
    context: blocks.join('\n\n'),
    query: subject,
    sources_used: planned,
  }
  if (ranked.length) cache.set(key, { t: Date.now(), data })
  return { ...data, elapsed: Math.round((Date.now() - started) / 10) / 100 }
}
