// legacyRustBridge 离线测试：验证 Codex 引擎桥接旧 /api/chat/* 契约正确，且默认 legacy 与异常回落绝不影响现有聊天。
// 1/2/3 部分用注入的 Fake Codex 客户端 + 本地 mock LLM HTTP（任何机器与 CI 均可跑，确定性无外部进程依赖）；
// 第 4 部分真拉起官方 codex.exe 走完整 /api/chat/start HTTP 接口（本机有官方二进制且非 CI 时跑，CI 自动 skip）。
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { startServer } from './src/index.ts'
import { CodexAppServerClient } from './src/coreCodex/appServerClient.ts'

let pass = 0, fail = 0, skipped = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ' -- ' + String(detail).slice(0, 400) : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function parseSseText(raw) {
  const out = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      const s = line.slice(5).trim()
      if (!s || s === '[DONE]') continue
      try { out.push(JSON.parse(s)) } catch { /* ignore */ }
    }
  }
  return out
}

/** 基于同一 reader 的连续 SSE 读取器：支持分多段读，不会在找到卡片后 cancel 掉流 */
class SseReader {
  constructor(res) {
    this.reader = res.body.getReader()
    this.dec = new TextDecoder('utf-8')
    this.buf = ''
    this.evs = []
    this.doneSeen = false
    this.ended = false
  }
  async readUntil(predicate, timeoutMs = 15_000) {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      if (predicate(this.evs, this.doneSeen)) return { evs: this.evs, doneSeen: this.doneSeen }
      if (this.ended) break
      const r = await Promise.race([this.reader.read(), sleep(150).then(() => null)])
      if (!r) continue
      if (r.done) { this.ended = true; this.pushText(this.dec.decode(), true); break }
      this.pushText(this.dec.decode(r.value, { stream: true }), false)
    }
    return { evs: this.evs, doneSeen: this.doneSeen }
  }
  async readAll(timeoutMs = 15_000) {
    const startIdx = 0
    void startIdx
    const t0 = Date.now()
    while (!this.ended && Date.now() - t0 < timeoutMs) {
      const r = await Promise.race([this.reader.read(), sleep(150).then(() => null)])
      if (!r) continue
      if (r.done) { this.ended = true; this.pushText(this.dec.decode(), true); break }
      this.pushText(this.dec.decode(r.value, { stream: true }), false)
    }
    return { evs: this.evs, doneSeen: this.doneSeen, ended: this.ended }
  }
  pushText(text, flush) {
    this.buf += text
    const lines = flush ? this.buf.split(/\r?\n/) : this.buf.split(/\r?\n/)
    if (!flush) this.buf = lines.pop() || ''
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const s = line.slice(5).trim()
      if (!s) continue
      if (s === '[DONE]') { this.doneSeen = true; continue }
      try { this.evs.push(JSON.parse(s)) } catch { /* ignore */ }
    }
  }
}

