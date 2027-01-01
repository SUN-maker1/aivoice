// FileChanged（WorkBuddy 对齐）离线测试：纯函数 + 真实 fs.watch + 真实 startServer HTTP Hooks CRUD。
// 不连外部模型、不动鼠标、不写仓库 ios 目录；外部改动只发生在系统临时目录工作区里。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const { SessionStore } = await import('./src/store.ts')
const { createConfigStore, loadConfig, saveConfig } = await import('./src/config.ts')
const { runTool } = await import('./src/tools.ts')
const { HOOK_EVENTS, EMITTED_HOOK_EVENTS, saveHook, hookHash, isHookTrusted, runHooksAsync } = await import('./src/lib/integrations/extensions.ts')
const {
  createFileWatchService, drainFileWatchNotes, _resetFileWatchForTest,
  matchFileWatchPattern, isWatchNoisePath, hookPathsScopeAllows, planFileWatchBindings,
} = await import('./src/lib/integrations/fileWatcher.ts')
const { startServer } = await import('./src/index.ts')

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ` -- ${String(detail).slice(0, 500)}` : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeout = 10000, step = 80) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    let v = null
    try { v = await fn() } catch { /* keep polling */ }
    if (v) return v
    await sleep(step)
  }
  return null
}
const qwin = (p) => `"${String(p).replace(/\\/g, '/')}"`

const root = mkdtempSync(join(tmpdir(), 'aivoice-file-changed-'))
let srv = null
let directWatcher = null

