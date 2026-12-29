// 结果内容新颖度与临时文件判定的纯函数测试
import { isScratchWritePath, extractReadContentLines, isNovelReadProgress, trackReadNovelty, isScratchShellWrite, isFileSliceShellCommand } from './src/lib/agent/loopProgress.ts'
import { foldStaleToolOutputs } from './src/lib/agent/longtask.ts'

let pass = 0, fail = 0
const check = (label, cond) => { if (cond) pass++; else fail++, console.log('FAIL', label) }

check('识别 tmp_*.txt 切片临时文件', isScratchWritePath('tmp_a.txt') && isScratchWritePath('sub/tmp_slice1.txt') && isScratchWritePath('a.tmp') && isScratchWritePath('tmp/x.txt'))
check('正式产物不算临时文件', !isScratchWritePath('pyramid/index.html') && !isScratchWritePath('src/main.ts'))

check('识别 shell 写 tmp 碎片文件绕过', isScratchShellWrite(`node -e "fs.writeFileSync('tmp_a.txt', s)"`) && !isScratchShellWrite('node -e "fs.writeFileSync(\'index.html\', s)"'))
check('识别 shell 纯读取打印文件片段', isFileSliceShellCommand(`node -e "console.log(fs.readFileSync('a.html','utf8').slice(0,100))"`) && isFileSliceShellCommand('Get-Content a.html -Raw'))
check('带写盘的组合命令不算纯读命令', !isFileSliceShellCommand(`node -e "fs.writeFileSync('tmp_a.txt', fs.readFileSync('a.html','utf8'))"`))

const body = Array.from({ length: 200 }, (_, i) => `code line ${i + 1}`).join('\n')
const mkRead = (start, end) => Array.from({ length: end - start }, (_, i) => `${start + i + 1}\tcode line ${start + i + 1}`).join('\n')
const seen = new Set()
check('首次读取是有效进展', isNovelReadProgress(extractReadContentLines('【头】\n' + mkRead(0, 80)), seen))
check('换文件名+只偏移 5 行重叠重读不算进展', !isNovelReadProgress(extractReadContentLines('【头】\n' + mkRead(5, 85)), seen))
check('大步前进读新代码（重叠比例高但新增行多）仍算进展', isNovelReadProgress(extractReadContentLines('【头】\n' + mkRead(60, 240)), seen))
check('空内容/越界 EOF 不算进展', !isNovelReadProgress([], seen) && trackReadNovelty([], seen).count === 0)

const batchMsgs = [
  { role: 'user', content: '改一下' },
  { role: 'assistant', content: '', tool_calls: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
  { role: 'tool', content: 'X'.repeat(5000) },
  { role: 'tool', content: 'Y'.repeat(5000) },
  { role: 'tool', content: 'Z'.repeat(5000) },
]
const br = foldStaleToolOutputs(batchMsgs, 2, 800)
check('并行一批读取即使只有 keepRecent=2 也绝不折叠未看过的当批结果', br.folded === 0 && batchMsgs[2].content.length === 5000)

const nextMsgs = [...batchMsgs, { role: 'assistant', content: '', tool_calls: [{ id: 'd' }] }, { role: 'tool', content: 'NEW' }]
const br2 = foldStaleToolOutputs(nextMsgs, 1, 800)
check('进入下一工具批次后旧批次按预算折叠且不反复重读提示', br2.folded === 3 && !nextMsgs[2].content.includes('请重新调用工具读取'))

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
