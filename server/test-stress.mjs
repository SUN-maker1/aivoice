// 暴力压测（常设回归，接在 npm test 链里）：mock provider + **进程内真实服务**（src/index.ts）。
// 场景：长任务多轮工具 / 自动压缩 / 5xx 重试 / 断流重试 / 空回复重试 / 重复工具循环 /
//       并行只读 / 中途取消 / 回合末压缩 + 摘要小模型。真 HTTP+SSE，不烧真 token。
// 单独跑：cd server && npx tsx test-stress.mjs
process.env.AIVOICE_STREAM_IDLE_MS = '2500'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'

const DATA = mkdtempSync(join(tmpdir(), 'aivoice-stress-'))
const PROJ = join(DATA, 'proj')
const MPORT = 18112 // mock 模型
const results = []
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail })
  console.log(`  ${cond ? '[PASS]' : '[FAIL]'}  ${name}${detail ? '  — ' + detail : ''}`)
}

/* ---------------- mock provider ---------------- */
const convState = new Map()
const scenarios = {}
const mockLog = []

function sse(res, chunks, opts = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  let i = 0
  const send = () => {
    if (i < chunks.length) {
      res.write(`data: ${JSON.stringify(chunks[i++])}\n\n`)
      setTimeout(send, opts.gapMs ?? 5)
    } else {
      res.write(`data: ${JSON.stringify(usageChunk)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    }
  }
  send()
}
const dChunk = (content) => ({ choices: [{ delta: { content }, finish_reason: null }] })
const usageChunk = { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2100, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 1000 } } }
const tcChunk = (id, name, args) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }],
})
const stopChunk = (fr = 'stop') => ({ choices: [{ delta: {}, finish_reason: fr }] })

const mock = createServer((req, res) => {
  if (req.method !== 'POST' || !req.url.startsWith('/v1/chat/completions')) {
    res.writeHead(404); res.end('{}'); return
  }
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    let j = {}
    try { j = JSON.parse(body) } catch { /* ignore */ }
    // 缓存键格式 aivoice-<convId>-<model>：剥掉尾部的模型段还原会话 id（conv 可能含连字符，从尾剥最稳）
    const raw = String(j.prompt_cache_key || '').replace(/^aivoice-/, '')
    const conv = (raw && j.model && raw.endsWith(`-${j.model}`) ? raw.slice(0, raw.length - j.model.length - 1) : raw) || 'anon'
    const st = convState.get(conv) || { calls: 0, scenario: 'default' }
    st.calls++
    convState.set(conv, st)
    if (!j.stream) {
      mockLog.push({ conv, call: st.calls, kind: 'summary', model: j.model })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '【目标与约束】压测摘要\n【已完成】读了文件跑了命令\n【下一步】继续' } }], usage: { prompt_tokens: 100, completion_tokens: 30 } }))
      return
    }
    mockLog.push({ conv, call: st.calls, kind: 'chat', model: j.model })
    const sc = scenarios[st.scenario]
    if (!sc) { res.writeHead(500); res.end('{"error":"no scenario"}'); return }
    sc.next(st, j, res)
  })
})

/* ---------------- SSE 客户端 ---------------- */
let SPORT = 0
const H = { 'Content-Type': 'application/json', 'X-Access-Token': 'stress-token' }
const histories = new Map()
const until = (ms) => new Promise((r) => setTimeout(r, ms))
const okEnd = (ev) => Array.isArray(ev) && !ev.some((e) => e.error)

async function chat(convId, userText, { ws = 'ws1', model = 'mock-model', signal } = {}) {
  const hist = histories.get(convId) || []
  const msgs = [...hist, { role: 'user', content: userText }]
  const r = await fetch(`http://127.0.0.1:${SPORT}/api/chat/start`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ conv_id: convId, ws_id: ws, model, messages: msgs }),
    signal,
  })
  if (!r.ok || !r.body) throw new Error('chat/start ' + r.status)
  const reader = r.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const events = []
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const lines = buf.slice(0, i); buf = buf.slice(i + 2)
      for (const line of lines.split('\n')) {
        if (!line.startsWith('data:')) continue
        const d = line.slice(5).trim()
        if (!d || d === '[DONE]') continue
        try { events.push(JSON.parse(d)) } catch { /* ignore */ }
      }
    }
  }
  const reply = events.filter((e) => e.delta).map((e) => e.delta).join('')
  histories.set(convId, [...msgs, { role: 'assistant', content: reply }])
  return events
}

