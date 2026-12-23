// 免费模型大规模性能测试：openrouter 全部 :free + AMD 全部模型
//   场景A（延迟）：「只回复 OK」——测首字与短回答端到端耗时
//   场景B（吞吐）：「从 1 数到 80，逗号分隔」——测生成速度与长回答
// 走 /api/chat/start 真链路（RPM 闸门 / failover / 重试全经过），逐项记录：
//   实际服务的模型与 reason（failover 会换模型！）、首字节时间、总耗时、服务端 gen_ms、
//   输出 tokens、429 限流等待次数、终态错误。
// 用法：cd server && npx tsx eval/freebench.mjs            # 全量
//       npx tsx eval/freebench.mjs --report                # 只出报告（读已有 jsonl）
// 结果：eval/freebench.jsonl（逐项）+ eval/freebench-report.md
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const DATA = process.env.AIVOICE_DATA || join(REPO, 'ios')
const JSONL = join(HERE, 'freebench.jsonl')
const REPORT = join(HERE, 'freebench-report.md')
const BASE = process.env.BENCH_BASE || 'http://127.0.0.1:8080'

const cfg = JSON.parse(readFileSync(join(DATA, 'config.json'), 'utf-8'))
const TOKEN = String(cfg.access_token || '').trim()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// —— 测试目标：openrouter 全部 :free + AMD 全部模型 ——
const targets = []
for (const p of cfg.providers || []) {
  const models = Array.isArray(p.models) ? p.models : []
  if (String(p.id) === 'pmxs9jmit') {
    for (const m of models) if (m.toLowerCase().includes(':free')) targets.push({ providerId: p.id, model: m })
  }
  if (String(p.name) === 'AMD' || String(p.id) === 'pmxo62qpf') {
    for (const m of models) targets.push({ providerId: p.id, model: m })
  }
}
if (!targets.length) {
  console.error('没找到目标模型（openrouter :free / AMD）')
  process.exit(1)
}
console.log(`目标模型 ${targets.length} 个（openrouter :free + AMD 全部）`)

const SCENARIOS = [
  { id: 'latency', prompt: '只回复两个字母：OK', maxTokensHint: 8 },
  { id: 'throughput', prompt: '从 1 数到 80，用英文逗号分隔，不要输出其他任何内容', maxTokensHint: 400 },
]

// —— 单模型单场景：走真 SSE 链路 ——
async function runOne(providerId, model, scenario) {
  const t0 = Date.now()
  const rec = { providerId, model, scenario: scenario.id, ts: new Date().toISOString() }
  try {
    const res = await fetch(`${BASE}/api/chat/start`, {
      method: 'POST',
      headers: { 'X-Access-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        thinking: 'low',
        messages: [{ role: 'user', content: scenario.prompt }],
      }),
      signal: AbortSignal.timeout(150000),
    })
    if (!res.ok || !res.body) {
      rec.error = `HTTP ${res.status}`
      rec.total_ms = Date.now() - t0
      return rec
    }
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let firstByteAt = 0
    let outChars = 0
    let rlWaits = 0
    let failovers = 0
    let usage = null
    let finalError = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!firstByteAt) firstByteAt = Date.now()
      buf += dec.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const ln of lines) {
        if (!ln.startsWith('data: ')) continue
        let ev = null
        try { ev = JSON.parse(ln.slice(6)) } catch { continue }
        if (typeof ev?.delta === 'string') outChars += ev.delta.length
        if (ev?.status === 'rate_limited') rlWaits++
        if (ev?.status === 'failover') failovers++
        if (ev?.runtime_model) rec.actual = `${ev.runtime_model.model} @ ${ev.runtime_model.provider} (${ev.runtime_model.reason})`
        if (ev?.usage) usage = ev.usage
        if (ev?.error) finalError = String(ev.error).slice(0, 300)
      }
    }
    rec.first_byte_ms = firstByteAt ? firstByteAt - t0 : null
    rec.total_ms = Date.now() - t0
    rec.out_chars = outChars
    rec.rl_waits = rlWaits
    rec.failovers = failovers
    if (usage) {
      rec.served_model = usage.model
      rec.served_provider = usage.provider
      rec.reason = usage.reason
      rec.prompt_tokens = usage.prompt
      rec.completion_tokens = usage.completion
      rec.cached_tokens = usage.cached
      rec.gen_ms = usage.gen_ms
      rec.tok_per_s = usage.gen_ms > 0 ? Math.round((usage.completion || 0) / (usage.gen_ms / 1000)) : null
    }
    if (finalError) rec.error = finalError
    else if (!outChars && !usage) rec.error = '空响应（无正文无 usage）'
  } catch (e) {
    rec.error = e?.name === 'TimeoutError' ? '超时(150s)' : String(e?.message || e).slice(0, 200)
    rec.total_ms = Date.now() - t0
  }
  return rec
}

