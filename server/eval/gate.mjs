// 发版门槛：把「效果」和「成本」一起判，不再只看 eval 通过率。
//   cd server && npm run eval:gate
//   cd server && npm run eval:gate -- --days 7 --fresh-p90 150000 --rounds-p90 25
// 只读 usage_log 与 eval/last-report.json，不改任何数据。退出码非 0 表示门槛未过。
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')

function args(argv) {
  const out = {
    data: join(REPO, 'ios'), days: 7, maxAgeDays: 14, allowPartial: false, report: '',
    freshP90: 150_000, roundsP90: 25, cacheHit: 60, passRate: 90,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--allow-partial') out.allowPartial = true
    else if (a === '--report') out.report = String(argv[++i] || '')
    else if (a === '--max-age-days') out.maxAgeDays = Math.max(1, Number(argv[++i]) || 14)
    else if (a === '--data') out.data = String(argv[++i] || '')
    else if (a === '--days') out.days = Math.max(1, Number(argv[++i]) || 7)
    else if (a === '--fresh-p90') out.freshP90 = Math.max(0, Number(argv[++i]) || 0)
    else if (a === '--rounds-p90') out.roundsP90 = Math.max(0, Number(argv[++i]) || 0)
    else if (a === '--cache-hit') out.cacheHit = Math.max(0, Number(argv[++i]) || 0)
    else if (a === '--pass-rate') out.passRate = Math.max(0, Number(argv[++i]) || 0)
  }
  return out
}
const cfg = args(process.argv.slice(2))
const dbPath = join(resolve(cfg.data), 'sessions.db')
if (!existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}（用 --data 指定）`)
  process.exit(1)
}
const db = new Database(dbPath, { readonly: true })
const rows = db.prepare(
  `SELECT ts, prompt, cached, rounds FROM usage_log WHERE kind IS NULL OR kind='chat'`,
).all()
db.close()

const DAY = 86_400_000
const now = Date.now()
const tsOf = (r) => { const n = Number(r.ts) || 0; return n > 1e11 ? n : n * 1000 }
function window(fromDays, toDays) {
  return rows.filter((r) => {
    const age = now - tsOf(r)
    return age >= fromDays * DAY && age < toDays * DAY
  })
}
function pct(arr, q) {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * q))]
}
function metrics(rs) {
  const prompt = rs.reduce((s, r) => s + (Number(r.prompt) || 0), 0)
  const cached = rs.reduce((s, r) => s + (Number(r.cached) || 0), 0)
  const fresh = rs.map((r) => Math.max(0, (Number(r.prompt) || 0) - (Number(r.cached) || 0)))
  return {
    n: rs.length,
    freshP90: pct(fresh, 0.9),
    roundsP90: pct(rs.map((r) => Number(r.rounds) || 0), 0.9),
    cacheHit: prompt ? Math.min(100, cached / prompt * 100) : 0,
  }
}
const cur = metrics(window(0, cfg.days))
const prev = metrics(window(cfg.days, cfg.days * 2))

const reportPath = cfg.report ? resolve(cfg.report) : join(HERE, 'last-report.json')
let evalReport = null
if (existsSync(reportPath)) {
  try { evalReport = JSON.parse(readFileSync(reportPath, 'utf-8')) } catch { /* 坏报告按缺失处理 */ }
}
const passRate = evalReport?.summary?.pass_rate ?? 0
const avgRounds = evalReport?.summary?.avg_rounds ?? 0
// 防绕过：--case 部分评测默认不能过发版门槛；评测报告过期（旧报告冒充新版结果）也不能过。
let expectedTotal = 0
try {
  const suite = JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf-8'))
  expectedTotal = Array.isArray(suite?.cases) ? suite.cases.length : 0
} catch { /* 读取失败回退最低 10 题门槛 */ }
const minCaseCount = cfg.allowPartial ? 10 : Math.max(10, expectedTotal)
const caseCount = Array.isArray(evalReport?.cases) ? evalReport.cases.length : 0
const reportTsMs = evalReport?.ts ? new Date(evalReport.ts).getTime() : NaN
const reportAgeDays = Number.isFinite(reportTsMs) ? Math.max(0, (Date.now() - reportTsMs) / DAY) : Infinity

const L = []
L.push('# aivoice 发版门槛')
L.push('')
L.push(`- 数据：${dbPath}；窗口：最近 ${cfg.days} 天（对照：前 ${cfg.days} 天）`)
L.push(`- 近期样本 ${cur.n} 次，上期 ${prev.n} 次；评测报告：${evalReport ? evalReport.ts : '缺失'}`)
L.push('')
L.push('| 指标 | 当前 | 上期 | 门槛 | 结果 |')
L.push('|---|---|---|---|---|')
const checks = []
function add(label, value, prior, limit, ok, fmt = (x) => String(x)) {
  checks.push(ok)
  L.push(`| ${label} | ${fmt(value)} | ${prior === null ? '—' : fmt(prior)} | ≥/≤ ${fmt(limit)} | ${ok ? 'PASS' : 'FAIL'} |`)
}
add('eval 通过率', passRate, null, cfg.passRate, passRate >= cfg.passRate, (x) => `${Number(x).toFixed(0)}%`)
add('eval 样本数', caseCount, null, minCaseCount, caseCount >= minCaseCount)
add('eval 报告年龄（天）', reportAgeDays, null, cfg.maxAgeDays, reportAgeDays <= cfg.maxAgeDays, (x) => Number.isFinite(Number(x)) ? Number(x).toFixed(2) : '缺失/无效')
add('eval 平均轮次', avgRounds, null, 12, avgRounds > 0 && avgRounds <= 12, (x) => Number(x).toFixed(1))
add('未缓存输入 p90', cur.freshP90, prev.freshP90, cfg.freshP90, cur.n > 0 && cur.freshP90 <= cfg.freshP90, (x) => Math.round(x).toLocaleString())
add('工具轮次 p90', cur.roundsP90, prev.roundsP90, cfg.roundsP90, cur.n > 0 && cur.roundsP90 <= cfg.roundsP90, (x) => Math.round(x))
add('缓存命中率', cur.cacheHit, prev.cacheHit, cfg.cacheHit, cur.cacheHit >= cfg.cacheHit, (x) => `${Number(x).toFixed(1)}%`)
L.push('')
const ok = checks.every(Boolean)
L.push(ok ? '## 门槛通过' : '## 门槛未通过：先看 FAIL 行，再决定发不发')
const out = L.join('\n')
console.log(out)
process.exit(ok ? 0 : 1)
