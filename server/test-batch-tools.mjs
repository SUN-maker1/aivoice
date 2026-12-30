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
check('单项输出按类型限量（ws_read_file 放宽到 8000 防源码中段被剪、总结果 ≤20000）', (long.batch?.[0]?.output || '').length <= 8000 && (long.batch?.[0]?.output || '').length > 2000 && long.for_model.length <= 20000)

const write = await runTool('ws_batch', { calls: [{ tool: 'ws_write_file', args: { path: 'evil.txt', content: 'bad' } }] }, ctx)
check('拒绝写文件且不落盘', write.batch?.[0]?.ok === false && !existsSync(join(root, 'evil.txt')))

const nested = await runTool('ws_batch', { calls: [{ tool: 'ws_batch', args: { calls: [{ tool: 'ws_list_dir', args: {} }] } }] }, ctx)
check('拒绝嵌套编排', nested.batch?.[0]?.ok === false)
const many = await runTool('ws_batch', { calls: Array.from({ length: 10 }, () => ({ tool: 'ws_list_dir', args: {} })) }, ctx)
check('最多执行 8 项', many.batch?.length === 8)
check('计划模式保留只读编排', selectToolSpec({ tools: true, ws_id: 'wsbatch', _plan_active: true }).some((t) => t.function.name === 'ws_batch'))

const badRead = await runTool('ws_batch', { calls: [{ tool: 'ws_read_file', args: { path: 'missing_nope.txt' } }] }, ctx)
check('子工具失败回真实错误文本而不是 undefined',
  badRead.batch?.[0]?.ok === false && !badRead.for_model.includes('undefined') && /不存在|未找到|missing_nope/.test(badRead.for_model),
  badRead.for_model)
const badTool = await runTool('ws_batch', { calls: [{ args: {} }] }, ctx)
check('子项缺 tool 字段时给出格式与可用工具提示', badTool.batch?.[0]?.ok === false && badTool.for_model.includes('{tool, args}') && !badTool.for_model.includes('undefined'))
const aliasCall = await runTool('ws_batch', { calls: [{ name: 'ws_read_file', arguments: { path: 'a.txt' } }] }, ctx)
check('兼容 name/arguments 字段别名', aliasCall.batch?.[0]?.ok === true && aliasCall.for_model.includes('alpha'))

writeFileSync(join(root, 'partial.html'), '<html><body><h1>demo</h1><script>/*_PART2__*/</script></body></html>')
const pvPartial = await runTool('ws_preview', { url: 'partial.html' }, ctx)
check('含未替换分段占位标记的文件拒绝半成品预览', pvPartial.ok === false && /占位/.test(pvPartial.for_model) && !pvPartial.preview)
writeFileSync(join(root, 'complete.html'), '<html><body><h1>ok</h1></body></html>')
const pvFull = await runTool('ws_preview', { url: 'complete.html' }, ctx)
check('代码写完整的文件正常允许预览', pvFull.ok === true && !!pvFull.preview?.url)
const missingMedia = await runTool('ws_read_media', { path: 'no_such_img.png' }, ctx)
check('ws_read_media 文件不存在标记 quiet 不刷裸行', missingMedia.ok === false && missingMedia.quiet === true)

store.close()
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}; process.exit(fail ? 1 : 0) }, 100)
