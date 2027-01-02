// legacyRustBridge 离线测试：验证 Codex 引擎桥接旧 /api/chat/* 契约正确，且默认 legacy 与异常回落绝不影响现有聊天。
// 1/2/3 部分用注入的 Fake Codex 客户端 + 本地 mock LLM HTTP（任何机器与 CI 均可跑，确定性无外部进程依赖）；
// 第 4 部分真拉起官方 codex.exe 走完整 /api/chat/start HTTP 接口（本机有官方二进制且非 CI 时跑，CI 自动 skip）。
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { startServer } from './src/index.ts'
import { loadConfig, saveConfig } from './src/config.ts'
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

    // 2.5) plan 只读权限与思考档位逐轮映射（防 Codex 列表中间档覆盖用户思考档）
    const prevOnTurn = fake.onTurn
    fake.onTurn = (_t, _turn, _p, ctx) => { ctx.emitN('item/agentMessage/delta', { threadId: _t, turnId: _turn, itemId: 'm_pol', delta: 'ok' }); ctx.finish('completed') }
    const reqMark1 = fake.requests.length
    const rPlan = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_pol_plan', agent_engine: 'codex-rs', perm_mode: 'plan', thinking: 'off', messages: [{ role: 'user', content: '只读计划模式测试' }] }),
    })
    await rPlan.text()
    const planTurn = fake.requests.slice(reqMark1).find((q) => q.method === 'turn/start')
    check('perm_mode=plan 映射为只读沙箱（turn/start approvalPolicy=never + sandboxPolicy.type=readOnly）',
      !!planTurn && planTurn.params.approvalPolicy === 'never' && planTurn.params.sandboxPolicy?.type === 'readOnly' && planTurn.params.sandboxPolicy?.writableRoots === undefined, JSON.stringify(planTurn?.params))
    check('thinking=off 在 turn/start 下发 effort=none（不会被 Codex 替换为中间档 medium）', planTurn?.params.effort === 'none', JSON.stringify(planTurn?.params))

    // /api/config 白名单不接收 thinking 字段（前端切档直接随 /api/chat 带 body.thinking）；此处直接写配置测 body.thinking='auto' 回落全局档
    saveConfig(srv.store, { ...loadConfig(srv.store), thinking: 'xhigh' })
    const reqMark2 = fake.requests.length
    const rAutoThink = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_pol_think', agent_engine: 'codex-rs', thinking: 'auto', messages: [{ role: 'user', content: 'auto 档测试' }] }),
    })
    await rAutoThink.text()
    const autoTurn = fake.requests.slice(reqMark2).find((q) => q.method === 'turn/start')
    check('thinking=auto 时回落项目全局思考档 xhigh 下发（不被 Codex 列表中间档覆盖）', autoTurn?.params.effort === 'xhigh', JSON.stringify(autoTurn?.params))
    await fetch(`${base}/api/config`, { method: 'POST', headers, body: JSON.stringify({ thinking: 'auto' }) })
    fake.onTurn = prevOnTurn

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