class FakeCodexClient {
  constructor(opts = {}) {
    this.opts = opts
    this.onN = opts.onNotification
    this.onS = opts.onServerRequest
    this.running = false
    this.closed = false
    this.requests = []
    this.serverResults = []
    this.turnSeq = 0
    this.threadSeq = 0
    this.onTurn = null // async (threadId, turnId, params, ctx) => void
    this.activeTurns = new Map()
  }
  isRunning() { return this.running && !this.closed }
  async start() { this.running = true }
  async close() { this.closed = true; this.running = false }
  emitN(method, params) { this.onN?.(method, params) }
  askServer(method, params) {
    return new Promise((resolve, reject) => {
      this.onS(method, params, {
        resolve: (result) => { this.serverResults.push({ method, result }); resolve(result) },
        reject: (error) => { reject(error) },
      })
    })
  }
  async request(method, params = {}) {
    this.requests.push({ method, params: JSON.parse(JSON.stringify(params || {})) })
    if (method === 'thread/start') {
      this.threadSeq++
      return { thread: { id: `th_fake_${this.threadSeq}` } }
    }
    if (method === 'thread/inject_items') return { ok: true }
    if (method === 'turn/start') {
      this.turnSeq++
      const turnId = `turn_fake_${this.turnSeq}`
      this.activeTurns.set(params.threadId, turnId)
      const ctx = {
        emitN: (m, p) => this.emitN(m, p),
        askServer: (m, p) => this.askServer(m, p),
        finish: (status = 'completed', error = null, extra = {}) => {
          this.emitN('turn/completed', { threadId: params.threadId, turn: { id: turnId, status, error, ...extra } })
        },
      }
      if (this.onTurn) setTimeout(() => { void this.onTurn(params.threadId, turnId, params, ctx) }, 15)
      return { turn: { id: turnId, status: 'inProgress' } }
    }
    if (method === 'turn/interrupt') {
      const tid = params.threadId
      const activeTid = this.activeTurns.get(tid)
      if (activeTid === params.turnId) {
        this.activeTurns.delete(tid)
        setTimeout(() => this.emitN('turn/completed', { threadId: tid, turn: { id: params.turnId, status: 'interrupted' } }), 10)
      }
      return {}
    }
    if (method === 'turn/steer') return { turn: { id: params.expectedTurnId, status: 'inProgress' } }
    return {}
  }
}

function sseChatReply(text) {
  return 'data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] }) + '\n\n'
    + 'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }) + '\n\ndata: [DONE]\n\n'
}

