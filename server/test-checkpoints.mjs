import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from './src/store.ts'
import { runTool } from './src/tools.ts'
import { configureWsBackup, setBackupTurn, wsBackup } from './src/lib/tools/wsbackup.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-checkpoints-'))
const store = new SessionStore(root)
store.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run('ws1', root, 'safety', 'full')
writeFileSync(join(root, 'a.txt'), 'old line\n')
configureWsBackup(root)
setBackupTurn('task-safety', Date.now() / 1000)
const ctx = { store, body: { ws_id: 'ws1' }, readState: {} }

console.log('\n== 变更安全中心 ==')
await runTool('ws_write_file', { path: 'a.txt', content: 'new line\nsecond\n' }, ctx)
await runTool('ws_write_file', { path: 'b.txt', content: 'created by agent\n' }, ctx)
const bak = wsBackup()
const cps = bak.listCheckpoints('ws1')
check('同一任务多次写入归为一个检查点', cps.length === 1 && cps[0].files.length === 2, JSON.stringify(cps))
const diffs = bak.diffCheckpoint('ws1', cps[0].ts)
check('文件级 Diff 标记修改与新建', diffs.find((f) => f.path === 'a.txt')?.added > 0 && diffs.find((f) => f.path === 'b.txt')?.created === true)
check('Diff 包含原始与新内容', diffs.find((f) => f.path === 'a.txt')?.diff.some((l) => l.t === '-' && l.s.includes('old line')) && diffs.find((f) => f.path === 'a.txt')?.diff.some((l) => l.t === '+' && l.s.includes('second')))
const one = bak.restoreFileCheckpoint('ws1', cps[0].ts, 'b.txt')
check('只回滚新建文件会删除它且不影响其它文件', one.restored.includes('b.txt') && !existsSync(join(root, 'b.txt')) && readFileSync(join(root, 'a.txt'), 'utf-8').includes('new line'))
const all = bak.restoreCheckpoint('ws1', cps[0].ts)
check('整轮回滚恢复原始内容', all.restored.includes('a.txt') && readFileSync(join(root, 'a.txt'), 'utf-8') === 'old line\n')

store.close()
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}; process.exit(fail ? 1 : 0) }, 100)
