// 流式看门狗 / 高思考空回复续答 / Prompt Cache 参数兼容 回归测试。
// 起一个本地模拟 OpenAI 上游，不连真实模型、不烧 token。
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')

process.env.AIVOICE_STREAM_IDLE_MS = '1200'
const { startServer } = await import('./src/index.ts')
import { extractPartialJsonString, buildToolPrepInfo } from './src/lib/agent/toolPrep.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sseChunk = (delta, finish = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const usageChunk = (prompt = 100, completion = 10) =>
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } })}\n\n`

let mode = 'stall'
const requests = []

const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  requests.push({ mode, body })
  if (mode === 'flaky-500') {
    const n = requests.filter((r) => r.mode === 'flaky-500').length
    if (n <= 2) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Hosted_vllmException: Cannot connect to host' } }))
      return
    }
  }
  if (mode === 'strict-cache' && body.prompt_cache_key) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: "Unknown parameter: 'prompt_cache_key'. extra fields not permitted" } }))
    return
  }
  if (mode === 'reason-400-strip' && (body.messages || []).some((m) => m && 'reasoning_content' in m)) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: "Unknown parameter: 'reasoning_content' in messages" } }))
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })

  if (mode === 'stall') {
    if (requests.filter((r) => r.mode === 'stall').length === 1) {
      res.write(sseChunk({ reasoning_content: '正在思考…' }))
      await sleep(3500) // 模拟中转站拿到响应头后卡死
      res.end()
      return
    }
    res.write(sseChunk({ content: '断流恢复成功' }, 'stop'))
    res.write(usageChunk())
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (mode === 'empty-length') {
    const n = requests.filter((r) => r.mode === 'empty-length').length
    if (n === 1) {
      res.write(sseChunk({ reasoning_content: '很长的推理，烧光了输出额度' }))
      res.write(sseChunk({}, 'length'))
      res.write(usageChunk(200, 16000))
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.write(sseChunk({ content: '降档后的最终结论' }, 'stop'))
    res.write(usageChunk(200, 12))
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (mode === 'empty-twice') {
    const n = requests.filter((r) => r.mode === 'empty-twice').length
    if (n <= 2) {
      res.write(sseChunk({ reasoning_content: '第' + n + '轮超长思考烧光输出额度' }))
      res.write(sseChunk({}, 'length'))
      res.write(usageChunk(200, 16000))
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.write(sseChunk({ content: '关思考后直接交付代码' }, 'stop'))
    res.write(usageChunk(200, 5000))
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (mode === 'eof-no-finish') {
    const n = requests.filter((r) => r.mode === 'eof-no-finish').length
    if (n === 1) {
      res.write(sseChunk({ reasoning_content: '网关中途断开只吐了思考没有结束标记' }))
      res.end()
      return
    }
    res.write(sseChunk({ content: '提前EOF重试后恢复成功' }, 'stop'))
    res.write(usageChunk(200, 30))
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (mode === 'reason-preserve') {
    const isDp = String(body.model || '').startsWith('deepseek')
    const n = requests.filter((r) => r.mode === 'reason-preserve' && r.body.model === body.model).length
    if (n === 1) {
      res.write(sseChunk({ reasoning_content: '先确定金字塔石块比例与光影基调' }))
      res.write(sseChunk({ content: '', tool_calls: [{ index: 0, id: isDp ? 'call_dp1' : 'call_ndp1', type: 'function', function: { name: 'ws_list_dir', arguments: '{}' } }] }, 'tool_calls'))
    } else {
      res.write(sseChunk({ content: isDp ? 'DeepSeek沿用思考链完成' : '普通模型完成' }, 'stop'))
    }
    res.write(usageChunk(120, 20))
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (mode === 'reason-400-strip') {
    const n = requests.filter((r) => r.mode === 'reason-400-strip' && !r.body.messages.some((m) => m && 'reasoning_content' in m)).length
    if (n === 1) {
      res.write(sseChunk({ reasoning_content: '第一轮思路' }))
      res.write(sseChunk({ content: '', tool_calls: [{ index: 0, id: 'call_r4', type: 'function', function: { name: 'ws_list_dir', arguments: '{}' } }] }, 'tool_calls'))
    } else {
      res.write(sseChunk({ content: '剥离思考链字段后成功' }, 'stop'))
    }
    res.write(usageChunk(120, 20))
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (mode === 'tool-prep-stream') {
    const n = requests.filter((r) => r.mode === 'tool-prep-stream').length
    if (n === 1) {
      res.write(sseChunk({ content: '我来先写金字塔骨架。' }))
      res.write(sseChunk({ tool_calls: [{ index: 0, id: 'call_tp1', type: 'function', function: { name: 'ws_write_file', arguments: '{"path":"pyramid/' } }] }))
      await sleep(460)
      res.write(sseChunk({ tool_calls: [{ index: 0, function: { arguments: 'index.html","content":"line1\\nline2\\n' } }] }))
      await sleep(460)
      res.write(sseChunk({ tool_calls: [{ index: 0, function: { arguments: 'line3"}' } }] }, 'tool_calls'))
      res.write(usageChunk(100, 200))
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.write(sseChunk({ content: '写完并已验证的最终结论' }, 'stop'))
    res.write(usageChunk(120, 20))
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (mode === 'strict-cache') {
    res.write(sseChunk({ content: '剥离缓存参数后成功' }, 'stop'))
    res.write(usageChunk())
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (mode === 'verify-gate') {
    const n = requests.filter((r) => r.mode === 'verify-gate').length
    if (n === 1) {
      res.write(sseChunk({ tool_calls: [{ index: 0, id: 'call_w1', type: 'function', function: { name: 'ws_write_file', arguments: JSON.stringify({ path: 'hello.js', content: 'const x = 1;\n' }) } }] }, 'tool_calls'))
    } else if (n === 2) {
      // 模型想不跑验证直接交差 → 应被 verify_nudge 拦截
      res.write(sseChunk({ content: '已经改好了' }, 'stop'))
    } else if (n === 3) {
      res.write(sseChunk({ tool_calls: [{ index: 0, id: 'call_c1', type: 'function', function: { name: 'ws_run_command', arguments: JSON.stringify({ command: 'node --check hello.js' }) } }] }, 'tool_calls'))
    } else {
      res.write(sseChunk({ content: '语法检查通过，已完成' }, 'stop'))
    }
    res.write(usageChunk())
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (mode === 'flaky-500') {
    res.write(sseChunk({ content: '500重试后成功' }, 'stop'))
    res.write(usageChunk())
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (mode === 'resume-turn' || mode === 'crash-resume') {
    res.write(sseChunk({ content: mode === 'crash-resume' ? '重启后续跑完成' : '已从中断点继续完成' }, 'stop'))
    res.write(usageChunk())
    res.write('data: [DONE]\n\n')
    res.end()
  }
})

async function runChat(base, H, convId, extra = {}) {
  const res = await fetch(`${base}/api/chat/start`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ conv_id: convId, messages: [{ role: 'user', content: '测试一下' }], thinking: 'high', ...extra }),
  })
  const text = await res.text()
  const events = []
  for (const block of text.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    try { events.push(JSON.parse(line.slice(5).trim())) } catch { /* ignore */ }
  }
  return events
}

async function main() {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const root = mkdtempSync(join(tmpdir(), 'aivoice-guard-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-guard-ws-'))
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    access_token: 'guardtoken', model: 'mock-reasoner', perm_mode: 'full',
    providers: [{ id: 'mock1', name: 'MockRelay', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models: ['mock-reasoner', 'deepseek-mock-reasoner'] }],
    routing: { model_locked: true },
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))
  const db = new Database(join(root, 'sessions.db'))
  db.exec('CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, path TEXT, name TEXT, ts REAL)')
  db.prepare('INSERT OR REPLACE INTO workspaces(id, path, name, ts) VALUES(?,?,?,?)').run('ws1', wsDir, 'guard-ws', Date.now() / 1000)
  db.close()
  const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'guardtoken', 'Content-Type': 'application/json' }

  try {
    console.log('\n== 流式中途卡死看门狗 ==')
    mode = 'stall'
    requests.length = 0
    let evs = await runChat(base, H, 'conv_stall')
    check('卡死时发出 stream_stalled', evs.some((e) => e.status === 'stream_stalled'), JSON.stringify(evs.map((e) => e.status || e.delta || e.error)))
    check('自动重试后拿到正常正文', evs.some((e) => e.delta === '断流恢复成功'), JSON.stringify(evs))
    check('无致命 error', !evs.some((e) => e.error), JSON.stringify(evs.find((e) => e.error)))

    console.log('\n== 高思考烧光额度空回复续答 ==')
    mode = 'empty-length'
    requests.length = 0
    evs = await runChat(base, H, 'conv_empty')
    const emptyCalls = requests.filter((r) => r.mode === 'empty-length')
    check('首轮空回复触发 empty_reply_retry', evs.some((e) => e.status === 'empty_reply_retry'), JSON.stringify(evs.map((e) => e.status)))
    check('空正文(length)先保持 high 原档并抬高 max_tokens 续答（不再直接降 low）',
      emptyCalls.length === 2 && emptyCalls[1].body.reasoning_effort === 'high'
      && Number(emptyCalls[1].body.max_tokens || 0) > Number(emptyCalls[0].body.max_tokens || 0),
      JSON.stringify(emptyCalls.map((c) => ({ effort: c.body.reasoning_effort, max_tokens: c.body.max_tokens }))))
    check('续答产出最终结论', evs.some((e) => e.delta === '降档后的最终结论'), JSON.stringify(evs))

    console.log('\n== 连续两次思考烧光额度后关思考(off)兜底 ==')
    mode = 'empty-twice'
    requests.length = 0
    evs = await runChat(base, H, 'conv_empty_twice')
    const twiceCalls = requests.filter((r) => r.mode === 'empty-twice')
    const hasAdjacentUser = (msgs) => msgs.some((m, i) => i > 0 && m.role === 'user' && msgs[i - 1].role === 'user')
    check('两次 high 仍空后第 3 次切 reasoning_effort=none 直接产出正文',
      twiceCalls.length === 3 && twiceCalls[0].body.reasoning_effort === 'high' && twiceCalls[1].body.reasoning_effort === 'high' && twiceCalls[2].body.reasoning_effort === 'none'
      && evs.some((e) => e.delta === '关思考后直接交付代码') && !evs.some((e) => e.error),
      JSON.stringify({ efforts: twiceCalls.map((c) => c.body.reasoning_effort), err: evs.find((e) => e.error)?.error }))
    check('三次请求 messages 均无连续相邻 user（角色交替未被破坏）',
      twiceCalls.every((c) => !hasAdjacentUser(c.body.messages)),
      JSON.stringify(twiceCalls.map((c) => c.body.messages.map((m) => m.role))))

    console.log('\n== 只吐思考无 finish_reason 的提前 EOF 识别为断流重试 ==')
    mode = 'eof-no-finish'
    requests.length = 0
    evs = await runChat(base, H, 'conv_eof_no_finish')
    check('提前 EOF 不走进 empty_body，按断流自动重试并拿到正文',
      requests.filter((r) => r.mode === 'eof-no-finish').length === 2
      && evs.some((e) => e.status === 'stream_stalled' && e.reason === 'stream_eof_no_finish')
      && evs.some((e) => e.delta === '提前EOF重试后恢复成功') && !evs.some((e) => e.error),
      JSON.stringify({ calls: requests.length, statuses: evs.map((e) => e.status || e.error || (e.delta ? `d:${String(e.delta).slice(0, 10)}` : '')) }))

    console.log('\n== DeepSeek Preserved Thinking 思考链跨轮回传 ==')
    mode = 'reason-preserve'
    requests.length = 0
    evs = await runChat(base, H, 'conv_reason_dp', { model: 'deepseek-mock-reasoner', ws_id: 'ws1', tools: true })
    const dpCalls = requests.filter((r) => r.mode === 'reason-preserve' && r.body.model === 'deepseek-mock-reasoner')
    const dpAsst = dpCalls[1]?.body?.messages?.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
    check('DeepSeek 第 2 轮回传上一轮 reasoning_content',
      dpCalls.length === 2 && dpAsst?.reasoning_content === '先确定金字塔石块比例与光影基调'
      && evs.some((e) => e.delta === 'DeepSeek沿用思考链完成') && !evs.some((e) => e.error),
      JSON.stringify({ calls: dpCalls.length, dpAsst, err: evs.find((e) => e.error)?.error }))

    evs = await runChat(base, H, 'conv_reason_ndp', { model: 'mock-reasoner', ws_id: 'ws1', tools: true })
    const ndpCalls = requests.filter((r) => r.mode === 'reason-preserve' && r.body.model === 'mock-reasoner')
    const ndpAsst = ndpCalls[1]?.body?.messages?.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
    check('非 DeepSeek 模型不附带 reasoning_content',
      ndpCalls.length === 2 && ndpAsst && !('reasoning_content' in ndpAsst) && evs.some((e) => e.delta === '普通模型完成'),
      JSON.stringify({ calls: ndpCalls.length, keys: ndpAsst ? Object.keys(ndpAsst) : null }))

    console.log('\n== 严格网关拒绝 reasoning_content 时 400 自动剥离 ==')
    mode = 'reason-400-strip'
    requests.length = 0
    evs = await runChat(base, H, 'conv_reason_400', { model: 'deepseek-mock-reasoner', ws_id: 'ws1', tools: true })
    const stripCalls = requests.filter((r) => r.mode === 'reason-400-strip')
    check('400 报 unknown reasoning_content 后剥离该字段重试成功、不误改思考编码',
      stripCalls.length === 3 && evs.some((e) => e.delta === '剥离思考链字段后成功') && !evs.some((e) => e.error),
      JSON.stringify({ calls: stripCalls.length, statuses: evs.map((e) => e.status || e.error) }))

    console.log('\n== tool_prep 实时写入参数流与过渡句即时归档 ==')
    const ep1 = buildToolPrepInfo('ws_edit_file', '{"path":"a.js","edits":[{"old":"const a = 1\\nconst b = 2","new":"const a = 3"},{"old":"let c = 4')
    const ep2 = buildToolPrepInfo('ws_edit_file', '{"path":"a.js","edits":[{"old":"const a = 1\\nconst b = 2","new":"const a = 3"},{"old":"let c = 4","new":"let c = 5\\nlet d = 6')
    check('部分 JSON 字符串字段解析（转义/未闭合 Unicode/末尾反斜杠）',
      extractPartialJsonString('{"path":"pyramid/index.html","content":"a\\"b\\n第二行', 'content') === 'a"b\n第二行'
      && extractPartialJsonString('{"content":"abc\\u00', 'content') === 'abc'
      && extractPartialJsonString('{"content":"abc\\', 'content') === 'abc'
      && buildToolPrepInfo('ws_write_file', '{"path":"p.html","content":"x\\ny"}')?.lines === 2)
    check('ws_edit_file 多段替换预览跟随当前正在流的字段（流第二处 old 时不再卡在第一处 new）',
      ep1?.field === 'old' && ep1?.editIndex === 2 && ep1?.tail === 'let c = 4'
      && ep2?.field === 'new' && ep2?.editIndex === 2 && ep2?.lines === 2 && ep2?.tail.includes('let d = 6'),
      JSON.stringify({ ep1, ep2 }))
    mode = 'tool-prep-stream'
    requests.length = 0
    evs = await runChat(base, H, 'conv_tool_prep', { ws_id: 'ws1', tools: true })
    const preps = evs.filter((e) => e.status === 'tool_prep')
    const comms = evs.filter((e) => e.status === 'commentary')
    const prepIdx = evs.findIndex((e) => e.status === 'tool_prep')
    const toolIdx = evs.findIndex((e) => e.tool)
    check('大文件参数生成期间在 tool 事件前下发 tool_prep（含路径与行数）',
      preps.length >= 2 && preps.some((p) => p.path === 'pyramid/index.html' && String(p.tail || '').includes('line2'))
      && prepIdx > -1 && toolIdx > prepIdx,
      JSON.stringify({ preps: preps.length, prepIdx, toolIdx }))
    check('工具参数开始流出即把过渡句归档 commentary 一次（不重复、最终正文只留结论）',
      comms.length === 1 && comms[0].text === '我来先写金字塔骨架。'
      && evs.some((e) => e.delta === '写完并已验证的最终结论') && !evs.some((e) => e.error),
      JSON.stringify({ comms: comms.map((c) => c.text) }))

    console.log('\n== Prompt Cache 键与严格中转站兼容 ==')
    mode = 'strict-cache'
    requests.length = 0
    evs = await runChat(base, H, 'conv_cache')
    check('OpenAI 兼容上游自动带会话缓存键（含模型维度）', String(requests[0]?.body?.prompt_cache_key || '').startsWith('aivoice-conv_cache-'), JSON.stringify(requests[0]?.body?.prompt_cache_key))
    check('400 拒绝缓存参数后自动剥离重试', evs.some((e) => e.status === 'cache_param_stripped') && evs.some((e) => e.delta === '剥离缓存参数后成功'), JSON.stringify(evs))

    console.log('\n== 改完未验证拦截（Codex 式验证闭环） ==')
    mode = 'verify-gate'
    requests.length = 0
    evs = await runChat(base, H, 'conv_verify', { ws_id: 'ws1', tools: true })
    check('未验证直接收尾被 verify_nudge 拦截', evs.some((e) => e.status === 'verify_nudge'), JSON.stringify(evs.map((e) => e.status || e.delta || e.error)))
    check('自动执行 node --check 验证后交付', evs.some((e) => e.delta === '语法检查通过，已完成') && requests.length === 4, JSON.stringify(evs))

    console.log('\n== 中断后发「1」自动注入断点上下文 ==')
    mode = 'resume-turn'
    requests.length = 0
    const res = await fetch(`${base}/api/chat/start`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        conv_id: 'conv_resume',
        messages: [
          { role: 'user', content: '给项目加登录' },
          { role: 'assistant', content: '', interrupted: 'stopped', activity: [{ kind: '修改', label: '写入 login.ts', added: 20, removed: 0, ok: true }] },
          { role: 'user', content: '1' },
        ],
      }),
    })
    const resumeText = await res.text()
    const sentMsgs = requests[0]?.body?.messages || []
    const tailUser = sentMsgs[sentMsgs.length - 1]?.content || ''
    check('空正文中断助手转为英文协议占位符不丢历史', sentMsgs.some((m) => m.role === 'assistant' && String(m.content).includes('system placeholder')))
    check('最后一条用户消息带 <turn_interrupted> 与已完成工具', tailUser.includes('<turn_interrupted>') && tailUser.includes('login.ts') && tailUser.includes('给项目加登录'), tailUser)
    check('断点续跑正常出正文', resumeText.includes('已从中断点继续完成'))

    console.log('\n== 上游 5xx 瞬时故障自动重试 ==')
    mode = 'flaky-500'
    requests.length = 0
    evs = await runChat(base, H, 'conv_500')
    check('单轮连续两次 500 后退避重试第 3 次成功', evs.filter((e) => e.status === 'retry_5xx').length === 2 && evs.some((e) => e.delta === '500重试后成功') && requests.length === 3, JSON.stringify(evs))

    console.log('\n== 进程重启后从 SQLite 断点拉起续跑 ==')
    mode = 'crash-resume'
    requests.length = 0
    const { SessionStore } = await import('./src/store.ts')
    const st = new SessionStore(root)
    st.turnCheckpointSave('crashed-task-1', 'conv_crash', 'running', { conv_id: 'conv_crash', messages: [{ role: 'user', content: '继续编译' }], tools: true, ws_id: 'ws1' }, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '继续编译' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'ws_write_file', arguments: '{}' } }] },
      ],
      toolRounds: 2, modifiedFiles: ['a.ts'], lastWriteRound: 1, lastVerifyRound: -1, usageTotal: { prompt: 500, completion: 40, cached: 0 },
    })
    st.close()
    const r2 = await fetch(`${base}/api/chat/stream/crashed-task-1?from=0`, { headers: H })
    const crashText = await r2.text()
    const sentCrash = requests[0]?.body?.messages || []
    check('内存无任务时从 SQLite 断点恢复', crashText.includes('resumed_after_restart') && crashText.includes('重启后续跑完成'), crashText.slice(0, 300))
    check('恢复时自动修补悬空 tool_call 且带进度状态', sentCrash.some((m) => m.role === 'tool' && m.tool_call_id === 'call_x' && String(m.content).includes('应用重启')) && requests[0]?.body?.messages?.length >= 4, JSON.stringify(sentCrash))
    const stAfter = new SessionStore(root)
    check('正常收尾后断点已清理', stAfter.turnCheckpointGet('crashed-task-1') === null)
    stAfter.close()
  } finally {
    await srv.close()
    upstream.close()
    await sleep(150)
    try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows SQLite 句柄延迟释放 */ }
    try { rmSync(wsDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => process.exit(fail ? 1 : 0), 100)
}
main().catch((e) => { console.error(e); process.exit(2) })
