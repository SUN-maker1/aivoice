import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { SessionStore } from './src/store.ts'
import { MemorySystem } from './src/lib/agent/memory.ts'
import { runMemoryPipeline } from './src/lib/agent/memoryPipeline.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-memory-pipeline-'))
const token = 'memory-pipeline-token'
let llmCalls = 0
const extractionPrompts = []
const upstream = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const payload = JSON.parse(raw)
  if (payload.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '已按记忆回答' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
    return
  }
  llmCalls++
  const system = String(payload.messages?.[0]?.content || '')
  const user = String(payload.messages?.[1]?.content || '')
  let content = ''
  if (system.includes('记忆提取器')) {
    extractionPrompts.push(user)
    content = user.includes('闲聊')
      ? JSON.stringify({ rollout_summary: '', rollout_slug: '', user_memory: '', project_memory: '' })
      : JSON.stringify({ rollout_summary: '用户要求先给结论，并确认项目构建方式。', rollout_slug: 'build-preference', user_memory: '用户偏好：先给结论，再展开细节。', project_memory: '项目A使用 pnpm 构建。' })
  } else {
    content = JSON.stringify({
      memory_summary: user.includes('范围：用户')
        ? '用户偏好：先给结论。'
        : '项目A：使用 pnpm 构建。',
    })
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({
    choices: [{ message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 100, completion_tokens: 40 },
  }))
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamPort = upstream.address().port
writeFileSync(join(root, 'config.json'), JSON.stringify({
  access_token: token, model: 'gpt-4o', memory_notes: ['旧偏好'],
  active: { provider: 'fake', model: 'gpt-4o' },
  providers: [{ id: 'fake', name: 'fake', base_url: `http://127.0.0.1:${upstreamPort}/v1`, api_key: 'test', models: ['gpt-4o'], model_meta: {} }],
  perm_mode: 'full', skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [],
}))
const sessions = new SessionStore(root)
for (const id of ['wsA', 'wsB']) sessions.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run(id, root, id, 'full')
const mem = new MemorySystem(sessions)
const manual = mem.add('手动记忆：回答使用中文', { scope: 'user', kind: 'preference' }).row
mem.add('项目A使用 TypeScript', { scope: 'project', scope_id: 'wsA', kind: 'project' })
mem.add('项目B使用 Go', { scope: 'project', scope_id: 'wsB', kind: 'project' })
const old = Date.now() - 10 * 60_000
sessions.sync({ convs: [
  { id: 'convA', title: '构建偏好', ts: old, ws: 'wsA', messages: [
    { role: 'user', content: '以后先给结论，另外 api_key=sk_test_1234567890abcdef 不要保存' },
    { role: 'assistant', content: '好的' },
    { role: 'user', content: '这个项目用什么构建？' },
  ] },
  { id: 'convB', title: '闲聊', ts: old, ws: 'wsB', messages: [
    { role: 'user', content: '闲聊一下' }, { role: 'assistant', content: '你好' }, { role: 'user', content: '今天天气不错' },
  ] },
] })
const srv = await startServer({ port: 0, dataDir: root, host: '127.0.0.1' })

console.log('\n== Codex 式记忆管线 ==')
const first = await runMemoryPipeline(srv.store, srv.sessions, { force: true })
check('空闲根会话完成第一阶段提取', first.extracted === 2, JSON.stringify(first))
check('提取输入已脱敏', extractionPrompts.every((p) => !p.includes('sk_test_1234567890abcdef')) && extractionPrompts.some((p) => p.includes('[REDACTED_SECRET]')))
const rollouts = srv.sessions.open().prepare('SELECT status FROM memory_rollouts ORDER BY conv_id').all()
check('无高信号会话记为 noop', rollouts.some((r) => r.status === 'succeeded') && rollouts.some((r) => r.status === 'noop'), JSON.stringify(rollouts))
check('用户与项目分别合并', first.consolidated === 2 && existsSync(join(root, 'memories', 'global', 'MEMORY.md')))
const textA = mem.injectText('wsA')
const textB = mem.injectText('wsB')
check('手动用户记忆与自动摘要同时注入', textA.includes('手动记忆：回答使用中文') && textA.includes('先给结论'))
check('项目 A 注入自身知识', textA.includes('项目A使用 TypeScript') && textA.includes('项目A：使用 pnpm'))
check('项目 B 不串项目 A 的自动摘要', !textB.includes('项目A：使用 pnpm') && textB.includes('项目B使用 Go'))
check('注入会累计手动记忆引用次数', mem.get(manual.id).hits > 0)

const beforeSecond = llmCalls
const second = await runMemoryPipeline(srv.store, srv.sessions)
check('未开启自动整理时不后台烧 token', second.extracted === 0 && second.consolidated === 0 && llmCalls === beforeSecond)
const res = await fetch(`http://127.0.0.1:${srv.port}/api/chat/start`, {
  method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
  body: JSON.stringify({ conv_id: 'chatMem', ws_id: 'wsA', tools: true, messages: [{ role: 'user', content: '按我的偏好回答' }] }),
})
const sse = await res.text()
check('真实对话请求包含记忆并可正常回答', sse.includes('已按记忆回答'))
check('记忆调用计入 usage_log', (srv.sessions.open().prepare("SELECT COUNT(*) AS n FROM usage_log WHERE kind='memory'").get()).n >= 2)
const apiList = await (await fetch(`http://127.0.0.1:${srv.port}/api/memories?scope=project&ws_id=wsA`, { headers: { 'X-Access-Token': token } })).json()
check('记忆列表 API 返回数组且兼容 ws_id', Array.isArray(apiList) && apiList.some((m) => m.content.includes('TypeScript')))
const migrateFirst = await (await fetch(`http://127.0.0.1:${srv.port}/api/memories/migrate`, { method: 'POST', headers: { 'X-Access-Token': token } })).json()
const migrate = await (await fetch(`http://127.0.0.1:${srv.port}/api/memories/migrate`, { method: 'POST', headers: { 'X-Access-Token': token } })).json()
check('旧记忆首次迁移后，重复迁移不重复计数', migrateFirst.added === 1 && migrate.added === 0, JSON.stringify({ migrateFirst, migrate }))

await srv.close()
await new Promise((resolve) => upstream.close(resolve))
sessions.close()
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}; process.exit(fail ? 1 : 0) }, 200)
