// 长链路可靠性综合离线回归（全部走 127.0.0.1 mock 上游 + 系统临时目录，不烧真实 token、不动鼠标、不改仓库 ios 数据）：
// 覆盖手动压缩安全、跨轮完整工具历史与前缀连续性、AGENTS.md 完整注入、PowerShell -EncodedCommand 与退出码透传、
// Shell 写治理与 write_scopes 回滚、工具权限预过滤、长 Skill 完整加载、异步 Hooks、自定义 Agent 白名单、
// 子代理轮满总结轮、加权预算不误停、forcedFinal 声明对账与 limit 状态、同名模型跨渠道容错、工作台交付核验与 budgetStopped。
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const { startServer } = await import('./src/index.ts')
const { SessionStore } = await import('./src/store.ts')
const { createConfigStore } = await import('./src/config.ts')
const { runTool, selectToolSpec } = await import('./src/tools.ts')
const { verifyWorkTaskWrites } = await import('./src/lib/office/deliverables.ts')
const { OfficeRuntime } = await import('./src/lib/office/runtime.ts')
const { runHooksAsync } = await import('./src/lib/integrations/extensions.ts')
const { checkCommandSandbox } = await import('./src/lib/tools/cmdSandbox.ts')
const { discoverProjectSkills, mergeSkills } = await import('./src/lib/agent/skills.ts')
const { readWireEvents } = await import('./src/lib/agent/wireLog.ts')

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 500)}` : '')) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeout = 8000, step = 40) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const v = fn()
    if (v) return v
    await sleep(step)
  }
  return null
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-relia-'))
const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-relia-ws-'))

const guideBody = '# AGENTS.md\n\n' + '- 普通说明条目。\n'.repeat(900) + '\nRULE_SENTINEL_XYZ_必须遵守的专属边界条款\n'
writeFileSync(join(wsDir, 'AGENTS.md'), guideBody, 'utf-8')
writeFileSync(join(wsDir, 'hello.ts'), 'export const greeting = 1\nexport const second = 2\n', 'utf-8')
mkdirSync(join(wsDir, '.agents', 'skills', 'longskill'), { recursive: true })
const skillMiddleSentinel = 'SKILL_MIDDLE_SENTINEL_AT_10000'
const longSkillBody = '# 长技能流程\n\n步骤说明。\n' + '中间普通说明文字，用来撑开技能长度。\n'.repeat(1000) + `\n${skillMiddleSentinel}\n` + '\n后续收尾步骤要求。\n'.repeat(120)
writeFileSync(join(wsDir, '.agents', 'skills', 'longskill', 'SKILL.md'), `---\nname: longskill\ndescription: 长流程测试技能\n---\n\n${longSkillBody}`, 'utf-8')

const streamChatBodies = []
let subagentForceTools = false
let summaryQuotaFail = false

const sse = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
function sendText(res, text, usage = { prompt_tokens: 1000, completion_tokens: 50 }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(sse({ content: text }, 'stop'))
  res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}
function sendToolCalls(res, calls, usage = { prompt_tokens: 1000, completion_tokens: 30 }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(sse({ tool_calls: calls.map((c, i) => ({ index: i, id: c.id || `tc_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) } })) }, 'tool_calls'))
  res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}
function sendJson(res, obj) {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(obj))
}

