// 视觉交付 Completion Gate 端到端测试：真实 startServer + mock OpenAI 上游 + 本机无头 Chrome 截票据预览页。
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeAllCdpBrowsers, findChromeExecutable } from './src/lib/tools/cdpBrowser.ts'

if (!findChromeExecutable()) {
  console.log('本机未找到 Chrome/Edge 可执行文件，跳过视觉门禁无头浏览器测试（不报错）')
  process.exit(0)
}

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { startServer } = await import('./src/index.ts')

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}`, detail) }
}

const sseChunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const usageChunk = () => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 800, completion_tokens: 40 } })}\n\n`
const toolSse = (id, name, args) => sseChunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls') + usageChunk() + 'data: [DONE]\n\n'
const textSse = (t) => sseChunk({ content: t }, 'stop') + usageChunk() + 'data: [DONE]\n\n'

const htmlContent = `<!doctype html><html><head><title>gate-demo</title></head><body style="margin:0;background:#123456"><canvas id="c" width="320" height="200"></canvas><div style="color:#fff">PYRAMID OK</div><script>const x=document.getElementById('c').getContext('2d');x.fillStyle='#ffcc66';x.fillRect(20,20,200,120);</script></body></html>`
const upstreamBodies = []
let callIdx = 0

const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  upstreamBodies.push(body)
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  callIdx += 1
  if (callIdx === 1) {
    res.write(toolSse('tc_w1', 'ws_write_file', { path: 'index.html', content: htmlContent }))
  } else if (callIdx === 2) {
    res.write(toolSse('tc_p1', 'ws_preview', { url: 'index.html' }))
  } else if (callIdx === 3) {
    res.write(textSse('页面已经写好并打开预览了，画面效果非常棒。'))
  } else if (callIdx === 4) {
    res.write(toolSse('tc_s1', 'ws_browser', { action: 'screenshot' }))
  } else {
    res.write(textSse('已完成并亲眼截图确认画面渲染正常。'))
  }
  res.write('data: [DONE]\n\n')
  res.end()
})

await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const upPort = upstream.address().port
const root = mkdtempSync(join(tmpdir(), 'aivoice-visgate-'))
const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-visgate-ws-'))
writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: 'visgatetok', model: 'mock-visual', perm_mode: 'full', compact_in_turn: false,
  providers: [{ id: 'mockvis', name: 'MockVis', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models: ['mock-visual'] }],
  routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
}))
const db = new Database(join(root, 'sessions.db'))
db.exec('CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, path TEXT, name TEXT, ts REAL)')
db.prepare('INSERT OR REPLACE INTO workspaces(id, path, name, ts) VALUES(?,?,?,?)').run('wsvis1', wsDir, 'wsvis', Date.now() / 1000)
db.close()

const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
const base = `http://127.0.0.1:${srv.port}`
const H = { 'X-Access-Token': 'visgatetok', 'Content-Type': 'application/json' }

try {
  const res = await fetch(`${base}/api/chat/start`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ conv_id: 'conv_visual_gate', ws_id: 'wsvis1', max_rounds: 30, compact_in_turn: false, messages: [{ role: 'user', content: '帮我写一个 Canvas 网页动画页面并预览看效果' }] }),
  })
  const raw = await res.text()
  const statuses = raw.split('\n').filter((l) => l.startsWith('data: ') && l.includes('"status"')).map((l) => { try { const o = JSON.parse(l.slice(6)); return o.status + (o.reason ? ':' + o.reason : '') } catch { return '' } }).filter(Boolean)
  const shotToolOut = (upstreamBodies[4]?.messages || []).find((m) => m.role === 'tool' && m.tool_call_id === 'tc_s1')?.content
  check('不看图直接收尾被视觉证据门禁拦截一次并补看真实截图后交付', raw.includes('visual_no_screenshot') && raw.includes('已完成并亲眼截图确认画面渲染正常') && callIdx === 5, `callIdx=${callIdx} statuses=${JSON.stringify(statuses)} shotTool=${String(shotToolOut).slice(0, 1200)}`)
  check('拦截门禁时保留工具（未拔 payload.tools）', Array.isArray(upstreamBodies[3]?.tools) && upstreamBodies[3].tools.some((t) => t?.function?.name === 'ws_browser'))

  const shotMsg = (upstreamBodies[4]?.messages || []).filter((m) => Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url'))
  check('第 5 轮上游收到无头浏览器真实截图图片输入', shotMsg.length >= 1, JSON.stringify(upstreamBodies[4]?.messages?.slice(-2)).slice(0, 300))

  const tailMsgs = upstreamBodies[4]?.messages || []
  const roles = tailMsgs.filter((m) => m.role === 'user').map((m) => tailMsgs.indexOf(m))
  const prevNonToolRoles = tailMsgs.map((m, idx) => ({ m, idx })).filter((x) => x.m.role !== 'tool')
  let alt = true
  for (let i = 1; i < prevNonToolRoles.length; i++) {
    if (prevNonToolRoles[i].m.role === 'user' && prevNonToolRoles[i - 1].m.role === 'user') alt = false
  }
  check('门禁补写 assistant 原正文后无相邻 user 消息', alt && roles.length > 0, JSON.stringify(prevNonToolRoles.map((x) => x.m.role)))
} finally {
  await closeAllCdpBrowsers()
  await srv.close()
  await new Promise((r) => upstream.close(r))
}

console.log(`\nresult: ${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
