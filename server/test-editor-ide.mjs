// IDE 编辑器集成离线测试：行范围替换/围栏清洗/引用兜底等纯函数 + HTTP E2E
//（文件保存备份与回滚、mtime 冲突与强制覆盖、CRLF 保留、符号大纲/搜索、LSP 兜底、
//  内联 AI 改写围栏清洗与 kind='inline_edit' 记账、额度即停、计划模式拦截、chat editor_context 单轮注入与手动改动一次提醒）。
// 全部本地临时目录 + 127.0.0.1 mock 模型，零外部 API、零键鼠操作。
import http from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

let pass = 0
let fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ` -- ${detail}` : ''}`) }
}

let llmCalls = 0
let inlineBodies = []
let chatBodies = []

function sseText(text) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 300, completion_tokens: 30 } })}\n\ndata: [DONE]\n\n`
}

const upstream = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    if (body.model === 'inline-model') {
      llmCalls++
      inlineBodies.push(body)
      const promptText = JSON.stringify(body.messages)
      if (promptText.includes('触发额度不足')) {
        res.writeHead(429, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'insufficient quota 余额不足' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: '```ts\nexport function add(a: number, b: number) {\n  return a + b + 0\n}\n```' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 420, completion_tokens: 38 },
      }))
      return
    }
    // 主对话模型
    chatBodies.push(body)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(sseText('主对话已回复'))
  })
})