try {
  console.log('\n== 1. 纯函数与配置契约 ==')
  check('HOOK_EVENTS 与 EMITTED_HOOK_EVENTS 均注册 file_changed', HOOK_EVENTS.includes('file_changed') && EMITTED_HOOK_EVENTS.includes('file_changed'))

  const cfgForSave = { hooks: [] }
  const s1 = saveHook(cfgForSave, { name: '监听ts', event: 'file_changed', matcher: '*.ts', paths: ['src', ' src ', ''], command: 'echo hi', ws_id: 'ws1' })
  check('saveHook 保存 file_changed 的 paths/ws_id 并去空去重', s1.ok && cfgForSave.hooks[0].paths.join(',') === 'src' && cfgForSave.hooks[0].ws_id === 'ws1', JSON.stringify(cfgForSave.hooks))
  saveHook(cfgForSave, { id: s1.id, name: '监听ts', event: 'pre_tool', matcher: 'ws_edit_file', command: 'echo hi' }, s1.id)
  check('从 file_changed 改成工具事件时清理 paths/ws_id', cfgForSave.hooks[0].paths === undefined && cfgForSave.hooks[0].ws_id === undefined)
  const badSave = saveHook(cfgForSave, { name: 'bad', event: 'file_changed', command: '' })
  check('file_changed 缺少命令被拒绝', badSave.ok === false)

  check('matcher 支持 glob、逗号与竖线分隔及文件名匹配', (
    matchFileWatchPattern('*.ts', 'src/sub/a.ts') &&
    matchFileWatchPattern('src/**/*.ts', 'src/a.ts') &&
    matchFileWatchPattern('src/**/*.ts', 'src/x/y/a.ts') &&
    matchFileWatchPattern('foo.txt|bar.json', 'deep/foo.txt') &&
    matchFileWatchPattern('foo.txt|bar.json', 'bar.json') &&
    !matchFileWatchPattern('foo.txt', 'foo.txt.bak') &&
    !matchFileWatchPattern('foo', 'foobar.txt') &&
    matchFileWatchPattern('*', 'anything.xyz')
  ))
  check('噪声目录与临时/数据库文件被过滤，普通源码不误伤', (
    isWatchNoisePath('.git/refs/heads/main') &&
    isWatchNoisePath('node_modules/a/index.js') &&
    isWatchNoisePath('dist/app.js') &&
    isWatchNoisePath('src/a.editor-123.tmp') &&
    isWatchNoisePath('ios/sessions.db-wal') &&
    !isWatchNoisePath('src/index.ts') &&
    !isWatchNoisePath('package-lock.json')
  ))
  const wsRootForScope = join(root, 'scope-ws')
  check('paths 目录/文件/glob 范围过滤准确', (
    hookPathsScopeAllows({ paths: ['src'] }, join(wsRootForScope, 'src/a.ts'), wsRootForScope) &&
    !hookPathsScopeAllows({ paths: ['src'] }, join(wsRootForScope, 'docs/a.ts'), wsRootForScope) &&
    hookPathsScopeAllows({ paths: ['src/**/*.vue'] }, join(wsRootForScope, 'src/pages/A.vue'), wsRootForScope) &&
    hookPathsScopeAllows({ paths: [] }, join(wsRootForScope, 'anything.bin'), wsRootForScope)
  ))
  const planned = planFileWatchBindings([
    { id: 'h1', enabled: true, event: 'file_changed', paths: [] },
    { id: 'h2', enabled: true, event: 'file_changed', paths: [] },
    { id: 'h3', enabled: true, event: 'file_changed', paths: ['src'] },
  ], [{ id: 'w1', path: wsRootForScope }])
  check('相同工作区的无路径 hooks 合并为一个 watcher，paths 子目录单独绑定', planned.length === 2, JSON.stringify(planned))

  console.log('\n== 2. 真实 fs.watch：外部改动并行触发 + 防 AI 自触发 ==')
  _resetFileWatchForTest()
  const dataDir = join(root, 'data')
  const wsDir = join(root, 'ws')
  const scriptDir = join(root, 'scripts')
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(scriptDir, { recursive: true })

  const sessions = new SessionStore(dataDir)
  sessions.open().prepare('INSERT INTO workspaces(id,path,name,perm,ts) VALUES(?,?,?,?,?)').run('ws1', wsDir, 'fw-ws', 'full', Date.now())
  const cfgStore = createConfigStore(dataDir)

  // 栅栏脚本：A/B 各自落 ready 文件并等对方 ready（最多 4s）。串行执行必超时，并行执行立即互见成功。
  const barrierLog = join(scriptDir, 'barrier.jsonl')
  const makeBarrierScript = (tag, peerTag, outKind) => {
    const scriptPath = join(scriptDir, `${tag}.cjs`)
    const readyFile = join(scriptDir, `ready-${tag}.txt`)
    const peerReady = join(scriptDir, `ready-${peerTag}.txt`)
    const code = [
      "const fs = require('node:fs')",
      `const logPath = ${JSON.stringify(barrierLog)}`,
      `const readyFile = ${JSON.stringify(readyFile)}`,
      `const peerReady = ${JSON.stringify(peerReady)}`,
      `const tag = ${JSON.stringify(tag)}`,
      `const outKind = ${JSON.stringify(outKind)}`,
      'const raw = fs.readFileSync(0, "utf8")',
      'let j = {}; try { j = JSON.parse(raw) } catch {}',
      'fs.writeFileSync(readyFile, String(Date.now()))',
      'const t0 = Date.now()',
      'function tick() {',
      '  const ok = fs.existsSync(peerReady)',
      '  if (ok || Date.now() - t0 > 4000) {',
      `    fs.appendFileSync(logPath, JSON.stringify({ tag, barrierOk: ok, hook_event_name: j.hook_event_name, path: j.path, file_path: j.file_path, filesCount: Array.isArray(j.files) ? j.files.length : 0 }) + "\\n")`,
      '    if (outKind === "json") process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: "CTX-" + tag + " " + j.path } }))',
      `    else if (outKind === "plain") process.stdout.write("PLAIN-" + tag + " " + j.path)`,
      '    return',
      '  }',
      '  setTimeout(tick, 30)',
      '}',
      'tick()',
    ].join('\n')
    writeFileSync(scriptPath, code, 'utf-8')
    return `node ${qwin(scriptPath)}`
  }

  const cmdA = makeBarrierScript('hookA', 'hookB', 'json')
  const cmdB = makeBarrierScript('hookB', 'hookA', 'plain')
  saveConfig(cfgStore, {
    ...loadConfig(cfgStore),
    hooks: [
      { id: 'hA', name: 'HookA', enabled: true, event: 'file_changed', matcher: '*.txt', command: cmdA, timeout: 10 },
      { id: 'hB', name: 'HookB', enabled: true, event: 'file_changed', matcher: 'watch-me.txt,ai-write.txt', command: cmdB, timeout: 10 },
    ],
  })

  directWatcher = createFileWatchService(
    { store: cfgStore, sessions, dataDir },
    { debounceMs: 120, reconcileMs: 60_000, hookCooldownMs: 0, maxConcurrentHooks: 4 },
  )
  check('初始无 file_changed 路径错误', directWatcher.status().errors.length === 0 && directWatcher.status().watchers.length >= 1, JSON.stringify(directWatcher.status()))

  writeFileSync(join(wsDir, 'watch-me.txt'), 'external-1', 'utf-8')
  const barrierLines = await until(() => {
    if (!existsSync(barrierLog)) return null
    const lines = readFileSync(barrierLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    return lines.length >= 2 ? lines : null
  })
  check('外部修改文件触发两个匹配 Hook，载荷含 FileChanged 字段', !!barrierLines && barrierLines.every((l) => l.hook_event_name === 'FileChanged' && l.path === 'watch-me.txt'), JSON.stringify(barrierLines))
  check('两个命中 Hook 真并行执行（栅栏互见成功而非串行超时）', !!barrierLines && barrierLines.every((l) => l.barrierOk === true), JSON.stringify(barrierLines))

  const note1 = await until(() => drainFileWatchNotes('ws1') || null)
  check('钩子 additionalContext 与普通 stdout 连同外部改动提醒一起回注下一轮', !!note1 && note1.includes('watch-me.txt') && note1.includes('CTX-hookA') && note1.includes('PLAIN-hookB'), String(note1))
  check('尾注只消费一次，再次 drain 为空', drainFileWatchNotes('ws1') === '')
  const dispatchedAfterExternal = directWatcher.status().total_dispatched
  check('单文件突发多个事件被防抖合并，每个 Hook 只跑一轮', dispatchedAfterExternal === 2, String(dispatchedAfterExternal))

  // AI 工具写入与 AI Shell 写入都不应触发外部变更 Hook
  const writerScript = join(scriptDir, 'ai-shell-writer.cjs')
  writeFileSync(writerScript, `require('fs').writeFileSync(${JSON.stringify(join(wsDir, 'ai-cmd.txt'))}, 'from-ai-shell', 'utf8')\n`, 'utf-8')
  const toolCtx = { store: sessions, cfgStore, body: { ws_id: 'ws1', conv_id: 'conv-fw' }, readState: {} }
  const w1 = await runTool('ws_write_file', { path: 'ai-write.txt', content: 'ai v1' }, toolCtx)
  const e1 = await runTool('ws_edit_file', { path: 'ai-write.txt', edits: [{ old: 'ai v1', new: 'ai v2' }] }, toolCtx)
  const c1 = await runTool('ws_run_command', { command: `node ${qwin(writerScript)}`, kind: 'cmd', timeout_ms: 20000 }, toolCtx)
  check('AI 写文件/编辑/Shell 写命令本身执行成功', w1.ok !== false && e1.ok !== false && c1.ok !== false, JSON.stringify({ w1: w1.summary, e1: e1.summary, c1: c1.summary }))
  await sleep(1200)
  check('AI 自身写入被内部内容基线抑制，未触发 file_changed Hook', directWatcher.status().total_dispatched === dispatchedAfterExternal, JSON.stringify(directWatcher.status().recent.slice(0, 3)))
  check('AI 自身写入也没有留下外部改动提醒', drainFileWatchNotes('ws1') === '')

  writeFileSync(join(wsDir, 'ai-write.txt'), 'external-after-ai', 'utf-8')
  const afterAiExt = await until(() => directWatcher.status().total_dispatched > dispatchedAfterExternal ? directWatcher.status() : null)
  check('AI 写过后外部程序再改同一文件，能识别哈希变化并触发', !!afterAiExt)
  await until(() => { const n = drainFileWatchNotes('ws1'); return n.includes('ai-write.txt') ? n : null })

  const beforeTouch = directWatcher.status().total_dispatched
  utimesSync(join(wsDir, 'ai-write.txt'), new Date(), new Date(Date.now() + 1000))
  await sleep(700)
  check('仅改 mtime 不改文件字节不重复触发（防格式化器空转）', directWatcher.status().total_dispatched === beforeTouch)

  // paths 范围与噪声过滤实测
  const scopedScript = join(scriptDir, 'scoped.cjs')
  const scopedLog = join(scriptDir, 'scoped-log.json')
  writeFileSync(scopedScript, `const fs=require('fs');const raw=fs.readFileSync(0,'utf8');fs.writeFileSync(${JSON.stringify(scopedLog)}, raw);\n`, 'utf-8')
  saveConfig(cfgStore, (() => {
    const c = loadConfig(cfgStore)
    c.hooks = [...c.hooks.filter((h) => h.name !== 'scoped'), { id: 'hScoped', name: 'scoped', enabled: true, event: 'file_changed', matcher: '*.txt', paths: ['src'], command: `node ${qwin(scopedScript)}`, timeout: 10 }]
    return c
  })())
  directWatcher.sync()
  mkdirSync(join(wsDir, 'docs'), { recursive: true })
  mkdirSync(join(wsDir, 'src'), { recursive: true })
  mkdirSync(join(wsDir, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(wsDir, 'docs', 'outside.txt'), 'x1', 'utf-8')
  writeFileSync(join(wsDir, 'node_modules', 'pkg', 'ignored.txt'), 'x2', 'utf-8')
  await sleep(600)
  check('paths 外的文件与 node_modules 噪声不触发监听', !existsSync(scopedLog))
  writeFileSync(join(wsDir, 'src', 'ok.txt'), 'src-ok', 'utf-8')
  const scopedRaw = await until(() => existsSync(scopedLog) ? readFileSync(scopedLog, 'utf8') : null)
  const scopedJson = scopedRaw ? JSON.parse(scopedRaw) : null
  check('paths 内文件触发且传相对工作区的路径', scopedJson?.path === 'src/ok.txt', String(scopedRaw).slice(0, 300))
  directWatcher.dispose()
  directWatcher = null
  sessions.close?.()

  console.log('\n== 3. 真实 HTTP：Hooks CRUD 热同步监听与开关 ==')
  _resetFileWatchForTest()
  const dataDir2 = join(root, 'data-http')
  const wsDir2 = join(root, 'ws-http')
  mkdirSync(dataDir2, { recursive: true })
  mkdirSync(join(wsDir2, 'cfg'), { recursive: true })
  const httpHookScript = join(root, 'scripts', 'http-hook.cjs')
  const httpHookLog = join(root, 'scripts', 'http-hook.log')
  writeFileSync(httpHookScript, `const fs=require('fs');const raw=fs.readFileSync(0,'utf8');const j=JSON.parse(raw);fs.appendFileSync(${JSON.stringify(httpHookLog)}, j.path+'\\n');process.stdout.write('http-ack');\n`, 'utf-8')

  saveConfig(createConfigStore(dataDir2), { ...loadConfig(createConfigStore(dataDir2)), access_token: 'fw-token', perm_mode: 'auto', hooks: [] })
  srv = await startServer({ port: 0, dataDir: dataDir2, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'fw-token', 'Content-Type': 'application/json' }
  const httpJson = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }

  const wsRes = await httpJson('POST', '/api/ws', { path: wsDir2, name: 'http-fw', perm: 'full' })
  const wsId = wsRes.body?.id || wsRes.body?.ws?.id
  check('HTTP 创建工作区成功', !!wsId, JSON.stringify(wsRes.body))

  const created = await httpJson('POST', '/api/hooks', {
    name: 'HTTP监听', event: 'file_changed', matcher: '*.cfg', paths: ['cfg'],
    command: `node ${qwin(httpHookScript)}`, timeout: 10,
  })
  check('POST /api/hooks 创建 file_changed 成功并返回 id', created.body?.ok === true && !!created.body?.id, JSON.stringify(created.body))
  const hid = created.body.id
  const listed = await httpJson('GET', '/api/hooks')
  check('GET /api/hooks 持久化 paths 字段', Array.isArray(listed.body?.[0]?.paths) && listed.body[0].paths[0] === 'cfg', JSON.stringify(listed.body))

  const st1 = await httpJson('GET', '/api/hooks/file-watch/status')
  check('file-watch/status 显示活跃监听且无启动错误', st1.body?.ok === true && st1.body.watchers.length >= 1 && st1.body.errors.length === 0, JSON.stringify(st1.body))

  writeFileSync(join(wsDir2, 'cfg', 'a.cfg'), 'v1', 'utf-8')
  const hit = await until(() => existsSync(httpHookLog) && readFileSync(httpHookLog, 'utf8').includes('cfg/a.cfg') ? true : null)
  check('创建 Hook 后无需重启即监听外部文件变化', hit === true, existsSync(httpHookLog) ? readFileSync(httpHookLog, 'utf8') : 'no log')

  const beforeOff = existsSync(httpHookLog) ? readFileSync(httpHookLog, 'utf8') : ''
  const offRes = await httpJson('POST', `/api/hooks/${hid}/toggle`)
  const stOff = await httpJson('GET', '/api/hooks/file-watch/status')
  check('停用 Hook 立即撤掉文件 watcher', offRes.body?.enabled === false && stOff.body.watchers.length === 0, JSON.stringify(stOff.body))
  writeFileSync(join(wsDir2, 'cfg', 'a.cfg'), 'v2', 'utf-8')
  await sleep(700)
  check('停用期间文件改动不触发脚本', readFileSync(httpHookLog, 'utf8') === beforeOff)

  const onRes = await httpJson('POST', `/api/hooks/${hid}/toggle`)
  check('重新启用 Hook 自动恢复 watcher', onRes.body?.enabled === true && (await httpJson('GET', '/api/hooks/file-watch/status')).body.watchers.length >= 1)

  await httpJson('DELETE', `/api/hooks/${hid}`)
  check('删除 Hook 后 watcher 清零且列表清空', (await httpJson('GET', '/api/hooks/file-watch/status')).body.watchers.length === 0 && (await httpJson('GET', '/api/hooks')).body.length === 0)
} finally {
  try { directWatcher?.dispose() } catch { /* ignore */ }
  try { if (srv) await srv.close() } catch { /* ignore */ }
  _resetFileWatchForTest()
  await sleep(200)
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) } catch { /* Windows 临时文件句柄释放延迟 */ }
}