/* ---------------- 场景 ---------------- */
async function sLongTask() {
  const conv = 's1-long'
  convState.set(conv, { calls: 0, scenario: 'long' })
  const PLAN = [
    ['ws_read_file', { path: 'a.txt' }],
    ['ws_grep', { pattern: 'foo' }],
    ['ws_read_file', { path: 'sub/c.txt' }],
    ['ws_run_command', { command: 'echo build-ok', kind: 'cmd' }],
    ['ws_glob', { pattern: '**/*.txt' }],
    ['ws_write_file', { path: 'out/result.txt', content: 'round-1 done\n' }],
    ['ws_grep', { pattern: 'bar' }],
    ['ws_run_command', { command: 'echo tests-passed', kind: 'cmd' }],
  ]
  let round = 0
  scenarios.long = {
    next(st, j, res) {
      const lastRole = j.messages[j.messages.length - 1]?.role
      if (lastRole === 'tool' || lastRole === 'user') {
        if (round < PLAN.length) {
          const [name, args] = PLAN[round++]
          sse(res, [tcChunk('call_' + round, name, args), stopChunk('tool_calls')])
          return
        }
        sse(res, [dChunk('全部完成：'), dChunk('8 步工具链跑通，result.txt 已写入。'), stopChunk()])
        return
      }
      sse(res, [dChunk('（不应到达）'), stopChunk()])
    },
  }
  const ev = await chat(conv, '开始长任务')
  const tools = ev.filter((e) => e.tool)
  const err = ev.find((e) => e.error)
  const usage = ev.find((e) => e.usage)?.usage
  const texts = ev.filter((e) => e.delta).map((e) => e.delta).join('')
  check('S1 长任务：完成无报错', okEnd(ev), err?.error || '')
  check('S1 长任务：8 步工具全部执行', tools.length >= 8, `tool events=${tools.length}`)
  check('S1 长任务：正文完整流出', texts.includes('8 步工具链跑通'), texts.slice(-40))
  check('S1 长任务：usage 记账', usage && usage.prompt > 0 && usage.completion > 0, JSON.stringify(usage || {}))
  const writes = tools.filter((t) => t.tool.name === 'ws_write_file')
  check('S1 长任务：写入带 diff 统计', writes.length && writes[0].tool.diff, JSON.stringify(writes[0]?.tool?.diff || {}))
}

async function sCompact() {
  const conv = 's2-compact'
  convState.set(conv, { calls: 0, scenario: 'comp' })
  const big = '背景资料第X段：'.repeat(4500)
  scenarios.comp = { next(_st, _j, res) { sse(res, [dChunk('收到，资料已读。'), stopChunk()]) } }
  await chat(conv, big)
  const summariesBefore = mockLog.filter((m) => m.kind === 'summary').length
  const ev2 = await chat(conv, big + '（补充第二批）')
  const compacting = ev2.find((e) => e.status === 'compacting' || e.status === 'compacted')
  const summaryCalls = mockLog.filter((m) => m.kind === 'summary').length - summariesBefore
  check('S2 压缩：第二轮触发自动压缩', !!compacting, compacting ? compacting.status : 'no event')
  check('S2 压缩：走了 LLM 摘要', summaryCalls >= 1, `summary calls=${summaryCalls}`)
  check('S2 压缩：第二轮正常完成', okEnd(ev2), JSON.stringify(ev2.filter((e) => e.error)))
}

async function sRetry5xx() {
  const conv = 's3-5xx'
  convState.set(conv, { calls: 0, scenario: 'r5' })
  let failed = false
  scenarios.r5 = {
    next(_st, _j, res) {
      if (!failed) { failed = true; res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"boom"}}'); return }
      sse(res, [dChunk('5xx 后恢复成功'), stopChunk()])
    },
  }
  const ev = await chat(conv, '重试测试')
  const texts = ev.filter((e) => e.delta).map((e) => e.delta).join('')
  const calls = mockLog.filter((m) => m.conv === conv && m.kind === 'chat').length
  check('S3 5xx：首次失败后自动重试成功', okEnd(ev) && texts.includes('恢复成功'), `calls=${calls}`)
  check('S3 5xx：总调用次数=2', calls === 2, `calls=${calls}`)
}

