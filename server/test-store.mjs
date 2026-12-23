// 数据层单元测试：验证 L0 补齐的表与 CRUD。不依赖服务/网络。
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from './src/store.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-ts-store-'))
const store = new SessionStore(root)

function main() {
  console.log('\n== 表结构 ==')
  const db = store.open()
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
  for (const t of ['kb_docs', 'memories', 'session_summaries', 'shares', 'file_shares']) {
    check(`表存在: ${t}`, tables.includes(t))
  }

  console.log('\n== 记忆 CRUD ==')
  const m = store.memAdd({ id: 'm1', content: '用户喜欢深色主题', scope: 'user', tags: ['偏好'], pinned: true })
  check('新增记忆', m.content === '用户喜欢深色主题' && m.pinned === true, JSON.stringify(m))
  check('列表命中', store.memList('user', '').some((x) => x.id === 'm1'))
  const upd = store.memUpdate('m1', { content: '用户喜欢浅色主题', tags: ['UI'] })
  check('更新记忆', upd.row?.content === '用户喜欢浅色主题' && upd.row?.tags[0] === 'UI', JSON.stringify(upd))
  check('置顶切换', store.memTogglePin('m1')?.pinned === false)
  store.memBumpHits(['m1'])
  check('命中计数', store.memGet('m1')?.hits === 1)
  check('删除记忆', store.memDelete('m1') && !store.memGet('m1'))

  console.log('\n== 会话摘要 ==')
  check('摘要初始为空', store.summaryGet('c1', 'md5a') === '')
  store.summarySave('c1', 'md5a', '这是前情提要')
  check('摘要保存/读取', store.summaryGet('c1', 'md5a') === '这是前情提要')

  console.log('\n== 知识库 ==')
  const id = store.kbAdd({ title: '产品说明', folder: 'docs', source: 'manual', chars: 20, text: 'aivoice 是语音助手' })
  check('新增文档', id > 0)
  check('按目录列出', store.kbList('docs').some((x) => x.id === id))
  check('全文 LIKE 检索', store.kbSearchLike('语音助手').some((x) => x.id === id))
  check('删除文档', store.kbDelete(id) && !store.kbGet(id))

  console.log('\n== 分享 ==')
  store.shareSave('sh1', '会话分享', 'conv-json')
  check('会话分享', store.shareGet('sh1')?.title === '会话分享')
  store.fileShareSave('fs1', '/tmp/a.txt', '笔记')
  check('文件分享', store.fileShareGet('fs1')?.path === '/tmp/a.txt')

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  store.close()
  setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}; process.exit(fail ? 1 : 0) }, 100)
}
main()
