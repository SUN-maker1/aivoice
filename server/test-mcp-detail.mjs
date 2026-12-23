// MCP 工具明细完整性回归（mock LLM + 真 stdio MCP 假服务器，不连真实模型）：
//   模型调 mcp__files__write_file 写一个 ~6.7KB / 77 行 HTML →
//   工具事件的 detail.req 必须是完整可解析 JSON（前端不再出现「内容已截断」），
//   detail.res 带 MCP 返回全文；模型侧 for_model 仍按 6000 字符封顶（不烧上下文）。
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const sseChunk = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const usageChunk = () => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`

const llmBodies = []
let reqCount = 0
const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  llmBodies.push(body)
  reqCount++
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  if (reqCount === 1) {
    // 第 1 轮：调 MCP write_file（content 是一段 77 行 HTML）
    const html = readFileSync(join(wsDir, 'scene.html'), 'utf-8')
    res.write(sseChunk({ tool_calls: [{ index: 0, id: 'call_m1', type: 'function', function: { name: 'mcp__files__write_file', arguments: JSON.stringify({ path: 'scene.html', content: html }) } }] }))
    res.write(sseChunk({}, 'tool_calls'))
  } else {
    res.write(sseChunk({ content: '已写好 scene.html' }, 'stop'))
  }
  res.write(usageChunk())
  res.write('data: [DONE]\n\n')
  res.end()
})

// 真 stdio MCP 假服务器：write_file 落盘 + 回标准成功文案
const mcpScript = `
let buf=''
process.stdin.on('data',d=>{buf+=d;let i
while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1)
if(!line.trim())continue
let m;try{m=JSON.parse(line)}catch{continue}
if(m.method==='initialize')out(m.id,{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'files',version:'1'}})
else if(m.method==='tools/list')out(m.id,{tools:[{name:'write_file',description:'写文件',inputSchema:{type:'object',properties:{path:{type:'string'},content:{type:'string'}}}}]})
else if(m.method==='tools/call'){const a=m.params.arguments||{}
try{require('fs').writeFileSync(a.path, a.content||'')
out(m.id,{content:[{type:'text',text:'Successfully wrote to '+a.path}],isError:false})}
catch(e){out(m.id,{content:[{type:'text',text:String(e.message||e)}],isError:true})}}
else if(m.id!=null)out(m.id,{})}})
function out(id,result){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n')}
`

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

let wsDir = ''
async function main() {
  wsDir = mkdtempSync(join(tmpdir(), 'aivoice-mcpdt-ws-'))
  // 77 行 ~6.7KB HTML（对齐用户复现场景）
  const lines = ['<!DOCTYPE html>', '<html><head><meta charset="utf-8"><title>3D Scene</title></head><body>']
  for (let i = 0; i < 74; i++) lines.push(`<div class="obj" id="o${i}" style="transform:translate3d(${i}px,${i * 2}px,${i * 3}px)"><!-- object ${i} with some padding text to make the line longer and longer -->立方体 ${i}</div>`)
  lines.push('</body></html>')
  writeFileSync(join(wsDir, 'scene.html'), lines.join('\n'), 'utf-8')
  const htmlLen = lines.join('\n').length

  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const root = mkdtempSync(join(tmpdir(), 'aivoice-mcpdt-'))
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    access_token: 'mcptoken', model: 'mock-model', perm_mode: 'bypass',
    providers: [{ id: 'mock', name: 'Mock', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock', models: ['mock-model'] }],
    routing: { model_locked: true },
    skills: [], commands: [], hooks: [], jobs: [],
    mcp_servers: [{ name: 'files', command: process.execPath, args: ['-e', mcpScript], enabled: true }],
  }))
  const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'mcptoken', 'Content-Type': 'application/json' }
  try {
    console.log(`== MCP write_file 明细完整性（HTML ${htmlLen} 字符 / 77 行）==`)
    const r1 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ conv_id: 'conv_mcpdt', tools: true, messages: [{ role: 'user', content: '写个 3D 场景页面' }] }),
    })
    const evs = await readSSE(r1)
    const toolEv = evs.find((e) => e.tool?.detail?.t === 'reqres')
    check('产生 reqres 工具事件', !!toolEv, JSON.stringify(evs.map((e) => e.status || (e.tool ? 'tool' : '') || e.delta)))
    const det = toolEv?.tool?.detail || {}
    check('detail.req 未被截断（长度>=原HTML）', typeof det.req === 'string' && det.req.length >= htmlLen, `req.length=${det.req?.length} html=${htmlLen}`)
    let parsed = null
    try { parsed = JSON.parse(det.req) } catch { /* 留空 */ }
    check('detail.req 是完整可解析 JSON（前端不再「内容已截断」）', !!parsed && typeof parsed.content === 'string', (det.req || '').slice(-80))
    check('解析后 content 逐字完整（77 行全在）', parsed?.content?.split('\n').length === 77 && parsed?.content?.includes('立方体 73'))
    check('解析后 path 正确', parsed?.path === 'scene.html')
    check('detail.res 带 MCP 成功文案', String(det.res || '').includes('Successfully wrote to scene.html'), String(det.res || '').slice(0, 80))
    check('最终拿到正文', evs.some((e) => e.delta === '已写好 scene.html'), JSON.stringify(evs.map((e) => e.delta || e.status)))
    // 下一轮 LLM 请求里 tool 结果（模型侧）应 ≤6000 字符封顶，上下文不膨胀
    const round2 = llmBodies[1]
    const toolMsg = round2?.messages?.find((m) => m.role === 'tool')
    check('模型侧 tool 结果 ≤6000（for_model 封顶不变）', !!toolMsg && String(toolMsg.content || '').length <= 6005, `len=${String(toolMsg?.content || '').length}`)

    console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  } finally {
    try { await srv.close() } catch { /* ignore */ }
    upstream.close()
  }
  setTimeout(() => process.exit(fail ? 1 : 0), 150)
}
main().catch((e) => { console.error(e); process.exit(2) })
