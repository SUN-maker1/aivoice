// ZCode 套餐额度本地中转离线测试：
// 使用本地 mock 上游 + 临时 ZCODE_HOME（含随机主密钥加密的 enc:v2:os 信封凭据）+ ZCODE_MASTER_KEY_B64，
// 不连接真实 ZCode/智谱网关、不读取本机真实凭据、不动用户 config.json（CI 全平台可跑）。
import http from 'node:http'
import crypto from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { loadConfig, saveConfig, chatCompletionsUrl, modelsUrlFor, llmHeaders, applyUpstreamModelMeta } from './src/config.ts'
import { llmOnceDetailed } from './src/lib/llm/llmonce.ts'
import { buildThinkingWire } from './src/lib/llm/thinkingWire.ts'
import { isQuotaExhausted } from './src/failover.ts'
import { ZCODE_OFFICIAL_SYSTEM } from './src/lib/llm/zcodeSysPrompt.ts'
import {
  ZCODE_RELAY_BASE_PATH,
  isZcodeProvider,
  buildZcodeAnthropicBody,
  buildZcodeOpenAIModels,
  loadZcodeCatalog,
  decryptZcodeCredentialValue,
  getZcodeToken,
  probeZcodeCatalog,
  clearZcodeCredentialCache,
  clearZcodeModelProbeCache,
} from './src/lib/llm/zcodeRelay.ts'
import { syncZcodeProviderModelMeta } from './src/routes/zcode.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 500)}` : '')) }
}

function sealZcodeEnvelope(plainText, masterKey) {
  const keyId = crypto.createHash('sha256').update(masterKey).digest('hex').slice(0, 24)
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', masterKey, iv)
  const ct = Buffer.concat([c.update(Buffer.from(plainText, 'utf8')), c.final()])
  const tag = c.getAuthTag()
  return `enc:v2:os:${keyId}:${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`
}

function writeCredentials(zcDir, jwt, masterKey) {
  const p = join(zcDir, 'credentials.json')
  writeFileSync(p, JSON.stringify({ zcodejwttoken: sealZcodeEnvelope(jwt, masterKey), 'oauth:active_provider': 'zai_cn' }), 'utf8')
  const future = new Date(Date.now() + 5000)
  utimesSync(p, future, future)
  clearZcodeCredentialCache()
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(Buffer.from(c))
  const s = Buffer.concat(chunks).toString('utf8')
  return s ? JSON.parse(s) : {}
}

function sendSse(res, events, { crlf = false, sliceTiny = false } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
  const sep = crlf ? '\r\n' : '\n'
  const text = events.map((ev) => {
    if (typeof ev === 'string') return ev + sep + sep
    const type = ev?.type || 'message'
    return `event: ${type}${sep}data: ${JSON.stringify(ev)}${sep}${sep}`
  }).join('') + `data: [DONE]${sep}${sep}`
  if (!sliceTiny) { res.end(text); return }
  const buf = Buffer.from(text, 'utf8')
  const sizes = [3, 7, 1, 19, 2, 5, 31, 4, 11]
  let pos = 0, i = 0
  const tick = () => {
    if (pos >= buf.length) { res.end(); return }
    const n = sizes[i++ % sizes.length]
    res.write(buf.subarray(pos, pos + n))
    pos += n
    setTimeout(tick, 1)
  }
  tick()
}

function textEvents(text, { thinking = '简单思考一下', inputTokens = 30, cacheRead = 12, outputTokens = 15 } = {}) {
  const evs = [
    { type: 'message_start', message: { id: 'msg_zc_mock', type: 'message', role: 'assistant', model: 'glm-5.4', content: [], usage: { input_tokens: inputTokens, cache_read_input_tokens: cacheRead, output_tokens: 0 } } },
    { type: 'ping' },
  ]
  if (thinking) {
    evs.push({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })
    evs.push({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } })
    evs.push({ type: 'content_block_stop', index: 0 })
  }
  evs.push({ type: 'content_block_start', index: thinking ? 1 : 0, content_block: { type: 'text', text: '' } })
  evs.push({ type: 'content_block_delta', index: thinking ? 1 : 0, delta: { type: 'text_delta', text } })
  evs.push({ type: 'content_block_stop', index: thinking ? 1 : 0 })
  evs.push({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens } })
  evs.push({ type: 'message_stop' })
  return evs
}

