// 内部思考档位路由回归测试：非 CU 消化轮不偷降用户档；思考硬闸恢复配额随工具轮独立重置。
// 起本地模拟 OpenAI 上游，检查每轮实际发出的 reasoning_effort，不连真实模型。
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { startServer } = await import('./src/index.ts')

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}
const sseChunk = (delta, finish = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const usageChunk = () =>
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`

let mode = ''
const requests = []
const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  requests.push({ mode, body })
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const n = requests.filter((r) => r.mode === mode).length
  const toolCall = (name, args, id) => sseChunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
  if (mode === 'digest-read') {
    // 轮1：调只读 ws_read_file；轮2：调写 ws_write_file（验证写工具前的轮次不被降档）；轮3：最终答案
    if (n === 1) res.write(toolCall('ws_read_file', { path: 'notes.txt' }, 'c1'))
    else if (n === 2) res.write(toolCall('ws_write_file', { path: 'out.txt', content: 'ok' }, 'c2'))
    else res.write(sseChunk({ content: '最终答案' }, 'stop'))
  } else if (mode === 'digest-mixed') {
    // 轮1：同一轮混合只读+写工具 → 下一轮绝不降档
    if (n === 1) {
      const calls = [
        { index: 0, id: 'c1', type: 'function', function: { name: 'ws_read_file', arguments: JSON.stringify({ path: 'notes.txt' }) } },
        { index: 1, id: 'c2', type: 'function', function: { name: 'ws_write_file', arguments: JSON.stringify({ path: 'out.txt', content: 'ok' }) } },
      ]
      res.write(sseChunk({ tool_calls: calls }, 'tool_calls'))
    } else res.write(sseChunk({ content: '混合结论' }, 'stop'))
  } else if (mode === 'digest-pdf') {
    if (n === 1) res.write(toolCall('ws_sheet_query', { file_id: 'x', action: 'rows' }, 'c1'))
    else res.write(sseChunk({ content: '表格结论' }, 'stop'))
  } else if (mode === 'low-cap-twice') {
    if (n === 1 || n === 3) {
      const chunk = '思'.repeat(2400)
      for (let k = 0; k < 6; k++) res.write(sseChunk({ reasoning_content: chunk }))
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    if (n === 2) res.write(toolCall('ws_read_file', { path: 'notes.txt' }, 'cap_c1'))
    else res.write(sseChunk({ content: '两次截断后仍恢复完成' }, 'stop'))
  } else if (mode === 'trunc-args') {
    if (n === 1) {
      const partial = '{"path":"cut.html","content":"<!doctype html><html>' + 'x'.repeat(3000)
      res.write(sseChunk({ tool_calls: [{ index: 0, id: 'tcut', type: 'function', function: { name: 'ws_write_file', arguments: partial } }] }, 'length'))
    } else res.write(sseChunk({ content: '截断恢复完成' }, 'stop'))
  } else if (mode === 'plain-final') {
    res.write(sseChunk({ content: '直接回答' }, 'stop'))
  }
  res.write(usageChunk())
  res.write('data: [DONE]\n\n')
  res.end()
})

async function runChat(base, H, convId, extra = {}) {
  const { userText, ...rest } = extra
  const res = await fetch(`${base}/api/chat/start`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ conv_id: convId, messages: [{ role: 'user', content: userText || '测试一下' }], thinking: 'high', ...rest }),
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
  const root = mkdtempSync(join(tmpdir(), 'aivoice-thinkroute-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-thinkroute-ws-'))
  writeFileSync(join(root, 'notes.txt'), 'hello')
  writeFileSync(join(wsDir, 'notes.txt'), 'hello')
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    access_token: 'routetoken', model: 'mock-model', perm_mode: 'full',
    providers: [{ id: 'mock1', name: 'MockRelay', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models: ['mock-model'] }],
    routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))
  const db = new Database(join(root, 'sessions.db'))
  db.exec('CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, path TEXT, name TEXT, ts REAL)')
  db.prepare('INSERT OR REPLACE INTO workspaces(id, path, name, ts) VALUES(?,?,?,?)').run('ws1', wsDir, 'route-ws', Date.now() / 1000)
  db.close()
  const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'routetoken', 'Content-Type': 'application/json' }

  try {
    console.log('\n== 只读工具后的消化轮保持用户档（不暗降 low） ==')
    mode = 'digest-read'; requests.length = 0
    let evs = await runChat(base, H, 'conv_read', { ws_id: 'ws1' })
    let calls = requests.filter((r) => r.mode === 'digest-read')
    console.log('   各轮档位:', calls.map((c) => c.body.reasoning_effort).join(' → '))
    check('主推理轮(第1轮)保持 high', calls[0]?.body.reasoning_effort === 'high', JSON.stringify(calls[0]?.body.reasoning_effort))
    check('只读工具后的轮次(第2轮)不偷降，保持 high', calls[1]?.body.reasoning_effort === 'high', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))
    check('第3轮继续保持 high', calls[2]?.body.reasoning_effort === 'high', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))
    check('最终拿到正文', evs.some((e) => e.delta === '最终答案'), JSON.stringify(evs.map((e) => e.delta || e.status)))

    console.log('\n== 混合工具轮保持用户档 ==')
    mode = 'digest-mixed'; requests.length = 0
    evs = await runChat(base, H, 'conv_mixed', { ws_id: 'ws1' })
    calls = requests.filter((r) => r.mode === 'digest-mixed')
    console.log('   各轮档位:', calls.map((c) => c.body.reasoning_effort).join(' → '))
    check('同一轮混入写工具 → 下一轮保持 high', calls[1]?.body.reasoning_effort === 'high', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))

    console.log('\n== 表格/检索类工具后同样不偷降 ==')
    mode = 'digest-pdf'; requests.length = 0
    evs = await runChat(base, H, 'conv_pdf', { ws_id: 'ws1' })
    calls = requests.filter((r) => r.mode === 'digest-pdf')
    console.log('   各轮档位:', calls.map((c) => c.body.reasoning_effort).join(' → '))
    check('ws_sheet_query 后的消化轮保持 high', calls[1]?.body.reasoning_effort === 'high', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))

    console.log('\n== 无工具直达：首轮保持用户档 ==')
    mode = 'plain-final'; requests.length = 0
    await runChat(base, H, 'conv_plain', { ws_id: 'ws1' })
    calls = requests.filter((r) => r.mode === 'plain-final')
    check('纯问答首轮保持 high', calls[0]?.body.reasoning_effort === 'high', JSON.stringify(calls[0]?.body.reasoning_effort))

    console.log('\n== persistent 长任务：消化轮也保持主档 ==')
    mode = 'digest-pdf'; requests.length = 0
    await runChat(base, H, 'conv_persistent', { ws_id: 'ws1', thinking: 'persistent' })
    calls = requests.filter((r) => r.mode === 'digest-pdf')
    console.log('   各轮档位:', calls.map((c) => c.body.reasoning_effort).join(' → '))
    check('persistent 主推理轮保持强档', calls[0]?.body.reasoning_effort === 'high', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))
    check('persistent 消化轮不偷降', calls[1]?.body.reasoning_effort === calls[0]?.body.reasoning_effort && calls[1]?.body.reasoning_effort !== 'low', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))

    console.log('\n== xhigh 强档在消化轮同样不偷降 ==')
    mode = 'digest-pdf'; requests.length = 0
    await runChat(base, H, 'conv_xhigh', { ws_id: 'ws1', thinking: 'xhigh' })
    calls = requests.filter((r) => r.mode === 'digest-pdf')
    check('xhigh 消化轮不偷降', calls[1]?.body.reasoning_effort === calls[0]?.body.reasoning_effort && calls[1]?.body.reasoning_effort !== 'low', JSON.stringify(calls.map((c) => c.body.reasoning_effort)))

    console.log('\n== 非 persistent 多工具轮：思考硬闸恢复配额每轮独立重置 ==')
    mode = 'low-cap-twice'; requests.length = 0
    const evsCap = await runChat(base, H, 'conv_low_cap', { ws_id: 'ws1', thinking: 'low', reasoning_hard_cap: 12000 })
    const capCalls = requests.filter((r) => r.mode === 'low-cap-twice')
    const capDeltas = evsCap.filter((e) => e.delta).map((e) => e.delta).join('')
    check('显式 reasoning_hard_cap=12k 两次触发思考闸后仍能恢复并给出最终正文（不报 empty_body 终态错误）',
      capCalls.length === 4 && capDeltas.includes('两次截断后仍恢复完成') && !evsCap.some((e) => e.error && !e.status),
      JSON.stringify({ calls: capCalls.length, deltas: capDeltas, errs: evsCap.filter((e) => e.error).map((e) => e.error || e.detail) }))
    console.log('\n== 输出长度截断的残缺工具参数不执行、不报参数不全、下轮抬高 max_tokens ==')
    mode = 'trunc-args'; requests.length = 0
    const evsTrunc = await runChat(base, H, 'conv_trunc_args', { ws_id: 'ws1', thinking: 'high' })
    const truncCalls = requests.filter((r) => r.mode === 'trunc-args')
    const toolEvents = evsTrunc.map((e) => e.tool).filter(Boolean)
    check('残缺参数未写入 cut.html 且工具事件显示截断而非参数不全',
      !existsSync(join(wsDir, 'cut.html'))
        && toolEvents.some((t) => t.ok === false && /截断/.test(String(t.summary || '')))
        && !toolEvents.some((t) => String(t.summary || '').includes('参数不全')),
      JSON.stringify(toolEvents.map((t) => t.summary)))
    check('下一轮 oneShotMaxTokens 生效并恢复出正文',
      truncCalls.length === 2 && Number(truncCalls[1]?.body.max_tokens || 0) > Number(truncCalls[0]?.body.max_tokens || 0)
        && evsTrunc.some((e) => e.delta && e.delta.includes('截断恢复完成')),
      JSON.stringify(truncCalls.map((c) => c.body.max_tokens)))

    console.log('\n== 任务节奏卡尾部注入：缓存位置固定、不偷改 high、闲聊不注入 ==')
    mode = 'digest-read'; requests.length = 0
    await runChat(base, H, 'conv_rhythm_vis', { ws_id: 'ws1', thinking: 'high', userText: '帮我生成一个古埃及金字塔动画' })
    const visCalls = requests.filter((r) => r.mode === 'digest-read')
    const cardMarker = '【本轮执行节奏 · 视觉骨架优先】'
    const findLastUser = (msgs) => { for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') return i; return -1 }
    const uIdx0 = findLastUser(visCalls[0].body.messages), uIdx1 = findLastUser(visCalls[1].body.messages)
    const contentStr = (m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
    check('视觉节奏卡在第 0、1 轮均注入在同一条 user 消息且仅一次（后续工具轮前缀不变）',
      visCalls.length === 3 && uIdx0 === uIdx1 && uIdx0 > 0
        && (contentStr(visCalls[0].body.messages[uIdx0]).split(cardMarker).length - 1) === 1
        && (contentStr(visCalls[1].body.messages[uIdx1]).split(cardMarker).length - 1) === 1
        && contentStr(visCalls[0].body.messages[uIdx0]) === contentStr(visCalls[1].body.messages[uIdx1]),
      JSON.stringify({ uIdx0, uIdx1 }))
    check('注入视觉骨架节奏卡后各轮 reasoning_effort 仍全部保持 high',
      visCalls.every((c) => c.body.reasoning_effort === 'high'),
      JSON.stringify(visCalls.map((c) => c.body.reasoning_effort)))
    mode = 'plain-final'; requests.length = 0
    await runChat(base, H, 'conv_rhythm_chat', { thinking: 'high', userText: '今天天气怎么样' })
    const chatCalls = requests.filter((r) => r.mode === 'plain-final')
    check('普通闲聊不注入任何执行节奏卡', !chatCalls[0].body.messages.some((m) => contentStr(m).includes('【本轮执行节奏')), '')
  } finally {
    await srv.close()
    await new Promise((r) => upstream.close(r))
  }
  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exitCode = 1 })
