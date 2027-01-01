// 本地工具单元测试：直接调 runTool，不起服务、不连真实模型、不烧 token。
// 用法：node --import tsx test-tools.mjs   （或在 server/ 下 npx tsx test-tools.mjs）
// 目的：给 TS 后端迁移建立「可回归的安全网」，每补一个工具就加一组断言。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { SessionStore } from './src/store.ts'
import { runTool } from './src/tools.ts'
import { workspacePathBaseRule } from './src/lib/agent/workspaceContext.ts'
import { archiveAppend } from './src/lib/agent/histarchive.ts'
import { resolveTurnBaseMaxTokens, resolveStreamBudgetMs } from './src/lib/llm/thinkingWire.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-ts-test-'))
const store = new SessionStore(root)
const db = store.open()
db.prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)')
  .run('wstest', root, '测试工作区', 'full')

const ctx = (body = {}) => ({ store, body: { ws_id: 'wstest', ...body }, readState: {} })

async function main() {
  // 准备测试文件
  mkdirSync(join(root, 'sub'), { recursive: true })
  writeFileSync(join(root, 'hello.txt'), 'alpha\nbeta\ngamma\n', 'utf-8')
  writeFileSync(join(root, 'sub', 'nested.py'), 'def foo():\n    return 1\n', 'utf-8')

  console.log('\n== ws_list_dir ==')
  let r = await runTool('ws_list_dir', { path: '' }, ctx())
  check('列出根目录', r.ok !== false && /hello\.txt/.test(r.for_model || ''), JSON.stringify(r))
  check('含子目录', /sub\//.test(r.for_model || ''), JSON.stringify(r))
  r = await runTool('ws_list_dir', { path: 'not-exist-dir' }, ctx())
  check('目录不存在返回 ok=false', r.ok === false, JSON.stringify(r))

  console.log('\n== ws_run_command 退出码状态 ==')
  r = await runTool('ws_run_command', { command: 'node -e "process.exit(3)"' }, ctx())
  check('非零退出码返回 ok=false 且 exit=3', r.ok === false && r.exit === 3, JSON.stringify(r))
  r = await runTool('ws_run_command', { command: 'node -e "console.log(1)"' }, ctx())
  check('零退出码返回 ok=true', r.ok === true && r.exit === 0, JSON.stringify(r))

  console.log('\n== ws_run_command 输出编码（GBK/ANSI，Windows 编译工具链）==')
  // 直接往 stdout 写 GBK 字节，模拟 cl/msbuild/gcc 中文版的中文报错
  r = await runTool('ws_run_command', { command: 'node -e "process.stdout.write(Buffer.from([0xd6,0xd0,0xce,0xc4,0xb4,0xed,0xce,0xf3]))"' }, ctx())
  check('GBK 命令输出解码为中文', (r.output || '').includes('中文错误'), JSON.stringify(r))
  r = await runTool('ws_run_command', { command: 'node -e "console.log(\'ok中文\')"' }, ctx())
  check('UTF-8 命令输出不回归', (r.output || '').includes('ok中文'), JSON.stringify(r))
  r = await runTool('ws_run_command', { command: 'node -e "process.stdout.write(\'\\x1b[31mRED\\x1b[0mplain\')"' }, ctx())
  check('ANSI 颜色序列被剥除', (r.output || '').includes('REDplain') && !/\x1B\[31m/.test(r.output || ''), JSON.stringify(r))

  console.log('\n== GBK 源码文件读取/搜索 ==')
  writeFileSync(join(root, 'gbk-src.txt'), Buffer.from([0xd6,0xd0,0xce,0xc4,0xb1,0xe4,0xc1,0xbf]))
  r = await runTool('ws_read_file', { path: 'gbk-src.txt' }, ctx())
  check('GBK 文件解码为中文', (r.for_model || '').includes('中文变量'), JSON.stringify(r))
  r = await runTool('ws_grep', { pattern: '中文', path: '' }, ctx())
  check('GBK 文件可中文 grep 命中', (r.for_model || '').includes('gbk-src.txt'), JSON.stringify(r))

  console.log('\n== ws_read_file ==')
  r = await runTool('ws_read_file', { path: 'hello.txt' }, ctx())
  check('读取全文', /alpha/.test(r.for_model || '') && /gamma/.test(r.for_model || ''))
  r = await runTool('ws_read_file', { path: 'hello.txt', offset: 2, limit: 1 }, ctx())
  check('按行段读取', /2\s+beta/.test(r.for_model || ''), r.for_model)
  check('行段不含相邻行', !/alpha/.test(r.for_model || ''))
  writeFileSync(join(root, 'utf16.txt'), Buffer.from('﻿' + ['alpha', 'beta'].join(String.fromCharCode(10)), 'utf16le'))
  r = await runTool('ws_read_file', { path: 'utf16.txt' }, ctx({ conv_id: 'u16-bom-check' }))
  check('PowerShell > 重定向的 UTF-16LE BOM 文本不被误判为二进制', r.ok !== false && (r.for_model || '').includes('alpha') && !(r.summary || '').includes('二进制'), JSON.stringify(r))
  // 运行时同一轮共享同一个 readState（tools.ts 以 readState 作 WeakMap 键），交错换行段不重置计数；
  const irSharedState = {}
  const irCtx = () => ({ store, body: { ws_id: 'wstest', conv_id: 'inter-reread-check' }, readState: irSharedState })
  await runTool('ws_read_file', { path: 'hello.txt', offset: 1, limit: 1 }, irCtx())
  await runTool('ws_read_file', { path: 'hello.txt', offset: 2, limit: 1 }, irCtx())
  await runTool('ws_read_file', { path: 'hello.txt', offset: 1, limit: 1 }, irCtx())
  await runTool('ws_read_file', { path: 'hello.txt', offset: 2, limit: 1 }, irCtx())
  const ir3 = await runTool('ws_read_file', { path: 'hello.txt', offset: 1, limit: 1 }, irCtx())
  check('同轮交错读取不同行段不会重置同段复读计数（第三次同段仍拦截）', ir3.ok === false && /重复读取/.test(ir3.summary || ''), JSON.stringify(ir3))
  const irTurn2State = {}
  const irTurn2Ctx = () => ({ store, body: { ws_id: 'wstest', conv_id: 'inter-reread-check' }, readState: irTurn2State })
  const irT2First = await runTool('ws_read_file', { path: 'hello.txt', offset: 1, limit: 1 }, irTurn2Ctx())
  const irT2Second = await runTool('ws_read_file', { path: 'hello.txt', offset: 1, limit: 1 }, irTurn2Ctx())
  const irTurn2Third = await runTool('ws_read_file', { path: 'hello.txt', offset: 1, limit: 1 }, irTurn2Ctx())
  check('跨轮换新 readState 后前两次重读不被上一轮计数连坐，本轮第 3 次仍防复读拦截',
    irT2First.ok !== false && irT2Second.ok !== false && irTurn2Third.ok === false, JSON.stringify(irTurn2Third))

  console.log('\n== 路径越界防护 ==')
  r = await runTool('ws_read_file', { path: '../../etc/passwd' }, ctx())
  check('拒绝越界路径', r.ok === false, JSON.stringify(r))

  console.log('\n== ws_write_file + ws_edit_file ==')
  r = await runTool('ws_write_file', { path: 'new.txt', content: 'one\ntwo\n' }, ctx())
  check('写新文件', r.ok !== false && (r.summary || '').includes('写入'), JSON.stringify(r))
  r = await runTool('ws_read_file', { path: 'new.txt' }, ctx())
  check('回读写入内容', /two/.test(r.for_model || ''))
  r = await runTool('ws_edit_file', { path: 'new.txt', edits: [{ old: 'one', new: 'ONE' }] }, ctx())
  check('编辑文件', r.ok !== false, JSON.stringify(r))
  r = await runTool('ws_read_file', { path: 'new.txt' }, ctx())
  check('回读编辑结果', /ONE/.test(r.for_model || ''))

  console.log('\n== ws_write_file append=true 真追加 ==')
  r = await runTool('ws_write_file', { path: 'append_part.txt', content: 'alpha\n' }, ctx())
  check('分段首段写入', r.ok !== false, JSON.stringify(r))
  r = await runTool('ws_write_file', { path: 'append_part.txt', content: 'beta\n', append: true }, ctx())
  check('append=true 文件内容追加但界面文案统一显示已修改', r.ok !== false && (r.summary || '').includes('已修改') && !(r.summary || '').includes('追加'), JSON.stringify(r))
  const apTxt = readFileSync(join(root, 'append_part.txt'), 'utf-8')
  check('两段内容都保留', apTxt === 'alpha\nbeta\n', JSON.stringify(apTxt))
  r = await runTool('ws_write_file', { path: 'chunk.js', content: 'function calc(x) {\n  if (x > 0) {\n', append: true }, ctx())
  check('追加未闭合代码段不报阻塞语法错', r.ok !== false && !r.syntax_error, JSON.stringify(r))
  r = await runTool('ws_write_file', { path: 'chunk.js', content: '    return x + 1;\n  }\n  return 0;\n}\n', append: true }, ctx())
  check('追加完整闭合后文件语法通过', r.ok !== false, JSON.stringify(r))
  const jsChunk = readFileSync(join(root, 'chunk.js'), 'utf-8')
  check('JS 分段合并完整保留', jsChunk.startsWith('function calc(x)') && jsChunk.includes('return 0;'), jsChunk)
  r = await runTool('ws_write_file', { path: 'brand_new_append.txt', content: 'first', append: true }, ctx())
  check('append=true 写入不存在文件自动创建', r.ok !== false && readFileSync(join(root, 'brand_new_append.txt'), 'utf-8') === 'first')

  check('工作区编程 max_tokens 下限 32768 不被全局 8192 卡死', resolveTurnBaseMaxTokens({ bodyMaxTokens: 0, persistentLongTask: false, persistentMaxTokens: 65536, ctxTokens: 1_000_000, workspaceCoding: true, cfgMaxTokens: 8192 }) === 32768)
  check('显式 body.max_tokens 永远优先不强抬', resolveTurnBaseMaxTokens({ bodyMaxTokens: 4096, persistentLongTask: false, persistentMaxTokens: 65536, ctxTokens: 1_000_000, workspaceCoding: true, cfgMaxTokens: 8192 }) === 4096)
  check('纯聊天保留用户 cfg.max_tokens 设置', resolveTurnBaseMaxTokens({ bodyMaxTokens: 0, persistentLongTask: false, persistentMaxTokens: 65536, ctxTokens: 1_000_000, workspaceCoding: false, cfgMaxTokens: 8192 }) === 8192)
  check('非 CU 工作区编程单次流总墙钟默认 15 分钟、纯聊天 5 分钟、显式覆盖优先',
    resolveStreamBudgetMs({ overrideMs: 0, persistentLongTask: false, persistentBudgetMs: 300000, workspaceNonCu: true }) === 900_000 &&
    resolveStreamBudgetMs({ overrideMs: 0, persistentLongTask: false, persistentBudgetMs: 300000, workspaceNonCu: false }) === 300_000 &&
    resolveStreamBudgetMs({ overrideMs: 1_200_000, persistentLongTask: false, persistentBudgetMs: 300000, workspaceNonCu: true }) === 1_200_000)

  console.log('\n== ws_grep / ws_glob ==')
  r = await runTool('ws_grep', { pattern: 'gamma', path: '' }, ctx())
  check('grep 命中', /gamma/.test(r.for_model || ''), JSON.stringify(r))
  {
    writeFileSync(join(root, 'many-alts.txt'), 'alpha beta gamma makeMats buildModel hand glove sleeve\n', 'utf-8')
    const manyAlts = Array.from({ length: 24 }, (_, i) => `term${i}`).join('|') + '|gamma|makeMats|buildModel'
    const mr = await runTool('ws_grep', { pattern: manyAlts }, ctx())
    check('ws_grep 支持超过 12 个 | 分支的多关键词组合（不误判搜索词无效）',
      mr.ok !== false && !mr.summary.includes('0 处') && !String(mr.summary).includes('搜索词无效'), JSON.stringify(mr).slice(0, 200))
    const chPat = await runTool('ws_grep', { pattern: '手(掌|腕|臂)处' }, ctx())
    check('ws_grep 含「处」的正则不被误判', chPat.ok !== false && chPat.summary !== '搜索词无效', JSON.stringify(chPat).slice(0, 200))
    const badRx = await runTool('ws_grep', { pattern: 'foo[bar' }, ctx())
    check('ws_grep 非法正则 quiet 自恢复（不弹红色失败行）', badRx.ok === false && badRx.quiet === true && badRx.summary === '正则无效', JSON.stringify(badRx))
  }
  r = await runTool('ws_glob', { pattern: '*.py', path: '' }, ctx())
  check('glob 命中嵌套文件', /nested\.py/.test(r.for_model || ''), JSON.stringify(r))

  {
    const { capUiCommandOutput, boundReadDetailSnippet } = await import('./src/lib/tools/detailFormat.ts')
    const minLine = 'const x=' + 'a'.repeat(603_000) + ' needleMinBundle '
    mkdirSync(join(root, 'vendor'), { recursive: true })
    writeFileSync(join(root, 'vendor', 'three.min.js'), minLine, 'utf-8')
    writeFileSync(join(root, 'normal-min-test.txt'), 'normalLine needleMinBundle here\n', 'utf-8')
    const rg = await runTool('ws_grep', { pattern: 'needleMinBundle' }, ctx())
    check('ws_grep 默认跳过 *.min.js 压缩文件，不给模型和 UI 塞 60 万字符行',
      rg.ok !== false && rg.summary.includes('（1 处）') && rg.detail.files.every((f) => !f.path.endsWith('three.min.js')), JSON.stringify(rg).slice(0, 300))
    const rgSingle = await runTool('ws_grep', { pattern: 'needleMinBundle', path: 'vendor/three.min.js' }, ctx())
    const maxDetailLine = Math.max(0, ...(rgSingle.detail?.files || []).flatMap((f) => f.lines.map((l) => l.text.length)))
    check('ws_grep 显式单文件搜压缩行：模型单行≤320字、UI明细单行≤500字，for_model总长有界',
      rgSingle.ok !== false && maxDetailLine <= 500 && rgSingle.for_model.length < 1200, `maxLine=${maxDetailLine} fm=${rgSingle.for_model.length}`)
    const cappedOut = capUiCommandOutput('x'.repeat(50_000))
    const rdBig = boundReadDetailSnippet(Array.from({ length: 500 }, (_, i) => `${i + 1}\t` + 'y'.repeat(2_000)).join('\n'))
    check('Codex 式源头限容：命令 UI 输出封顶 20K 尾留带前缀，read 明细行数/单行/总字符有界',
      cappedOut.startsWith('[output truncated] ') && cappedOut.length === 20_000 + 19 && rdBig.emittedLines <= 200 && rdBig.snippet.length <= 40_000)
  }

  console.log('\n== ws_git（真实 git 命令，临时仓库）==')
  const { spawnSync } = await import('node:child_process')
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf-8' })
  git('init', '-q')
  git('config', 'user.email', 'test@local')
  git('config', 'user.name', 'Test')
  r = await runTool('ws_git', { action: 'status' }, ctx())
  check('git status 可用', /Git status/.test(r.summary || ''), JSON.stringify(r))
  r = await runTool('ws_git', { action: 'commit', message: 'first snapshot' }, ctx())
  check('git commit 成功', (r.summary || '').includes('快照已提交'), JSON.stringify(r))
  r = await runTool('ws_git', { action: 'log' }, ctx())
  check('git log 含提交', /first snapshot/.test(r.for_model || ''), JSON.stringify(r))
  r = await runTool('ws_git', { action: 'commit', message: 'no changes' }, ctx())
  check('无改动时不重复提交', (r.summary || '').includes('没有可提交'), JSON.stringify(r))

  console.log('\n== 新接入工具（L1 模块支撑）==')
  r = await runTool('ws_find', { query: 'foo' }, ctx())
  check('ws_find 命中源码文件', r.ok !== false && /nested\.py/.test(r.for_model || ''), JSON.stringify(r).slice(0, 200))
  r = await runTool('ws_find', { query: '' }, ctx())
  check('ws_find 缺参数', r.ok === false)
  r = await runTool('ws_symbols', { query: 'foo' }, ctx())
  check('ws_symbols 可用（含新写的符号）', r.for_model !== undefined, JSON.stringify(r).slice(0, 150))
  r = await runTool('ws_tool_search', { query: 'grep' }, ctx())
  check('ws_tool_search 命中', r.ok !== false && /ws_grep/.test(r.for_model || ''), JSON.stringify(r).slice(0, 200))
  r = await runTool('ws_usage', { scope: 'all' }, ctx())
  check('ws_usage 空库提示', /用量|token/.test(r.for_model || ''), JSON.stringify(r).slice(0, 150))
  r = await runTool('ws_recall', { index: 1, count: 5 }, ctx({ conv_id: 'archconv' }))
  check('ws_recall 无存档时明确提示', /存档/.test(r.for_model || ''), JSON.stringify(r).slice(0, 150))
  r = await runTool('ws_goal', { action: 'set', goal: '跑完迁移' }, ctx({ conv_id: 'goalconv' }))
  check('ws_goal 设定', (r.summary || '').includes('目标已设定'), JSON.stringify(r))
  r = await runTool('ws_goal', { action: 'status' }, ctx({ conv_id: 'goalconv' }))
  check('ws_goal 查询', /跑完迁移/.test(r.for_model || ''), JSON.stringify(r).slice(0, 200))
  r = await runTool('ws_goal', { action: 'cancel' }, ctx({ conv_id: 'goalconv' }))
  check('ws_goal 取消', (r.summary || '').includes('取消'))
  r = await runTool('ws_diagnostics', { path: 'nested.py' }, ctx())
  check('ws_diagnostics 无 LS 时优雅降级', r.summary !== undefined, JSON.stringify(r).slice(0, 150))

  console.log('\n== 批A：工具链/替换/记忆/计划/可视化 ==')
  r = await runTool('ws_toolchain', { action: 'status' }, ctx())
  check('ws_toolchain status', /PATH|挂载/.test(r.for_model || ''), JSON.stringify(r).slice(0, 150))
  r = await runTool('ws_toolchain', { action: 'detect' }, ctx())
  check('ws_toolchain detect', r.ok !== false && 'report' in r, JSON.stringify(r).slice(0, 150))
  writeFileSync(join(root, 'rep.txt'), 'foo bar foo\n')
  r = await runTool('ws_replace_in_files', { pattern: 'foo', replacement: 'baz', include: '*.txt' }, ctx())
  check('ws_replace_in_files 生效', r.ok !== false && (r.summary || '').includes('替换'), JSON.stringify(r).slice(0, 150))
  r = await runTool('ws_read_file', { path: 'rep.txt' }, ctx())
  check('替换后内容正确', /baz bar baz/.test(r.for_model || ''))
  r = await runTool('save_memory', { fact: '用户喜欢深色主题', scope: 'user', kind: 'preference' }, ctx())
  check('save_memory', (r.summary || '').includes('已记住'), JSON.stringify(r))
  // ws_recall 对齐 tools.json 描述：按编号取回「压缩归档」的早期对话原文（恢复指针），不是长期记忆
  archiveAppend(root, 'archconv', [
    { role: 'user', content: '早期任务：把深色主题写进配置' },
    { role: 'assistant', content: '已写入 config.json，exit=0' },
  ])
  r = await runTool('ws_recall', { index: 1, count: 5 }, ctx({ conv_id: 'archconv' }))
  check('ws_recall 按行号取回存档', /深色主题/.test(r.for_model || '') && /#1 \[user\]/.test(r.for_model || ''), JSON.stringify(r).slice(0, 250))
  r = await runTool('ws_recall', { index: 3, count: 2 }, ctx({ conv_id: 'archconv' }))
  check('ws_recall 超界提示总行数', /共 2 行/.test(r.for_model || ''), JSON.stringify(r).slice(0, 150))
  const again = archiveAppend(root, 'archconv', [
    { role: 'user', content: '早期任务：把深色主题写进配置' },
    { role: 'assistant', content: '已写入 config.json，exit=0' },
  ])
  check('重复压缩幂等（不重复追加）', again.appended === 0 && again.total === 2, JSON.stringify(again))
  const inc = archiveAppend(root, 'archconv', [
    { role: 'user', content: '早期任务：把深色主题写进配置' },
    { role: 'assistant', content: '已写入 config.json，exit=0' },
    { role: 'user', content: '第三轮追问' },
  ])
  check('增量追加只加尾部', inc.first === 3 && inc.appended === 1 && inc.total === 3, JSON.stringify(inc))
  r = await runTool('search_knowledge', { query: '不存在的内容xyz' }, ctx())
  check('search_knowledge 空库', /资料库|没有/.test(r.for_model || ''))
  r = await runTool('ws_plan', { steps: ['读文件', '改代码', '跑测试'], title: '测试计划' }, ctx({ conv_id: 'planc' }))
  check('ws_plan 提交', r.plan && r.plan.steps.length === 3 && r.plan.status === 'waiting', JSON.stringify(r).slice(0, 200))
  r = await runTool('show_widget', { title: '测试图', widget_code: '<svg viewBox="0 0 680 100"></svg>' }, ctx())
  check('show_widget 生成卡片', r.widget && r.widget.code.includes('680'), JSON.stringify(r).slice(0, 150))
  r = await runTool('show_widget', { title: '交互卡', widget_code: '<button onclick="this.textContent=1">go</button><script>console.log(1)</script>' }, ctx())
  check('show_widget 允许沙箱内联脚本', r.ok === true && !!r.widget && r.widget.code.includes('<script>'), JSON.stringify(r))
  r = await runTool('show_widget', { title: '逃逸外链', widget_code: '<script>fetch("https://evil.example/x")</script>' }, ctx())
  check('show_widget 拦截外链逃逸', r.ok === false && (r.summary || '').includes('拦截'), JSON.stringify(r))
  r = await runTool('ws_read_media', { path: 'hello.txt' }, ctx())
  check('ws_read_media 拒绝非媒体', r.ok === false && (r.summary || '').includes('图片'), JSON.stringify(r))
  writeFileSync(join(root, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLpwAAAAABJRU5ErkJggg==', 'base64'))
  r = await runTool('ws_read_media', { path: 'pixel.png' }, ctx())
  check('ws_read_media 返回模型图片输入', r.ok === true && r.model_images?.[0]?.url?.startsWith('data:image/png;base64,') && r.model_images[0].width === 1, JSON.stringify(r).slice(0, 250))
  writeFileSync(join(root, 'fake.png'), 'not really a png')
  r = await runTool('ws_read_media', { path: 'fake.png' }, ctx())
  check('ws_read_media 拒绝伪装图片', r.ok === false && /图片数据无效/.test(r.summary || ''), JSON.stringify(r))
  r = await runTool('ws_notebook_edit', { path: 'n.ipynb', cell: 0, source: 'print(1)' }, ctx())
  check('ws_notebook_edit 缺文件', r.ok !== false || r.summary !== undefined)

  console.log('\n== 批B/C：状态类工具 ==')
  r = await runTool('ws_fork', { title: '测试分叉', keep: 3 }, ctx())
  check('ws_fork 生成 id', (r.summary || '').includes('分叉') && !!r.fork_id, JSON.stringify(r))
  r = await runTool('ws_compact', { keep: 2, hint: '重点' }, ctx({ history: [{ role: 'user', content: '早期消息一' }, { role: 'assistant', content: '回复一' }, { role: 'user', content: '近条一' }, { role: 'user', content: '近条二' }] }))
  check('ws_compact 压缩历史', r.compact && /早期消息/.test(r.compact.digest), JSON.stringify(r).slice(0, 200))
  r = await runTool('ws_artifact', { title: 'demo report', content: '<h1>hi</h1>', format: 'html' }, ctx())
  check('ws_artifact 写文件', r.ok !== false && !!r.artifact_path, JSON.stringify(r))
  r = await runTool('ws_task_list', {}, ctx())
  check('ws_task_list 可用', r.for_model !== undefined && /后台任务/.test(r.for_model || ''), JSON.stringify(r).slice(0, 150))
  r = await runTool('ws_cron', { action: 'create', prompt: '提醒喝水', every_sec: 60 }, ctx())
  check('ws_cron 创建', (r.summary || '').includes('创建'), JSON.stringify(r))
  r = await runTool('ws_cron', { action: 'list' }, ctx())
  check('ws_cron 列表含新任务', /提醒喝水/.test(r.for_model || ''), JSON.stringify(r).slice(0, 200))
  const cronId = (r.for_model || '').match(/(cron_[0-9a-f]+)/)?.[1] || ''
  r = await runTool('ws_cron', { action: 'delete', id: cronId }, ctx())
  check('ws_cron 删除', r.ok !== false && !!cronId)
  r = await runTool('ws_monitor', { action: 'list' }, ctx())
  check('ws_monitor 列表', r.ok === true && /监控/.test(r.for_model || ''))
  r = await runTool('ws_notify', { message: '测试通知', level: 'info' }, ctx())
  check('ws_notify', r.ok === true && r.notify && r.notify.message === '测试通知')
  r = await runTool('ws_remote', { prompt: '远程任务', ttl_sec: 120 }, ctx())
  check('ws_remote', r.ok === true && !!r.remote?.id)
  r = await runTool('ws_channel', { action: 'post', channel: 'general', message: 'hi' }, ctx())
  check('ws_channel', r.ok === true && !!r.channel)
  r = await runTool('generate_image', { prompt: '一只猫' }, ctx())
  check('generate_image 降级代码生成', r.ok === false && /SVG|代码/.test(r.for_model || ''), JSON.stringify(r).slice(0, 150))
  r = await runTool('manage_reminders', { op: 'list' }, ctx())
  check('manage_reminders 列表', r.for_model !== undefined)
  r = await runTool('ws_browser', { action: 'status' }, ctx())
  check('ws_browser 优雅降级', r.ok === false && /预览/.test(r.for_model || ''))
  r = await runTool('ws_worktree', { action: 'list' }, ctx())
  check('ws_worktree 列表', r.ok === true)

  console.log('\n== 未实现工具优雅降级 ==')
  r = await runTool('ws_nonexistent_tool_xyz', {}, ctx())
  check('未知工具返回明确提示', r.ok === false && /未实现/.test(r.summary || ''), JSON.stringify(r))

  console.log('\n== 工作区路径基准与重复嵌套防线 ==')
  const baseName = basename(root)
  const rule = workspacePathBaseRule(root)
  check('workspacePathBaseRule 明确工作区根目录与禁止重复拼目录名', rule.includes(root) && rule.includes(`${baseName}/`) && rule.includes('禁止再重复拼入'))
  r = await runTool('ws_write_file', { path: `${baseName}/_tmp_ref/nested.txt`, content: 'x' }, ctx())
  check('ws_write_file 重复含工作区目录名时给出自纠提示并阻断', r.ok === false && /重复包含工作区目录名/.test(r.for_model || '') && /_tmp_ref\/nested.txt/.test(r.for_model || ''), JSON.stringify(r).slice(0, 260))
  r = await runTool('ws_write_file', { path: '_tmp_ref/ok.txt', content: 'ok' }, ctx())
  check('ws_write_file 正常相对路径仍可写', r.ok !== false && readFileSync(join(root, '_tmp_ref/ok.txt'), 'utf8') === 'ok')

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  try { store.close?.() } catch {}
  try { db.close() } catch {}
  setTimeout(() => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}
    process.exit(fail ? 1 : 0)
  }, 100)
}
main().catch((e) => { console.error(e); process.exit(2) })
