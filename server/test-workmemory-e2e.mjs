// 跨轮工作记忆端到端回归（mock 上游，不连真实模型）：
//   第 1 轮：写文件 + 跑语法检查 → 回合结束把工作记忆落进 snapshot；
//   第 2 轮：请求尾部注入 <work_memory>，模型无需重新探索就能知道改过什么、跑过什么。
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const sseChunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const usageChunk = (prompt = 120, completion = 12) => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } })}\n\n`

let phase = 1
let reqInPhase = 0
const captured = []

const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  captured.push({ phase, body })
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const done = () => { res.write('data: [DONE]\n\n'); res.end() }

  if (phase === 1) {
    reqInPhase += 1
    if (reqInPhase === 1) {
      res.write(sseChunk({ tool_calls: [{ index: 0, id: 'call_write_1', type: 'function', function: { name: 'ws_write_file', arguments: JSON.stringify({ path: 'a.js', content: 'console.log(1)\n' }) } }] }))
      res.write(sseChunk({}, 'tool_calls'))
      res.write(usageChunk())
      return done()
    }
    if (reqInPhase === 2) {
      res.write(sseChunk({ tool_calls: [{ index: 0, id: 'call_cmd_1', type: 'function', function: { name: 'ws_run_command', arguments: JSON.stringify({ command: 'node --check a.js' }) } }] }))
      res.write(sseChunk({}, 'tool_calls'))
      res.write(usageChunk())
      return done()
    }
    res.write(sseChunk({ content: '已完成：写入 a.js 并通过语法检查。' }, 'stop'))
    res.write(usageChunk())
    return done()
  }

  // 第 2 轮：直接给结论（测试重点在请求里有没有工作记忆）
  res.write(sseChunk({ content: '你刚才改了 a.js，并跑了 node --check a.js。' }, 'stop'))
  res.write(usageChunk())
  return done()
})

async function readSSE(res) {
  const text = await res.text()
  const events = []
  for (const block of text.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    const raw = line.slice(5).trim()
    if (!raw || raw === '[DONE]') continue
    try { events.push(JSON.parse(raw)) } catch { /* ignore */ }
  }
  return events
}

async function main() {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const root = mkdtempSync(join(tmpdir(), 'aivoice-mem-e2e-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-mem-e2e-ws-'))
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    access_token: 'memtoken', model: 'mock-model', perm_mode: 'bypass',
    providers: [{ id: 'mock1', name: 'MockRelay', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models: ['mock-model'] }],
    routing: { model_locked: true },
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))
  const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'memtoken', 'Content-Type': 'application/json' }
  try {
    const wsRes = await fetch(`${base}/api/ws`, { method: 'POST', headers: H, body: JSON.stringify({ path: wsDir, name: 'mem-ws', perm: 'full' }) })
    const ws = await wsRes.json()
    check('评测工作区创建成功', !!ws?.id, JSON.stringify(ws))

    console.log('\n== 第 1 轮：写文件 + 跑命令，工作记忆落盘 ==')
    const r1 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ conv_id: 'conv_mem', ws_id: ws.id, tools: true, messages: [{ role: 'user', content: '建一个 a.js 并检查语法' }] }),
    })
    const evs1 = await readSSE(r1)
    check('第 1 轮正常产出正文', evs1.some((e) => typeof e.delta === 'string' && e.delta.includes('已完成')), JSON.stringify(evs1.map((e) => e.status || e.delta || e.error)))
    const snap = srv.sessions.snapshotGet('conv_mem')
    const wm = snap?.workMemory
    check('snapshot 写入 workMemory', !!wm, JSON.stringify(snap))
    check('记录已改动文件 a.js', wm?.modified?.some((x) => x.path === 'a.js'), JSON.stringify(wm?.modified))
    check('记录已跑命令与退出码', wm?.commands?.some((x) => /node --check a\.js/.test(x.cmd) && x.exit === 0), JSON.stringify(wm?.commands))

    console.log('\n== 第 2 轮：尾部注入 <work_memory>，不污染 system 前缀 ==')
    phase = 2
    const r2 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        conv_id: 'conv_mem', ws_id: ws.id, tools: true,
        messages: [
          { role: 'user', content: '建一个 a.js 并检查语法' },
          { role: 'assistant', content: '已完成：写入 a.js 并通过语法检查。' },
          { role: 'user', content: '刚才你改了哪个文件？' },
        ],
      }),
    })
    const evs2 = await readSSE(r2)
    const sent = captured.find((c) => c.phase === 2)?.body?.messages || []
    const sys = sent.filter((m) => m.role === 'system').map((m) => String(m.content || '')).join('\n')
    const lastUser = String(sent[sent.length - 1]?.content || '')
    check('系统提示不含工作记忆（前缀缓存稳定）', !sys.includes('<work_memory>'), sys.slice(-300))
    check('最后一条用户消息带 <work_memory>', lastUser.includes('<work_memory>'), lastUser.slice(-600))
    check('记忆里含已改动文件与命令', lastUser.includes('a.js') && /node --check a\.js/.test(lastUser), lastUser.slice(-600))
    check('尾部同时带上一轮工具轨迹', lastUser.includes('<last_turn_trace>') && /ws_run_command/.test(lastUser), lastUser.slice(-800))
    check('第 2 轮正常回答', evs2.some((e) => typeof e.delta === 'string' && e.delta.includes('a.js')), JSON.stringify(evs2.map((e) => e.delta || e.status)))

    console.log('\n== 新会话不串记忆 ==')
    phase = 2
    const r3 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ conv_id: 'conv_other', ws_id: ws.id, tools: true, messages: [{ role: 'user', content: '你好' }] }),
    })
    await readSSE(r3)
    const sent3 = captured.filter((c) => c.phase === 2).pop()?.body?.messages || []
    const lastUser3 = String(sent3[sent3.length - 1]?.content || '')
    check('别的会话不注入本会话工作记忆', !lastUser3.includes('<work_memory>'), lastUser3.slice(-300))

    console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  } finally {
    try { await srv.close() } catch { /* ignore */ }
    upstream.close()
  }
  setTimeout(() => process.exit(fail ? 1 : 0), 150)
}
main().catch((e) => { console.error(e); process.exit(2) })