function parseOpenAiSse(text) {
  const objs = []
  let sawDone = false
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const raw = line.slice(5).trim()
    if (!raw) continue
    if (raw === '[DONE]') { sawDone = true; continue }
    try { objs.push(JSON.parse(raw)) } catch { /* ignore */ }
  }
  return { objs, sawDone }
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'aivoice-zcode-relay-'))
  const dataDir = join(root, 'data')
  const zcDir = join(root, 'zcode')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(zcDir, { recursive: true })

  const masterKey = crypto.randomBytes(32)
  const origEnv = {
    ZCODE_HOME: process.env.ZCODE_HOME,
    ZCODE_MASTER_KEY_B64: process.env.ZCODE_MASTER_KEY_B64,
    ZCODE_UPSTREAM_URL: process.env.ZCODE_UPSTREAM_URL,
  }
  process.env.ZCODE_HOME = zcDir
  process.env.ZCODE_MASTER_KEY_B64 = masterKey.toString('base64url')
  writeCredentials(zcDir, 'jwt-initial-111', masterKey)

  // 伪造 ZCode 内置模型配置（GLM-5.4 规则 500K）+ 用户 provider_config.json 覆盖（1M）：
  // 验证中继按 ZCode 目录 + 用户覆盖取 ctx，不再硬截 200K
  mkdirSync(join(zcDir, 'runtime', 'provider', 'windows-x86_64', '4.2.4'), { recursive: true })
  writeFileSync(join(zcDir, 'runtime', 'provider', 'windows-x86_64', '4.2.4', 'zcode-builtin.json'), JSON.stringify({
    config: {
      providerConfigRules: { providerRules: [{ providerId: 'account:bigmodel-start-plan', builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'] }] },
      modelConfigRules: { modelRules: [{ modelMatch: '(?:.*/)?glm[^/]*', config: { properties: { inputFormat: { supportsImage: true } } } }, { modelMatch: '.*glm-5\\.4.*', config: { properties: { contextWindow: 500000 } } }] },
    },
  }), 'utf8')
  writeFileSync(join(zcDir, 'provider_config.json'), JSON.stringify({
    schemaVersion: 1,
    config: { modelConfigRules: { providerModelRules: [{ modelId: 'GLM-5.4', providerId: 'account:bigmodel-start-plan', config: { properties: { contextWindow: 1000000 } } }] } },
  }), 'utf8')

  const received = []
  const mock = http.createServer(async (req, res) => {
    try {
      const body = await readBody(req)
      received.push({ headers: req.headers, rawHeaders: req.rawHeaders, body })
      const auth = String(req.headers.authorization || '')
      if (auth !== 'Bearer jwt-initial-111' && auth !== 'Bearer jwt-fresh-222') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 401, msg: 'invalid token' }))
        return
      }
      const model = String(body.model || '')
      if (model === 'tc-auth-rotate') {
        if (auth === 'Bearer jwt-initial-111') {
          writeCredentials(zcDir, 'jwt-fresh-222', masterKey)
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ code: 401, msg: 'token rotated, please reload' }))
          return
        }
        sendSse(res, textEvents('轮换后成功'))
        return
      }
      if (model === 'GLM-5.3-Flash' || model === 'tc-balance') {
        // 模拟真实网关：HTTP 200 + application/json {code:1005} 假成功
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ code: 1005, msg: 'Insufficient Start Plan balance. Switch models or subscribe to a Coding Plan.' }))
        return
      }
      if (model === 'GLM-5.2' || model === 'GLM-5-Turbo') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ code: 3006, msg: 'Model unavailable. Please switch to another model.' }))
        return
      }
      if (model === 'tc-unavail') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 3006, msg: 'Model unavailable' }))
        return
      }
      if (model === 'tc-gate-3012') {
        res.writeHead(405, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 3012, msg: 'Unsupported client' }))
        return
      }
      if (model === 'tc-empty') {
        sendSse(res, [
          { type: 'message_start', message: { id: 'msg_empty', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
          { type: 'message_stop' },
        ])
        return
      }
      if (model === 'tc-mid-err') {
        sendSse(res, [
          { type: 'message_start', message: { id: 'msg_e', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '半截内容' } },
          { type: 'error', error: { type: 'overloaded_error', message: 'upstream overloaded' } },
        ])
        return
      }
      if (model === 'tc-frag') {
        sendSse(res, textEvents('中文分片完整测试🎉', { thinking: '' }), { crlf: true, sliceTiny: true })
        return
      }
      if (model === 'tc-tool') {
        const hasToolResult = (body.messages || []).some((m) => Array.isArray(m.content) && m.content.some((b) => b?.type === 'tool_result'))
        if (!hasToolResult) {
          sendSse(res, [
            { type: 'message_start', message: { id: 'msg_tool1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 40, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_weather_1', name: 'get_weather', input: {} } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"上海"}' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 22 } },
            { type: 'message_stop' },
          ])
          return
        }
        sendSse(res, textEvents('上海今天晴天'))
        return
      }
      if (model === 'tc-json-fallback') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: 'msg_nonstream', type: 'message', role: 'assistant', model: 'glm-5.4',
          content: [{ type: 'thinking', thinking: '非流式思考' }, { type: 'text', text: '非流式JSON正文' }],
          stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 },
        }))
        return
      }
      sendSse(res, textEvents('你好，世界'))
    } catch (e) {
      try { res.writeHead(500); res.end(String(e?.message || e)) } catch { /* ignore */ }
    }
  })

  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const mockUrl = `http://127.0.0.1:${mock.address().port}/anthropic/v1/messages`
  process.env.ZCODE_UPSTREAM_URL = mockUrl

  let srv = null
  try {
    // 1. 基础判定与信封解密
    check('isZcodeProvider 识别标识与本地 URL', isZcodeProvider({ zcode: 'plan' }) && isZcodeProvider({ base_url: 'http://127.0.0.1:1234/zcode-relay/v1' }) && !isZcodeProvider({ base_url: 'https://api.openai.com/v1' }))
    const tok0 = await getZcodeToken()
    check('从临时 ZCODE_HOME 解密 enc:v2:os 信封拿到 zcodejwttoken', tok0 === 'jwt-initial-111', tok0)

    // 2. OpenAI → Anthropic 请求体构造规则
    const bodyCustomSys = buildZcodeAnthropicBody({
      model: 'GLM-5.4',
      max_tokens: 500,
      reasoning_effort: 'high',
      messages: [
        { role: 'system', content: '你是小艾人设，语气活泼' },
        { role: 'user', content: '第一句' },
        { role: 'system', content: '补充：回复简短' },
        { role: 'assistant', content: '好的' },
        { role: 'user', content: '第二句' },
      ],
    })
    check('system 只保留官方票据前两块，剥除 ZCode 私有记忆/Skill 第3块', bodyCustomSys.system.length === 3 && bodyCustomSys.system[0].text === ZCODE_OFFICIAL_SYSTEM[0].text && bodyCustomSys.system[1].text === ZCODE_OFFICIAL_SYSTEM[1].text && !bodyCustomSys.system[2].text.includes('file-based memory'))
    check('aivoice system 原文直接位于 system 第3块（最高优先级）', bodyCustomSys.system[2].text === '你是小艾人设' || bodyCustomSys.system[2].text === '你是小艾人设，语气活泼')
    const rolesStr = bodyCustomSys.messages.map((m) => m.role).join(',')
    const okRoles = bodyCustomSys.messages.every((m, i) => (i === 0 ? m.role === 'user' : m.role !== bodyCustomSys.messages[i - 1].role)) && bodyCustomSys.messages.every((m) => m.role !== 'system')
    check('对话中途 system 消息转为 system-reminder 且角色严格交替无 system 角色', okRoles && JSON.stringify(bodyCustomSys.messages).includes('补充：回复简短'))
    check('思考档 high 映射 thinking.enabled + output_config.effort', bodyCustomSys.thinking.type === 'enabled' && bodyCustomSys.output_config?.effort === 'high')
    check('思考档 off 映射 thinking.disabled', buildZcodeAnthropicBody({ model: 'GLM-5.4', reasoning_effort: 'off', messages: [{ role: 'user', content: 'hi' }] }).thinking.type === 'disabled')
    check('思考档 persistent 映射 effort max', buildZcodeAnthropicBody({ model: 'GLM-5.4', reasoning_effort: 'persistent', messages: [{ role: 'user', content: 'hi' }] }).output_config?.effort === 'max')

    // 3. 启动真实 aivoice server 做端到端中继测试
    srv = await startServer({ dataDir, port: 0, host: '127.0.0.1', applyProviderPreset: false })
    const base = `http://127.0.0.1:${srv.port}`

    const unauth = await fetch(`${base}${ZCODE_RELAY_BASE_PATH}/models`)
    check('本地中继未带正确 Bearer 时拒绝访问（401）', unauth.status === 401)

    // 非主身份调用 /api/zcode/enable 不能成功写入配置
    const noMaster = await fetch(`${base}/api/zcode/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Access-Token': 'definitely-wrong-master-token' },
      body: '{}',
    })
    check('非主口令请求 /api/zcode/enable 被拒绝且不落盘', (noMaster.status === 401 || noMaster.status === 403) && !loadConfig(srv.store).providers?.some(isZcodeProvider), String(noMaster.status))

    const enRes = await fetch(`${base}/api/zcode/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activate: false }),
    })
    const enJson = await enRes.json()
    check('/api/zcode/enable 返回成功并探测出套餐可用模型（排除 1005 的 Flash）', enRes.status === 200 && enJson.ok === true && enJson.freeModels.includes('GLM-5.4') && !enJson.freeModels.includes('GLM-5.3-Flash'), JSON.stringify(enJson).slice(0, 400))
    const cfgAfter = loadConfig(srv.store)
    const prov = cfgAfter.providers.find((p) => isZcodeProvider(p))
    check('enable 写入运营商指向当前真实服务端口（setBoundPort 生效）且 activate=false 不抢占 active', !!prov && prov.protocol === 'openai' && String(prov.base_url).includes(`:${srv.port}${ZCODE_RELAY_BASE_PATH}`) && chatCompletionsUrl(prov).includes(`:${srv.port}`) && modelsUrlFor(prov).includes(`:${srv.port}`) && cfgAfter.active?.provider !== prov.id)
    check('model_meta 写入 ctx 与 reasoning 能力且价格为 0', Number(prov?.model_meta?.['GLM-5.4']?.ctx) > 0 && (prov?.model_meta?.['GLM-5.4']?.caps || []).includes('reasoning') && cfgAfter.provider_prices?.[prov?.id]?.['GLM-5.4']?.in === 0)
    // 上下文窗口：ZCode 内置规则 500K → 用户 provider_config 覆盖 1M；中继不再硬截 200K
    check('GLM-5.4 ctx 取用户 provider_config 覆盖值 1M（内置 500K 被覆盖、不再截成 200K）', Number(prov?.model_meta?.['GLM-5.4']?.ctx) === 1_000_000, String(prov?.model_meta?.['GLM-5.4']?.ctx))
    const cat54 = loadZcodeCatalog().find((m) => m.id === 'GLM-5.4')
    check('loadZcodeCatalog 读取 ZCode 目录+provider_config 覆盖得到 1M', cat54?.ctx === 1_000_000, JSON.stringify(cat54))
    const pubModels = buildZcodeOpenAIModels(loadZcodeCatalog())
    check('中继 /models 输出带 context_length/context_window（供上游元数据刷新）', pubModels.data.find((m) => m.id === 'GLM-5.4')?.context_length === 1_000_000 && pubModels.data.find((m) => m.id === 'GLM-5.4')?.context_window === 1_000_000)
    const probeProv = { models: ['GLM-5.4'], model_meta: { 'GLM-5.4': { ctx: 200000, ctx_source: 'upstream' } } }
    applyUpstreamModelMeta(probeProv, pubModels.data)
    check('applyUpstreamModelMeta 用 /models 的 context_length 把旧 200K 更新成 1M', probeProv.model_meta['GLM-5.4'].ctx === 1_000_000 && probeProv.model_meta['GLM-5.4'].ctx_source === 'upstream', JSON.stringify(probeProv.model_meta))

    // caps 自愈：旧探测残留缺 vision 的 caps（GLM-5.4 视觉误判盲根因）在 sync 时按目录补齐；manual 不动
    const staleCfg = loadConfig(srv.store)
    const staleProv = staleCfg.providers.find((p) => isZcodeProvider(p))
    staleProv.model_meta['GLM-5.4'] = { ...staleProv.model_meta['GLM-5.4'], caps: ['reasoning'], caps_source: 'upstream' }
    staleProv.model_meta['GLM-5.3'] = { ...(staleProv.model_meta['GLM-5.3'] || {}), caps: ['vision'], caps_source: 'manual' }
    saveConfig(srv.store, staleCfg)
    const healed = syncZcodeProviderModelMeta(srv.store)
    const healedCfg = loadConfig(srv.store)
    const healedProv = healedCfg.providers.find((p) => isZcodeProvider(p))
    check('syncZcodeProviderModelMeta 自愈补齐缺 vision 的上游 caps（GLM-5.4 视觉回归）', healed === true && (healedProv?.model_meta?.['GLM-5.4']?.caps || []).includes('vision'), JSON.stringify(healedProv?.model_meta?.['GLM-5.4']))
    check('manual caps 不被自愈覆盖', (healedProv?.model_meta?.['GLM-5.3']?.caps || []).join(',') === 'vision' && healedProv?.model_meta?.['GLM-5.3']?.caps_source === 'manual', JSON.stringify(healedProv?.model_meta?.['GLM-5.3']))

    const localApiKey = prov.api_key
    const postRelay = async (body, token = localApiKey) => {
      const r = await fetch(`${base}${ZCODE_RELAY_BASE_PATH}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      })
      const text = await r.text()
      return { status: r.status, text }
    }

    const r1 = await postRelay({ model: 'GLM-5.4', stream: false, reasoning_effort: 'low', messages: [{ role: 'system', content: '自定义人设测试' }, { role: 'user', content: 'hi' }] })
    const j1 = JSON.parse(r1.text)
    check('非流式聚合返回正文 + reasoning_content + 含 cached 的 usage', r1.status === 200 && j1.choices?.[0]?.message?.content === '你好，世界' && j1.choices?.[0]?.message?.reasoning_content === '简单思考一下' && j1.usage?.prompt_tokens_details?.cached_tokens === 12 && j1.usage?.prompt_tokens === 42 && j1.choices?.[0]?.finish_reason === 'stop', r1.text.slice(0, 300))

    const lastReq = received[received.length - 1]
    const hdrNames = lastReq.rawHeaders.filter((_, i) => i % 2 === 0)
    check('发给上游的 HTTP 自定义请求头键全小写且带 JWT 鉴权与官方 UA', ['anthropic-version', 'content-type', 'http-referer', 'user-agent', 'authorization', 'x-api-key', 'content-length'].every((h) => hdrNames.includes(h)) && lastReq.headers.authorization === 'Bearer jwt-initial-111' && lastReq.headers['user-agent'].startsWith('ZCode/'), JSON.stringify(lastReq.rawHeaders).slice(0, 300))
    check('上游 system 前两段过门禁且第3段为本次请求人设', JSON.stringify(lastReq.body.system.slice(0, 2)) === JSON.stringify(ZCODE_OFFICIAL_SYSTEM.slice(0, 2)) && lastReq.body.system[2].text === '自定义人设测试')

    const rStream = await postRelay({ model: 'GLM-5.4', stream: true, messages: [{ role: 'user', content: 'stream' }] })
    const ps = parseOpenAiSse(rStream.text)
    const sText = ps.objs.map((o) => o.choices?.[0]?.delta?.content || '').join('')
    const sReason = ps.objs.map((o) => o.choices?.[0]?.delta?.reasoning_content || '').join('')
    check('本地流式 SSE 输出 OpenAI chunk（正文/思考/结束原因/DONE）', rStream.status === 200 && sText === '你好，世界' && sReason === '简单思考一下' && ps.sawDone && ps.objs.some((o) => o.choices?.[0]?.finishReason === 'stop' || o.choices?.[0]?.finish_reason === 'stop'), rStream.text.slice(-300))

    const rTool1 = await postRelay({
      model: 'tc-tool', stream: false,
      tools: [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
      messages: [{ role: 'user', content: '上海天气？' }],
    })
    const jt1 = JSON.parse(rTool1.text)
    const tc0 = jt1.choices?.[0]?.message?.tool_calls?.[0]
    check('工具调用非流式返回 OpenAI tool_calls 且 arguments 分片完整可解析', rTool1.status === 200 && tc0?.id === 'call_weather_1' && tc0?.function?.name === 'get_weather' && JSON.parse(tc0?.function?.arguments || '{}').city === '上海' && jt1.choices?.[0]?.finish_reason === 'tool_calls', rTool1.text.slice(0, 300))

    const rTool2 = await postRelay({
      model: 'tc-tool', stream: false,
      messages: [
        { role: 'user', content: '上海天气？' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_weather_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"上海"}' } }] },
        { role: 'tool', tool_call_id: 'call_weather_1', content: '晴，25度' },
      ],
    })
    const jt2 = JSON.parse(rTool2.text)
    const reqTool2 = received[received.length - 1].body
    check('tool_result 回填角色交替正确并返回最终正文', rTool2.status === 200 && jt2.choices?.[0]?.message?.content === '上海今天晴天' && reqTool2.messages.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'call_weather_1')))

    // llmOnceDetailed 真实主循环调用链（chatCompletionsUrl + llmHeaders → 本地中继 → 上游）
    const cfgNow = loadConfig(srv.store)
    const provNow = cfgNow.providers.find((p) => isZcodeProvider(p))
    const lo1 = await llmOnceDetailed(srv.store, cfgNow, [{ role: 'system', content: '你是一个简短助手' }, { role: 'user', content: '说你好' }], { model: 'GLM-5.4', provider: provNow, maxTokens: 512, timeoutMs: 15000 })
    check('llmOnceDetailed 经本地中继非流式成功返回文本与 token 用量', lo1.status === 200 && lo1.text === '你好，世界' && Number(lo1.usage?.prompt || 0) > 0, JSON.stringify(lo1))

    const loTool = await llmOnceDetailed(srv.store, cfgNow, [{ role: 'user', content: '查上海天气' }], {
      model: 'tc-tool', provider: provNow, maxTokens: 512, timeoutMs: 15000,
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
    })
    check('llmOnceDetailed 非流式返回 message.tool_calls 可供工具循环执行', Array.isArray(loTool.message?.tool_calls) && loTool.message.tool_calls[0]?.function?.name === 'get_weather' && !!loTool.message.tool_calls[0]?.function?.arguments, JSON.stringify(loTool).slice(0, 300))

    // 业务错误与假 200 不吞错
    const rbNon = await postRelay({ model: 'tc-balance', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    const rbStream = await postRelay({ model: 'tc-balance', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    check('假 200（code 1005 余额不足）在非流式与流式请求下均映射 HTTP 402', rbNon.status === 402 && rbStream.status === 402 && rbNon.text.includes('Insufficient Start Plan balance'), `non=${rbNon.status} stream=${rbStream.status}`)
    const loQuota = await llmOnceDetailed(srv.store, cfgNow, [{ role: 'user', content: 'hi' }], { model: 'tc-balance', provider: provNow, maxTokens: 128, timeoutMs: 10000 })
    check('llmOnceDetailed 对套餐额度不足返回 402 且触发 isQuotaExhausted（不重试）', loQuota.status === 402 && isQuotaExhausted(loQuota.status, loQuota.error) === true, JSON.stringify(loQuota))

    const rUnavail = await postRelay({ model: 'tc-unavail', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    check('上游 HTTP 400 model unavailable 原状态码透传不伪装成功', rUnavail.status === 400 && rUnavail.text.includes('Model unavailable'))
    const rGate = await postRelay({ model: 'tc-gate-3012', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    check('上游 HTTP 405 code 3012 不返回 200 成功', rGate.status !== 200 && rGate.text.includes('Unsupported client'))

    const rEmptyN = await postRelay({ model: 'tc-empty', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    const rEmptyS = await postRelay({ model: 'tc-empty', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    check('空流非流式返回 502 upstream_empty_stream，流式 SSE 内嵌 error 不伪装正常结束', rEmptyN.status === 502 && rEmptyN.text.includes('upstream_empty_stream') && parseOpenAiSse(rEmptyS.text).objs.some((o) => o.error?.type === 'upstream_empty_stream'))

    const rMid = await postRelay({ model: 'tc-mid-err', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    const pm = parseOpenAiSse(rMid.text)
    check('流式中途上游 error 事件透出 data.error（含已输出的前半截文本）', pm.objs.some((o) => String(o.choices?.[0]?.delta?.content || '').includes('半截内容')) && pm.objs.some((o) => !!o.error), rMid.text.slice(-300))

    const rFrag = await postRelay({ model: 'tc-frag', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    check('CRLF + 极小 TCP 分片 + 中文多字节跨界 SSE 解析完整', JSON.parse(rFrag.text).choices?.[0]?.message?.content === '中文分片完整测试🎉')

    const rJsonFb = await postRelay({ model: 'tc-json-fallback', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    check('上游返回非流式 JSON message 也能正确聚合 OpenAI 响应', rJsonFb.status === 200 && JSON.parse(rJsonFb.text).choices?.[0]?.message?.content === '非流式JSON正文' && JSON.parse(rJsonFb.text).choices?.[0]?.message?.reasoning_content === '非流式思考')

    // 401 本地凭据轮换自动重读重试一次
    writeCredentials(zcDir, 'jwt-initial-111', masterKey)
    const rRotate = await postRelay({ model: 'tc-auth-rotate', stream: false, messages: [{ role: 'user', content: 'hi' }] })
    check('上游 401 时强制重读本地 credentials.json 新 JWT 并重试成功', rRotate.status === 200 && JSON.parse(rRotate.text).choices?.[0]?.message?.content === '轮换后成功' && (await getZcodeToken()) === 'jwt-fresh-222', rRotate.text.slice(0, 200))

    const pr = await probeZcodeCatalog(true)
    check('probeZcodeCatalog 只把可用模型放入 available', pr.available.some((m) => m.id === 'GLM-5.4') && !pr.available.some((m) => m.id === 'GLM-5.3-Flash'))

    const wire = buildThinkingWire(provNow, 'GLM-5.4', 'high')
    check('thinkingWire 对 ZCode 下发 reasoning_effort 参数', wire.style === 'effort' && wire.params.reasoning_effort === 'high')
    const wP = buildThinkingWire(provNow, 'GLM-5.4', 'persistent')
    check('persistent 档下发 effort max 且保持 appliedLevel=persistent 不触发降档提示', wP.style === 'effort' && wP.params.reasoning_effort === 'max' && wP.appliedLevel === 'persistent' && wP.clamped === false)
    const bMax = buildZcodeAnthropicBody({ model: 'GLM-5.4', max_tokens: 600, reasoning_effort: 'max', messages: [{ role: 'system', content: '壳规则' }, { role: 'user', content: 'hi' }] })
    const bMaxOc = bMax.output_config
    check('max 档开启 thinking.enabled + effort=max 且抬高小 max_tokens 防思考吃光', bMax.thinking.type === 'enabled' && bMaxOc && bMaxOc.effort === 'max' && bMax.max_tokens >= 8192)
    const { applyProvidersPreset } = await import('./src/lib/llm/providerPreset.ts')
    const pDir = join(root, 'preset-only')
    mkdirSync(pDir, { recursive: true })
    const { createConfigStore } = await import('./src/config.ts')
    const pStore = createConfigStore(pDir)
    const pFirst = applyProvidersPreset(pStore)
    const pSecond = applyProvidersPreset(pStore)
    const pCfg = loadConfig(pStore)
    const pZc = pCfg.providers.find(isZcodeProvider)
    check('providers-preset 像 WorkBuddy 一样自动加入 ZCode 运营商并生成端口与本地 key 且幂等', pFirst === true && pSecond === false && !!pZc && String(pZc.base_url).endsWith('/zcode-relay/v1') && String(pZc.api_key || '').startsWith('zcrelay_') && pZc.models.includes('GLM-5.4'))
    check('decryptZcodeCredentialValue 明文值原样直通', (await decryptZcodeCredentialValue('plain-jwt')) === 'plain-jwt')
    void llmHeaders
  } finally {
    if (srv) await srv.close()
    mock.closeAllConnections?.()
    await new Promise((resolve) => mock.close(resolve))
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    clearZcodeCredentialCache()
    clearZcodeModelProbeCache()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  console.log(`\n=== ZCode 套餐中转离线测试：${pass} 通过 / ${fail} 失败 ===`)
  if (fail > 0) process.exit(1)
}

main().catch((e) => { console.error(e); process.exit(1) })