console.log('== 2B. 重启持久化 thread/resume 恢复、计划进度、压缩卡片与手动压缩同步 ==')
{
  const dirP = mkdtempSync(join(tmpdir(), 'aivoice-cx-persist-'))
  const traceMock = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl_trace1', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'm-persist',
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong-trace' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 42, completion_tokens: 5, total_tokens: 47, prompt_tokens_details: { cached_tokens: 10 } },
    }))
  })
  await new Promise((r) => traceMock.listen(0, '127.0.0.1', r))
  const traceMockPort = traceMock.address().port
  writeFileSync(join(dirP, 'config.json'), JSON.stringify({
    access_token: 'persist-token', model: 'm-persist',
    providers: [{ id: 'p1', name: 'p1', base_url: `http://127.0.0.1:${traceMockPort}/v1`, api_key: 'k', models: ['m-persist'] }],
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))
  const fakes = []
  const makeFactory = () => (opts) => {
    const f = {
      requests: [],
      running: false,
      closed: false,
      onN: opts.onNotification,
      onS: opts.onServerRequest,
      isRunning() { return this.running && !this.closed },
      async start() { this.running = true; return {} },
      onNotification(fn) { this.onN = fn },
      onServerRequest(fn) { this.onS = fn },
      onExit(fn) { this._exit = fn },
      async request(method, params = {}) {
        this.requests.push({ method, params })
        if (method === 'thread/start') return { thread: { id: 'th_persist_100' } }
        if (method === 'thread/resume') return { thread: { id: params.threadId } }
        if (method === 'thread/inject_items' || method === 'thread/compact/start' || method === 'thread/unsubscribe' || method === 'turn/interrupt') return {}
        if (method === 'turn/start') {
          const threadId = params.threadId
          const turnId = 'turn_p_' + this.requests.length
          setTimeout(() => {
            const emit = (m, p) => { if (this.onN) this.onN(m, p) }
            emit('turn/plan/updated', { threadId, turnId, explanation: '计划', plan: [{ step: '分析需求', status: 'completed' }, { step: '编写代码', status: 'inProgress' }] })
            emit('item/started', { threadId, turnId, item: { id: 'cc_item_1', type: 'contextCompaction' } })
            emit('item/completed', { threadId, turnId, item: { id: 'cc_item_1', type: 'contextCompaction', status: 'completed' } })
            emit('item/agentMessage/delta', { threadId, turnId, itemId: 'am_1', delta: '恢复完成' })
            emit('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
          }, 10)
          return { turn: { id: turnId, status: 'inProgress' } }
        }
        return {}
      },
      async close() { this.closed = true; this.running = false },
      async dispose() { this.closed = true; this.running = false },
      kill() { this.closed = true; this.running = false },
    }
    fakes.push(f)
    return f
  }
  let srv1 = null, srv2 = null
  try {
    srv1 = await startServer({ port: 0, host: '127.0.0.1', dataDir: dirP, _testHooks: { createCodexClient: makeFactory() } })
    const base1 = `http://127.0.0.1:${srv1.port}`
    const headers = { 'Content-Type': 'application/json', 'X-Access-Token': 'persist-token' }
    const r1 = await fetch(`${base1}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_persist_1', agent_engine: 'codex-rs', messages: [{ role: 'user', content: '第一轮建立持久化' }] }),
    })
    const raw1 = await r1.text()
    const evs1 = parseSseText(raw1)
    const todos = evs1.filter((e) => Array.isArray(e.todo))
    check('turn/plan/updated 映射为前端 obj.todo 进度事件（text/done 结构正确）',
      todos.some((e) => e.todo.some((p) => p.text === '编写代码' && p.done === false) && e.todo.some((p) => p.text === '分析需求' && p.done === true)),
      JSON.stringify(todos))
    const compactTools = evs1.filter((e) => e.tool && String(e.tool.label || '').includes('上下文'))
    check('contextCompaction item 映射为工具卡片 running + done 且不误发 obj.compact 裁剪前端历史',
      compactTools.some((t) => t.tool.status === 'running') && compactTools.some((t) => t.tool.status === 'done') && !evs1.some((e) => e.compact),
      JSON.stringify(compactTools))

    const mapFile = join(dirP, 'codex_thread_map.json')
    const mapText = existsSync(mapFile) ? readFileSync(mapFile, 'utf8') : ''
    check('conv_id -> threadId 映射持久化写入 codex_thread_map.json', mapText.includes('conv_persist_1') && mapText.includes('th_persist_100'), mapText.slice(0, 200))

    // 离线溯源验证（CI 必跑）：桥接层写入 codex_trace.jsonl，网关按 prompt_cache_key(thread_id) 反查 conv_id 落 usage_log
    {
      const traceFile = join(dirP, 'codex_trace.jsonl')
      const readTrace = () => (existsSync(traceFile) ? readFileSync(traceFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) : [])
      const t1 = readTrace()
      check('离线 Fake 轮次写入 codex_trace.jsonl（turn_start / tool_start / tool_end / turn_end 携带 convId+threadId+turnId+itemId）',
        t1.some((e) => e.type === 'turn_start' && e.convId === 'conv_persist_1' && e.threadId === 'th_persist_100' && e.turnId) &&
        t1.some((e) => e.type === 'tool_start' && e.itemId === 'cc_item_1') &&
        t1.some((e) => e.type === 'tool_end' && e.itemId === 'cc_item_1' && typeof e.durationMs === 'number') &&
        t1.some((e) => e.type === 'turn_end' && e.convId === 'conv_persist_1' && e.status === 'completed'),
        JSON.stringify(t1.slice(0, 6)))

      const gwInfo = srv1.getCodexGatewayInfo()
      const gwRes = await fetch(`${base1}/internal/codex/v1/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gwInfo.token}` },
        body: JSON.stringify({ model: 'm-persist', input: 'ping trace', stream: false, prompt_cache_key: 'th_persist_100' }),
      })
      await gwRes.text()
      const uRows = srv1.sessions.open().prepare(`SELECT conv_id, prompt, completion FROM usage_log WHERE conv_id = ?`).all('conv_persist_1')
      check('网关按 prompt_cache_key(=thread_id) 反查到 conv_id 并写入 usage_log（conv_id 不再为空串）',
        gwRes.status === 200 && uRows.length === 1 && uRows[0].prompt === 42 && uRows[0].completion === 5, JSON.stringify({ status: gwRes.status, uRows }))
      const t2 = readTrace()
      const llmEnd = t2.find((e) => e.type === 'llm_call_end' && e.convId === 'conv_persist_1')
      check('codex_trace.jsonl 记录 llm_req_start 与 llm_call_end 且 responseId/requestId/convId/threadId/turnId 完整关联',
        t2.some((e) => e.type === 'llm_req_start' && e.convId === 'conv_persist_1' && e.threadId === 'th_persist_100') &&
        !!llmEnd && String(llmEnd.responseId).startsWith('resp_') && String(llmEnd.requestId).length >= 8 &&
        !!llmEnd.turnId && llmEnd.turnId === t1.find((e) => e.type === 'turn_start').turnId, JSON.stringify(llmEnd))
    }

    // 手动压缩 HTTP 走原压缩（JSON 结构），同时后台触发 Codex thread/compact/start
    const rComp = await fetch(`${base1}/api/chat/compact`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_persist_1', messages: Array.from({ length: 10 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: '历史第' + i + '轮问题与回答内容填充文本' })) }),
    })
    const compJson = await rComp.json().catch(() => null)
    await sleep(300)
    check('/api/chat/compact 仍返回标准 JSON 且后台触发 Codex thread/compact/start',
      !!compJson && typeof compJson === 'object' && fakes[0].requests.some((q) => q.method === 'thread/compact/start' && q.params.threadId === 'th_persist_100'),
      JSON.stringify({ compJson, methods: fakes[0].requests.map((q) => q.method) }))

    await srv1.close(); srv1 = null

    // 模拟进程重启：全新 server 实例、空内存 Map，加载同一 dataDir 的 codex_thread_map.json
    srv2 = await startServer({ port: 0, host: '127.0.0.1', dataDir: dirP, _testHooks: { createCodexClient: makeFactory() } })
    const base2 = `http://127.0.0.1:${srv2.port}`
    const r2 = await fetch(`${base2}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_persist_1', agent_engine: 'codex-rs', messages: [{ role: 'user', content: '第一轮建立持久化' }, { role: 'assistant', content: '恢复完成' }, { role: 'user', content: '重启后的第二轮追问' }] }),
    })
    await r2.text()
    const f2 = fakes[1]
    const resumeReq = f2.requests.find((q) => q.method === 'thread/resume')
    check('后端重启后同一 conv_id 自动调用 thread/resume 挂载原生历史（不新建 thread、不重复文本播种）',
      !!resumeReq && resumeReq.params.threadId === 'th_persist_100' && !f2.requests.some((q) => q.method === 'thread/start') && !f2.requests.some((q) => q.method === 'thread/inject_items'),
      JSON.stringify(f2.requests.map((q) => q.method)))
  } finally {
    if (srv1) await srv1.close().catch(() => {})
    if (srv2) await srv2.close().catch(() => {})
    try { srv1?.sessions?.close?.() } catch {}
    try { srv2?.sessions?.close?.() } catch {}
    await new Promise((r) => traceMock.close(r))
    try { rmSync(dirP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
  }
}

console.log('== 2C. turn/start 持续性报错时重建 thread 最多重试 1 次，立即发致命 error 帧并收尾（防无限递归空转） ==')
{
  const dirR = mkdtempSync(join(tmpdir(), 'aivoice-cx-retry-guard-'))
  const rMock = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl_r1', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'm-retry',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }))
  })
  await new Promise((r) => rMock.listen(0, '127.0.0.1', r))
  writeFileSync(join(dirR, 'config.json'), JSON.stringify({
    access_token: 'retry-token', model: 'm-retry',
    providers: [{ id: 'p1', name: 'p1', base_url: `http://127.0.0.1:${rMock.address().port}/v1`, api_key: 'k', models: ['m-retry'] }],
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))
  let threadSeq = 0, turnSeq = 0
  let failAllTurns = false
  const allRequests = []
  const factory = (opts) => ({
    isRunning() { return true },
    async start() {},
    onNotification(fn) { this.onN = fn },
    onServerRequest(fn) { this.onS = fn },
    onExit() {},
    async request(method, params = {}) {
      allRequests.push({ method, params })
      if (method === 'thread/start') { threadSeq++; return { thread: { id: `th_retry_${threadSeq}` } } }
      if (method === 'thread/resume') return { thread: { id: params.threadId } }
      if (method === 'turn/start') {
        turnSeq++
        if (failAllTurns) throw new Error('MODEL_NOT_FOUND persistent upstream rejection')
        const tid = params.threadId, turnId = `turn_retry_${turnSeq}`
        setTimeout(() => {
          const emit = (m, p) => { if (opts.onNotification) opts.onNotification(m, p) }
          emit('item/agentMessage/delta', { threadId: tid, turnId, itemId: 'am_r', delta: '首轮正常' })
          emit('turn/completed', { threadId: tid, turn: { id: turnId, status: 'completed' } })
        }, 10)
        return { turn: { id: turnId, status: 'inProgress' } }
      }
      return {}
    },
    async close() {},
  })
  let srvR = null
  try {
    srvR = await startServer({ port: 0, host: '127.0.0.1', dataDir: dirR, _testHooks: { createCodexClient: factory } })
    const baseR = `http://127.0.0.1:${srvR.port}`
    const headersR = { 'Content-Type': 'application/json', 'X-Access-Token': 'retry-token' }
    const rFirst = await fetch(`${baseR}/api/chat/start`, {
      method: 'POST', headers: headersR,
      body: JSON.stringify({ conv_id: 'conv_retry_guard', agent_engine: 'codex-rs', messages: [{ role: 'user', content: '第一轮建立线程映射' }] }),
    })
    const firstRaw = await rFirst.text()
    check('前置：首轮正常完成并建立 conv_id -> thread 映射', firstRaw.includes('[DONE]') && threadSeq === 1, firstRaw.slice(0, 300))

    failAllTurns = true
    const turnBefore = allRequests.filter((q) => q.method === 'turn/start').length
    const startBefore = allRequests.filter((q) => q.method === 'thread/start').length
    const t0 = Date.now()
    const rFail = await fetch(`${baseR}/api/chat/start`, {
      method: 'POST', headers: headersR,
      body: JSON.stringify({ conv_id: 'conv_retry_guard', agent_engine: 'codex-rs', messages: [{ role: 'user', content: '触发持续报错' }] }),
    })
    const readerFail = new SseReader(rFail)
    const resAll = await readerFail.readAll(10_000)
    const elapsed = Date.now() - t0
    const turnAfter = allRequests.filter((q) => q.method === 'turn/start').length
    const startAfter = allRequests.filter((q) => q.method === 'thread/start').length - startBefore
    check('turn/start 持续报错只尝试 2 次（原 thread 1 次 + 重建新 thread 重试 1 次），不无限递归',
      turnAfter - turnBefore === 2 && startAfter === 1, JSON.stringify({ turnDelta: turnAfter - turnBefore, startDelta: startAfter }))
    const hasFatalError = resAll.evs.some((e) => typeof e?.error === 'string' && e.error.includes('启动 Codex 轮次失败'))
    check('持续报错快速下发顶层 error 帧与 [DONE] 收尾（不挂死 SSE 流）',
      elapsed < 8000 && hasFatalError && resAll.doneSeen && resAll.ended,
      JSON.stringify({ elapsed, hasFatalError, doneSeen: resAll.doneSeen, ended: resAll.ended, tail: resAll.evs.slice(-3) }))
  } finally {
    if (srvR) await srvR.close().catch(() => {})
    try { srvR?.sessions?.close?.() } catch {}
    await new Promise((r) => rMock.close(r))
    try { rmSync(dirR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
  }
}

console.log(`\n=== legacyRustBridge 适配器测试：${pass} 通过 / ${fail} 失败 / ${skipped} 跳过 ===`)
process.exit(fail ? 1 : 0)
