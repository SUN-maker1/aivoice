// 累计输入 token 预算闸默认关闭回归：默认不按累计重发 token 提前停任务；显式传 body.token_soft / token_hard 仍生效。
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { startServer } = await import('./src/index.ts')
const { readWireEvents } = await import('./src/lib/agent/wireLog.ts')

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}`, detail) }
}

const sseChunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const callsByModel = new Map()

const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  const model = String(body.model || '')
  const n = (callsByModel.get(model) || 0) + 1
  callsByModel.set(model, n)
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const usage = { prompt_tokens: 50_000, completion_tokens: 50 } // 无缓存：每轮都是全额新鲜输入，26 轮累计 130 万（旧软/硬闸 60 万/120 万都会触发）
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== 'none'
  if (hasTools && n <= 26) {
    res.write(sseChunk({ tool_calls: [{ index: 0, id: `c_${model}_${n}`, type: 'function', function: { name: 'ws_run_command', arguments: JSON.stringify({ command: `echo step_${n}`, kind: 'cmd' }) } }] }, 'tool_calls'))
  } else {
    res.write(sseChunk({ content: hasTools ? '默认无 token 预算闸完整交付' : '收尾正文已给出' }, 'stop'))
  }
  res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
})

await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const upPort = upstream.address().port
const root = mkdtempSync(join(tmpdir(), 'aivoice-tokoff-'))
const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-tokoff-ws-'))
writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: 'tokoff', model: 'mock-tok-default', perm_mode: 'full',
  providers: [{ id: 'mockto', name: 'MockTO', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models: ['mock-tok-default', 'mock-tok-hard', 'mock-tok-soft'] }],
  routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
}))
const db = new Database(join(root, 'sessions.db'))
db.exec('CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, path TEXT, name TEXT, ts REAL)')
db.prepare('INSERT OR REPLACE INTO workspaces(id, path, name, ts) VALUES(?,?,?,?)').run('wsto', wsDir, 'wsto', Date.now() / 1000)
db.close()

const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
const base = `http://127.0.0.1:${srv.port}`
const H = { 'X-Access-Token': 'tokoff', 'Content-Type': 'application/json' }

async function runChat(model, convId, extra = {}) {
  const res = await fetch(`${base}/api/chat/start`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ conv_id: convId, model, ws_id: 'wsto', thinking: 'high', compact_in_turn: false, messages: [{ role: 'user', content: '连续执行工具直到自己完成交付' }], ...extra }),
  })
  const raw = await res.text()
  const evs = []
  for (const block of raw.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    try { evs.push(JSON.parse(line.slice(5).trim())) } catch {}
  }
  return { raw, evs, wire: readWireEvents(root, convId, 2000) }
}

try {
  const rA = await runChat('mock-tok-default', 'conv_tok_default')
  const endA = rA.wire.filter((e) => e.type === 'turn_end').pop()
  check('默认零缓存累计输入超 130 万也不按 token 软/硬闸强停，跑到模型 26 轮自完交付且无 tool_limit',
    Number(endA?.promptTokens || 0) >= 1_250_000
      && Number(endA?.toolRounds || 0) === 26
      && !rA.evs.some((e) => e.status === 'tool_limit')
      && rA.evs.some((e) => e.delta === '默认无 token 预算闸完整交付'),
    JSON.stringify({ prompt: endA?.promptTokens, rounds: endA?.toolRounds, limits: rA.evs.filter((e) => e.status === 'tool_limit').length }))

  const rB = await runChat('mock-tok-hard', 'conv_tok_exp_hard', { token_hard: 200_000 })
  check('显式传 body.token_hard 时累计输入到 20 万仍立即硬停',
    rB.raw.includes('已达显式硬上限') && !rB.evs.some((e) => e.delta === '默认无 token 预算闸完整交付'), '')

  const rC = await runChat('mock-tok-soft', 'conv_tok_exp_soft', { token_soft: 200_000 })
  const endC = rC.wire.filter((e) => e.type === 'turn_end').pop()
  check('显式传 body.token_soft 时累计输入到 20 万仍触发 tool_limit 收口',
    rC.evs.some((e) => e.status === 'tool_limit') && Number(endC?.toolRounds || 0) < 20 && rC.evs.some((e) => e.delta === '收尾正文已给出'),
    JSON.stringify({ rounds: endC?.toolRounds, statuses: rC.evs.map((e) => e.status || (e.delta ? 'delta:'+String(e.delta).slice(0,12) : '?')) }))
} finally {
  await srv.close()
  await new Promise((r) => upstream.close(r))
}
console.log(`\n=== token 预算默认关闭测试：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
