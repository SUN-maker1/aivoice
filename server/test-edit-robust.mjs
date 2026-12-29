// ws_edit_file 容错匹配、失败相近原文回传与 quiet 静音 + 代码上下文防折叠保护测试
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from './src/store.ts'
import { runTool, wsApplyEdits } from './src/tools.ts'
import { foldStaleToolOutputs, foldStaleToolCallArgs } from './src/lib/agent/longtask.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label} -- ${String(detail).slice(0, 400)}`) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-edit-robust-'))
const store = new SessionStore(root)
store.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run('ws1', root, 't', 'full')
const ctx = () => ({ store, body: { ws_id: 'ws1', conv_id: 'c_edit_test' }, readState: {} })

const crlfText = [
  'function outer() {',
  '  if (ok) {',
  '    const color = "#ff0000";',
  '    const size = 12;',
  '    render(color, size);',
  '  }',
  '}',
].join('\r\n')
writeFileSync(join(root, 'crlf.js'), crlfText)

// 1) 模型把缩进整体少写了一层、多带了首尾空行
const r1 = wsApplyEdits({ id: 'ws1', path: root, name: 't', perm: 'full' }, {
  path: 'crlf.js',
  edits: [{
    old: '\n const color = "#ff0000";\n const size = 12;\n',
    new: 'const color = "#00ff00";\nconst size = 18;',
  }],
})
check('缩进错位+首尾多空行仍能唯一命中，保留 CRLF 且 new 相对缩进对齐', r1.err === null && r1.content === [
  'function outer() {',
  '  if (ok) {',
  '    const color = "#00ff00";',
  '    const size = 18;',
  '    render(color, size);',
  '  }',
  '}',
].join('\r\n'), JSON.stringify(r1))

// 2) runTool 多次独立修改合并 edits 数组一次提交
const r2 = await runTool('ws_edit_file', {
  path: 'crlf.js',
  edits: [
    { old: 'render(color, size);', new: 'render(color, size + 1);' },
    { old: 'function outer() {', new: 'function outerScene() {' },
  ],
}, ctx())
const disk2 = readFileSync(join(root, 'crlf.js'), 'utf-8')
check('一次 edits 数组两段同时落盘且 ok=true', r2.ok === true && disk2.includes('outerScene') && disk2.includes('size + 1'), JSON.stringify(r2))

// 3) 找不到 old 时返回真实相近代码片段且 quiet=true（前端不显示红行）
const r3 = await runTool('ws_edit_file', {
  path: 'crlf.js',
  edits: [{ old: 'const color = "#ff00ff";\n  const size = 12;\n  render(color, 999);', new: 'x=1' }],
}, ctx())
check('old 找不到时 ok=false + quiet=true + 附最相近真实原文行号 + 明确 0 段落盘', r3.ok === false && r3.quiet === true && /\d+\t/.test(r3.for_model) && /render/.test(r3.for_model) && /0 段落盘，文件保持原样/.test(r3.for_model), r3.for_model)

// 3b) 多段 edits 部分匹配失败：已匹配的段落落盘不丢，未匹配段单独列出且不弹红错
writeFileSync(join(root, 'part.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n')
const rPart = await runTool('ws_edit_file', {
  path: 'part.js',
  edits: [
    { old: 'const a = 1;', new: 'const a = 10;' },
    { old: 'const missingX = 99;', new: 'const missingX = 999;' },
    { old: 'const c = 3;', new: 'const c = 30;' },
  ],
}, ctx())
const partDisk = readFileSync(join(root, 'part.js'), 'utf-8')
check('3 段中 2 段命中 1 段未命中：命中的 2 段落盘保留，未命中段单独提示且不重复改已写段',
  rPart.ok !== false && rPart.partial === true && partDisk.includes('const a = 10;') && partDisk.includes('const b = 2;') && partDisk.includes('const c = 30;') && rPart.for_model.includes('2/3 段已写入落盘') && rPart.for_model.includes('千万不要重复改'),
  JSON.stringify({ rPart, partDisk }))

// 4) 歧义匹配不猜位置、不修改文件
writeFileSync(join(root, 'dup.js'), 'a();\nconst v = 1;\nb();\n\na();\nconst v = 1;\nc();\n')
const r4 = await runTool('ws_edit_file', { path: 'dup.js', edits: [{ old: 'const v = 1;', new: 'const v = 2;' }] }, ctx())
check('old 出现多次拒绝修改并提示行号且 quiet=true', r4.ok === false && r4.quiet === true && /出现了 2 次/.test(r4.for_model) && /第 2、6 行/.test(r4.for_model), r4.for_model)

console.log('\n== 代码上下文防失忆折叠保护 ==')
const msgs = [
  { role: 'assistant', content: null, tool_calls: [
    { id: 'w1', type: 'function', function: { name: 'ws_write_file', arguments: JSON.stringify({ path: 'main.js', content: 'A'.repeat(9000) }) } },
    { id: 'r1', type: 'function', function: { name: 'ws_run_command', arguments: JSON.stringify({ command: 'B'.repeat(9000) }) } },
  ] },
  { role: 'tool', tool_call_id: 'w1', content: '写入成功' },
  { role: 'tool', tool_call_id: 'r1', content: 'C'.repeat(9000) },
  { role: 'tool', tool_call_id: 'x', content: '【工作区文件 main.js】共 100 行\n' + 'D'.repeat(9000) },
]
for (let i = 0; i < 20; i++) {
  msgs.push({ role: 'assistant', content: null, tool_calls: [{ id: 't' + i, type: 'function', function: { name: 'ws_grep', arguments: '{"pattern":"a"}' } }] })
  msgs.push({ role: 'tool', tool_call_id: 't' + i, content: 'ok' + i })
}
const beforeWrite = msgs[0].tool_calls[0].function.arguments
foldStaleToolOutputs(msgs, 4, 1200, { protectCodeReads: true })
foldStaleToolCallArgs(msgs, 4, 1200, { protectWriteCode: true })
check('保护开启时写文件正文参数不被折叠', msgs[0].tool_calls[0].function.arguments === beforeWrite)
check('保护开启时其它超大参数仍正常折叠瘦身', msgs[0].tool_calls[1].function.arguments.length < 1000)
check('保护开启时 ws_read_file 代码结果不被掐头去尾', String(msgs[3].content).includes('D'.repeat(9000)))
check('保护开启时普通长命令日志仍折叠瘦身', String(msgs[2].content).length < 1500 && String(msgs[2].content).includes('已折叠'))

console.log(`\nresult: ${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
