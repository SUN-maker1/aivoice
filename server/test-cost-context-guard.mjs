// 离线回归：额度耗尽即停（不换家烧 Key）/ 锁模型不自动 failover / 非对话模型不进降级池 /
// 用户思考档不被暗改且一次性恢复后回到原档 / Anthropic URL 归一 / 按运营商计价与缓存写入溢价 /
// 旧工具参数与旧附件折叠 / 完整工具组预算收缩 / MCP 渐进披露检索 / 非主口令协议与元数据写入防护。
// 全部走 127.0.0.1 本地 mock 上游与系统临时目录，不调用外部 API、不碰键鼠。
import http from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

let pass = 0
let fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ` -- ${detail}` : ''}`) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-guard-cost-'))
const MASTER = 'MASTER_TOKEN_123456'
const DEV_TOKEN = 'DEV_TOKEN_123'
const calls = { quota: 0, p1: 0, p2: 0, p3: 0, p4: 0, think: 0, thinkAdapt: 0, agentsq: 0 }
const thinkBodies = []
const thinkAdaptBodies = []

function sse(objLines) {
  return objLines.map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n'
}
function textSse(text, usage = { prompt_tokens: 100, completion_tokens: 12 }) {
  return sse([
    { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
  ])
}
function toolSse(name, args) {
  return sse([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 20 } },
  ])
}

const upstream = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const url = req.url || ''
    let body = {}
    try { body = JSON.parse(raw || '{}') } catch { /* ignore */ }

    if (url.startsWith('/quota/v1/chat/completions')) {
      calls.quota++
      res.writeHead(429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'insufficient_user_balance', message: '钱包余额不足 insufficient_user_balance' } }))
      return
    }
    if (url.startsWith('/agentsq/v1/chat/completions')) {
      calls.agentsq++
      res.writeHead(429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'insufficient_user_balance', message: '钱包余额不足' } }))
      return
    }
    if (url.startsWith('/p1/v1/chat/completions')) {
      calls.p1++
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'upstream node crashed' } }))
      return
    }
    if (url.startsWith('/p2/v1/chat/completions')) {
      calls.p2++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(textSse('备用站成功'))
      return
    }
    if (url.startsWith('/p3/v1/chat/completions')) {
      calls.p3++
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'p3 broken' } }))
      return
    }
    if (url.startsWith('/p4/v1/chat/completions')) {
      calls.p4++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(textSse('good-flash 完成'))
      return
    }
    if (url.startsWith('/think/v1/chat/completions')) {
      calls.think++
      thinkBodies.push(body)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (calls.think === 1 || calls.think === 3) res.end(toolSse('use_skill', { name: '不存在技能xyz' }))
      else if (calls.think === 2) res.end(sse([
        { choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 120, completion_tokens: 60 } },
      ]))
      else res.end(textSse('思考档保持成功'))
      return
    }
    if (url.startsWith('/thinkadapt/v1/chat/completions')) {
      calls.thinkAdapt++
      thinkAdaptBodies.push(body)
      // 该网关拒绝一切 reasoning_effort；第一次候选 thinking.type=disabled 不含 reasoning_effort 即可通过
      if ('reasoning_effort' in body) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid reasoning_effort value' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 50, completion_tokens: 5 },
      }))
      return
    }
    res.writeHead(404).end()
  })
})

async function collectChat(base, headers, payload) {
  const res = await fetch(`${base}/api/chat/start`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  const events = []
  for (const block of text.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line || line.includes('[DONE]')) continue
    try { events.push(JSON.parse(line.slice(5).trim())) } catch { /* ignore */ }
  }
  return events
}

async function main() {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const port = upstream.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  // —— 纯函数断言 ——
  const { chatCompletionsUrl } = await import('./src/config.ts')
  const { estimateCost, lookupPrice } = await import('./src/llm.ts')
  const { isNonChatFailoverModel, pickFailoverModel } = await import('./src/failover.ts')
  const { foldStaleToolCallArgs, foldOldAttachmentText, shrinkMessagesToTokenBudget } = await import('./src/lib/agent/longtask.ts')
  const { messageTokens } = await import('./src/chat.ts')
  const { runTool } = await import('./src/tools.ts')
  const { SessionStore } = await import('./src/store.ts')

  check('Anthropic base_url 带 /chat/completions 或 /models 后缀被正确剥掉',
    chatCompletionsUrl({ protocol: 'anthropic', base_url: 'https://x.example.com/v1/chat/completions' }) === 'https://x.example.com/v1/messages'
    && chatCompletionsUrl({ protocol: 'anthropic', base_url: 'https://x.example.com/api/anthropic/models' }) === 'https://x.example.com/api/anthropic/v1/messages')
  check('failover 过滤 :batch / 绘图 / TTS / realtime / 音乐模型',
    isNonChatFailoverModel('deepseek:batch') && isNonChatFailoverModel('minimax-h3-image') && isNonChatFailoverModel('qwen-tts') && isNonChatFailoverModel('qwen-omni-realtime') && isNonChatFailoverModel('google/lyria-4')
    && !isNonChatFailoverModel('deepseek-v4.1-flash')
    && pickFailoverModel({ id: 'x', models: ['a:batch', 'minimax-h3-image', 'realtime-model', 'good-flash'] }) === 'good-flash')

  const cfgP = { prices: { 'ds-flash': { in: 7.3, cached_in: 0.146, out: 29.2, source: 'EazyData' } }, provider_prices: { ant: { 'ds-flash': { in: 2, cached_in: 0.2, out: 8 } } } }
  const [, , , antSrc] = lookupPrice(cfgP, 'ds-flash-1214', 'ant')
  const [, , , srcAntExact] = lookupPrice(cfgP, 'ds-flash', 'ant')
  const [costCc] = estimateCost(cfgP, 'ds-flash', 1_000_000, 0, 0, 'ant', 200_000)
  // prompt 1M（含 20 万缓存写入）：80 万普通*2 + 20 万*2*1.25 = 160万 + 50万 = 210万 / 1M = 2.1 元
  check('按运营商专属单价优先，且缓存写入按 1.25 倍计入成本',
    srcAntExact === '运营商(ant)专属单价' && antSrc === '运营商(ant)专属单价' && Math.abs((costCc || 0) - 2.1) < 1e-6,
    JSON.stringify({ costCc, antSrc }))

  const tcMsgs = [
    { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'ws_write_file', arguments: JSON.stringify({ path: 'a.ts', content: 'A'.repeat(5000) }) } }] },
    { role: 'tool', tool_call_id: 't1', content: 'ok' },
  ]
  for (let i = 2; i <= 4; i++) {
    tcMsgs.push({ role: 'assistant', content: null, tool_calls: [{ id: `t${i}`, type: 'function', function: { name: 'ws_write_file', arguments: JSON.stringify({ path: `f${i}.ts`, content: `B`.repeat(5000) }) } }] })
    tcMsgs.push({ role: 'tool', tool_call_id: `t${i}`, content: 'ok' })
  }
  foldStaleToolCallArgs(tcMsgs, 2, 1200)
  const parsedOldArgs = JSON.parse(tcMsgs[0].tool_calls[0].function.arguments)
  const latestRawArgs = tcMsgs[6].tool_calls[0].function.arguments
  check('旧写文件 tool_calls 参数折叠为合法 JSON 且保留路径，最近 2 批保持全文',
    tcMsgs[0].tool_calls[0].function.arguments.length < 500 && parsedOldArgs.path === 'a.ts' && JSON.parse(latestRawArgs).content.length === 5000)

  const attMsgs = [
    { role: 'user', content: `【附件文件：old.txt】\n${'旧'.repeat(5000)}` },
    { role: 'assistant', content: '看完了' },
    { role: 'user', content: `【附件文件：new.txt】\n${'新'.repeat(5000)}` },
  ]
  foldOldAttachmentText(attMsgs, 1)
  check('跨轮旧附件折叠只保留首尾索引，最新附件保持全文',
    String(attMsgs[0].content).length < 900 && String(attMsgs[0].content).includes('old.txt') && String(attMsgs[2].content).length > 4800)

  const bigLoop = [{ role: 'system', content: 'sys' }, { role: 'user', content: '干活' }]
  for (let i = 0; i < 12; i++) {
    bigLoop.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'ws_run_command', arguments: '{}' } }] })
    bigLoop.push({ role: 'tool', tool_call_id: `c${i}`, content: 'X'.repeat(4000) })
  }
  const shrunk = shrinkMessagesToTokenBudget(bigLoop, 2500, messageTokens).messages
  const nonSys = shrunk.filter((m) => m.role !== 'system')
  const orphanTool = nonSys.some((m, i) => m.role === 'tool' && (i === 0 || nonSys[i - 1].role !== 'tool' && !(nonSys[i - 1].role === 'assistant' && nonSys[i - 1].tool_calls)))
  // 校验每条 tool 都能向前找到带对应 tool_call_id 的 assistant
  const callIds = new Set()
  let orphan = false
  for (const m of nonSys) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) callIds.add(String(tc.id))
    if (m.role === 'tool' && !callIds.has(String(m.tool_call_id))) orphan = true
  }
  const answered = new Set(nonSys.filter((m) => m.role === 'tool').map((m) => String(m.tool_call_id)))
  const dangling = nonSys.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((tc) => !answered.has(String(tc.id))))
  check('完整工具组收缩：无孤儿 tool、无悬空 tool_calls、且显著减小体积',
    !orphan && !dangling && nonSys[0].role !== 'tool' && shrunk.length < bigLoop.length && orphanTool !== undefined, `${shrunk.length}/${bigLoop.length}`)

  const fakeStore = new SessionStore(root)
  const wsRes = await runTool('ws_tool_search', { query: 'alpha_sync' }, {
    store: fakeStore, body: {}, readState: {},
    mcpSpecs: [{ type: 'function', function: { name: 'mcp__srv__alpha_sync', description: '同步 alpha 数据', parameters: { type: 'object', properties: { ids: { type: 'string', description: 'id列表' } } } } }],
  })
  check('ws_tool_search 能从 MCP 池检索出延迟加载工具并产出 activated_tools',
    Array.isArray(wsRes.activated_tools) && wsRes.activated_tools.includes('mcp__srv__alpha_sync'))

  // 超窗自动学习窗口：不覆盖 manual 手填窗口、不回写 thinking 字段
  const { learnContextWindowSave } = await import('./src/config.ts')
  const lmDir = mkdtempSync(join(tmpdir(), 'aivoice-learnctx-'))
  const lmStore = { configPath: join(lmDir, 'config.json'), dataDir: lmDir }
  writeFileSync(lmStore.configPath, JSON.stringify({
    providers: [{ id: 'pl', base_url: 'https://x/v1', model_meta: { mx: { ctx: 128000, thinking: 'high' }, mm: { ctx: 64000, ctx_source: 'manual', thinking: 'off' } } }],
  }))
  learnContextWindowSave(lmStore, 'pl', 'mx', 32000)
  learnContextWindowSave(lmStore, 'pl', 'mm', 16000)
  const lmAfter = JSON.parse(readFileSync(lmStore.configPath, 'utf-8')).providers[0].model_meta
  check('超窗自学习写入 auto_shrink 窗口、尊重 manual 窗口且不碰 thinking',
    lmAfter.mx.ctx === 32000 && lmAfter.mx.ctx_source === 'auto_shrink' && lmAfter.mx.thinking === 'high' && lmAfter.mm.ctx === 64000 && lmAfter.mm.thinking === 'off')
  rmSync(lmDir, { recursive: true, force: true })

  // loadConfig 缓存按文件路径隔离：两个同 mtime 的不同 config.json 绝不串数据
  const { loadConfig: lc, saveConfig: sc } = await import('./src/config.ts')
  const csA = mkdtempSync(join(tmpdir(), 'aivoice-cs-a-'))
  const csB = mkdtempSync(join(tmpdir(), 'aivoice-cs-b-'))
  const cfgA = { configPath: join(csA, 'config.json'), dataDir: csA }
  const cfgB = { configPath: join(csB, 'config.json'), dataDir: csB }
  writeFileSync(cfgA.configPath, JSON.stringify({ model: 'model-A', api_key: 'key-A' }))
  writeFileSync(cfgB.configPath, JSON.stringify({ model: 'model-B', api_key: 'key-B' }))
  const fixedT = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000)
  utimesSync(cfgA.configPath, fixedT, fixedT)
  utimesSync(cfgB.configPath, fixedT, fixedT)
  const readA = lc(cfgA)
  const readB = lc(cfgB)
  sc(cfgA, { model: 'model-A2', api_key: 'key-A2' })
  const readA2 = lc(cfgA)
  const readB2 = lc(cfgB)
  check('loadConfig 按 configPath 隔离缓存，相同 mtime 不串 Key，saveConfig 只失效本店缓存',
    readA.model === 'model-A' && readB.model === 'model-B' && readB.api_key === 'key-B' && readA2.model === 'model-A2' && readB2.model === 'model-B')
  rmSync(csA, { recursive: true, force: true })
  rmSync(csB, { recursive: true, force: true })

  // —— HTTP E2E ——
  const cfgFile = join(root, 'config.json')
  const baseCfg = {
    access_token: MASTER,
    model: 'm-lock',
    active: { provider: 'p1', model: 'm-lock' },
    perm_mode: 'bypass',
    temperature: 0.5,
    providers: [
      { id: 'p1', name: 'P1', base_url: `${baseUrl}/p1/v1`, api_key: 'sk-1', models: ['m-lock'], model_meta: { 'm-lock': { thinking: 'persistent', ctx: 128000 } } },
      { id: 'p2', name: 'P2', base_url: `${baseUrl}/p2/v1`, api_key: 'sk-2', models: ['m-backup'] },
      { id: 'pq', name: 'PQ', base_url: `${baseUrl}/quota/v1`, api_key: 'sk-q', models: ['m-quota'] },
      { id: 'p3', name: 'P3', base_url: `${baseUrl}/p3/v1`, api_key: 'sk-3', models: ['m-p3'] },
      { id: 'p4', name: 'P4', base_url: `${baseUrl}/p4/v1`, api_key: 'sk-4', models: ['minimax-h3-image', 'm-realtime-realtime', 'good-flash'] },
      { id: 'pt', name: 'PT', base_url: `${baseUrl}/think/v1`, api_key: 'sk-t', models: ['m-think'], model_meta: { 'm-think': { thinking: 'high' } } },
      { id: 'pa', name: 'PA', base_url: `${baseUrl}/thinkadapt/v1`, api_key: 'sk-a', models: ['m-adapt'] },
    ],
    routing: { model_locked: false, coding_model: '' },
    model_locked: false,
    pair_devices: [{ token_sha: createHash('sha256').update(DEV_TOKEN).digest('hex') }],
    mcp_servers: [], skills: [], commands: [], hooks: [], jobs: [],
  }
  let mtimeBump = 1000
  const fsMod = await import('node:fs')
  const writeCfgSafe = (patch = {}) => {
    writeFileSync(cfgFile, JSON.stringify({ ...baseCfg, ...patch }, null, 2))
    const t = new Date(Date.now() + mtimeBump++)
    fsMod.utimesSync(cfgFile, t, t)
  }

  writeCfgSafe({ routing: { model_locked: false }, model_locked: false })
  const { startServer } = await import('./src/index.ts')
  const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': MASTER, 'Content-Type': 'application/json' }
  const HD = { 'X-Access-Token': DEV_TOKEN, 'Content-Type': 'application/json' }

  try {
    console.log('\n== E2E 额度耗尽即停 ==')
    writeCfgSafe({ routing: { model_locked: false }, model_locked: false })
    let evs = await collectChat(base, H, { conv_id: 'c_quota', model: 'm-quota', thinking: 'off', messages: [{ role: 'user', content: '你好' }] })
    check('429 额度不足只请求 1 次、不重试、不 failover 到备用 Key',
      calls.quota === 1 && calls.p2 === 0 && !evs.some((e) => e.status === 'failover'), JSON.stringify({ calls: { ...calls }, statuses: evs.map((e) => e.status || (e.error ? 'error' : '')) }))
    check('返回明确的「没额度停止」错误文案',
      evs.some((e) => e.error && e.error.includes('没额度就停止')), JSON.stringify(evs.filter((e) => e.error)))

    console.log('\n== E2E 锁模型不自动切家 ==')
    writeCfgSafe({ routing: { model_locked: true }, model_locked: true })
    evs = await collectChat(base, H, { conv_id: 'c_lock500', model: 'm-lock', thinking: 'off', messages: [{ role: 'user', content: '测试' }] })
    check('model_locked=true 时 500 原地重试耗尽后停止，不请求备用站',
      calls.p1 === 5 && calls.p2 === 0 && evs.some((e) => e.error && e.error.includes('锁定模型')), JSON.stringify({ p1: calls.p1, p2: calls.p2, errs: evs.filter((e) => e.error) }))

    console.log('\n== E2E 未锁定 500 可 failover 且跳过非对话模型 ==')
    writeCfgSafe({ routing: { model_locked: false }, model_locked: false })
    evs = await collectChat(base, H, { conv_id: 'c_unl500', model: 'm-p3', thinking: 'off', messages: [{ role: 'user', content: '测试' }] })
    check('未锁定 500 允许 failover，且自动跳过 image/realtime 坏模型选到 good-flash',
      calls.p3 === 5 && calls.p4 === 1 && evs.some((e) => e.delta && e.delta.includes('good-flash')), JSON.stringify({ p3: calls.p3, p4: calls.p4 }))

    console.log('\n== E2E 思考档保持当前设置不被暗改 ==')
    evs = await collectChat(base, H, { conv_id: 'c_think', model: 'm-think', thinking: 'high', messages: [{ role: 'user', content: '纯聊天不绑工作区' }] })
    const effs = thinkBodies.map((b) => b.reasoning_effort)
    check('纯聊天 high 不被暗降 low；空正文(length)先保持 high 抬高 max_tokens 续答，下一轮仍 high',
      JSON.stringify(effs) === JSON.stringify(['high', 'high', 'high', 'high'])
      && Number(thinkBodies[2]?.max_tokens || 0) > Number(thinkBodies[1]?.max_tokens || 0)
      && evs.some((e) => e.delta === '思考档保持成功'),
      JSON.stringify({ effs, maxTokens: thinkBodies.map((b) => b.max_tokens) }))
    const diskCfg = JSON.parse(readFileSync(cfgFile, 'utf-8'))
    check('磁盘 config.json 的模型 thinking 字段完全未被改动',
      diskCfg.providers.find((p) => p.id === 'pt')?.model_meta?.['m-think']?.thinking === 'high'
      && diskCfg.providers.find((p) => p.id === 'p1')?.model_meta?.['m-lock']?.thinking === 'persistent')

    console.log('\n== E2E llmOnce 思考参数 400 自适配 ==')
    const { llmOnceDetailed } = await import('./src/lib/llm/llmonce.ts')
    const { createConfigStore } = await import('./src/config.ts')
    const cfgStore = createConfigStore(root)
    let seenUsage = null
    const rOnce = await llmOnceDetailed(cfgStore, baseCfg.providers[0], [{ role: 'user', content: '返回 json' }], {
      model: 'm-adapt',
      provider: baseCfg.providers.find((p) => p.id === 'pa'),
      maxTokens: 600,
      extraBody: { reasoning_effort: 'none' },
      onUsage: (u) => { seenUsage = u },
    })
    check('llmOnce 遇思考参数 400 自动换非 reasoning_effort 编码重试成功且上报用量',
      rOnce.text === '{"ok":true}' && calls.thinkAdapt === 2 && !('reasoning_effort' in (thinkAdaptBodies[1] || {})) && seenUsage?.prompt === 50,
      JSON.stringify({ calls: calls.thinkAdapt, bodies: thinkAdaptBodies, rText: rOnce.text, err: rOnce.error }))

    console.log('\n== E2E 非主口令与元数据安全 ==')
    let r = await fetch(`${base}/api/config`, { method: 'POST', headers: HD, body: JSON.stringify({ protocol: 'anthropic' }) })
    check('设备令牌不能通过 /api/config 修改协议', r.status === 403, `status=${r.status}`)
    r = await fetch(`${base}/api/providers`, { method: 'POST', headers: HD, body: JSON.stringify({ id: 'p1', protocol: 'anthropic' }) })
    check('设备令牌不能通过 /api/providers 改已有运营商协议', r.status === 403, `status=${r.status}`)
    r = await fetch(`${base}/api/providers/p1/model_meta`, { method: 'POST', headers: HD, body: JSON.stringify({ model: 'm-lock', thinking: 'bogus_level' }) })
    check('model_meta 拒绝非法思考档位 400', r.status === 400, `status=${r.status}`)
    r = await fetch(`${base}/api/providers/p1/model_meta`, { method: 'POST', headers: HD, body: JSON.stringify({ model: 'm-lock', thinking_wire: { evil: 1 } }) })
    const metaJson = await r.json()
    const afterMeta = JSON.parse(readFileSync(cfgFile, 'utf-8')).providers.find((p) => p.id === 'p1')?.model_meta?.['m-lock']
    check('model_meta 白名单更新不写入外部伪造的 thinking_wire，也不改用户原 thinking',
      r.status === 200 && metaJson.ok === true && !afterMeta.thinking_wire && afterMeta.thinking === 'persistent', JSON.stringify(afterMeta))

    writeCfgSafe({ routing: { model_locked: true }, model_locked: true })
    r = await fetch(`${base}/api/config`, { method: 'POST', headers: H, body: JSON.stringify({ routing: { model_locked: false } }) })
    const unJson = await r.json()
    check('显式 model_locked:false 可干净解锁并同步顶层 model_locked',
      unJson.config?.routing?.model_locked === false && unJson.config?.model_locked === false, JSON.stringify(unJson.config?.routing))

    // 按运营商单价接口写读
    r = await fetch(`${base}/api/billing/prices`, { method: 'POST', headers: H, body: JSON.stringify({ provider: 'p1', model: 'm-lock', in: 3, cached_in: 0.5, out: 9, clear: false }) })
    const p1Price = lookupPrice(JSON.parse(readFileSync(cfgFile, 'utf-8')), 'm-lock', 'p1')
    check('按运营商单价写入 provider_prices 并可按 provKey 命中',
      r.status === 200 && p1Price?.[0] === 3 && p1Price?.[2] === 9, JSON.stringify(p1Price))

    console.log('\n== 追加 bug 回归：学习合并 / 流式缓存写入 / 并发子代理与核验额度熔断 / 双模 SSE 错误帧 ==')
    const { thinkingWireSave } = await import('./src/config.ts')
    const twDir = mkdtempSync(join(tmpdir(), 'aivoice-twmerge-'))
    const twStore = { configPath: join(twDir, 'config.json'), dataDir: twDir }
    writeFileSync(twStore.configPath, JSON.stringify({ providers: [{ id: 'pw', model_meta: {} }] }))
    thinkingWireSave(twStore, 'pw', 'm1', { protocol: 'openai', style: 'effort', levelParams: { off: { reasoning_effort: 'low' } }, levelClamped: { off: true }, levelApplied: { off: 'low' }, levelNotes: { off: 'off 降到 low' } })
    thinkingWireSave(twStore, 'pw', 'm1', { protocol: 'openai', style: 'effort', levelParams: { high: { reasoning_effort: 'high' } }, levelClamped: { high: false }, levelApplied: { high: 'high' }, levelNotes: { high: '' } })
    const twSaved = JSON.parse(readFileSync(twStore.configPath, 'utf-8')).providers[0].model_meta.m1.thinking_wire
    check('thinkingWireSave 分次落盘合并保留全部档位的 levelParams/levelApplied/levelNotes',
      twSaved.levelParams.off?.reasoning_effort === 'low' && twSaved.levelParams.high?.reasoning_effort === 'high' && twSaved.levelApplied.off === 'low' && twSaved.levelApplied.high === 'high' && twSaved.levelNotes.off === 'off 降到 low')
    rmSync(twDir, { recursive: true, force: true })

    const { AnthropicStreamTranslator } = await import('./src/lib/llm/transport.ts')
    const { usageOf: uOf } = await import('./src/llm.ts')
    const tr = new AnthropicStreamTranslator()
    tr.feed({ type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 300, cache_creation_input_tokens: 200 } } })
    const trChunks = tr.feed({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } })
    const parsedUsage = uOf(trChunks[0])
    check('Anthropic 流式 message_delta 翻译保留 cache_creation_input_tokens',
      parsedUsage?.prompt === 600 && parsedUsage?.cached === 300 && parsedUsage?.cacheCreate === 200, JSON.stringify(parsedUsage))

    // ws_agents 串行时额度错误只发 1 次请求即熔断整个队列；并发上限压到 8
    const agDir = mkdtempSync(join(tmpdir(), 'aivoice-agq-'))
    writeFileSync(join(agDir, 'config.json'), JSON.stringify({
      model: 'aux-m', active: { provider: 'qa', model: 'aux-m' },
      providers: [{ id: 'qa', name: 'QA', base_url: `${baseUrl}/agentsq/v1`, api_key: 'k', models: ['aux-m'] }],
    }))
    const agStore = new SessionStore(agDir)
    const { createConfigStore: mkCfgStore } = await import('./src/config.ts')
    const agCtx = { store: agStore, cfgStore: mkCfgStore(agDir), body: { conv_id: 'ag_conv' }, readState: {} }
    const agRes = await runTool('ws_agents', { tasks: Array.from({ length: 10 }, (_, i) => ({ task: `子任务${i}` })), max_concurrency: 1 }, agCtx)
    check('ws_agents 额度耗尽立即熔断后续排队任务（串行 10 任务只发 1 次 HTTP）且结果标失败',
      calls.agentsq === 1 && agRes.ok === false && String(agRes.for_model).includes('没额度就停止'), JSON.stringify({ hits: calls.agentsq, summary: agRes.summary }))
    calls.agentsq = 0
    const agParRes = await runTool('ws_agents', { tasks: Array.from({ length: 20 }, (_, i) => ({ task: `并发${i}` })), max_concurrency: 128 }, agCtx)
    check('ws_agents max_concurrency 被压到 ≤8，第一波后熔断不再继续发剩余 12+ 请求',
      calls.agentsq <= 8 && agParRes.ok === false, JSON.stringify({ hits: calls.agentsq }))
    agStore.close?.()
    rmSync(agDir, { recursive: true, force: true })

    // cuDecide 额度不足不换备选模型烧别家配额
    const { cuDecide } = await import('./src/lib/llm/cuDecide.ts')
    const cdDir = mkdtempSync(join(tmpdir(), 'aivoice-cdq-'))
    writeFileSync(join(cdDir, 'config.json'), JSON.stringify({
      model: 'main-m', cu_aux_model: 'aux-m', active: { provider: 'qa', model: 'aux-m' },
      providers: [
        { id: 'qa', name: 'QA', base_url: `${baseUrl}/agentsq/v1`, api_key: 'k', models: ['aux-m'] },
        { id: 'qb', name: 'QB', base_url: `${baseUrl}/p2/v1`, api_key: 'k', models: ['main-m'] },
      ],
    }))
    const p2Before = calls.p2
    const cdRes = await cuDecide(mkCfgStore(cdDir), { question: '判定条件' })
    check('cuDecide 首选模型额度失败后不换备选运营商模型继续扣费', calls.p2 === p2Before && !!cdRes.error, JSON.stringify({ err: cdRes.error, p2Delta: calls.p2 - p2Before }))
    rmSync(cdDir, { recursive: true, force: true })

    // 双模 S1 流内嵌 quota error：不吞成空输出、不重试 3 次，直接如实返回错误状态
    const { runCuDualLoop } = await import('./src/lib/tools/cuDualLoop.ts')
    let dualFetchCalls = 0
    const dualRes = await runCuDualLoop({
      model: 'deepseek-test-model', prov: { id: 'dp', base_url: 'https://mock-dual.local/v1', api_key: 'k' },
      convId: 'conv_quota_sse_' + Date.now(), goal: '测试双模遇到流内额度错误立即停',
      s2ThinkLevel: 'off', llmFetch: async () => {
        dualFetchCalls++
        return new Response('data: {"error":{"code":"insufficient_quota","message":"余额不足 insufficient_quota"}}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      },
      postActionSettleMs: 0, isCancelled: () => false,
      runTool: async () => { throw new Error('额度错误下绝不应执行任何 GUI 动作') },
      captureFrame: async () => ({ url: 'data:image/jpeg;base64,' + Buffer.from('x').toString('base64'), width: 320, height: 200 }),
      emit: () => {},
    })
    check('双模 S1 流内嵌额度错误只发 1 次请求即停止，状态 error 且工具 0 执行',
      dualFetchCalls === 1 && dualRes.ok === false && dualRes.actionsExecuted === 0 && String(dualRes.text).includes('insufficient_quota'), JSON.stringify({ calls: dualFetchCalls, text: dualRes.text, status: dualRes.status }))
  } finally {
    try { await srv.close() } catch { /* ignore */ }
    upstream.close()
    fakeStore.close?.()
  }
  console.log(`\n=== 计费/上下文/配额安全回归：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    process.exit(fail ? 1 : 0)
  }, 200)
}

main().catch((e) => { console.error(e); process.exit(2) })
