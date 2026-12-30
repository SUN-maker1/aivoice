// 上下文工程测试：AGENT.md 注入 / 目录树 / 工程画像 / repo map / 路径级规范 / 缓存。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { workspaceOverview, rootGuideForSystem, pathRules, clearWorkspaceContextCache } from './src/lib/agent/workspaceContext.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}
const root = mkdtempSync(join(tmpdir(), 'aivoice-ctx-'))

function main() {
  // 造一个工程
  mkdirSync(join(root, 'src', 'core'), { recursive: true })
  writeFileSync(join(root, 'AGENT.md'), '# 项目约定\n用 LF 换行，测试先跑 npm test。')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { vue: '^3', vite: '^5' } }))
  writeFileSync(join(root, 'src', 'core', 'AGENT.md'), '本目录是核心模块，改动需评审。')
  writeFileSync(join(root, 'src', 'core', 'engine.py'), 'def calculate(x):\n    return x + 1\n')
  writeFileSync(join(root, 'src', 'index.ts'), 'export function main() {}\n')
  mkdirSync(join(root, 'node_modules'))

  console.log('\n== 工作区开局概览 ==')
  clearWorkspaceContextCache()
  const ov = workspaceOverview('ws1', root)
  check('含目录树', /工作区目录结构/.test(ov) && /src\//.test(ov), ov.slice(0, 300))
  check('跳过 node_modules', !/node_modules/.test(ov), ov.slice(0, 500))
  const guideTxt = rootGuideForSystem(root)
  check('注入 AGENT.md 指引（完整进入稳定 system 前缀，不再塞概览尾部）', /项目约定/.test(guideTxt) && /LF 换行/.test(guideTxt) && !/项目约定/.test(ov), guideTxt.slice(-200))
  check('识别工程画像', /技术栈/.test(ov) && /Vue3/.test(ov), ov.slice(0, 600))
  check('给出构建命令', /npm run build/.test(ov))
  check('含 repo map', /工程地图/.test(ov) || /engine/.test(ov))
  check('含入口/符号', /index\.ts|calculate/.test(ov))

  console.log('\n== 缓存 ==')
  const t0 = Date.now()
  workspaceOverview('ws1', root)
  const cachedMs = Date.now() - t0
  check('缓存命中极快', cachedMs < 50, `${cachedMs}ms`)
  clearWorkspaceContextCache()
  const fresh = workspaceOverview('ws1', root)
  check('清缓存后重新生成', fresh === ov || /工作区目录结构/.test(fresh))

  console.log('\n== 路径级规范 ==')
  const rules = pathRules('ws1', root, 'src/core/engine.py')
  check('带出子目录规范', /目录规范/.test(rules) && /核心模块/.test(rules), rules)
  const rootRule = pathRules('ws1', root, 'index.ts')
  check('根目录文件不重复注入', rootRule === '')
  const noRule = pathRules('ws1', root, 'src/index.ts')
  check('无规范目录返回空', noRule === '', noRule)
  check('越界路径返回空', pathRules('ws1', root, '../../etc/passwd') === '')

  console.log('\n== 边界 ==')
  check('不存在工作区返回空', workspaceOverview('wsx', join(root, 'nope')) === '')
  writeFileSync(join(root, 'CLAUDE.md'), 'Claude 约定')
  clearWorkspaceContextCache()
  const ov2 = workspaceOverview('ws2', root)
  const guide2 = rootGuideForSystem(root)
  check('AGENT.md 优先于 CLAUDE.md', /项目约定/.test(guide2) && !/Claude 约定/.test(guide2) && !/Claude 约定/.test(ov2), guide2.slice(-200))

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  clearWorkspaceContextCache()
  setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}; process.exit(fail ? 1 : 0) }, 100)
}
main()
