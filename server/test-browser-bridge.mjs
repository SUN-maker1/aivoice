// 浏览器桥回归：merge 语义（截图补丁不丢字段）、请求-唤醒流程、HTTP 路由。
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-bbridge-'))
const token = 'btok123'
writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: token, model: 'm', providers: [], skills: [], commands: [], hooks: [],
  mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
}))
const H = { 'X-Access-Token': token, 'Content-Type': 'application/json' }
const until = (ms) => new Promise((r) => setTimeout(r, ms))

console.log('\n== 桥单元语义 ==')
const { browserState, mergeBrowserState, requestBrowserState } = await import('./src/lib/tools/browserbridge.ts')

mergeBrowserState('c1', { url: '/a.html', control: 'idle', score: 3, text: 'hello', log: ['l1'], focused: true })
mergeBrowserState('c1', { screenshot: 'data:image/png;base64,xx' })
const st = browserState('c1')
check('部分合并保留既有字段（截图补丁不丢 url/score）',
  st.url === '/a.html' && st.score === 3 && st.screenshot === 'data:image/png;base64,xx' && Array.isArray(st.log),
  JSON.stringify(st))

console.log('\n== 请求-唤醒流程 ==')
const p = requestBrowserState('c2', 3000)
mergeBrowserState('c2', { score: 9 })
const got = await p
check('状态到达即唤醒等待中的调用', got && got.score === 9, JSON.stringify(got))

const pTimeout = requestBrowserState('c3', 200)
check('无状态推送则超时返回 null', (await pTimeout) === null)

// 无关会话的状态不唤醒本会话等待
const p4 = requestBrowserState('c4', 250)
mergeBrowserState('c5', { score: 1 })
check('跨会话状态不误唤醒', (await p4) === null)

console.log('\n== HTTP 路由 ==')
const { startServer } = await import('./src/index.ts')
const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
const base = `http://127.0.0.1:${srv.port}`
const post = async (pth, b) => { const r = await fetch(base + pth, { method: 'POST', headers: H, body: JSON.stringify(b || {}) }); return { s: r.status, j: await r.json().catch(() => ({})) } }
const get = async (pth) => { const r = await fetch(base + pth, { headers: H }); return { s: r.status, j: await r.json().catch(() => ({})) } }

let r = await post('/api/browser/state', { state: { score: 1 } })
check('缺 conv_id 拒绝', r.s === 400)
r = await post('/api/browser/state', { conv_id: 'rt', state: { url: 'x.html', control: 'ai' } })
check('POST 合并入桥', r.s === 200 && r.j.ok === true)
r = await get('/api/browser/state?conv=rt')
check('GET 读回合并状态', r.s === 200 && r.j.state?.url === 'x.html' && r.j.state?.control === 'ai')

console.log(`\n== 浏览器桥：${pass} 通过 / ${fail} 失败 ==`)
await srv.close()
await until(250)
process.exit(fail ? 1 : 0)
