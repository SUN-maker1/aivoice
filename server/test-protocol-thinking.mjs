// 双协议（OpenAI Chat Completions / Anthropic Messages）、思考强度真实下发与自学习、
// 400 参数自适配不误删工具、断流重试撤回与逐次物理请求记账、密钥/预览安全与子代理权限闸门离线测试。
// 全部使用 127.0.0.1 本地 mock 上游与临时目录：不烧真实 API、不动用户 config.json、不动键鼠。
import http from 'node:http'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { startServer, createApp } from './src/index.ts'
import { loadConfig, saveConfig } from './src/config.ts'
import { llmOnce } from './src/lib/llm/llmonce.ts'
import { buildThinkingWire } from './src/lib/llm/thinkingWire.ts'
import { isToolsUnsupportedError, isContextWindowError, messageTokens } from './src/chat.ts'
import { runTool } from './src/tools.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 500)}` : '')) }
}

const MASTER = 'master-test-token'
const DEV = 'device-test-token'
const root = mkdtempSync(join(tmpdir(), 'aivoice-proto-think-'))

const captured = []
let behavior = 'ok'
let streamDropCalls = 0
let subRound = 0

const sseWrite = (res, obj, crlf = false) => {
  const sep = crlf ? '\r\n' : '\n'
  res.write(`event: message${sep}data: ${JSON.stringify(obj)}${sep}${sep}`)
}
const openAiSse = (res, text, prompt = 100, completion = 10) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: prompt, completion_tokens: completion } })}\n\n`)
  res.end('data: [DONE]\n\n')
}
const anthTextSse = (res, text, input = 100, cached = 40, output = 20) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
  sseWrite(res, { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: input - cached, cache_read_input_tokens: cached } } }, true)
  sseWrite(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, true)
  sseWrite(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, true)
  sseWrite(res, { type: 'content_block_stop', index: 0 }, true)
  sseWrite(res, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: output } }, true)
  sseWrite(res, { type: 'message_stop' }, true)
  res.end()
}

const upstream = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : {}
    captured.push({ path: url.pathname, headers: req.headers, body })

    if (url.pathname === '/ant/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'claude-test-model', max_input_tokens: 200000 }] }))
      return
    }
    if (url.pathname === '/ant/v1/messages') {
      if (behavior === 'anth-once') {
        behavior = 'ok'
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: 'msg_once', type: 'message', role: 'assistant',
          content: [{ type: 'text', text: '{"yes":true}' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 30, output_tokens: 8 },
        }))
        return
      }
      const hasToolResult = JSON.stringify(body.messages || []).includes('tool_result')
      if (!hasToolResult) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        sseWrite(res, { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 80, cache_read_input_tokens: 40 } } }, true)
        sseWrite(res, { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, true)
        sseWrite(res, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '需要读一下文件' } }, true)
        sseWrite(res, { type: 'content_block_stop', index: 0 }, true)
        sseWrite(res, { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'ws_read_file', input: {} } }, true)
        sseWrite(res, { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"' } }, true)
        sseWrite(res, { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'note.txt"}' } }, true)
        sseWrite(res, { type: 'content_block_stop', index: 1 }, true)
        sseWrite(res, { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 35 } }, true)
        sseWrite(res, { type: 'message_stop' }, true)
        res.end()
        return
      }
      return anthTextSse(res, '已读到文件内容 hello-file', 200, 100, 25)
    }

    if (url.pathname.endsWith('/chat/completions')) {
      if (url.pathname.startsWith('/sub/')) {
        if (subRound++ === 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant', content: '',
                tool_calls: [
                  { id: 'tc_w', type: 'function', function: { name: 'ws_write_file', arguments: '{"path":"hack.txt","content":"x"}' } },
                  { id: 'tc_r', type: 'function', function: { name: 'ws_read_file', arguments: '{"path":"note.txt"}' } },
                ],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 50, completion_tokens: 10 },
          }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '子代理完成汇报' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 60, completion_tokens: 8 },
        }))
        return
      }

      if (body.model === 'm-maxtok' && 'max_tokens' in body) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens' is not supported. Use 'max_completion_tokens' instead.", type: 'invalid_request_error', code: 'unsupported_parameter' } }))
        return
      }
      if (body.model === 'm-cachekey' && body.prompt_cache_key) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: "Unknown parameter: 'prompt_cache_key'", type: 'invalid_request_error' } }))
        return
      }
      if (body.model === 'm-stream-opt' && body.stream_options) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: "Unknown parameter: 'stream_options'", type: 'invalid_request_error' } }))
        return
      }
      if (body.model === 'm-stream-opt') {
        // 同时忽略 usage（模拟不支持 include_usage 且不报 usage 的中转），验证估算补账
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '无usage回答' }, finish_reason: 'stop' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }
      if (body.model === 'm-always-think') {
        const offRejected =
          body.reasoning_effort === 'none' ||
          body.thinking?.type === 'disabled' ||
          body.enable_thinking === false
        if (offRejected) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'reasoning_effort: thinking cannot be disabled for this model', type: 'invalid_request_error' } }))
          return
        }
        return openAiSse(res, 'off 已适配成功')
      }
      if (body.model === 'm-stream-drop') {
        streamDropCalls++
        if (streamDropCalls === 1) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '半截草稿' } }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5000, completion_tokens: 1234 } })}\n\n`)
          setTimeout(() => res.socket?.destroy(), 60)
          return
        }
        return openAiSse(res, '干净回答', 5000, 20)
      }
      if (body.model === 'm-jsonwhole') {
        const already = captured.filter((c) => c.body?.model === 'm-jsonwhole').length > 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (!already) {
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant', content: null,
                tool_calls: [
                  { id: 'jw_1', type: 'function', function: { name: 'ws_read_file', arguments: '{"path":"note.txt"}' } },
                  { id: 'jw_2', type: 'function', function: { name: 'ws_list_dir', arguments: '{}' } },
                ],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 80, completion_tokens: 15 },
          }))
          return
        }
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '两个工具都执行完了' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 10 },
        }))
        return
      }
      if (body.model === 'm-explicit-max') {
        return openAiSse(res, `max=${body.max_tokens}`, 20, 5)
      }
      return openAiSse(res, 'ok')
    }
    res.writeHead(404).end()
  })
})

