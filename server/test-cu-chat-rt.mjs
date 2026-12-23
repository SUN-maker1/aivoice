// chat.ts 实时通道集成测试（本地 mock 千问 Realtime WS + 本地 mock HTTP，不开写操作/不点鼠标）：
// 主模型设为 realtime → 走 Skydive 实时通道；验证正文 delta 只出现一次、usage 按真实 rtModel 记 usage_log、
// Skydive 入口（cu_mode:true）的非桌面关键词追问「继续」靠 cuModeUntil 暖窗口继续走实时通道，且 realtime 主模型绝不掉进 /chat/completions。
import assert from 'node:assert/strict'
import { WebSocketServer } from 'ws'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from './src/index.ts'
import { _resetCuRealtimePoolForTest } from './src/lib/tools/cuRealtime.ts'
import { abortComputerUse } from './src/lib/tools/computerUse.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ' -- ' + detail : ''}`) }
}

const RT_MODEL = 'qwen3.8-omni-flash-realtime'
const MAIN_MODEL = 'deepseek-v4.1-flash-1214' // 仅用于 mock HTTP provider，实际主模型是 RT_MODEL
const SUMMARY = '实时画面回复：当前是测试桌面。'

// 1) 主模型 HTTP mock：正常不该被调用（若误入标准 /chat/completions 会计数并返回正文）
let mainHttpCalls = 0
const mainHttp = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  if (req.url?.includes('/chat/completions')) {
    mainHttpCalls++
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '误走了普通补全' }, finish_reason: 'stop' }] }) + '\ndata: [DONE]\n\n')
    return
  }
  res.writeHead(404); res.end('{}')
})
await new Promise((r) => mainHttp.listen(0, '127.0.0.1', r))

// 2) 千问 Realtime WS mock：每次 response.create 立即回 finish 工具（验证配对与正文单次交付）
const userTextsSeen = []
const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
await new Promise((r) => wss.on('listening', r))
wss.on('connection', (sock) => {
  sock.send(JSON.stringify({ type: 'session.created' }))
  sock.on('message', (raw) => {
    const m = JSON.parse(raw.toString())
    if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
    else if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
    else if (m.type === 'conversation.item.create' && m.item?.role === 'user') {
      for (const p of m.item.content || []) if (p.type === 'input_text') userTextsSeen.push(String(p.text || ''))
    } else if (m.type === 'response.create') {
      const rid = 'rt_resp_' + Math.random().toString(36).slice(2, 8)
      sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
      sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'f_' + rid, name: 'finish', arguments: JSON.stringify({ summary: SUMMARY }) }))
      sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', usage: { prompt_tokens: 321, completion_tokens: 12 }, output: [{ type: 'function_call', call_id: 'f_' + rid, name: 'finish', arguments: JSON.stringify({ summary: SUMMARY }) }] } }))
    }
  })
})

const dir = mkdtempSync(join(tmpdir(), 'aivoice-chat-rt-'))
const token = 'rt-int-token'
writeFileSync(join(dir, 'config.json'), JSON.stringify({
  access_token: token,
  model: RT_MODEL,
  active: { provider: 'qwenrt', model: RT_MODEL },
  providers: [
    { id: 'main', name: 'main', base_url: `http://127.0.0.1:${mainHttp.address().port}/v1`, api_key: 'k1', models: [MAIN_MODEL] },
    { id: 'qwenrt', name: 'qwenrt', base_url: `http://127.0.0.1:${wss.address().port}/compatible-mode/v1`, api_key: 'k2', models: [RT_MODEL] },
  ],
  perm_mode: 'bypass',
  skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
}))

const chatSrv = await startServer({ port: 0, dataDir: dir, host: '127.0.0.1' })
try {
  const post = async (text, historyMsgs) => {
    const res = await fetch(`http://127.0.0.1:${chatSrv.port}/api/chat/start`, {
      method: 'POST',
      headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cu_mode: true, conv_id: 'conv_rt_chat_it', tools: true, perm_mode: 'bypass',
        messages: historyMsgs || [{ role: 'user', content: text }],
      }),
    })
    const raw = await res.text()
    const evs = []
    for (const line of raw.split('\n')) {
      if (!line.startsWith('data:')) continue
      const s = line.slice(5).trim()
      if (!s || s === '[DONE]') continue
      try { evs.push(JSON.parse(s)) } catch { /* ignore */ }
    }
    return { raw, evs }
  }

  const t1 = await post('看看屏幕上是什么')
  const deltaEvents1 = t1.evs.filter((e) => typeof e.delta === 'string')
  const full1 = deltaEvents1.map((e) => e.delta).join('')
  check('第一轮 RT 正文只作为一个 delta 发出且内容完整不重复', deltaEvents1.length === 1 && full1 === SUMMARY, `deltaCount=${deltaEvents1.length}, full=${full1}`)
  const usageEv1 = t1.evs.find((e) => e.usage)
  check('RT 返回 usage 事件且 model 为真实 rtModel', usageEv1?.usage?.model === RT_MODEL && usageEv1.usage.prompt === 321, JSON.stringify(usageEv1?.usage || null))

  // usage_log 落库校验（异步 flush 或同步 sqlite：直接查 sqlite）
  await new Promise((r) => setTimeout(r, 100))
  const row = chatSrv.sessions.open().prepare('SELECT model, prompt FROM usage_log WHERE model = ? ORDER BY ts DESC LIMIT 1').get(RT_MODEL)
  check('usage_log 表中按 rtModel 记录 token 消耗', row && row.prompt === 321, JSON.stringify(row))

  // 第二轮：纯短追问「继续」（wantsComputerUse('继续') 为 false），靠 cuModeUntil 暖窗口留在 RT
  const t2 = await post('继续', [
    { role: 'user', content: '看看屏幕上是什么' },
    { role: 'assistant', content: SUMMARY },
    { role: 'user', content: '继续' },
  ])
  const delta2 = t2.evs.filter((e) => typeof e.delta === 'string').map((e) => e.delta).join('')
  check('追问「继续」仍走实时通道返回结果', delta2 === SUMMARY, delta2)
  check('「继续」未被误判掉进主模型 /chat/completions', mainHttpCalls === 0, `mainHttpCalls=${mainHttpCalls}`)
  check('RT 常驻会话收到追问文本（会话复用/上下文连续）', userTextsSeen.some((t) => t.includes('继续')), JSON.stringify(userTextsSeen))
  check('短追问「继续」的提问里带上最近对话上下文（供理解指代）', userTextsSeen.some((t) => t.includes('看看屏幕上是什么') && t.includes('【用户当前指令】继续')), JSON.stringify(userTextsSeen.slice(-1)))
} finally {
  _resetCuRealtimePoolForTest()
  abortComputerUse()
  await chatSrv.close()
  for (const c of wss.clients) c.terminate()
  await new Promise((r) => wss.close(r))
  await new Promise((r) => mainHttp.close(r))
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* Windows SQLite 延迟释放 */ }
}

console.log(`\n=== chat RT 集成测试：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
