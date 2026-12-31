// WorkBuddy AI 本地免费额度中转离线测试：
// 信封加解密往返、URL/思考参数规整、SSE 清洗/非流式聚合、本地鉴权与 llmOnce 经本地 HTTP 中转端到端。
// 不连真实 WorkBuddy 网关、不 attach 真实进程、不动用户 config.json、不动键鼠（CI 可跑）。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { loadConfig, saveConfig, chatCompletionsUrl, modelsUrlFor, llmHeaders } from './src/config.ts'
import { llmOnceDetailed } from './src/lib/llm/llmonce.ts'
import {
  deriveProtectorKey,
  openEncryptedEnvelope,
  isWorkbuddyProvider,
  setWorkbuddyRelayPort,
  buildWorkbuddyUpstreamBody,
  sanitizeWorkbuddyChunk,
  collectWorkbuddyCompletion,
  createWorkbuddyCleanStream,
  invalidateWorkbuddyTokenCache,
  loadWorkbuddyCatalog,
} from './src/lib/llm/workbuddyRelay.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 400)}` : '')) }
}

const encU32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const encLp = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([encU32(b.length), b]) }
function fieldAad(keyId, framing) {
  return Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'), Buffer.from([1]),
    encLp(framing === 'file' ? 'WBEF1' : 'WBEV1'), encLp('sym-v1'), encU32(1), encLp(keyId),
    Buffer.from([framing === 'file' ? 1 : 2]), Buffer.from([0]), Buffer.from([0]),
  ])
}
function sealEnvelope(plain, keyObj, framing = 'field') {
  const nonce = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', keyObj.key, nonce, { authTagLength: 16 })
  c.setAAD(fieldAad(keyObj.keyId, framing))
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return Buffer.from(JSON.stringify({
    suite: 1, keyId: keyObj.keyId, nonce: nonce.toString('base64'),
    authTag: c.getAuthTag().toString('base64'), ciphertext: ct.toString('base64'),
  })).toString('base64')
}