console.log('== 1. Fake Codex 客户端：契约映射、去重、会话复用、审批卡、steer/cancel、CI 可全跑 ==')
{
  let legacyHttpCalls = 0
  const legacyBodies = []
  const llmMock = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    if (req.url?.includes('/chat/completions')) {
      legacyHttpCalls++
      legacyBodies.push(JSON.parse(raw || '{}'))
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(sseChatReply('LEGACY_OK_旧引擎正常'))
      return
    }
    res.writeHead(404); res.end('{}')
  })
  await new Promise((r) => llmMock.listen(0, '127.0.0.1', r))
  const dir = mkdtempSync(join(tmpdir(), 'aivoice-legacy-bridge-'))
  const MODEL = 'mock-legacy-model'
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    access_token: 'bridge-token',
    active: { provider: 'p1', model: MODEL },
    model: MODEL,
    providers: [{ id: 'p1', name: 'p1', base_url: `http://127.0.0.1:${llmMock.address().port}/v1`, api_key: 'k1', models: [MODEL], rpm: 600 }],
    thinking: 'off',
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))

  const fake = new FakeCodexClient()
  const srv = await startServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    _testHooks: { createCodexClient: (opts) => { fake.opts = opts; fake.onN = opts.onNotification; fake.onS = opts.onServerRequest; return fake } },
  })
  const base = `http://127.0.0.1:${srv.port}`
  const headers = { 'Content-Type': 'application/json', 'X-Access-Token': 'bridge-token' }

  try {
    // 1) 默认 legacy：桥预处理器读了 c.req.json() 后 return next()，旧 chat.ts 仍能完整解析 body 并跑旧循环
    const rLeg = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_leg_default', tools: false, messages: [{ role: 'user', content: '走旧引擎' }] }),
    })
    const rawLeg = await rLeg.text()
    const evsLeg = parseSseText(rawLeg)
    check('默认未开开关：走旧 chat.ts 且下游完整读到请求 body', legacyHttpCalls >= 1 && rawLeg.includes('LEGACY_OK_旧引擎正常') && rawLeg.includes('data: [DONE]'), JSON.stringify(evsLeg).slice(0, 200))
    check('默认 legacy 请求完全不碰 Codex 客户端', fake.requests.length === 0)

    // 单次 body.agent_engine='legacy' 也永不进 Codex（即使后续全局开了）
    // 2) 单次 agent_engine='codex-rs'：Fake turn 吐正文+思考+工具行+完整 item.completed（测试正文不重复）
    fake.onTurn = async (threadId, turnId, params, ctx) => {
      ctx.emitN('item/started', { threadId, turnId, item: { id: 'cmd_a', type: 'commandExecution', command: 'echo hello', cwd: '.', status: 'inProgress' } })
      ctx.emitN('item/reasoning/summaryTextDelta', { threadId, turnId, itemId: 'rs1', summaryIndex: 0, delta: '先分析一下' })
      ctx.emitN('item/agentMessage/delta', { threadId, turnId, itemId: 'msg_1', delta: '最终' })
      ctx.emitN('item/agentMessage/delta', { threadId, turnId, itemId: 'msg_1', delta: '答复' })
      ctx.emitN('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: { id: 'msg_1', type: 'agentMessage', text: '最终答复' } })
      ctx.emitN('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: { id: 'cmd_a', type: 'commandExecution', command: 'echo hello', cwd: '.', status: 'completed', exitCode: 0, aggregatedOutput: 'hello\n' } })
      ctx.emitN('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: { inputTokens: 400, outputTokens: 30, cachedInputTokens: 100, reasoningOutputTokens: 0, totalTokens: 430 } } })
      ctx.finish('completed')
    }
    const r1 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ agent_engine: 'codex-rs', conv_id: 'conv_cx_1', messages: [{ role: 'user', content: '第一轮问题原文' }] }),
    })
    const raw1 = await r1.text()
    const evs1 = parseSseText(raw1)
    const deltas1 = evs1.filter((e) => typeof e.delta === 'string').map((e) => e.delta).join('')
    const tools1 = evs1.filter((e) => e.tool)
    check('codex-rs 单次开启：SSE 带 task_id 头帧、i 序号且以 [DONE] 正常结束', !!evs1[0]?.task_id && evs1[1]?.i === 0 && raw1.trim().endsWith('data: [DONE]'), raw1.slice(0, 120))
    check('正文 delta 与 item/completed 去重正确（不会拼成两遍）', deltas1 === '最终答复', JSON.stringify(deltas1))
    check('思考 delta 映射为 reasoning 字段', evs1.filter((e) => typeof e.reasoning === 'string').map((e) => e.reasoning).join('') === '先分析一下')
    check('工具行恰好 1 条 running + 1 条 done（不重复建行）', tools1.filter((t) => t.tool.status === 'running').length === 1 && tools1.filter((t) => t.tool.status !== 'running').length === 1 && tools1[1]?.tool?.name === 'ws_run_command', JSON.stringify(tools1))
    check('结束下发 usage 对象（model/prompt/completion 齐全供前端气泡展示）', evs1.some((e) => e.usage && Number(e.usage.completion) === 30 && Number(e.usage.prompt) === 400), JSON.stringify(evs1.filter((e) => e.usage)))
    check('Codex 收到 thread/start（隔离 provider）与 turn/start（只带本轮新输入）', fake.requests.filter((q) => q.method === 'thread/start').length === 1 && fake.requests.some((q) => q.method === 'turn/start' && q.params.modelProvider === undefined && Array.isArray(q.params.input)), JSON.stringify(fake.requests.slice(0, 2)).slice(0, 300))

    // 3) 全局开启 codex-rs（通过 /api/config 白名单持久化）验证跨轮复用 thread，不带 agent_engine 的普通请求也走 Codex
    const cfgSet = await fetch(`${base}/api/config`, { method: 'POST', headers, body: JSON.stringify({ agent_engine: 'codex-rs' }) }).then((r) => r.json())
    const cfgOnDisk = JSON.parse(await (await import('node:fs')).promises.readFile(join(dir, 'config.json'), 'utf8'))
    check('/api/config 支持主口令保存 agent_engine=codex-rs 并落盘 config.json', cfgSet.ok !== false && cfgOnDisk.agent_engine === 'codex-rs', JSON.stringify(cfgSet).slice(0, 200))
    const reqBefore = fake.requests.length
    const r2 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_cx_1', messages: [{ role: 'user', content: '第一轮问题原文' }, { role: 'assistant', content: '最终答复' }, { role: 'user', content: '第二轮追问' }] }),
    })
    const raw2 = await r2.text()
    const newReqs = fake.requests.slice(reqBefore)
    const turnReqs = newReqs.filter((q) => q.method === 'turn/start')
    check('全局开 codex-rs 后普通请求也走 Codex；同 conv 复用 thread 且只发增量追问', turnReqs.length === 1 && turnReqs[0].params.threadId === 'th_fake_1' && !newReqs.some((q) => q.method === 'thread/start') && JSON.stringify(turnReqs[0].params.input).includes('第二轮追问') && !JSON.stringify(turnReqs[0].params.input).includes('第一轮问题原文'), JSON.stringify(newReqs).slice(0, 300))

    // 单次逃生回 legacy
    const legBefore = legacyHttpCalls
    const rEsc = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ agent_engine: 'legacy', conv_id: 'conv_esc', messages: [{ role: 'user', content: '回退旧引擎' }] }),
    })
    await rEsc.text()
    check('单次 body.agent_engine=legacy 在全局开启时仍逃生到旧引擎', legacyHttpCalls > legBefore)

    // 4) 断线重连游标回放（?from=）
    const taskId2 = parseSseText(raw2)[0]?.task_id
    const replayAll = await (await fetch(`${base}/api/chat/stream/${taskId2}?from=0`, { headers })).text()
    const replayEvs = parseSseText(replayAll)
    check('已结束 Codex 任务通过 /api/chat/stream/:task_id?from=0 完整重放', replayEvs.length > 0 && replayAll.trim().endsWith('data: [DONE]'))
    const from2 = await (await fetch(`${base}/api/chat/stream/${taskId2}?from=2`, { headers })).text()
    check('?from=2 从指定序号开始重放不重头', !from2.includes('"i":0,'))

    // 5) 审批确认卡：弹 cmd 卡 → 点「本次都允许」(session:true) → Codex 收到 acceptForSession → 第二次不再弹卡
    let approvalCalls = 0
    fake.onTurn = async (threadId, turnId, params, ctx) => {
      approvalCalls++
      const res = await ctx.askServer('item/commandExecution/requestApproval', { kind: 'command', threadId, turnId, itemId: 'cmd_ap' + approvalCalls, command: 'rd /s build', reason: '清理目录' })
      ctx.finish('completed')
      ctx.__lastDecision = res?.decision
      fake.lastDecisions = fake.lastDecisions || []
      fake.lastDecisions.push(res?.decision)
    }
    const rAp1 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_ap_1', messages: [{ role: 'user', content: '执行需要审批的命令' }] }),
    })
    const sr1 = new SseReader(rAp1)
    const sAp1 = await sr1.readUntil((evs) => !!evs.find((e) => e.confirm), 10_000)
    const card1 = sAp1.evs.find((e) => e.confirm)?.confirm
    check('Codex 审批请求映射为旧 SSE confirm 卡（cmd 字段与 conv_id 正确）', !!card1?.id && card1.cmd === 'rd /s build' && card1.conv_id === 'conv_ap_1', JSON.stringify(card1))
    const ans1 = await fetch(`${base}/api/tool_confirm`, { method: 'POST', headers, body: JSON.stringify({ id: card1.id, ok: true, session: true }) }).then((r) => r.json())
    check('POST /api/tool_confirm 应答成功（复用项目原确认卡接口）', ans1.ok === true)
    await sr1.readAll(10_000)
    await sleep(150)
    check('用户点「本次都允许」后 Codex 收到 acceptForSession 决策', fake.lastDecisions?.[0] === 'acceptForSession', JSON.stringify(fake.serverResults))

    // 同一 conv 第二次审批：sessionApproved 已生效，不再弹卡直接 acceptForSession
    const rAp2 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_ap_1', messages: [{ role: 'user', content: '再来一次同类命令' }] }),
    })
    const rawAp2 = await rAp2.text()
    await sleep(100)
    check('「本次都允许」后同会话同类操作不再重复弹卡且直接放行', !parseSseText(rawAp2).some((e) => e.confirm) && fake.lastDecisions?.[1] === 'acceptForSession', JSON.stringify(fake.lastDecisions))

    // 拒绝分支（新 conv 隔离 sessionApproved）
    const rAp3 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_ap_2', messages: [{ role: 'user', content: '要拒绝的操作' }] }),
    })
    const sr3 = new SseReader(rAp3)
    const sAp3 = await sr3.readUntil((evs) => !!evs.find((e) => e.confirm), 10_000)
    const card3 = sAp3.evs.find((e) => e.confirm)?.confirm
    if (card3) await fetch(`${base}/api/tool_confirm`, { method: 'POST', headers, body: JSON.stringify({ id: card3.id, ok: false }) })
    await sr3.readAll(10_000)
    await sleep(100)
    check('用户点「拒绝」时 Codex 收到 decline 决策', fake.lastDecisions?.[2] === 'decline', JSON.stringify(fake.lastDecisions))

    // 6) turn/steer 与 turn/interrupt
    fake.onTurn = async (_threadId, _turnId, _params, ctx) => {
      ctx.emitN('item/agentMessage/delta', { threadId: _threadId, turnId: _turnId, itemId: 'm_s', delta: '处理中…' })
      // 挂住不结束，等外部 inject 或 cancel
    }
    const rHold = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_hold_1', messages: [{ role: 'user', content: '长任务先跑着' }] }),
    })
    const srHold = new SseReader(rHold)
    await srHold.readUntil((evs) => evs.some((e) => e.task_id), 8_000)
    const holdTaskId = srHold.evs.find((e) => e.task_id)?.task_id
    const inj = await fetch(`${base}/api/chat/inject`, { method: 'POST', headers, body: JSON.stringify({ task_id: holdTaskId, text: '顺便看看日志' }) }).then((r) => r.json())
    const steerReq = fake.requests.filter((q) => q.method === 'turn/steer').pop()
    check('/api/chat/inject 映射到官方 turn/steer（带 expectedTurnId）并回执 injected', inj.ok === true && inj.injected === 1 && !!steerReq && !!steerReq.params.expectedTurnId && JSON.stringify(steerReq.params.input).includes('顺便看看日志'), JSON.stringify({ inj, steerReq }))

    const canc = await fetch(`${base}/api/chat/cancel`, { method: 'POST', headers, body: JSON.stringify({ task_id: holdTaskId }) }).then((r) => r.json())
    const endRes = await srHold.readAll(6_000)
    const interruptReq = fake.requests.filter((q) => q.method === 'turn/interrupt').pop()
    check('/api/chat/cancel 触发 turn/interrupt 并在超时保护内正常收尾 [DONE]', canc.cancelled === 1 && !!interruptReq && endRes.doneSeen === true, JSON.stringify({ canc, doneSeen: endRes.doneSeen }))
  } finally {
    await srv.close()
    await new Promise((r) => llmMock.close(r))
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) } catch {}
  }
}

