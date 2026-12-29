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

// 带 bridge_id 的请求不被后台轮询或其它请求的回执提前唤醒
const pSeq = requestBrowserState('cseq', 1000, 'b-fresh')
mergeBrowserState('cseq', { bridge_id: 'b-old', text: 'old poll' })
let early = false
pSeq.then(() => { early = true })
await until(30)
check('旧 bridge_id 的后台状态不提前唤醒截图请求', !early)
mergeBrowserState('cseq', { bridge_id: 'b-fresh', screenshot: 'data:image/jpeg;base64,new' })
const gotSeq = await pSeq
check('匹配 bridge_id 的回执才唤醒并拿到新截图', gotSeq?.bridge_id === 'b-fresh' && gotSeq?.screenshot?.includes('new'))

const pShot = requestBrowserState('cshot', 1000, 'shot-1', true)
mergeBrowserState('cshot', { bridge_id: 'shot-1', text: 'poll without screenshot' })
let shotEarly = false
pShot.then(() => { shotEarly = true })
await until(30)
check('截图请求不被同 bridge_id 的无图轮询唤醒', !shotEarly)
mergeBrowserState('cshot', { bridge_id: 'shot-1', screenshot: 'data:image/jpeg;base64,fresh' })
const gotShot = await pShot
check('截图补丁到达后唤醒截图请求', gotShot?.screenshot?.includes('fresh'))

// shot_done=true 的失败回执（无 screenshot）必须立即唤醒，不傻等超时
const pFail = requestBrowserState('cfail', 5000, 'shot-err', true)
mergeBrowserState('cfail', { bridge_id: 'shot-err', shot_done: true, error: '预览页还没加载' })
const gotFail = await pFail
check('截图失败回执带 shot_done 立即唤醒并返回错误原因', gotFail?.shot_done === true && gotFail?.error === '预览页还没加载')

mergeBrowserState('cerr', { error: '预览页还没加载，或处于跨域沙箱无法注入脚本（页面本身可能已在右侧正常显示）', text: '' })
const clearedErr = mergeBrowserState('cerr', { bridge_id: 'b-ok', error: '', eval_result: '42' })
check('桥成功回执显式带 error 空串能清掉轮询残留的旧错误（eval 不再被误判 ok=false）', clearedErr.error === '' && clearedErr.eval_result === '42')

const { decoratePreviewHtml } = await import('./src/lib/tools/previewPage.ts')
const decorated = decoratePreviewHtml('<!doctype html><html><head></head><body>hi</body></html>', '/api/preview/t/ws/')
check('预览桥默认携带空 error 字段且内置截图兜底', decorated.includes("control: 'idle', error: ''") && decorated.includes("action === 'screenshot'") && decorated.includes('toDataURL'))
mergeBrowserState('shotclear', { error: '旧截图报错', bridge_id: 'old' })
const shotCleared = mergeBrowserState('shotclear', { bridge_id: 'new-shot', screenshot: 'data:image/jpeg;base64,abc', error: '', shot_done: true })
check('新截图回执携带非空 screenshot + 空 error 时清掉旧报错', shotCleared.error === '' && shotCleared.screenshot === 'data:image/jpeg;base64,abc')

const { foldTurnImagesToLatest } = await import('./src/lib/tools/browserbridge.ts')
const msgs = [1, 2, 3].map((n) => ({ role: 'user', content: [{ type: 'text', text: `s${n}` }, { type: 'image_url', image_url: { url: `data:image/png;base64,${n}` } }] }))
foldTurnImagesToLatest(msgs, 2)
const imgCounts = msgs.map((m) => Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url').length : 0)
check('同轮多图只保留最新两张原图', imgCounts.join(',') === '0,1,1', JSON.stringify(imgCounts))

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
