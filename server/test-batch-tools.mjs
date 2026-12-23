import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from './src/store.ts'
import { runTool, selectToolSpec } from './src/tools.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-batch-'))
const store = new SessionStore(root)
store.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run('wsbatch', root, 'batch', 'full')
writeFileSync(join(root, 'a.txt'), 'alpha\nbeta\n')
writeFileSync(join(root, 'b.txt'), 'gamma\nbeta\n')
writeFileSync(join(root, 'long.txt'), 'x'.repeat(6000))
const ctx = { store, body: { ws_id: 'wsbatch' }, readState: {} }

console.log('\n== 只读批量编排 ==')
const r = await runTool('ws_batch', {
  calls: [
    { tool: 'ws_read_file', args: { path: 'a.txt' } },
    { tool: 'ws_grep', args: { pattern: 'beta', path: '' } },
    { tool: 'ws_list_dir', args: { path: '' } },
  ],
}, ctx)
check('一次调用完成多个只读操作', r.ok === true && r.batch?.length === 3)
check('结果按输入顺序返回', r.batch?.[0]?.tool === 'ws_read_file' && r.batch?.[1]?.tool === 'ws_grep' && r.batch?.[2]?.tool === 'ws_list_dir')
check('聚合结果包含各工具输出', r.for_model.includes('alpha') && r.for_model.includes('beta') && r.for_model.includes('a.txt'))

const long = await runTool('ws_batch', { calls: [{ tool: 'ws_read_file', args: { path: 'long.txt' } }] }, ctx)
check('单项输出限制长度', (long.batch?.[0]?.output || '').length <= 1800 && long.for_model.length <= 8000)

const write = await runTool('ws_batch', { calls: [{ tool: 'ws_write_file', args: { path: 'evil.txt', content: 'bad' } }] }, ctx)
check('拒绝写文件且不落盘', write.batch?.[0]?.ok === false && !existsSync(join(root, 'evil.txt')))

const nested = await runTool('ws_batch', { calls: [{ tool: 'ws_batch', args: { calls: [{ tool: 'ws_list_dir', args: {} }] } }] }, ctx)
check('拒绝嵌套编排', nested.batch?.[0]?.ok === false)
const many = await runTool('ws_batch', { calls: Array.from({ length: 10 }, () => ({ tool: 'ws_list_dir', args: {} })) }, ctx)
check('最多执行 8 项', many.batch?.length === 8)
check('计划模式保留只读编排', selectToolSpec({ tools: true, ws_id: 'wsbatch', _plan_active: true }).some((t) => t.function.name === 'ws_batch'))

store.close()
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}; process.exit(fail ? 1 : 0) }, 100)
