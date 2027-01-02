// Codex 内核接入第一阶段离线测试：Responses 网关 + Chat/Anthropic 双向桥 + 官方 app-server 客户端。
// 分层保证：
//   A/B/C 层纯本地 mock HTTP/SSE，任何机器与 CI 都可离线跑、不花 API token、不碰鼠标键盘、不读用户 ~/.codex；
//   D 层为真实官方 codex.exe app-server 集成测试：仅当本机存在二进制且非 CI 环境时执行，CI/缺二进制自动跳过（带显式 SKIP 输出）。
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { resolveAgentEngine } from './src/coreCodex/engineSwitch.ts'
import {
  responsesInputToChatMessages,
  responsesToolsToChatTools,
  buildChatPayloadFromResponses,
  ChatToResponsesTranslator,
} from './src/coreCodex/responsesBridge.ts'
import { mapUpstreamErrorForCodex, parseUpstreamSseData } from './src/coreCodex/responsesGateway.ts'
import { CodexAppServerClient } from './src/coreCodex/appServerClient.ts'
import { openAIToAnthropicBody, AnthropicStreamTranslator } from './src/lib/llm/transport.ts'
import { startServer } from './src/index.ts'

let pass = 0, fail = 0, skipped = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ' -- ' + String(detail).slice(0, 400) : ''}`) }
}
const skip = (label, why) => { skipped++; console.log(`  [SKIP] ${label} -- ${why}`) }

function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`
}

function chatSse(textParts, extra = {}) {
  const frames = []
  for (const t of textParts) {
    frames.push(sseChunk({ choices: [{ index: 0, delta: { content: t }, finish_reason: null }] }))
  }
  frames.push(sseChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: extra.usage || { prompt_tokens: 123, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 60 } } }))
  frames.push('data: [DONE]\n\n')
  return frames.join('')
}

console.log('== A. 引擎开关隔离：默认 legacy，CU 永不误进 Codex ==')
{
  check('默认未配置时走 legacy', resolveAgentEngine({}, {}) === 'legacy')
  check('cfg.agent_engine=codex-rs 显式开启后才返回 codex-rs', resolveAgentEngine({ messages: [{ role: 'user', content: '写代码' }] }, { agent_engine: 'codex-rs' }) === 'codex-rs')
  check('单次 body.agent_engine=legacy 可强制逃生回旧引擎', resolveAgentEngine({ agent_engine: 'legacy' }, { agent_engine: 'codex-rs' }) === 'legacy')
  check('CU 桌面操控请求即便全局开了 codex-rs 也留在 legacy', resolveAgentEngine({ agent_engine: 'codex-rs', cu_mode: true }, { agent_engine: 'codex-rs' }) === 'legacy')
  check('全局默认开 codex-rs 时普通对话才走 codex-rs', resolveAgentEngine({ messages: [{ role: 'user', content: 'hi' }] }, { agent_engine: 'codex-rs' }) === 'codex-rs')
}