console.log('\n== 钩子哈希信任与新增事件 ==')
{
  const cfg = {}
  const saved = saveHook(cfg, { name: 'trust', event: 'pre_tool', matcher: 'ws_write_file', command: 'echo ok' })
  const h = cfg.hooks.find((x) => x.id === saved.id)
  check('saveHook 写入 reviewed_hash 且与内容一致', !!h.reviewed_hash && h.reviewed_hash === hookHash(h) && isHookTrusted(h))
  h.command = 'echo tampered'
  check('外部篡改命令后哈希失配 → 不再可信', !isHookTrusted(h) && hookHash(h) !== h.reviewed_hash)
  h.command = 'echo ok'
  check('还原内容后哈希恢复一致', isHookTrusted(h))
  check('无 reviewed_hash 的旧钩子兼容放行', isHookTrusted({ event: 'pre_tool', matcher: '*', command: 'echo legacy' }))
  check('EMITTED 补齐 permission_request/subagent/interrupt，pre/post_compact 可阻断',
    ['permission_request', 'subagent_start', 'subagent_stop', 'interrupt'].every((e) => EMITTED_HOOK_EVENTS.includes(e)))
  const res = await runHooksAsync({ hooks: [{ ...h, command: 'echo tampered', reviewed_hash: h.reviewed_hash, enabled: true }] }, 'pre_tool', 'ws_write_file', { args: {} })
  check('失配钩子运行时不执行（无日志）', Array.isArray(res.logs) && res.logs.length === 0)
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
if (fail > 0) process.exit(1)
