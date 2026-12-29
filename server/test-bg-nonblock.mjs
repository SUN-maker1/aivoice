// 后台命令非阻塞交付 + 回合外自动续跑端到端测试（本地 mock 上游 + 真实 startServer + 真实 PowerShell 子进程）。
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { startServer } = await import('./src/index.ts')

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}`, detail) }
}

const sseChunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const usageChunk = () => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n`
const requests = []

const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  const isResume = JSON.stringify(body.messages || []).includes('【后台任务结果】')
  requests.push({ ts: Date.now(), body, isResume })
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  if (isResume) {
    res.write(sseChunk({ content: '后台结果已总结收到' }, 'stop'))
  } else {
    const hasToolResult = (body.messages || []).some((m) => m.role === 'tool')
    if (!hasToolResult) {
      const cmdText = "Start-Sleep -Seconds 14; Write-Output ('BG_MARK_' + '778899')"
      res.write(sseChunk({ tool_calls: [{ index: 0, id: 'bg_cmd_1', type: 'function', function: { name: 'ws_run_command', arguments: JSON.stringify({ command: cmdText, kind: 'powershell', timeout_ms: 5000 }) } }] }, 'tool_calls'))
    } else {
      res.write(sseChunk({ content: '当前代码已完成可先查看，后台命令继续跑。' }, 'stop'))
    }
  }
  res.write(usageChunk())
  res.write('data: [DONE]\n\n')
  res.end()
})

await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const upPort = upstream.address().port
const root = mkdtempSync(join(tmpdir(), 'aivoice-bg-nonblock-'))
const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-bg-nonblock-ws-'))
writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: 'bgnonblocktok', model: 'mock-bg-model', perm_mode: 'full',
  providers: [{ id: 'mockbg', name: 'MockBG', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models: ['mock-bg-model'] }],
  routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
}))
const db = new Database(join(root, 'sessions.db'))
db.exec('CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, path TEXT, name TEXT, ts REAL)')
db.prepare('INSERT OR REPLACE INTO workspaces(id, path, name, ts) VALUES(?,?,?,?)').run('wsbg1', wsDir, 'wsbg', Date.now() / 1000)
db.close()

const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
const base = `http://127.0.0.1:${srv.port}`
const H = { 'X-Access-Token': 'bgnonblocktok', 'Content-Type': 'application/json' }

try {
  const t0 = Date.now()
  const res = await fetch(`${base}/api/chat/start`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ conv_id: 'conv_bg_nonblock', ws_id: 'wsbg1', messages: [{ role: 'user', content: '执行测试后台任务并告诉我状态' }] }),
  })
  const raw = await res.text()
  const firstTurnSec = (Date.now() - t0) / 1000
  check('后台命令前台 5 秒超时后当前回合立即交付，不原地卡等子进程 14 秒',
    firstTurnSec < 10 && raw.includes('当前代码已完成可先查看'),
    `firstTurnSec=${firstTurnSec.toFixed(1)}s`)
  check('首轮正文未提前混入尚未完成的后台输出', !raw.includes('BG_MARK_778899'))

  // 等待子进程 14 秒结束 + 空闲复查调度自动续跑
  let resumeReq = null
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    resumeReq = requests.find((r) => r.isResume)
    if (resumeReq) break
    await new Promise((r) => setTimeout(r, 300))
  }
  check('后台进程完成后无需用户回复「继续」，自动触发回合外续跑', !!resumeReq)
  if (resumeReq) {
    const msgs = resumeReq.body.messages || []
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
    check('续跑消息携带真实后台输出标记', String(lastUser?.content || '').includes('BG_MARK_778899'), String(lastUser?.content || '').slice(0, 200))
    let alternating = msgs.length >= 3
    for (let i = 1; i < msgs.length; i++) {
      if (msgs[i].role === msgs[i - 1].role) { alternating = false; break }
    }
    const hasAssistantBeforeBg = msgs[msgs.length - 2]?.role === 'assistant'
    check('续跑历史包含上一轮回合正文且 user/assistant 严格交替（无连续两条 user）',
      alternating && hasAssistantBeforeBg && String(msgs[msgs.length - 2].content || '').includes('当前代码已完成可先查看'),
      JSON.stringify(msgs.map((m) => ({ role: m.role, c: String(m.content || '').slice(0, 30) }))))
  }
} finally {
  await srv.close()
  await new Promise((r) => upstream.close(r))
}
console.log(`\n=== 后台非阻塞续跑结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