console.log('== 2. Codex 二进制缺失时自动回落 legacy（安全网测试，CI 必跑） ==')
{
  const llmMock = createServer(async (req, res) => {
    for await (const _c of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(sseChatReply('FALLBACK_LEGACY_OK'))
  })
  await new Promise((r) => llmMock.listen(0, '127.0.0.1', r))
  const dir = mkdtempSync(join(tmpdir(), 'aivoice-cx-fallback-'))
  const MODEL = 'mock-fallback-model'
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    access_token: 'fb-token', active: { provider: 'p1', model: MODEL }, model: MODEL,
    agent_engine: 'codex-rs', // 故意全局开启 codex-rs，但指向不存在的二进制
    codex_bin: '',
    providers: [{ id: 'p1', name: 'p1', base_url: `http://127.0.0.1:${llmMock.address().port}/v1`, api_key: 'k1', models: [MODEL], rpm: 600 }],
    thinking: 'off',
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))
  const prevEnv = process.env.AIVOICE_CODEX_BIN
  process.env.AIVOICE_CODEX_BIN = join(dir, 'definitely-not-exists-codex.exe')
  const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir })
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/chat/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Access-Token': 'fb-token' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }),
    })
    const raw = await res.text()
    check('开启 codex-rs 但二进制不存在：自动回落旧引擎正常聊天且 [DONE] 收尾', res.status === 200 && raw.includes('FALLBACK_LEGACY_OK') && raw.trim().endsWith('data: [DONE]'), raw.slice(0, 200))
  } finally {
    if (prevEnv === undefined) delete process.env.AIVOICE_CODEX_BIN
    else process.env.AIVOICE_CODEX_BIN = prevEnv
    await srv.close()
    await new Promise((r) => llmMock.close(r))
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

console.log('== 3. 真官方 codex.exe 走完整 /api/chat/start HTTP 接口端到端 ==')
{
  const bin = CodexAppServerClient.findBinary(process.env.AIVOICE_CODEX_BIN || '')
  const isCi = !!process.env.CI || process.env.GITHUB_ACTIONS === 'true'
  if (isCi || !bin || !existsSync(bin)) {
    skipped++
    console.log('  [SKIP] 真实 codex.exe 适配器 E2E -- CI 或本机无官方二进制（CI 安全守卫生效）')
  } else {
    const MODEL = 'codex-legacy-e2e-model'
    const llmMock = createServer(async (req, res) => {
      let raw = ''
      for await (const c of req) raw += c
      if (req.url?.includes('/chat/completions')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'CODEX_' }, finish_reason: null }] }) + '\n\n'
          + 'data: ' + JSON.stringify({ choices: [{ delta: { content: 'ADAPTER_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 321, completion_tokens: 9 } }) + '\n\ndata: [DONE]\n\n')
        return
      }
      res.writeHead(404); res.end('{}')
    })
    await new Promise((r) => llmMock.listen(0, '127.0.0.1', r))
    const dir = mkdtempSync(join(tmpdir(), 'aivoice-cx-http-e2e-'))
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      access_token: 'http-e2e-token', active: { provider: 'p1', model: MODEL }, model: MODEL,
      providers: [{ id: 'p1', name: 'p1', base_url: `http://127.0.0.1:${llmMock.address().port}/v1`, api_key: 'k', models: [MODEL], rpm: 600 }],
      thinking: 'low',
      skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
    }))
    const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/chat/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Access-Token': 'http-e2e-token' },
        body: JSON.stringify({ agent_engine: 'codex-rs', conv_id: 'conv_http_e2e', messages: [{ role: 'user', content: '回复指定暗号' }] }),
      })
      const raw = await res.text()
      const evs = parseSseText(raw)
      const text = evs.filter((e) => typeof e.delta === 'string').map((e) => e.delta).join('')
      check('通过旧 /api/chat/start 接口驱动真 Codex 内核拿到完整正文且以 [DONE] 收尾', res.status === 200 && text === 'CODEX_ADAPTER_OK' && raw.trim().endsWith('data: [DONE]'), raw.slice(-500))
      check('旧接口首帧带 task_id（支持窗口刷新后接回）且带 usage', !!evs[0]?.task_id && evs.some((e) => e.usage && Number(e.usage.prompt) > 0), JSON.stringify(evs.slice(0, 3)).slice(0, 300))
    } finally {
      await srv.close()
      await new Promise((r) => llmMock.close(r))
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
    }
  }
}

console.log(`\n=== legacyRustBridge 适配器测试：${pass} 通过 / ${fail} 失败 / ${skipped} 跳过 ===`)
process.exit(fail ? 1 : 0)