function makeJwt(sub, exp) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'none' })}.${b64({ sub, exp })}.sig`
}

function sseStreamText(lines, splitAt = 0) {
  const full = lines.map((l) => (typeof l === 'string' && (l.startsWith(':') || l.startsWith('data:'))) ? l : `data: ${JSON.stringify(l)}`).join('\r\n\r\n') + '\r\n\r\ndata: [DONE]\r\n\r\n'
  const encoder = new TextEncoder()
  if (!splitAt) return new Response(encoder.encode(full)).body
  return new ReadableStream({
    start(ctrl) {
      const bytes = encoder.encode(full)
      for (let i = 0; i < bytes.length; i += splitAt) ctrl.enqueue(bytes.slice(i, i + splitAt))
      ctrl.close()
    },
  })
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'aivoice-wb-relay-'))
  const wbHome = join(root, 'wb-home')
  const dataDir = join(root, 'data')
  const origWbHome = process.env.WORKBUDDY_AI_HOME
  const origFetch = globalThis.fetch

  try {
    // 1. 信封加解密
    const secret = Buffer.from('wb-test-secret-key-material-32bytes').toString('base64')
    const keyObj = deriveProtectorKey(secret)
    const at = makeJwt('user-1', Math.floor(Date.now() / 1000) + 3600)
    check('AES-256-GCM 字段信封解密往返', openEncryptedEnvelope(sealEnvelope(at, keyObj), keyObj, 'field').toString('utf8') === at)
    let wrongThrew = false
    try { openEncryptedEnvelope(sealEnvelope(at, keyObj), deriveProtectorKey('other-secret'), 'field') } catch { wrongThrew = true }
    check('错误密钥解密被拒绝（GCM 完整性校验）', wrongThrew)

    // 2. 构造本地伪登录文件 + 已缓存密钥，测试完整 HTTP 链路
    writeFileSync(join(root, 'placeholder'), '')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(wbHome, 'auth'), { recursive: true })
    writeFileSync(join(wbHome, 'auth', 'workbuddy-desktop-ai.info'), JSON.stringify({
      account: { uid: 'user-1' },
      auth: { accessToken: { $wbEncrypted: 1, envelope: sealEnvelope(at, keyObj) }, domain: 'workbuddy.ai', lastRefreshTime: Date.now() },
    }))
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'workbuddy_relay_secret.json'), JSON.stringify({ protectorKeyHex: keyObj.key.toString('hex'), keyId: keyObj.keyId }))
    process.env.WORKBUDDY_AI_HOME = wbHome
    invalidateWorkbuddyTokenCache()

    // 3. URL / 头 / 请求体规整纯函数
    const wbProv = { id: 'workbuddy-ai', workbuddy: 'ai', base_url: 'http://workbuddy-ai.local/v1', api_key: 'local-secret', protocol: 'openai' }
    check('isWorkbuddyProvider 识别标记与普通运营商隔离', isWorkbuddyProvider(wbProv) && !isWorkbuddyProvider({ id: 'x', base_url: 'https://api.openai.com/v1' }))
    setWorkbuddyRelayPort(45678)
    check('chatCompletionsUrl / modelsUrlFor 使用当前绑定中转端口', chatCompletionsUrl(wbProv) === 'http://127.0.0.1:45678/wb-relay/v1/chat/completions' && modelsUrlFor(wbProv) === 'http://127.0.0.1:45678/wb-relay/v1/models')
    check('llmHeaders 携带本地中转 Bearer 密钥', llmHeaders(wbProv, true).Authorization === 'Bearer local-secret')

    const cat = loadWorkbuddyCatalog(true).models
    check('目录缓存读取或内置兜底可用且包含免费模型', cat.length >= 3 && cat.some((m) => m.id === 'hy4.1-flash'))
    const hyMeta = cat.find((m) => m.id === 'hy4.1-flash')
    const b1 = buildWorkbuddyUpstreamBody({
      model: 'hy4.1-flash',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
      max_completion_tokens: 999999,
      thinking: { type: 'disabled' },
      stream_options: { include_usage: true },
      tool_choice: 'auto',
    }, [hyMeta])
    check('请求体强制 stream=true 且补首条 system', b1.stream === true && b1.messages[0].role === 'system' && b1.messages[1].content === 'hi')
    check('max_tokens 转换并按模型 maxOutputTokens 封顶、思考关档转 none、剥离 stream_options/孤立 tool_choice',
      b1.max_tokens === hyMeta.maxOutputTokens && b1.reasoning_effort === 'none' && !('thinking' in b1) && !('stream_options' in b1) && !('tool_choice' in b1))
    const b2 = buildWorkbuddyUpstreamBody({
      model: 'x',
      messages: [{ role: 'developer', content: 'sys' }, { role: 'user', content: 'u' }],
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
      tool_choice: 'auto',
      reasoning_effort: 'none',
    }, [])
    check('developer 角色转 system、保留 tool_choice、none 思考档透传', b2.messages[0].role === 'system' && b2.tool_choice === 'auto' && b2.reasoning_effort === 'none')

    // 4. chunk 清洗与非流式聚合（含跨包 CRLF 截断）
    const rawLines = [
      ': heartbeat',
      { id: 'c1', model: 'hy4.1-flash-free', choices: [{ index: 0, delta: { role: 'assistant', content: '', reasoning_content: '想', function_call: { name: '', arguments: '' }, tool_calls: [] }, finish_reason: '' }] },
      { id: 'c1', model: 'hy4.1-flash-free', choices: [{ index: 0, delta: { reasoning_content: '吧', content: '你好' }, finish_reason: '' }] },
      { id: 'c1', model: 'hy4.1-flash-free', choices: [{ index: 0, delta: { content: '，世界', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_', arguments: '' } }] }, finish_reason: '' }] },
      { id: 'c1', model: 'hy4.1-flash-free', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'weather', arguments: '{"city":' } }] }, finish_reason: '' }] },
      { id: 'c1', model: 'hy4.1-flash-free', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"SZ"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 } },
    ]
    const clean0 = sanitizeWorkbuddyChunk({ choices: [{ index: 0, delta: { content: '', tool_calls: [], function_call: { name: '', arguments: '' } }, finish_reason: '' }] }, 'hy4.1-flash')
    check('纯空 delta 无 finish/usage 的 chunk 清洗返回 null', clean0 === null)
    const clean1 = sanitizeWorkbuddyChunk(rawLines[2], 'hy4.1-flash')
    check('清洗 chunk 改写回请求模型、finish_reason 空串转 null、剥离空 function_call/tool_calls',
      clean1.model === 'hy4.1-flash' && clean1.choices[0].finish_reason === null && !('function_call' in clean1.choices[0].delta) && !('tool_calls' in clean1.choices[0].delta) && clean1.choices[0].delta.reasoning_content === '吧')

    const agg = await collectWorkbuddyCompletion(sseStreamText(rawLines.slice(1), 7), 'hy4.1-flash')
    check('非流式聚合正文/思考/跨 chunk 工具参数/usage 完整',
      agg.choices[0].message.content === '你好，世界' && agg.choices[0].message.reasoning_content === '想吧' &&
      agg.choices[0].message.tool_calls[0].function.name === 'get_weather' && agg.choices[0].message.tool_calls[0].function.arguments === '{"city":"SZ"}' &&
      agg.choices[0].finish_reason === 'tool_calls' && agg.usage.total_tokens === 35 && agg.model === 'hy4.1-flash', JSON.stringify(agg).slice(0, 200))

    const cleanStreamText = await new Response(createWorkbuddyCleanStream(sseStreamText(rawLines.slice(1), 11), 'hy4.1-flash')).text()
    check('流式输出标准 SSE 且以 [DONE] 收尾', cleanStreamText.includes('data: [DONE]') && cleanStreamText.includes('"model":"hy4.1-flash"') && !cleanStreamText.includes('heartbeat'))

    // 5. 本地服务路由 + llmOnce 走真实 HTTP 本地中转端到端
    let upstreamCalls = []
    let upstreamNonSseMode = ''
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.startsWith('https://www.workbuddy.ai/')) {
        const headers = Object.fromEntries(Object.entries(init?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]))
        const body = JSON.parse(String(init?.body || '{}'))
        upstreamCalls.push({ url, headers, body })
        if (upstreamNonSseMode === 'error-json') {
          return new Response(JSON.stringify({ code: 11101, msg: 'busy server error' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        if (upstreamNonSseMode === 'valid-json') {
          return new Response(JSON.stringify({ id: 'j1', object: 'chat.completion', created: 1, model: 'hy4.1-flash-free', choices: [{ index: 0, message: { role: 'assistant', content: 'JSON_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        if (body.messages.some((m) => m.role === 'user' && String(m.content).includes('NEED_FAIL'))) {
          return new Response(JSON.stringify({ code: 11101, msg: 'bad request test' }), { status: 400, headers: { 'Content-Type': 'application/json' } })
        }
        return new Response(sseStreamText([
          { id: 'u1', choices: [{ index: 0, delta: { role: 'assistant', content: 'PONG', reasoning_content: 't' }, finish_reason: '' }] },
          { id: 'u1', choices: [{ index: 0, delta: { content: '!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } },
        ], 5), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return origFetch(input, init)
    }

    const cfg = {
      access_token: 'master-wb-test',
      model: 'hy4.1-flash',
      thinking: 'off',
      providers: [{
        id: 'workbuddy-ai', workbuddy: 'ai', name: 'WB', protocol: 'openai',
        base_url: 'http://workbuddy-ai.local/v1', api_key: 'local-secret', models: ['hy4.1-flash'], model_meta: {},
      }],
      active: { provider: 'workbuddy-ai', model: 'hy4.1-flash' },
    }
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify(cfg))
    const srv = await startServer({ dataDir, port: 0, host: '127.0.0.1' })
    try {
      setWorkbuddyRelayPort(srv.port)

      const unauth = await origFetch(`http://127.0.0.1:${srv.port}/wb-relay/v1/models`)
      check('本地中转 /models 无本地密钥拒绝 401', unauth.status === 401)

      const modelsRes = await origFetch(`http://127.0.0.1:${srv.port}/wb-relay/v1/models`, { headers: { Authorization: 'Bearer local-secret' } })
      const modelsJson = await modelsRes.json()
      check('本地中转 /models 带密钥返回 OpenAI 列表且带上下文窗口', modelsRes.status === 200 && Array.isArray(modelsJson.data) && modelsJson.data.some((m) => m.id === 'hy4.1-flash' && m.context_length > 0))

      const noApiAuth = await appStatusNoToken(srv.port)
      const crossOriginStatus = (await origFetch(`http://127.0.0.1:${srv.port}/api/workbuddy/status`, { headers: { Origin: 'https://evil.example.com' } })).status
      check('/api/workbuddy/status 本机回环免口令、跨站无口令仍拒绝 401', noApiAuth === 200 && crossOriginStatus === 401, JSON.stringify({ noApiAuth, crossOriginStatus }))

      const stRes = await origFetch(`http://127.0.0.1:${srv.port}/api/workbuddy/status`, { headers: { 'X-Access-Token': 'master-wb-test' } })
      const stJson = await stRes.json()
      check('/api/workbuddy/status 正确识别本机已登录态与免费模型', stRes.status === 200 && stJson.loggedIn === true && stJson.providerAdded === true && stJson.freeModels.includes('hy4.1-flash'), JSON.stringify(stJson))

      const once = await llmOnceDetailed(srv.store, loadConfig(srv.store), [{ role: 'user', content: 'ping' }], { model: 'hy4.1-flash', provider: wbProv, maxTokens: 100 })
      check('llmOnceDetailed 非流式经本地中转拿到正文与 usage（首条 system 已自动补齐）',
        once.text === 'PONG!' && once.usage?.prompt === 12 && once.finishReason === 'stop' && upstreamCalls.at(-1).body.stream === true && upstreamCalls.at(-1).body.messages[0].role === 'system',
        JSON.stringify(once))
      check('上游请求携带 WorkBuddy 网关鉴权与渠道头而非本地密钥', upstreamCalls.at(-1).headers.authorization === `Bearer ${at}` && upstreamCalls.at(-1).headers['x-codebuddy-request'] === '1')

      upstreamCalls = []
      const streamResp = await origFetch(`http://127.0.0.1:${srv.port}/wb-relay/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: 'Bearer local-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'hy4.1-flash', stream: true, messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'go' }] }),
      })
      const streamBody = await streamResp.text()
      check('客户端流式请求透传清洗后 SSE（含思考流与 usage）', streamResp.status === 200 && streamBody.includes('"content":"PONG"') && streamBody.includes('"reasoning_content":"t"') && streamBody.endsWith('data: [DONE]\n\n'))

      const failOnce = await llmOnceDetailed(srv.store, loadConfig(srv.store), [{ role: 'user', content: 'NEED_FAIL' }], { model: 'hy4.1-flash', provider: wbProv, maxTokens: 100 })
      check('上游 400 原样透传状态码与错误文本给上层自适配', failOnce.status === 400 && failOnce.error.includes('bad request test'), JSON.stringify(failOnce))

      // 防吞错与防空流伪造 [DONE] 专项回归
      const envelopeStream = await new Response(createWorkbuddyCleanStream(sseStreamText([{ code: 11128, msg: '本次调用没通过渠道校验' }]), 'hy4.1-flash')).text()
      check('SSE 内 {code,msg} 错误信封转成终态 error，不吞成空成功', envelopeStream.includes('"error"') && envelopeStream.includes('本次调用没通过渠道校验') && !envelopeStream.includes('"choices"'), envelopeStream.slice(0, 300))

      const heartbeatOnly = await new Response(createWorkbuddyCleanStream(sseStreamText([': heartbeat']), 'hy4.1-flash')).text()
      check('纯心跳/空流不再伪装成无错 [DONE]，发出 upstream_empty_stream 错误', heartbeatOnly.includes('upstream_empty_stream') && heartbeatOnly.trimEnd().endsWith('data: [DONE]'), heartbeatOnly)

      let collectThrew = false
      try { await collectWorkbuddyCompletion(sseStreamText([': heartbeat']), 'hy4.1-flash') } catch { collectThrew = true }
      check('非流式收集遇到纯空流抛错而非返回空 chat.completion', collectThrew)

      upstreamNonSseMode = 'error-json'
      const nonSseErrResp = await origFetch(`http://127.0.0.1:${srv.port}/wb-relay/v1/chat/completions`, {
        method: 'POST', headers: { Authorization: 'Bearer local-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'hy4.1-flash', stream: false, messages: [{ role: 'user', content: 'x' }] }),
      })
      const nonSseErrBody = await nonSseErrResp.text()
      check('HTTP 200 但 Content-Type 为非 SSE 错误 JSON 时转成 HTTP 502 透传错误', nonSseErrResp.status === 502 && nonSseErrBody.includes('busy server'), nonSseErrBody)

      upstreamNonSseMode = 'valid-json'
      const nonSseOk = await origFetch(`http://127.0.0.1:${srv.port}/wb-relay/v1/chat/completions`, {
        method: 'POST', headers: { Authorization: 'Bearer local-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'hy4.1-flash', stream: false, messages: [{ role: 'user', content: 'x' }] }),
      })
      const nonSseOkJson = await nonSseOk.json()
      check('HTTP 200 非 SSE 合法 chat.completion 非流式请求直接可用', nonSseOk.status === 200 && nonSseOkJson.choices?.[0]?.message?.content === 'JSON_OK')
      upstreamNonSseMode = ''

      const enRes = await origFetch(`http://127.0.0.1:${srv.port}/api/workbuddy/enable`, {
        method: 'POST', headers: { 'X-Access-Token': 'master-wb-test', 'Content-Type': 'application/json' }, body: '{}',
      })
      const enJson = await enRes.json()
      const afterCfg = loadConfig(srv.store)
      const wbAfter = afterCfg.providers.find((p) => p.id === 'workbuddy-ai')
      check('POST /api/workbuddy/enable 写入运营商与免费模型、上下文/视觉/思考标签和零价目（不改当前 active 模型）',
        enRes.status === 200 && enJson.ok === true && wbAfter.workbuddy === 'ai' && wbAfter.models.includes('hy4.1-flash') &&
        afterCfg.provider_prices['workbuddy-ai']['hy4.1-flash'].in === 0 && afterCfg.prices['hy4.1-flash'].out === 0 &&
        afterCfg.active.model === 'hy4.1-flash', JSON.stringify(enJson).slice(0, 200))

      const refRes = await origFetch(`http://127.0.0.1:${srv.port}/api/providers/${wbAfter.id}/refresh`, {
        method: 'POST', headers: { 'X-Access-Token': 'master-wb-test' },
      })
      const refJson = await refRes.json()
      check('运营商「获取模型」refresh 经本地 /models 拉取并回填 model_meta ctx/caps',
        refJson.ok === true && refJson.models.length >= 3 && loadConfig(srv.store).providers.find((p) => p.id === wbAfter.id).model_meta['hy4.1-flash']?.caps.includes('vision'), JSON.stringify(refJson).slice(0, 200))
    } finally {
      try { srv.sessions.close?.() } catch { /* ignore */ }
      await srv.close()
    }
  } finally {
    globalThis.fetch = origFetch
    if (origWbHome === undefined) delete process.env.WORKBUDDY_AI_HOME
    else process.env.WORKBUDDY_AI_HOME = origWbHome
    invalidateWorkbuddyTokenCache()
  }

  console.log('\n== WorkBuddy 目录 supportedEfforts / defaultEffort 收敛（Codex supported_reasoning_levels 对齐）==')
  const { resolveWorkbuddyEffortForModel } = await import('./src/lib/llm/workbuddyEffort.ts')
  const { buildThinkingWire } = await import('./src/lib/llm/thinkingWire.ts')
  const hyMeta = { supportedEfforts: ['high'], defaultEffort: 'high', canDisableThinking: false }
  const hyOff = resolveWorkbuddyEffortForModel({ level: 'off', meta: hyMeta })
  const hyPers = resolveWorkbuddyEffortForModel({ level: 'persistent', meta: hyMeta })
  check('hy4flash-free 仅支持 high：off 收敛为 high 并带 note，persistent 也收敛 high（不发不存在的 max）且保留长任务档标签',
    hyOff.effort === 'high' && hyOff.clamped && /不支持关闭思考/.test(hyOff.note)
    && hyPers.effort === 'high' && hyPers.appliedLevel === 'persistent' && hyPers.clamped)
  const dsMeta = { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high', canDisableThinking: true }
  const dsMed = resolveWorkbuddyEffortForModel({ level: 'medium', meta: dsMeta })
  const dsXh = resolveWorkbuddyEffortForModel({ level: 'xhigh', meta: dsMeta })
  const dsOff = resolveWorkbuddyEffortForModel({ level: 'off', meta: dsMeta })
  check('deepseek-v4.1-flash 支持 low/high/max：medium 收敛默认 high，xhigh→max，canDisableThinking 允许 off→none',
    dsMed.effort === 'high' && dsMed.clamped && dsXh.effort === 'max' && !dsXh.clamped && dsOff.effort === 'none' && dsOff.appliedLevel === 'off')
  const kMeta = { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', canDisableThinking: false }
  check('kimi-k3.2-flash 目录声明支持 xhigh/medium 时原档透传；minimax defaultEffort=max 时 auto 取模型默认 max 而非强制 low',
    resolveWorkbuddyEffortForModel({ level: 'xhigh', meta: kMeta }).effort === 'xhigh'
    && resolveWorkbuddyEffortForModel({ level: 'medium', meta: kMeta }).effort === 'medium'
    && resolveWorkbuddyEffortForModel({ level: 'auto', meta: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'max' } }).effort === 'max')
  const relBody = buildWorkbuddyUpstreamBody(
    { model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1000, reasoning_effort: 'max' },
    [{ id: 'hy4flash-free', name: 'hy', ctx: 960000, maxOutputTokens: 64000, vision: true, tools: true, credits: '', paywall: false, supportedEfforts: ['high'], defaultEffort: 'high', canDisableThinking: false }],
  )
  check('buildWorkbuddyUpstreamBody 末公里兜底：给 hy4flash-free 传 max 也按目录收敛为 high', relBody.reasoning_effort === 'high')
  const localCatHy = loadWorkbuddyCatalog(true).models.find((m) => m.id === 'hy4flash-free')
  if (localCatHy?.supportedEfforts?.length) {
    const wOff = buildThinkingWire({ id: 'workbuddy-ai', workbuddy: 'ai', protocol: 'openai' }, 'hy4flash-free', 'off')
    check('buildThinkingWire 接本机真实目录：hy4flash-free off 实际下发 high 并标 clamped/note', wOff.params.reasoning_effort === 'high' && wOff.clamped && !!wOff.note)
  } else {
    check('本机无 WorkBuddy 目录文件（CI 无该目录属预期跳过）', true)
  }

  console.log(`\nworkbuddy-relay tests: ${pass} passed, ${fail} failed`)
  setTimeout(() => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* ignore */ }
    process.exit(fail ? 1 : 0)
  }, 100)
}

async function appStatusNoToken(port) {
  const r = await globalThis.fetch(`http://127.0.0.1:${port}/api/workbuddy/status`)
  return r.status
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