async function sStall() {
  const conv = 's4-stall'
  convState.set(conv, { calls: 0, scenario: 'stall' })
  let stalled = false
  scenarios.stall = {
    next(_st, _j, res) {
      if (!stalled) {
        stalled = true
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify(dChunk('刚开头'))}\n\n`)
        return
      }
      sse(res, [dChunk('断流后重连续完'), stopChunk()])
    },
  }
  const t0 = Date.now()
  const ev = await chat(conv, '断流测试')
  const texts = ev.filter((e) => e.delta).map((e) => e.delta).join('')
  const calls = mockLog.filter((m) => m.conv === conv && m.kind === 'chat').length
  check('S4 断流：空闲超时后自动恢复', okEnd(ev) && texts.includes('重连续完'), `calls=${calls}, ${Date.now() - t0}ms`)
  check('S4 断流：调用次数=2', calls === 2, `calls=${calls}`)
}

async function sEmpty() {
  const conv = 's5-empty'
  convState.set(conv, { calls: 0, scenario: 'empty' })
  let emptied = false
  scenarios.empty = {
    next(_st, _j, res) {
      if (!emptied) { emptied = true; sse(res, [stopChunk('stop')]); return }
      sse(res, [dChunk('空回复后重答成功'), stopChunk()])
    },
  }
  const ev = await chat(conv, '空回复测试')
  const texts = ev.filter((e) => e.delta).map((e) => e.delta).join('')
  check('S5 空回复：自动重发后出正文', okEnd(ev) && texts.includes('重答成功'), texts.slice(-30))
}

async function sToolLoop() {
  const conv = 's6-loop'
  convState.set(conv, { calls: 0, scenario: 'loop' })
  scenarios.loop = {
    next(st, j, res) {
      const toolResults = j.messages.filter((m) => m.role === 'tool').length
      if (toolResults >= 5) { sse(res, [dChunk('重复读被护栏拦住，改弦更张完成'), stopChunk()]); return }
      sse(res, [tcChunk('c' + toolResults, 'ws_read_file', { path: 'a.txt' }), stopChunk('tool_calls')])
    },
  }
  const ev = await chat(conv, '循环测试')
  const texts = ev.filter((e) => e.delta).map((e) => e.delta).join('')
  const skips = ev.filter((e) => e.tool && /跳过|短路|已读过/.test(e.tool.summary || ''))
  check('S6 工具循环：不死循环，正常收尾', okEnd(ev) && texts.includes('改弦更张'), texts.slice(-30))
  check('S6 工具循环：重复读被短路拦截', skips.length >= 2, `skip events=${skips.length}`)
  check('S6 工具循环：总工具调用有界', mockLog.filter((m) => m.conv === conv && m.kind === 'chat').length <= 12, '')
}

async function sParallel() {
  const conv = 's7-parallel'
  convState.set(conv, { calls: 0, scenario: 'par' })
  scenarios.par = {
    next(_st, j, res) {
      const lastRole = j.messages[j.messages.length - 1]?.role
      if (lastRole === 'tool') { sse(res, [dChunk('三个文件都读完了'), stopChunk()]); return }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [
        { index: 0, id: 'p1', function: { name: 'ws_read_file', arguments: '{"path":"a.txt"}' } },
        { index: 1, id: 'p2', function: { name: 'ws_read_file', arguments: '{"path":"sub/c.txt"}' } },
        { index: 2, id: 'p3', function: { name: 'ws_grep', arguments: '{"pattern":"foo"}' } },
      ] }, finish_reason: null }] })}\n\n`)
      setTimeout(() => { res.write(`data: ${JSON.stringify(stopChunk('tool_calls'))}\n\n`); res.write('data: [DONE]\n\n'); res.end() }, 10)
    },
  }
  const ev = await chat(conv, '并行读')
  const tools = ev.filter((e) => e.tool)
  check('S7 并行：一轮 3 个只读工具全部执行', tools.length === 3, `tools=${tools.length}`)
  check('S7 并行：正常完成', okEnd(ev), JSON.stringify(ev.filter((e) => e.error)))
}

async function sCancel() {
  const conv = 's8-cancel'
  convState.set(conv, { calls: 0, scenario: 'cancel' })
  let n = 0
  scenarios.cancel = {
    next(_st, j, res) {
      const lastRole = j.messages[j.messages.length - 1]?.role
      if (lastRole === 'tool') { sse(res, [tcChunk('k', 'ws_read_file', { path: 'sub/c.txt' }), stopChunk('tool_calls')], { gapMs: 150 }); return }
      n++
      sse(res, [tcChunk('g' + n, 'ws_grep', { pattern: 'p' + n }), stopChunk('tool_calls')], { gapMs: 150 })
    },
  }
  const ac = new AbortController()
  const before = mockLog.filter((m) => m.conv === conv && m.kind === 'chat').length
  const p = chat(conv, '长任务马上取消', { signal: ac.signal }).catch(() => ({ aborted: 1 }))
  await until(1200)
  ac.abort()
  await fetch(`http://127.0.0.1:${SPORT}/api/chat/cancel`, { method: 'POST', headers: H, body: JSON.stringify({ conv_id: conv }) })
  await until(1000)
  const after = mockLog.filter((m) => m.conv === conv && m.kind === 'chat').length
  await p
  await until(400)
  const after2 = mockLog.filter((m) => m.conv === conv && m.kind === 'chat').length
  check('S8 取消：abort 后 mock 调用停止增长', after2 <= after + 1, `before=${before} after=${after} after2=${after2}`)
}