// —— 报告 ——
function pct(arr, q) {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * q))]
}
function buildReport(recs) {
  const L = []
  const ok = recs.filter((r) => !r.error)
  const bad = recs.filter((r) => r.error)
  const scen = (id) => ok.filter((r) => r.scenario === id)
  const A = scen('latency')
  const B = scen('throughput')
  const failGroups = {}
  for (const r of bad) {
    const k = r.error?.includes('429') || r.error?.includes('限流') ? '限流(429)'
      : /余额|额度|quota|balance/i.test(r.error || '') ? '余额/额度不足'
      : r.error?.includes('超时') ? '超时'
      : r.error?.includes('404') || r.error?.includes('不存在') ? '模型不存在'
      : '其他错误'
    failGroups[k] = (failGroups[k] || 0) + 1
  }
  L.push('# 免费模型性能测试报告')
  L.push('')
  L.push(`- 时间：${new Date().toISOString()}；链路：本机 8080 → 运营商（RPM 闸门/failover/重试全真）`)
  L.push(`- 样本：${recs.length} 次（${targets.length} 个模型 × ${SCENARIOS.length} 场景）；成功 ${ok.length} / 失败 ${bad.length}`)
  if (A.length) {
    L.push('')
    L.push('## 场景A：短回答延迟（首字节 = 软件+网络+上游排队+首字）')
    L.push('')
    L.push('| 指标 | 数值 |')
    L.push('|---|---|')
    L.push(`| 首字节 中位 / p90 | ${pct(A.map(r => r.first_byte_ms || 0), 0.5)}ms / ${pct(A.map(r => r.first_byte_ms || 0), 0.9)}ms |`)
    L.push(`| 端到端 中位 / p90 | ${pct(A.map(r => r.total_ms || 0), 0.5)}ms / ${pct(A.map(r => r.total_ms || 0), 0.9)}ms |`)
    L.push(`| 服务端实测首字(gen前) 最小值≈软件+网络地板 | ${Math.min(...A.map(r => r.first_byte_ms || 9e9))}ms |`)
  }
  if (B.length) {
    L.push('')
    L.push('## 场景B：生成吞吐（数到 80）')
    L.push('')
    L.push('| 指标 | 数值 |')
    L.push('|---|---|')
    L.push(`| tok/s 中位 / p10 | ${pct(B.map(r => r.tok_per_s || 0), 0.5)} / ${pct(B.map(r => r.tok_per_s || 0), 0.1)} |`)
    L.push(`| 端到端 中位 / p90 | ${pct(B.map(r => r.total_ms || 0), 0.5)}ms / ${pct(B.map(r => r.total_ms || 0), 0.9)}ms |`)
  }
  if (bad.length) {
    L.push('')
    L.push('## 失败分布')
    L.push('')
    for (const [k, n] of Object.entries(failGroups)) L.push(`- ${k}：${n}`)
  }
  L.push('')
  L.push('## 全量明细（按场景A端到端排序）')
  L.push('')
  L.push('| 模型 | 服务方 | 场景A首字 | 场景A全程 | 场景B tok/s | 场景B全程 | 限流 | failover | 备注 |')
  L.push('|---|---|---|---|---|---|---|---|---|')
  const byModel = new Map()
  for (const r of recs) {
    if (!byModel.has(r.model)) byModel.set(r.model, {})
    byModel.get(r.model)[r.scenario] = r
  }
  const rows = [...byModel.entries()].sort((x, y) => (x[1].latency?.total_ms || 9e9) - (y[1].latency?.total_ms || 9e9))
  for (const [m, s] of rows) {
    const a = s.latency || {}
    const b = s.throughput || {}
    const note = a.error || b.error ? `⚠ ${a.error || ''} ${b.error || ''}`.trim() : ''
    L.push(`| ${m} | ${a.served_provider || b.served_provider || '-'} | ${a.first_byte_ms ?? '-'}ms | ${a.total_ms ?? '-'}ms | ${b.tok_per_s ?? '-'} | ${b.total_ms ?? '-'}ms | ${(a.rl_waits || 0) + (b.rl_waits || 0)} | ${(a.failovers || 0) + (b.failovers || 0)} | ${note} |`)
  }
  return L.join('\n')
}

// —— 主流程 ——
if (process.argv.includes('--report')) {
  const recs = existsSync(JSONL) ? readFileSync(JSONL, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
  writeFileSync(REPORT, buildReport(recs))
  console.log(`报告：${REPORT}（${recs.length} 条）`)
  process.exit(0)
}

const done = new Set(
  existsSync(JSONL) ? readFileSync(JSONL, 'utf-8').trim().split('\n').filter(Boolean).map((l) => { try { const r = JSON.parse(l); return `${r.model}|${r.scenario}` } catch { return '' } }) : [],
)
const todo = []
for (const t of targets) for (const s of SCENARIOS) if (!done.has(`${t.model}|${s.id}`)) todo.push({ ...t, scenario: s })
console.log(`已完成 ${done.size}，待跑 ${todo.length}`)

let i = 0
const CONC = 2
async function worker() {
  while (i < todo.length) {
    const item = todo[i++]
    const rec = await runOne(item.providerId, item.model, item.scenario)
    appendFileSync(JSONL, JSON.stringify(rec) + '\n')
    const tag = rec.error ? `✗ ${rec.error.slice(0, 60)}` : `首字 ${rec.first_byte_ms}ms 全程 ${rec.total_ms}ms${rec.tok_per_s ? ` ${rec.tok_per_s}tok/s` : ''}${rec.failovers ? ` ⚠failover×${rec.failovers}→${rec.served_model}` : ''}`
    console.log(`[${i}/${todo.length}] ${item.model} · ${item.scenario.id}: ${tag}`)
    await sleep(400)
  }
}
await Promise.all(Array.from({ length: CONC }, worker))

const all = readFileSync(JSONL, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
writeFileSync(REPORT, buildReport(all))
console.log(`\n完成。报告：${REPORT}`)
