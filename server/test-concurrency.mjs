// 并发压力测试：真实服务 + 并发 HTTP 请求，验证不崩、不串数据、无竞态。
// 不连真实模型，聚焦同步路由的并发安全与数据一致性。
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-conc-'))
const dataDir = join(root, 'data')
mkdirSync(dataDir, { recursive: true })
const token = 'conc-token'
writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
  access_token: token, model: 'test', providers: [], skills: [], commands: [], hooks: [],
  mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
}))
const H = { 'X-Access-Token': token, 'Content-Type': 'application/json' }

async function main() {
  const srv = await startServer({ port: 0, dataDir, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(b || {}) }); return { s: r.status, j: await r.json().catch(() => ({})) } }
  const get = async (p) => { const r = await fetch(base + p, { headers: H }); return { s: r.status, j: await r.json().catch(() => ({})) } }

  console.log('\n== 并发 sync 上行（30 路） ==')
  const convs = Array.from({ length: 30 }, (_, i) => ({ id: `conc_conv_${i}`, title: `并发${i}`, ts: Date.now() + i, messages: [{ role: 'user', content: `消息${i}` }] }))
  const ups = await Promise.all(convs.map((c) => post('/api/sync', { convs: [c], device: 'conc' })))
  check('30 路并发上行全成功', ups.every((r) => r.s === 200 && r.j.ok), `${ups.filter((r) => r.s === 200).length}/30`)

  const down = await post('/api/sync', { rev: 0, device: 'conc-reader' })
  const ids = new Set((down.j.convs || []).map((c) => c.id))
  check('30 条会话全落库', convs.every((c) => ids.has(c.id)), `${ids.size} 条`)
  check('无重复会话', (down.j.convs || []).length === new Set((down.j.convs || []).map((c) => c.id)).size)

  console.log('\n== 并发 usage 落库（50 路，直调 store） ==')
  const { SessionStore } = await import('./src/store.ts')
  const store = new SessionStore(dataDir)
  const before = store.open().prepare('SELECT COUNT(*) n FROM usage_log').get().n
  // better-sqlite3 是同步的，用 Promise.all 模拟并发调度，验证无异常、无丢行
  const results = await Promise.all(Array.from({ length: 50 }, async (_, i) => {
    try {
      store.logUsage({ ts: Date.now() / 1000, provider: 'conc', model: 'm', prompt: 100 + i, completion: 10, cached: 50, cost: 0.001, rounds: 1, conv_id: `conc_usage_${i}`, kind: 'chat', status: 'ok' })
      return true
    } catch { return false }
  }))
  check('50 路 usage 落库无异常', results.every(Boolean))
  const after = store.open().prepare('SELECT COUNT(*) n FROM usage_log').get().n
  check('50 行全部落库无丢失', after - before === 50, `${before}->${after}`)
  store.close?.()

  console.log('\n== 并发读一致性 ==')
  const reads = await Promise.all(Array.from({ length: 20 }, () => get('/api/health')))
  check('20 路并发健康检查全 200', reads.every((r) => r.s === 200))
  check('服务在并发后仍健康', (await get('/api/health')).j.ok === true)

  try { await srv.close() } catch {}
  await new Promise((r) => setTimeout(r, 200))
  try { rmSync(root, { recursive: true, force: true }) } catch {}
  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error('并发测试崩溃:', e); process.exit(1) })
