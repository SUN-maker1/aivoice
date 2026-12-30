// 前缀缓存大型回归（mock 上游，不连真实模型、不烧 token）：
//   A. OpenAI 兼容中转：跨轮 system+tools 字节级稳定、概览只注一次、压缩后重注、尾部不残留进历史、缓存键格式
//   B. Anthropic 显式断点：system/历史尾/工具三断点 + 请求拷贝不污染 payload（下轮 system 仍是字符串）
//   C. MCP 工具清单：按名排序、粘性缓存（配置不变不重列）、全体拉取失败保留旧清单兜底
//   D. 缓存参数按运营商剥离：严格站 400 剥参后，failover 换家重新带上 prompt_cache_key
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { getChatMcpSpecs, closeMcp } from './src/lib/integrations/mcpClient.ts'
import { applyCacheControl } from './src/lib/llm/promptcache.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const sseChunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const usageChunk = () => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`
const doneSse = (res, text) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  res.write(sseChunk({ content: text }, 'stop'))
  res.write(usageChunk())
  res.write('data: [DONE]\n\n')
  res.end()
}

const captured = [] // { url, body }
const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  captured.push({ url: req.url, body })
  // 非流式（摘要压缩路径）直接回 JSON
  if (body.stream === false) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '【目标与约束】测试摘要\n【已完成】做了A做了B' } }], usage: { prompt_tokens: 50, completion_tokens: 20 } }))
    return
  }
  if (req.url.startsWith('/v1/chat/completions')) {
    // 严格中转站：带缓存参数 400，剥参后 500（逼 failover）
    if (body.prompt_cache_key) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: "Unknown parameter: 'prompt_cache_key'. extra fields not permitted" } }))
      return
    }
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Hosted_vllmException: cannot connect to host' } }))
    return
  }
  doneSse(res, '正常完成')
})

async function readSSE(res) {
  const text = await res.text()
  const events = []
  for (const block of text.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    const raw = line.slice(5).trim()
    if (!raw || raw === '[DONE]') continue
    try { events.push(JSON.parse(raw)) } catch { /* ignore */ }
  }
  return events
}

async function chat(base, H, payload) {
  const r = await fetch(`${base}/api/chat/start`, { method: 'POST', headers: H, body: JSON.stringify(payload) })
  return readSSE(r)
}

