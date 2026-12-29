// 复刻视觉任务「最后改完代码就撞步数上限被强摘工具」+「旧写文件参数被折叠失忆」端到端回归测试
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeAllCdpBrowsers, findChromeExecutable } from './src/lib/tools/cdpBrowser.ts'

if (!findChromeExecutable()) {
  console.log('本机未找到 Chrome/Edge 可执行文件，跳过视觉上下文测试（不报错）')
  process.exit(0)
}

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { startServer } = await import('./src/index.ts')

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label} -- ${String(detail).slice(0, 500)}`) }
}

const sseChunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const toolSse = (id, name, args) => sseChunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls') + 'data: [DONE]\n\n'
const textSse = (t) => sseChunk({ content: t }, 'stop') + 'data: [DONE]\n\n'
const pad = 'x'.repeat(2600)
let html = `<!doctype html><html><head><meta charset="utf-8"><style>/* ${pad} */</style></head><body><canvas id="c" width="200" height="100"></canvas><script>window.v = 0; const x=document.getElementById('c').getContext('2d');x.fillStyle='#4466aa';x.fillRect(0,0,200,100);</script></body></html>`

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
    res.write(toolSse('w0', 'ws_write_file', { path: 'index.html', content: html }))
  } else if (callIdx === 2) {
    res.write(toolSse('p0', 'ws_preview', { url: 'index.html' }))
  } else if (callIdx === 3) {
    // 先制造一次必失败的 old（验证 chat 循环 handleWriteTool 预检失败也带 quiet:true，不显示红行）
    res.write(toolSse('efail', 'ws_edit_file', { path: 'index.html', edits: [{ old: 'window.v = 99999;', new: 'window.v = 88;' }] }))
  } else if (callIdx <= 6) {
    // 依据落盘文件真实 v 值构造下一段小改
    const fsMod = await import('node:fs')
    const curText = fsMod.readFileSync(join(wsDir, 'index.html'), 'utf8')
    const m = curText.match(/window\.v = (\d+);/)
    const cur = m ? Number(m[1]) : 0
    res.write(toolSse('e' + callIdx, 'ws_edit_file', { path: 'index.html', edits: [{ old: `window.v = ${cur};`, new: `window.v = ${cur + 1};` }] }))
  } else if (callIdx === 7) {
    // 若系统像旧版一样在 max_rounds=6 强摘工具，这一轮模型就根本没法发 screenshot
    res.write(toolSse('s0', 'ws_browser', { action: 'screenshot' }))
  } else {
    res.write(textSse('已完成最后一次截图复检，画面正常。'))
  }
  res.end()
})

await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const root = mkdtempSync(join(tmpdir(), 'aivoice-visctx-'))
const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-visctx-ws-'))
writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: 'visctxtok', model: 'mock-visctx', perm_mode: 'full', compact_in_turn: false,
  providers: [{ id: 'mockvc', name: 'MockVC', base_url: `http://127.0.0.1:${upstream.address().port}/v1`, api_key: 'sk-mock', models: ['mock-visctx'] }],
  routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], tunnel_port: 0, https_port: 0,
}))
const db = new Database(join(root, 'sessions.db'))
db.exec('CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, path TEXT, name TEXT, ts REAL)')
db.prepare('INSERT INTO workspaces VALUES(?,?,?,?)').run('wsvctx', wsDir, 'ws', Date.now() / 1000)
db.close()

const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
try {
  const res = await fetch(`http://127.0.0.1:${srv.port}/api/chat/start`, {
    method: 'POST',
    headers: { 'X-Access-Token': 'visctxtok', 'Content-Type': 'application/json' },
    body: JSON.stringify({ conv_id: 'conv_vctx', ws_id: 'wsvctx', max_rounds: 6, compact_in_turn: false, messages: [{ role: 'user', content: '做一个 HTML 网页动画并保证效果正常' }] }),
  })
  const raw = await res.text()
  const hasToolLimit = raw.split('\n').some((l) => { try { return JSON.parse(l.slice(6)).status === 'tool_limit' } catch { return false } })
  const hasGrace = raw.includes('visual_step_grace')

  const failedEditEv = raw.split('\n').map((l) => { try { return JSON.parse(l.slice(6)) } catch { return null } }).filter(Boolean).map((o) => o.tool).find((t) => t && t.id === 'efail')
  check('循环内写工具预检失败的编辑事件带 quiet:true（前端静音不显示红行）', failedEditEv && failedEditEv.ok === false && failedEditEv.quiet === true, JSON.stringify(failedEditEv))
  check('步数到顶但改后未复检：触发验证宽限而非强摘工具交差', hasGrace && !hasToolLimit && raw.includes('已完成最后一次截图复检'), raw.slice(-400))
  const lastMsgs = upstreamBodies[upstreamBodies.length - 1]?.messages || []
  const firstWriteTc = lastMsgs.flatMap((m) => Array.isArray(m.tool_calls) ? m.tool_calls : []).find((tc) => tc.id === 'w0')
  check('2600 字写文件正文参数在整个上下文保留期内未被折叠成省略号', !!firstWriteTc && firstWriteTc.function.arguments.includes(pad) && !firstWriteTc.function.arguments.includes('旧参数已折叠'), String(firstWriteTc?.function?.arguments || '').length)
  check('第 7 轮模型拿到的消息含截图图片输入（复检真实发生）', lastMsgs.some((m) => Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url')))
} finally {
  await closeAllCdpBrowsers()
  await srv.close()
  await new Promise((r) => upstream.close(r))
}
console.log(`\nresult: ${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
