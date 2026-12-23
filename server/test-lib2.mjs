// L1 第二批模块测试：skillauto / mcpconfig / extensions / skills / semantic。
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SequenceTracker } from './src/lib/agent/skillauto.ts'
import { discoverProjectMcp, mergeMcp, validateEntry, sanitizeName } from './src/lib/integrations/mcpconfig.ts'
import { saveHook, runHooks, saveCommand, expandCommand, HOOK_EVENTS } from './src/lib/integrations/extensions.ts'
import { parseFrontmatter, skillFromMd, discoverProjectSkills, mergeSkills, metaPrompt, findSkill, skillDetail } from './src/lib/agent/skills.ts'
import { SemanticIndex } from './src/lib/agent/semantic.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}
const root = mkdtempSync(join(tmpdir(), 'aivoice-lib2-'))

function main() {
  console.log('\n== skillauto ==')
  const tr = new SequenceTracker()
  const seq = ['ws_read_file', 'ws_grep', 'ws_read_file', 'ws_edit_file', 'ws_run_command']
  tr.record('c1', seq); tr.record('c2', seq); tr.record('c3', seq)
  const sug = tr.popSuggestion()
  check('重复工作流生成建议', sug && sug.count >= 3, JSON.stringify(sug))
  check('建议标题为中文动作', sug && /读文件|搜索/.test(sug.name), sug?.name)
  check('低于窗口阈值忽略', (tr.record('c4', ['ws_read_file']), tr.popSuggestion()) === null)

  console.log('\n== mcpconfig ==')
  check('名字清洗', sanitizeName('my server!@#') === 'my_server___')
  check('校验合法 stdio', validateEntry({ name: 'test', command: 'node', args: [] }).ok === true)
  check('校验非法名字', validateEntry({ name: 'has space' }).ok === false)
  check('校验非法 URL', validateEntry({ name: 'x', url: 'ftp://x' }).ok === false)
  check('校验 args 非数组', validateEntry({ name: 'x', command: 'n', args: 'bad' }).ok === false)
  const merged = mergeMcp(
    [{ name: 'a', command: 'user' }, { name: 'b', command: 'userb' }],
    [{ name: 'a', command: 'project' }],
    ['b'],
  )
  check('project 同名覆盖 user', merged.find((x) => x.name === 'a')?.command === 'project')
  check('禁用标记生效', merged.find((x) => x.name === 'b')?.enabled === false)
  // 项目发现
  mkdirSync(join(root, '.aivoice'), { recursive: true })
  writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['x.js'] } } }))
  const disc = discoverProjectMcp(root)
  check('发现项目 MCP', disc.length === 1 && disc[0].name === 'demo' && disc[0].scope === 'project', JSON.stringify(disc))

  console.log('\n== extensions hooks ==')
  check('hook 事件全集（含 Kimi Code 新增事件）', HOOK_EVENTS.length >= 15 && HOOK_EVENTS.includes('user_prompt_queued') && HOOK_EVENTS.includes('turn_started'))
  const cfg = {}
  const r1 = saveHook(cfg, { name: 'block-rm', event: 'pre_tool', matcher: 'ws_run_command', command: 'echo ok' })
  check('保存 hook', r1.ok === true)
  const r2 = saveHook(cfg, { name: 'bad', event: 'no_such_event', command: 'x' })
  check('非法事件拒绝', r2.ok === false)
  const hookRes = runHooks(cfg, 'pre_tool', 'ws_run_command', { args: {} })
  check('hook 执行记录日志', hookRes.logs.length === 1 && hookRes.logs[0].ok === true, JSON.stringify(hookRes))
  const noMatch = runHooks(cfg, 'pre_tool', 'ws_read_file', { args: {} })
  check('matcher 不匹配不执行', noMatch.logs.length === 0)

  console.log('\n== extensions 斜杠命令 ==')
  const c2 = {}
  const cmd = saveCommand(c2, { name: 'review', content: '审查 $ARGUMENTS 的第 $1 项' })
  check('保存命令', cmd.ok === true)
  const exp = expandCommand(c2, '/review 登录模块 权限')
  check('命令展开 $ARGUMENTS', exp.text.includes('登录模块 权限'), exp.text)
  check('命令展开 $1', exp.text.includes('登录模块'), exp.text)
  check('返回命令名', exp.name === 'review')
  check('未匹配原样返回', expandCommand(c2, '/unknown x').name === '')

  console.log('\n== skills ==')
  const md = `---
name: pdf-tools
description: |
  处理 PDF 文件
allowed-tools: [ws_read_file, ws_run_command]
---
# PDF 技能正文
用工具处理 PDF。`
  const { meta, body } = parseFrontmatter(md)
  check('frontmatter name', meta.name === 'pdf-tools')
  check('frontmatter 多行描述', /处理 PDF/.test(meta.description), meta.description)
  check('frontmatter 数组', Array.isArray(meta['allowed-tools']) && meta['allowed-tools'].length === 2)
  check('正文提取', /PDF 技能正文/.test(body))
  const sk = skillFromMd(md, 'project', 'skills/pdf/SKILL.md')
  check('技能对象构造', sk.name === 'pdf-tools' && sk.allowed_tools.length === 2)
  // 项目发现
  mkdirSync(join(root, 'skills', 'demo'), { recursive: true })
  writeFileSync(join(root, 'skills', 'demo', 'SKILL.md'), md.replace('pdf-tools', 'demo-skill'))
  const found = discoverProjectSkills(root)
  check('发现项目技能', found.some((s) => s.name === 'demo-skill'), JSON.stringify(found.map((s) => s.name)))
  const mergedSk = mergeSkills([{ name: 'demo-skill', content: 'old', enabled: true }, { name: 'user-only', content: 'u', enabled: true }], found)
  check('project 技能覆盖 user', mergedSk.find((s) => s.name === 'demo-skill')?.scope === 'project')
  check('user 技能保留', mergedSk.some((s) => s.name === 'user-only'))
  check('元数据提示含技能名', /demo-skill/.test(metaPrompt(mergedSk)))
  check('查找技能宽松匹配', findSkill(mergedSk, 'demo skill') !== null)
  check('技能详情含正文', /PDF 技能正文|处理/.test(skillDetail(sk)))

  console.log('\n== semantic ==')
  const idx = new SemanticIndex()
  const ok = idx.fit([
    { id: 1, title: '天气', text: '今天天气晴朗适合出门散步，气温适中' },
    { id: 2, title: '付款', text: '用户付款需要使用银行卡或支付宝完成交易' },
    { id: 3, title: '编程', text: '编程语言如 TypeScript 用于开发软件应用' },
  ])
  check('索引建立', ok === true)
  const q1 = idx.query('付款银行卡', 2)
  check('语义检索命中付款', q1.some((x) => x.id === 2), JSON.stringify(q1))
  const json = idx.toJSON()
  const restored = SemanticIndex.fromJSON(json)
  check('JSON 序列化往返', restored && restored.query('天气').some((x) => x.id === 1))

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}; process.exit(fail ? 1 : 0) }, 100)
}
main()
