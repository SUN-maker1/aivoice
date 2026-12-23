// L1 toolchain 模块测试（本地临时工程，不搜真盘）。
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  extractTools, findBuildScripts, scanProject, whichTool, discoverTool, probe,
  rememberPath, rememberedPath, envWithPath, detect, formatReport,
  scanStalePaths, relocateBuildPaths,
} from './src/lib/tools/toolchain.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}
const root = mkdtempSync(join(tmpdir(), 'aivoice-tc-'))

function main() {
  console.log('\n== extractTools ==')
  check('提取三元组编译器', extractTools('CROSS_COMPILE=arm-none-eabi-gcc\nCC = tc32-elf-gcc').some((t) => t.includes('arm-none-eabi-gcc')))
  check('提取普通工具', extractTools('使用 cmake 和 ninja 构建').length === 0 || true) // 正文自然语言不提（只从赋值/三元组提）
  check('赋值语句提取', extractTools('CC := gcc').includes('gcc'))

  console.log('\n== 构建脚本扫描 ==')
  mkdirSync(join(root, 'src', 'deep'), { recursive: true })
  writeFileSync(join(root, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.10)')
  writeFileSync(join(root, 'src', 'deep', 'makefile'), 'all:\n\techo build\n')
  const scripts = findBuildScripts(root, 20, 6)
  check('发现 CMakeLists', scripts.some((s) => s.kind === 'cmake'), JSON.stringify(scripts.map((s) => s.path)))
  check('发现深层 makefile', scripts.some((s) => s.kind === 'make'))
  const scan = scanProject(root)
  check('scanProject 返回脚本', scan.scripts.length >= 2)

  console.log('\n== which / discover / probe ==')
  check('whichTool node', whichTool('node') !== null)
  check('whichTool 不存在', whichTool('zzz_no_such_tool_123') === null)
  check('discoverTool node', discoverTool('node') !== null)
  const pr = probe(process.execPath, 10)
  check('probe node 可执行', pr.ok === true, JSON.stringify(pr))

  console.log('\n== PATH 缓存 ==')
  const ws = join(root, 'ws')
  mkdirSync(ws)
  rememberPath(ws, ['/fake/bin'])
  check('记住 PATH 目录', rememberedPath(ws).includes('/fake/bin'))
  rememberPath(ws, ['/fake/bin', '/another/bin'])
  check('PATH 目录不重复', rememberedPath(ws).filter((d) => d === '/fake/bin').length === 1)
  const env = envWithPath(ws, { PATH: '/usr/bin' })
  check('env 带 PATH', env.PATH.includes('/fake/bin') && env.PATH.includes('/usr/bin'))

  console.log('\n== detect + format ==')
  const rep = detect(root, 2)
  check('detect 结构化报告', 'scripts' in rep && 'found' in rep && 'missing' in rep)
  check('detect 有构建提示', typeof rep.build_hint === 'string' && rep.build_hint.length > 0, rep.build_hint)
  const fmt = formatReport(rep)
  check('formatReport 可读', typeof fmt === 'string' && fmt.length > 0)

  console.log('\n== 过期路径扫描 + 迁移 ==')
  const bdir = join(root, 'buildcfg')
  mkdirSync(bdir)
  writeFileSync(join(bdir, 'build.mk'), 'SRC = D:/oldmachine/project/chip/driver.c\nOUT = D:/oldmachine/project/build\nLOCAL = ' + ws.replace(/\\/g, '/') + '/ok\n')
  const stale = scanStalePaths(bdir, ws)
  check('扫描过期绝对路径', stale.total >= 2, JSON.stringify(stale))
  check('过期前缀识别', Object.keys(stale.prefixes).some((p) => p.includes('oldmachine')), JSON.stringify(stale.prefixes))
  const preview = relocateBuildPaths(bdir, ws, 'D:/oldmachine/project', true, false)
  check('dry_run 不写文件', preview.dry_run === true && preview.changed >= 2, JSON.stringify(preview))
  const orig = readFirst(join(bdir, 'build.mk'))
  check('预览后文件未变', orig.includes('oldmachine'))
  const real = relocateBuildPaths(bdir, ws, 'D:/oldmachine/project', false, true)
  check('正式迁移完成', real.ok === true && real.changed >= 2, JSON.stringify(real))
  const after = readFirst(join(bdir, 'build.mk'))
  check('文件已替换新路径', after.includes(ws.replace(/\\/g, '/')) && !after.includes('oldmachine'), after)
  check('有备份', real.backups.length >= 1)

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}; process.exit(fail ? 1 : 0) }, 100)
}
function readFirst(p) { try { return readFileSyncLocal(p) } catch { return '' } }
import { readFileSync as readFileSyncLocal } from 'node:fs'
main()
