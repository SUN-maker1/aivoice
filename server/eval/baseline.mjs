// 成本基线：从真实 usage_log 算出「到底烧了多少 token / 缓存命中如何 / 哪些会话在空转」。
// 用法：
//   npm run eval:baseline                       # 默认读 ../../ios/sessions.db
//   npm run eval:baseline -- --data D:\path\ios  # 指定数据目录
//   npm run eval:baseline -- --top 20 --out report.md
// 只读数据库，不改任何会话数据。报告默认打印到终端，--out 另存 markdown。
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')

function args(argv) {
  const out = { data: '', top: 10, out: '', threshold: 200000 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--data') out.data = String(argv[++i] || '')
    else if (a === '--top') out.top = Math.max(1, Number(argv[++i]) || 10)
    else if (a === '--out') out.out = String(argv[++i] || '')
    else if (a === '--threshold') out.threshold = Math.max(0, Number(argv[++i]) || 200000)
  }
  return out
}
const cfg = args(process.argv.slice(2))
const dataDir = cfg.data ? resolve(cfg.data) : join(REPO, 'ios')
const dbPath = join(dataDir, 'sessions.db')
if (!existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}（用 --data 指定数据目录）`)
  process.exit(1)
}
const db = new Database(dbPath, { readonly: true })

const rows = db.prepare(
  `SELECT ts, provider, model, prompt, completion, cached, rounds, cost, conv_id, kind, status
   FROM usage_log WHERE kind IS NULL OR kind='chat'`,
).all()

const sums = (rs) => rs.reduce((a, r) => {
  a.n += 1
  a.prompt += Number(r.prompt) || 0
  a.completion += Number(r.completion) || 0
  a.cached += Number(r.cached) || 0
  a.rounds += Number(r.rounds) || 0
  return a
}, { n: 0, prompt: 0, completion: 0, cached: 0, rounds: 0 })

function pct(arr, q) {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * q))]
}
const dateOf = (ts) => {
  const n = Number(ts) || 0
  return new Date((n > 1e11 ? n : n * 1000)).toISOString().slice(0, 10)
}

const total = sums(rows)
const prompts = rows.map((r) => Number(r.prompt) || 0)
const rounds = rows.map((r) => Number(r.rounds) || 0)
const fresh = total.prompt - total.cached // 真实按量计费的输入口径（命中部分通常更便宜）
// 个别上游 cached 口径含重复计数会 >100%，clamp 到 100 避免误导
const rate = (p, c) => Math.min(100, p ? (c / p * 100) : 0)
const hitRate = rate(total.prompt, total.cached)

// 按天
const byDay = new Map()
for (const r of rows) {
  const d = dateOf(r.ts)
  if (!byDay.has(d)) byDay.set(d, [])
  byDay.get(d).push(r)
}
// 按模型
const byModel = new Map()
for (const r of rows) {
  const m = String(r.model || '(unknown)')
  if (!byModel.has(m)) byModel.set(m, [])
  byModel.get(m).push(r)
}
// 烧钱 top：单次未缓存输入最大
const heavy = [...rows]
  .map((r) => ({ ...r, fresh: (Number(r.prompt) || 0) - (Number(r.cached) || 0) }))
  .sort((a, b) => b.fresh - a.fresh)
  .slice(0, cfg.top)

const L = []
L.push('# aivoice 成本基线')
L.push('')
L.push(`- 数据：${dbPath}`)
L.push(`- 样本：${total.n} 次请求；累计输入 ${total.prompt.toLocaleString()} / 缓存 ${total.cached.toLocaleString()} / 输出 ${total.completion.toLocaleString()} token`)
L.push(`- 缓存命中率 ${hitRate.toFixed(1)}%；按量输入（未缓存）${fresh.toLocaleString()} token`)
L.push(`- 输入分布：中位 ${pct(prompts, 0.5).toLocaleString()} / p90 ${pct(prompts, 0.9).toLocaleString()} / 峰值 ${Math.max(0, ...prompts).toLocaleString()}`)
L.push(`- 轮次分布：中位 ${pct(rounds, 0.5)} / p90 ${pct(rounds, 0.9)} / 峰值 ${Math.max(0, ...rounds)}`)
L.push('')
L.push('## 按天')
L.push('')
L.push('| 日期 | 请求 | 平均输入 | p90 输入 | 平均轮次 | 峰值轮次 | 缓存命中率 |')
L.push('|---|---|---|---|---|---|---|')
for (const [d, rs] of [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 20)) {
  const s = sums(rs)
  const hp = rs.map((r) => Number(r.prompt) || 0)
  const hr = rs.map((r) => Number(r.rounds) || 0)
  const r = rate(s.prompt, s.cached)
  L.push(`| ${d} | ${s.n} | ${Math.round(s.prompt / s.n).toLocaleString()} | ${pct(hp, 0.9).toLocaleString()} | ${(s.rounds / s.n).toFixed(1)} | ${Math.max(0, ...hr)} | ${r.toFixed(0)}% |`)
}
L.push('')
L.push('## 按模型')
L.push('')
L.push('| 模型 | 请求 | 平均输入 | 平均轮次 | 缓存命中率 |')
L.push('|---|---|---|---|---|')
for (const [m, rs] of [...byModel.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 15)) {
  const s = sums(rs)
  const r = rate(s.prompt, s.cached)
  L.push(`| ${m} | ${s.n} | ${Math.round(s.prompt / s.n).toLocaleString()} | ${(s.rounds / s.n).toFixed(1)} | ${r.toFixed(0)}% |`)
}
L.push('')
L.push(`## 烧钱会话 top ${cfg.top}（未缓存输入 ≥ ${cfg.threshold.toLocaleString()} 标 ⚠）`)
L.push('')
L.push('| 未缓存输入 | 累计输入 | 缓存 | 轮次 | 模型 | 会话 |')
L.push('|---|---|---|---|---|---|')
for (const r of heavy) {
  const flag = r.fresh >= cfg.threshold ? ' ⚠' : ''
  L.push(`| ${r.fresh.toLocaleString()}${flag} | ${(Number(r.prompt) || 0).toLocaleString()} | ${(Number(r.cached) || 0).toLocaleString()} | ${r.rounds ?? 0} | ${r.model} | ${String(r.conv_id || '').slice(0, 24)} |`)
}
L.push('')

const report = L.join('\n')
console.log(report)
if (cfg.out) {
  const p = resolve(cfg.out)
  writeFileSync(p, report)
  console.log(`已写入 ${p}`)
}
db.close()
