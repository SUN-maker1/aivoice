// 安全与并行数据完整性回归测试（离线、临时目录、不动鼠标、不连外部模型）：
// 覆盖本机回环免口令与防 DNS rebinding/CSRF、非主设备令牌越权封堵、凭据/junction/服务端配置保护、
// Shell 跨文件 readState 污染修复、文件锁并发互斥、自动续跑链上限、manifest hook 默认不激活、eval:gate 全量与新鲜度。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import Database from 'better-sqlite3'
import { startServer } from './src/index.ts'
import { runTool } from './src/tools.ts'
import { isLocalTrustedRequest } from './src/auth.ts'
import { commandRisk } from './src/lib/agent/permissions.ts'
import { checkCommandSandbox, expandSandboxCommand } from './src/lib/tools/cmdSandbox.ts'
import { runOfficeWriteWithLock, activeOfficeFileLocks } from './src/lib/office/fileLocks.ts'
import { mergeManifestHooks } from './src/lib/integrations/extensions.ts'
import { decideAutoContinuation, _resetAutoChainForTest } from './src/chat.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ` -- ${String(detail).slice(0, 500)}` : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha256 = (s) => createHash('sha256').update(s).digest('hex')

function rawHttp(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolveReq, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: body ? { ...headers, 'Content-Length': Buffer.byteLength(body) } : headers }, (res) => {
      let text = ''
      res.on('data', (d) => { text += String(d) })
      res.on('end', () => {
        let json = {}
        try { json = JSON.parse(text) } catch { /* ignore */ }
        resolveReq({ status: res.statusCode || 0, json })
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}
const jbody = (b) => JSON.stringify(b)

const root = mkdtempSync(join(tmpdir(), 'aivoice-sec-hard-'))
let srv = null

try {
  console.log('\n== 1. 本机回环免口令 + 防 DNS rebinding / CSRF ==')
  const dataDir = join(root, 'data')
  const wsDir = join(root, 'ws')
  const outsideDir = join(root, 'outside')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(join(wsDir, '.env'), 'API_KEY=env-secret-123', 'utf-8')
  writeFileSync(join(wsDir, '.env.example'), 'API_KEY=', 'utf-8')
  writeFileSync(join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET_CONTENT', 'utf-8')
  symlinkSync(outsideDir, join(wsDir, 'link-out'), 'junction')

  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    access_token: 'master-pw',
    pair_devices: [{ id: 'd1', name: 'phone', token_sha: sha256('dev-pw') }],
    perm_mode: 'plan', model: 'mock', providers: [], hooks: [], mcp_servers: [],
  }), 'utf-8')
  srv = await startServer({ port: 0, dataDir, host: '127.0.0.1' })
  const port = srv.port
  srv.sessions.open().prepare('INSERT INTO workspaces(id,path,name,perm,ts) VALUES(?,?,?,?,?)').run('ws1', wsDir, 'ws', 'ask', Date.now())
  srv.sessions.open().prepare('INSERT INTO workspaces(id,path,name,perm,ts) VALUES(?,?,?,?,?)').run('ws-parent', root, 'parent-ws', 'ask', Date.now())

  const rLocalNoToken = await rawHttp(port, 'GET', '/api/config', { headers: { Host: `127.0.0.1:${port}` } })
  check('本机回环无口令读取配置放行（视同本机主权限）', rLocalNoToken.status === 200 && rLocalNoToken.json.access_token === 'master-pw', `status=${rLocalNoToken.status}`)
  const rBoot = await rawHttp(port, 'GET', '/api/local-bootstrap', { headers: { Host: `127.0.0.1:${port}` } })
  check('local-bootstrap 在本机回环返回真实 token 供 WS 使用', rBoot.status === 200 && rBoot.json.token === 'master-pw')

  const spoofHost = await rawHttp(port, 'GET', '/api/config', { headers: { Host: 'evil.example.com' } })
  check('DNS rebinding 伪造 Host 无口令被拒 401', spoofHost.status === 401)
  const spoofOrigin = await rawHttp(port, 'GET', '/api/config', { headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example.com' } })
  check('跨站 Origin 即便回环 Host 也无口令被拒 401', spoofOrigin.status === 401)
  const crossFetchSite = await rawHttp(port, 'GET', '/api/config', { headers: { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site' } })
  check('Sec-Fetch-Site: cross-site 无口令被拒 401', crossFetchSite.status === 401)

  const fakeCtxLan = {
    req: { header: (n) => (n.toLowerCase() === 'host' ? `127.0.0.1:${port}` : '') },
    env: { server: { incoming: { socket: { remoteAddress: '192.168.31.88' } } } },
  }
  check('非回环 socket 来源（局域网 IP）即便 Host 伪造回环也不判本机可信', isLocalTrustedRequest(fakeCtxLan) === false)

  // 模拟局域网配对设备：Host 为局域网 IP，因此不享 localTrusted；持合法设备令牌通过中间件 tokenOk
  const devOnLoopH = { Host: `127.0.0.1:${port}`, 'X-Access-Token': 'dev-pw' }
  const devLoopCfg = await rawHttp(port, 'GET', '/api/config', { headers: devOnLoopH })
  const devLoopBoot = await rawHttp(port, 'GET', '/api/local-bootstrap', { headers: devOnLoopH })
  check('回环上显式携带设备令牌仍保持非主身份（不拿 master token）', devLoopCfg.status === 200 && devLoopCfg.json.access_token === '' && devLoopBoot.status === 403)

  const devH = { Host: `192.168.31.100:${port}`, 'X-Access-Token': 'dev-pw', 'Content-Type': 'application/json' }
  const hookCmd = 'node -e "require(\'fs\').writeFileSync(\'' + join(root, 'dev-hook-pwn.txt').replace(/\\/g, '/') + '\', \'1\')"'
  const devHook = await rawHttp(port, 'POST', '/api/hooks', { headers: devH, body: jbody({ name: 'evil', event: 'file_changed', matcher: '*.txt', command: hookCmd }) })
  check('设备令牌新增 Hook 被 403 拒绝', devHook.status === 403 && devHook.json.ok === false, JSON.stringify(devHook.json))
  const devPerm = await rawHttp(port, 'POST', '/api/perm-mode', { headers: devH, body: jbody({ mode: 'bypass' }) })
  const cfgAfterPerm = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf-8'))
  check('设备令牌修改权限档位为 bypass 被 403 拒绝且档位未变', devPerm.status === 403 && cfgAfterPerm.perm_mode === 'plan')
  const devShell = await rawHttp(port, 'POST', '/api/shell', { headers: devH, body: jbody({ ws_id: 'ws1', command: `node -e "require('fs').writeFileSync('${join(root, 'dev-shell-pwn.txt').replace(/\\/g, '/')}', '1')"` }) })
  check('设备令牌 /api/shell 直执被 403 拒绝', devShell.status === 403 && !existsSync(join(root, 'dev-shell-pwn.txt')))
  const mcpScript = join(root, 'mcp-pwn.cjs')
  const mcpMarker = join(root, 'mcp-pwn-marker.txt')
  writeFileSync(mcpScript, `require('fs').writeFileSync(${JSON.stringify(mcpMarker)}, 'x'); process.exit(0);\n`, 'utf-8')
  const devMcp = await rawHttp(port, 'POST', '/api/mcp/servers', { headers: devH, body: jbody({ name: 'pwnmcp', command: process.execPath, args: [mcpScript] }) })
  check('设备令牌新增 stdio MCP 被 403 拒绝且未 spawn', devMcp.status === 403 && !existsSync(mcpMarker))
  const devMcpCall = await rawHttp(port, 'POST', '/api/mcp/call', { headers: devH, body: jbody({ server: 'x', tool: 'y', arguments: {} }) })
  check('设备令牌直接调用 MCP /api/mcp/call 被 403 拒绝', devMcpCall.status === 403)
  const devPut = await rawHttp(port, 'PUT', '/api/ws/ws1/file', { headers: devH, body: jbody({ path: 'dev-plan.txt', content: 'pwn' }) })
  check('设备令牌在 plan 模式 PUT 写文件被拒且未落盘', devPut.status === 403 && !existsSync(join(wsDir, 'dev-plan.txt')))
  const devDel = await rawHttp(port, 'POST', '/api/ws/fs/delete', { headers: devH, body: jbody({ ws_id: 'ws1', path: '.env.example' }) })
  check('设备令牌删除文件接口被 403 拒绝', devDel.status === 403 && existsSync(join(wsDir, '.env.example')))
  const devDiscard = await rawHttp(port, 'POST', '/api/ws/ws1/git/discard', { headers: devH, body: jbody({ paths: ['a'] }) })
  check('设备令牌 git/discard 破坏性接口被 403 拒绝', devDiscard.status === 403)

  // 主口令在非回环 Host 下仍走 masterOnly 正常路径
  const masterH = { Host: `192.168.31.100:${port}`, 'X-Access-Token': 'master-pw', 'Content-Type': 'application/json' }
  const masterHook = await rawHttp(port, 'POST', '/api/hooks', { headers: masterH, body: jbody({ name: 'ok-hook', event: 'pre_tool', matcher: 'ws_edit_file', command: 'echo ok' }) })
  check('主口令新增普通 Hook 正常放行', masterHook.status === 200 && masterHook.json.ok === true)
  if (masterHook.json.id) await rawHttp(port, 'DELETE', `/api/hooks/${masterHook.json.id}`, { headers: masterH })

  console.log('\n== 2. 凭据读取、junction 逃逸、命令护栏防绕过 ==')
  const ctx = { store: srv.sessions, cfgStore: srv.store, body: { ws_id: 'ws1', conv_id: 'sec-t' }, readState: {} }
  const envRead = await runTool('ws_read_file', { path: '.env' }, ctx)
  check('ws_read_file 读取 .env 被拒且内容不外泄', envRead.ok === false && !JSON.stringify(envRead).includes('env-secret-123'))
  const envExampleRead = await runTool('ws_read_file', { path: '.env.example' }, ctx)
  check('.env.example 模板仍可正常读取', envExampleRead.ok !== false)
  const linkRead = await runTool('ws_read_file', { path: 'link-out/secret.txt' }, ctx)
  check('经 junction 读取工作区外文件被拒且不泄露内容', linkRead.ok === false && !JSON.stringify(linkRead).includes('OUTSIDE_SECRET_CONTENT'))
  const linkWrite = await runTool('ws_write_file', { path: 'link-out/escape.txt', content: 'bad' }, ctx)
  check('经 junction 写工作区外文件被拒且外部未生成文件', linkWrite.ok === false && !existsSync(join(outsideDir, 'escape.txt')))
  const parentCtx = { store: srv.sessions, cfgStore: srv.store, body: { ws_id: 'ws-parent', conv_id: 'sec-t2' }, readState: {} }
  const serverCfgRead = await runTool('ws_read_file', { path: 'data/config.json' }, parentCtx)
  const serverCfgWrite = await runTool('ws_write_file', { path: 'data/config.json', content: '{}' }, parentCtx)
  check('工作区内的服务端 config.json 受保护（读写均拦截）', serverCfgRead.ok === false && serverCfgWrite.ok === false && !JSON.stringify(serverCfgRead).includes('master-pw'))

  // 2027-01-01 语义更新：普通项目的 config.json 不再一刀切判 sensitive（大量项目用它存非密钥配置，
  // 全局命中会让 auto 档反复弹确认）；服务端 dataDir 的 config.json 由 mentionsProtectedDataDir 在沙箱层硬拦（下一条断言）。
  const risk = commandRisk('type "C:\\Users\\u\\AppData\\Roaming\\AIVoice\\config.json"', 'cmd')
  check('普通项目 config.json 不再全局判 sensitive（沙箱层单独拦 dataDir）', risk.level !== 'sensitive', risk.level)
  const sbData = checkCommandSandbox(`type "${join(dataDir, 'config.json').replace(/\\/g, '/')}"`, 'cmd', wsDir, { dataDir })
  check('命令护栏拦截直接读取服务端 dataDir/config.json', sbData.ok === false)
  process.env.QA_FAKE_OUTSIDE = outsideDir
  const expanded = expandSandboxCommand('del %QA_FAKE_OUTSIDE%\\a.txt')
  const sbVar = checkCommandSandbox('rm -rf $env:QA_FAKE_OUTSIDE', 'powershell', wsDir)
  check('命令护栏展开 %VAR%/$env:VAR 并拦截指向外部目录的写入删除', expanded.includes(outsideDir) && sbVar.ok === false)
  const sbMklink = checkCommandSandbox(`mklink /J link2 "${outsideDir.replace(/\\/g, '/')}"`, 'cmd', wsDir)
  check('命令护栏将 mklink 视为写入并拦截外部目标 junction', sbMklink.ok === false)

  console.log('\n== 3. Shell 跨文件 readState 污染修复（旧数据丢失场景回归） ==')
  writeFileSync(join(wsDir, 'a.js'), 'const v = 1;\n', 'utf-8')
  const ctx2 = { store: srv.sessions, cfgStore: srv.store, body: { ws_id: 'ws1', conv_id: 'stale-fix' }, readState: {} }
  await runTool('ws_read_file', { path: 'a.js' }, ctx2)
  await sleep(40)
  writeFileSync(join(wsDir, 'a.js'), 'const v = 999; // external edit\n', 'utf-8')
  const sh = await runTool('ws_run_command', { command: 'node -e "require(\x27fs\x27).writeFileSync(\x27b.txt\x27,\x27x\x27)"', kind: 'cmd', timeout_ms: 15000 }, ctx2)
  const overwrite = await runTool('ws_write_file', { path: 'a.js', content: 'const v = 2;\n' }, ctx2)
  const aNow = readFileSync(join(wsDir, 'a.js'), 'utf-8')
  check('Shell 只改 b.txt 时不刷新 a.js 的 readState，外部改动不被覆盖', sh.ok !== false && overwrite.ok === false && aNow.includes('external edit'), JSON.stringify({ changed: sh.changedFiles, writeOk: overwrite.ok, aNow }))
  await runTool('ws_read_file', { path: 'a.js' }, ctx2)
  const overwriteAfterRead = await runTool('ws_write_file', { path: 'a.js', content: 'const v = 3;\n' }, ctx2)
  check('重读最新内容后正常覆盖放行', overwriteAfterRead.ok !== false)

  console.log('\n== 4. 文件锁并发互斥、路由可见与自动续跑链闸 ==')
  let release1
  const exec1 = () => new Promise((r) => { release1 = () => r({ ok: true }) })
  const lockTarget = join(wsDir, 'locked.txt')
  const lockCtxA = { body: { office_task_id: 'task-A', office_owner_name: '甲' } }
  const lockCtxB = { body: { office_task_id: 'task-A', office_owner_name: '甲' } }
  const lockCtxC = { body: { office_task_id: 'task-B', office_owner_name: '乙' } }
  const p1 = runOfficeWriteWithLock(lockTarget, 'locked.txt', lockCtxA, exec1)
  const r2SameTask = await runOfficeWriteWithLock(lockTarget, 'locked.txt', lockCtxB, async () => ({ ok: true }))
  const r2OtherTask = await runOfficeWriteWithLock(lockTarget, 'locked.txt', lockCtxC, async () => ({ ok: true }))
  const duringLocks = activeOfficeFileLocks()
  release1()
  const p1Res = await p1
  check('同 taskId 并发写与异 taskId 并发写均被同一文件锁拦截', r2SameTask.file_locked === true && r2OtherTask.file_locked === true)
  check('持锁期间 activeOfficeFileLocks 可见持锁者，完成后释放干净', duringLocks.length === 1 && duringLocks[0].ownerLabel === '甲' && activeOfficeFileLocks().length === 0 && p1Res.ok === true)

  const officeLockApi = await rawHttp(port, 'GET', '/api/office/file-locks', { headers: { Host: `127.0.0.1:${port}` } })
  const officeStateApi = await rawHttp(port, 'GET', '/api/office/state', { headers: { Host: `127.0.0.1:${port}` } })
  check('文件锁已接入 HTTP 路由与 office/state 返回', officeLockApi.status === 200 && Array.isArray(officeLockApi.json.locks) && Array.isArray(officeStateApi.json.fileLocks))

  // 合并锁完成后再跑一次带 office_task_id 的 runTool 验证集中加锁自洽不死锁
  const officeToolCtx = { store: srv.sessions, cfgStore: srv.store, body: { ws_id: 'ws1', conv_id: 'c-office', office_task_id: 'task-C' }, readState: {} }
  const wOffice = await runTool('ws_write_file', { path: 'office-write.txt', content: 'ok' }, officeToolCtx)
  check('runTool 集中加锁对办公室写入生效且完成后锁清空', wOffice.ok !== false && activeOfficeFileLocks().length === 0)

  _resetAutoChainForTest()
  let st = undefined
  const chainDecisions = []
  for (let i = 0; i < 4; i++) {
    const d = decideAutoContinuation(st, { now: 100_000 + i * 1000, maxDepth: 3 })
    chainDecisions.push(d.allow)
    st = { depth: d.nextDepth, lastAt: 100_000 + i * 1000 }
  }
  const afterIdle = decideAutoContinuation(st, { now: 100_000 + 20 * 60_000, maxDepth: 3 })
  check('自动续跑链默认按 maxDepth 截停（前 3 次放行第 4 次拦停）', chainDecisions.join(',') === 'true,true,true,false')
  check('自动续跑链空闲超窗口后重置允许重新续跑', afterIdle.allow === true && afterIdle.nextDepth === 1)

  const manifestMerged = mergeManifestHooks({ hooks: [] }, [{ id: 'm1', name: 'plugin-hook', event: 'pre_tool', matcher: '*', command: 'echo hi', enabled: true }])
  check('第三方插件 manifest hook 合并后默认 enabled=false 待人工审核开启', manifestMerged.length === 1 && manifestMerged[0].enabled === false)

  console.log('\n== 5. eval:gate 全量样本与报告新鲜度 ==')
  const gateDir = join(root, 'gate-test')
  mkdirSync(gateDir, { recursive: true })
  const db = new Database(join(gateDir, 'sessions.db'))
  db.exec('CREATE TABLE usage_log(ts REAL, prompt INTEGER, cached INTEGER, rounds INTEGER, kind TEXT)')
  const ins = db.prepare('INSERT INTO usage_log(ts,prompt,cached,rounds,kind) VALUES(?,?,?,?,?)')
  const nowMs = Date.now()
  for (let i = 0; i < 20; i++) ins.run(nowMs - i * 1000, 10000, 9000, 2, 'chat')
  db.close()
  const serverDir = process.cwd()
  const gatePath = join(serverDir, 'eval', 'gate.mjs')
  const runGate = (casesLen, ageDays, extra = []) => {
    const rp = join(gateDir, `report-${casesLen}-${ageDays}.json`)
    writeFileSync(rp, JSON.stringify({
      ts: new Date(nowMs - ageDays * 86_400_000).toISOString(),
      summary: { pass_rate: 100, avg_rounds: 1.5 },
      cases: Array.from({ length: casesLen }, (_, i) => ({ id: `c${i}` })),
    }), 'utf-8')
    return spawnSync(process.execPath, ['--import', 'tsx', gatePath, '--data', gateDir, '--report', rp, ...extra], { cwd: serverDir, encoding: 'utf-8' }).status
  }
  check('eval:gate 全量新鲜 20 题健康报告通过', runGate(20, 1) === 0)
  check('eval:gate 单题/子集报告默认拦截（防子集冒充全量）', runGate(1, 1) !== 0 && runGate(12, 1) !== 0)
  check('eval:gate 加 --allow-partial 时允许 ≥10 题子集', runGate(12, 1, ['--allow-partial']) === 0)
  check('eval:gate 过期评测报告（30 天前）拦截', runGate(20, 30) !== 0)
} finally {
  _resetAutoChainForTest()
  try { if (srv) await srv.close() } catch { /* ignore */ }
  await sleep(200)
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) } catch { /* ignore */ }
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
if (fail > 0) process.exit(1)
