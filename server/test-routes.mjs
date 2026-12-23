// 资源型路由 HTTP 测试：直接用 Hono app.request，不起端口、不连外部。
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createApp } from './src/index.ts'
import { createServer } from 'node:http'
import { providerForModel } from './src/llm.ts'
import { createConfigStore, loadConfig, saveConfig, capsSave, capsClear } from './src/config.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}
const root = mkdtempSync(join(tmpdir(), 'aivoice-routes-'))
writeFileSync(join(root, 'config.json'), JSON.stringify({ access_token: 'testtoken', model: 'test-model', providers: [], skills: [], commands: [], hooks: [], memories: [] }))

async function main() {
  const { app, sessions } = createApp({ dataDir: root })
  const H = { 'X-Access-Token': 'testtoken', 'Content-Type': 'application/json' }
  const req = async (path, method = 'GET', body) => {
    const res = await app.request(path, { method, headers: H, body: body ? JSON.stringify(body) : undefined })
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { json = text }
    return { status: res.status, json }
  }

  console.log('\n== 鉴权 ==')
  const noAuth = await app.request('/api/skills')
  check('无口令 401', noAuth.status === 401)

  console.log('\n== 基础路由 ==')
  let r = await req('/api/health')
  check('health', r.status === 200 && r.json.ok === true)
  r = await req('/api/config')
  check('config 读', r.status === 200 && r.json.model === 'test-model')
  r = await req('/api/config/export')
  check('config 导出', r.ok !== false && !!r.json.config)

  console.log('\n== providers ==')
  r = await req('/api/providers', 'POST', { id: 'p1', name: '测试运营商', base_url: 'https://api.test/v1', api_key: 'secret123', models: ['m1', 'm2'] })
  check('新增 provider', r.json.ok === true)
  r = await req('/api/providers')
  check('provider 列表不泄 key', r.json.length === 1 && r.json[0].api_key === '***', JSON.stringify(r.json))
  r = await req('/api/providers/p1/model_meta', 'POST', { model: 'm1', ctx: 128000, thinking: 'low' })
  check('设置 model_meta', r.json.ok === true)
  r = await req('/api/active', 'POST', { provider: 'p1', model: 'm2' })
  check('手动选模型锁定', r.json.model_locked === true && r.json.model === 'm2' && r.json.config && r.json.config.model === 'm2')
  r = await req('/api/active', 'POST', { provider: 'p1', model: 'm1' })
  check('切模型同步运营商端点', r.json.config && r.json.config.base_url === 'https://api.test/v1' && r.json.config.active.provider === 'p1')
  r = await req('/api/providers/p1', 'DELETE')
  check('删除 provider', r.json.ok === true)

  console.log('\n== skills / commands / hooks ==')
  r = await req('/api/skills', 'POST', { name: 'pdf', desc: '处理 PDF', content: '# PDF 技能' })
  check('新增技能', r.json.ok === true && !!r.json.id)
  const skillId = r.json.id
  r = await req('/api/skills')
  check('技能列表', Array.isArray(r.json) && r.json.length === 1)
  r = await req(`/api/skills/${skillId}/toggle`, 'POST', {})
  check('技能开关', r.json.ok === true && r.json.enabled === false)
  r = await req(`/api/skills/${skillId}`, 'DELETE')
  check('删除技能', r.json.ok === true)

  r = await req('/api/commands', 'POST', { name: 'review', content: '审查 $ARGUMENTS' })
  check('新增命令', r.json.ok === true && !!r.json.id)
  const cmdId = r.json.id
  r = await req('/api/commands')
  check('命令列表', Array.isArray(r.json) && r.json.length === 1)
  r = await req(`/api/commands/${cmdId}`, 'DELETE')
  check('删除命令', r.json.ok === true)

  r = await req('/api/hooks', 'POST', { name: 'lint', event: 'pre_tool', command: 'echo ok' })
  check('新增 hook', r.json.ok === true && !!r.json.id)
  const hookId = r.json.id
  r = await req('/api/hooks')
  check('hook 列表', Array.isArray(r.json) && r.json.length === 1)
  r = await req(`/api/hooks/${hookId}/toggle`, 'POST', {})
  check('hook 开关', r.json.ok === true)
  r = await req(`/api/hooks/${hookId}`, 'DELETE')
  check('删除 hook', r.json.ok === true)

  console.log('\n== memories ==')
  r = await req('/api/memories', 'POST', { content: '用户喜欢深色主题', scope: 'user', kind: 'preference', tags: ['UI'] })
  check('新增记忆', r.json.ok === true && !!r.json.item)
  const memId = r.json.item?.id
  r = await req('/api/memories?scope=user')
  check('记忆列表', Array.isArray(r.json) && r.json.length === 1)
  r = await req(`/api/memories/${memId}/pin`, 'POST', {})
  check('记忆置顶', r.json.ok === true && r.json.item?.pinned === true)
  r = await req(`/api/memories/${memId}`, 'DELETE')
  check('删除记忆', r.json.ok === true)

  console.log('\n== kb ==')
  r = await req('/api/kb/docs', 'POST', { title: '测试文档', folder: 'docs', text: '这是知识库正文内容', source: 'test' })
  check('新增知识库文档', r.json.ok === true && r.json.id > 0)
  const kbId = r.json.id
  r = await req('/api/kb/docs?q=知识库')
  check('知识库检索', r.json.docs && r.json.docs.length >= 1)
  r = await req(`/api/kb/docs/${kbId}`)
  check('知识库读单条', r.json.id === kbId)
  r = await req(`/api/kb/docs/${kbId}`, 'DELETE')
  check('删除知识库文档', r.json.ok === true)

  console.log('\n== billing / perm-mode ==')
  r = await req('/api/billing/prices')
  check('单价表', r.json && typeof r.json === 'object')
  r = await req('/api/billing/usage')
  check('用量列表', Array.isArray(r.json.items))
  r = await req('/api/perm-mode', 'POST', { mode: 'auto' })
  check('权限模式', r.json.ok === true && r.json.mode === 'auto')

  console.log('\n== pair/push/mcp/tunnel ==')
  r = await req('/api/pair/code', 'POST', {})
  check('配对码生成', r.json.ok === true && r.json.code.length === 6)
  r = await req('/api/pair/list')
  check('配对列表', Array.isArray(r.json.devices))
  r = await req('/api/pair/toggle', 'POST', { enabled: true })
  check('配对开关', r.json.ok === true)
  r = await req('/api/push/subscribe', 'POST', { subscription: { endpoint: 'https://push.test/x' } })
  check('推送订阅', r.json.ok === true)
  r = await req('/api/push/unsubscribe', 'POST', { subscription: { endpoint: 'https://push.test/x' } })
  check('推送取消', r.json.ok === true)
  r = await req('/api/mcp')
  check('MCP 状态', r.json.ok === true && Array.isArray(r.json.servers))
  r = await req('/api/mcp/validate', 'POST', { name: 'test', command: 'node' })
  check('MCP 校验', r.json.ok === true)
  r = await req('/api/mcp/servers', 'POST', { name: 'srv1', command: 'node', args: ['x.js'] })
  check('MCP 新增', r.json.ok === true)
  r = await req('/api/mcp/servers/srv1/toggle', 'POST', {})
  check('MCP 开关', r.json.ok === true)
  r = await req('/api/mcp/servers/srv1', 'DELETE')
  check('MCP 删除', r.json.ok === true)

  console.log('\n== MCP 外部导入（粘贴文本 / 市场安装 / URL） ==')
  // Claude Desktop / Cursor 风格的 mcpServers 映射，经粘贴框以 text 上传
  r = await req('/api/mcp/servers/import', 'POST', { text: JSON.stringify({ mcpServers: { github: { command: 'node', args: ['gh.js'] } } }) })
  check('text 导入 mcpServers 映射', r.json.ok === true && r.json.results.length === 1 && r.json.results[0].name === 'github' && r.json.results[0].ok === true, JSON.stringify(r.json))
  // 市场条目的 config 是裸 name→cfg 映射，同样以 text 上传
  r = await req('/api/mcp/servers/import', 'POST', { text: JSON.stringify({ weather: { url: 'https://mcp.test/sse' } }) })
  check('text 导入裸映射（市场格式）', r.json.ok === true && r.json.results[0]?.ok === true, JSON.stringify(r.json))
  // servers 数组形态 + 字段原样保留
  r = await req('/api/mcp/servers/import', 'POST', { servers: [{ name: 'arr', command: 'node', env: { A: '1' } }] })
  check('servers 数组导入', r.json.ok === true && r.json.results[0]?.ok === true, JSON.stringify(r.json))
  // 重名跳过不报错
  r = await req('/api/mcp/servers/import', 'POST', { text: JSON.stringify({ mcpServers: { github: { command: 'node' } } }) })
  check('重名跳过', r.json.ok === true && r.json.results[0]?.ok === true && /已存在/.test(r.json.results[0]?.error || ''), JSON.stringify(r.json))
  // 坏 JSON / 无可用服务器
  r = await req('/api/mcp/servers/import', 'POST', { text: '{not json' })
  check('坏 JSON 拒绝', r.json.ok === false && !!r.json.error)
  r = await req('/api/mcp/servers/import', 'POST', { text: '{"x": {"note": "no command"}}' })
  check('无 command/url 拒绝', r.json.ok === false)
  // 导入结果真的落进配置
  r = await req('/api/mcp')
  const imported = (r.json.servers || []).map((s) => s.name)
  check('导入落库（github/weather/arr 均在）', imported.includes('github') && imported.includes('weather') && imported.includes('arr'), imported.join(','))
  for (const n of ['github', 'weather', 'arr']) await req(`/api/mcp/servers/${n}`, 'DELETE')
  // URL 导入：本地起个 HTTP 服务喂 mcpServers JSON
  const { createServer } = await import('node:http')
  const srv = createServer((q, s) => { s.setHeader('Content-Type', 'application/json'); s.end(JSON.stringify({ mcpServers: { fromurl: { command: 'node', args: ['u.js'] } } })) })
  await new Promise((res) => srv.listen(0, '127.0.0.1', res))
  const port = (srv.address() || {}).port
  r = await req('/api/mcp/servers/import-url', 'POST', { url: `http://127.0.0.1:${port}/mcp.json` })
  check('URL 导入成功', r.json.ok === true && r.json.results[0]?.name === 'fromurl' && r.json.results[0]?.ok === true, JSON.stringify(r.json))
  r = await req('/api/mcp/servers/import-url', 'POST', { url: 'ftp://x/mcp.json' })
  check('非 http(s) 链接拒绝', r.json.ok === false)
  await new Promise((res) => srv.close(res))
  await req('/api/mcp/servers/fromurl', 'DELETE')
  r = await req('/api/tunnel')
  check('隧道状态', r.json.ok === true)

  console.log('\n== tasks/jobs/plan/goal ==')
  r = await req('/api/tasks')
  check('任务列表', r.json.ok === true)
  r = await req('/api/jobs', 'POST', { title: '每天备份', time: '09:00', repeat: 'daily' })
  check('新增 job', r.json.ok === true && !!r.json.job?.id)
  r = await req('/api/jobs')
  check('job 列表', Array.isArray(r.json) && r.json.length >= 1)
  r = await req('/api/plan', 'POST', {})
  check('计划缺少参数返回 400', r.status === 400 && r.json.ok === false)
  r = await req('/api/plan', 'POST', { conv_id: 'c_plan', action: 'approve' })
  check('无计划时批准返回 404', r.status === 404 && r.json.ok === false)
  sessions.snapshotSave('c_plan', { plan: { title: '实施计划', steps: ['读取入口文件', '补充单元测试'], status: 'waiting', ts: Date.now() / 1000 } })
  r = await req('/api/plan?conv_id=c_plan')
  check('读取待批准计划', r.json.ok === true && r.json.plan?.status === 'waiting')
  r = await req('/api/plan', 'POST', { conv_id: 'c_plan', action: 'approve' })
  check('批准计划', r.json.ok === true && r.json.goal === '实施计划')
  r = await req('/api/plan?conv_id=c_plan')
  check('批准后快照翻转并带 announce', r.json.plan?.status === 'approved' && r.json.plan?.announce === true)
  r = await req('/api/goal', 'POST', {})
  check('目标接口', r.json.ok === true)
  r = await req('/api/tool_confirm', 'POST', {})
  check('工具确认接口（空请求返回过期错误，真实路由未被占位遮蔽）', r.json.ok === false && !!r.json.error)
  r = await req('/api/answer-choice', 'POST', {})
  check('选择卡接口（空请求返回过期错误）', r.json.ok === false && !!r.json.error)

  console.log('\n== 语音 / 生图参数校验 ==')
  r = await req('/api/asr', 'POST', {})
  check('ASR 非 multipart 返回 400', r.status === 400 && r.json.ok === false)
  r = await req('/api/tts', 'POST', {})
  check('TTS 空文本返回 400', r.status === 400 && r.json.ok === false)
  r = await req('/api/images', 'POST', {})
  check('生图缺描述返回 400', r.status === 400 && r.json.ok === false)
  r = await req('/api/diag/tools')
  check('工具诊断', r.json.ok === true)
  r = await req('/api/warm', 'POST', {})
  check('预热', r.json.ok === true)

  console.log('\n== files_shares ==')
  r = await req('/api/files_shares', 'POST', { id: 'fs1', path: '/tmp/a.txt', note: '笔记' })
  check('新增文件分享', r.json.ok === true)
  r = await req('/api/files_shares')
  check('文件分享列表', Array.isArray(r.json) && r.json.length === 1)
  r = await req('/api/files_shares/fs1', 'DELETE')
  check('删除文件分享', r.json.ok === true)

  console.log('\n== 同名模型运营商锁定与手动模型保留 ==')
  const upstreamSrv = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'up-only' }] })) })
  await new Promise((r) => upstreamSrv.listen(0, '127.0.0.1', r))
  const upPort = upstreamSrv.address().port
  const upBase = `http://127.0.0.1:${upPort}/v1`
  try {
    await req('/api/providers', 'POST', { id: 'pA', name: '甲运营商', base_url: upBase, api_key: 'k1', models: ['shared-rt'] })
    await req('/api/providers', 'POST', { id: 'pB', name: '乙运营商', base_url: upBase, api_key: 'k2', models: ['shared-rt'] })
    r = await req('/api/active', 'POST', { provider: 'pA', model: 'shared-rt' })
    check('选甲下共享模型', r.json.ok === true && r.json.config.active.provider === 'pA')
    r = await req('/api/active', 'POST', { provider: 'pA', model: 'manual-only' })
    check('active 选未在列表的模型自动补入该运营商', r.json.ok === true)
    r = await req('/api/providers/pA/refresh', 'POST', {})
    const afterRefresh = (await req('/api/providers')).json.find((x) => x.id === 'pA')
    check('刷新 /models 不冲掉手动模型且保留当前 active 模型',
      afterRefresh && afterRefresh.models.includes('up-only') && afterRefresh.models.includes('shared-rt') && afterRefresh.models.includes('manual-only'),
      JSON.stringify(afterRefresh?.models))
    const lockedCfg = { active: { provider: 'pA', model: 'shared-rt' }, providers: [{ id: 'pA', models: [] }, { id: 'pB', models: ['shared-rt'] }] }
    check('providerForModel：active 绑定甲时即使列表暂无也不借道同名乙家', providerForModel(lockedCfg, 'shared-rt')?.id === 'pA')
    check('providerForModel：非 active 模型仍按模型列表匹配', providerForModel({ active: { provider: 'pA', model: 'other' }, providers: lockedCfg.providers }, 'shared-rt')?.id === 'pB')
    check('连续刷新后 active 运营商仍未串到乙', (await req('/api/config')).json.active.provider === 'pA')

    // 模拟回合开始时持有旧 cfg 快照 → 用户中途加模型并切换 active → 回合末尾 capsSave 落盘
    const cs = createConfigStore(root)
    const staleSnap = loadConfig(cs)
    const latest = loadConfig(cs)
    const ant = latest.providers.find((p) => p.id === 'pA')
    ant.models = [...ant.models, 'added-during-chat']
    latest.active = { provider: 'pB', model: 'shared-rt' }
    saveConfig(cs, latest)
    capsSave(cs, staleSnap, 'pB', 'shared-rt', { tools: false })
    const afterCaps = loadConfig(cs)
    check('capsSave 只合并 model_caps，不回滚对话期间新增的模型与 active',
      afterCaps.providers.find((p) => p.id === 'pA')?.models.includes('added-during-chat') && afterCaps.active.provider === 'pB',
      JSON.stringify(afterCaps.active))
    check('capsSave 的 model_caps 结论已写入磁盘', Object.keys(afterCaps.model_caps || {}).length === 1)
    capsClear(cs, staleSnap, 'pB', 'shared-rt')
    const afterClear = loadConfig(cs)
    check('capsClear 同样只改 model_caps，不回滚最新 providers/active',
      afterClear.providers.find((p) => p.id === 'pA')?.models.includes('added-during-chat') && afterClear.active.provider === 'pB' && Object.keys(afterClear.model_caps || {}).length === 0)
  } finally {
    upstreamSrv.close()
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}; process.exit(fail ? 1 : 0) }, 100)
}
main().catch((e) => { console.error(e); process.exit(2) })