async function sPostCompact() {
  const conv = 's9-post'
  convState.set(conv, { calls: 0, scenario: 'post' })
  const big = '背景资料第X段：'.repeat(4500)
  const longAnswer = '整理结果第Y节：'.repeat(5200)
  scenarios.post = {
    next(_st, j, res) {
      const lastUser = [...j.messages].reverse().find((m) => m.role === 'user')
      if (String(lastUser?.content || '').includes('长文')) { sse(res, [dChunk(longAnswer), stopChunk()]); return }
      sse(res, [dChunk('收到。'), stopChunk()])
    },
  }
  const summaries = () => mockLog.filter((m) => m.kind === 'summary')
  const sBase = summaries().length
  await chat(conv, big)
  check('S9 回合1：未触发压缩', summaries().length === sBase, `summary=${summaries().length - sBase}`)
  await chat(conv, '给我整理成长文')
  await until(1600)
  const sAfter2 = summaries().length
  check('S9 回合末：回答交付后后台预生成摘要', sAfter2 === sBase + 1, `summary=${sAfter2 - sBase}`)
  check('S9 摘要模型：summary_model 生效（mock-small）', summaries().slice(sBase)[0]?.model === 'mock-small', summaries().slice(sBase)[0]?.model)
  const ev3 = await chat(conv, '基于这些给我结论')
  await until(300)
  check('S9 下一轮：复用预生成摘要，零等待零新调用', okEnd(ev3) && summaries().length === sBase + 1, `summary=${summaries().length - sBase}`)
}

/* ---------------- 主流程 ---------------- */
async function main() {
  mkdirSync(join(PROJ, 'sub'), { recursive: true })
  mkdirSync(join(PROJ, 'out'), { recursive: true })
  writeFileSync(join(PROJ, 'a.txt'), 'foo bar\n'.repeat(50))
  writeFileSync(join(PROJ, 'sub', 'c.txt'), 'baz foo\n'.repeat(30))
  writeFileSync(join(DATA, 'config.json'), JSON.stringify({
    providers: [{ id: 'mock', name: 'mock', base_url: `http://127.0.0.1:${MPORT}/v1`, api_key: 'sk-test', models: ['mock-model', 'mock-small'] }],
    active: { provider: 'mock' },
    model: 'mock-model',
    summary_model: 'mock-small',
    perm_mode: 'bypass',
    access_token: 'stress-token',
  }))

  await new Promise((r) => mock.listen(MPORT, r))
  const { startServer } = await import('./src/index.ts')
  const srv = await startServer({ port: 0, dataDir: DATA, host: '127.0.0.1' })
  SPORT = srv.port
  console.log(`\n== 压测服务 127.0.0.1:${SPORT}（mock 模型 127.0.0.1:${MPORT}）==`)

  await fetch(`http://127.0.0.1:${SPORT}/api/sync`, { method: 'POST', headers: H, body: '{}' }).catch(() => {})
  let dbReady = false
  for (let i = 0; i < 20 && !dbReady; i++) {
    try {
      const db = new Database(join(DATA, 'sessions.db'))
      db.prepare('INSERT INTO workspaces(id, path, name, ts) VALUES(?,?,?,?)').run('ws1', PROJ, 'stress-proj', 0)
      db.close()
      dbReady = true
    } catch { await until(300) }
  }
  if (!dbReady) { console.error('workspaces 表插入失败'); process.exit(2) }

  const t0 = Date.now()
  for (const [name, fn] of [
    ['S1 长任务多轮工具', sLongTask],
    ['S2 上下文自动压缩', sCompact],
    ['S3 5xx 重试', sRetry5xx],
    ['S4 断流恢复', sStall],
    ['S5 空回复重试', sEmpty],
    ['S6 重复工具循环', sToolLoop],
    ['S7 并行只读', sParallel],
    ['S8 中途取消', sCancel],
    ['S9 回合末压缩 + 摘要小模型', sPostCompact],
  ]) {
    try { await fn() } catch (e) { check(name + '：异常', false, String(e?.message || e)) }
  }
  const pass = results.filter((r) => r.ok).length
  console.log(`\n== 压测结果：${pass}/${results.length} 通过，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s ==`)
  await new Promise((r) => mock.close(r))
  await srv.close()
  await until(250)
  process.exit(pass === results.length ? 0 : 1)
}
main()