await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const upPort = upstream.address().port
const upRoot = `http://127.0.0.1:${upPort}/v1`

const wsDir = join(root, 'ws')
mkdirSync(wsDir, { recursive: true })
writeFileSync(join(wsDir, 'note.txt'), 'hello-file')
writeFileSync(join(wsDir, 'secret.txt'), 'TOP_SECRET_123')
writeFileSync(join(wsDir, 'page.html'), '<!doctype html><script>1</script>ok')
writeFileSync(join(wsDir, 'mod.mjs'), 'export const v = 42')
writeFileSync(join(wsDir, 'tiny.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 255, 128]))

writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: MASTER,
  pair_devices: [{ id: 'd1', token_sha: createHash('sha256').update(DEV).digest('hex') }],
  base_url: upRoot,
  api_key: 'sk-main-secret',
  model: 'm-plain',
  max_tokens: 8192,
  perm_mode: 'bypass',
  prices: { 'm-stream-drop': { in: 2, cached_in: 1, out: 10 } },
  providers: [
    { id: 'pAnth', name: 'AnthMock', protocol: 'anthropic', base_url: `http://127.0.0.1:${upPort}/ant`, api_key: 'sk-ant-secret', models: ['claude-test-model'], model_meta: {} },
    { id: 'pStrict', name: 'StrictMock', protocol: 'openai', base_url: upRoot, api_key: 'sk-strict', models: ['m-maxtok', 'm-cachekey', 'm-stream-opt', 'm-explicit-max', 'm-jsonwhole'], model_meta: {} },
    { id: 'pThink', name: 'ThinkMock', protocol: 'openai', base_url: upRoot, api_key: 'sk-think', models: ['m-always-think'], model_meta: {} },
    { id: 'pStream', name: 'StreamMock', protocol: 'openai', base_url: upRoot, api_key: 'sk-stream', models: ['m-stream-drop'], model_meta: {} },
    { id: 'pPlain', name: 'PlainMock', protocol: 'openai', base_url: upRoot, api_key: 'sk-plain', models: ['m-plain'], model_meta: {} },
  ],
  active: { provider: 'pPlain', model: 'm-plain' },
  skills: [], mcp_servers: [], jobs: [], hooks: [],
}))

