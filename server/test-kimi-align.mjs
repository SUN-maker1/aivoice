// Kimi Code 长链路稳定性对齐离线测试：wire.jsonl 事件溯源 / 工具幂等 / 显式 TurnPhase 状态机 /
// Kimi 五类摘要与 [1,0.7,0.5,0.35] 收缩重试 / 真实 prompt_tokens 轮内压缩 + Goal anchor + 轮内存档 ws_recall /
// 「没额度就停止」（压缩摘要额度耗尽整轮即停）/ 通用 ToolLoopGuard + NoGainGuard。
// 全部本地 127.0.0.1 mock 模型与系统临时目录，零外部 API、零键鼠。
import http from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0
let fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ` -- ${String(detail).slice(0, 500)}` : ''}`) }
}

function toolChunk(id, name, args, promptTokens = 1000) {
  return [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: promptTokens, completion_tokens: 20 } },
  ]
}
function textChunk(text, promptTokens = 1000) {
  return [
    { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: 30 } },
  ]
}
const sse = (arr) => arr.map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n'

const GOOD_SUMMARY = [
  '【最新意图】继续完成用户本轮读取并总结大文件的原始目标，保持原定范围与约束。',
  '【生效约束】已决：只读分析，不改源文件；未决：是否需要导出报告文件仍待用户确认。',
  '【高保真记录】已执行工具读取文件 big.txt；精确路径 src/big.txt；前段关键命令与退出码记录保留，原始输出已归档至本地行号存档可用 ws_recall 取回。',
  '【未知缺口】大文件后段尚未逐行复核，具体行号引用标注为未确认，下一步需要以保留的最近完整读取结果与存档核实为准。',
  '【前进计划】1. 基于保留的最近完整读取结果整理结论；2. 如需精确片段用 ws_recall(scope=turn) 按行号取回；3. 给出最终总结交付。',
].join('\n')

const calls = { mainKimi: 0, sumKimi: 0, sumKimiLens: [], dup: 0, qSumMain: 0, qSum: 0, loopMain: 0, qMidMain: 0, qMidSum: 0 }
const bgMessages = (goal) => [
  { role: 'user', content: 'bg-u1 ' + 'x'.repeat(16500) },
  { role: 'assistant', content: 'bg-a1 ' + 'y'.repeat(16500) },
  { role: 'user', content: 'bg-u2 ' + 'x'.repeat(16500) },
  { role: 'assistant', content: 'bg-a2 ' + 'y'.repeat(16500) },
  { role: 'user', content: 'bg-u3 ' + 'x'.repeat(16500) },
  { role: 'assistant', content: 'bg-a3 ' + 'y'.repeat(16500) },
  { role: 'user', content: goal },
]

const upstream = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const sys0 = String(msgs[0]?.content || '')
    const isSummary = msgs[0]?.role === 'system' && sys0.includes('会话交接压缩器')
    const lastUser = [...msgs].reverse().find((m) => m?.role === 'user')
    const lastUserText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '')

    if (isSummary) {
      const allTxt = JSON.stringify(msgs)
      if (allTxt.includes('轮内摘要额度目标')) {
        calls.qMidSum++
        res.writeHead(429, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'insufficient_quota 余额不足' } }))
        return
      }
      if (allTxt.includes('摘要额度测试目标')) {
        calls.qSum++
        res.writeHead(429, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'insufficient_quota 余额不足' } }))
        return
      }
      calls.sumKimi++
      calls.sumKimiLens.push(JSON.stringify(msgs).length)
      if (calls.sumKimi === 1) {
        // 第一次故意给过短敷衍摘要 → 触发 short 分类与收缩重试
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '已读完。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 5 } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: GOOD_SUMMARY }, finish_reason: 'stop' }], usage: { prompt_tokens: 2000, completion_tokens: 200 } }))
      return
    }

    if (body.model === 'm-quota-mid') {
      calls.qMidMain++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(sse(toolChunk('qmid_call_' + calls.qMidMain, 'ws_read_file', { path: 'big.txt' }, 110000)))
      return
    }

    if (body.model === 'm-dup') {
      calls.dup++
      // 第 1、2 次为第 1 轮对话；第 3、4 次为第 2 轮对话（重放同一个 tool_call_id）
      if (calls.dup === 1 || calls.dup === 3) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(sse(toolChunk('call_fixed_dup_1', 'ws_run_command', { command: 'node -e "require(\'fs\').appendFileSync(\'count.txt\', \'run\\n\')"' }, 800)))
      } else {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(sse(textChunk(calls.dup === 2 ? '第一轮完成' : '第二轮完成', 800)))
      }
      return
    }

    if (body.model === 'm-quota-sum') {
      calls.qSumMain++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(sse(toolChunk('qsum_call_' + calls.qSumMain, 'ws_read_file', { path: 'big.txt' }, 110000)))
      return
    }

    if (body.model === 'm-loop') {
      calls.loopMain++
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (calls.loopMain <= 8) {
        const id = 'loop_call_' + calls.loopMain
        res.end(sse(toolChunk(id, 'ws_read_file', { path: 'small.txt' }, 500)))
      } else {
        res.end(sse(textChunk('已停止重复读取并汇报', 500)))
      }
      return
    }

    // m-kimi 默认：第 1 次主调用发工具读大文件并上报高 prompt_tokens 触发轮内压缩，第 2 次收尾正文
    calls.mainKimi++
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (calls.mainKimi === 1) res.end(sse(toolChunk('kimi_tool_1', 'ws_read_file', { path: 'big.txt' }, 110000)))
    else res.end(sse(textChunk('压缩后收尾完成', 5000)))
  })
})

async function runSseChat(base, H, payload) {
  const r = await fetch(`${base}/api/chat/start`, {
    method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  const text = await r.text()
  const evs = []
  for (const block of text.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line || line.includes('[DONE]')) continue
    try { evs.push(JSON.parse(line.slice(5).trim())) } catch { /* ignore */ }
  }
  return evs
}

async function main() {
  // —— 1. 纯模块单测 ——
  const { TurnPhaseMachine } = await import('./src/lib/agent/turnMachine.ts')
  const { appendWire, recordWireToolResult, lookupWireToolResult, readWireEvents, _resetWireForTest } = await import('./src/lib/agent/wireLog.ts')
  const {
    computeCompactThresholds, sliceHistoryForShrink, classifySummaryAttempt, partitionForMidTurnCompact, KIMI_COMPACT_SYSTEM_PROMPT,
  } = await import('./src/lib/agent/compactionPlan.ts')

  const tm = new TurnPhaseMachine('init', undefined, true)
  tm.transition('context'); tm.transition('llm'); tm.transition('tools'); tm.transition('llm')
  tm.transition('compacting'); tm.transition('llm'); tm.transition('verify'); tm.transition('finishing'); tm.transition('done')
  let threwIllegal = false
  try { tm.transition('llm') } catch { threwIllegal = true }
  const tm2 = new TurnPhaseMachine('init', undefined, true)
  let badEarly = false
  try { tm2.transition('tools') } catch { badEarly = true }
  check('TurnPhaseMachine：标准长链路迁移合法，非法相位跳变与终态回退抛错',
    tm.phase === 'done' && threwIllegal && badEarly)

  const wDir = mkdtempSync(join(tmpdir(), 'aivoice-wire-unit-'))
  const s1 = appendWire(wDir, 'c1', 'turn_start', { turn: 't1' })
  recordWireToolResult(wDir, 'c1', 'call_abc', { name: 'ws_write_file', ok: true, summary: '写入成功', for_model: '已写入 /tmp/a.txt 共 100 字' })
  appendWire(wDir, 'c1', 'phase', { to: 'done' })
  const evBefore = readWireEvents(wDir, 'c1')
  _resetWireForTest() // 模拟进程重启清空内存缓存
  const afterRestart = lookupWireToolResult(wDir, 'c1', 'call_abc')
  check('wire.jsonl 事件单调 seq 递增，重启清内存后仍能查到已执行工具结果（幂等依据）',
    s1 === 1 && evBefore.length === 3 && evBefore[0].seq === 1 && evBefore[1].seq === 2 && !!afterRestart && afterRestart.for_model.includes('/tmp/a.txt'))

  const th = computeCompactThresholds(128000)
  const thCustom = computeCompactThresholds(200000, { triggerRatio: 0.9, reservedTokens: 30000 })
  check('Kimi 压缩触发线公式：used + reserved >= max 与 ratio 软线取小且参数越界回默认',
    th.triggerAt === Math.min(Math.floor(128000 * 0.82), 128000 - 25600) && thCustom.triggerAt === 170000, JSON.stringify({ th, thCustom }))
  const thBig = computeCompactThresholds(1_000_000)
  const thBigCustom = computeCompactThresholds(1_000_000, { maxTriggerTokens: 500_000 })
  check('上游自报 1M 上下文时默认压缩触发线封顶 24 万，显式 maxTriggerTokens 可覆盖且小窗口不变',
    thBig.triggerAt === 240_000 && thBigCustom.triggerAt === 500_000 && th.triggerAt === 102_400, JSON.stringify({ thBig, thBigCustom }))

  check('摘要质量分类：额度 / 截断(length) / 过短 / HTTP / 正常 分类准确',
    classifySummaryAttempt({ status: 429, error: 'insufficient_quota', inputChars: 1000 }).kind === 'quota'
    && classifySummaryAttempt({ status: 200, text: '【最新意图】部分'.repeat(30), finishReason: 'length', inputChars: 5000 }).kind === 'truncated'
    && classifySummaryAttempt({ status: 200, text: '太短了', finishReason: 'stop', inputChars: 10000 }).kind === 'short'
    && classifySummaryAttempt({ status: 502, error: '上游返回 502', inputChars: 1000 }).kind === 'http'
    && classifySummaryAttempt({ status: 200, text: GOOD_SUMMARY, finishReason: 'stop', inputChars: 10000 }).kind === 'ok')
  check('Kimi 压缩提示词含五节与不确定诚实要求；收缩切片按尾部比例减少条数',
    KIMI_COMPACT_SYSTEM_PROMPT.includes('【最新意图】') && KIMI_COMPACT_SYSTEM_PROMPT.includes('【生效约束】') && KIMI_COMPACT_SYSTEM_PROMPT.includes('【未知缺口】') && KIMI_COMPACT_SYSTEM_PROMPT.includes('未确认')
    && sliceHistoryForShrink(Array.from({ length: 10 }, (_, i) => ({ i })), 0.5).length === 5)

  // 完整工具组切分：无孤儿 tool、无悬空 tool_calls
  const pmMsgs = [{ role: 'system', content: 'sys' }]
  for (let i = 0; i < 12; i++) {
    pmMsgs.push({ role: 'assistant', content: '', tool_calls: [{ id: `tc_${i}`, type: 'function', function: { name: 'ws_read_file', arguments: `{"path":"f${i}"}` } }] })
    pmMsgs.push({ role: 'tool', tool_call_id: `tc_${i}`, content: 'X'.repeat(3000) })
  }
  const part = partitionForMidTurnCompact(pmMsgs, { keepRecentTokens: 6000, minDropTokens: 500 }, (m) => Math.ceil(JSON.stringify(m.content || '').length / 3))
  const keptCallIds = new Set((part?.kept || []).filter((m) => m.role === 'assistant' && m.tool_calls).flatMap((m) => m.tool_calls.map((t) => t.id)))
  const keptResIds = (part?.kept || []).filter((m) => m.role === 'tool').map((m) => m.tool_call_id)
  check('轮内压缩组切分：被裁与保留两侧都无孤儿 tool / 悬空 tool_calls，保留最近完整组',
    !!part && part.droppedTokens >= 500 && part.kept[0].role !== 'tool' && keptResIds.every((id) => keptCallIds.has(id)))
  rmSync(wDir, { recursive: true, force: true })

  // —— 2. HTTP E2E ——
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const dataDir = mkdtempSync(join(tmpdir(), 'aivoice-kimi-data-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-kimi-ws-'))
  writeFileSync(join(wsDir, 'big.txt'), '重要内容段落：'.repeat(900) + '\n文件结尾标记\n')
  writeFileSync(join(wsDir, 'small.txt'), 'hello\n')

  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    access_token: 'kimitoken',
    model: 'm-kimi',
    perm_mode: 'bypass',
    max_tokens: 4096,
    providers: [{
      id: 'p1', name: 'MockK', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'k',
      models: ['m-kimi', 'm-dup', 'm-quota-sum', 'm-loop', 'm-quota-mid'],
      model_meta: {
        'm-kimi': { ctx: 128000, ctx_source: 'manual', thinking: 'off' },
        'm-dup': { ctx: 128000, thinking: 'off' },
        'm-quota-sum': { ctx: 128000, ctx_source: 'manual', thinking: 'off' },
        'm-quota-mid': { ctx: 128000, ctx_source: 'manual', thinking: 'off' },
        'm-loop': { ctx: 128000, thinking: 'off' },
      },
    }],
    routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))

  const { startServer } = await import('./src/index.ts')
  const srv = await startServer({ port: 0, dataDir, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'kimitoken' }
  try {
    const wsR = await fetch(`${base}/api/ws`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: wsDir, name: 'kimi-ws', perm: 'full' }) })
    const ws = await wsR.json()
    const wsId = ws.id
    check('Kimi 对齐测试工作区就绪', !!wsId)

    // A. wire 全链路事件 + 零非法相位迁移
    const evsA = await runSseChat(base, H, {
      conv_id: 'conv_kimi_a', model: 'm-kimi', thinking: 'off', ws_id: wsId,
      messages: bgMessages('本轮原始目标：读取并总结大文件'),
    })
    check('轮内压缩后正常交付正文（摘要首轮过短→重试成功）',
      evsA.some((e) => e.delta === '压缩后收尾完成') && !evsA.some((e) => e.error) && calls.mainKimi === 2 && calls.sumKimi === 2,
      JSON.stringify({ mainKimi: calls.mainKimi, sumKimi: calls.sumKimi, evs: evsA.filter((e) => e.error || e.status === 'compacted') }))

    const { readWireEvents: rwEvents } = await import('./src/lib/agent/wireLog.ts')
    const wireA = rwEvents(dataDir, 'conv_kimi_a', 500)
    const typesA = new Set(wireA.map((e) => e.type))
    const phaseEventsA = wireA.filter((e) => e.type === 'phase')
    const seqOk = wireA.every((e, i) => i === 0 || e.seq > wireA[i - 1].seq)
    const endEv = wireA.filter((e) => e.type === 'turn_end').pop()
    const compactEv = wireA.find((e) => e.type === 'compact' && e.mode === 'llm_summary')
    check('wire.jsonl 落齐 turn_start/phase/step_start/llm_response/tool_result/compact/turn_end 且 seq 严格递增',
      typesA.has('turn_start') && typesA.has('phase') && typesA.has('step_start') && typesA.has('llm_response') && typesA.has('tool_result') && typesA.has('compact') && typesA.has('turn_end') && seqOk,
      JSON.stringify([...typesA]))
    check('相位迁移全程零非法跳变（invalidTransitions=0），回合终态 done',
      phaseEventsA.length >= 4 && endEv?.phase === 'done' && endEv?.invalidTransitions === 0, JSON.stringify({ endEv, phases: phaseEventsA.map((p) => `${p.from}->${p.to}`) }))
    check('轮内 LLM 压缩产出 compact 事件（含存档行号区间）且第二次摘要调用因收缩切片变短',
      !!compactEv && compactEv.archiveFirst >= 1 && calls.sumKimiLens[1] < calls.sumKimiLens[0], JSON.stringify({ compactEv, lens: calls.sumKimiLens }))

    // ws_recall scope='turn' 读取轮内存档原文
    const { archiveReadLoop } = await import('./src/lib/agent/histarchive.ts')
    const { runTool } = await import('./src/tools.ts')
    const arLoop = archiveReadLoop(dataDir, 'conv_kimi_a', 1, 2)
    const recCall = await runTool('ws_recall', { index: 1, count: 2, scope: 'turn' }, { store: srv.sessions, body: { conv_id: 'conv_kimi_a' }, readState: {} })
    check('轮内被裁原文已入轮内存档，且 ws_recall(scope="turn") 成功取回',
      arLoop.total > 0 && arLoop.entries.length > 0 && recCall.ok !== false && String(recCall.for_model).includes('#1'), JSON.stringify({ total: arLoop.total, ok: recCall.ok, txt: String(recCall.for_model).slice(0, 120) }))

    // B. 工具幂等：重启清缓存后重放同一 tool_call_id 不重复执行写命令
    const evsB1 = await runSseChat(base, H, { conv_id: 'conv_dup', model: 'm-dup', thinking: 'off', ws_id: wsId, messages: [{ role: 'user', content: '执行一次计数命令' }] })
    _resetWireForTest() // 模拟进程重启（wire 文件还在磁盘）
    const evsB2 = await runSseChat(base, H, {
      conv_id: 'conv_dup', model: 'm-dup', thinking: 'off', ws_id: wsId,
      messages: [{ role: 'user', content: '执行一次计数命令' }, { role: 'assistant', content: '第一轮完成' }, { role: 'user', content: '第二轮重放同ID（测试）' }],
    })
    const counterTxt = readFileSync(join(wsDir, 'count.txt'), 'utf-8').trim().split('\n').filter(Boolean)
    const turnB1 = readWireEvents(dataDir, 'conv_dup', 500).find((e) => e.type === 'llm_response')?.turn
    const sameTurnRec = turnB1 ? lookupWireToolResult(dataDir, 'conv_dup', 'call_fixed_dup_1', turnB1) : null
    const otherTurnRec = lookupWireToolResult(dataDir, 'conv_dup', 'call_fixed_dup_1', 'brand_new_turn_id')
    check('清内存模拟重启后：同一 turn 仍能从磁盘 wire 重建幂等结果（跨轮不串）',
      !!sameTurnRec && otherTurnRec === null, JSON.stringify({ turnB1, hasSame: !!sameTurnRec, other: otherTurnRec }))
    check('新用户回合复用同一 tool_call_id 视为新调用真实执行（不再错误返回旧结果跳过副作用），两轮各执行 1 次',
      evsB1.some((e) => e.delta === '第一轮完成') && evsB2.some((e) => e.delta === '第二轮完成') && counterTxt.length === 2,
      JSON.stringify({ counterLines: counterTxt, b2Err: evsB2.filter((e) => e.error) }))

    // C1. 跨轮摘要遇额度错误：在进主模型前就停止（主模型 0 次调用）
    const evsC1 = await runSseChat(base, H, {
      conv_id: 'conv_qsum_cross', model: 'm-quota-sum', thinking: 'off', ws_id: wsId,
      messages: [
        { role: 'user', content: '摘要额度测试目标' + '背'.repeat(25000) },
        { role: 'assistant', content: '背'.repeat(25000) },
        { role: 'user', content: '摘要额度测试目标继续' },
      ],
    })
    check('跨轮压缩摘要遇额度不足直接停止本轮，主模型 0 次调用',
      calls.qSumMain === 0 && calls.qSum === 1 && evsC1.some((e) => e.error && e.error.includes('没额度就停止')),
      JSON.stringify({ qSumMain: calls.qSumMain, qSum: calls.qSum, errs: evsC1.filter((e) => e.error) }))

    // C2. 轮内压缩摘要遇额度错误：主模型只跑 1 次工具轮，随后摘要额度失败立即停，不发第 2 次主模型
    const evsC2 = await runSseChat(base, H, {
      conv_id: 'conv_qsum_mid', model: 'm-quota-mid', thinking: 'off', ws_id: wsId,
      messages: bgMessages('轮内摘要额度目标：读取大文件'),
    })
    check('轮内压缩摘要遇额度不足立即停整轮：主模型仅 1 次、摘要仅 1 次、无后续重试',
      calls.qMidMain === 1 && calls.qMidSum === 1 && evsC2.some((e) => e.error && e.error.includes('没额度就停止')),
      JSON.stringify({ qMidMain: calls.qMidMain, qMidSum: calls.qMidSum, errs: evsC2.filter((e) => e.error) }))

    // D. 通用 ToolLoopGuard 拦截同参数反复读取（8 次相同参数请求，中途触发硬拦截）
    const evsD = await runSseChat(base, H, {
      conv_id: 'conv_loopg', model: 'm-loop', thinking: 'off', ws_id: wsId, stall_rounds: 20, max_rounds: 20,
      messages: [{ role: 'user', content: '测试重复读取守卫' }],
    })
    const toolMsgCount = evsD.filter((e) => e.tool && e.tool.status === 'done').length
    const loopEvt = evsD.some((e) => e.status === 'tool_loop')
    const compactHardWire = rwEvents(dataDir, 'conv_loopg', 500).filter((e) => e.type === 'tool_result')
    const blockedResults = compactHardWire.filter((e) => String(e.for_model || '').includes('防循环硬拦截') || String(e.summary || '').includes('已拦截'))
    check('通用 ToolLoopGuard 对连续同参数读取发出 tool_loop 事件并硬拦截重复执行',
      loopEvt && blockedResults.length >= 1 && toolMsgCount >= 5, JSON.stringify({ loopMain: calls.loopMain, loopEvt, toolMsgCount, blocked: blockedResults.length }))
  } finally {
    try { await srv.close() } catch { /* ignore */ }
    upstream.close()
  }
  console.log(`\n=== Kimi 长链路稳定性对齐离线测试：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => {
    try { rmSync(dataDir, { recursive: true, force: true }); rmSync(wsDir, { recursive: true, force: true }) } catch { /* ignore */ }
    process.exit(fail ? 1 : 0)
  }, 200)
}
main().catch((e) => { console.error(e); process.exit(2) })
