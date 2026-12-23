import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-disconnect-'))
const token = 'disconnect-token'
let calls = 0
const upstream = createServer((req, res) => {
  calls++
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  if (calls === 1) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking' } }] })}\n\n`)
    setTimeout(() => res.destroy(), 30)
    return
  }
  res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '重连成功' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamPort = upstream.address().port
writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: token, model: 'demo', active: { provider: 'p', model: 'demo' },
  providers: [{ id: 'p', name: 'p', base_url: `http://127.0.0.1:${upstreamPort}/v1`, api_key: 'x', models: ['demo'], model_meta: {} }],
  perm_mode: 'full', skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [],
}))
const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })

console.log('\n== 断流自动恢复 ==')
const res = await fetch(`http://127.0.0.1:${srv.port}/api/chat/start`, {
  method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
  body: JSON.stringify({ messages: [{ role: 'user', content: '测试断流' }], tools: true }),
})
const text = await res.text()
check('第一次 terminated 后自动重试成功', calls === 2 && text.includes('重连成功'), text.slice(-400))
check('不向用户暴露原始 TypeError', !text.includes('TypeError') && !text.includes('网络错误：TypeError'))

await srv.close()
await new Promise((resolve) => upstream.close(resolve))
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}; process.exit(fail ? 1 : 0) }, 200)
