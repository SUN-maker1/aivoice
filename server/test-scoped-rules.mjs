// Claude Code 式按需规则（.claude/rules paths 匹配 + 子目录 AGENTS.md 懒加载）单元测试。
// 纯临时目录 + 本地 runTool，不连模型、不烧 token、不动鼠标，可在 CI 直接运行。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from './src/store.ts'
import { runTool } from './src/tools.ts'
import {
  parseRuleMarkdown, globRuleMatch, alwaysRulesForSystem, lazyRulesForToolPaths,
  rootGuideForSystem, clearWorkspaceContextCache,
} from './src/lib/agent/workspaceContext.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'aivoice-scoped-rules-'))
  const store = new SessionStore(root)
  store.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run('wsr', root, '规则测试', 'full')
  const ctx = (body = {}) => ({ store, body: { ws_id: 'wsr', conv_id: 'conv-main', ...body }, readState: {} })

  try {
    console.log('\n== frontmatter 解析 ==')
    const p1 = parseRuleMarkdown('---\npaths:\n  - "server/src/**"\n  - \'desktop/src/*.vue\'\n---\n正文A')
    check('YAML 多行列表 paths 解析且非 always', p1.paths.length === 2 && p1.always === false && p1.body === '正文A', JSON.stringify(p1))
    const p2 = parseRuleMarkdown('---\npaths: ["a/**", "b/*.ts"]\n---\n正文B')
    check('内联数组 paths 解析', p2.paths.length === 2 && p2.always === false)
    const p3 = parseRuleMarkdown('---\npaths: server/**, docs/**\n---\n正文C')
    check('逗号分隔 paths 解析', p3.paths.length === 2 && p3.always === false)
    const p4 = parseRuleMarkdown('---\nalwaysApply: true\n---\n常驻正文')
    check('alwaysApply:true 常驻', p4.always === true && p4.body === '常驻正文')
    const p5 = parseRuleMarkdown('没有 frontmatter 的正文')
    check('无 frontmatter 默认常驻（Claude Code 语义）', p5.always === true && p5.body.includes('没有 frontmatter'))

    console.log('\n== glob 匹配 ==')
    check('server/** 匹配文件与目录本身', globRuleMatch('server/src/a.ts', 'server/**') && globRuleMatch('server', 'server/**'))
    check('server/**/*.ts 匹配零层与多层子目录', globRuleMatch('server/a.ts', 'server/**/*.ts') && globRuleMatch('server/x/y/a.ts', 'server/**/*.ts'))
    check('不含斜杠 *.ts 匹配任意深度', globRuleMatch('a/b/c.ts', '*.ts') && !globRuleMatch('a/b/c.vue', '*.ts'))
    check('花括号展开 {server,desktop}/src/**', globRuleMatch('desktop/src/App.vue', '{server,desktop}/src/**') && !globRuleMatch('ios/web/src/App.vue', '{server,desktop}/src/**'))
    check('反斜杠路径归一化与越界拒绝', globRuleMatch('server\\src\\a.ts', 'server/src/**') && !globRuleMatch('../outside/a.ts', '**'))

    console.log('\n== 规则文件扫描与 paths 触发 ==')
    clearWorkspaceContextCache()
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true })
    writeFileSync(join(root, 'AGENTS.md'), '根全局红线：不入库密钥。')
    writeFileSync(join(root, '.claude', 'rules', 'llm.md'), '---\npaths:\n  - "server/src/llm/**"\n---\nLLM专线规则MARKER_1：thinkingWire 修改守则。')
    writeFileSync(join(root, '.claude', 'rules', 'always.md'), '---\n---\n常驻规则MARKER_ALWAYS')
    mkdirSync(join(root, '.aivoice', 'rules'), { recursive: true })
    writeFileSync(join(root, '.aivoice', 'rules', 'ui.md'), '---\npaths: ["desktop/src/*.vue"]\n---\nUI专线规则MARKER_UI')
    mkdirSync(join(root, 'server', 'src', 'llm'), { recursive: true })
    writeFileSync(join(root, 'server', 'AGENTS.md'), 'server目录规范MARKER_DIR：后端只改 TS。')
    writeFileSync(join(root, 'server', 'src', 'llm', 'thinkingWire.ts'), 'export const a = 1\n')
    writeFileSync(join(root, 'server', 'src', 'other.ts'), 'export const b = 2\n')
    mkdirSync(join(root, 'desktop', 'src'), { recursive: true })

    const alwaysSys = alwaysRulesForSystem(root)
    const rootGuide = rootGuideForSystem(root)
    check('无 paths 规则进常驻 system，paths 规则不进常驻 system', alwaysSys.includes('MARKER_ALWAYS') && !alwaysSys.includes('MARKER_1') && !alwaysSys.includes('MARKER_UI'))
    check('根 AGENTS.md 只含全局红线且不重复进常驻', rootGuide.includes('根全局红线') && !rootGuide.includes('MARKER_1'))

    clearWorkspaceContextCache()
    const lazy1 = lazyRulesForToolPaths('wsr', root, ['server/src/llm/thinkingWire.ts'], { sessionKey: 's1' })
    check('命中 paths 规则 + 子目录 AGENTS.md 懒加载', lazy1.includes('MARKER_1') && lazy1.includes('MARKER_DIR'))
    check('不匹配的规则与根指引不混入懒加载', !lazy1.includes('MARKER_UI') && !lazy1.includes('根全局红线'))
    const lazyRepeat = lazyRulesForToolPaths('wsr', root, ['server/src/llm/thinkingWire.ts'], { sessionKey: 's1' })
    check('同一 sessionKey 同规则不重复注入（省 token）', lazyRepeat === '', lazyRepeat.slice(0, 120))
    const lazyOtherScope = lazyRulesForToolPaths('wsr', root, ['server/src/llm/thinkingWire.ts'], { sessionKey: 'sub:agent1' })
    check('独立 sessionKey（子代理）不受主会话去重影响', lazyOtherScope.includes('MARKER_1'))

    // mtime 变更后重新注入
    const future = new Date(Date.now() + 10000)
    utimesSync(join(root, '.claude', 'rules', 'llm.md'), future, future)
    clearWorkspaceContextCache()
    const lazyUpdated = lazyRulesForToolPaths('wsr', root, ['server/src/llm/thinkingWire.ts'], { sessionKey: 's1' })
    check('规则文件 mtime 更新后同 session 重新注入新版本', lazyUpdated.includes('MARKER_1'))

    console.log('\n== runTool 集成（写/读/改/glob 均触发） ==')
    clearWorkspaceContextCache()
    // 直接写文件（此前从未读过）也要触发按需规则
    const w = await runTool('ws_write_file', { path: 'server/src/llm/newRule.ts', content: 'export const n = 1\n' }, ctx({ conv_id: 'conv-w' }))
    check('ws_write_file 新建文件直接触发 paths 规则', w.ok !== false && String(w.for_model).includes('MARKER_1') && String(w.rules_context || '').includes('MARKER_1'), String(w.for_model).slice(0, 200))
    check('同轮写第二个同规则文件不重复附规则', (await runTool('ws_write_file', { path: 'server/src/llm/newRule2.ts', content: 'export const n2 = 1\n' }, ctx({ conv_id: 'conv-w' }))).rules_context === undefined)
    const r = await runTool('ws_read_file', { path: 'server/src/llm/thinkingWire.ts' }, ctx({ conv_id: 'conv-r' }))
    check('ws_read_file 带规则且不污染 summary', r.ok !== false && String(r.for_model).includes('MARKER_1') && String(r.summary).indexOf('MARKER_1') < 0)
    const g = await runTool('ws_glob', { pattern: 'server/src/llm/*.ts' }, ctx({ conv_id: 'conv-g' }))
    check('ws_glob 命中匹配目录文件也触发 paths 规则', g.ok !== false && String(g.for_model).includes('MARKER_1'), String(g.for_model).slice(-200))
    const e = await runTool('ws_edit_file', { path: 'server/src/other.ts', old: 'const b = 2', new: 'const b = 3' }, ctx({ conv_id: 'conv-e' }))
    check('不匹配文件编辑不误触发 LLM 专线规则', String(e.for_model).indexOf('MARKER_1') < 0)
    const eui = await runTool('ws_write_file', { path: 'desktop/src/Foo.vue', content: '<template><div/></template>\n' }, ctx({ conv_id: 'conv-e' }))
    check('.aivoice/rules 目录同样生效', eui.ok !== false && String(eui.for_model).includes('MARKER_UI'))

    console.log('\n== 单次规则块预算保护 ==')
    clearWorkspaceContextCache()
    writeFileSync(join(root, '.claude', 'rules', 'huge1.md'), `---\npaths: ["big/**"]\n---\n` + '甲'.repeat(13800) + 'BIG1_END')
    writeFileSync(join(root, '.claude', 'rules', 'huge2.md'), `---\npaths: ["big/**"]\n---\n` + 'BIG2_RULE_MARKER\n' + '乙'.repeat(6000))
    clearWorkspaceContextCache()
    const b1 = lazyRulesForToolPaths('wsr', root, ['big/a.ts'], { sessionKey: 'sbudget' })
    check('单次超出 1.8 万字预算时第一份完整保留', b1.includes('BIG1_END') && !b1.includes('BIG2_RULE_MARKER'))
    const b2 = lazyRulesForToolPaths('wsr', root, ['big/a.ts'], { sessionKey: 'sbudget' })
    check('预算放不下的规则未标已注入，下次触发补附', b2.includes('BIG2_RULE_MARKER'), b2.slice(0, 100))

    console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  } finally {
    clearWorkspaceContextCache()
    try { store.close?.() } catch {}
    setTimeout(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}; process.exit(fail ? 1 : 0) }, 100)
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
