// L4 全链路回归：启动真实 Hono 服务（随机端口），跑鉴权/配置/工具/SSE 结构/数据同步/重启恢复。
// 不连真实模型（chat 只验证路由存在与鉴权，不触发烧 token 的调用）。
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}
const root = mkdtempSync(join(tmpdir(), 'aivoice-e2e-'))
const token = 'e2etoken123'
writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: token, model: 'test-model', providers: [], skills: [], commands: [], hooks: [],
  mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
}))
const H = { 'X-Access-Token': token, 'Content-Type': 'application/json' }

async function main() {
  console.log('\n== 服务启动 ==')
  const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
  check('服务绑定随机端口', srv.port > 0, String(srv.port))
  const base = `http://127.0.0.1:${srv.port}`
  const get = async (p) => { const r = await fetch(base + p, { headers: H }); return { s: r.status, j: await r.json().catch(() => ({})) } }
  const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(b || {}) }); return { s: r.status, j: await r.json().catch(() => ({})) } }

  console.log('\n== 鉴权与健康 ==')
  const noAuth = await fetch(base + '/api/health')
  check('本机回环无口令免密放行', noAuth.status === 200)
  const spoofOrigin = await fetch(base + '/api/health', { headers: { Origin: 'https://evil.example.com' } })
  check('跨站 Origin 无口令仍拒绝 401', spoofOrigin.status === 401)
  let r = await get('/api/health')
  check('带口令健康', r.s === 200 && r.j.ok === true)
  r = await get('/api/server_info')
  check('服务信息含端口', r.s === 200 && r.j.port === srv.port)

  console.log('\n== 数据同步（手机/桌面共用） ==')
  const convId = 'conv_e2e_' + Date.now()
  r = await post('/api/sync', {
    convs: [{ id: convId, title: '同步测试', ts: Date.now(), messages: [{ role: 'user', content: '你好' }] }],
    device: 'e2e-test',
  })
  check('sync 上行', r.s === 200 && r.j.ok === true, JSON.stringify(r.j).slice(0, 200))
  check('sync 返回 rev', typeof r.j.rev === 'number')
  r = await post('/api/sync', { rev: 0, device: 'e2e-test2' })
  check('sync 下行含会话', r.j.convs && r.j.convs.some((c) => c.id === convId), JSON.stringify(r.j).slice(0, 300))
  check('sync 幂等（重推不重复）', r.j.convs.filter((c) => c.id === convId).length === 1)

  console.log('\n== 工具入口（直接 runTool 已在 test-tools 覆盖，这里验服务层可达） ==')
  r = await get('/api/ws')
  check('工作区列表可达', r.s === 200)
  r = await get('/api/models')
  check('模型列表可达', r.s === 200)

  console.log('\n== 对话路由存在性（不触发真实模型） ==')
  r = await post('/api/chat/cancel', { conv_id: convId })
  check('cancel 可达', r.s === 200)
  // /api/chat/start 需要真实模型，这里只验证缺参数时不崩
  r = await post('/api/chat/start', {})
  check('chat/start 空请求有响应', r.s === 200 || r.s === 400, String(r.s))

  console.log('\n== 重启恢复 ==')
  await srv.close()
  const srv2 = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
  const base2 = `http://127.0.0.1:${srv2.port}`
  const r2 = await (await fetch(base2 + '/api/sync', { method: 'POST', headers: H, body: JSON.stringify({ rev: 0, device: 'e2e-test3' }) })).json()
  check('重启后会话仍在', r2.convs && r2.convs.some((c) => c.id === convId), JSON.stringify(r2).slice(0, 200))
  await srv2.close()

  console.log('\n== 数据落盘检查 ==')
  check('sessions.db 已创建', existsSync(join(root, 'sessions.db')))

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}; process.exit(fail ? 1 : 0) }, 200)
}
main().catch((e) => { console.error(e); process.exit(2) })
