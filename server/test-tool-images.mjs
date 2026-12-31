import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { SessionStore } from './src/store.ts'
import { persistToolImagesForUi, gcToolShots } from './src/lib/tools/toolImageCache.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-tool-images-'))
const token = 'toolimagetoken'
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLpwAAAAABJRU5ErkJggg=='
let upstreamCalls = 0
let secondMessages = null
let firstHadToolSpec = false

const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
const upstream = createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404).end()
    return
  }
  let raw = ''
  for await (const chunk of req) raw += chunk
  const payload = JSON.parse(raw)
  upstreamCalls++
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  if (upstreamCalls === 1) {
    firstHadToolSpec = payload.tools?.some((t) => t.function?.name === 'ws_read_media') === true
    sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_img', type: 'function', function: { name: 'ws_read_media', arguments: '' } }] } }] })
    sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"pixel.png"}' } }] } }] })
    sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
  } else {
    secondMessages = payload.messages
    sse(res, { choices: [{ delta: { content: '图片是红色像素' }, finish_reason: 'stop' }] })
  }
  res.end('data: [DONE]\n\n')
})

async function main() {
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port
  writeFileSync(join(root, 'pixel.png'), Buffer.from(pixel, 'base64'))
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    access_token: token,
    model: 'gpt-4o',
    active: { provider: 'fake', model: 'gpt-4o' },
    providers: [{ id: 'fake', name: 'fake', base_url: `http://127.0.0.1:${upstreamPort}/v1`, api_key: 'test-key', models: ['gpt-4o'], model_meta: {} }],
    perm_mode: 'full', skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))
  const sessions = new SessionStore(root)
  sessions.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run('wsimg', root, '图片测试', 'full')
  sessions.close?.()
  const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })

  console.log('\n== 工具图片全链路 ==')
  const res = await fetch(`http://127.0.0.1:${srv.port}/api/chat/start`, {
    method: 'POST',
    headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ conv_id: 'toolimgconv', ws_id: 'wsimg', tools: true, messages: [{ role: 'user', content: '看看工作区的 pixel.png' }] }),
  })
  const text = await res.text()
  const imageMsg = secondMessages?.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'))
  const imageUrl = imageMsg?.content.find((p) => p.type === 'image_url')?.image_url?.url || ''
  const toolMsg = secondMessages?.find((m) => m.role === 'tool' && m.tool_call_id === 'call_img')
  check('首轮下发 ws_read_media 工具', firstHadToolSpec)
  check('工具读图后进入第二轮模型调用', upstreamCalls === 2, String(upstreamCalls))
  check('第二轮包含对应工具文字结果', /pixel\.png/.test(toolMsg?.content || ''), String(toolMsg?.content || ''))
  check('第二轮包含真实图片视觉输入', imageUrl.startsWith('data:image/png;base64,'), imageUrl.slice(0, 60))
  check('模型最终回答经 SSE 返回', res.status === 200 && text.includes('图片是红色像素'), text.slice(-500))

  const toolShotUrls = [...text.matchAll(/\/api\/tool-shots\/[a-f0-9]{32}\.png/g)].map((m) => m[0])
  const toolShotUrl = toolShotUrls[0] || ''
  check('SSE tool 事件下发磁盘缓存短 URL 而非 base64 原图', !!toolShotUrl && !text.includes('"images":["data:image/png;base64'), text.slice(0, 300))
  const shotRes = await fetch(`http://127.0.0.1:${srv.port}${toolShotUrl}?token=${token}`)
  const shotBuf = Buffer.from(await shotRes.arrayBuffer())
  check('缓存原图接口凭 token 返回 200 与原始 PNG 字节', shotRes.status === 200 && shotRes.headers.get('content-type') === 'image/png' && shotBuf.equals(Buffer.from(pixel, 'base64')))
  const badTokenRes = await fetch(`http://127.0.0.1:${srv.port}${toolShotUrl}?token=wrong_token`)
  check('缓存原图接口拒绝错误口令（401）', badTokenRes.status === 401, String(badTokenRes.status))
  const badNameRes = await fetch(`http://127.0.0.1:${srv.port}/api/tool-shots/not-a-hash.png?token=${token}`)
  check('缓存原图接口拒绝非哈希文件名防路径穿越', badNameRes.status === 400, String(badNameRes.status))

  const rawRes = await fetch(`http://127.0.0.1:${srv.port}/api/ws/wsimg/file/raw?path=pixel.png`, { headers: { 'X-Access-Token': token } })
  const rawBuf = Buffer.from(await rawRes.arrayBuffer())
  check('工作区原图接口返回 PNG 二进制且不走文本截断', rawRes.status === 200 && rawRes.headers.get('content-type') === 'image/png' && rawBuf.equals(Buffer.from(pixel, 'base64')))
  writeFileSync(join(root, 'note.txt'), 'plain text')
  const rawJson = await fetch(`http://127.0.0.1:${srv.port}/api/ws/wsimg/file/raw?path=note.txt`, { headers: { 'X-Access-Token': token } })
  check('工作区原图接口拒绝非图片扩展名（415）', rawJson.status === 415, String(rawJson.status))

  const dataUrl = `data:image/png;base64,${pixel}`
  const u1 = persistToolImagesForUi(root, { model_images: [{ url: dataUrl }, { url: dataUrl }], images: undefined })
  const u2 = persistToolImagesForUi(root, { model_images: [{ url: dataUrl }] })
  check('同一图片内容寻址去重且多调用复用同一缓存 URL', u1.length === 1 && u1[0] === u2[0])
  await gcToolShots(join(root, 'tool_shots'), { maxBytes: 0, maxAgeMs: 0 })
  const afterGc = await fetch(`http://127.0.0.1:${srv.port}${toolShotUrl}?token=${token}`)
  check('GC 清理缓存后原图接口返回 404', afterGc.status === 404, String(afterGc.status))

  await srv.close()
  await new Promise((resolve) => upstream.close(resolve))
  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}; process.exit(fail ? 1 : 0) }, 200)
}

main().catch((e) => { console.error(e); process.exit(2) })