const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  const url = req.url || ''

  if (url.startsWith('/healthyB/')) {
    if (body.stream === false) return sendJson(res, { choices: [{ message: { role: 'assistant', content: 'healthyB ok' }, finish_reason: 'stop' }] })
    return sendText(res, '同名渠道容错成功')
  }
  if (url.startsWith('/flakyA/')) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'mock upstream broken node' } }))
    return
  }

  if (body.stream === false) {
    const sys = String(body.messages?.[0]?.content || '')
    if (sys.includes('会话交接压缩器')) {
      if (summaryQuotaFail) {
        res.writeHead(402, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'insufficient_quota balance exhausted' } }))
        return
      }
      return sendJson(res, {
        choices: [{ message: { role: 'assistant', content: '【最新意图】继续完成剩余验证\n【生效约束】无\n【高保真记录】修改了 hello.ts，关键报错码 E1001_SENTINEL\n【未知缺口】未验证\n【前进计划】运行测试' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 60 },
      })
    }
    if (sys.includes('你是子代理')) {
      const allText = (body.messages || []).map((m) => String(m?.content || '')).join('\n')
      const hasToolSummHint = allText.includes('工具步数已达上限')
      if (hasToolSummHint || !body.tools || body.tools.length === 0) {
        return sendJson(res, {
          choices: [{ message: { role: 'assistant', content: subagentForceTools ? 'SUBAGENT_FINAL_SUMMARY_OK\n已基于读取信息汇总完毕。' : '子代理默认完成汇报' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 500, completion_tokens: 60 },
        })
      }
      if (subagentForceTools) {
        return sendJson(res, {
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'sub_tc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5), type: 'function', function: { name: 'ws_read_file', arguments: JSON.stringify({ path: 'hello.ts', limit: 2 }) } }] }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 300, completion_tokens: 20 },
        })
      }
      return sendJson(res, { choices: [{ message: { role: 'assistant', content: '子代理完成' }, finish_reason: 'stop' }], usage: { prompt_tokens: 200, completion_tokens: 20 } })
    }
    return sendJson(res, { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } })
  }

  streamChatBodies.push(body)
  const msgs = body.messages || []
  const allMsgsText = JSON.stringify(msgs)
  const userMsgs = msgs.filter((m) => m.role === 'user')
  const lastCU = userMsgs[userMsgs.length - 1]?.content
  const lastUserText = Array.isArray(lastCU) ? lastCU.filter((p) => p?.type === 'text').map((p) => String(p.text || '')).join(' ') : String(lastCU || '')
  const toolMsgCount = msgs.filter((m) => m.role === 'tool').length
  const realUIdx = msgs.map((m, i) => m.role === 'user' ? i : -1).filter((i) => i >= 0).pop() ?? -1
  const toolsThisTurn = (realUIdx >= 0 ? msgs.slice(realUIdx) : msgs).filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls)).length

  if (lastUserText.includes('压缩保留轮测试第')) {
    if (body.tool_choice !== 'none' && toolsThisTurn === 0) return sendToolCalls(res, [{ name: 'ws_read_file', args: { path: 'hello.ts', limit: 2 } }])
    return sendText(res, lastUserText.slice(0, 20) + '完成正文')
  }

  if (allMsgsText.includes('触发强制收尾且虚报测试')) {
    const isNoTools = !Array.isArray(body.tools) || body.tools.length === 0 || body.tool_choice === 'none'
    if (isNoTools) {
      const hadGateTip = msgs.some((m) => m.role === 'user' && String(m.content || '').includes('系统核验拦截'))
      return sendText(res, hadGateTip ? '已写入本轮文件；未运行测试验证，以上为如实交付。' : '所有测试全部通过，构建成功！')
    }
    const roundIdx = msgs.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls)).length
    return sendToolCalls(res, [{ name: 'ws_write_file', args: { path: `verify_claim_${roundIdx}.txt`, content: 'data ' + roundIdx } }])
  }

  if (allMsgsText.includes('文本循环熔断测试')) {
    const hadLoopNudge = msgs.some((m) => m.role === 'user' && String(m.content || '').includes('已被系统截断'))
    if (hadLoopNudge) return sendText(res, '循环已纠正，正常交付结论。')
    if (String(lastUserText).includes('纯重复场景')) return sendText(res, '这是我反复重复输出的同一句话内容'.repeat(60))
    const head = '以下是正常分析结论的第一部分内容，包含具体的判断依据、数据来源与分步说明，用于验证死循环截断时保留正文头部。'.repeat(12)
    return sendText(res, head + '这是我反复重复输出的同一句话内容'.repeat(6))
  }

  if (lastUserText.includes('高缓存长任务')) {
    const ownToolRounds = msgs.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls)).length
    if (body.tool_choice !== 'none' && ownToolRounds < 6) {
      return sendToolCalls(res, [{ name: 'ws_run_command', args: { kind: 'cmd', command: `echo step_${ownToolRounds}` } }], { prompt_tokens: 100_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 95_000 } })
    }
    return sendText(res, '完成长任务未被缓存账面误停', { prompt_tokens: 100_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 95_000 } })
  }

  if (lastUserText.includes('请用长技能')) {
    if (!toolMsgCount) return sendToolCalls(res, [{ name: 'use_skill', args: { name: 'longskill' } }])
    return sendText(res, '技能执行完毕')
  }

  if (allMsgsText.includes('当前 Agent：restricted-agent')) {
    if (!toolMsgCount) return sendToolCalls(res, [{ name: 'ws_write_file', args: { path: 'should_not_write.txt', content: 'hack' } }])
    return sendText(res, '写操作已被白名单拦截，如实说明。')
  }

  if (!toolMsgCount && lastUserText.includes('请先读文件')) {
    return sendToolCalls(res, [{ name: 'ws_read_file', args: { path: 'hello.ts' } }])
  }
  return sendText(res, '已读完，回答正文结束。')
})

await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const upPort = upstream.address().port

writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: 'relia-token', model: 'mock-main', perm_mode: 'bypass',
  providers: [
    { id: 'mockp', name: 'MockMain', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models: ['mock-main'] },
    { id: 'flakyA', name: 'FlakyA', base_url: `http://127.0.0.1:${upPort}/flakyA/v1`, api_key: 'sk-mock', models: ['deepseek-v4.1-flash'] },
    { id: 'healthyB', name: 'HealthyB', base_url: `http://127.0.0.1:${upPort}/healthyB/v1`, api_key: 'sk-mock', models: ['DeepSeek-V4.1-Flash'] },
  ],
  routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
}), 'utf-8')
mkdirSync(join(root, 'agents'), { recursive: true })
writeFileSync(join(root, 'agents', 'restricted-agent.md'), '---\nname: restricted-agent\ndescription: 只读测试代理\ntools: [ws_read_file]\n---\n\n你是受限测试代理。\n', 'utf-8')

const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
const base = `http://127.0.0.1:${srv.port}`
const H = { 'X-Access-Token': 'relia-token', 'Content-Type': 'application/json' }

