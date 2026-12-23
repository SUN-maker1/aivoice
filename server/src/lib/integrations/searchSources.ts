// 搜资料的扩展来源：GitHub / 维基百科 / ArXiv。全部走公开接口，零 API Key 即可用。
// 作为 agent_search 的内部来源池，由 websearch.ts 的 buildContext 统一编排/去重/排序。
// 统一返回 Hit 形状（title/url/snippet/date/from），与 websearch 的 Hit 兼容。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
const HEADERS: Record<string, string> = {
  'User-Agent': UA,
  'Accept': 'application/json, application/xml, text/xml, */*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
}
const TAG_RE = /<[^>]+>/g
const WS_RE = /\s+/g
const NL_RE = /<\/?(p|div|br|li|h[1-6]|tr|section|abstract)[^>]*>/gi

export type Hit = { title: string; url: string; snippet: string; date: string; from: string }

const cache = new Map<string, { t: number; data: Hit[] }>()
const TTL = 5 * 60 * 1000
function cached(key: string, build: () => Promise<Hit[]>): Promise<Hit[]> {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.t < TTL) return Promise.resolve(hit.data)
  return build().then((data) => {
    cache.set(key, { t: Date.now(), data })
    if (cache.size > 60) for (const k of [...cache.keys()].slice(0, 30)) cache.delete(k)
    return data
  })
}
const clean = (s: string): string => String(s || '')
  .replace(NL_RE, ' ')
  .replace(TAG_RE, ' ')
  .replace(/&(?:amp|lt|gt|quot|#39|nbsp|#8217|rsquo);/g, (m) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&#8217;': "'", '&rsquo;': "'" } as Record<string, string>)[m] || m)
  .replace(WS_RE, ' ').trim()

async function get(url: string, headers: Record<string, string> = HEADERS, timeoutMs = 11000): Promise<string | null> {
  try {
    const r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
    if (r.ok) return await r.text()
  } catch { /* 忽略网络失败，交给上层降级 */ }
  return null
}

// —— GitHub：仓库 / Issue / 用户 / 代码（代码需 token）——
export type GithubOpts = { token?: string; limit?: number; kind?: 'repo' | 'issue' | 'user' | 'code' | 'all' }
export async function githubSearch(query: string, opts: GithubOpts = {}): Promise<Hit[]> {
  const q = clean(query).slice(0, 120)
  if (!q) return []
  return cached(`gh:${opts.kind || 'all'}:${opts.token ? 'auth' : 'anon'}:${q}`, async () => {
    const token = String(opts.token || '').trim()
    const limit = Math.max(1, Math.min(Number(opts.limit) || 5, 10))
    const h: Record<string, string> = {
      ...HEADERS,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (token) h.Authorization = `Bearer ${token}`
    const enc = encodeURIComponent(q)
    const kind = opts.kind || 'all'
    const jobs: Array<[string, Promise<string | null>]> = []
    if (kind === 'all' || kind === 'repo') jobs.push(['仓库', get(`https://api.github.com/search/repositories?q=${enc}&sort=stars&order=desc&per_page=${limit}`, h)])
    if (kind === 'all' || kind === 'issue') jobs.push(['Issue', get(`https://api.github.com/search/issues?q=${enc}&sort=updated&per_page=${limit}`, h)])
    if (kind === 'all' || kind === 'user') jobs.push(['用户', get(`https://api.github.com/search/users?q=${enc}&per_page=${limit}`, h)])
    // 代码搜索 GitHub 强制要求鉴权；没 token 时不请求，避免 401 噪音
    if (token && (kind === 'all' || kind === 'code')) jobs.push(['代码', get(`https://api.github.com/search/code?q=${enc}&per_page=${limit}`, h)])
    const settled = await Promise.all(jobs.map(([, p]) => p))
    const out: Hit[] = []
    jobs.forEach(([label], i) => {
      const raw = settled[i]
      if (!raw) return
      let items: any[] = []
      try { items = (JSON.parse(raw).items || []) as any[] } catch { return }
      for (const it of items.slice(0, limit)) {
        if (label === '仓库') {
          out.push({
            title: `${it.full_name || it.name || 'GitHub 仓库'} ⭐${it.stargazers_count ?? 0}`,
            url: String(it.html_url || ''),
            snippet: [it.description, it.language ? `语言：${it.language}` : '', it.updated_at ? `更新：${String(it.updated_at).slice(0, 10)}` : ''].filter(Boolean).join(' · ').slice(0, 300),
            date: String(it.updated_at || '').slice(0, 10), from: 'GitHub 仓库',
          })
        } else if (label === 'Issue') {
          out.push({
            title: `${it.title || 'Issue'}（${it.state || 'open'}）`,
            url: String(it.html_url || ''),
            snippet: clean(it.body || '').slice(0, 300),
            date: String(it.updated_at || it.created_at || '').slice(0, 10), from: 'GitHub Issue',
          })
        } else if (label === '用户') {
          out.push({
            title: `${it.login || 'GitHub 用户'}${it.name ? `（${it.name}）` : ''}`,
            url: String(it.html_url || ''),
            snippet: [it.bio, it.followers ? `粉丝 ${it.followers}` : ''].filter(Boolean).join(' · ').slice(0, 300),
            date: '', from: 'GitHub 用户',
          })
        } else if (label === '代码') {
          out.push({
            title: `${it.name || '代码文件'} · ${it.repository?.full_name || ''}`,
            url: String(it.html_url || ''),
            snippet: clean(it.text_matches?.[0]?.fragment || '').slice(0, 300),
            date: '', from: 'GitHub 代码',
          })
        }
      }
    })
    return out.filter((h) => h.url.startsWith('http'))
  })
}

// —— 维基百科（中文优先，失败回退英文）——
export async function wikiSearch(query: string, limit = 3): Promise<Hit[]> {
  const q = clean(query).slice(0, 100)
  if (!q) return []
  return cached(`wiki:${q}`, async () => {
    const enc = encodeURIComponent(q)
    // 中英文并行请求，单个超时压到 6s：中文维基在部分网络下很慢，不能拖住整次搜索
    const langs = ['zh', 'en']
    const results = await Promise.all(langs.map((lang) => get(
      `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${enc}&srlimit=${limit}&format=json&srprop=snippet|timestamp`,
      HEADERS, 6000,
    )))
    for (let i = 0; i < langs.length; i++) {
      const raw = results[i]
      if (!raw) continue
      try {
        const lang = langs[i] as string
        const pages = (JSON.parse(raw).query?.search || []) as any[]
        const hits = pages.map((p) => ({
          title: String(p.title || ''),
          url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(p.title || '').replace(/ /g, '_'))}`,
          snippet: clean(p.snippet || '').slice(0, 300),
          date: String(p.timestamp || '').slice(0, 10),
          from: lang === 'zh' ? '维基百科' : 'Wikipedia',
        })).filter((h) => h.title)
        if (hits.length) return hits
      } catch { /* 换语言重试 */ }
    }
    return []
  })
}

// —— ArXiv 论文（Atom XML）——
export async function arxivSearch(query: string, limit = 3): Promise<Hit[]> {
  const q = clean(query).slice(0, 120)
  if (!q) return []
  return cached(`arxiv:${q}`, async () => {
    const enc = encodeURIComponent(q)
    const xml = await get(`https://export.arxiv.org/api/query?search_query=all:${enc}&start=0&max_results=${limit}&sortBy=relevance&sortOrder=descending`)
    if (!xml) return []
    const blocks = String(xml).match(/<entry>[\s\S]*?<\/entry>/gi) || []
    const field = (b: string, name: string): string => {
      const m = b.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'))
      return m ? clean(m[1] || '') : ''
    }
    const out: Hit[] = []
    for (const b of blocks) {
      const title = field(b, 'title')
      const url = field(b, 'id')
      if (!title || !url.startsWith('http')) continue
      const authors = [...b.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/gi)].map((m) => clean(m[1] || '')).slice(0, 4)
      out.push({
        title: title.slice(0, 160),
        url,
        snippet: [authors.length ? `作者：${authors.join('、')}` : '', field(b, 'summary').slice(0, 240)].filter(Boolean).join(' · '),
        date: field(b, 'published').slice(0, 10),
        from: 'ArXiv',
      })
    }
    return out
  })
}

/** 是否提到 GitHub / 代码 / 仓库 —— 命中时 agent_search 自动带上 GitHub 来源 */
export function wantsGithub(text: string): boolean {
  return /\bgithub\b|github\.com|仓库|代码库|开源项目|\brepo(s|sitory)?\b|pull\s*request|\bissue\b|源码|代码片段|npm\b|pypi\b/i.test(String(text || ''))
}
/** 是否提到论文 / 学术检索 */
export function wantsArxiv(text: string): boolean {
  return /\barxiv\b|论文|文献|学术|preprint|\bdoi\b|期刊|研究方向/i.test(String(text || ''))
}
/** 是否提到百科 / 人物生平 / 名词解释 */
export function wantsWiki(text: string): boolean {
  return /维基|百科|wikipedia|是谁|生平|来历|词源|词条|是什么|名词解释/i.test(String(text || ''))
}
