// 内部思考档位路由回归测试：消化轮（只读/检索工具后）降 low，主推理轮保持用户档位。
// 起本地模拟 OpenAI 上游，检查每轮实际发出的 reasoning_effort，不连真实模型。
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { startServer } = await import('./src/index.ts')

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}
const sseChunk = (delta, finish = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const usageChunk = () =>
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`

let mode = ''
const requests = []
const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  requests.push({ mode, body })
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const n = requests.filter((r) => r.mode === mode).length
  const toolCall = (name, args, id) => sseChunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
  if (mode === 'digest-read') {
    // 轮1：调只读 ws_read_file；轮2：调写 ws_write_file（验证写工具前的轮次不被降档）；轮3：最终答案
    if (n === 1) res.write(toolCall('ws_read_file', { path: 'notes.txt' }, 'c1'))
    else if (n === 2) res.write(toolCall('ws_write_file', { path: 'out.txt', content: 'ok' }, 'c2'))
    else res.write(sseChunk({ content: '最终答案' }, 'stop'))
  } else if (mode === 'digest-mixed') {
    // 轮1：同一轮混合只读+写工具 → 下一轮绝不降档
    if (n === 1) {
      const calls = [
        { index: 0, id: 'c1', type: 'function', function: { name: 'ws_read_file', arguments: JSON.stringify({ path: 'notes.txt' }) } },
        { index: 1, id: 'c2', type: 'function', function: { name: 'ws_write_file', arguments: JSON.stringify({ path: 'out.txt', content: 'ok' }) } },
      ]
      res.write(sseChunk({ tool_calls: calls }, 'tool_calls'))
    } else res.write(sseChunk({ content: '混合结论' }, 'stop'))
  } else if (mode === 'digest-pdf') {
    if (n === 1) res.write(toolCall('ws_sheet_query', { file_id: 'x', action: 'rows' }, 'c1'))
    else res.write(sseChunk({ content: '表格结论' }, 'stop'))
  } else if (mode === 'plain-final') {
    res.write(sseChunk({ content: '直接回答' }, 'stop'))
  }
  res.write(usageChunk())
  res.write('data: [DONE]\n\n')
  res.end()
})

async function runChat(base, H, convId, extra = {}) {
  const res = await fetch(`${base}/api/chat/start`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ conv_id: convId, messages: [{ role: 'user', content: '测试一下' }], thinking: 'high', ...extra }),
  })
  const text = await res.text()
  const events = []
  for (const block of text.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    try { events.push(JSON.parse(line.slice(5).trim())) } catch { /* ignore */ }
  }
  return events
}

async function main() {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const root = mkdtempSync(join(tmpdir(), 'aivoice-thinkroute-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-thinkroute-ws-'))
  writeFileSync(join(root, 'notes.txt'), 'hello')
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    access_token: 'routetoken', model: 'mock-model', perm_mode: 'full',
    providers: [{ id: 'mock1', name: 'MockRelay', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models: ['mock-model'] }],
    routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))
  const db = new Database(join(root, 'sessions.db'))
  db.exec('CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, path TEXT, name TEXT, ts REAL)')
  db.prepare('INSERT OR REPLACE INTO workspaces(id, path, name, ts) VALUES(?,?,?,?)').run('ws1', wsDir, 'route-ws', Date.now() / 1000)
  db.close()
  const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'routetoken', 'Content-Type': 'application/json' }

  try {
    console.log('\n== 只读工具后的消化轮降档，主推理轮保持用户档 ==')
    mode = 'digest-read'; requests.length = 0
    let evs = await runChat(base, H, 'conv_read', { ws_id: 'ws1' })
    let calls = requests.filter((r) => r.mode === 'digest-read')
    console.log('   各轮档位:', calls.map((c) => c.body.reasoning_effort).join(' → '))
    check('主推理轮(第1轮)保持 high', calls[0]?.body.reasoning_effort === 'high', JSON.stringify(calls[0]?.body.reasoning_effort))
    check('只读工具后的轮次(第2轮)降 low', calls[1]?.body.reasoning_effort === 'low', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))
    check('第2轮又是写工具 → 第3轮恢复 high（写前不降）', calls[2]?.body.reasoning_effort === 'high', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))
    check('最终拿到正文', evs.some((e) => e.delta === '最终答案'), JSON.stringify(evs.map((e) => e.delta || e.status)))

    console.log('\n== 混合工具轮（含写操作）不降档 ==')
    mode = 'digest-mixed'; requests.length = 0
    evs = await runChat(base, H, 'conv_mixed', { ws_id: 'ws1' })
    calls = requests.filter((r) => r.mode === 'digest-mixed')
    console.log('   各轮档位:', calls.map((c) => c.body.reasoning_effort).join(' → '))
    check('同一轮混入写工具 → 下一轮不降档', calls[1]?.body.reasoning_effort === 'high', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))

    console.log('\n== 表格/检索类工具同样降档 ==')
    mode = 'digest-pdf'; requests.length = 0
    evs = await runChat(base, H, 'conv_pdf', { ws_id: 'ws1' })
    calls = requests.filter((r) => r.mode === 'digest-pdf')
    console.log('   各轮档位:', calls.map((c) => c.body.reasoning_effort).join(' → '))
    check('ws_sheet_query 后的消化轮降 low', calls[1]?.body.reasoning_effort === 'low', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))

    console.log('\n== 无工具直达：首轮保持用户档 ==')
    mode = 'plain-final'; requests.length = 0
    await runChat(base, H, 'conv_plain', { ws_id: 'ws1' })
    calls = requests.filter((r) => r.mode === 'plain-final')
    check('纯问答首轮保持 high', calls[0]?.body.reasoning_effort === 'high', JSON.stringify(calls[0]?.body.reasoning_effort))

    console.log('\n== persistent 长任务：主推理保持强档，消化轮降档 ==')
    mode = 'digest-pdf'; requests.length = 0
    await runChat(base, H, 'conv_persistent', { ws_id: 'ws1', thinking: 'persistent' })
    calls = requests.filter((r) => r.mode === 'digest-pdf')
    console.log('   各轮档位:', calls.map((c) => c.body.reasoning_effort).join(' → '))
    // persistent 映射到 xhigh 预算(32k)，该 provider 归一到 high；
    // 关键是：主推理轮保持强档、只读工具后的消化轮降到 low。
    check('persistent 主推理轮保持强档', calls[0]?.body.reasoning_effort === 'high', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))
    check('persistent 消化轮降 low（不再烧 32k 看工具结果）', calls[1]?.body.reasoning_effort === 'low', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))

    console.log('\n== xhigh 强档同样在消化轮降档 ==')
    mode = 'digest-pdf'; requests.length = 0
    await runChat(base, H, 'conv_xhigh', { ws_id: 'ws1', thinking: 'xhigh' })
    calls = requests.filter((r) => r.mode === 'digest-pdf')
    check('xhigh 消化轮降 low', calls[1]?.body.reasoning_effort === 'low', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))
  } finally {
    await srv.close()
    await new Promise((r) => upstream.close(r))
  }
  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exitCode = fail ? 1 : 0
}
main().catch((e) => { console.error(e); process.exitCode = 1 })
