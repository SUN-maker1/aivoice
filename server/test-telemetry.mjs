// 耗时埋点 / 用量聚合 / 模型测速 测试（全离线：mock SSE 服务，不烧真实 API）。
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { SessionStore } from './src/store.ts'
import { summarizeUsage } from './src/lib/llm/usageStats.ts'
import { runSpeedtest } from './src/lib/llm/speedtest.ts'
import { createApp } from './src/index.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

function startMock() {
  const seen = new Map()
  const srv = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer test-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'bad key' } }))
        return
      }
      const j = JSON.parse(raw || '{}')
      const prefix = String(j.messages?.[0]?.content || '')
      const n = (seen.get(prefix) || 0) + 1
      seen.set(prefix, n)
      const cached = n > 1 ? 1800 : 0
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      let i = 0
      const send = () => {
        if (i === 0) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'o' } }] })}\n\n`)
        else if (i === 1) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'k' }, finish_reason: 'stop' }] })}\n\n`)
        else if (i === 2) res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 2000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: cached } } })}\n\n`)
        else { res.write('data: [DONE]\n\n'); res.end(); return }
        i += 1
        setTimeout(send, 25)
      }
      setTimeout(send, 60)
    })
  })
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, seen })))
}

async function main() {
  console.log('\n== summarizeUsage 聚合 ==')
  const now = Date.now() / 1000
  const rows = [
    { ts: now, provider: 'AMD', model: 'Hy4-flash', prompt: 1000, completion: 100, cached: 800, cost: 0.01, rounds: 3, kind: 'chat', ttft_ms: 2000, ttft_avg_ms: 1200, gen_ms: 5000, tps: 20, retries: 1, retry_reasons: '5xx', failovers: 0, status: 'ok', conv_id: 'c1' },
    { ts: now - 86400, provider: 'AMD', model: 'Hy4-flash', prompt: 500, completion: 50, cached: 0, cost: null, rounds: 1, kind: 'chat', ttft_ms: 4000, ttft_avg_ms: 4000, gen_ms: 2000, tps: 25, retries: 0, retry_reasons: '', failovers: 1, status: 'error', conv_id: 'c2' },
    { ts: now - 172800, provider: 'KIMI', model: 'kimi-k2', prompt: 200, completion: 20, cached: 0, cost: 0.002, rounds: 0, kind: 'summary', ttft_ms: 0, ttft_avg_ms: 0, gen_ms: 0, tps: 0, retries: 0, retry_reasons: '', failovers: 0, status: 'ok', conv_id: '' },
  ]
  const s = summarizeUsage(rows, { recentLimit: 2 })
  check('total 请求数与 token 合计', s.total.requests === 3 && s.total.prompt === 1700 && s.total.completion === 170 && s.total.cached === 800, JSON.stringify(s.total))
  check('total 未计价计数', s.total.unpriced === 1)
  check('total 平均首字 / 加权 TPS', s.total.avg_ttft_ms === 3000 && s.total.avg_tps === 21.7, JSON.stringify(s.total))
  check('total 重试 / 切换 / 状态统计', s.total.retries === 1 && s.total.failovers === 1 && s.total.ok === 2 && s.total.errors === 1)
  check('by_model 按模型聚合', s.by_model.length === 2 && s.by_model[0].model === 'Hy4-flash' && s.by_model[0].requests === 2 && s.by_model[0].priced === false, JSON.stringify(s.by_model))
  check('by_model 平均首字与 TPS', s.by_model[0].avg_ttft_ms === 3000 && s.by_model[0].avg_tps === 21.7, JSON.stringify(s.by_model[0]))
  check('by_day 按本地日聚合', s.by_day.length >= 2 && s.by_day[0].tokens === 220, JSON.stringify(s.by_day))
  check('recent 截断并带缓存比例', s.recent.length === 2 && s.recent[0].cached_pct === 80 && s.recent[0].ttft_ms === 2000 && s.recent[0].retry_reasons === '5xx', JSON.stringify(s.recent[0]))
  check('旧数据缺字段兜底不崩', summarizeUsage([{ ts: now, provider: 'x', model: 'y', prompt: 10, completion: 2, cached: 0, cost: 0 }]).total.avg_ttft_ms === 0)

  console.log('\n== usage_log 迁移与新列落库 ==')
  const oldRoot = mkdtempSync(join(tmpdir(), 'aivoice-tel-old-'))
  const oldDb = new Database(join(oldRoot, 'sessions.db'))
  oldDb.exec(`CREATE TABLE usage_log(id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, provider TEXT, model TEXT, prompt INTEGER, completion INTEGER, cached INTEGER, cost REAL, rounds INTEGER, conv_id TEXT);
    CREATE TABLE sync_state(id INTEGER PRIMARY KEY CHECK(id=1), rev INTEGER DEFAULT 0);`)
  oldDb.close()
  const st = new SessionStore(oldRoot)
  st.logUsage({
    ts: now, provider: 'AMD', model: 'Hy4-flash', prompt: 100, completion: 10, cached: 50, cost: 0.01, rounds: 2, conv_id: 'c1', kind: 'chat',
    ttft_ms: 1234, ttft_avg_ms: 900, gen_ms: 4321, tps: 12.5, retries: 2, retry_reasons: '5xx,429', failovers: 1, status: 'ok',
  })
  const row = st.open().prepare('SELECT * FROM usage_log').get()
  check('旧库自动补列并写入耗时字段', row.ttft_ms === 1234 && row.ttft_avg_ms === 900 && row.gen_ms === 4321 && row.tps === 12.5 && row.retries === 2 && row.retry_reasons === '5xx,429' && row.failovers === 1 && row.status === 'ok', JSON.stringify(row))
  st.logUsage({ ts: now, provider: 'p', model: 'm', prompt: 1, completion: 1 })
  const row2 = st.open().prepare('SELECT * FROM usage_log ORDER BY id DESC LIMIT 1').get()
  check('不传耗时字段时用默认值', row2.ttft_ms === 0 && row2.tps === 0 && row2.retry_reasons === '' && row2.status === 'ok', JSON.stringify(row2))
  st.close()

  console.log('\n== 测速（mock SSE） ==')
  const mock = await startMock()
  const prov = { id: 'p1', name: 'mock', base_url: `http://127.0.0.1:${mock.port}/v1`, api_key: 'test-key', models: ['mock-model'] }
  const r = await runSpeedtest(prov, 'mock-model', { timeoutMs: 10000 })
  check('测速成功', r.ok === true && r.model === 'mock-model' && r.provider === 'mock', JSON.stringify(r).slice(0, 300))
  check('冷首字延迟被测到（>=50ms）', r.ttft_ms >= 50 && r.ttft_ms < 5000, String(r.ttft_ms))
  check('生成耗时与 TPS', r.gen_ms >= r.ttft_ms && r.tps > 0 && r.completion_tokens === 20, `gen=${r.gen_ms} tps=${r.tps} c=${r.completion_tokens}`)
  check('纯生成速度剔除首字（decode_tps > tps）', r.decode_tps > 0 && r.decode_tps > r.tps, `decode=${r.decode_tps} tps=${r.tps}`)
  check('暖请求命中缓存（90%）', r.cache_hit_pct === 90 && r.cached_tokens === 1800 && r.warm_ttft_ms >= 50, JSON.stringify({ hit: r.cache_hit_pct, cached: r.cached_tokens, warm: r.warm_ttft_ms }))
  check('两次请求前缀一致（第二次命中）', mock.seen.size === 1 && [...mock.seen.values()][0] === 2, JSON.stringify([...mock.seen.entries()].map(([, v]) => v)))

  const badProv = { ...prov, api_key: 'wrong-key' }
  const rBad = await runSpeedtest(badProv, 'mock-model', { timeoutMs: 10000 })
  check('鉴权失败返回可读错误', rBad.ok === false && /401/.test(rBad.error || '') && /bad key/.test(rBad.detail || ''), JSON.stringify(rBad).slice(0, 300))

  console.log('\n== HTTP 路由：/api/speedtest 与 /api/billing/usage ==')
  const root = mkdtempSync(join(tmpdir(), 'aivoice-tel-route-'))
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    access_token: 'testtoken', model: 'mock-model',
    providers: [{ id: 'p1', name: 'mock', base_url: `http://127.0.0.1:${mock.port}/v1`, api_key: 'test-key', models: ['mock-model'] }],
    skills: [], commands: [], hooks: [], memories: [],
  }))
  const { app, sessions } = createApp({ dataDir: root })
  const H = { 'X-Access-Token': 'testtoken', 'Content-Type': 'application/json' }
  let res = await app.request('/api/speedtest', { method: 'POST', headers: H, body: JSON.stringify({ model: 'mock-model' }) })
  let j = await res.json()
  check('POST /api/speedtest 返回测速指标', res.status === 200 && j.ok === true && j.ttft_ms > 0 && j.tps > 0 && j.cache_hit_pct === 90, JSON.stringify(j).slice(0, 300))
  sessions.logUsage({ ts: now, provider: 'mock', model: 'mock-model', prompt: 2000, completion: 30, cached: 1500, cost: 0.003, rounds: 1, conv_id: 'c1', kind: 'chat', ttft_ms: 800, ttft_avg_ms: 800, gen_ms: 1500, tps: 20, retries: 0, retry_reasons: '', failovers: 0, status: 'ok' })
  res = await app.request('/api/billing/usage?days=30', { headers: H })
  j = await res.json()
  check('GET /api/billing/usage 聚合字段齐全', j.ok === true && j.total && j.total.requests === 1 && j.total.avg_ttft_ms === 800 && Array.isArray(j.by_model) && Array.isArray(j.by_day) && Array.isArray(j.recent) && Array.isArray(j.items), JSON.stringify(j).slice(0, 400))
  check('recent 含耗时与缓存比例', j.recent[0].ttft_ms === 800 && j.recent[0].tps === 20 && j.recent[0].cached_pct === 75, JSON.stringify(j.recent[0]))
  res = await app.request('/api/billing/usage?start=2000-01-01&end=2000-01-02', { headers: H })
  j = await res.json()
  check('start/end 区间过滤生效', j.ok === true && j.total.requests === 0, JSON.stringify(j.total))

  mock.srv.close()
  sessions.close()
  setTimeout(() => { try { rmSync(oldRoot, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }) } catch {} }, 150)

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => process.exit(fail ? 1 : 0), 300)
}
main().catch((e) => { console.error(e); process.exit(2) })
