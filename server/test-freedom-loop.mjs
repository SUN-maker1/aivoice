// 自由度护栏回归：改后重跑同一命令不算死循环；新画面截图（即便 DOM 文字相同）不算无增益/原地打转。
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-freedom-loop-'))
const dataDir = join(root, 'data')
const wsDir = join(root, 'ws')
mkdirSync(dataDir, { recursive: true })
mkdirSync(wsDir, { recursive: true })
writeFileSync(join(wsDir, 'code.txt'), Array.from({ length: 120 }, (_, i) => `const value_${i + 1} = computeThing(${i + 1});`).join('\n') + '\n', 'utf-8')
const token = 'freedom-token'
const CMD = 'node -e "console.log(1)"'

let mode = 'cmd_after_write'
let planStep = 0
let shotCounter = 0
const seenToolTexts = []
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
const emitTools = (res, tools) => {
  tools.forEach((t, i) => {
    sse(res, { choices: [{ delta: { tool_calls: [{ index: i, id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } }] } }] })
  })
  sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
}

const upstream = createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return }
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw)
  for (const m of body.messages || []) {
    if (m.role === 'tool' && m.tool_call_id) seenToolTexts.push(String(m.content || ''))
  }
  planStep++
  const hasToolsFlag = Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== 'none'
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })

  if (mode === 'cmd_after_write') {
    const seq = [
      { name: 'ws_run_command', args: { command: CMD } },
      { name: 'ws_write_file', args: { path: 'note.txt', content: 'v1\n' } },
      { name: 'ws_run_command', args: { command: CMD } },
      { name: 'ws_edit_file', args: { path: 'note.txt', edits: [{ old: 'v1', new: 'v2' }] } },
      { name: 'ws_run_command', args: { command: CMD } },
      { name: 'ws_edit_file', args: { path: 'note.txt', edits: [{ old: 'v2', new: 'v3' }] } },
      { name: 'ws_run_command', args: { command: CMD } },
    ]
    if (planStep <= seq.length) {
      emitTools(res, [{ id: 'tc' + planStep, ...seq[planStep - 1] }])
      res.end('data: [DONE]\n\n')
      return
    }
  } else if (mode === 'overlap_loop' && hasToolsFlag && planStep <= 80) {
    const offsets = [1, 9, 17, 25, 33, 41]
    const off = offsets[(planStep - 1) % offsets.length]
    emitTools(res, [{ id: 'ov' + planStep, name: 'ws_read_file', args: { path: 'code.txt', offset: off, limit: 20 } }])
    res.end('data: [DONE]\n\n')
    return
  } else if (mode === 'overlap_loop') {
    sse(res, { choices: [{ delta: { content: 'STALL_LIMIT_DONE' }, finish_reason: 'stop' }] })
    res.end('data: [DONE]\n\n')
    return
  } else if (mode === 'many_screenshots' && planStep <= 6) {
    emitTools(res, [{ id: 'sc' + planStep, name: 'ws_browser', args: { action: 'view' } }])
    res.end('data: [DONE]\n\n')
    return
  }
  sse(res, { choices: [{ delta: { content: 'FREEDOM_DONE' }, finish_reason: 'stop' }] })
  res.end('data: [DONE]\n\n')
})

await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
  access_token: token, model: 'm', active: { provider: 'p', model: 'm' },
  providers: [{ id: 'p', name: 'p', base_url: `http://127.0.0.1:${upstream.address().port}/v1`, api_key: 'k', models: ['m'], model_meta: { m: { thinking: 'off' } } }],
  perm_mode: 'full', skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
}))
const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir })
const base = `http://127.0.0.1:${srv.port}`
srv.sessions.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run('w1', wsDir, 'w1', 'full')
const H = { 'X-Access-Token': token, 'Content-Type': 'application/json' }

async function runTurn(convId, opts = {}) {
  planStep = 0
  seenToolTexts.length = 0
  const res = await fetch(`${base}/api/chat/start`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ conv_id: convId, ws_id: 'w1', tools: true, thinking: 'off', max_rounds: 20, ...opts, messages: [{ role: 'user', content: 'run loop test' }] }),
  })
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = '', text = '', loopEvents = 0
  const limitReasons = []
  const seenLoop = new Set()
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx); buf = buf.slice(idx + 2)
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue
        const raw = line.slice(5).trim()
        if (!raw || raw === '[DONE]') continue
        const ev = JSON.parse(raw)
        if (ev.delta) text += ev.delta
        if (ev.status === 'tool_limit') limitReasons.push(String(ev.reason || ''))
        if (ev.status === 'tool_loop' && !seenLoop.has(ev.summary)) { seenLoop.add(ev.summary); loopEvents++ }
        if (ev.browser) {
          const bid = ev.browser.bridge_id
          setTimeout(() => {
            fetch(`${base}/api/browser/state`, {
              method: 'POST', headers: H,
              body: JSON.stringify({ conv_id: ev.browser.conv_id, state: { bridge_id: bid, screenshot: `data:image/jpeg;base64,IMG_${++shotCounter}`, text: '完全相同的DOM文本' } }),
            })
          }, 25)
        }
      }
    }
  }
  return { text, loopEvents, limitReasons }
}

const r1 = await runTurn('conv_cmd')
check('改文件后反复跑同一条命令 4 次全部真实执行、零防循环拦截',
  r1.text.includes('FREEDOM_DONE') && r1.loopEvents === 0 && readFileSync(join(wsDir, 'note.txt'), 'utf-8').trim() === 'v3',
  JSON.stringify(r1))
const cmdToolResults = seenToolTexts.filter((t) => t.includes('退出码'))
check('同参数命令返回 4 次真实执行结果且未被拦截', cmdToolResults.length >= 4 && !seenToolTexts.some((t) => t.includes('本次未执行')), JSON.stringify(seenToolTexts))

mode = 'many_screenshots'
const r2 = await runTurn('conv_shot')
const noGainWarnings = seenToolTexts.filter((t) => t.includes('无信息增益提示')).length
check('连续 6 次同参数截图（新画面、相同 DOM 文本）全部放行且无假无增益警告',
  r2.text.includes('FREEDOM_DONE') && r2.loopEvents === 0 && noGainWarnings === 0,
  JSON.stringify({ text: r2.text, loopEvents: r2.loopEvents, noGainWarnings }))

mode = 'overlap_loop'
const r3 = await runTurn('conv_overlap_loop', { thinking: 'persistent', max_rounds: undefined })
check('换行号反复重叠读同一段代码（persistent 档）被内容判重识别并在 ~35 轮内打转熔断，而非跑到 140 轮',
  r3.limitReasons.some((x) => x.includes('打转')) && r3.text.includes('STALL_LIMIT_DONE') && planStep <= 40,
  JSON.stringify({ planStep, limitReasons: r3.limitReasons, text: r3.text.slice(-120) }))
check('工具结果里给模型发过重复内容纠偏提醒', seenToolTexts.some((t) => t.includes('未计为进展')), '')

await srv.close()
await new Promise((r) => upstream.close(r))
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