async function main() {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const root = mkdtempSync(join(tmpdir(), 'aivoice-cachepx-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-cachepx-ws-'))
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    access_token: 'cachetoken', model: 'mock-model', perm_mode: 'bypass',
    providers: [
      { id: 'openai', name: 'OpenAI式', base_url: `http://127.0.0.1:${upPort}/openai/v1`, api_key: 'sk-mock', models: ['mock-model'] },
      { id: 'strict', name: '严格站', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models: ['mock-model-strict'] },
      { id: 'claude', name: 'Anthropic式', base_url: `http://127.0.0.1:${upPort}/anthropic/v1`, api_key: 'sk-mock', models: ['claude-x'] },
    ],
    routing: { model_locked: true },
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))
  const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'cachetoken', 'Content-Type': 'application/json' }
  try {
    const wsRes = await fetch(`${base}/api/ws`, { method: 'POST', headers: H, body: JSON.stringify({ path: wsDir, name: 'cache-ws', perm: 'full' }) })
    const ws = await wsRes.json()
    check('工作区创建成功', !!ws?.id, JSON.stringify(ws))

    // ================= A. OpenAI 兼容：跨轮前缀稳定 + 概览记账 =================
    console.log('\n== A. 系统前缀冻结 / 概览只注一次 / 压缩后重注 ==')
    captured.length = 0
    await chat(base, H, { conv_id: 'conv_pa', ws_id: ws.id, messages: [{ role: 'user', content: '第一条消息：看看这个工作区' }] })
    const r1 = captured[captured.length - 1].body
    const sys1 = JSON.stringify(r1.messages[0])
    const tools1 = JSON.stringify(r1.tools || [])
    const lastUser1 = String(r1.messages[r1.messages.length - 1]?.content || '')
    check('A1 缓存键格式 aivoice-<conv>-<model>', r1.prompt_cache_key === 'aivoice-conv_pa-mock-model', String(r1.prompt_cache_key))
    check('A1 system 是字符串且不含概览', typeof r1.messages[0].content === 'string' && !r1.messages[0].content.includes('目录结构'), String(r1.messages[0].content || '').slice(0, 120))
    check('A1 概览在尾部（首绑注入）', lastUser1.includes('工作区目录结构'), lastUser1.slice(-200))
    check('A1 默认 18 个核心工具（含精简 cu_desktop、视觉自检工具与 show_widget）', Array.isArray(r1.tools) && r1.tools.length === 18, String(r1.tools?.length))

    await chat(base, H, {
      conv_id: 'conv_pa', ws_id: ws.id,
      messages: [
        { role: 'user', content: '第一条消息：看看这个工作区' },
        { role: 'assistant', content: '看完了，结构很清楚。' },
        { role: 'user', content: '第二条消息：继续' },
      ],
    })
    const r2 = captured[captured.length - 1].body
    check('A2 跨轮 system 字节级一致', JSON.stringify(r2.messages[0]) === sys1, JSON.stringify(r2.messages[0]).slice(0, 120))
    check('A2 跨轮 tools 字节级一致', JSON.stringify(r2.tools || []) === tools1)
    // 新契约：跨轮恢复上一轮持久化上下文，概览与上轮尾部注入保留在原 user[1] 上不洗掉、不重复注；
    // 这样第 2 轮请求与第 1 轮最后请求的前缀能连续命中到上一轮 assistant 正文末尾（旧逻辑洗掉尾巴反而在 user[1] 分叉、历史全部重算 prefill）。
    check('A2 跨轮概览随历史保留且不重复注入', JSON.stringify(r2.messages).split('工作区目录结构').length - 1 === 1)
    check('A2 跨轮 user[1] 与第 1 轮请求字节一致（前缀连续可命中缓存）且保留服务端真实 assistant 回复',
      JSON.stringify(r2.messages[1]) === JSON.stringify(r1.messages[1]) && r2.messages[2]?.role === 'assistant' && r2.messages[2]?.content === '正常完成',
      String(r2.messages[2]?.content || '').slice(0, 60))

    // 大历史强制压缩：45 条 × 6000 字符 ≈ 9.4 万 token > 预算 6 万 → dropped>0 且摘要走 LLM（stream:false）
    const big = []
    for (let i = 0; i < 45; i++) {
      big.push({ role: 'user', content: `第${i}轮需求 ${'x'.repeat(6000)}` })
      big.push({ role: 'assistant', content: `第${i}轮答复 ${'y'.repeat(3000)}` })
    }
    await chat(base, H, { conv_id: 'conv_pa', ws_id: ws.id, messages: [...big, { role: 'user', content: '最后问一句' }] })
    const r3 = captured[captured.length - 1].body
    const lastUser3 = String(r3.messages[r3.messages.length - 1]?.content || '')
    check('A3 压缩后 system 仍字节级一致（摘要在尾部不在 system）', JSON.stringify(r3.messages[0]) === sys1)
    check('A3 前情提要在尾部', lastUser3.includes('前情提要'), lastUser3.slice(0, 200))
    check('A3 压缩窗口滑动后概览重新注入', lastUser3.includes('工作区目录结构'), lastUser3.slice(0, 200))

    // ================= B. Anthropic 显式断点 + 防污染 =================
    console.log('\n== B. Anthropic 断点（system/历史尾/工具）+ payload 防污染 ==')
    captured.length = 0
    await chat(base, H, { conv_id: 'conv_pb', ws_id: ws.id, model: 'claude-x', messages: [{ role: 'user', content: 'B轮1' }] })
    const b1 = captured[captured.length - 1].body
    const sysBlocks1 = b1.messages[0].content
    const tailMsg1 = b1.messages[b1.messages.length - 1]
    const markedSys = Array.isArray(sysBlocks1) && sysBlocks1.some((b) => b?.cache_control?.type === 'ephemeral')
    const markedTail = Array.isArray(tailMsg1?.content) && tailMsg1.content.some((b) => b?.cache_control?.type === 'ephemeral')
    const markedTool = Array.isArray(b1.tools) && b1.tools.some((t) => t?.cache_control?.type === 'ephemeral')
    check('B1 system 尾块断点', markedSys, JSON.stringify(sysBlocks1).slice(0, 200))
    check('B1 历史尾消息断点', markedTail, JSON.stringify(tailMsg1).slice(0, 200))
    check('B1 工具尾断点', markedTool)
    check('B1 不带 prompt_cache_key（显式缓存分支）', !('prompt_cache_key' in b1))

    await chat(base, H, {
      conv_id: 'conv_pb', ws_id: ws.id, model: 'claude-x',
      messages: [{ role: 'user', content: 'B轮1' }, { role: 'assistant', content: 'B答1' }, { role: 'user', content: 'B轮2' }],
    })
    const b2 = captured[captured.length - 1].body
    check('B2 中间历史消息不带断点', typeof b2.messages[1].content === 'string' && !JSON.stringify(b2.messages[1]).includes('cache_control'))
    check('B2 本轮重新打三处断点', Array.isArray(b2.messages[0].content) && b2.messages[0].content.some((x) => x?.cache_control?.type === 'ephemeral'))
    // 防污染（单元级，复刻 chat.ts 发送分支的拷贝+打标模式）：原 payload 必须一字不动，
    // 否则 failover 切到 OpenAI 兼容运营商时会把带 cache_control 的消息发给对方
    const fakePayload = { messages: [{ role: 'system', content: 'sys 文本' }, { role: 'user', content: 'hi' }], tools: [{ function: { name: 't1' } }] }
    const fakeSend = {
      ...fakePayload,
      messages: fakePayload.messages.map((m) => ({ ...m, content: Array.isArray(m?.content) ? m.content.map((b) => ({ ...b })) : m?.content })),
      tools: fakePayload.tools.map((t, i, arr) => (i === arr.length - 1 ? { ...t } : t)),
    }
    applyCacheControl(fakeSend.messages, fakeSend.tools)
    check('B2 打标不污染原 payload（system 仍字符串）', typeof fakePayload.messages[0].content === 'string' && fakePayload.messages[0].content === 'sys 文本')
    check('B2 打标不污染原 payload（工具无 cache_control）', !('cache_control' in fakePayload.tools[0]))

    // ================= C. MCP 工具清单：排序 / 粘性 / 失败兜底 =================
    console.log('\n== C. MCP 清单粘性缓存 / 排序归一 / 失败兜底 ==')
    const mcpScript = `
let buf=''
process.stdin.on('data',d=>{buf+=d;let i
while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1)
if(!line.trim())continue
let m;try{m=JSON.parse(line)}catch{continue}
if(m.method==='initialize')out(m.id,{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fake',version:'1'}})
else if(m.method==='tools/list')out(m.id,{tools:[
 {name:'zeta_tool',description:'Z 工具',inputSchema:{type:'object',properties:{q:{type:'string'}}}},
 {name:'alpha_tool',description:'A 工具',inputSchema:{type:'object',properties:{}}} ]})
else if(m.id!=null)out(m.id,{})}})
function out(id,result){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n')}
`
    const cfgMcp = { mcp_servers: [{ name: 'fake', command: process.execPath, args: ['-e', mcpScript], enabled: true }] }
    const s1 = await getChatMcpSpecs(cfgMcp)
    check('C1 拉到 2 个 MCP 工具', s1.length === 2, JSON.stringify(s1.map((t) => t.function.name)))
    check('C1 按名排序（zeta 在 alpha 后）', s1[0].function.name === 'mcp__fake__alpha_tool' && s1[1].function.name === 'mcp__fake__zeta_tool', s1.map((t) => t.function.name).join(','))
    const t0 = Date.now()
    const s2 = await getChatMcpSpecs(cfgMcp)
    check('C2 配置不变直接命中缓存（<50ms 不重列）', s2 === s1 && Date.now() - t0 < 50, `${Date.now() - t0}ms`)
    // 配置指纹变化 + 服务器已死（脚本立即退出）：重列失败必须保留旧清单兜底
    const s3 = await getChatMcpSpecs({ mcp_servers: [{ name: 'fake', command: process.execPath, args: ['-e', mcpScript + ';process.exit(1)'], env: { X: '1' }, enabled: true }] })
    check('C3 拉取失败保留旧清单（前缀不抖）', s3.length === 2 && s3[0].function.name === 'mcp__fake__alpha_tool', JSON.stringify(s3.map((t) => t.function.name)))
    // 配置清空：正常清空工具，不兜底
    const s4 = await getChatMcpSpecs({ mcp_servers: [] })
    check('C4 配置清空则清空工具', s4.length === 0)
    await closeMcp()

    // ================= D. 缓存参数按运营商剥离，failover 换家重试 =================
    console.log('\n== D. 缓存参数剥离按运营商记账 ==')
    // 锁模型下新契约不自动 failover；D 专测「未锁定自动模式」下换家重试时缓存键不跨家连坐，这里显式解锁
    const un = await fetch(`${base}/api/config`, { method: 'POST', headers: H, body: JSON.stringify({ routing: { model_locked: false } }) })
    check('D 前置显式解锁 model_locked 成功', (await un.json()).ok === true)
    captured.length = 0
    const evsD = await chat(base, H, { conv_id: 'conv_pd', ws_id: ws.id, model: 'mock-model-strict', messages: [{ role: 'user', content: 'D轮：走严格站' }] })
    const strictReqs = captured.filter((c) => c.url.startsWith('/v1/'))
    const openaiReqs = captured.filter((c) => c.url.startsWith('/openai/'))
    check('D 严格站首次带键被拒', strictReqs.length >= 1 && strictReqs[0].body.prompt_cache_key === 'aivoice-conv_pd-mock-model-strict')
    check('D 剥参后重试不再带键', strictReqs.length >= 2 && !strictReqs[1].body.prompt_cache_key)
    check('D 严格站 500 后 failover 到备用站', openaiReqs.length >= 1, JSON.stringify(captured.map((c) => c.url)))
    check('D 备用站重新带上缓存键（不连坐）', openaiReqs.some((c) => String(c.body.prompt_cache_key || '').startsWith('aivoice-conv_pd-')))
    check('D 最终拿到正文', evsD.some((e) => e.delta === '正常完成'), JSON.stringify(evsD.map((e) => e.status || e.delta || e.error)))

    console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  } finally {
    try { await srv.close() } catch { /* ignore */ }
    upstream.close()
  }
  setTimeout(() => process.exit(fail ? 1 : 0), 150)
}
main().catch((e) => { console.error(e); process.exit(2) })
