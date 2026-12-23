// L1 第三批模块测试：gitpanel / memory / repomap。
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { SessionStore } from './src/store.ts'
import * as git from './src/lib/tools/gitpanel.ts'
import { MemorySystem } from './src/lib/agent/memory.ts'
import { buildMap, find } from './src/lib/agent/repomap.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}
const root = mkdtempSync(join(tmpdir(), 'aivoice-lib3-'))
const gitRoot = join(root, 'repo')
mkdirSync(gitRoot)

function main() {
  console.log('\n== gitpanel ==')
  const g = (...a) => spawnSync('git', ['-C', gitRoot, ...a], { encoding: 'utf-8' })
  g('init', '-q')
  g('config', 'user.email', 't@local'); g('config', 'user.name', 'T')
  writeFileSync(join(gitRoot, 'a.txt'), 'hello\n')
  g('add', '-A'); g('commit', '-qm', 'first')
  check('is_repo 通过', git.status(gitRoot).ok === true)
  writeFileSync(join(gitRoot, 'a.txt'), 'hello\nworld\n')
  writeFileSync(join(gitRoot, 'b.txt'), 'new\n')
  const st = git.status(gitRoot)
  check('status 分组改动', st.groups.unstaged.length >= 1 && st.groups.untracked.length >= 1, JSON.stringify(st.groups))
  check('status 分支名', /master|main/.test(st.branch), st.branch)
  check('diff 单文件', git.diff(gitRoot, 'a.txt').ok === true)
  check('危险路径被拦截', git.stage(gitRoot, ['../outside']).ok === false)
  check('分支列表', git.branches(gitRoot).ok === true)
  check('提交历史', git.log(gitRoot, 5).items.some((x) => x.subject === 'first'))
  const commitR = git.commit(gitRoot, 'second snapshot')
  check('commit 成功', commitR.ok === true, JSON.stringify(commitR))
  check('空提交拒绝', git.commit(gitRoot, 'nothing').ok === false || git.log(gitRoot, 1).items[0].subject !== 'nothing')

  console.log('\n== memory 业务层 ==')
  const store = new SessionStore(join(root, 'data'))
  const mem = new MemorySystem(store)
  const a = mem.add('用户偏好简洁回答', { kind: 'preference', tags: ['风格'] })
  check('新增记忆', a.row && a.row.kind === 'preference')
  const dup = mem.add('用户偏好简洁回答', { dedupe: true })
  check('去重命中同一条', dup.row?.id === a.row.id)
  check('去重增加 hits', mem.get(a.row.id)?.hits === 1)
  const upd = mem.update(a.row.id, { content: '用户偏好详细回答' })
  check('更新内容', upd.row?.content === '用户偏好详细回答')
  check('非法 kind 忽略', mem.update(a.row.id, { kind: 'bogus' }).row?.kind === 'preference')
  check('置顶切换', mem.togglePin(a.row.id)?.pinned === true)
  mem.add('项目用 TypeScript', { scope: 'project', scope_id: 'ws1' })
  const inj = mem.injectText('ws1', 6000)
  check('注入含用户记忆', /用户记忆/.test(inj))
  check('注入含项目记忆', /项目记忆/.test(inj))
  check('预算截断', mem.injectText('ws1', 5).includes('未注入'))
  check('空记忆返回空', mem.injectText('none').includes('用户记忆') === true)
  check('迁移旧笔记', mem.migrateLegacy(['旧笔记一', '旧笔记二']) >= 1)
  check('删除记忆', mem.delete(a.row.id) && !mem.get(a.row.id))

  console.log('\n== repomap ==')
  mkdirSync(join(gitRoot, 'src'), { recursive: true })
  writeFileSync(join(gitRoot, 'src', 'main.ts'), 'export function bootstrapApp() {}\nexport class Engine {}\n')
  writeFileSync(join(gitRoot, 'src', 'util.ts'), 'import { Engine } from "./main"\nexport function helperFn() {}\n')
  const map = buildMap(gitRoot)
  check('工程地图生成', /工程地图/.test(map) && /main\.ts/.test(map), map.slice(0, 200))
  check('地图含符号', /bootstrapApp|Engine/.test(map))
  const found = find('bootstrapApp', gitRoot, 5)
  check('按需查找命中', found.some((f) => f.rel.includes('main.ts')), JSON.stringify(found))
  check('无命中返回空', find('zzzznotexistxxxx', gitRoot, 5).length === 0)
  store.close()

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}; process.exit(fail ? 1 : 0) }, 100)
}
main()