console.log('== B. Responses ⇄ Chat 纯转换桥（含并行工具、图片、Anthropic 角色交替、replaceArgs） ==')
{
  const input = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '查北京和上海天气' }] },
    { type: 'reasoning', summary: [] },
    { type: 'function_call', name: 'weather', arguments: '{"city":"北京"}', call_id: 'c1' },
    { type: 'function_call', name: 'weather', arguments: '{"city":"上海"}', call_id: 'c2' },
    { type: 'function_call_output', call_id: 'c1', output: '北京晴' },
    { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_text', text: '上海多云' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '请简洁回答' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '总结' }] },
  ]
  const msgs = responsesInputToChatMessages(input, '你是编程助手')
  check('instructions 成为首条 system 消息', msgs[0]?.role === 'system' && msgs[0]?.content === '你是编程助手')
  const asstToolMsgs = msgs.filter((m) => Array.isArray(m.tool_calls))
  check('连续两个并行 function_call 合并为单条 assistant.tool_calls（2 个工具）', asstToolMsgs.length === 1 && asstToolMsgs[0].tool_calls.length === 2)
  const toolMsgs = msgs.filter((m) => m.role === 'tool')
  check('工具结果转为 role=tool 且 tool_call_id 一一对应', toolMsgs.length === 2 && toolMsgs[0].tool_call_id === 'c1' && toolMsgs[1].tool_call_id === 'c2')
  check('工具输出图片单独作为后续 user 图片消息回传', msgs.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')))

  // 历史工具图片限量保留（防几十上百张截图 base64 在每轮请求里全量重传拖慢/撑爆上下文）
  {
    const many = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '任务开始' }, { type: 'input_image', image_url: 'data:image/png;base64,USER_IMG_KEEP' }] },
    ]
    for (let i = 1; i <= 6; i++) {
      many.push({ type: 'function_call', name: 'view_image', arguments: JSON.stringify({ path: `shot_${i}.png` }), call_id: `vc_${i}` })
      many.push({ type: 'function_call_output', call_id: `vc_${i}`, output: [{ type: 'input_image', image_url: `data:image/png;base64,IMG_${i}` }] })
    }
    const mMsgs = responsesInputToChatMessages(many, 'sys')
    const tMsgs = mMsgs.filter((m) => m.role === 'tool')
    const imgUrls = []
    for (const m of mMsgs) {
      if (m.role === 'user' && Array.isArray(m.content)) for (const p of m.content) if (p.type === 'image_url') imgUrls.push(p.image_url.url)
    }
    check('6 次工具看图历史：所有 6 条 role=tool 与 tool_call_id 配对完整保留（不产生悬空 tool_calls）',
      tMsgs.length === 6 && tMsgs.every((t) => t.tool_call_id && typeof t.content === 'string' && t.content.length > 0))
    check('工具截图实体只保留最近 4 张（IMG_3..IMG_6 保留、IMG_1/IMG_2 省略为文字占位），旧前缀稳定',
      imgUrls.filter((u) => u.startsWith('data:image/png;base64,IMG_')).length === 4 &&
      !imgUrls.includes('data:image/png;base64,IMG_1') && !imgUrls.includes('data:image/png;base64,IMG_2') &&
      imgUrls.includes('data:image/png;base64,IMG_3') && imgUrls.includes('data:image/png;base64,IMG_6') &&
      tMsgs.filter((t) => String(t.content).includes('已省略')).length === 2)
    check('用户自己上传的图片不受工具截图限量影响，原样保留', imgUrls.includes('data:image/png;base64,USER_IMG_KEEP'))
  }
  check('developer 角色映射为 system', msgs.some((m) => m.role === 'system' && String(m.content).includes('请简洁回答')))

  const anth = openAIToAnthropicBody({ model: 'claude-test', messages: msgs, tools: responsesToolsToChatTools([{ type: 'function', name: 'weather', description: '天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }, { type: 'web_search' }]) })
  let altOk = true
  for (let i = 1; i < anth.messages.length; i++) if (anth.messages[i].role === anth.messages[i - 1].role) altOk = false
  check('转换结果经 openAIToAnthropicBody 后角色严格交替且首条为 user', altOk && anth.messages[0]?.role === 'user')
  check('Responses 平铺 function 工具转为 Chat 嵌套结构且过滤 web_search', anth.tools.length === 1 && anth.tools[0].name === 'weather' && anth.tools[0].input_schema?.properties?.city)

  // 工具 arguments 的 __replaceArgs 语义（AnthropicStreamTranslator 真实输出）：先 '{}'，再 replaceArgs 全量覆盖
  const anthTr = new AnthropicStreamTranslator()
  const tr = new ChatToResponsesTranslator()
  const events = []
  const push = (arr) => { for (const e of arr) events.push(e) }
  push(tr.feed({ choices: [{ delta: { reasoning_content: '思考中' }, finish_reason: null }] }))
  push(tr.feed(anthTr.feed({ type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 20 } } })[0] || {}))
  const a1 = anthTr.feed({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'calc', input: {} } })
  for (const ch of a1) push(tr.feed(ch))
  const a2 = anthTr.feed({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"x":' } })
  for (const ch of a2) push(tr.feed(ch))
  const a3 = anthTr.feed({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '42}' } })
  for (const ch of a3) push(tr.feed(ch))
  for (const ch of anthTr.feed({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } })) push(tr.feed(ch))
  push(tr.finish())

  check('只发出一次 response.created', events.filter((e) => e.event === 'response.created').length === 1)
  check('reasoning_summary_text.delta 带数字 summary_index', events.some((e) => e.event === 'response.reasoning_summary_text.delta' && e.data.summary_index === 0 && e.data.delta === '思考中'))
  const fcDone = events.filter((e) => e.event === 'response.output_item.done' && e.data.item?.type === 'function_call')
  check('Anthropic replaceArgs 下 output_item.done 参数完整且不重复拼接', fcDone.length === 1 && JSON.parse(fcDone[0].data.item.arguments).x === 42 && fcDone[0].data.item.arguments === '{"x":42}', JSON.stringify(fcDone.map((e) => e.data.item?.arguments)))
  const comp = events.find((e) => e.event === 'response.completed')
  check('response.completed 带 id 与完整 usage（input/output/total_tokens）', !!comp?.data?.response?.id && comp.data.response.usage?.input_tokens === 120 && comp.data.response.usage?.output_tokens === 15 && comp.data.response.usage?.total_tokens === 135, JSON.stringify(comp?.data?.response?.usage))
  check('重复调用 finish 不会重复发送 completed', tr.finish().length === 0)

  check('402 映射为 insufficient_quota', mapUpstreamErrorForCodex(402, '{"error":{"message":"余额不足"}}').body.error.code === 'insufficient_quota')
  check('上下文超长 400 映射为 context_length_exceeded（触发 Codex 原生 auto-compact）', mapUpstreamErrorForCodex(400, 'This model maximum context length is 128000 tokens, got 150000').body.error.code === 'context_length_exceeded')
  check('SSE 内嵌 error 对象被 parseUpstreamSseData 识别抛出', (() => { try { parseUpstreamSseData(JSON.stringify({ error: { message: 'quota exhausted' } }), null); return false } catch { return true } })())
}

console.log('== C. 本地真实 HTTP 网关 E2E（Mock OpenAI Chat + Mock Anthropic Messages，全程离线） ==')
{
  const MODEL_CHAT = 'mock-codex-chat-model'
  const MODEL_ANT = 'mock-codex-anth-model'
  const seenChatReqs = []
  let mode = 'text'
  const upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    if (req.url?.endsWith('/chat/completions')) {
      const b = JSON.parse(raw || '{}')
      seenChatReqs.push(b)
      if (mode === 'ctx_error') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'maximum context length exceeded', code: 'context_length_exceeded' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (mode === 'tool') {
        res.write(sseChunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_w1', type: 'function', function: { name: 'weather', arguments: '{"city":' } }] }, finish_reason: null }] }))
        res.write(sseChunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"杭州"}' } }] }, finish_reason: null }] }))
        res.write(sseChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 300, completion_tokens: 20 } }))
        res.end('data: [DONE]\n\n')
        return
      }
      res.end(chatSse(['网关', '流式回复OK']))
      return
    }
    if (req.url?.endsWith('/v1/messages')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const ev = (t, d) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`
      res.write(ev('message_start', { type: 'message_start', message: { usage: { input_tokens: 88 } } }))
      res.write(ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_abc', name: 'weather', input: {} } }))
      res.write(ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":"苏州"}' } }))
      res.write(ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 11 } }))
      res.write(ev('message_stop', { type: 'message_stop' }))
      res.end()
      return
    }
    res.writeHead(404); res.end('{}')
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const dir = mkdtempSync(join(tmpdir(), 'aivoice-codex-gw-'))
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    access_token: 'gw-test-token',
    active: { provider: 'pChat', model: MODEL_CHAT },
    model: MODEL_CHAT,
    providers: [
      { id: 'pChat', name: 'pChat', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'k1', models: [MODEL_CHAT], rpm: 600 },
      { id: 'pAnt', name: 'pAnt', protocol: 'anthropic', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'k2', models: [MODEL_ANT], rpm: 600 },
    ],
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))
  const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir })
  try {
    const gw = srv.getCodexGatewayInfo()
    const readSse = async (res) => {
      const raw = await res.text()
      const out = []
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          const s = line.slice(5).trim()
          if (!s || s === '[DONE]') continue
          try { out.push(JSON.parse(s)) } catch { /* ignore */ }
        }
      }
      return { raw, evs: out }
    }

    const unauth = await fetch(`${gw.baseUrl}/responses`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    check('内部网关未带内部 token 一律 401（即便本机回环）', unauth.status === 401)

    mode = 'text'
    const r1 = await fetch(`${gw.baseUrl}/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gw.token}` },
      body: JSON.stringify({ model: MODEL_CHAT, stream: true, instructions: '系统指令', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '你好' }] }], reasoning: { effort: 'low' } }),
    })
    const s1 = await readSse(r1)
    const textDeltas = s1.evs.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta).join('')
    const completed1 = s1.evs.find((e) => e.type === 'response.completed')
    check('网关流式返回 response.output_text.delta 且拼出完整正文', r1.status === 200 && textDeltas === '网关流式回复OK', textDeltas)
    check('网关发出 response.completed 且 usage 映射正确（prompt=123/completion=45）', completed1?.response?.usage?.input_tokens === 123 && completed1?.response?.usage?.output_tokens === 45, JSON.stringify(completed1?.response?.usage))
    check('上游收到的 Chat 请求含 system 指令且无泄露的 Codex 内部字段', seenChatReqs[0]?.messages?.[0]?.role === 'system' && !('reasoning' in (seenChatReqs[0] || {})))

    mode = 'tool'
    const r2 = await fetch(`${gw.baseUrl}/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gw.token}` },
      body: JSON.stringify({
        model: MODEL_CHAT, stream: true,
        tools: [{ type: 'function', name: 'weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '杭州天气' }] }],
      }),
    })
    const s2 = await readSse(r2)
    const fcItem = s2.evs.filter((e) => e.type === 'response.output_item.done').map((e) => e.item).find((it) => it?.type === 'function_call')
    check('工具调用流转换后 output_item.done 携带完整 function_call 与参数', fcItem?.name === 'weather' && fcItem?.call_id === 'call_w1' && JSON.parse(fcItem.arguments).city === '杭州', JSON.stringify(fcItem))
    check('上游收到嵌套后的 tools.function 定义', seenChatReqs.at(-1)?.tools?.[0]?.function?.name === 'weather')

    // Anthropic 协议运营商自动经 transport.ts 转 Anthropic，再由网关翻回 Responses
    const r3 = await fetch(`${gw.baseUrl}/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gw.token}` },
      body: JSON.stringify({ model: MODEL_ANT, stream: true, input: [{ type: 'message', role: 'user', content: '苏州天气' }] }),
    })
    const s3 = await readSse(r3)
    const fcAnt = s3.evs.filter((e) => e.type === 'response.output_item.done').map((e) => e.item).find((it) => it?.type === 'function_call')
    check('Anthropic 原生 Messages 流自动桥接为 Codex Responses function_call（参数不重复）', fcAnt?.call_id === 'toolu_abc' && fcAnt.arguments === '{"city":"苏州"}', JSON.stringify(fcAnt))

    mode = 'ctx_error'
    const r4 = await fetch(`${gw.baseUrl}/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gw.token}` },
      body: JSON.stringify({ model: MODEL_CHAT, stream: true, input: 'hi' }),
    })
    check('上游上下文超长经网关 HTTP 透传为 400 context_length_exceeded（或流内 response.failed）', r4.status === 400 || (await r4.text()).includes('context_length_exceeded'))

    await new Promise((r) => setTimeout(r, 150))
    const usageRows = srv.sessions.open().prepare("SELECT model, prompt, completion FROM usage_log WHERE model = ?").all(MODEL_CHAT)
    check('网关用量正确落库 usage_log', usageRows.some((r) => Number(r.prompt) >= 123 && Number(r.completion) >= 45), JSON.stringify(usageRows))

    const st = await fetch(`http://127.0.0.1:${srv.port}/api/codex/status`, { headers: { 'X-Access-Token': 'gw-test-token' } }).then((r) => r.json())
    check('/api/codex/status 可用且不泄露内部 token 原文', st.ok === true && st.gatewayPath === '/internal/codex/v1' && !JSON.stringify(st).includes(gw.token))
  } finally {
    await srv.close()
    await new Promise((r) => upstream.close(r))
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

console.log('== D. 真实官方 Rust codex.exe app-server ⇄ 本地 Responses 网关 ⇄ Mock Chat 模型端到端 ==')
{
  const bin = CodexAppServerClient.findBinary(process.env.AIVOICE_CODEX_BIN || '')
  const isCi = !!process.env.CI || process.env.GITHUB_ACTIONS === 'true'
  if (isCi) {
    skip('官方 codex.exe 真实子进程集成测试', 'CI 环境不依赖外部预置二进制（纯离线 A/B/C 层已覆盖协议转换）')
  } else if (!bin || !existsSync(bin)) {
    skip('官方 codex.exe 真实子进程集成测试', '本机未找到官方 codex.exe（可用 AIVOICE_CODEX_BIN 指定）')
  } else {
    console.log(`  使用官方二进制: ${bin}`)
    const MODEL = 'codex-e2e-mock-model'
    const MAGIC = 'CODEX_RUST_对接成功'
    let codexSawRequest = null
    const codexChatRequests = []
    const llmMock = createServer(async (req, res) => {
      let raw = ''
      for await (const c of req) raw += c
      if (req.url?.includes('/chat/completions')) {
        codexSawRequest = JSON.parse(raw || '{}')
        codexChatRequests.push(codexSawRequest)
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        if (modeRef.mode === 'tool_loop') {
          const b = codexSawRequest
          const hasToolResult = (b.messages || []).some((m) => m.role === 'tool' && String(m.content || '').includes('CODEX_TOOL_OK'))
          if (hasToolResult) {
            res.end(chatSse(['TOOL_LOOP_OK']))
            return
          }
          const tools = Array.isArray(b.tools) ? b.tools : []
          const shellTool = tools.find((t) => {
            const fn = t.function || {}
            const props = fn.parameters?.properties || {}
            return props.command || props.cmd
          })
          const fnName = shellTool?.function?.name || 'shell'
          const props = shellTool?.function?.parameters?.properties || {}
          const args = props.cmd !== undefined
            ? JSON.stringify({ cmd: 'echo CODEX_TOOL_OK' })
            : JSON.stringify({ command: ['cmd.exe', '/d', '/c', 'echo CODEX_TOOL_OK'] })
          res.write(sseChunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_codex_t1', type: 'function', function: { name: fnName, arguments: args } }] }, finish_reason: null }] }))
          res.write(sseChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 500, completion_tokens: 20 } }))
          res.end('data: [DONE]\n\n')
          return
        }
        res.end(chatSse([MAGIC], { usage: { prompt_tokens: 456, completion_tokens: 12 } }))
        return
      }
      res.writeHead(404); res.end('{}')
    })
    const modeRef = { mode: 'text' }
    await new Promise((r) => llmMock.listen(0, '127.0.0.1', r))
    const llmPort = llmMock.address().port
    const dir = mkdtempSync(join(tmpdir(), 'aivoice-codex-e2e-'))
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      access_token: 'codex-e2e-token',
      active: { provider: 'pCodexE2E', model: MODEL },
      model: MODEL,
      providers: [{ id: 'pCodexE2E', name: 'pCodexE2E', base_url: `http://127.0.0.1:${llmPort}/v1`, api_key: 'sk-mock', models: [MODEL], rpm: 600 }],
      thinking: 'low',
      skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
    }))
    const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir })
    const gw = srv.getCodexGatewayInfo()
    const codexHome = join(dir, 'codex_home')
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(codexHome, { recursive: true })
    writeFileSync(join(codexHome, 'config.toml'), [
      `model_provider = "aivoice-local"`,
      `model = "${MODEL}"`,
      `preferred_auth_method = "apikey"`,
      `web_search = "disabled"`,
      `model_context_window = 200000`,
      ``,
      `[model_providers.aivoice-local]`,
      `name = "AIVoice Local Responses Gateway"`,
      `base_url = "${gw.baseUrl}"`,
      `wire_api = "responses"`,
      `env_key = "AIVOICE_CODEX_GW_KEY"`,
      `requires_openai_auth = false`,
      `request_max_retries = 0`,
      `stream_max_retries = 0`,
      ``,
    ].join('\n'), 'utf8')

    const notifications = []
    let turnDoneResolve = null
    const turnDonePromise = new Promise((r) => { turnDoneResolve = r })
    const client = new CodexAppServerClient({
      binaryPath: bin,
      codexHome,
      cwd: workDir,
      env: { AIVOICE_CODEX_GW_KEY: gw.token },
      onNotification: (method, params) => {
        notifications.push({ method, params })
        if (method === 'turn/completed') turnDoneResolve?.(params)
      },
      log: undefined,
    })

    try {
      await client.start()
      check('官方 codex.exe app-server 完成 initialize + initialized 握手', client.isRunning())

      const tsRes = await client.request('thread/start', {
        cwd: workDir,
        model: MODEL,
        modelProvider: 'aivoice-local',
        approvalPolicy: 'never',
        sandbox: 'read-only',
      }, 45_000)
      const threadId = tsRes?.thread?.id
      check('thread/start 返回有效 thread.id', typeof threadId === 'string' && threadId.length > 0, JSON.stringify(tsRes).slice(0, 200))

      const turnRes = await client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: '请回复指定测试暗号', text_elements: [] }],
      }, 45_000)
      check('turn/start 返回 turn 对象', typeof turnRes?.turn?.id === 'string')

      const timeoutP = new Promise((_, rej) => setTimeout(() => rej(new Error('等待 turn/completed 超时（60s）\nstderrTail=' + client.getStderrTail().join('\n'))), 60_000))
      const doneParams = await Promise.race([turnDonePromise, timeoutP])
      const deltaText = notifications.filter((n) => n.method === 'item/agentMessage/delta').map((n) => n.params?.delta || '').join('')
      check('Codex Rust 发出的 Responses 请求到达本地网关并被桥接成 Chat 请求', !!codexSawRequest && Array.isArray(codexSawRequest.messages), codexSawRequest ? 'ok' : '未收到上游请求')
      check('Codex Rust 收到网关转换后的 Responses SSE 并流式吐出正文暗号', deltaText.includes(MAGIC), JSON.stringify({ deltaText, itemTypes: notifications.filter((n) => n.method === 'item/completed').map((n) => n.params?.item?.type) }))
      check('turn/completed 终态为 completed 且无错误', doneParams?.turn?.status === 'completed' && !doneParams?.turn?.error, JSON.stringify(doneParams?.turn))
      // 验证历史持久化：rollout 文件写入 CODEX_HOME/sessions
      const sessionsDir = join(codexHome, 'sessions')
      check('CODEX_HOME 下生成了 Codex 原生会话/rollout 持久化目录', existsSync(sessionsDir) || existsSync(join(codexHome, 'session_index.jsonl')))

      // E2E 工具闭环：同一 Codex 内核发起真实工具调用 → 执行命令拿到 stdout → 经网关回传模型 → 第二轮交付正文
      modeRef.mode = 'tool_loop'
      codexChatRequests.length = 0
      notifications.length = 0
      turnDoneResolve = null
      let nextTurnDone = null
      const nextTurnP = new Promise((r) => { nextTurnDone = r })
      turnDoneResolve = nextTurnDone
      const tsTool = await client.request('thread/start', {
        cwd: workDir,
        model: MODEL,
        modelProvider: 'aivoice-local',
        approvalPolicy: 'never',
        sandbox: 'workspace-write',
      }, 45_000)
      const toolThreadId = tsTool?.thread?.id
      await client.request('turn/start', {
        threadId: toolThreadId,
        input: [{ type: 'text', text: '请执行 echo 命令并告诉我输出', text_elements: [] }],
      }, 45_000)
      const doneTool = await Promise.race([
        nextTurnP,
        new Promise((_, rej) => setTimeout(() => rej(new Error('工具轮 turn/completed 超时\nnotifs=' + JSON.stringify(notifications.slice(-10)).slice(0, 800))), 60_000)),
      ])
      const toolDeltas = notifications.filter((n) => n.method === 'item/agentMessage/delta').map((n) => n.params?.delta || '').join('')
      const toolMsgSeen = codexChatRequests.length >= 2 && codexChatRequests[1].messages.some((m) => m.role === 'tool')
      check('Codex 首轮模型发起工具调用后真实执行并拿到 stdout 回传（第二轮请求带 role=tool）', toolMsgSeen, JSON.stringify(codexChatRequests.map((r) => ({ roles: (r.messages || []).map((m) => m.role), tools: (r.tools || []).map((t) => t.function?.name) }))).slice(0, 500))
      check('工具结果经网关回传模型后第二轮完整交付 TOOL_LOOP_OK 且 turn 完成', doneTool?.turn?.status === 'completed' && toolDeltas.includes('TOOL_LOOP_OK'), JSON.stringify({ toolDeltas, status: doneTool?.turn?.status, err: doneTool?.turn?.error }))
    } catch (e) {
      check('官方 codex.exe 端到端流程无异常', false, `${String(e?.message || e)}\nstderr=${client.getStderrTail().slice(-12).join('\n')}\nnotifs=${JSON.stringify(notifications.slice(-8)).slice(0, 600)}`)
    } finally {
      await client.close()
      await srv.close()
      await new Promise((r) => llmMock.close(r))
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch {}
    }
  }
}

console.log(`\n=== Codex 网关与桥接测试：${pass} 通过 / ${fail} 失败 / ${skipped} 跳过 ===`)
process.exit(fail ? 1 : 0)