async function main() {
  const dataDir = mkdtempSync(join(tmpdir(), 'aivoice-ide-data-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-ide-ws-'))
  mkdirSync(join(wsDir, 'src'), { recursive: true })
  mkdirSync(join(wsDir, 'node_modules', 'pkg'), { recursive: true })

  // —— 纯函数断言 ——
  const {
    buildEditorContextBlock, recordEditorFileEdit, drainEditorFileEdits, _resetEditorContextForTest,
    extractWordAt, findTextReferences, buildInlineEditPrompt, cleanInlineCodeOutput,
    applyLineRangeReplacement, buildInlineDiffParts,
  } = await import('./src/lib/agent/editorContext.ts')
  const { fileOutline, workspaceSymbolSearch } = await import('./src/lib/agent/repomap.ts')

  check('编辑器上下文块：选区模式带行号范围与代码，纯光标模式带 ±6 行与 → 标记',
    buildEditorContextBlock({ path: 'src/a.ts', start_line: 2, end_line: 3, cursor_line: 2, text: 'l2\nl3' }, 'l1\nl2\nl3\nl4', 'src/a.ts').includes('第 2–3 行')
    && buildEditorContextBlock({ path: 'src/a.ts', cursor_line: 2 }, 'l1\nl2\nl3\nl4', 'src/a.ts').includes('2 →| l2'))
  _resetEditorContextForTest()
  recordEditorFileEdit('w1', 'src/a.ts', '编辑器手动保存')
  const d1 = drainEditorFileEdits('w1')
  const d2 = drainEditorFileEdits('w1')
  check('手动保存提醒只投递一次（消费即删，不每轮重发）', d1.includes('src/a.ts') && d2 === '')

  check('extractWordAt 提取光标处标识符（含中文/下划线）', extractWordAt('const myFn = 1', 1, 9) === 'myFn' && extractWordAt('const a = foo_1', 1, 13) === 'foo_1')

  writeFileSync(join(wsDir, 'src', 'refs_a.ts'), 'function fooBar() { return fooBar() }\nconst x = fooBar\n')
  writeFileSync(join(wsDir, 'src', 'refs_b.ts'), 'const foo = 1 // fooBar 与 foo 区分\n')
  writeFileSync(join(wsDir, 'node_modules', 'pkg', 'skip.ts'), 'const s = fooBar\n')
  const refs = findTextReferences(wsDir, 'fooBar')
  check('词边界引用兜底：不误配 foo 子串、不扫 node_modules、带行列与预览',
    refs.length === 4 && refs.every((r) => r.path.startsWith('src/')) && refs.some((r) => r.preview.includes('const x = fooBar')), JSON.stringify(refs))

  check('内联代码输出清洗剥掉 Markdown 围栏与 <code> 且保留缩进',
    cleanInlineCodeOutput('```ts\n  return 1\n```') === '  return 1' && cleanInlineCodeOutput('<code>  x = 2\n</code>') === '  x = 2')
  const rep = applyLineRangeReplacement('a\nb\nc\n', 2, 2, 'B1\nB2')
  const parts = buildInlineDiffParts('a\nb', 'a\nc')
  check('按行替换与 diff 分块正确（保留尾部空行结构）',
    rep.text === 'a\nB1\nB2\nc\n' && parts.some((p) => p.kind === 'add' && p.lines.includes('c')) && parts.some((p) => p.kind === 'del' && p.lines.includes('b')))
  const pm = buildInlineEditPrompt({ rel: 'src/a.ts', startLine: 2, endLine: 2, targetText: 'let x=1', beforeText: 'let a=0', afterText: 'let b=2', instruction: '加类型', mode: 'edit' })
  check('内联提示词明确行范围与禁围栏规则且只给前后文参考', pm.user.includes('第 2 行到第 2 行') && pm.system.includes('不要使用 Markdown 代码围栏'))

  writeFileSync(join(wsDir, 'src', 'shape.ts'), 'export function alphaOne() {}\nexport function alphaTwo() {}\nexport const betaVal = 1\n')
  const ol = fileOutline(readFileSync(join(wsDir, 'src', 'shape.ts'), 'utf8'), 'src/shape.ts')
  const wsSyms = workspaceSymbolSearch(wsDir, 'alpha')
  check('fileOutline 返回全部顶层符号行号，workspaceSymbolSearch 跨文件命中',
    ol.length === 3 && ol[0].name === 'alphaOne' && ol[0].line === 1 && wsSyms.length >= 2, JSON.stringify({ ol, wsSyms: wsSyms.length }))

  // —— HTTP E2E ——
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    access_token: 'idetoken',
    model: 'chat-model',
    inline_edit_model: 'inline-model',
    active: { provider: 'p1', model: 'chat-model' },
    perm_mode: 'auto',
    providers: [{ id: 'p1', name: 'MockP', base_url: `http://127.0.0.1:${upPort}/v1/chat/completions`, api_key: 'k', models: ['chat-model', 'inline-model'] }],
    routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))

  const { startServer } = await import('./src/index.ts')
  const srv = await startServer({ port: 0, dataDir, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'idetoken', 'Content-Type': 'application/json' }
  const req = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    return { status: r.status, json: await r.json().catch(() => null) }
  }

  try {
    const wsR = await req('POST', '/api/ws', { path: wsDir, name: 'ide-ws', perm: 'full' })
    const wsId = wsR.json?.id
    check('测试工作区创建成功', !!wsId, JSON.stringify(wsR.json))

    const initContent = 'export function add(a: number, b: number) {\n  return a + b\n}\nexport const r = add(1, 2)\n'
    writeFileSync(join(wsDir, 'src', 'calc.ts'), initContent)

    // CRLF 保存保留
    const crlfFile = join(wsDir, 'src', 'win.ts')
    writeFileSync(crlfFile, 'line1\r\nline2\r\n')
    const g0 = await req('GET', `/api/ws/${wsId}/file?path=src/win.ts`)
    check('GET 文件返回 mtime 供冲突检测', typeof g0.json?.mtime === 'number' && g0.json.mtime > 0)
    const putCrlf = await req('PUT', `/api/ws/${wsId}/file`, { path: 'src/win.ts', content: 'line1\nline2 changed\nline3', base_mtime: g0.json.mtime })
    const rawAfter = readFileSync(crlfFile, 'utf8')
    check('保存 CRLF 文件时保留 \\r\\n 行尾不整文件换行污染 diff', putCrlf.json?.ok === true && rawAfter.includes('\r\n') && !/(?<!\r)\n/.test(rawAfter))

    // 手动保存 + 回滚备份
    const f1 = await req('GET', `/api/ws/${wsId}/file?path=src/calc.ts`)
    const put1 = await req('PUT', `/api/ws/${wsId}/file`, { path: 'src/calc.ts', content: initContent.replace('a + b', 'a * b'), base_mtime: f1.json.mtime })
    check('PUT 保存成功且写入前备份了旧版本', put1.json?.ok === true && put1.json.backed_up === true)
    const rev = await req('POST', '/api/ws/revert', { ws_id: wsId, path: 'src/calc.ts' })
    check('编辑器手动保存进入回滚栈，可通过原 revert 接口还原', rev.json?.ok === true && readFileSync(join(wsDir, 'src', 'calc.ts'), 'utf8') === initContent, JSON.stringify(rev.json))

    // 冲突检测与强制覆盖
    const f2 = await req('GET', `/api/ws/${wsId}/file?path=src/calc.ts`)
    // 外部模拟其它工具写入改变 mtime
    await new Promise((r) => setTimeout(r, 25))
    writeFileSync(join(wsDir, 'src', 'calc.ts'), initContent + '// external edit\n')
    const stalePut = await req('PUT', `/api/ws/${wsId}/file`, { path: 'src/calc.ts', content: 'overwrite attempt', base_mtime: f2.json.mtime })
    check('文件被外部改动后用旧 mtime 保存返回 409 conflict 且不覆盖外部内容',
      stalePut.status === 409 && stalePut.json?.conflict === true && readFileSync(join(wsDir, 'src', 'calc.ts'), 'utf8').includes('external edit'))
    const forcePut = await req('PUT', `/api/ws/${wsId}/file`, { path: 'src/calc.ts', content: initContent, base_mtime: f2.json.mtime, force: true })
    check('用户明确强制覆盖时可保存（仍先备份）', forcePut.json?.ok === true && readFileSync(join(wsDir, 'src', 'calc.ts'), 'utf8') === initContent)

    // 大纲与符号搜索路由
    const olR = await req('GET', `/api/ws/${wsId}/outline?path=src/calc.ts`)
    check('GET /outline 返回 add 与 r 的行号', olR.json?.ok && olR.json.items.some((x) => x.name === 'add' && x.line === 1), JSON.stringify(olR.json))
    const symR = await req('GET', `/api/ws/${wsId}/symbols?q=alphaOne`)
    check('GET /symbols 搜索到 shape.ts 的 alphaOne', symR.json?.ok && symR.json.items.some((x) => x.name === 'alphaOne' && x.path === 'src/shape.ts'))

    // LSP 兜底路由
    const refR = await req('POST', '/api/ws/lsp', { ws_id: wsId, op: 'references', path: 'src/calc.ts', line: 4, character: 20 })
    check('POST /lsp references 无 LSP 时自动走文本兜底找到 add 引用', refR.json?.ok && refR.json.items.length >= 2 && refR.json.source !== 'lsp', JSON.stringify(refR.json).slice(0, 200))
    const defR = await req('POST', '/api/ws/lsp', { ws_id: wsId, op: 'definition', path: 'src/calc.ts', line: 4, character: 20 })
    check('POST /lsp definition 兜底返回 add 的定义位置', defR.json?.ok && defR.json.items.some((x) => x.line === 1), JSON.stringify(defR.json).slice(0, 200))
    const diagR = await req('POST', '/api/ws/lsp', { ws_id: wsId, op: 'diagnostics', path: 'src/calc.ts' })
    check('POST /lsp diagnostics 优雅返回可用性字段（不抛 500）', diagR.status === 200 && diagR.json?.ok === true && Array.isArray(diagR.json.items))

    // 内联 AI 改写：围栏清洗、scope 提示、不直接落盘、记账 kind='inline_edit'
    const il = await req('POST', '/api/ws/inline_edit', { ws_id: wsId, path: 'src/calc.ts', start_line: 1, end_line: 3, instruction: '简化实现', mode: 'edit' })
    check('内联改写剥围栏返回替换片段与 diff，且不直接改原文件（等用户接受）',
      il.json?.ok === true && !il.json.new_text.includes('```') && il.json.new_text.includes('return a + b + 0') && Array.isArray(il.json.parts) && readFileSync(join(wsDir, 'src', 'calc.ts'), 'utf8') === initContent, JSON.stringify(il.json).slice(0, 300))
    check('内联提示词只包含目标行与前后参考且标注精确行范围',
      inlineBodies.length === 1 && JSON.stringify(inlineBodies[0].messages).includes('第 1 行到第 3 行') && JSON.stringify(inlineBodies[0].messages).includes('待替换片段'))
    const db = new Database(join(dataDir, 'sessions.db'), { readonly: true })
    const logRow = db.prepare("SELECT model, prompt, completion, kind FROM usage_log WHERE kind='inline_edit' ORDER BY ts DESC LIMIT 1").get()
    db.close()
    check('内联调用按 inline-model 真实记账 kind=inline_edit 且 token 数对',
      logRow?.model === 'inline-model' && logRow.prompt === 420 && logRow.completion === 38, JSON.stringify(logRow))

    // 额度错误即停
    const ilQuota = await req('POST', '/api/ws/inline_edit', { ws_id: wsId, path: 'src/calc.ts', start_line: 1, end_line: 1, instruction: '触发额度不足', mode: 'edit' })
    check('内联改写遇额度不足返回明确错误且只调 1 次模型、文件不动',
      ilQuota.json?.ok === false && llmCalls === 2 && readFileSync(join(wsDir, 'src', 'calc.ts'), 'utf8') === initContent, JSON.stringify({ ok: ilQuota.json?.ok, llmCalls }))

    // 计划模式拦截
    await req('POST', '/api/perm-mode', { mode: 'plan' })
    const ilPlan = await req('POST', '/api/ws/inline_edit', { ws_id: wsId, path: 'src/calc.ts', start_line: 1, end_line: 1, instruction: '改代码', mode: 'edit' })
    check('计划模式下内联 AI 改写被本地拦截（AI 不可绕过只读）', ilPlan.json?.ok === false && String(ilPlan.json.error).includes('计划模式') && llmCalls === 2)
    await req('POST', '/api/perm-mode', { mode: 'auto' })

    // chat.ts 注入编辑器选区上下文（仅本轮）+ 手动保存提醒（仅一次）
    const runChat = async (msgs, extra = {}) => {
      const r = await fetch(`${base}/api/chat/start`, { method: 'POST', headers: H, body: JSON.stringify({ conv_id: 'ide_chat_' + Math.random().toString(36).slice(2, 8), model: 'chat-model', thinking: 'off', ws_id: wsId, messages: msgs, ...extra }) })
      await r.text()
    }
    // 上面保存后 drain 已在 inline_edit 之外没有消费过 editorFileEdits（inline_edit 预览不落盘；forcePut 记录过保存）
    await runChat([{ role: 'user', content: '帮我看看选中的这段' }], { editor_context: { path: 'src/calc.ts', cursor_line: 2, start_line: 1, end_line: 3 } })
    await runChat([{ role: 'user', content: '换个话题聊聊' }])
    const lastUserOf = (b) => {
      const ms = b.messages || []
      for (let i = ms.length - 1; i >= 0; i--) if (ms[i].role === 'user') return typeof ms[i].content === 'string' ? ms[i].content : JSON.stringify(ms[i].content)
      return ''
    }
    const u1 = lastUserOf(chatBodies[0])
    const u2 = lastUserOf(chatBodies[1])
    check('主对话首轮尾部收到编辑器选区现场块（含文件与行号）',
      u1.includes('【编辑器现场') && u1.includes('src/calc.ts') && u1.includes('第 1–3 行'), u1.slice(-400))
    check('编辑器上下文只注入当前轮，下一轮不重发',
      u2.includes('换个话题聊聊') && !u2.includes('【编辑器现场'), u2.slice(-300))
    check('手动保存提醒只附带一次给随后的主对话（首轮有、次轮无）',
      u1.includes('【外部/手动编辑提醒】') && !u2.includes('【外部/手动编辑提醒】'), `${u1.includes('【外部/手动编辑提醒】')} / ${u2.includes('【外部/手动编辑提醒】')}`)

    // 工作区外路径拒绝
    const badSave = await req('PUT', `/api/ws/${wsId}/file`, { path: '../../evil.txt', content: 'hack' })
    check('保存接口拒绝 ../ 路径穿越', badSave.status === 400 || badSave.json?.ok === false)
  } finally {
    try { await srv.close() } catch { /* ignore */ }
    upstream.close()
  }
  console.log(`\n=== IDE 编辑器集成离线测试：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => {
    try { rmSync(dataDir, { recursive: true, force: true }); rmSync(wsDir, { recursive: true, force: true }) } catch { /* ignore */ }
    process.exit(fail ? 1 : 0)
  }, 200)
}
main().catch((e) => { console.error(e); process.exit(2) })
