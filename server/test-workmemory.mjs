// 跨轮工作记忆 / 工具结果预算 / 核心工具诊断 / 工具目录瘦身 测试（不连真实模型）。
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from './src/store.ts'
import { runTool, selectToolSpec, CORE_TOOL_NAMES } from './src/tools.ts'
import {
  buildTurnTrace,
  emptyWorkMemory,
  extractErrorLine,
  mergeWorkMemory,
  normalizeWorkMemory,
  recordWorkMemory,
  renderTurnTrace,
  renderWorkMemory,
} from './src/lib/agent/workMemory.ts'
import { budgetToolResult, buildProgressNudge, TOOL_RESULT_MAX_CHARS } from './src/lib/agent/longtask.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-workmem-'))
const store = new SessionStore(root)
store.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run('wsm', root, '记忆测试', 'full')
const ctx = (body = {}) => ({ store, body: { ws_id: 'wsm', conv_id: 'conv-mem', ...body }, readState: {} })

async function main() {
  console.log('\n== recordWorkMemory：工具轨迹记录 ==')
  const mem = emptyWorkMemory(1000)
  recordWorkMemory(mem, 'ws_read_file', { path: 'src\\a.ts' }, { ok: true, detail: { t: 'read', path: 'src/a.ts', from: 1, to: 80 } }, 1)
  check('读取记录路径与行范围', mem.reads.length === 1 && mem.reads[0].path === 'src/a.ts' && mem.reads[0].from === 1 && mem.reads[0].to === 80, JSON.stringify(mem.reads))
  recordWorkMemory(mem, 'ws_read_file', { path: 'src/a.ts' }, { ok: true, detail: { from: 1, to: 80 } }, 2)
  check('同文件同行范围去重', mem.reads.length === 1, JSON.stringify(mem.reads))

  recordWorkMemory(mem, 'ws_edit_file', { path: 'src/a.ts' }, { ok: true, diff: { added: 3, removed: 1 } }, 2)
  check('改动记录增删行数', mem.modified.length === 1 && mem.modified[0].path === 'src/a.ts' && mem.modified[0].added === 3 && mem.modified[0].removed === 1, JSON.stringify(mem.modified))
  recordWorkMemory(mem, 'ws_write_file', { path: 'src/a.ts' }, { ok: false, syntax_error: 'Unexpected token', diff: { added: 5, removed: 0 } }, 3)
  check('写后语法错误仍记改动并记失败', mem.modified.length === 1 && mem.modified[0].added === 5 && mem.failures.some((f) => /语法错误/.test(f.summary)), JSON.stringify(mem.failures))

  recordWorkMemory(mem, 'ws_run_command', { command: 'npm test' }, { ok: false, exit: 1, cmd: 'npm test', output: 'FAIL test/run.mjs\nError: expected 22 but got 220\nat ...' }, 4)
  const cmd = mem.commands[0]
  check('命令记录退出码与首条报错', cmd && cmd.exit === 1 && /expected 22/.test(cmd.errorLine || ''), JSON.stringify(cmd))
  check('失败命令同时进失败列表', mem.failures.some((f) => f.tool === 'ws_run_command'), JSON.stringify(mem.failures))
  recordWorkMemory(mem, 'ws_run_command', { command: 'npm test' }, { ok: true, exit: 0, cmd: 'npm test', output: 'all tests passed' }, 5)
  check('同命令重跑去重为最新一条', mem.commands.filter((c) => c.cmd === 'npm test').length === 1 && mem.commands[0].exit === 0, JSON.stringify(mem.commands))

  recordWorkMemory(mem, 'todo_write', {}, { ok: true, todo: [{ text: '修 bug', done: true }, { text: '跑测试', done: false }] }, 5)
  check('待办只留未完成项', mem.pendingTodo.length === 1 && mem.pendingTodo[0] === '跑测试', JSON.stringify(mem.pendingTodo))

  recordWorkMemory(mem, 'ws_edit_file', { path: 'src/b.ts' }, { ok: false, summary: '用户拒绝（或超时未确认）了这次文件写入' }, 6)
  check('用户拒绝类失败不记入', !mem.failures.some((f) => f.tool === 'ws_edit_file' && /拒绝/.test(f.summary)), JSON.stringify(mem.failures))

  console.log('\n== extractErrorLine ==')
  check('优先取 Error 行', extractErrorLine('compiling...\nwarning: unused\nsrc/a.c:12:5: error: expected ;\ndone') === 'src/a.c:12:5: error: expected ;')
  check('无错误行退首行', extractErrorLine('\n\nhello world\nsecond') === 'hello world')
  check('空输出返回空串', extractErrorLine('') === '')

  console.log('\n== mergeWorkMemory / renderWorkMemory ==')
  const prev = { ts: 900, modified: [{ path: 'old.ts', added: 1 }], reads: [{ path: 'old.ts' }], commands: [], failures: [], pendingTodo: ['旧待办'] }
  const merged = mergeWorkMemory(prev, mem)
  check('合并保留旧记录且新记录覆盖', merged.modified.some((x) => x.path === 'old.ts') && merged.modified.some((x) => x.path === 'src/a.ts'), JSON.stringify(merged.modified))
  check('合并时间戳取新', merged.ts === mem.ts)
  const text = renderWorkMemory(merged, { now: 2000 })
  check('渲染包含改动/读取/命令/失败/待办', /已改动文件/.test(text) && /已读文件/.test(text) && /已跑命令/.test(text) && /失败尝试/.test(text) && /未完成清单/.test(text), text)
  check('渲染含参考提示与记录块', /供你参考避免无谓重做/.test(text) && /<work_memory>/.test(text))
  check('空记忆返回空串', renderWorkMemory(null) === '' && renderWorkMemory(emptyWorkMemory(2000), { now: 2000 }) === '')
  check('超过 7 天不再注入', renderWorkMemory(merged, { now: 900 + 8 * 86400 }) === '')
  const long = { ts: 2000, modified: Array.from({ length: 12 }, (_, i) => ({ path: `very/long/path/file_${i}.ts`, added: 1, removed: 1 })), reads: [], commands: [], failures: [], pendingTodo: [] }
  const capped = renderWorkMemory(long, { now: 2000, maxChars: 400 })
  check('渲染受 maxChars 限制', capped.length <= 420, `len=${capped.length}`)
  check('坏数据容错不抛', normalizeWorkMemory({ modified: 'x', reads: [{ nope: 1 }] }).modified.length === 0)

  console.log('\n== 上一轮工具轨迹（压缩） ==')
  const trace = buildTurnTrace([
    { name: 'ws_read_file', args: { path: 'src/a.ts' }, result: '1\tconst x = 1\n2\tconst y = 2\n' },
    { name: 'ws_run_command', args: { command: 'npm test' }, result: 'all tests passed' },
  ])
  check('轨迹包含工具名/参数/结果', /1\. ws_read_file \{"path":"src\/a\.ts"\}/.test(trace) && /const x = 1/.test(trace) && /2\. ws_run_command/.test(trace) && /all tests passed/.test(trace), trace)
  check('写入大内容只记长度', /content":"\(1234 字\)/.test(buildTurnTrace([{ name: 'ws_write_file', args: { path: 'a.js', content: 'x'.repeat(1234) }, result: 'ok' }])))
  const manyTrace = buildTurnTrace(Array.from({ length: 20 }, (_, i) => ({ name: 'ws_read_file', args: { path: `f${i}.ts` }, result: 'x'.repeat(400) })), { maxChars: 1500 })
  check('超长轨迹保留最近几步并标明省略', manyTrace.length <= 1600 && /更早的 \d+ 步已省略/.test(manyTrace) && /f19\.ts/.test(manyTrace), `len=${manyTrace.length}`)
  const renderedTrace = renderTurnTrace({ ts: 2000, text: trace }, { now: 2100 })
  check('渲染成 <last_turn_trace> 块（参考而非禁令）', renderedTrace.includes('<last_turn_trace>') && renderedTrace.includes('供你参考定位'))
  check('轨迹超 24 小时不注入 / 空轨迹返回空', renderTurnTrace({ ts: 2000, text: trace }, { now: 2000 + 90000 }) === '' && renderTurnTrace(null) === '' && renderTurnTrace({ ts: 2000, text: '' }, { now: 2000 }) === '')

  console.log('\n== budgetToolResult 工具结果预算 ==')
  check('短结果原样返回', budgetToolResult('short') === 'short')
  const big = 'A'.repeat(3000) + 'B'.repeat(6000) + 'C'.repeat(3000)
  const budgeted = budgetToolResult(big, 5_000)
  check('超长结果被截断到指定上限附近', budgeted.length <= 5_200, `len=${budgeted.length}`)
  check('保留头尾并给出重新调用指引', budgeted.startsWith('AAA') && budgeted.endsWith('CCC') && /重新调用/.test(budgeted))
  check('默认上限 20,000 字符（对齐 Codex 10K tokens 预算量级）', TOOL_RESULT_MAX_CHARS === 20_000)

  console.log('\n== 进度提醒收编 ==')
  check('15/30 轮才提醒', buildProgressNudge(15, ['a.ts']) !== '' && buildProgressNudge(30, ['a.ts']) !== '' && buildProgressNudge(10, ['a.ts']) === '' && buildProgressNudge(28, ['a.ts']) === '')

  console.log('\n== 工具目录瘦身 ==')
  const lean = selectToolSpec({ tools: true, ws_id: 'wsm' })
  const search = lean.find((t) => t.function.name === 'ws_tool_search')
  check('核心常驻集为 24 个（含 show_widget、视觉自检 ws_preview/ws_browser 与精简 cu_desktop 等）', CORE_TOOL_NAMES.size === 24, String(CORE_TOOL_NAMES.size))
  check('半成品工具不进默认目录', !/ws_worktree|ws_team|ws_workflow|ws_channel|ws_notify/.test(search.function.description), search.function.description)
  check('精简 ws_agent 常驻且扩展目录仍含 ws_agents/ws_git', /ws_agents/.test(search.function.description) && /ws_git/.test(search.function.description) && lean.some((t) => t.function.name === 'ws_agent' && t.function.parameters.properties?.task))
  check('全量模式仍包含被隐藏工具', selectToolSpec({ tools: true, ws_id: 'wsm', tool_full: true }).some((t) => t.function.name === 'ws_team'))

  console.log('\n== 核心工具诊断：edit / grep / run_command ==')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'demo.js'), 'function a() {\n  return 1\n}\n\nfunction b() {\n  return 1\n}\n', 'utf-8')
  let r = await runTool('ws_edit_file', { path: 'src/demo.js', edits: [{ old: 'function a() {\n  return 1\n}\n\nfunction c() {', new: 'x' }] }, ctx())
  check('edit 找不到 old 时给最相近行号', r.ok === false && /第 1 行附近/.test(r.for_model || ''), r.for_model)
  r = await runTool('ws_edit_file', { path: 'src/demo.js', edits: [{ old: 'return 1', new: 'return 2' }] }, ctx())
  check('edit 多处匹配时给具体行号', r.ok === false && /出现了 2 次/.test(r.for_model || '') && /第 2、6 行/.test(r.for_model || ''), r.for_model)
  r = await runTool('ws_edit_file', { path: 'src/demo.js', edits: [{ old: 'function a() {\n  return 1\n}', new: 'function a() {\n  return 2\n}' }] }, ctx())
  check('edit 唯一匹配正常生效', r.ok !== false, JSON.stringify(r).slice(0, 200))

  // grep 限流：造 80 个命中，模型侧只给前 60 条，UI 明细全量 80 条不省略
  writeFileSync(join(root, 'src', 'many.txt'), Array.from({ length: 80 }, (_, i) => `needle line ${i + 1}`).join('\n'), 'utf-8')
  r = await runTool('ws_grep', { pattern: 'needle' }, ctx())
  check('grep 模型侧上限 60，UI 明细全量不省略',
    /以下为前 60 处/.test(r.for_model || '') && /已在界面完整展示/.test(r.for_model || '') &&
    r.detail?.matches === 80 && r.detail?.truncated === false && r.detail?.files?.[0]?.lines?.length === 80,
    (r.for_model || '').slice(-120))

  r = await runTool('ws_run_command', { command: 'node -e "console.error(\'Error: boom happened\'); process.exit(2)"' }, ctx())
  check('run_command 失败时首条报错置顶', r.ok === false && /首条报错：.*Error: boom happened/.test(r.for_model || ''), r.for_model)

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => process.exit(fail ? 1 : 0), 100)
}
main().catch((e) => { console.error(e); process.exit(2) })
