// 结果内容新颖度与临时文件判定的纯函数测试
import { isScratchWritePath, extractReadContentLines, isNovelReadProgress, trackReadNovelty } from './src/lib/agent/loopProgress.ts'

let pass = 0, fail = 0
const check = (label, cond) => { if (cond) pass++; else fail++, console.log('FAIL', label) }

check('识别 tmp_*.txt 切片临时文件', isScratchWritePath('tmp_a.txt') && isScratchWritePath('sub/tmp_slice1.txt') && isScratchWritePath('a.tmp') && isScratchWritePath('tmp/x.txt'))
check('正式产物不算临时文件', !isScratchWritePath('pyramid/index.html') && !isScratchWritePath('src/main.ts'))

const body = Array.from({ length: 200 }, (_, i) => `code line ${i + 1}`).join('\n')
const mkRead = (start, end) => Array.from({ length: end - start }, (_, i) => `${start + i + 1}\tcode line ${start + i + 1}`).join('\n')
const seen = new Set()
check('首次读取是有效进展', isNovelReadProgress(extractReadContentLines('【头】\n' + mkRead(0, 80)), seen))
check('换文件名+只偏移 5 行重叠重读不算进展', !isNovelReadProgress(extractReadContentLines('【头】\n' + mkRead(5, 85)), seen))
check('大步前进读新代码（重叠比例高但新增行多）仍算进展', isNovelReadProgress(extractReadContentLines('【头】\n' + mkRead(60, 240)), seen))
check('空内容/越界 EOF 不算进展', !isNovelReadProgress([], seen) && trackReadNovelty([], seen).count === 0)
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
