import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { modelCanSee } from './src/llm.ts'
import { extractUpstreamCaps } from './src/config.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-vision-routing-'))
const token = 'vision-routing-token'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLpwAAAAABJRU5ErkJggg=='
const seenModels = []
let lastPayload = null
const notices = []
globalThis.__aivoiceNotify = (title, body) => { notices.push({ title, body }) }
const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const payload = JSON.parse(raw)
  seenModels.push(payload.model)
  lastPayload = payload
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '好的' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamPort = upstream.address().port
writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: token, model: 'Hy4-flash', vision_model: 'gemini-3.1-flash-lite',
  active: { provider: 'p1', model: 'Hy4-flash' },
  providers: [
    { id: 'p1', name: 'p1', base_url: `http://127.0.0.1:${upstreamPort}/v1`, api_key: 'x', models: ['Hy4-flash'], model_meta: {} },
    { id: 'p2', name: 'p2', base_url: `http://127.0.0.1:${upstreamPort}/v1`, api_key: 'x', models: ['gemini-3.1-flash-lite'], model_meta: {} },
    { id: 'p3', name: 'p3', base_url: `http://127.0.0.1:${upstreamPort}/v1`, api_key: 'x', models: ['text-only'], model_meta: { 'text-only': { custom: true, caps: [] } } },
    { id: 'p4', name: 'p4', base_url: `http://127.0.0.1:${upstreamPort}/v1`, api_key: 'x', models: ['glm-reasoning-only'], model_meta: { 'glm-reasoning-only': { caps: ['reasoning'], caps_source: 'upstream' } } },
  ],
  routing: { coding_model: '', model_locked: true },
  perm_mode: 'full', skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [],
}))
const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })

console.log('\n== 视觉路由与系统通知 ==')
const res = await fetch(`http://127.0.0.1:${srv.port}/api/chat/start`, {
  method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: 'Hy4-flash', tools: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: '这是什么' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }] }],
  }),
})
const sse = await res.text()
check('手动选择的未知能力模型发图不被换掉', seenModels[0] === 'Hy4-flash', JSON.stringify(seenModels))
check('对话正常完成', sse.includes('好的'))

// 新行为（2026-12-18）：模型明确不支持看图时，不再偷偷切到 vision_model，
// 而是剥掉图片换成文字占位——用户选的模型保持不变，模型基于文字继续答。
seenModels.length = 0
lastPayload = null
const res2 = await fetch(`http://127.0.0.1:${srv.port}/api/chat/start`, {
  method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: 'text-only', tools: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: '这张图里有什么' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }] }],
  }),
})
const sse2 = await res2.text()
check('盲模型发图不再被换成 vision 模型', seenModels[0] === 'text-only', JSON.stringify(seenModels))
check('对话照常完成', sse2.includes('好的'))
const sent2 = JSON.stringify(lastPayload?.messages || [])
check('图片被换成文字占位发给盲模型', sent2.includes('图片已省略') && !sent2.includes('image_url'))

const activeRes = await (await fetch(`http://127.0.0.1:${srv.port}/api/active`, {
  method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'p1', model: 'Hy4-flash' }),
})).json()
check('手动选择模型会写入锁定标记', activeRes.model_locked === true)
check('未知能力默认可尝试，明确无视觉才回退', modelCanSee(srv.store ? JSON.parse((await import('node:fs')).readFileSync(join(root, 'config.json'), 'utf-8')) : {}, 'Hy4-flash') === true && modelCanSee(JSON.parse((await import('node:fs')).readFileSync(join(root, 'config.json'), 'utf-8')), 'text-only') === false)
check('上游只报 reasoning 未报模态不误判盲（ZCode GLM-5.4 回归）', modelCanSee(JSON.parse((await import('node:fs')).readFileSync(join(root, 'config.json'), 'utf-8')), 'glm-reasoning-only') === true)
check('extractUpstreamCaps：只报 supported_parameters 不产出模态否定', JSON.stringify(extractUpstreamCaps({ supported_parameters: ['temperature', 'reasoning'] })) === JSON.stringify(['reasoning']))
check('extractUpstreamCaps：modalities=[text] 显式 text-only', JSON.stringify(extractUpstreamCaps({ modalities: ['text'] })) === JSON.stringify(['text-only']))
check('extractUpstreamCaps：报 image 输入 → vision', JSON.stringify(extractUpstreamCaps({ architecture: { input_modalities: ['image', 'text'] } })) === JSON.stringify(['vision']))
check('extractUpstreamCaps：无决定性结论回 null 不落空数组', extractUpstreamCaps({ supported_parameters: ['temperature'] }) === null)

const notifyRes = await (await fetch(`http://127.0.0.1:${srv.port}/api/notify`, {
  method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '任务完成', message: '构建通过' }),
})).json()
check('Electron 通知桥收到标题和正文', notifyRes.ok === true && notices[0]?.title === '任务完成' && notices[0]?.body === '构建通过', JSON.stringify(notices))

await srv.close()
await new Promise((resolve) => upstream.close(resolve))
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}; process.exit(fail ? 1 : 0) }, 200)