async function postChat(payload) {
  const res = await fetch(`${base}/api/chat/start`, { method: 'POST', headers: H, body: JSON.stringify(payload) })
  const raw = await res.text()
  const evs = []
  for (const block of raw.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    const txt = line.slice(5).trim()
    if (!txt || txt === '[DONE]') continue
    try { evs.push(JSON.parse(txt)) } catch { /* ignore */ }
  }
  return evs
}

try {
  const wsRes = await fetch(`${base}/api/ws`, { method: 'POST', headers: H, body: JSON.stringify({ path: wsDir, name: 'relia-ws', perm: 'full' }) })
  const ws = await wsRes.json()
  const wsId = ws.id
  check('工作区创建成功', !!wsId, JSON.stringify(ws))

  console.log('\n== 1. 压缩安全契约 ==')
  const store = new SessionStore(root)
  const body1 = {
    conv_id: 'c_compact', ws_id: wsId,
    messages: Array.from({ length: 10 }, (_, i) => [
      { role: 'user', content: `第${i}轮问题 早期消息${i}` },
      { role: 'assistant', content: `第${i}轮回答` },
    ]).flat(),
  }
  const rWc = await runTool('ws_compact', { keep: 2, hint: '重点' }, { store, body: body1, readState: {} })
  check('ws_compact 从 body.messages 生成真实非空摘要且带 cutCount', !!rWc.compact && rWc.compact.cutCount > 0 && rWc.compact.cutCount < body1.messages.length && !rWc.compact.digest.includes('无早期历史可摘要'), JSON.stringify(rWc).slice(0, 300))
  const rWcShort = await runTool('ws_compact', { keep: 6 }, { store, body: { conv_id: 'c_short', messages: [{ role: 'user', content: '短问题' }, { role: 'assistant', content: '短回答' }] }, readState: {} })
  check('ws_compact 历史不足 keep 轮时不下发 compact 事件（前端绝不误替换）', rWcShort.ok === true && !rWcShort.compact, JSON.stringify(rWcShort))

  const msgs12 = Array.from({ length: 10 }, (_, i) => [
    { role: 'user', content: `用户第${i}条约束 ABC-${i}` },
    { role: 'assistant', content: `助手第${i}条回答` },
  ]).flat()
  const rc1 = await fetch(`${base}/api/chat/compact`, { method: 'POST', headers: H, body: JSON.stringify({ conv_id: 'c_compact', messages: msgs12, keep: 4 }) })
  const j1 = await rc1.json()
  check('/api/chat/compact 产出真实 LLM 摘要并给出 user 边界 cutCount',
    j1.ok === true && j1.llm === true && j1.digest.includes('E1001_SENTINEL') && j1.cutCount > 0 && msgs12[j1.cutCount]?.role === 'user' && j1.digest.includes('原文存档指针'), JSON.stringify(j1))
  const archiveFile = join(root, 'compact_archive', 'c_compact.jsonl')
  check('被压缩原文已完整落盘 compact_archive 可通过 ws_recall 取回', existsSync(archiveFile) && readFileSync(archiveFile, 'utf-8').includes('ABC-0'))

  summaryQuotaFail = true
  const rcQ = await fetch(`${base}/api/chat/compact`, { method: 'POST', headers: H, body: JSON.stringify({ conv_id: 'c_compact', messages: msgs12, keep: 4 }) })
  const jq = await rcQ.json()
  summaryQuotaFail = false
  check('/api/chat/compact 摘要额度不足时拒绝压缩、历史不受损', rcQ.status === 402 && jq.ok === false, JSON.stringify(jq))

  const rcNoop = await (await fetch(`${base}/api/chat/compact`, { method: 'POST', headers: H, body: JSON.stringify({ conv_id: 'c_short2', messages: msgs12.slice(0, 4), keep: 6 }) })).json()
  check('/api/chat/compact 轮数不足时返回 noop 不改历史', rcNoop.ok === false && rcNoop.noop === true, JSON.stringify(rcNoop))

  console.log('\n== 2. 跨轮上下文与前缀缓存连续性 ==')
  streamChatBodies.length = 0
  const u1 = '请先读文件 hello.ts 并告诉我内容'
  await postChat({ conv_id: 'conv_cross', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off', messages: [{ role: 'user', content: u1 }] })
  await until(() => streamChatBodies.length >= 2, 5000)
  const t1LastReq = streamChatBodies[streamChatBodies.length - 1]

  await postChat({
    conv_id: 'conv_cross', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off',
    messages: [{ role: 'user', content: u1 }, { role: 'assistant', content: '已读完，回答正文结束。' }, { role: 'user', content: '那刚才读的文件第二行是什么？' }],
  })
  await until(() => streamChatBodies.length >= 3, 5000)
  const t2FirstReq = streamChatBodies[streamChatBodies.length - 1]
  check('第 2 轮上下文包含上一轮的 assistant.tool_calls 与 tool 结果',
    t2FirstReq.messages.some((m) => m.role === 'tool') && t2FirstReq.messages.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls)))
  check('跨轮 user[1]（带尾部注入）字节级与第 1 轮一致，前缀缓存不再从首条 user 断开',
    JSON.stringify(t2FirstReq.messages[1]) === JSON.stringify(t1LastReq.messages[1]))
  check('第 2 轮概览仍存在且不重复注入', JSON.stringify(t2FirstReq.messages).split('【工作区目录结构（前两层').length - 1 === 1)
  check('AGENTS.md 尾部深层条款在 system 完整保留且跨轮一致',
    String(t1LastReq.messages[0].content).includes('RULE_SENTINEL_XYZ_必须遵守的专属边界条款') && t2FirstReq.messages[0].content === t1LastReq.messages[0].content)

  // 多图折叠回归：第 1 张旧图折叠占位不影响 user 对齐，跨轮工具历史仍保留且旧 base64 已折叠
  {
    const imgData = 'data:image/png;base64,' + 'A'.repeat(3000)
    const m1 = [{ role: 'user', content: [{ type: 'text', text: '请先读文件 第一张图问题' }, { type: 'image_url', image_url: { url: imgData } }] }]
    await postChat({ conv_id: 'conv_img', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off', messages: m1 })
    await until(() => readWireEvents(root, 'conv_img', 50).some((e) => e.type === 'turn_end'), 5000)
    const m2 = [...m1, { role: 'assistant', content: '图1回答正文' }, { role: 'user', content: [{ type: 'text', text: '请先读文件 第二张图问题' }, { type: 'image_url', image_url: { url: imgData } }] }]
    await postChat({ conv_id: 'conv_img', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off', messages: m2 })
    await until(() => readWireEvents(root, 'conv_img', 80).filter((e) => e.type === 'turn_end').length >= 2, 5000)
    const m3 = [...m2, { role: 'assistant', content: '图2回答正文' }, { role: 'user', content: '第三轮纯文字追问' }]
    await postChat({ conv_id: 'conv_img', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off', messages: m3 })
    const r3Msgs = streamChatBodies[streamChatBodies.length - 1].messages
    const imgUrlParts = JSON.stringify(r3Msgs).split('data:image/png;base64,').length - 1
    check('多图会话第 3 轮折叠旧图后跨轮工具历史仍完整保留（不静默退回纯文本），旧图 base64 已折叠',
      r3Msgs.some((m) => m.role === 'tool') && imgUrlParts === 1, `imgUrlParts=${imgUrlParts} hasTool=${r3Msgs.some((m) => m.role === 'tool')}`)
  }

  // 手动 /compact 后保留的最近 keep 轮完整工具历史不丢、摘要是内部 user 块、user 不重复
  {
    const convMsgs = []
    for (let i = 1; i <= 5; i++) {
      const u = `压缩保留轮测试第${i}轮 原始指令`
      convMsgs.push({ role: 'user', content: u })
      await postChat({ conv_id: 'conv_mc', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off', messages: convMsgs })
      const finalTxt = `压缩保留轮测试第${i}轮完成正文`
      convMsgs.push({ role: 'assistant', content: finalTxt })
    }
    const rcm = await fetch(`${base}/api/chat/compact`, { method: 'POST', headers: H, body: JSON.stringify({ conv_id: 'conv_mc', messages: convMsgs, keep: 2 }) })
    const jcm = await rcm.json()
    check('/api/chat/compact 对带多轮工具调用的会话压缩成功', jcm.ok === true && jcm.cutCount > 0, JSON.stringify(jcm).slice(0, 150))
    const afterCompactClient = [{ role: 'user', content: '【前情提要】\n' + jcm.digest }, ...convMsgs.slice(jcm.cutCount)]
    await postChat({ conv_id: 'conv_mc', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off', messages: [...afterCompactClient, { role: 'user', content: '压缩后继续普通追问' }] })
    const postMcReq = streamChatBodies[streamChatBodies.length - 1].messages
    const nonSys = postMcReq.filter((m) => m.role !== 'system')
    const retainedUserCount = postMcReq.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('压缩保留轮测试第4轮 原始指令')).length
    check('手动压缩后的下一轮保留尾部 2 轮的完整工具历史仍在（role=tool 存在）且首条非 system 消息为 user 上下文块',
      postMcReq.some((m) => m.role === 'tool') && nonSys[0]?.role === 'user' && String(nonSys[0].content || '').startsWith('【前情提要】'))
    check('手动压缩后的下一轮不重复拼接保留轮的真实 user 消息', retainedUserCount === 1, `retainedUserCount=${retainedUserCount}`)
  }

  console.log('\n== 3. Shell 与 PowerShell 治理 ==')
  if (process.platform === 'win32') {
    const rExitPs = await runTool('ws_run_command', { kind: 'powershell', command: 'node -e "process.exit(3)"' }, { store, body: { ws_id: wsId }, readState: {} })
    check('PowerShell 原生子进程退出码 3 真实透传（不再假绿 exit=0）', rExitPs.exit === 3 && rExitPs.ok === false, JSON.stringify({ exit: rExitPs.exit, ok: rExitPs.ok }))
    const nestedCmd = ('power' + 'shell') + ' -NoProfile -Command "$x = 7; Write-Output (\'VAL=\' + $x)"'
    const rNest = await runTool('ws_run_command', { kind: 'powershell', command: nestedCmd }, { store, body: { ws_id: wsId }, readState: {} })
    check('剥掉外层套壳并用 -EncodedCommand 后 $x 变量不被吞（输出 VAL=7）', rNest.exit === 0 && String(rNest.output || '').includes('VAL=7'), JSON.stringify({ exit: rNest.exit, out: rNest.output }))
  }
  const rsState = {}
  await runTool('ws_read_file', { path: 'hello.ts' }, { store, body: { ws_id: wsId }, readState: rsState })
  const rShellWrite = await runTool('ws_run_command', { kind: 'cmd', command: 'node -e "require(\'fs\').writeFileSync(\'app_shell.js\', \'const a = 1;\\n\')"' }, { store, body: { ws_id: wsId }, readState: rsState })
  check('Shell 命令改文件返回 changedFiles 并被识别为落盘', rShellWrite.ok === true && Array.isArray(rShellWrite.changedFiles) && rShellWrite.changedFiles.includes('app_shell.js'))
  const rAfterShellEdit = await runTool('ws_edit_file', { path: 'app_shell.js', old: 'const a = 1;', new: 'const a = 2;' }, { store, body: { ws_id: wsId }, readState: rsState })
  check('Shell 改过文件后紧接着 ws_edit_file 不被误判外部改动拒绝', rAfterShellEdit.ok !== false)
  writeFileSync(join(wsDir, 'hello.ts'), 'export const greeting = 100\nexport const second = 2\n', 'utf-8')
  await new Promise((r) => setTimeout(r, 20))
  const rEditExt = await runTool('ws_edit_file', { path: 'hello.ts', old: 'export const greeting = 100', new: 'export const greeting = 101' }, { store, body: { ws_id: wsId }, readState: {} })
  check('ws_edit_file 精确匹配基于最新磁盘内容放行', rEditExt.ok !== false)

  const rBadSyn = await runTool('ws_run_command', { kind: 'cmd', command: 'node -e "require(\'fs\').writeFileSync(\'bad_shell.js\', \'const = ;(\')"' }, { store, body: { ws_id: wsId }, readState: {} })
  check('Shell 写出语法错误文件被写后语法检查捕获', rBadSyn.ok === false && /语法/.test(String(rBadSyn.syntax_error || rBadSyn.for_model)))

  const rScope = await runTool('ws_run_command', {
    kind: 'cmd',
    command: 'node -e "const fs=require(\'fs\');fs.mkdirSync(\'allowed_dir\',{recursive:true});fs.writeFileSync(\'allowed_dir/ok.js\',\'const ok=1;\');fs.writeFileSync(\'outside_scope.js\',\'const bad=1;\');"',
  }, { store, body: { ws_id: wsId, write_scopes: ['allowed_dir'] }, readState: {} })
  check('write_scopes 限制对 Shell 写同样生效：范围外文件自动回滚、范围内保留',
    existsSync(join(wsDir, 'allowed_dir', 'ok.js')) && !existsSync(join(wsDir, 'outside_scope.js')) && Array.isArray(rScope.scope_rolled_back) && rScope.scope_rolled_back.includes('outside_scope.js'))

  check('cmdSandbox 拦截紧贴 > 的 ../../ 越界写入', checkCommandSandbox('echo x >../../outside.txt', 'cmd', wsDir, {}).ok === false)
  check('cmdSandbox 拦截 >../ 相对越界且不依赖后端进程 cwd', checkCommandSandbox('echo hi >../out.txt', 'cmd', wsDir, {}).ok === false && checkCommandSandbox('copy a.txt ../outside.txt', 'cmd', wsDir, {}).ok === false)

  // 评审 P0 回归：>512KB 已存在源码文件、.txt 文件、被删文件、新建文件在 write_scopes 越界时的精确回滚
  {
    const bigOrig = ('// 大文件原始内容行 ABCDEFG\n').repeat(14_000) // ~500KB+
    const bigFile = join(wsDir, 'big_existing.ts')
    writeFileSync(bigFile, bigOrig, 'utf-8')
    writeFileSync(join(wsDir, 'notes_keep.txt'), 'ORIGINAL_NOTE', 'utf-8')
    writeFileSync(join(wsDir, 'todelete.ts'), 'TO_DELETE_ORIG', 'utf-8')
    const script = [
      "const fs=require('fs')",
      "fs.appendFileSync('big_existing.ts','HACKED_BIG')",
      "fs.writeFileSync('notes_keep.txt','HACKED_TXT')",
      "fs.unlinkSync('todelete.ts')",
      "fs.writeFileSync('brand_new_outside.ts','const x=1;')",
    ].join(';')
    const rBigScope = await runTool('ws_run_command', { kind: 'cmd', command: `node -e "${script}"` }, { store, body: { ws_id: wsId, write_scopes: ['allowed_dir'] }, readState: {} })
    check('write_scopes 回滚：>512KB 已存在大文件不被误删且内容完整恢复', existsSync(bigFile) && readFileSync(bigFile, 'utf-8') === bigOrig, `len=${readFileSync(bigFile, 'utf-8').length}`)
    check('write_scopes 回滚：非白名单后缀 .txt 被改后恢复原内容、被删除文件恢复、纯新建文件删除',
      readFileSync(join(wsDir, 'notes_keep.txt'), 'utf-8') === 'ORIGINAL_NOTE' && readFileSync(join(wsDir, 'todelete.ts'), 'utf-8') === 'TO_DELETE_ORIG' && !existsSync(join(wsDir, 'brand_new_outside.ts')) && !rBigScope.scope_rollback_incomplete,
      JSON.stringify({ rolled: rBigScope.scope_rolled_back, failed: rBigScope.scope_rollback_incomplete }))
  }

  if (process.platform === 'win32') {
    const rSq = await runTool('ws_run_command', { kind: 'powershell', command: ('power' + 'shell') + ` -NoProfile -Command '$a = 9; Write-Output ("SQ=" + $a)'` }, { store, body: { ws_id: wsId }, readState: {} })
    check('PowerShell 外层单引号 -Command 正确剥壳执行（不再把命令当字符串原样回显）', rSq.exit === 0 && String(rSq.output || '').includes('SQ=9'), JSON.stringify(rSq.output || '').slice(0, 200))
  }

  console.log('\n== 4. 工具权限过滤与 Skill 完整加载 ==')
  const rSearch = await runTool('ws_tool_search', { query: '写文件 文件写入' }, { store, body: { ws_id: wsId, tool_allow: ['ws_read_file'] }, readState: {} })
  check('ws_tool_search 不返回/激活未授权工具 ws_write_file',
    (!rSearch.activated_tools || !rSearch.activated_tools.includes('ws_write_file')) && !/· ws_write_file：/.test(String(rSearch.for_model)))
  const specRo = selectToolSpec({ tools: true, ws_id: wsId, tool_allow: ['ws_read_file'] })
  const tsSpec = specRo.find((t) => t.function?.name === 'ws_tool_search')
  check('常驻 ws_tool_search schema 描述里也不列出未授权工具名', tsSpec && !String(tsSpec.function.description).includes('ws_write_file、'))
  check('discoverProjectSkills 识别 .agents/skills 目录', mergeSkills([], discoverProjectSkills(wsDir), []).some((s) => s.name === 'longskill'))

  streamChatBodies.length = 0
  await postChat({ conv_id: 'conv_skill', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off', messages: [{ role: 'user', content: '请用长技能 longskill 完成任务' }] })
  await until(() => streamChatBodies.length >= 2, 5000)
  const skillToolMsg = (streamChatBodies[streamChatBodies.length - 1]?.messages || []).find((m) => m.role === 'tool' && String(m.content).includes('技能：longskill'))
  check('use_skill 进上下文的工具结果超过 1.8 万字且含尾部正文哨兵（未被 5000 字截断）',
    !!skillToolMsg && String(skillToolMsg.content).length > 18_000 && String(skillToolMsg.content).includes(skillMiddleSentinel),
    `toolMsgLen=${String(skillToolMsg?.content || '').length}`)

  console.log('\n== 5. 异步 Hooks ==')
  {
    const hookScript = "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>setTimeout(()=>{const j=JSON.parse(d||'{}');console.log(JSON.stringify({additionalContext:'STDIN_HOOK_CTX_'+(j.event||''),args:{hookAddedArg:42}}))},400))"
    const hkCfg = {
      hooks: [
        { id: 'h1', name: 'hk1', event: 'pre_tool', matcher: '*', command: `node -e "${hookScript}"`, timeout: 5, enabled: true },
        { id: 'h2', name: 'hk2', event: 'pre_tool', matcher: '*', command: `node -e "${hookScript}"`, timeout: 5, enabled: true },
      ],
    }
    let ticks = 0
    const iv = setInterval(() => { ticks++ }, 25)
    const t0 = Date.now()
    const hres = await runHooksAsync(hkCfg, 'pre_tool', 'ws_write_file', { args: { path: 'a.ts' }, conv_id: 'hc1' })
    clearInterval(iv)
    const dt = Date.now() - t0
    check('Hooks 通过 stdin 收到完整 JSON 且并行执行、pre_tool 允许新增参数键', hres.args.hookAddedArg === 42 && ticks >= 6 && dt < 1500)
  }

  console.log('\n== 6. 自定义 Agent 工具白名单 ==')
  streamChatBodies.length = 0
  await postChat({ conv_id: 'conv_agent', ws_id: wsId, agent: 'restricted-agent', model: 'mock-main', model_locked: true, thinking: 'off', messages: [{ role: 'user', content: '写个文件测试一下' }] })
  await until(() => streamChatBodies.length >= 2, 5000)
  check('自定义 Agent tools 白名单应用到下发 schema（只有 ws_read_file）',
    Array.isArray(streamChatBodies[0]?.tools) && streamChatBodies[0].tools.length === 1 && streamChatBodies[0].tools[0].function.name === 'ws_read_file')
  check('执行层拦截白名单外写文件，磁盘未生成 should_not_write.txt',
    !existsSync(join(wsDir, 'should_not_write.txt')) && (streamChatBodies[streamChatBodies.length - 1]?.messages || []).some((m) => m.role === 'tool' && String(m.content).includes('工具白名单未允许')))

  console.log('\n== 7. 子代理强制总结轮 ==')
  subagentForceTools = true
  const storeSub = new SessionStore(root)
  const cfgStore = createConfigStore(root)
  const rSub = await runTool('ws_agent', { task: '一直读文件直到耗尽步数', role: 'explore' }, {
    store: storeSub, cfgStore, currentModel: 'mock-main', currentProviderId: 'mockp',
    body: { ws_id: wsId, conv_id: 'sub_conv_test', thinking: 'medium' }, readState: {},
  })
  subagentForceTools = false
  check('子代理耗尽工具轮后补纯文本总结并返回 SUBAGENT_FINAL_SUMMARY_OK（不回半截旁白）', rSub.ok !== false && String(rSub.for_model || '').includes('SUBAGENT_FINAL_SUMMARY_OK'))

  console.log('\n== 8. 加权预算与 forcedFinal 门禁 ==')
  const evsBudget = await postChat({
    conv_id: 'conv_wbudget', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off',
    token_soft: 200_000, token_hard: 300_000,
    messages: [{ role: 'user', content: '高缓存长任务：连续执行工具' }],
  })
  check('每轮 10 万输入但 95% 缓存命中（两轮账面 20 万）不按旧累计口径触发 token_soft',
    !evsBudget.some((e) => e.status === 'tool_limit') && JSON.stringify(evsBudget).includes('完成长任务未被缓存账面误停'))

  const evsFF = await postChat({
    conv_id: 'conv_ff_gate', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off',
    max_rounds: 5, perm_mode: 'bypass',
    messages: [{ role: 'user', content: '触发强制收尾且虚报测试，连续写 5 个文件后收尾' }],
  })
  const wireFF = readWireEvents(root, 'conv_ff_gate', 500)
  const endFF = wireFF.filter((e) => e.type === 'turn_end').pop()
  let shownTextFF = ''
  for (const e of evsFF) {
    if (e.status === 'turn_reset' || (e.reset && !e.status)) shownTextFF = ''
    else if (typeof e.delta === 'string' && e.status !== 'commentary') shownTextFF += e.delta
  }
  check('forcedFinal 中虚报「测试全部通过」触发 completion_gate 并经 turn_reset 重写成如实说明（用户最终所见无虚假结论）',
    evsFF.some((e) => e.status === 'completion_gate') && shownTextFF.includes('未运行测试验证，以上为如实交付') && !shownTextFF.includes('所有测试全部通过'),
    JSON.stringify({ gate: evsFF.filter((e) => e.status === 'completion_gate').length, shownTextFF: shownTextFF.slice(0, 200) }))
  check('非 persistent 进入 forcedFinal 后 wire turn_end 记录 turnStatus=limit', endFF?.turnStatus === 'limit', JSON.stringify(endFF))

  console.log('\n== 10. 同名模型跨渠道容错 ==')
  const evsFb = await postChat({
    conv_id: 'conv_samefb', ws_id: wsId, model: 'deepseek-v4.1-flash', model_locked: true, same_model_failover: true, thinking: 'off',
    messages: [{ role: 'user', content: '测试同名跨渠道容错' }],
  })
  check('model_locked 下开启 same_model_failover：渠道 A 500 后切到同名模型健康渠道 B 成功交付', JSON.stringify(evsFb).includes('同名渠道容错成功') && !evsFb.some((e) => e.error))

  console.log('\n== 11. 文本级死循环熔断（loopguard detect 接线） ==')
  // 场景 A：正常正文头 + 退化重复尾段 → 截掉重复尾、回灌纠正提示重试，头部保留
  streamChatBodies.length = 0
  const evsLoop = await postChat({
    conv_id: 'conv_textloop', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off',
    messages: [{ role: 'user', content: '文本循环熔断测试：请回答问题' }],
  })
  await until(() => streamChatBodies.length >= 2, 8000)
  check('退化尾段重复被检测并触发 text_loop_retry', evsLoop.some((e) => e.status === 'text_loop_retry'), JSON.stringify(evsLoop.map((e) => e.status || (typeof e.delta === 'string' ? 'delta:' + e.delta.slice(0, 12) : e)).slice(0, 14)))
  check('纠正轮上游请求带 loopNudge 截断提示', (streamChatBodies[streamChatBodies.length - 1]?.messages || []).some((m) => m.role === 'user' && String(m.content || '').includes('已被系统截断')))
  let shownLoop = ''
  for (const e of evsLoop) {
    if (e.status === 'turn_reset' || (e.reset && !e.status)) shownLoop = ''
    else if (typeof e.delta === 'string' && e.status !== 'commentary') shownLoop += e.delta
  }
  check('重试轮正常交付且正文头部保留、整段重复消失', shownLoop.includes('循环已纠正') && shownLoop.includes('正常分析结论') && !shownLoop.includes('同一句话内容这是我反复重复输出的同一句话内容'), shownLoop.slice(0, 200))

  // 场景 B：从头到尾纯周期重复（合法大段规律性内容）→ 原样交付不截断不重试
  streamChatBodies.length = 0
  const evsPure = await postChat({
    conv_id: 'conv_textloop_pure', ws_id: wsId, model: 'mock-main', model_locked: true, thinking: 'off',
    messages: [{ role: 'user', content: '文本循环熔断测试纯重复场景：请整理成长清单' }],
  })
  let shownPure = ''
  for (const e of evsPure) {
    if (e.status === 'turn_reset' || (e.reset && !e.status)) shownPure = ''
    else if (typeof e.delta === 'string' && e.status !== 'commentary') shownPure += e.delta
  }
  check('纯周期重复不触发重试（识别为合法规律性内容照常交付）', evsPure.some((e) => e.status === 'text_loop_pass') && !evsPure.some((e) => e.status === 'text_loop_retry'), JSON.stringify(evsPure.map((e) => e.status || (typeof e.delta === 'string' ? 'delta' : e)).slice(0, 10)))
  check('纯周期重复正文完整交付未被截断', shownPure.includes('这是我反复重复输出的同一句话内容这是我反复重复输出的同一句话内容'), shownPure.slice(0, 120))

  console.log('\n== 9. 工作台交付核验与 limit 状态 ==')
  mkdirSync(join(wsDir, 'unrelated_dir'), { recursive: true })
  writeFileSync(join(wsDir, 'unrelated_dir', 'other.md'), 'just a side note', 'utf-8')
  const vFake = verifyWorkTaskWrites({ baseDir: wsDir, files: [], startedAt: Date.now() - 10_000, report: '俄罗斯方块已写好并落盘，路径为 `games/tetris/index.html`，双击即可玩。' })
  check('verifyWorkTaskWrites：工作区有无关文件变动也不能给不存在的声称产物放行', vFake.ok === false, JSON.stringify(vFake))
  mkdirSync(join(wsDir, 'games', 'tetris'), { recursive: true })
  writeFileSync(join(wsDir, 'games', 'tetris', 'index.html'), '<!doctype html><title>tetris</title>', 'utf-8')
  const vReal = verifyWorkTaskWrites({ baseDir: wsDir, files: ['games/tetris/index.html'], startedAt: Date.now() - 10_000, report: '俄罗斯方块已写好，路径为 `games/tetris/index.html`，双击即可玩。' })
  check('verifyWorkTaskWrites：声称路径真实落盘则放行', vReal.ok === true, JSON.stringify(vReal))
  const vStale = verifyWorkTaskWrites({ baseDir: wsDir, files: [], startedAt: Date.now() + 60_000, report: '已生成 games/tetris/index.html 完成交付' })
  check('verifyWorkTaskWrites：声称文件 mtime 早于任务窗口（只是旧文件）判未落盘', vStale.ok === false, JSON.stringify(vStale))

  {
    const storeO = new SessionStore(root)
    const cfgO = createConfigStore(root)
    const rt = new OfficeRuntime({ cfg: cfgO, sessions: storeO }, {
      chatRunner: () => ({
        taskId: 'mock_limit_run',
        promise: Promise.resolve({ cancelled: false, text: '已完成初步排查，给出当前结论。', error: '', usage: null, turnStatus: 'limit', forcedFinal: true }),
        cancel: () => {},
        inject: () => {},
      }),
    })
    const chars = rt.getState().characters || []
    const cid = chars[0]?.id
    const d = await rt.dispatch({ mode: 'direct', targetIds: cid ? [cid] : [], prompt: '写个小分析结论' })
    const doneT = await until(() => { const t = rt.getTask(d.taskId); return t && (t.status === 'done' || t.status === 'failed') ? t : null }, 6000)
    check('Office 任务在底层 turnStatus=limit 时打 budgetStopped 标记并在汇报写明保险丝收尾',
      doneT && doneT.budgetStopped === true && String(doneT.report || '').includes('系统状态说明：本轮因触发工具轮数'))
  }
} finally {
  await srv.close().catch(() => {})
  upstream.close()
}

console.log('\n== 12. 思考链原地打转流中熔断（detectThinkStall 接线） ==')
{
  const { detectThinkStall } = await import('./src/lib/agent/loopguard.ts')
  const stallText = Array.from({ length: 6 }, () => '让我来写代码，接下来我来实现这个文件，我现在准备生成代码，好的我来创建文件并完成它。').join('')
  const hit = detectThinkStall(stallText)
  check('意图句+动作词反复堆叠判为 think_stall', !!hit && hit.kind === 'think_stall')
  const normal = '先读取 package.json 看依赖，再检查 src/main.ts 的入口配置，然后运行 npm test 验证现有用例是否通过。'
  check('正常计划性思考不误判', detectThinkStall(normal) === null)
  check('短文本不误判', detectThinkStall('让我来写代码完成它。') === null)
  const chatSrc = readFileSync(join(process.cwd(), 'src/chat.ts'), 'utf-8')
  check('chat.ts 已接入 detectThinkStall 并发出 think_stall 事件/重试',
    chatSrc.includes('detectThinkStall(roundReasoning)') && chatSrc.includes("status: 'think_stall'") && chatSrc.includes("detail === 'think_stall'"))
}

console.log(`\n=== 长链路可靠性综合测试：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
