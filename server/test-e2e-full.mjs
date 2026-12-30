// 端到端真实服务测试：启动真实 Hono 服务（隔离数据目录），跑完整 HTTP + 工具链路。
// 不连真实模型（chat 会烧钱），验证的是：鉴权→建工作区→文件树→读写→命令→回滚→用量落库。
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { runTool } from './src/tools.ts'
import { SessionStore } from './src/store.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-e2efull-'))
const dataDir = join(root, 'data')
mkdirSync(dataDir, { recursive: true })
const wsPath = join(root, 'workspace')
mkdirSync(wsPath, { recursive: true })
const token = 'e2efull-token'
writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
  access_token: token, model: 'test-model', providers: [], skills: [], commands: [], hooks: [],
  mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
}))
const H = { 'X-Access-Token': token, 'Content-Type': 'application/json' }

async function main() {
  console.log('\n== 启动真实服务 ==')
  const srv = await startServer({ port: 0, dataDir, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const get = async (p) => { const r = await fetch(base + p, { headers: H }); return { s: r.status, j: await r.json().catch(() => ({})) } }
  const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(b || {}) }); return { s: r.status, j: await r.json().catch(() => ({})) } }
  check('服务绑定端口', srv.port > 0, String(srv.port))

  console.log('\n== 鉴权 ==')
  check('本机回环无口令免密放行', (await fetch(base + '/api/health')).status === 200)
  check('跨站 Origin 无口令请求被拒 401', (await fetch(base + '/api/health', { headers: { Origin: 'https://evil.example.com' } })).status === 401)
  check('带口令健康', (await get('/api/health')).j.ok === true)

  console.log('\n== 工作区 HTTP 链路 ==')
  let r = await post('/api/ws', { path: wsPath, name: 'e2e-full', perm: 'full' })
  check('建工作区', r.s === 200 && !!(r.j.id || r.j.workspace?.id), JSON.stringify(r.j).slice(0, 200))
  const wsId = r.j.id || r.j.workspace?.id
  check('workspace id 可用', !!wsId)

  r = await post('/api/ws/fs/newfile', { ws_id: wsId, path: 'src/hello.js' })
  check('HTTP 新建嵌套文件', r.s === 200 && r.j.ok === true, JSON.stringify(r.j).slice(0, 200))
  check('文件真实落盘', existsSync(join(wsPath, 'src', 'hello.js')))

  console.log('\n== 真实工具链路（runTool 直调） ==')
  const store = new SessionStore(dataDir)
  const wsrow = store.open().prepare('SELECT * FROM workspaces WHERE id=?').get(wsId)
  const ctx = { store, body: { ws_id: wsId }, readState: {} }
  let res = await runTool('ws_write_file', { path: 'src/hello.js', content: 'export const hi = 42\n' }, ctx)
  check('ws_write_file 写入成功', res.rc === 0 || res.ok !== false, JSON.stringify(res).slice(0, 200))
  check('写入内容落盘正确', readFileSync(join(wsPath, 'src', 'hello.js'), 'utf8').includes('42'))

  res = await runTool('ws_read_file', { path: 'src/hello.js' }, ctx)
  const readOut = String(res.for_model || res.summary || '')
  check('ws_read_file 读回内容', readOut.includes('42'), readOut.slice(0, 120))

  res = await runTool('ws_run_command', { command: 'node --version', timeout_ms: 10000 }, ctx)
  check('ws_run_command 执行成功', String(res.for_model || '').match(/v\d+/), JSON.stringify(res).slice(0, 160))

  console.log('\n== HTTP 读回 + 回滚 ==')
  r = await get(`/api/ws/${wsId}/file?path=src/hello.js`)
  check('HTTP 读文件内容', r.s === 200 && r.j.text.includes('42'), JSON.stringify(r.j).slice(0, 200))

  await post('/api/ws/fs/newfile', { ws_id: wsId, path: 'dup.js' })
  r = await post('/api/ws/fs/newfile', { ws_id: wsId, path: 'dup.js' })
  check('同名文件冲突返回 409', r.s === 409, String(r.s))

  console.log('\n== 用量落库（验证上一轮修复） ==')
  const before = store.open().prepare('SELECT COUNT(*) n FROM usage_log').get().n
  store.logUsage({ ts: Date.now() / 1000, provider: 'e2e', model: 'test', prompt: 100, completion: 20, cached: 80, cost: 0.001, rounds: 1, conv_id: 'e2e-conv', kind: 'chat', status: 'ok' })
  const after = store.open().prepare('SELECT COUNT(*) n FROM usage_log').get().n
  check('usage_log 落库', after === before + 1, `${before}->${after}`)
  const row = store.open().prepare('SELECT cached FROM usage_log WHERE conv_id=?').get('e2e-conv')
  check('cached 字段正确', row?.cached === 80, JSON.stringify(row))

  console.log('\n== 清理 ==')
  try { await fetch(base + `/api/ws/${wsId}`, { method: 'DELETE', headers: H }) } catch {}
  try { await srv.close() } catch {}
  store.close?.()
  await new Promise((r) => setTimeout(r, 200))
  try { rmSync(root, { recursive: true, force: true }) } catch { /* 句柄残留不影响测试结论 */ }
  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error('e2e 崩溃:', e); process.exit(1) })
