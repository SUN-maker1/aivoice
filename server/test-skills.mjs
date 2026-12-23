// 技能闭环回归：use_skill 工具加载正文（用户技能 + 工作区项目技能）、不存在时给清单、
// metaPrompt 目录渐进披露文本、refPrompt @引用注入文本。
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runTool } from './src/tools.ts'
import { createConfigStore } from './src/config.ts'
import { SessionStore } from './src/store.ts'
import { discoverProjectSkills, findSkill, mergeSkills, metaPrompt, refPrompt, skillDetail } from './src/lib/agent/skills.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'aivoice-skills-'))
writeFileSync(join(root, 'config.json'), JSON.stringify({
  skills: [
    { id: 's1', name: 'ppt-review', desc: '审阅 PPT 大纲', content: '# 审阅规则\n1. 先查结构', enabled: true },
    { id: 's2', name: 'disabled-skill', desc: '已停用', content: 'x', enabled: false },
  ],
}))
// 工作区项目技能
mkdirSync(join(root, 'proj', '.aivoice', 'skills', 'my-skill'), { recursive: true })
writeFileSync(join(root, 'proj', '.aivoice', 'skills', 'my-skill', 'SKILL.md'), '---\nname: my-skill\ndescription: 项目专用流程\n---\n\n# 项目流程\n跑 build 再验收。\n')
mkdirSync(join(root, 'proj', 'sub'), { recursive: true })

const cfgStore = createConfigStore(root)
const store = new SessionStore(root)
store.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,perm) VALUES(?,?,?,?)').run('ws1', join(root, 'proj'), 'p', 'full')
const ctx = { store, cfgStore, body: { ws_id: 'ws1', conv_id: 'c1' }, readState: {} }

console.log('\n== 技能发现与合并 ==')
const proj = discoverProjectSkills(join(root, 'proj'))
check('发现项目技能 SKILL.md', proj.length === 1 && proj[0].name === 'my-skill', JSON.stringify(proj.map((s) => s.name)))
const merged = mergeSkills([{ name: 'ppt-review', desc: 'd', content: 'c', enabled: true }], proj)
check('合并去重（项目优先）', merged.length === 2 && merged[0].scope === 'project', JSON.stringify(merged.map((s) => s.name)))
check('停用技能不进清单', !merged.some((s) => s.name === 'disabled-skill'))

console.log('\n== use_skill 工具 ==')
const ok = await runTool('use_skill', { name: 'my-skill' }, ctx)
check('加载项目技能正文', ok.ok === true && String(ok.for_model).includes('跑 build 再验收'), ok.for_model?.slice(0, 60))
check('summary 带技能名', String(ok.summary).includes('my-skill'))
const ok2 = await runTool('use_skill', { name: 'PPT-REVIEW' }, ctx)
check('大小写不敏感匹配用户技能', ok2.ok === true && ok2.label === '技能 › ppt-review', ok2.summary)
const no = await runTool('use_skill', { name: 'nope' }, ctx)
check('不存在时给可用清单', no.ok === false && String(no.for_model).includes('my-skill') && String(no.for_model).includes('ppt-review'), no.for_model?.slice(0, 80))

console.log('\n== 目录与引用注入文本 ==')
const cat = metaPrompt(merged)
check('metaPrompt 含清单与 use_skill 指引', cat.includes('use_skill') && cat.includes('my-skill') && cat.includes('ppt-review'))
check('refPrompt 命中技能带完整正文', refPrompt(findSkill(merged, 'my-skill'), 'my-skill').includes('跑 build 再验收'))
check('refPrompt 未命中给降级说明', refPrompt(null, 'ghost').includes('ghost') && refPrompt(null, 'ghost').includes('不存在'))
check('skillDetail 含限制工具行', skillDetail({ name: 'x', allowed_tools: ['ws_read_file'], content: 'body' }).includes('限制工具'))

console.log(`\n== 技能闭环：${pass} 通过 / ${fail} 失败 ==`)
process.exit(fail ? 1 : 0)