const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir: root })
const base = `http://127.0.0.1:${srv.port}`
const H = (tok = MASTER) => ({ 'X-Access-Token': tok, 'Content-Type': 'application/json' })

async function chat(payload) {
  const r = await fetch(`${base}/api/chat/start`, { method: 'POST', headers: H(), body: JSON.stringify(payload) })
  const text = await r.text()
  const events = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue
    try { events.push(JSON.parse(line.slice(5).trim())) } catch { /* ignore */ }
  }
  let visible = ''
  for (const ev of events) {
    if (ev.delta) visible += ev.delta
    if (ev.status === 'turn_reset' && ev.reset !== false) visible = ''
  }
  return { events, visible, raw: text }
}

try {
  console.log('\n== S1. Anthropic Messages 原生协议端到端 ==')
  const wsRes = await (await fetch(`${base}/api/ws`, { method: 'POST', headers: H(), body: JSON.stringify({ path: wsDir, name: 'proto-ws', perm: 'full' }) })).json()
  const wsId = wsRes.id
  check('工作区创建成功', !!wsId, JSON.stringify(wsRes))

  captured.length = 0
  const anthChat = await chat({
    conv_id: 'c-anth', model: 'claude-test-model', ws_id: wsId, thinking: 'medium',
    messages: [{ role: 'user', content: '读一下 note.txt' }],
  })
  const anthCalls = captured.filter((c) => c.path === '/ant/v1/messages')
  check('Anthropic 请求打到 /v1/messages 且带 x-api-key/anthropic-version', anthCalls.length >= 2 && anthCalls.every((c) => c.headers['x-api-key'] === 'sk-ant-secret' && c.headers['anthropic-version'] === '2023-06-01'), JSON.stringify(anthCalls.map((c) => c.path)))
  const b1 = anthCalls[0]?.body || {}
  check('原生 Anthropic 不带 OpenAI 字段且工具为 input_schema', !('stream_options' in b1) && !('prompt_cache_key' in b1) && Array.isArray(b1.tools) && b1.tools.every((t) => !!t.input_schema && !t.function), JSON.stringify(b1.tools?.[0] || {}).slice(0, 200))
  check('思考 medium 转 Anthropic thinking budget 且 max_tokens 充足、温度省略', b1.thinking?.type === 'enabled' && b1.thinking?.budget_tokens === 4096 && b1.max_tokens >= b1.thinking.budget_tokens + 1024 && !('temperature' in b1), JSON.stringify({ thinking: b1.thinking, max_tokens: b1.max_tokens, temperature: b1.temperature }))
  check('system 缓存断点已打（数组块带 cache_control）', Array.isArray(b1.system) && b1.system.some((x) => x.cache_control?.type === 'ephemeral'), JSON.stringify(b1.system).slice(0, 200))
  const b2 = anthCalls[anthCalls.length - 1]?.body || {}
  const roles2 = (b2.messages || []).map((m) => m.role)
  const altOk = roles2.every((r, i) => i === 0 || r !== roles2[i - 1])
  check('第二轮 Anthropic 消息角色严格交替且含 tool_result', altOk && JSON.stringify(b2.messages).includes('toolu_1') && JSON.stringify(b2.messages).includes('hello-file'), JSON.stringify(roles2))
  check('Anthropic 流式工具参数分片拼接精确、工具真实读取文件、最终正文干净', anthChat.visible === '已读到文件内容 hello-file' && JSON.stringify(anthChat.events).includes('note.txt'), JSON.stringify(anthChat.visible))
  const anthUsage = anthChat.events.find((e) => e.usage)?.usage
  check('Anthropic 缓存与输出 token 按轮累加（cached≥40）', !!anthUsage && anthUsage.cached >= 40 && anthUsage.completion >= 55, JSON.stringify(anthUsage))

  behavior = 'anth-once'
  let onceText = ''
  const cfgNow = loadConfig(srv.store)
  onceText = await llmOnce(srv.store, cfgNow, [{ role: 'system', content: '只回 JSON' }, { role: 'user', content: 'hi' }], {
    model: 'claude-test-model', extraBody: { reasoning_effort: 'none', response_format: { type: 'json_object' }, temperature: 0 },
  })
  const onceReq = captured[captured.length - 1]
  check('llmOnce 走 Anthropic 非流式且 reasoning_effort=none 转 thinking disabled、剔除 response_format', onceText === '{"yes":true}' && onceReq.path === '/ant/v1/messages' && onceReq.body.thinking?.type === 'disabled' && !('response_format' in onceReq.body) && onceReq.body.stream === false, JSON.stringify({ onceText, body: onceReq.body.thinking }))

  console.log('\n== S2. OpenAI max_tokens / prompt_cache_key / stream_options 400 不误删工具 ==')
  captured.length = 0
  const rMax = await chat({ conv_id: 'c-max', model: 'm-maxtok', thinking: 'auto', tools: true, messages: [{ role: 'user', content: 'hi' }] })
  const maxReqs = captured.filter((c) => c.body?.model === 'm-maxtok')
  check('max_tokens 400 自动切换 max_completion_tokens 且 tools 全程保留', rMax.visible === 'ok' && maxReqs.length === 2 && 'max_tokens' in maxReqs[0].body && 'max_completion_tokens' in maxReqs[1].body && maxReqs.every((c) => Array.isArray(c.body.tools)), JSON.stringify(maxReqs.map((c) => Object.keys(c.body))))
  let capsNow = loadConfig(srv.store).model_caps || {}
  check('max_tokens 400 未把 tools:false 写入 model_caps', !Object.keys(capsNow).some((k) => k.endsWith('|m-maxtok') && capsNow[k]?.tools === false))

  captured.length = 0
  const rCk = await chat({ conv_id: 'c-ck', model: 'm-cachekey', thinking: 'auto', tools: true, messages: [{ role: 'user', content: 'hi' }] })
  const ckReqs = captured.filter((c) => c.body?.model === 'm-cachekey')
  check('prompt_cache_key 400 第二次仅剥缓存键且 tools 保留（2 次完成，不再 3 次）', rCk.visible === 'ok' && ckReqs.length === 2 && ckReqs.every((c) => Array.isArray(c.body.tools)) && !('prompt_cache_key' in ckReqs[1].body), JSON.stringify(ckReqs.map((c) => [Array.isArray(c.body.tools), !!c.body.prompt_cache_key])))
  capsNow = loadConfig(srv.store).model_caps || {}
  check('prompt_cache_key 400 未写入 tools:false', !Object.keys(capsNow).some((k) => k.endsWith('|m-cachekey') && capsNow[k]?.tools === false))

  captured.length = 0
  const rSo = await chat({ conv_id: 'c-so', model: 'm-stream-opt', thinking: 'auto', tools: true, messages: [{ role: 'user', content: 'hi' }] })
  const soReqs = captured.filter((c) => c.body?.model === 'm-stream-opt')
  const soRow = srv.sessions.open().prepare("SELECT prompt, completion, rounds FROM usage_log WHERE conv_id='c-so' ORDER BY rowid DESC LIMIT 1").get()
  check('stream_options 400 剥离后不删工具；无 usage 上游按估算落库（prompt>0）', rSo.visible === '无usage回答' && soReqs.length === 2 && soReqs.every((c) => Array.isArray(c.body.tools)) && !soReqs[1].body.stream_options && Number(soRow?.prompt || 0) > 0, JSON.stringify({ reqs: soReqs.length, row: soRow }))

  captured.length = 0
  const rJw = await chat({ conv_id: 'c-jw', model: 'm-jsonwhole', ws_id: wsId, thinking: 'auto', tools: true, messages: [{ role: 'user', content: '读文件并列目录' }] })
  const jwReqs = captured.filter((c) => c.body?.model === 'm-jsonwhole')
  const jwNames = rJw.events.filter((e) => e.tool).map((e) => e.tool.name)
  check('非 SSE JSON 整包回退：一次返回两个无 index tool_calls 不粘连、各自执行且正文干净', rJw.visible === '两个工具都执行完了' && jwNames.includes('ws_read_file') && jwNames.includes('ws_list_dir') && !jwNames.includes('ws_read_filews_list_dir') && jwReqs.length === 2, JSON.stringify({ visible: rJw.visible, jwNames }))

  const rExplicitMax = await chat({ conv_id: 'c-expmax', model: 'm-explicit-max', thinking: 'auto', max_tokens: 4096, tools: true, messages: [{ role: 'user', content: 'hi' }] })
  const expReq = captured.filter((c) => c.body?.model === 'm-explicit-max').pop()
  check('body.max_tokens 优先于 cfg.max_tokens（4096 不再被盖成 8192/16384）', rExplicitMax.visible === 'max=4096' && expReq.body.max_tokens === 4096, JSON.stringify({ visible: rExplicitMax.visible, mt: expReq.body?.max_tokens }))

  console.log('\n== S3. 思考强度真实下发与自学习（不改用户主档） ==')
  const k3Off = buildThinkingWire({ id: 'kx', protocol: 'openai', base_url: 'https://api.example/v1' }, 'k3.2-flash', 'off')
  const k3X = buildThinkingWire({ id: 'kx', protocol: 'openai', base_url: 'https://api.example/v1' }, 'k3.2-flash', 'xhigh')
  const g5 = buildThinkingWire({ id: 'og', protocol: 'openai', base_url: 'https://api.openai.com/v1' }, 'gpt-5', 'xhigh')
  check('K3 纯模型 ID：off 映射 low 且标收敛，xhigh 映射 max；OpenAI GPT-5 xhigh 不映射非法 max', k3Off.params.reasoning_effort === 'low' && k3Off.clamped && k3X.params.reasoning_effort === 'max' && g5.params.reasoning_effort === 'high' && g5.maxCompletionTokens === true, JSON.stringify({ k3Off: k3Off.params, k3X: k3X.params, g5: g5.params }))
  check('错误分类器单测：OpenAI 标准 invalid_request max_tokens 不算 tools 错也不算 context 错', !isToolsUnsupportedError(400, '{"error":{"type":"invalid_request_error","message":"Unsupported parameter: max_tokens"}}') && !isContextWindowError(400, 'max_tokens exceeds maximum') && !isToolsUnsupportedError(400, '{"error":{"message":"tool_choice is not supported by this model"}}') && !isToolsUnsupportedError(400, 'Invalid value for tool_choice: none') && isToolsUnsupportedError(400, 'Tools are not supported by this model') && messageTokens({ content: null, tool_calls: [{ function: { arguments: 'x'.repeat(12000) } }] }) > 2000)

  captured.length = 0
  const beforeThinkCfg = loadConfig(srv.store)
  const t1 = await chat({ conv_id: 'c-think1', model: 'm-always-think', thinking: 'off', tools: true, messages: [{ role: 'user', content: 'hi' }] })
  const t1Reqs = captured.filter((c) => c.body?.model === 'm-always-think')
  const t1Cfg = loadConfig(srv.store)
  const tw = t1Cfg.providers.find((p) => p.id === 'pThink')?.model_meta?.['m-always-think']?.thinking_wire
  const winBody = t1Reqs[t1Reqs.length - 1]?.body || {}
  const winParams = winBody.thinking ? { thinking: winBody.thinking } : winBody.reasoning_effort ? { reasoning_effort: winBody.reasoning_effort } : winBody.enable_thinking !== undefined ? (winBody.thinking_budget ? { enable_thinking: winBody.enable_thinking, thinking_budget: winBody.thinking_budget } : { enable_thinking: winBody.enable_thinking }) : {}
  check('强制思考模型拒绝 off：候选编码阶梯自动重试成功且 tools 全程保留', t1.visible === 'off 已适配成功' && t1Reqs.length >= 3 && t1Reqs.length <= 4 && t1Reqs.every((c) => Array.isArray(c.body.tools)), `reqs=${t1Reqs.length} bodies=${JSON.stringify(t1Reqs.map((c) => ({ r: c.body.reasoning_effort, t: c.body.thinking, e: c.body.enable_thinking })))} visible=${t1.visible}`)
  check('自学习把该档位验证过的编码写入 thinking_wire，而用户 thinking 字段未改动', !!tw?.levelParams?.off && JSON.stringify(tw.levelParams.off) === JSON.stringify(winParams) && t1Cfg.thinking === beforeThinkCfg.thinking, JSON.stringify({ learned: tw?.levelParams?.off, winParams }))

  captured.length = 0
  const t2 = await chat({ conv_id: 'c-think2', model: 'm-always-think', thinking: 'off', tools: true, messages: [{ role: 'user', content: 'hi again' }] })
  const t2Reqs = captured.filter((c) => c.body?.model === 'm-always-think')
  const t2Usage = t2.events.find((e) => e.usage)?.usage
  check('第二轮首轮直接命中已学习的 off 编码（零 400 浪费）且 thinking_applied 可见', t2Reqs.length === 1 && t2.visible === 'off 已适配成功' && Array.isArray(t2Reqs[0].body.tools) && t2Usage?.thinking_applied && t2Usage.thinking_applied !== 'off', JSON.stringify({ reqs: t2Reqs.length, applied: t2Usage?.thinking_applied }))

  console.log('\n== S4. 断流重试不串文且两次物理请求 usage 均入账 ==')
  captured.length = 0
  const rDrop = await chat({ conv_id: 'c-drop', model: 'm-stream-drop', thinking: 'auto', tools: false, messages: [{ role: 'user', content: 'hi' }] })
  const dropRows = srv.sessions.open().prepare("SELECT SUM(prompt) p, SUM(completion) c, COUNT(*) n FROM usage_log WHERE conv_id='c-drop'").get()
  const hasTurnReset = rDrop.events.some((e) => e.status === 'turn_reset')
  check('断流重试发出 turn_reset，模拟前端可见正文无半截拼接', hasTurnReset && rDrop.visible === '干净回答' && !rDrop.visible.includes('半截草稿'), JSON.stringify({ visible: rDrop.visible, hasTurnReset }))
  check('第一次流已报的 5000/1234 与第二次 5000/20 均计入总账（total 10000/1254）', Number(dropRows?.p) === 10000 && Number(dropRows?.c) === 1254, JSON.stringify(dropRows))
  const dropUsageEv = rDrop.events.find((e) => e.usage)?.usage
  check('UI usage 事件的累计 token 与 DB 一致', !!dropUsageEv && dropUsageEv.prompt === 10000 && dropUsageEv.completion === 1254, JSON.stringify(dropUsageEv))

  console.log('\n== S5. 密钥权限 / 预览口令 / 掩码保护 / 删除复活修复 ==')
  const devCfg = await (await fetch(`${base}/api/config`, { headers: H(DEV) })).json()
  const devExp = await fetch(`${base}/api/config/export`, { headers: H(DEV) })
  const devImp = await fetch(`${base}/api/config/import`, { method: 'POST', headers: H(DEV), body: JSON.stringify({ config: {} }) })
  check('设备令牌不再拿到明文 access_token，且导出/导入完整配置返回 403', devCfg.access_token === '' && devExp.status === 403 && devImp.status === 403, JSON.stringify({ atk: devCfg.access_token, exp: devExp.status, imp: devImp.status }))
  const masterCfg = await (await fetch(`${base}/api/config`, { headers: H(MASTER) })).json()
  check('主口令仍可正常获取 access_token（兼容设置页展示）', masterCfg.access_token === MASTER)

  const maskedResp = await fetch(`${base}/api/providers`, { method: 'POST', headers: H(), body: JSON.stringify({ id: 'pPlain', name: 'PlainMock', base_url: upRoot, api_key: masterCfg.providers.find((p) => p.id === 'pPlain').api_key, models: ['m-plain'] }) })
  check('掩码 key 回传保存不会覆盖磁盘真 Key', maskedResp.status === 200 && loadConfig(srv.store).providers.find((p) => p.id === 'pPlain').api_key === 'sk-plain')

  const noTokPrev = await fetch(`${base}/api/preview/${wsId}/secret.txt`)
  const queryTokPrev = await fetch(`${base}/api/preview/${wsId}/secret.txt?token=${MASTER}`)
  const pathTokPrev = await fetch(`${base}/api/preview/${MASTER}/${wsId}/page.html`)
  check('预览接口无口令 401，带口令可读；HTML 带 CSP 沙箱与 nosniff', noTokPrev.status === 401 && queryTokPrev.status === 200 && (await queryTokPrev.text()) === 'TOP_SECRET_123' && pathTokPrev.status === 200 && String(pathTokPrev.headers.get('content-security-policy')).includes('sandbox'), `statuses=${noTokPrev.status}/${queryTokPrev.status}/${pathTokPrev.status}`)
  const prevCsp = String(pathTokPrev.headers.get('content-security-policy'))
  const modPrev = await fetch(`${base}/api/preview/${MASTER}/${wsId}/mod.mjs`)
  const pngPrev = await fetch(`${base}/api/preview/${MASTER}/${wsId}/tiny.png`)
  const pngBuf = new Uint8Array(await pngPrev.arrayBuffer())
  check('预览 CSP 允许常用 CDN 脚本且不放开 allow-same-origin，本地模块 CORS 与二进制 MIME 正确',
    prevCsp.includes('https:') && prevCsp.includes('http:') && prevCsp.includes('sandbox') && !prevCsp.includes('allow-same-origin')
      && modPrev.headers.get('access-control-allow-origin') === '*'
      && String(modPrev.headers.get('content-type')).includes('text/javascript')
      && pngPrev.headers.get('content-type') === 'image/png'
      && pngBuf.length === 11 && pngBuf[9] === 255 && pngBuf[10] === 128)
  const wsListForTicket = await (await fetch(`${base}/api/ws`, { headers: H() })).json()
  const previewTicket = (wsListForTicket.workspaces || []).find((w) => w.id === wsId)?.preview_ticket || ''
  const ticketPage = await fetch(`${base}/api/preview/${previewTicket}/${wsId}/page.html`)
  const ticketHtml = await ticketPage.text()
  const ticketOnApi = await fetch(`${base}/api/config`, { headers: { 'X-Access-Token': previewTicket } })
  const ticketWrongWs = await fetch(`${base}/api/preview/${previewTicket}/nonexistent-ws/page.html`)
  check('preview_ticket 免主口令读预览 HTML、不能访问其它 API、不能跨工作区读取',
    /^[0-9a-f]{32}$/.test(previewTicket) && ticketPage.status === 200 && ticketHtml.includes('__aivoicePreviewCmd')
      && ticketPage.headers.get('cache-control') === 'no-store'
      && ticketOnApi.status === 401 && ticketWrongWs.status === 401)
  mkdirSync(join(wsDir, 'dist', 'assets'), { recursive: true })
  writeFileSync(join(wsDir, 'dist', 'index.html'), '<!doctype html><head><script type="module" src="/assets/app.mjs"></script></head><body>ok</body>')
  const distPage = await fetch(`${base}/api/preview/${previewTicket}/${wsId}/dist/index.html`)
  const distHtml = await distPage.text()
  check('根路径资源 src="/assets/..." 自动改写到预览目录且注入 postMessage 桥',
    distHtml.includes(`src="/api/preview/${previewTicket}/${wsId}/dist/assets/app.mjs"`) && !distHtml.includes('src="/assets/app.mjs"') && distHtml.includes('__aivoicePreviewCmd'))

  const delRoot = mkdtempSync(join(tmpdir(), 'aivoice-del-prov-'))
  writeFileSync(join(delRoot, 'config.json'), JSON.stringify({ access_token: MASTER, base_url: 'https://old.example/v1', api_key: 'sk-old-delete', model: 'm1', providers: [{ id: 'only', name: 'only', base_url: 'https://old.example/v1', api_key: 'sk-old-delete', models: ['m1'] }], active: { provider: 'only', model: 'm1' } }))
  const delApp = createApp({ dataDir: delRoot })
  const delR = await delApp.app.request('/api/providers/only', { method: 'DELETE', headers: H() })
  const afterDelCfg = await (await delApp.app.request('/api/config', { headers: H() })).json()
  check('删除全部运营商后旧 Key 不会被 default 复活', delR.status === 200 && afterDelCfg.providers.every((p) => !p.has_key), JSON.stringify(afterDelCfg.providers))
  delApp.sessions.open().close()

  console.log('\n== S6. 子代理权限与角色工具名单强制 ==')
  const pSub = { id: 'pSub', name: 'SubMock', base_url: `http://127.0.0.1:${upPort}/sub/v1`, api_key: 'sk-sub', models: ['sub-model'], model_meta: {} }
  const cfgForSub = loadConfig(srv.store)
  cfgForSub.model = 'sub-model'
  cfgForSub.providers.push(pSub)
  saveConfig(srv.store, cfgForSub)

  const spyCalls1 = []
  subRound = 0
  const subExplore = await runTool('ws_agent', { task: '读 note.txt，顺便改 hack.txt', role: 'explore' }, {
    store: srv.sessions, cfgStore: srv.store, body: { ws_id: wsId, conv_id: 'conv-sub-explore' }, readState: {},
    execAgentTool: async (name) => { spyCalls1.push(name); return { ok: true, summary: 'ok', for_model: 'hello-file' } },
  })
  check('explore 子代理模型越权调 ws_write_file 被本地名单拦截，只读工具走 execAgentTool', spyCalls1.join(',') === 'ws_read_file' && subExplore.ok === true, JSON.stringify({ spyCalls1, ok: subExplore.ok }))

  subRound = 0
  const spyCalls2 = []
  await runTool('ws_agent', { task: '修改 hack.txt', role: 'coder' }, {
    store: srv.sessions, cfgStore: srv.store, body: { ws_id: wsId, conv_id: 'conv-sub-coder' }, readState: {},
    execAgentTool: async (name) => { spyCalls2.push(name); return { ok: true, summary: 'ok', for_model: 'written' } },
  })
  check('coder 子代理写工具经过 chat 注入的 execAgentTool 闸门（不直调 runTool 绕过确认）', spyCalls2.includes('ws_write_file') && !existsSync(join(wsDir, 'hack.txt')), JSON.stringify({ spyCalls2 }))

  console.log(`\n=== 双协议/思考/安全回归结果：${pass} 通过 / ${fail} 失败 ===`)
} catch (e) {
  fail++
  console.error('[UNCAUGHT]', e)
} finally {
  await srv.close()
  upstream.closeAllConnections?.()
  await new Promise((r) => upstream.close(r))
  try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows 句柄释放延迟可忽略 */ }
  process.exit(fail ? 1 : 0)
}
