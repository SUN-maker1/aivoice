// persistent 长任务档离线测试：纯策略单测 + 127.0.0.1 mock 模型 HTTP 端到端。
// 验证：超 30 轮/60 万累计软闸不中断、轮内 LLM 压缩突破 3 次且守最小间隔、Task Board 注入、
// 1.2 万字思考硬闸仅对 persistent 豁免、15 轮全局打转阈值、墙钟保险丝、非 persistent 原有限制不回归。
// 零外部 API、零键鼠、零桌面操作。
import http from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0
let fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ` -- ${String(detail).slice(0, 500)}` : ''}`) }
}

function toolChunk(id, name, args, promptTokens = 16000) {
  return [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: promptTokens, completion_tokens: 30 } },
  ]
}
function textChunk(text, promptTokens = 16000) {
  return [
    { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: 50 } },
  ]
}
const sse = (arr) => arr.map((o) => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n'

const GOOD_SUMMARY = [
  '【最新意图】继续完成长任务原始目标，保持既定约束与交付标准。',
  '【生效约束】已决：按既定方案推进并做阶段验证；未决：无。',
  '【高保真记录】已读取目标文件多个分段并记录关键结论，历史原文已归档可用 ws_recall(scope=turn) 取回。',
  '【未知缺口】后续分段仍需核对，未确认项不作为完成依据。',
  '【前进计划】1. 继续读取剩余分段；2. 汇总核对；3. 给出最终交付。',
].join('\n')

const mainCallsByModel = new Map()
const summaryMainIndexes = []
const sawTaskBoardInMain = new Set()
const msgsHistoryByModel = new Map()
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

const upstream = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', async () => {
    const body = JSON.parse(raw || '{}')
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const isSummary = msgs[0]?.role === 'system' && String(msgs[0].content || '').includes('会话交接压缩器')
    if (isSummary) {
      if (JSON.stringify(msgs).includes('PERSIST_QUOTA_MARK')) {
        res.writeHead(429, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'insufficient_quota 余额不足' } }))
        return
      }
      const modelKey = String(body.model || '')
      summaryMainIndexes.push({ model: modelKey, atMainCall: mainCallsByModel.get(modelKey) || 0 })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: GOOD_SUMMARY }, finish_reason: 'stop' }], usage: { prompt_tokens: 2000, completion_tokens: 200 } }))
      return
    }

    const model = String(body.model || '')
    const n = (mainCallsByModel.get(model) || 0) + 1
    mainCallsByModel.set(model, n)
    if (!msgsHistoryByModel.has(model)) msgsHistoryByModel.set(model, [])
    msgsHistoryByModel.get(model).push(msgs)
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== 'none'
    const allText = JSON.stringify(msgs)
    if (allText.includes('Task Board ·')) sawTaskBoardInMain.add(model)

    if (model === 'm-p-cp') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (hasTools && n <= 24) {
        res.end(sse(toolChunk(`cp_${n}`, 'ws_read_file', { path: 'tiny.txt', offset: n * 3, limit: 2 }, 2000)))
      } else {
        res.end(sse(textChunk('盘点前缀测试完成', 2000)))
      }
      return
    }

    if (model === 'm-p-forever') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (hasTools) res.end(sse(toolChunk(`fv_${n}`, 'ws_read_file', { path: 'small.txt' }, 2000)))
      else res.end(sse(textChunk('死循环保险丝收口完成', 2000)))
      return
    }

    if (model === 'm-p-qcomp') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (hasTools) res.end(sse(toolChunk(`qc_${n}`, 'ws_read_file', { path: 'big.txt', offset: n * 100 }, 16000)))
      else res.end(sse(textChunk('不该走到普通收尾', 16000)))
      return
    }

    if (model === 'm-p-long' || model === 'm-p-np') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (hasTools && n <= (model === 'm-p-long' ? 60 : 40)) {
        res.end(sse(toolChunk(`${model}_call_${n}`, 'ws_read_file', { path: 'big.txt', offset: (n - 1) * 40, limit: 40 }, 16000)))
      } else {
        res.end(sse(textChunk(hasTools ? '长任务完成交付' : '普通模式收尾摘要', 16000)))
      }
      return
    }

    if (model === 'm-p-reason-p' || model === 'm-p-reason-h' || model === 'm-p-reason-x') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (n === 1) {
        const firstBatch = []
        const restBatch = []
        for (let i = 0; i < 15; i++) {
          const c = { choices: [{ index: 0, delta: { reasoning_content: String(i % 10).repeat(1000) }, finish_reason: null }] }
          if (i < 13) firstBatch.push(c)
          else restBatch.push(c)
        }
        restBatch.push({ choices: [{ index: 0, delta: { content: '深度思考完整交付' }, finish_reason: null }] })
        restBatch.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5000, completion_tokens: 9000 } })
        res.write(sse(firstBatch))
        await delay(50)
        try { res.end(sse(restBatch)) } catch { /* 客户端硬闸掐断连接后忽略写失败 */ }
      } else {
        res.end(sse(textChunk('降档后收尾', 5000)))
      }
      return
    }

    if (model === 'm-p-stall-np' || model === 'm-p-stall-p') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (hasTools && n <= 8) {
        res.end(sse(toolChunk(`${model}_call_${n}`, 'ws_read_file', { path: 'small.txt' }, 2000)))
      } else {
        res.end(sse(textChunk('持续档第8轮后正常完成', 2000)))
      }
      return
    }

    if (model === 'm-p-fuse') {
      await delay(130)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (hasTools) res.end(sse(toolChunk(`fuse_${n}`, 'ws_read_file', { path: 'small.txt', offset: n }, 2000)))
      else res.end(sse(textChunk('保险丝收口交接完成', 2000)))
      return
    }

    if (model === 'm-p-stubborn') {
      // 模型无视 tools 被摘除，收尾轮仍硬返回 tool_calls
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(sse(toolChunk(`sb_${n}`, 'ws_read_file', { path: 'small.txt' }, 2000)))
      return
    }

    if (model === 'm-p-badpaths') {
      // 每轮读一个不存在的不同路径：工具全部失败，不能算「新探索进展」
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (hasTools) res.end(sse(toolChunk(`bp_${n}`, 'ws_read_file', { path: `missing_${n}.txt` }, 2000)))
      else res.end(sse(textChunk('错误路径收尾完成', 2000)))
      return
    }

    if (model === 'm-p-explore') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (hasTools && n <= 420) res.end(sse(toolChunk(`ex_${n}`, 'ws_read_file', { path: 'tiny.txt', offset: n * 2, limit: 2 }, 16000)))
      else res.end(sse(textChunk('探索收尾完成', 16000)))
      return
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(sse(textChunk('ok', 1000)))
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
  console.log('== persistentPolicy 纯策略单测 ==')
  const {
    resolvePersistentPolicy, planPersistentCompaction, evaluatePersistentBoundary,
    buildPersistentTaskBoard, buildPersistentCheckpointMessage, evaluatePersistentEarlyStop, refreshPersistentDeadlineIfDue,
  } = await import('./src/lib/agent/persistentPolicy.ts')

  const realHandoffText = '## 遗留（2 条）1. 火墙最后一次调整没复检。改完后工具轮数到上限，没重新截图确认。回「继续」的话我会：复检火墙效果、继续堆枪身贴花。'
  const esHit = evaluatePersistentEarlyStop({ enabled: true, forcedFinal: false, cancelled: false, toolRounds: 74, defaultMaxRounds: 120, text: realHandoffText, pendingTodos: [], consecutiveNudges: 0 })
  check('persistent 74/120 轮以「工具轮数到上限 + 回继续」交接且留自做遗留 → 拦回续做并纠正上限误判',
    esHit.nudge === true && esHit.reason === 'persistent_false_limit_claim' && esHit.tip.includes('74') && esHit.tip.includes('120'))
  check('persistent 早停拦截：模型真完成正文 / forcedFinal 保险丝 / 连续拦截满 3 次时不拦截防死循环',
    !evaluatePersistentEarlyStop({ enabled: true, forcedFinal: false, cancelled: false, toolRounds: 12, defaultMaxRounds: 120, text: '枪身和皮肤与五个技能均已完成并全部截图验证通过。', pendingTodos: [], consecutiveNudges: 0 }).nudge
    && !evaluatePersistentEarlyStop({ enabled: true, forcedFinal: true, cancelled: false, toolRounds: 120, defaultMaxRounds: 120, text: realHandoffText, pendingTodos: [], consecutiveNudges: 0 }).nudge
    && !evaluatePersistentEarlyStop({ enabled: true, forcedFinal: false, cancelled: false, toolRounds: 74, defaultMaxRounds: 120, text: realHandoffText, pendingTodos: [], consecutiveNudges: 3 }).nudge)

  const npPol = resolvePersistentPolicy(false)
  const pPol = resolvePersistentPolicy(true)
  check('非 persistent 保持原策略值（300s 超时/12k 思考硬闸/5 轮打转/1 次断流重试/无 token 保险丝）',
    npPol.upstreamTimeoutMs === 300_000 && npPol.reasoningHardCapChars === 12_000 && npPol.stallRounds === 5 && npPol.stallRetryMax === 1 && npPol.maxTokens === 16_384 && npPol.tokenFuse === 0)
  check('persistent 默认策略（30min 单请求超时/120s 首字/Codex 24h 墙钟 + 12h 自动续期/默认无 token 上限/15 轮全局打转/压缩间隔 3 轮/思考硬闸无限）',
    pPol.upstreamTimeoutMs === 1_800_000 && pPol.firstTokenTimeoutMs === 120_000 && pPol.wallClockFuseMs === 86_400_000 && pPol.wallClockRefreshMs === 43_200_000 && pPol.tokenFuse === 0
    && pPol.stallRounds === 15 && pPol.compactMinIntervalRounds === 3 && pPol.reasoningHardCapChars === Number.POSITIVE_INFINITY && pPol.maxTokens === 65_536 && npPol.wallClockRefreshMs === 0)
  const customPol = resolvePersistentPolicy(true, { persistent_max_minutes: 10, stall_rounds: 20, upstream_timeout_ms: 999_999_999, persistent_max_ms: 0, persistent_token_hard: 2_000_000 })
  check('persistent 参数覆盖与保险丝关闭（persistent_max_ms=0 / persistent_token_hard=0 关闭，越界参数夹到上下限）',
    customPol.stallRounds === 20 && customPol.upstreamTimeoutMs === 7_200_000 && customPol.wallClockFuseMs === 0 && customPol.wallClockRefreshMs === 0 && customPol.tokenFuse === 2_000_000
    && resolvePersistentPolicy(true, { persistent_token_hard: 0 }).tokenFuse === 0
    && resolvePersistentPolicy(true, { persistent_checkpoint_rounds: 4 }).checkpointRounds === 10)

  check('压缩计划：非 persistent 满 3 次不再调 LLM 但允许收缩；persistent 放开次数但守最小间隔',
    !planPersistentCompaction({ enabled: false, inTurnCompactCount: 3, toolRounds: 10, lastCompactToolRound: 7, minIntervalRounds: 3 }).tryLlm
    && planPersistentCompaction({ enabled: false, inTurnCompactCount: 3, toolRounds: 10, lastCompactToolRound: 7, minIntervalRounds: 3 }).allowFallback
    && planPersistentCompaction({ enabled: true, inTurnCompactCount: 10, toolRounds: 30, lastCompactToolRound: 27, minIntervalRounds: 3 }).tryLlm
    && !planPersistentCompaction({ enabled: true, inTurnCompactCount: 10, toolRounds: 29, lastCompactToolRound: 27, minIntervalRounds: 3 }).tryLlm
    && !planPersistentCompaction({ enabled: true, inTurnCompactCount: 10, toolRounds: 29, lastCompactToolRound: 27, minIntervalRounds: 3 }).allowFallback
    && planPersistentCompaction({ enabled: true, inTurnCompactCount: 10, toolRounds: 29, lastCompactToolRound: 27, minIntervalRounds: 3, nearHardOverflow: true }).allowFallback)

  const bBase = {
    toolRounds: 120, maxRounds: 30, maxRoundsExplicit: false, usagePrompt: 5_000_000, tokenHard: 1_200_000, tokenHardExplicit: false, tokenFuse: 10_000_000,
    noProgressRounds: 0, stallRounds: 15, wallClockFuseMs: 7_200_000, wallElapsedMs: 60_000,
    nextCheckpointRound: 100, nextCheckpointPrompt: 3_000_000, checkpointRounds: 100, checkpointTokenStep: 3_000_000,
  }
  const bCp = evaluatePersistentBoundary(bBase)
  check('persistent 边界：默认忽略 maxRounds/tokenHard 停止，改发节奏盘点并推进阈值',
    bCp.action === 'checkpoint' && bCp.kind === 'both' && bCp.nextRoundThreshold === 200 && bCp.nextPromptThreshold === 6_000_000)
  check('persistent 边界：仅墙钟保险丝 / 全局打转 / 显式参数触发 forced_final',
    evaluatePersistentBoundary({ ...bBase, wallClockFuseMs: 28_800_000, wallElapsedMs: 28_800_001 }).action === 'forced_final'
    && evaluatePersistentBoundary({ ...bBase, noProgressRounds: 15 }).action === 'forced_final'
    && evaluatePersistentBoundary({ ...bBase, maxRoundsExplicit: true, toolRounds: 30 }).action === 'forced_final'
    && evaluatePersistentBoundary({ ...bBase, toolRounds: 120, defaultMaxRounds: 120 }).action === 'forced_final'
    && evaluatePersistentBoundary({ ...bBase, tokenHardExplicit: true, usagePrompt: 1_200_001 }).action === 'forced_final'
    && evaluatePersistentBoundary({ ...bBase, usagePrompt: 10_000_001 }).action === 'forced_final'
    && evaluatePersistentBoundary({ ...bBase, usagePrompt: 10_000_001, tokenFuse: 0 }).action === 'checkpoint'
    && evaluatePersistentBoundary({ ...bBase, nextCheckpointRound: 200, nextCheckpointPrompt: 6_000_000 }).action === 'continue')
  check('persistent 默认 tokenFuse 按加权预算判（缓存命中占 94% 时不误杀），显式 persistent_token_hard 仍按总输入判',
    evaluatePersistentBoundary({ ...bBase, usagePrompt: 10_000_000, weightedBudgetTokens: 1_530_000, tokenFuseExplicit: false }).action !== 'forced_final'
    && evaluatePersistentBoundary({ ...bBase, usagePrompt: 10_000_001, weightedBudgetTokens: 10_000_001, tokenFuseExplicit: false }).action === 'forced_final'
    && evaluatePersistentBoundary({ ...bBase, usagePrompt: 10_000_001, weightedBudgetTokens: 500_000, tokenFuseExplicit: true }).action === 'forced_final'
    && resolvePersistentPolicy(true, {}).tokenFuseExplicit === false
    && resolvePersistentPolicy(true, { persistent_token_hard: 2_000_000 }).tokenFuseExplicit === true)

  {
    const t0 = Date.UTC(2026, 11, 31, 12, 0, 0)
    const r1 = refreshPersistentDeadlineIfDue({ nowMs: t0 + 11 * 3_600_000, lastRefreshMs: t0, budgetMs: 86_400_000, refreshMs: 43_200_000 })
    const r2 = refreshPersistentDeadlineIfDue({ nowMs: t0 + 12 * 3_600_000, lastRefreshMs: t0, budgetMs: 86_400_000, refreshMs: 43_200_000 })
    check('Codex 滚动 deadline：11h 未续期，满 12h 自动顺延新 24h deadline 并输出 UTC deadline 文案',
      r1.refreshed === false && r2.refreshed === true && r2.deadlineMs === t0 + 12 * 3_600_000 + 86_400_000
      && r2.message === `The task deadline is ${new Date(r2.deadlineMs).toISOString()}.`)
    check('滚动 deadline 剩余 ≤0 时边界触发 forced_final（而正剩余不触发墙钟停）',
      evaluatePersistentBoundary({ ...bBase, remainingWallMs: 0 }).action === 'forced_final'
      && evaluatePersistentBoundary({ ...bBase, remainingWallMs: 3_600_000 }).action !== 'forced_final')
  }

  const board = buildPersistentTaskBoard({
    goal: '完成全仓重构并跑通测试', toolRounds: 12, modifiedFiles: ['a.ts', 'b.ts'], lastWriteRound: 10, lastVerifyRound: 11,
    lastVerifyOk: false, verifyKinds: ['test'], pendingTodo: ['修单测', '跑构建'], compactCount: 2, recentFailures: ['npm test：exit 1'],
  })
  check('Task Board 含目标/文件/验证红状态/未完成 Todo，且注入盘点文案',
    board.includes('完成全仓重构') && board.includes('a.ts') && board.includes('未通过') && board.includes('修单测')
    && buildPersistentCheckpointMessage(board, 'both').includes('长任务不会因为轮数或累计 token 被强制终止'))

  console.log('== HTTP E2E（本地 mock 上游） ==')
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const dataDir = mkdtempSync(join(tmpdir(), 'aivoice-persist-data-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-persist-ws-'))
  // 夹具需真有足够行数：旧版只有 2 行，mock 按 offset 递增读实际在读越界空 EOF（靠旧签名假进展才跑到 60 轮）
  writeFileSync(join(wsDir, 'big.txt'), Array.from({ length: 4_000 }, (_, i) => `上下文行 ${i + 1} ` + '数据'.repeat(4)).join('\n') + '\n结束\n')
  writeFileSync(join(wsDir, 'small.txt'), 'hello world\n')
  writeFileSync(join(wsDir, 'tiny.txt'), Array.from({ length: 2000 }, (_, i) => `line-${i + 1}`).join('\n') + '\n')

  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    access_token: 'ptoken',
    model: 'm-p-long',
    perm_mode: 'bypass',
    providers: [{
      id: 'p1', name: 'MockPersist', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'k',
      models: ['m-p-long', 'm-p-np', 'm-p-reason-p', 'm-p-reason-h', 'm-p-reason-x', 'm-p-stall-np', 'm-p-stall-p', 'm-p-fuse', 'm-p-cp', 'm-p-forever', 'm-p-qcomp', 'm-p-stubborn', 'm-p-badpaths', 'm-p-explore'],
      model_meta: {
        'm-p-long': { ctx: 32_000, ctx_source: 'manual' },
        'm-p-np': { ctx: 32_000, ctx_source: 'manual' },
        'm-p-reason-p': { ctx: 200_000, ctx_source: 'manual' },
        'm-p-reason-h': { ctx: 200_000, ctx_source: 'manual' },
        'm-p-reason-x': { ctx: 200_000, ctx_source: 'manual' },
        'm-p-stubborn': { ctx: 128_000, ctx_source: 'manual' },
        'm-p-badpaths': { ctx: 128_000, ctx_source: 'manual' },
        'm-p-explore': { ctx: 1_000_000, ctx_source: 'manual' },
        'm-p-stall-np': { ctx: 128_000, ctx_source: 'manual' },
        'm-p-stall-p': { ctx: 128_000, ctx_source: 'manual' },
        'm-p-fuse': { ctx: 128_000, ctx_source: 'manual' },
        'm-p-cp': { ctx: 32_000, ctx_source: 'manual' },
        'm-p-forever': { ctx: 128_000, ctx_source: 'manual' },
        'm-p-qcomp': { ctx: 32_000, ctx_source: 'manual' },
      },
    }],
    routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))

  const { startServer } = await import('./src/index.ts')
  const srv = await startServer({ port: 0, dataDir, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'ptoken' }
  try {
    const wsR = await fetch(`${base}/api/ws`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: wsDir, name: 'p-ws', perm: 'full' }) })
    const wsId = (await wsR.json()).id
    check('工作区创建成功', !!wsId)
    const { readWireEvents } = await import('./src/lib/agent/wireLog.ts')

    // A. persistent 突破旧 30 轮 / 60 万软闸 + 压缩超 3 次 + 间隔护栏 + Task Board + 盘点事件
    const evsA = await runSseChat(base, H, {
      conv_id: 'conv_p_long', model: 'm-p-long', thinking: 'persistent', ws_id: wsId,
      persistent_compact_interval_rounds: 2, persistent_checkpoint_rounds: 15, persistent_checkpoint_tokens: 100_000,
      messages: [{ role: 'user', content: '持续完成这个长任务：' + '背景约束说明。'.repeat(800) }],
    })
    const wireA = readWireEvents(dataDir, 'conv_p_long', 1000)
    const endA = wireA.filter((e) => e.type === 'turn_end').pop()
    const compactWireA = wireA.filter((e) => e.type === 'compact' && e.mode === 'llm_summary')
    const sumEntriesA = summaryMainIndexes.filter((x) => x.model === 'm-p-long')
    let minGap = 999
    for (let i = 1; i < sumEntriesA.length; i++) minGap = Math.min(minGap, sumEntriesA[i].atMainCall - sumEntriesA[i - 1].atMainCall)
    const phaseEvA = wireA.filter((e) => e.type === 'phase')
    const endPhaseEv = phaseEvA.filter((e) => e.to === 'done').length

    check('persistent 跑满 60 个工具轮（超旧 30 轮默认）并正常交付正文，无 tool_limit/无 error',
      evsA.some((e) => e.delta === '长任务完成交付') && !evsA.some((e) => e.status === 'tool_limit') && !evsA.some((e) => e.error)
      && endA?.toolRounds === 60, JSON.stringify({ endA, limits: evsA.filter((e) => e.status === 'tool_limit'), errs: evsA.filter((e) => e.error) }))
    check('persistent 累计输入 prompt 超 60 万默认软闸（>64 万）未被强停',
      Number(endA?.promptTokens || 0) >= 640_000, JSON.stringify({ promptTokens: endA?.promptTokens }))
    check('persistent 轮内 LLM 压缩突破旧 3 次上限且相邻压缩主调用间隔 >= 2（防压缩风暴）',
      compactWireA.length >= 4 && sumEntriesA.length >= 4 && minGap >= 2,
      JSON.stringify({ llmCompact: compactWireA.length, sumCalls: sumEntriesA.length, minGap }))
    check('persistent 压缩后上下文含 Task Board，且节奏盘点事件已发出',
      sawTaskBoardInMain.has('m-p-long') && compactWireA.length > 0 && evsA.filter((e) => e.persistent_checkpoint).length >= 2,
      JSON.stringify({ boardInMain: sawTaskBoardInMain.has('m-p-long'), checkpoints: evsA.filter((e) => e.persistent_checkpoint).length }))
    check('persistent 长链路相位机终态 done 且无非法迁移',
      endPhaseEv >= 1 && phaseEvA.length > 0 && Number((wireA.filter((e) => e.type === 'turn_end').pop())?.invalidTransitions || 0) === 0)

    // B. 非 persistent 默认无工具轮数上限（思考档只代表思考深度）：跑满模型自己的 40 轮自行交付；显式 max_rounds 仍生效
    const evsB = await runSseChat(base, H, {
      conv_id: 'conv_p_np', model: 'm-p-np', thinking: 'high', ws_id: wsId,
      messages: [{ role: 'user', content: '普通模式对照任务' }],
    })
    const wireB = readWireEvents(dataDir, 'conv_p_np', 500)
    const endB = wireB.filter((e) => e.type === 'turn_end').pop()
    check('非 persistent（high）默认不按累计 token 也不按 30 轮上限停，跑满模型 40 轮自行交付、无 tool_limit',
      !evsB.some((e) => e.status === 'tool_limit') && Number(endB?.toolRounds || 0) === 40 && evsB.some((e) => e.delta === '长任务完成交付'),
      JSON.stringify({ toolRounds: endB?.toolRounds, limits: evsB.filter((e) => e.status === 'tool_limit').length }))
    // 显式 max_rounds 收口契约由 test-turn-limits.mjs（max_rounds=5/10 独立模型）覆盖

    // C. 思考 1.2 万字硬闸：persistent 豁免，high 仍触发 reasoning_capped 并关思考(off)续答
    const evsC1 = await runSseChat(base, H, {
      conv_id: 'conv_p_rc_p', model: 'm-p-reason-p', thinking: 'persistent', ws_id: wsId,
      messages: [{ role: 'user', content: '做一次超长深度推理' }],
    })
    const reasonCharsP = evsC1.filter((e) => typeof e.reasoning === 'string').reduce((n, e) => n + e.reasoning.length, 0)
    const reasoningReqP = mainCallsByModel.get('m-p-reason-p')
    const evsC2 = await runSseChat(base, H, {
      conv_id: 'conv_p_rc_h', model: 'm-p-reason-h', thinking: 'high', ws_id: wsId, reasoning_hard_cap: 12_000,
      messages: [{ role: 'user', content: '做一次超长深度推理' }],
    })
    const evsCx = await runSseChat(base, H, {
      conv_id: 'conv_p_rc_x', model: 'm-p-reason-x', thinking: 'xhigh', ws_id: wsId,
      messages: [{ role: 'user', content: '做一次超长深度推理' }],
    })
    check('persistent 1.5 万字推理不被 12000 硬闸掐断，完整吐正文交付',
      !evsC1.some((e) => e.status === 'reasoning_capped') && reasonCharsP >= 15_000 && evsC1.some((e) => e.delta === '深度思考完整交付') && reasoningReqP === 1,
      JSON.stringify({ reasonCharsP, reasoningReqP, caps: evsC1.filter((e) => e.status === 'reasoning_capped').length }))
    check('high 显式 reasoning_hard_cap=12000 时仍触发硬闸并自动关思考(off)续答收尾',
      evsC2.some((e) => e.status === 'reasoning_capped') && evsC2.some((e) => e.delta === '降档后收尾') && mainCallsByModel.get('m-p-reason-h') === 2,
      JSON.stringify({ calls: mainCallsByModel.get('m-p-reason-h'), statuses: evsC2.map((e) => e.status || e.error || (e.delta ? `delta:${String(e.delta).slice(0, 20)}` : Object.keys(e).join('.'))) }))
    const reasonCharsX = evsCx.filter((e) => typeof e.reasoning === 'string').reduce((n, e) => n + e.reasoning.length, 0)
    check('xhigh 默认 16 万字保险丝：1.5 万字推理不被腰斩，单次调用完整交付',
      !evsCx.some((e) => e.status === 'reasoning_capped') && reasonCharsX >= 15_000 && evsCx.some((e) => e.delta === '深度思考完整交付') && mainCallsByModel.get('m-p-reason-x') === 1,
      JSON.stringify({ reasonCharsX, calls: mainCallsByModel.get('m-p-reason-x'), caps: evsCx.filter((e) => e.status === 'reasoning_capped').length }))

    // D. 原地打转阈值：非 persistent 5 轮停，persistent 15 轮阈值下放行 8 轮重复由模型自行完成（ToolLoopGuard 仍全程硬拦截）
    const evsD1 = await runSseChat(base, H, {
      conv_id: 'conv_p_stall_np', model: 'm-p-stall-np', thinking: 'high', ws_id: wsId,
      messages: [{ role: 'user', content: '重复读取测试' }],
    })
    const evsD2 = await runSseChat(base, H, {
      conv_id: 'conv_p_stall_p', model: 'm-p-stall-p', thinking: 'persistent', ws_id: wsId,
      messages: [{ role: 'user', content: '重复读取测试' }],
    })
    check('非 persistent 5 轮无进展即触发 tool_limit',
      evsD1.some((e) => e.status === 'tool_limit' && String(e.reason).includes('打转')), JSON.stringify(evsD1.filter((e) => e.status === 'tool_limit')))
    check('persistent 15 轮阈值下不被 5 轮短闸误杀，跑完 8 轮后正常交付',
      !evsD2.some((e) => e.status === 'tool_limit') && evsD2.some((e) => e.delta === '持续档第8轮后正常完成'))

    // E. 墙钟保险丝：到点优雅 forced_final 收口交接（不硬杀、可回「继续」）
    const evsE = await runSseChat(base, H, {
      conv_id: 'conv_p_fuse', model: 'm-p-fuse', thinking: 'persistent', ws_id: wsId, persistent_max_ms: 300,
      messages: [{ role: 'user', content: '墙钟保险丝测试' }],
    })
    check('persistent 墙钟保险丝触发 tool_limit（含保险丝原因）并产出交接正文',
      evsE.some((e) => e.status === 'tool_limit' && String(e.reason).includes('墙钟保险丝')) && evsE.some((e) => e.delta === '保险丝收口交接完成'),
      JSON.stringify({ limits: evsE.filter((e) => e.status === 'tool_limit'), deltas: evsE.map((e) => e.delta).filter(Boolean) }))

    // F. 节奏盘点不得改写历史较早消息（防 appendToTail 破坏 prompt cache 前缀回归）
    const evsF = await runSseChat(base, H, {
      conv_id: 'conv_p_cp', model: 'm-p-cp', thinking: 'persistent', ws_id: wsId, persistent_checkpoint_rounds: 10,
      messages: [{ role: 'user', content: 'ORIG_PROMPT_CP 做连续小读取任务' }],
    })
    const histF = msgsHistoryByModel.get('m-p-cp') || []
    let prefixOk = histF.length >= 10
    let prefixDiff = ''
    for (let k = 0; k + 1 < histF.length; k++) {
      const prev = histF[k]
      const next = histF[k + 1]
      if (next.length < prev.length) { prefixOk = false; prefixDiff = `k=${k} len ${prev.length}->${next.length}`; break }
      // 盘点附在最后一条 tool 结果尾部：较早历史（除上轮最后一条外）必须逐字节稳定
      for (let i = 0; i < prev.length - 1; i++) {
        if (JSON.stringify(prev[i]) !== JSON.stringify(next[i])) {
          // 含盘点的 tool 消息变长后会走常规旧输出折叠（只改这一条，其余历史仍逐字节稳定）
          if (String(prev[i]?.content || '').includes('系统长任务节奏盘点')) continue
          prefixOk = false
          prefixDiff = `k=${k} i=${i}/${prev.length} role=${prev[i]?.role} prevTail=${JSON.stringify(prev[i]).slice(-60)} next=${JSON.stringify(next[i]).slice(-60)}`
          break
        }
      }
      if (!prefixOk) break
    }
    check('persistent 节奏盘点只影响尾部/含盘点的 tool 消息，其余历史前缀字节稳定（prompt cache 友好）',
      evsF.some((e) => e.persistent_checkpoint) && evsF.some((e) => e.delta === '盘点前缀测试完成') && prefixOk,
      JSON.stringify({ calls: histF.length, checkpoints: evsF.filter((e) => e.persistent_checkpoint).length, prefixOk, prefixDiff }))

    // G. persistent 完全死循环仍会被 15 轮全局打转保险丝兜住（不会无限烧）
    const evsG = await runSseChat(base, H, {
      conv_id: 'conv_p_forever', model: 'm-p-forever', thinking: 'persistent', ws_id: wsId,
      messages: [{ role: 'user', content: '死循环兜底测试' }],
    })
    check('persistent 无限重复同一读取也会被默认 15 轮打转保险丝收口并产出交接说明',
      evsG.some((e) => e.status === 'tool_limit' && String(e.reason).includes('打转'))
      && evsG.some((e) => e.delta === '死循环保险丝收口完成') && mainCallsByModel.get('m-p-forever') < 25,
      JSON.stringify({ calls: mainCallsByModel.get('m-p-forever'), limits: evsG.filter((e) => e.status === 'tool_limit') }))

    // H. persistent 压缩超 3 次放开后，摘要遇额度错误仍立即整轮即停（不吞额度错误继续烧主模型）
    const evsH = await runSseChat(base, H, {
      conv_id: 'conv_p_qcomp', model: 'm-p-qcomp', thinking: 'persistent', ws_id: wsId,
      persistent_compact_interval_rounds: 1,
      messages: [{ role: 'user', content: 'PERSIST_QUOTA_MARK 持续压缩额度测试' + '背'.repeat(6000) }],
    })
    check('persistent 轮内压缩摘要遇 429 额度错误立即整轮停止，主模型只调 1 次、无普通收尾',
      evsH.some((e) => e.error && String(e.error).includes('没额度就停止')) && mainCallsByModel.get('m-p-qcomp') === 1
      && !evsH.some((e) => e.delta === '不该走到普通收尾'),
      JSON.stringify({ calls: mainCallsByModel.get('m-p-qcomp'), errs: evsH.filter((e) => e.error) }))

    // H2. 收尾轮模型无视 tools 摘除仍返回 tool_calls：催 2 次后本地兜底交接文案，不再交空回答；相位机无非法迁移
    const evsJ = await runSseChat(base, H, {
      conv_id: 'conv_p_stubborn', model: 'm-p-stubborn', thinking: 'persistent', ws_id: wsId, persistent_max_ms: 150,
      messages: [{ role: 'user', content: '收尾轮顽固工具测试' }],
    })
    const wireJ = readWireEvents(dataDir, 'conv_p_stubborn', 500)
    const endJ = wireJ.filter((e) => e.type === 'turn_end').pop()
    check('persistent 收尾轮仍返回 tool_calls：不执行工具、有兜底交接正文、轮次有界、相位机无非法迁移',
      evsJ.some((e) => e.delta && String(e.delta).includes('已到达长任务上限')) && evsJ.some((e) => e.status === 'tool_limit')
      && (endJ?.toolRounds || 0) <= 20 && Number(endJ?.invalidTransitions || 0) === 0 && mainCallsByModel.get('m-p-stubborn') <= 30,
      JSON.stringify({ calls: mainCallsByModel.get('m-p-stubborn'), endJ, deltas: evsJ.map((e) => e.delta).filter(Boolean) }))

    // H3. 每轮换一个不存在的路径（工具全失败）不再被算作「新探索进展」，15 轮打转熔断应生效
    const evsK = await runSseChat(base, H, {
      conv_id: 'conv_p_badpaths', model: 'm-p-badpaths', thinking: 'persistent', ws_id: wsId,
      messages: [{ role: 'user', content: '找出项目里所有配置文件' }],
    })
    check('persistent 工具持续失败但路径每次不同：仍触发 15 轮打转熔断（失败调用不算进展）',
      evsK.some((e) => e.status === 'tool_limit' && String(e.reason).includes('打转'))
      && evsK.some((e) => e.delta === '错误路径收尾完成') && mainCallsByModel.get('m-p-badpaths') <= 22,
      JSON.stringify({ calls: mainCallsByModel.get('m-p-badpaths'), limits: evsK.filter((e) => e.status === 'tool_limit') }))

    // H4. persistent 累计 token 安全上限：即使每轮都有新进展，累计输入到 persistent_token_hard 必须收口
    const evsL = await runSseChat(base, H, {
      conv_id: 'conv_p_tokfuse', model: 'm-p-explore', thinking: 'persistent', ws_id: wsId,
      persistent_token_hard: 1_500_000, persistent_max_ms: 60_000,
      messages: [{ role: 'user', content: '持续探索这个仓库的所有文件' }],
    })
    check('persistent 累计输入达默认安全上限（persistent_token_hard=150 万）时收口并产出交接正文',
      evsL.some((e) => e.status === 'tool_limit' && String(e.reason).includes('安全上限'))
      && evsL.some((e) => e.delta === '探索收尾完成') && mainCallsByModel.get('m-p-explore') <= 115,
      JSON.stringify({ calls: mainCallsByModel.get('m-p-explore'), limits: evsL.filter((e) => e.status === 'tool_limit') }))

    // I. 本机长任务防休眠钩子：persistent 运行期间 active=true，结束释放 false，非 persistent 不触发
    const { setPersistentKeepAwakeHook } = await import('./src/chat.ts')
    const awakeLog = []
    setPersistentKeepAwakeHook((active) => awakeLog.push(active))
    try {
      const evsP = await runSseChat(base, H, {
        conv_id: 'conv_p_awake', model: 'm-p-cp', thinking: 'persistent', ws_id: wsId,
        messages: [{ role: 'user', content: '防休眠 persistent 测试' }],
      })
      const beforeNonP = awakeLog.length
      await runSseChat(base, H, {
        conv_id: 'conv_p_awake_np', model: 'm-p-cp', thinking: 'high', ws_id: wsId,
        messages: [{ role: 'user', content: '非 persistent 防休眠对照' }],
      })
      check('persistent 注册同步状态后运行开启防休眠、结束释放，非 persistent 不触发',
        evsP.some((e) => e.delta === '盘点前缀测试完成')
        && JSON.stringify(awakeLog.slice(0, beforeNonP)) === JSON.stringify([false, true, false])
        && awakeLog.length === beforeNonP,
        JSON.stringify({ awakeLog, beforeNonP }))
    } finally {
      setPersistentKeepAwakeHook(null)
    }
  } finally {
    try { await srv.close() } catch { /* ignore */ }
    upstream.close()
  }

  console.log(`\n=== persistent 长任务测试：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => {
    try { rmSync(dataDir, { recursive: true, force: true }); rmSync(wsDir, { recursive: true, force: true }) } catch { /* ignore */ }
    process.exit(fail ? 1 : 0)
  }, 200)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
