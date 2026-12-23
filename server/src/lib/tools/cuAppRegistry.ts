// 本机应用动态清单：从 Windows 开始菜单快捷方式 / 注册表 / 运行进程自动发现应用。
// 解决「换台机器、换个安装盘、换个语言名就找不到软件」的硬编码别名问题。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
type Cfg = Record<string, any>

export interface CuAppEntry {
  name: string
  target: string
  exe?: string
  source: string
}

const CACHE_TTL_MS = 24 * 3600_000
let memCache: { apps: CuAppEntry[]; at: number } | null = null
let inflight: Promise<CuAppEntry[]> | null = null

function norm(s: string): string {
  const leaf = String(s || '').split(/[\\/]/).pop() || ''
  return leaf.toLowerCase().replace(/\.(exe|lnk)$/i, '').replace(/\s+/g, '')
}

/** 查询词清洗：去掉「打开/启动/运行…」等动词前缀与「客户端/电脑版/软件」等通用后缀，提高自然语言调用的命中率 */
export function cleanAppQuery(s: string): string {
  let q = norm(s)
  q = q.replace(/^(?:请|帮我|帮忙|麻烦)?(?:打开|启动|运行|开启|开一下|切到|切换到|聚焦|回到)/, '')
  q = q.replace(/(?:客户端|电脑版|桌面版|软件|应用|程序|app)$/i, '')
  return q
}

function cacheFile(dataDir: string): string {
  return join(dataDir || process.env.TEMP || '', 'cu_apps_cache.json')
}

/**
 * 通用应用匹配评分（不绑定任何具体软件名）：
 * - 名称/进程名精确相等：最高优先级（100 / 92）
 * - 子串命中时按「查询词长度 / 候选长度」惩罚多余修饰词：
 *   比例 >= 0.7（如「微信4.0」「记事本(1)」）给 80 分；
 *   比例 < 0.7（如查询「微信」命中「企业微信」「微信开发者工具」，多出了实义修饰词）降到 35 分，仅在无精确匹配时兜底。
 */
export function scoreAppMatch(app: CuAppEntry, query: string): number {
  const q = cleanAppQuery(query)
  if (!q) return 0
  const name = norm(app.name)
  const exe = norm(app.exe || '')
  if (name === q) return 100
  if (exe && exe === q) return 92
  const bestLen = Math.min(...[name, exe].filter(Boolean).map((s) => s.length))
  if (name.includes(q) || (exe && exe.includes(q))) {
    const ratio = q.length / Math.max(1, bestLen)
    if (ratio >= 0.7) return 80
    return 35
  }
  return 0
}

/** 宽松候选（含 35 分弱包含）：用于歧义提示，绝不用于静默选中 */
function looseApps(apps: CuAppEntry[], query: string, limit = 8): Array<CuAppEntry & { score: number }> {
  return apps
    .map((a) => ({ ...a, score: scoreAppMatch(a, query) }))
    .filter((a) => a.score > 0 && a.target)
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length)
    .slice(0, limit)
}

export function searchApps(apps: CuAppEntry[], query: string, limit = 8): Array<CuAppEntry & { score: number }> {
  return looseApps(apps, query, apps.length || limit)
    .filter((a) => a.score >= 45)
    .slice(0, limit)
}

/** 通用歧义检测：没有精确匹配（名称/进程名）时返回所有包含查询词的候选（含「QQ邮箱/企业微信」这类弱包含），
 *  交给模型按上下文选或询问用户——绝不静默挑一个名字最短的快捷方式（「QQ」被打开成「QQ邮箱」的根因）。 */
export function findAmbiguousApps(apps: CuAppEntry[], query: string): Array<CuAppEntry & { score: number }> {
  const top = looseApps(apps, query, 6)
  if (!top.length || top[0]!.score >= 92) return []
  // 有明确强匹配且与其它候选差距明显（如「微信4.0」→「微信4.0」80 分，其余弱候选 35 分）时不算歧义
  if (top[0]!.score >= 80 && !top.slice(1).some((a) => a.score >= 60)) return []
  const distinct = top.filter((a, i) => top.findIndex((b) => norm(b.name) === norm(a.name)) === i)
  return distinct.slice(0, 4)
}

export async function getAppRegistry(
  callDaemon: (req: Cfg) => Promise<any>,
  opts: { dataDir?: string; refresh?: boolean } = {},
): Promise<CuAppEntry[]> {
  const now = Date.now()
  if (!opts.refresh && memCache && now - memCache.at < CACHE_TTL_MS) return memCache.apps
  if (opts.refresh) memCache = null
  if (inflight) return inflight
  inflight = (async () => {
    const cf = cacheFile(opts.dataDir || '')
    if (!opts.refresh && cf && existsSync(cf)) {
      try {
        const saved = JSON.parse(readFileSync(cf, 'utf8'))
        if (Array.isArray(saved?.apps) && now - Number(saved.at || 0) < CACHE_TTL_MS) {
          memCache = { apps: saved.apps, at: Number(saved.at) || now }
          return memCache.apps
        }
      } catch { /* 缓存损坏则重扫 */ }
    }
    const res = await callDaemon({ action: 'apps' })
    const apps: CuAppEntry[] = Array.isArray(res?.apps) ? res.apps : []
    memCache = { apps, at: now }
    if (cf && apps.length) {
      try {
        mkdirSync(dirname(cf), { recursive: true })
        writeFileSync(cf, JSON.stringify({ at: now, apps }), 'utf8')
      } catch { /* 缓存写失败不影响使用 */ }
    }
    return apps
  })().finally(() => { inflight = null })
  return inflight
}

export function _resetAppRegistryForTest(): void {
  memCache = null
  inflight = null
}
