// 长任务上下文治理纯函数测试：保头尾截断 / 工具轨迹序列化 / 旧工具输出折叠 / 验证命令识别。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  buildProgressNudge,
  buildResumeContext,
  clipHeadTail,
  completionGateCheck,
  detectVerifyClaims,
  foldStaleToolOutputs,
  isDocOnlyPath,
  isVerifyCommand,
  isWriteTool,
  needsVerificationNudge,
  repairDanglingToolCalls,
  serializeForSummary,
  verifyCommandKind,
} from './src/lib/agent/longtask.ts'
import { configureWsBackup, setBackupTurn, wsBackup } from './src/lib/tools/wsbackup.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

console.log('\n== clipHeadTail 保头保尾 ==')
const long = 'HEAD-' + 'x'.repeat(1000) + '-TAIL'
const clipped = clipHeadTail(long, 200)
check('短文本不截断', clipHeadTail('abc', 200) === 'abc')
check('超长保留开头与结尾', clipped.startsWith('HEAD-') && clipped.endsWith('-TAIL'), clipped)
check('标注省略长度', /中间省略 \d+ 字符/.test(clipped))

console.log('\n== serializeForSummary 带工具轨迹 ==')
const s = serializeForSummary([
  { role: 'user', content: '修一下登录' },
  {
    role: 'assistant',
    content: '已修改',
    activity: [
      { kind: '命令', label: '运行测试', cmd: 'npm test', exit: 1, out: 'FAIL auth.spec.ts line 42', ok: false },
      { kind: '修改', label: '编辑 auth.ts', added: 5, removed: 2, ok: true },
    ],
  },
])
check('包含用户与助手文本', s.includes('user: 修一下登录') && s.includes('assistant: 已修改'))
check('包含命令、退出码与报错', s.includes('npm test') && s.includes('exit=1') && s.includes('FAIL auth.spec.ts'), s)
check('包含文件 diff 行数', s.includes('diff=+5/-2'))

console.log('\n== foldStaleToolOutputs 历史工具输出折叠 ==')
const msgs = [{ role: 'system', content: 'sys' }]
for (let i = 0; i < 7; i++) msgs.push({ role: 'tool', tool_call_id: `t${i}`, content: `round-${i}-` + 'A'.repeat(5000) })
const beforeLast = msgs[msgs.length - 1].content
const r = foldStaleToolOutputs(msgs, 4)
const foldedCount = msgs.filter((m) => m.content.startsWith('[历史工具输出已折叠]')).length
check('折叠较早的 3 条长输出', r.folded === 3 && foldedCount === 3, JSON.stringify(r))
check('最近 4 条工具输出保持原样', msgs[msgs.length - 1].content === beforeLast)
check('重复折叠幂等', foldStaleToolOutputs(msgs, 4).folded === 0)
check('短输出不折叠', foldStaleToolOutputs([{ role: 'tool', content: 'short' }, { role: 'tool', content: 'short2' }], 0).folded === 0)

console.log('\n== 验证闭环与进度提醒 ==')
check('识别写工具', isWriteTool('ws_write_file') && isWriteTool('ws_edit_file') && !isWriteTool('ws_read_file'))
check('识别构建/测试/语法检查命令', isVerifyCommand('npm test') && isVerifyCommand('npx vue-tsc --noEmit') && isVerifyCommand('node --check a.js'))
check('识别 node/python 测试脚本（含 Windows & 拼接）', isVerifyCommand('node test.js') && isVerifyCommand('node test.js & echo EXIT=%ERRORLEVEL%') && isVerifyCommand('python3 tests/test_calc.py'))
check('普通列目录与 node -e 单行不算验证', !isVerifyCommand('ls -la') && !isVerifyCommand('git status') && !isVerifyCommand('node -e "console.log(1)"'))
check('纯文档路径识别（不改代码验证状态）', isDocOnlyPath('docs/REPORT.md') && isDocOnlyPath('README.md') && isDocOnlyPath('doc\\guide.txt') && !isDocOnlyPath('src/cart.js') && !isDocOnlyPath('package.json'))
check('改完未验证需要拦截', needsVerificationNudge(['a.ts'], 2, 1) === true)
check('验证在写之后则放行', needsVerificationNudge(['a.ts'], 2, 3) === false)
check('15 轮给出进度提醒', buildProgressNudge(15, ['a.ts']).includes('15 轮') && buildProgressNudge(15, ['a.ts']).includes('a.ts'))
check('非节点轮数不打扰', buildProgressNudge(11, ['a.ts']) === '' && buildProgressNudge(16, ['a.ts']) === '')

console.log('\n== verifyCommandKind 验证类别 ==')
check('npm test → test', verifyCommandKind('npm test') === 'test')
check('node test.js → test', verifyCommandKind('node test.js') === 'test')
check('npx vue-tsc → check', verifyCommandKind('npx vue-tsc --noEmit') === 'check')
check('node --check → check', verifyCommandKind('node --check a.js') === 'check')
check('node server.js → check（冒烟执行）', verifyCommandKind('node server.js') === 'check')
check('npm run build → build', verifyCommandKind('npm run build') === 'build')
check('make → build', verifyCommandKind('make') === 'build')
check('ls / git status / node -e 不是验证', verifyCommandKind('ls -la') === null && verifyCommandKind('git status') === null && verifyCommandKind('node -e "console.log(1)"') === null)
check('既有 isVerifyCommand 不回归', isVerifyCommand('python3 tests/test_calc.py') && isVerifyCommand('npm run typecheck') && isVerifyCommand('node test.js & echo EXIT=%ERRORLEVEL%') && !isVerifyCommand('git log'))

