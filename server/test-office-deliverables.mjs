// 办公室防假交付/成果收集/自动改派离线测试：临时目录跑，不连外部、不动用户数据。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { extractPromptWantsFileWrite, listRecentWorkspaceFiles, verifyWorkTaskWrites } from './src/lib/office/deliverables.ts'
import { OfficeRuntime } from './src/lib/office/runtime.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 300)}` : '')) }
}

function main() {
  const root = mkdtempSync(join(tmpdir(), 'aivoice-office-deliv-'))
  try {
    check('「hello 林夕 帮我弄一个俄罗斯方块的游戏」识别为写文件意图（原正则漏掉“弄”）',
      extractPromptWantsFileWrite('hello 林夕 帮我弄一个俄罗斯方块的游戏') === true)
    check('「不要看我工程内任何文件」不误判为写文件意图',
      extractPromptWantsFileWrite('不要看我工程内任何文件') === false && extractPromptWantsFileWrite('总结一下本周进展') === false)

    const now = Date.now()
    const oldSec = new Date(now - 3600_000)
    mkdirSync(join(root, 'games', 'tetris'), { recursive: true })
    writeFileSync(join(root, 'index.html'), '<html>pyramid</html>')
    utimesSync(join(root, 'index.html'), oldSec, oldSec)
    writeFileSync(join(root, 'games', 'tetris', 'index.html'), '<html>tetris</html>')
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.html'), 'junk')
    mkdirSync(join(root, '.cache'), { recursive: true })
    writeFileSync(join(root, '.cache', 'hidden.html'), 'hidden')
    mkdirSync(join(root, 'a', 'b', 'c', 'd'), { recursive: true })
    writeFileSync(join(root, 'a', 'b', 'c', 'd', 'too-deep.html'), 'deep')

    const recent = listRecentWorkspaceFiles({ baseDir: root, startMs: now - 60_000, maxDepth: 3, maxFiles: 20 })
    check('递归 3 层能收到子目录 games/tetris/index.html，且排除旧根目录 index.html / node_modules / 隐藏目录 / 超深文件',
      recent.some((f) => f.relPath === 'games/tetris/index.html') &&
      !recent.some((f) => f.relPath === 'index.html') &&
      !recent.some((f) => f.relPath.includes('node_modules') || f.relPath.startsWith('.cache') || f.relPath.includes('too-deep')),
      JSON.stringify(recent.map((f) => f.relPath)))

    const withInclude = listRecentWorkspaceFiles({ baseDir: root, startMs: now - 60_000, maxDepth: 3, includePaths: ['index.html'] })
    check('t.files 明确记录过的根目录文件即使时间戳老也会被保留', withInclude.some((f) => f.relPath === 'index.html'))

    const emptyBase = mkdtempSync(join(tmpdir(), 'aivoice-office-empty-'))
    const fakeReport = '**先给结论：俄罗斯方块已经做好并写入文件，路径为 `games/tetris/index.html`，双击即可玩。** 已做 300 步 Node 测试。'
    const chkFake = verifyWorkTaskWrites({ baseDir: emptyBase, files: [], startedAt: now, report: fakeReport })
    check('假汇报声称已写 games/tetris/index.html 但磁盘零写入时核验判失败', !chkFake.ok && chkFake.reason.includes('未检测到'), chkFake.reason)
    const chkChat = verifyWorkTaskWrites({ baseDir: emptyBase, files: [], startedAt: now, report: '俄罗斯方块的规则是消除横行得分，建议采用 10×20 棋盘。' })
    check('纯问答/建议汇报（未声称写入文件）不误伤', chkChat.ok)
    const chkWritten = verifyWorkTaskWrites({ baseDir: root, files: [], startedAt: now - 10_000, report: fakeReport })
    check('磁盘确实存在本任务时间窗内写入的文件时核验通过', chkWritten.ok)

    // 自动路由改派：无 @ 点名的写文件意图不再落到只读主管
    const linxi = { id: 'linxi', name: '林夕', role: '项目负责人 · 主管', isManager: true, permission: 'auto', capabilities: ['files_read', 'kb'], model: 'm1' }
    const suhe = { id: 'suhe', name: '苏禾', role: '前端与原型', isManager: false, permission: 'auto', capabilities: ['files_read', 'files_write', 'shell'], model: 'm1' }
    const mockThis = {
      chars: new Map([[linxi.id, linxi], [suhe.id, suhe]]),
      runningByChar: new Map(),
      settings: {},
      stores: { cfg: { configPath: '' } },
      listCharactersOrdered: () => [linxi, suhe],
      getManagerId: () => linxi.id,
      workspacePathOf: () => root,
    }
    const rAuto = OfficeRuntime.prototype.resolveDispatch.call(mockThis, { prompt: 'hello 林夕 帮我弄一个俄罗斯方块的游戏', mode: 'auto', targetIds: [] })
    check('自动路由写文件意图不再兜底派给无写权限主管林夕，改派给可写成员',
      rAuto.mode === 'direct' && rAuto.targetIds[0] === suhe.id, JSON.stringify(rAuto.targetIds))

    const rExplicit = OfficeRuntime.prototype.resolveDispatch.call(mockThis, { prompt: '帮我弄一个俄罗斯方块的游戏', mode: 'direct', targetIds: [linxi.id] })
    check('用户显式指定林夕本人时不擅自改换他人', rExplicit.targetIds[0] === linxi.id)

    rmSync(emptyBase, { recursive: true, force: true, maxRetries: 3 })
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
  console.log(`\noffice-deliverables tests: ${pass} passed, ${fail} failed`)
  if (fail) process.exit(1)
}

main()
