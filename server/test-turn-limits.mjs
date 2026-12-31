// 轮数/上限收尾与提前 EOF 断流契约测试（本地 mock 上游，不烧真实 token；桥路径用本地回执模拟，不依赖外部服务）。
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { handleBrowserTool } from './src/chat.ts'
import { mergeBrowserState } from './src/lib/tools/browserbridge.ts'
import { budgetToolResult, userExplicitlyForbidsTestRun } from './src/lib/agent/longtask.ts'
import { fullToolSpec } from './src/tools.ts'
import { searchCallsLimitForPolicy } from './src/lib/agent/turnPolicy.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ' -- ' + String(detail).slice(0, 600) : ''}`) }
}

const sseChunk = (delta, finish = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const usageChunk = (p = 10000, c = 50, cached = 0) =>
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: p, completion_tokens: c, prompt_tokens_details: { cached_tokens: cached } } })}\n\n`
const toolSse = (id, name, args) => sseChunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls') + usageChunk() + 'data: [DONE]\n\n'
const textSse = (txt) => sseChunk({ content: txt }, 'stop') + usageChunk() + 'data: [DONE]\n\n'

const modelCalls = []
const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  const model = String(body.model || '')
  const n = modelCalls.filter((r) => r.model === model).length + 1
  modelCalls.push({ model, body, n })
  const canTools = Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== 'none'

  if (model === 'm-tc400' && body.tool_choice === 'none') {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Unknown parameter: tool_choice. tool_choice is not supported by this model' } }))
    return
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })

  if (model === 'm-limit' || model === 'm-tc400') {
    if (canTools) res.end(toolSse(`lim_${model}_${n}`, 'ws_write_file', { path: `out_${model}.txt`, content: `step_${n}\n` }))
    else res.end(textSse(model === 'm-limit' ? '已到上限交接总结：产物与遗留项已列明' : '摘除工具后正常交付总结'))
    return
  }

  if (model === 'm-eof-partial') {
    if (n === 1) {
      res.write(sseChunk({ content: '半截正文表格|尾翼' }, null))
      res.write(usageChunk(8000, 40, 7000))
      res.end()
    } else {
      res.end(textSse('完整恢复后的最终正文'))
    }
    return
  }

  if (model === 'm-eof-done') {
    res.write(sseChunk({ content: '古怪网关省略finish但有DONE' }, null))
    res.write(usageChunk(5000, 20, 4000))
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }

  if (model === 'm-eof-tool') {
    if (n === 1) {
      res.write(sseChunk({ tool_calls: [{ index: 0, id: 'cut_call', type: 'function', function: { name: 'ws_write_file', arguments: JSON.stringify({ path: 'cut_check.txt', content: 'SHOULD_NOT_RUN' }) } }] }, null))
      res.write(usageChunk(6000, 80, 0))
      res.end()
    } else if (n === 2) {
      res.end(toolSse('clean_call', 'ws_write_file', { path: 'cut_check.txt', content: 'CLEAN_WRITE' }))
    } else {
      res.end(textSse('工具断流重试恢复完成'))
    }
    return
  }

  if (model === 'm-no-test') {
    const msgs = body.messages || []
    const nudged = msgs.some((m) => String(m?.content || '').includes('还没有运行任何验证命令'))
    if (nudged) {
      res.end(toolSse(`nt_cmd_${n}`, 'ws_run_command', { command: 'echo bad > should_not_exist.txt', kind: 'cmd' }))
    } else if (!msgs.some((m) => m.role === 'tool')) {
      res.end(toolSse(`nt_edit_${n}`, 'ws_edit_file', { path: 'nt_check.txt', edits: [{ old: 'old', new: 'new' }] }))
    } else {
      res.end(textSse('已按要求改完，未运行测试'))
    }
    return
  }

  if (model === 'm-stubborn') {
    res.end(sseChunk({ content: '模型自己写的总结段落', tool_calls: [{ index: 0, id: `stub_${n}`, type: 'function', function: { name: 'ws_read_file', arguments: '{"path":"a.txt"}' } }] }, 'tool_calls') + usageChunk() + 'data: [DONE]\n\n')
    return
  }

  res.end(textSse('默认回复'))
})

function parseEvs(rawText) {
  const evs = []
  let text = ''
  for (const block of String(rawText || '').split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    const s = line.slice(5).trim()
    if (!s || s === '[DONE]') continue
    let ev
    try { ev = JSON.parse(s) } catch { continue }
    evs.push(ev)
    if (ev.status === 'turn_reset' || (ev.reset && !ev.status)) text = ''
    else if (typeof ev.delta === 'string' && ev.status !== 'commentary') text += ev.delta
  }
  return { evs, text }
}

async function main() {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const root = mkdtempSync(join(tmpdir(), 'aivoice-tlim-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-tlim-ws-'))
  const models = ['m-limit', 'm-tc400', 'm-eof-partial', 'm-eof-done', 'm-eof-tool', 'm-stubborn', 'm-no-test']
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    access_token: 'tlimtoken', model: 'm-limit', active: { provider: 'p', model: 'm-limit' }, perm_mode: 'full',
    providers: [{ id: 'p', name: 'MockP', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models, model_meta: Object.fromEntries(models.map((m) => [m, { ctx: 128000, thinking: 'low' }])) }],
    routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))
  const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'tlimtoken', 'Content-Type': 'application/json' }
  srv.sessions.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,ts,perm) VALUES(?,?,?,?,?)').run('ws1', wsDir, 'ws1', Date.now() / 1000, 'full')
  writeFileSync(join(wsDir, 'nt_check.txt'), 'old\n')

  const runChat = async (convId, model, extra = {}) => {
    const res = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ conv_id: convId, model, ws_id: 'ws1', thinking: 'low', messages: [{ role: 'user', content: '测试收尾与断流契约' }], ...extra }),
    })
    return parseEvs(await res.text())
  }

  try {
    console.log('\n== A. 非持久任务撞轮数上限：tool_choice=none 保缓存、turnStatus=limit、交付完整 ==')
    const rA = await runChat('conv_tlim_a', 'm-limit', { max_rounds: 5 })
    const reqsA = modelCalls.filter((r) => r.model === 'm-limit')
    const lastReqA = reqsA[reqsA.length - 1]?.body || {}
    check('前 5 轮执行工具，第 6 轮一次完成收尾（无 stubber 多余往返）', reqsA.length === 6, `calls=${reqsA.length}`)
    check('收尾轮保留 tools 前缀并下发 tool_choice="none"', Array.isArray(lastReqA.tools) && lastReqA.tools.length > 0 && lastReqA.tool_choice === 'none', JSON.stringify({ tc: lastReqA.tool_choice, tools: lastReqA.tools?.length }))
    const wEndA = (await import('./src/lib/agent/wireLog.ts')).readWireEvents(root, 'conv_tlim_a', 500).filter((e) => e.type === 'turn_end').pop()
    check('收尾轮正文完整交付且 turn_end 记录 turnStatus=limit、零非法相位迁移',
      rA.text.includes('已到上限交接总结') && !rA.evs.some((e) => e.error) && wEndA?.turnStatus === 'limit' && Number(wEndA?.invalidTransitions || 0) === 0 && rA.evs.some((e) => e.usage && e.usage.forced_final === true),
      JSON.stringify({ text: rA.text, wEndA, err: rA.evs.find((e) => e.error) }))
    const uRowsA = srv.sessions.open().prepare('SELECT status FROM usage_log WHERE conv_id=?').all('conv_tlim_a')
    check('usage_log 记 status=limit 便于对账，不误记为纯自然完成', uRowsA.some((r) => r.status === 'limit'), JSON.stringify(uRowsA))

    console.log('\n== B. 网关 400 拒绝 tool_choice：自适配摘除且不误写 model_caps.tools=false ==')
    const rB = await runChat('conv_tlim_b', 'm-tc400', { max_rounds: 5 })
    const reqsB = modelCalls.filter((r) => r.model === 'm-tc400')
    const bWithTc = reqsB.filter((r) => r.body.tool_choice === 'none')
    const bAfterTc = reqsB.filter((r) => !('tool_choice' in r.body) && r.n > 5)
    check('tool_choice 400 只触发一次即记住不支持，回退请求摘除 tools 且无 tool_choice',
      bWithTc.length === 1 && bAfterTc.length === 1 && bAfterTc[0].body.tools === undefined,
      JSON.stringify(reqsB.map((r) => ({ n: r.n, tc: r.body.tool_choice, hasTools: Array.isArray(r.body.tools) }))))
    const cfgAfterB = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'))
    const capsSavedFalse = cfgAfterB.providers?.[0]?.model_meta?.['m-tc400']?.caps?.tools === false || cfgAfterB.model_caps?.['m-tc400']?.tools === false
    check('tool_choice 报错绝不把模型标记为不支持工具（caps.tools 不被误写 false）',
      !capsSavedFalse && rB.text === '摘除工具后正常交付总结' && !rB.evs.some((e) => e.error),
      JSON.stringify({ capsSavedFalse, text: rB.text, err: rB.evs.find((e) => e.error) }))

    console.log('\n== C. 有半截正文但无 finish_reason 且无 [DONE] 的提前 EOF：按断流重试并 turn_reset ==')
    const rC = await runChat('conv_tlim_c', 'm-eof-partial', { tools: false })
    check('半截正文 EOF 触发 stream_eof_no_finish 退避重试，重试后正文干净无半截残留',
      rC.evs.some((e) => e.status === 'stream_stalled' && e.reason === 'stream_eof_no_finish')
      && rC.evs.some((e) => e.status === 'turn_reset')
      && rC.text === '完整恢复后的最终正文'
      && !rC.evs.some((e) => e.error),
      JSON.stringify({ text: rC.text, statuses: rC.evs.map((e) => e.status || 'd') }))
    const uRowsC = srv.sessions.open().prepare('SELECT prompt, retries, retry_reasons FROM usage_log WHERE conv_id=? ORDER BY id').all('conv_tlim_c')
    const promptSumC = uRowsC.reduce((s, r) => s + Number(r.prompt || 0), 0)
    check('半截断流的 HTTP 尝试已入账（聚合 prompt 含 8000+10000=18000 且记录 stall 重试）',
      promptSumC >= 18000 && uRowsC.some((r) => Number(r.retries || 0) >= 1), JSON.stringify(uRowsC))

    console.log('\n== D. 显式发了 [DONE] 只省略 finish_reason 的古怪网关不误判断流 ==')
    const rD = await runChat('conv_tlim_d', 'm-eof-done', { tools: false })
    check('[DONE] 在但 finish_reason 省略的正文直接正常交付（只发 1 次请求，不重试）',
      modelCalls.filter((r) => r.model === 'm-eof-done').length === 1
      && rD.text === '古怪网关省略finish但有DONE'
      && !rD.evs.some((e) => e.status === 'stream_stalled' && e.reason === 'stream_eof_no_finish')
      && !rD.evs.some((e) => e.error),
      JSON.stringify({ text: rD.text }))

    console.log('\n== E. 工具参数流中途无结束标记断开：绝不执行疑似残缺的工具，重试后干净执行 ==')
    const rE = await runChat('conv_tlim_e', 'm-eof-tool', { max_rounds: 5 })
    const cutFile = join(wsDir, 'cut_check.txt')
    check('断流那轮的 tool_calls 未被执行，重试后文件内容为干净版本且任务正常收尾',
      modelCalls.filter((r) => r.model === 'm-eof-tool').length === 3
      && existsSync(cutFile) && readFileSync(cutFile, 'utf8') === 'CLEAN_WRITE'
      && rE.text === '工具断流重试恢复完成'
      && !rE.evs.some((e) => e.error),
      JSON.stringify({ file: existsSync(cutFile) ? readFileSync(cutFile, 'utf8') : null, text: rE.text, calls: modelCalls.filter((r) => r.model === 'm-eof-tool').length }))

    console.log('\n== F. 模型无视 tool_choice=none 反复硬调工具：物理摘工具后保留已写总结并附交接说明 ==')
    const rF = await runChat('conv_tlim_f', 'm-stubborn', { max_rounds: 5 })
    const reqsF = modelCalls.filter((r) => r.model === 'm-stubborn')
    const wEndF = (await import('./src/lib/agent/wireLog.ts')).readWireEvents(root, 'conv_tlim_f', 800).filter((e) => e.type === 'turn_end').pop()
    const segCount = rF.text.split('模型自己写的总结段落').length - 1
    check('无视 tool_choice 时第二次收尾起物理摘除 tools（无 tool_choice、无 tools）',
      reqsF.length === 8 && reqsF[5].body.tool_choice === 'none' && Array.isArray(reqsF[5].body.tools)
      && reqsF[6].body.tools === undefined && !('tool_choice' in reqsF[6].body),
      JSON.stringify(reqsF.map((r) => ({ n: r.n, tc: r.body.tool_choice, tools: r.body.tools?.length }))))
    check('本地兜底拼接模型已写总结与系统交接说明，turn_reset 后不重复，turnStatus=limit',
      segCount === 1 && rF.text.includes('[系统]') && rF.text.includes('请回复「继续」')
      && wEndF?.turnStatus === 'limit' && Number(wEndF?.invalidTransitions || 0) === 0,
      JSON.stringify({ segCount, text: rF.text.slice(0, 240), wEndF }))

    console.log('\n== G2. 用户明确说「不要跑测试」时不强塞验证 nudge 多烧轮次 ==')
    const rNT = await runChat('conv_tlim_nt', 'm-no-test', { max_rounds: 10, messages: [{ role: 'user', content: '改一下 nt_check.txt，不要跑测试' }] })
    check('「不要跑测试」严格照办：2 次 LLM 请求收尾、零测试命令执行、文件已修改',
      modelCalls.filter((r) => r.model === 'm-no-test').length === 2
      && !existsSync(join(wsDir, 'should_not_exist.txt'))
      && readFileSync(join(wsDir, 'nt_check.txt'), 'utf8') === 'new\n'
      && rNT.text === '已按要求改完，未运行测试'
      && !rNT.evs.some((e) => e.status === 'verify_nudge'),
      JSON.stringify({ calls: modelCalls.filter((r) => r.model === 'm-no-test').length, text: rNT.text, statuses: rNT.evs.map((e) => e.status).filter(Boolean) }))
    check('用户禁测判定纯函数：精确识别禁测话术且不误伤正常任务',
      userExplicitlyForbidsTestRun('把 slugify 改名为 makeSlug。不要跑测试，改完告诉我改了哪几处。')
      && userExplicitlyForbidsTestRun('改完即可，无需测试')
      && !userExplicitlyForbidsTestRun('改完跑一下测试确认通过')
      && !userExplicitlyForbidsTestRun('帮我修这个报错'))

    console.log('\n== G. ws_browser UI 预览桥兜底与结果预算（无 CDP 已知页时走桥） ==')
    const mkBridgeEnv = (convId) => {
      const bridgeCalls = []
      const emit = (ev) => {
        if (!ev?.browser) return
        bridgeCalls.push(ev.browser)
        setTimeout(() => {
          const b = ev.browser
          const patch = { bridge_id: b.bridge_id, error: '', shot_done: true, page_errors: [], log: [], text: '桥页面文本' }
          if (b.action === 'eval') patch.eval_result = b.js === 'LONG_EVAL' ? 'q'.repeat(5500) : 'BRIDGE_PRE_OK'
          if (b.action === 'screenshot') patch.screenshot = 'data:image/jpeg;base64,BRIDGESHOT'
          mergeBrowserState(b.conv_id, patch)
        }, 5)
      }
      return { bridgeCalls, emit }
    }
    const env1 = mkBridgeEnv('br_noknown_1')
    const b1 = await handleBrowserTool({ action: 'screenshot', js: 'window.__t=1; 1' }, 'br_noknown_1', env1.emit)
    check('桥兜底 screenshot+js 自动拆成「先 eval 后截图」两次桥请求并合并为一个工具结果',
      env1.bridgeCalls.map((b) => b.action).join(',') === 'eval,screenshot'
      && b1.ok === true && b1.model_images?.[0]?.url === 'data:image/jpeg;base64,BRIDGESHOT' && b1.for_model.includes('eval 结果：BRIDGE_PRE_OK'),
      JSON.stringify({ acts: env1.bridgeCalls.map((b) => b.action), ok: b1.ok, fm: b1.for_model?.slice(0, 200) }))
    const env2 = mkBridgeEnv('br_noknown_2')
    const b2 = await handleBrowserTool({ action: 'eval', js: '1+1', screenshot: true }, 'br_noknown_2', env2.emit)
    check('桥兜底 eval+screenshot:true 合并返回文本结果与截图 model_images',
      env2.bridgeCalls.map((b) => b.action).join(',') === 'eval,screenshot'
      && b2.ok === true && b2.model_images?.length === 1 && b2.for_model.includes('BRIDGE_PRE_OK'),
      JSON.stringify({ acts: env2.bridgeCalls.map((b) => b.action), ok: b2.ok }))
    const env3 = mkBridgeEnv('br_noknown_3')
    const b3 = await handleBrowserTool({ action: 'eval', js: 'LONG_EVAL' }, 'br_noknown_3', env3.emit)
    check('eval 结果放宽到 4000 字并带原长截断标记，7000 字预算内不再被二次腰斩',
      b3.for_model.includes('q'.repeat(4000)) && b3.for_model.includes('已截断，原 5500 字') && budgetToolResult(b3.for_model, 7000) === b3.for_model,
      JSON.stringify({ len: b3.for_model.length }))

    console.log('\n== H. 工具 schema 描述契约 ==')
    const specW = fullToolSpec('ws_write_file')?.function
    const specE = fullToolSpec('ws_edit_file')?.function
    const specB = fullToolSpec('ws_browser')?.function
    check('ws_write_file 说明 append=true 归属且不再硬卡 >200 行必分段；ws_edit_file 无 append 参数',
      specW?.parameters?.properties?.append && !specE?.parameters?.properties?.append
      && !specW.description.includes('>200 行要分段') && specW.description.includes('append=true 是 ws_write_file'),
      JSON.stringify({ w: specW?.description?.slice(0, 80) }))
    check('ws_browser schema 带 screenshot 布尔参数且 js 说明支持 screenshot/view 前置执行',
      specB?.parameters?.properties?.screenshot?.type === 'boolean' && specB.parameters.properties.js.description.includes('screenshot/view 可选'),
      '')

    check('检索上限按策略分流：persistent/reasoning 为 8，普通 chat/quick_edit/engineering 仍为 4',
      searchCallsLimitForPolicy({ kind: 'persistent' }) === 8
      && searchCallsLimitForPolicy({ kind: 'reasoning' }) === 8
      && searchCallsLimitForPolicy({ kind: 'chat' }) === 4
      && searchCallsLimitForPolicy({ kind: 'quick_edit' }) === 4
      && searchCallsLimitForPolicy({ kind: 'engineering' }) === 4,
      '')

  } finally {
    await srv.close()
    upstream.close()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    try { rmSync(wsDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => process.exit(fail ? 1 : 0), 100)
}

main().catch((e) => { console.error(e); process.exit(2) })
