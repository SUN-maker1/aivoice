// OpenCode 免费模型本机中转离线测试：
// 用本地 mock OpenCode HTTP 服务模拟自定义 Agent、会话复用/增量 prompt、/api/event SSE、纠偏与清理，
// 不连真实 OpenCode、不动用户配置与进程（CI 可跑）。
import http from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { loadConfig, chatCompletionsUrl, modelsUrlFor, llmHeaders } from './src/config.ts'
import { llmOnceDetailed } from './src/lib/llm/llmonce.ts'
import {
  isOpencodeProvider,
  setOpencodeRelayPort,
  resetOpencodeServerCache,
  clearOpencodeSessionPool,
  fetchOpencodeFreeModels,
  buildBridgePrompt,
  parseBridgeToolCalls,
  extractSafeStreamPrefix,
  resolveOpencodeVariant,
} from './src/lib/llm/opencodeRelay.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 400)}` : '')) }
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(Buffer.from(c))
  const s = Buffer.concat(chunks).toString('utf8')
  return s ? JSON.parse(s) : {}
}

function parseSseText(text) {
  const events = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const raw = line.slice(5).trim()
    if (raw === '[DONE]') continue
    try { events.push(JSON.parse(raw)) } catch { /* ignore */ }
  }
  return events
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'aivoice-oc-relay-'))
  const dataDir = join(root, 'data')
  const origUrl = process.env.OPENCODE_SERVER_URL
  const origPw = process.env.OPENCODE_SERVER_PASSWORD
  const origTimeout = process.env.OPENCODE_TURN_TIMEOUT_MS
  process.env.OPENCODE_SERVER_PASSWORD = 'mock-pw-123'
  process.env.OPENCODE_TURN_TIMEOUT_MS = '5000'

  const sseClients = new Set()
  const sessionsCreated = []
  const liveSessions = new Set()
  const deletedSessions = []
  const promptsBySession = new Map()
  const sessionBodies = []
  let interruptCount = 0
  let behavior = 'text'
  let authFailures = 0
  let stepSeq = 0

  const sendToClients = (ev) => {
    const line = `data: ${JSON.stringify(ev)}\n\n`
    for (const res of sseClients) { try { res.write(line) } catch { /* closed */ } }
  }

  const mock = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const expectedAuth = 'Basic ' + Buffer.from('opencode:mock-pw-123').toString('base64')
    if (url.pathname.startsWith('/api/') && String(req.headers.authorization || '') !== expectedAuth) {
      authFailures++
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end('{"error":"unauthorized"}')
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/provider') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'opencode' }] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/model') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        data: [
          { providerID: 'opencode', modelID: 'hy4-flash-free', name: 'Hy4 flash Free', cost: [{ input: 0, output: 0 }], capabilities: { tools: true, input: ['text', 'image'] }, limit: { context: 1048576 } },
          { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free', name: 'DeepSeek Free', cost: [{ input: 0, output: 0 }], capabilities: { tools: true, input: ['text'] }, limit: { context: 200000 } },
          { providerID: 'opencode', modelID: 'paid-model', cost: [{ input: 5, output: 5 }], capabilities: { tools: true } },
          { providerID: 'openrouter', modelID: 'openrouter:free', cost: [{ input: 0, output: 0 }] },
        ],
      }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      res.write(': connected\n\n')
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/session') {
      const body = await readBody(req)
      sessionBodies.push(body)
      const id = 'ses_mock_' + (sessionsCreated.length + 1)
      sessionsCreated.push(id)
      liveSessions.add(id)
      promptsBySession.set(id, [])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: { id, location: body.location } }))
      return
    }
    const sessionMatch = /^\/api\/session\/([^/]+)(?:\/(prompt|interrupt))?$/.exec(url.pathname)
    if (sessionMatch && req.method === 'POST' && sessionMatch[2] === 'prompt') {
      const sid = decodeURIComponent(sessionMatch[1])
      const body = await readBody(req)
      if (!liveSessions.has(sid)) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end('{"message":"session not found"}')
        return
      }
      promptsBySession.get(sid)?.push(String(body.text || ''))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: { id: 'msg_1' } }))

      const promptText = String(body.text || '')
      const isSteerPrompt = promptText.includes('重要纠偏')
      setTimeout(() => {
        const emit = (type, data = {}) => sendToClients({ type, data: { sessionID: sid, ...data } })
        if (behavior === 'steer-recover' && !isSteerPrompt) {
          emit('session.step.started', { assistantMessageID: 'asst_bad_' + (++stepSeq) })
          emit('session.tool.started', { tool: 'write' })
          return
        }
        if (behavior === 'quota') {
          emit('session.step.failed', { error: { type: 'provider.quota', status: 429, message: 'Free usage limit reached' } })
          emit('session.execution.failed', { error: { type: 'provider.quota', status: 429, message: 'Free usage limit reached' } })
          return
        }

        const asstId = 'asst_ok_' + (++stepSeq)
        emit('session.step.started', { assistantMessageID: asstId })
        if (behavior === 'tool' && !isSteerPrompt) {
          emit('session.text.delta', { delta: '{"tool' })
          emit('session.text.delta', { delta: '_calls":[{"name":"ws_write_file","arguments":{"path":"a.txt","content":"hi"}}]}' })
          emit('session.step.ended', { finish: 'stop', tokens: { input: 20, output: 15 } })
          emit('session.execution.succeeded', {})
          return
        }
        if (behavior === 'text-with-tools') {
          emit('session.text.delta', { delta: '直接文字回答，无需工具。' })
        } else if (behavior === 'slow-stream') {
          emit('session.text.delta', { delta: 'A' })
          setTimeout(() => {
            emit('session.text.delta', { delta: 'B' })
            emit('session.step.ended', { finish: 'stop', tokens: { input: 5, output: 2 } })
            emit('session.execution.succeeded', {})
          }, 180)
          return
        } else if (behavior === 'steer-recover') {
          emit('session.text.delta', { delta: '已直接给出文本答案' })
        } else {
          const marker = /暗号是多少/.test(promptText) ? '4321' : (promptText.includes('第二轮新消息') ? '收到第二轮' : '你好')
          emit('session.reasoning.delta', { delta: '想一想' })
          emit('session.text.delta', { delta: marker.slice(0, 1) })
          emit('session.text.delta', { delta: marker.slice(1) })
        }
        emit('session.step.ended', { finish: 'stop', tokens: { input: 12, output: 3, reasoning: 1 } })
        emit('session.execution.succeeded', {})
      }, 25)
      return
    }
    if (sessionMatch && req.method === 'POST' && sessionMatch[2] === 'interrupt') {
      interruptCount++
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: { interrupted: true } }))
      return
    }
    if (sessionMatch && req.method === 'DELETE' && !sessionMatch[2]) {
      const sid = decodeURIComponent(sessionMatch[1])
      liveSessions.delete(sid)
      deletedSessions.push(sid)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: true }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  let srv = null
  try {
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
    const addr = mock.address()
    const mockPort = typeof addr === 'object' && addr ? addr.port : 0
    process.env.OPENCODE_SERVER_URL = `http://127.0.0.1:${mockPort}`
    resetOpencodeServerCache()

    check('isOpencodeProvider 识别标记并与 WorkBuddy/普通运营商隔离',
      isOpencodeProvider({ opencode: 'ai' }) && isOpencodeProvider({ base_url: 'http://opencode-free.local/v1' }) && !isOpencodeProvider({ id: 'workbuddy-ai', workbuddy: 'ai' }) && !isOpencodeProvider({ base_url: 'https://api.openai.com/v1' }))
    setOpencodeRelayPort(45679)
    const ocProv = { id: 'opencode-free', opencode: 'ai', base_url: 'http://opencode-free.local/v1', api_key: 'local-oc-secret', protocol: 'openai' }
    check('chatCompletionsUrl / modelsUrlFor 动态指向本机 /oc-relay/v1', chatCompletionsUrl(ocProv) === 'http://127.0.0.1:45679/oc-relay/v1/chat/completions' && modelsUrlFor(ocProv) === 'http://127.0.0.1:45679/oc-relay/v1/models')
    check('llmHeaders 携带本地中转 Bearer 密钥', llmHeaders(ocProv, true).Authorization === 'Bearer local-oc-secret')

    const freeModels = await fetchOpencodeFreeModels(true)
    check('只拉取 provider=opencode 的零成本模型', freeModels.length === 2 && freeModels[0].id === 'hy4-flash-free' && freeModels[0].vision === true)

    const p1 = parseBridgeToolCalls('{"tool_calls":[{"name":"ws_write_file","arguments":{"path":"x"}}]}', ['ws_write_file'])
    const pNotTool = parseBridgeToolCalls('{"foo":1} 或 {"name":"other_tool","arguments":{}}', ['ws_read_file'])
    check('parseBridgeToolCalls 不误伤普通 JSON', p1.calls[0]?.arguments.path === 'x' && pNotTool.calls.length === 0 && pNotTool.cleanText.includes('foo'))
    const hugeCode = 'function f(){ const x = "unbalanced { {{ ' .repeat(2000) + ' {"foo":1} const t = "' + '`'.repeat(50)
    const tParse0 = Date.now()
    const hp = parseBridgeToolCalls(hugeCode, ['ws_read_file', 'ws_write_file'])
    const parseMs = Date.now() - tParse0
    check('60KB+ 含大量未配对花括号代码解析 tool_calls 不卡主线程且不误判', hp.calls.length === 0 && parseMs < 100, 'parseMs=' + parseMs)
    check('resolveOpencodeVariant 按各模型支持档位安全回退', resolveOpencodeVariant(['none', 'high'], 'none') === 'none' && resolveOpencodeVariant(['low', 'high', 'max'], 'none') === 'low' && resolveOpencodeVariant(['none', 'high'], 'low') === 'none' && resolveOpencodeVariant([], 'high') === undefined)

    check('buildBridgePrompt 首包包含系统设定与工具规则', buildBridgePrompt([{ role: 'system', content: 'S1' }, { role: 'user', content: 'U1' }], [{ type: 'function', function: { name: 'ws_a', parameters: {} } }]).includes('S1'))
    check('extractSafeStreamPrefix 暂扣工具 JSON 前缀', extractSafeStreamPrefix('正常`', true).emit === '正常')
    const htmlFence = extractSafeStreamPrefix('前言\n```html\n<!DOCTYPE html><html><head>', true)
    const svgFence = extractSafeStreamPrefix('```svg\n<svg xmlns="http://www.w3.org/2000/svg">', true)
    const toolFence = extractSafeStreamPrefix('说明\n```json\n{"tool_calls":[{"name":"ws_a"', true)
    check('extractSafeStreamPrefix 绝不暂扣 html/svg 普通代码围栏（防长代码流 60s 空闲超时），只扣工具 JSON', htmlFence.rest === '' && svgFence.rest === '' && toolFence.rest.includes('tool_calls') && toolFence.emit === '说明\n', JSON.stringify({ htmlFence, toolFence }))

    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
      access_token: 'master-oc-test',
      model: 'm1',
      providers: [{ id: 'prov-existing', name: 'Existing', protocol: 'openai', base_url: 'https://example.com/v1', api_key: 'k-test', models: ['m1'] }],
      active: { provider: 'prov-existing', model: 'm1' },
    }))
    srv = await startServer({ dataDir, port: 0, host: '127.0.0.1' })
    setOpencodeRelayPort(srv.port)
    resetOpencodeServerCache()
    const base = `http://127.0.0.1:${srv.port}`
    const localHeaders = { 'Content-Type': 'application/json' }

    const en = await (await fetch(`${base}/api/opencode/enable`, { method: 'POST', headers: { ...localHeaders, 'X-Access-Token': 'master-oc-test' }, body: JSON.stringify({ activate: false }) })).json()
    const provInCfg = loadConfig(srv.store).providers.find((p) => isOpencodeProvider(p))
    const relayKey = provInCfg.api_key
    const postRelay = (payload) => fetch(`${base}/oc-relay/v1/chat/completions`, {
      method: 'POST', headers: { Authorization: `Bearer ${relayKey}`, ...localHeaders }, body: JSON.stringify(payload),
    }).then(async (r) => ({ status: r.status, text: await r.text() }))

    check('一键接入 OpenCode 免费模型成功且不自动切 active', en.ok === true && en.models.length === 2 && en.config.active?.provider === 'prov-existing')

    // 1. 多轮上下文复用同一 OpenCode 会话且只发增量
    behavior = 'text'
    const t1 = await postRelay({ model: 'hy4-flash-free', conv_id: 'conv-A', messages: [{ role: 'user', content: '第一轮暗号 4321，记住它' }] })
    const t2 = await postRelay({ model: 'hy4-flash-free', conv_id: 'conv-A', messages: [{ role: 'user', content: '第一轮暗号 4321，记住它' }, { role: 'assistant', content: '你好' }, { role: 'user', content: '暗号是多少' }] })
    const nonStreamJ = JSON.parse(t1.text)
    const sessionCountAfterTwoTurns = sessionsCreated.length
    const sidOfConvA = sessionBodies.length ? sessionsCreated[0] : ''
    const promptsOfConvA = promptsBySession.get(sidOfConvA) || []
    check('非流式正常回答并解析 usage', t1.status === 200 && nonStreamJ.choices[0].message.content === '你好', t1.text.slice(0, 200))
    check('opencode-work 目录写入干净聊天 Agent 配置', existsSync(join(dataDir, 'opencode-work', 'opencode.json')) && (() => { const j = JSON.parse(readFileSync(join(dataDir, 'opencode-work', 'opencode.json'), 'utf8')); return j.default_agent === 'aivoice-chat' && !!j.agents?.['aivoice-chat']?.system })())
    check('同一对话第二轮复用同一 OpenCode 会话且只发增量新消息（原生多轮上下文）', t2.status === 200 && sessionCountAfterTwoTurns === 1 && promptsOfConvA.length === 2 && !promptsOfConvA[1].includes('第一轮暗号 4321') && promptsOfConvA[1].includes('暗号是多少'), JSON.stringify({ created: sessionsCreated.length, promptsOfConvA }))

    // 2. 外部删除会话后下一轮自动重建并补全上下文（404 自愈）
    await fetch(`http://127.0.0.1:${mockPort}/api/session/${sidOfConvA}`, { method: 'DELETE', headers: { Authorization: 'Basic ' + Buffer.from('opencode:mock-pw-123').toString('base64') } })
    const t3 = await postRelay({ model: 'hy4-flash-free', conv_id: 'conv-A', messages: [{ role: 'user', content: '第一轮暗号 4321，记住它' }, { role: 'assistant', content: '你好' }, { role: 'user', content: '暗号是多少' }, { role: 'assistant', content: '4321' }, { role: 'user', content: '第二轮新消息' }] })
    const newPrompts = [...promptsBySession.entries()].map(([id, arr]) => ({ id, arr })).find((x) => x.arr.some((p) => p.includes('第二轮新消息') && p.includes('第一轮暗号 4321')))
    check('池内会话被外部删除导致 404 时自动新建会话并补发全量上下文', t3.status === 200 && sessionsCreated.length === 2 && !!newPrompts, JSON.stringify({ t3: t3.text.slice(0, 120), created: sessionsCreated.length }))

    // 3. 历史 rewind 触发新会话并清理旧会话
    await postRelay({ model: 'hy4-flash-free', conv_id: 'conv-A', messages: [{ role: 'user', content: '完全不同的新首轮' }] })
    check('历史前缀不匹配（rewind/修改）时重建会话并清理旧会话', sessionsCreated.length === 3 && deletedSessions.length >= 2, JSON.stringify({ created: sessionsCreated.length, deleted: deletedSessions.length }))

    // 4. 池会话空闲清理
    await clearOpencodeSessionPool()
    check('clearOpencodeSessionPool 清理全部池内远端会话', deletedSessions.length === sessionsCreated.length, JSON.stringify({ created: sessionsCreated.length, deleted: deletedSessions.length }))

    // 5. 工具调用流式解析与纯文本不丢正文
    behavior = 'tool'
    const toolResp = await postRelay({ stream: true, model: 'hy4-flash-free', messages: [{ role: 'user', content: 'write file' }], tools: [{ type: 'function', function: { name: 'ws_write_file', parameters: { type: 'object' } } }] })
    const toolEvents = parseSseText(toolResp.text)
    const toolContent = toolEvents.map((e) => e.choices?.[0]?.delta?.content || '').join('')
    const tcChunks = toolEvents.flatMap((e) => e.choices?.[0]?.delta?.tool_calls || [])
    check('工具流式输出标准 tool_calls 且正文不泄漏 JSON', tcChunks.length === 1 && tcChunks[0].function?.name === 'ws_write_file' && !toolContent.includes('tool_calls'))

    behavior = 'text-with-tools'
    const plainResp = await postRelay({ stream: true, model: 'hy4-flash-free', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'ws_write_file', parameters: { type: 'object' } } }] })
    check('开启工具但纯文本回答时正文完整保留', parseSseText(plainResp.text).map((e) => e.choices?.[0]?.delta?.content || '').join('') === '直接文字回答，无需工具。')

    behavior = 'slow-stream'
    process.env.OPENCODE_RELAY_KEEPALIVE_MS = '25'
    const slowResp = await postRelay({ stream: true, model: 'hy4-flash-free', messages: [{ role: 'user', content: 'hi' }] })
    delete process.env.OPENCODE_RELAY_KEEPALIVE_MS
    check('慢分片期间发送 : keep-alive SSE 心跳保活且正文完整到达', slowResp.text.includes(': keep-alive') && parseSseText(slowResp.text).map((e) => e.choices?.[0]?.delta?.content || '').join('') === 'AB')

    // 6. 内部工具尝试自动打断+纠偏输出文本（不再报错）
    behavior = 'steer-recover'
    const beforeInt = interruptCount
    const steerResp = await postRelay({ model: 'deepseek-v4.1-flash-free', messages: [{ role: 'user', content: '帮我做一个鹈鹕骑车矢量图' }] })
    const steerJson = JSON.parse(steerResp.text); const steerContent = steerJson.choices?.[0]?.message?.content || ''
    const steerHasErr = !!steerJson.error
    check('模型尝试内部工具时自动 interrupt+纠偏并拿到正常文本而非报错', !steerHasErr && steerContent === '已直接给出文本答案' && interruptCount > beforeInt, steerResp.text)

    // 7. 额度错误透传且失败会话清理
    behavior = 'quota'
    const delBefore = deletedSessions.length
    const quotaResp = await postRelay({ model: 'hy4-flash-free', messages: [{ role: 'user', content: 'hi' }] })
    check('上游额度 429 透传 error 不伪造成功且清理失败会话', quotaResp.text.includes('Free usage limit') && !parseSseText(quotaResp.text).some((e) => e.choices?.[0]?.finish_reason === 'stop') && deletedSessions.length > delBefore)

    await clearOpencodeSessionPool()
    check('测试结束时所有创建的会话均被 DELETE 清理、鉴权无失败', deletedSessions.length === sessionsCreated.length && authFailures === 0, JSON.stringify({ created: sessionsCreated.length, deleted: deletedSessions.length, authFailures }))
  } finally {
    await clearOpencodeSessionPool().catch(() => {})
    if (srv) await srv.close()
    for (const res of sseClients) { try { res.end() } catch { /* ignore */ } }
    mock.closeAllConnections?.()
    await new Promise((resolve) => mock.close(resolve))
    if (origUrl === undefined) delete process.env.OPENCODE_SERVER_URL; else process.env.OPENCODE_SERVER_URL = origUrl
    if (origPw === undefined) delete process.env.OPENCODE_SERVER_PASSWORD; else process.env.OPENCODE_SERVER_PASSWORD = origPw
    if (origTimeout === undefined) delete process.env.OPENCODE_TURN_TIMEOUT_MS; else process.env.OPENCODE_TURN_TIMEOUT_MS = origTimeout
    resetOpencodeServerCache()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  console.log(`\n=== OpenCode 中转离线测试：${pass} 通过 / ${fail} 失败 ===`)
  process.exitCode = fail > 0 ? 1 : 0
}

main().catch((e) => { console.error(e); process.exitCode = 1 })