console.log('\n== detectVerifyClaims 通过类声明检出 ==')
check('识别测试通过声明', detectVerifyClaims('所有修改完成，单元测试都通过了，可以交付').some((c) => c.kind === 'test'))
check('识别构建成功声明', detectVerifyClaims('重新构建成功，编译通过').some((c) => c.kind === 'build'))
check('英文声明', detectVerifyClaims('All tests passed. Build succeeded.').length === 2)
check('否定句不算声明', detectVerifyClaims('测试未通过，还有 2 个用例失败').length === 0)
check('无声明不误报', detectVerifyClaims('已经改好了，你看下 diff').length === 0)

console.log('\n== completionGateCheck 声明 vs 证据对账 ==')
const gateBase = { modifiedFiles: ['a.ts'], lastWriteRound: 3, lastVerifyRound: 1, lastVerifyOk: true, verifyKinds: new Set(['build']), nudgesUsed: 0 }
let g = completionGateCheck({ ...gateBase, text: '修改完成，测试全部通过' })
check('宣称测试通过但只有 build 证据 → 拦截', g.block && g.reason === 'missing_evidence' && g.claims[0].kind === 'test')
g = completionGateCheck({ ...gateBase, text: '构建成功，可以收尾' })
check('宣称构建通过且 build 证据在 → 放行', !g.block)
g = completionGateCheck({ ...gateBase, text: '测试全绿', lastVerifyRound: 4, lastVerifyOk: false, verifyKinds: new Set(['test']) })
check('红验证 + 通过声明 → 拦截', g.block && g.reason === 'verify_failed')
g = completionGateCheck({ ...gateBase, text: '测试全部通过，构建也成功', lastVerifyRound: 4, lastVerifyOk: true, verifyKinds: new Set(['test', 'build']) })
check('证据齐全 → 放行', !g.block)
g = completionGateCheck({ ...gateBase, text: '测试全部通过', modifiedFiles: [] })
check('纯问答（无改动）不对账', !g.block)
g = completionGateCheck({ ...gateBase, text: '测试全部通过', nudgesUsed: 2 })
check('拦截达上限后放行防死循环', !g.block)

console.log('\n== buildResumeContext 断点续跑 ==')
const interruptedTurn = [
  { role: 'user', content: '实现登录功能' },
  {
    role: 'assistant',
    content: '',
    interrupted: 'stopped',
    activity: [{ kind: '修改', label: '写入 login.ts', added: 20, removed: 0, ok: true }],
    wsFiles: [{ path: 'login.ts', written: true }],
    todo: [{ text: '补登录测试', done: false }],
  },
]
check('正常结束不注入断点', buildResumeContext([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'done' }]) === '')
const rcResume = buildResumeContext(interruptedTurn)
check('resume 重发识别末尾中断助手', rcResume.includes('<turn_interrupted>') && rcResume.includes('用户手动停止'))
check('断点包含原目标/工具/文件/待办', rcResume.includes('实现登录功能') && rcResume.includes('login.ts') && rcResume.includes('+20/-0') && rcResume.includes('补登录测试'), rcResume)
const rcOne = buildResumeContext([...interruptedTurn, { role: 'user', content: '1' }])
check('发「1」时取倒数第二条中断助手', rcOne.includes('<turn_interrupted>') && rcOne.includes('实现登录功能'))

console.log('\n== repairDanglingToolCalls 重启悬空工具修补 ==')
const repaired = repairDanglingToolCalls([
  { role: 'user', content: '改代码' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'ws_write_file' } }, { id: 'c2', function: { name: 'ws_run_command' } }] },
  { role: 'tool', tool_call_id: 'c1', content: '写入成功' },
])
const toolReplies = repaired.filter((m) => m.role === 'tool')
check('已应答的保留，缺失的补齐', toolReplies.length === 2 && toolReplies[1].tool_call_id === 'c2' && toolReplies[1].content.includes('应用重启'), JSON.stringify(repaired))

console.log('\n== WsBackup 按轮次检查点与回滚 ==')
const bakRoot = mkdtempSync(join(tmpdir(), 'aivoice-bak-test-'))
try {
  configureWsBackup(bakRoot)
  const wsDir = join(bakRoot, 'proj')
  mkdirSync(wsDir, { recursive: true })
  const f1 = join(wsDir, 'a.txt')
  const f2 = join(wsDir, 'new.txt')
  writeFileSync(f1, 'original')
  setBackupTurn('turn-1', 1000)
  const bak = wsBackup()
  bak.save('w1', 'a.txt', f1)
  writeFileSync(f1, 'modified')
  bak.save('w1', 'new.txt', f2)
  writeFileSync(f2, 'brand new')
  const cps = bak.listCheckpoints('w1')
  check('同一轮归为一个检查点且含 2 个文件', cps.length === 1 && cps[0].files.length === 2 && cps[0].turn === 'turn-1', JSON.stringify(cps))
  const rr = bak.restoreCheckpoint('w1', cps[0].ts)
  check('回滚恢复原文件内容', rr.restored.length === 2 && readFileSync(f1, 'utf-8') === 'original', JSON.stringify(rr))
  check('回滚删除该轮新建文件', !existsSync(f2))
} finally {
  try { rmSync(bakRoot, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
