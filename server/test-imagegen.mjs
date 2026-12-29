import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { SessionStore } from './src/store.ts'
import { runTool, selectToolSpec } from './src/tools.ts'
import { generateImages } from './src/lib/integrations/imagegen.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-imagegen-'))
const token = 'imagegen-token'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLpwAAAAABJRU5ErkJggg=='
const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw || '{}')
  if (String(body.prompt || '').includes('失败')) {
    res.writeHead(500).end('image backend down')
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ data: [{ b64_json: png }] }))
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamPort = upstream.address().port
writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: token, model: 'flux-dev',
  active: { provider: 'img', model: 'flux-dev' },
  providers: [{ id: 'img', name: 'img', base_url: `http://127.0.0.1:${upstreamPort}/v1`, api_key: 'test', models: ['flux-dev'], model_meta: {} }],
  perm_mode: 'full', skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [],
}))
const sessions = new SessionStore(root)
sessions.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run('wsimg', root, 'img', 'full')
const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })

console.log('\n== 生图工具与共享路由 ==')
const direct = await generateImages(srv.store ? JSON.parse((await import('node:fs')).readFileSync(join(root, 'config.json'), 'utf-8')) : {}, '画一只猫')
check('共享生图函数成功返回 data URL', direct.ok && direct.images?.[0] === `data:image/png;base64,${png}`)
const tool = await runTool('generate_image', { prompt: '画一只猫' }, { store: sessions, cfgStore: srv.store, body: { ws_id: 'wsimg' }, readState: {} })
check('generate_image 工具返回图片事件', tool.ok === true && tool.images?.length === 1 && !tool.for_model.includes(png), JSON.stringify(tool).slice(0, 400))
const failed = await runTool('generate_image', { prompt: '失败测试' }, { store: sessions, cfgStore: srv.store, body: { ws_id: 'wsimg' }, readState: {} })
check('生图失败时给出代码降级', failed.ok === false && /SVG|HTML/.test(failed.for_model || ''))
const routeRes = await (await fetch(`http://127.0.0.1:${srv.port}/api/images`, {
  method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: '画一只猫' }),
})).json()
check('/api/images 复用同一生图逻辑', routeRes.ok === true && routeRes.images?.length === 1)
check('ws_browser 已实现：有工作区时完整下发、无工作区时不进工具池',
  selectToolSpec({ tools: true, ws_id: 'wsimg' }).some((t) => t.function.name === 'ws_browser' && t.function.parameters?.properties?.action) &&
  !selectToolSpec({ tools: true }).some((t) => t.function.name === 'ws_browser'))

await srv.close()
await new Promise((resolve) => upstream.close(resolve))
sessions.close()
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}; process.exit(fail ? 1 : 0) }, 200)
