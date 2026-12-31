// 工具 schema 延迟加载测试：核心集完整 / 长尾精简 / 全量开关 / ws_tool_search 返回完整参数。
import { selectToolSpec, CORE_TOOL_NAMES, runTool } from './src/tools.ts'
import { estTokens } from './src/llm.ts'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from './src/store.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

async function main() {
  console.log('\n== 渐进披露（核心 schema + 扩展目录 + 检索激活） ==')
  const lean = selectToolSpec({ tools: true, ws_id: 'w' })
  const full = selectToolSpec({ tools: true, ws_id: 'w', tool_full: true })
  check('核心工具全部下发', [...CORE_TOOL_NAMES].every((n) => lean.some((t) => t.function.name === n)))
  check('ws_agent 精简常驻 schema 可直接委派（ws_agents 仍走检索激活）', (() => {
    const t = lean.find((x) => x.function.name === 'ws_agent')
    return !!t && !!t.function.parameters.properties?.task && !t.function.description.includes('ws_tool_search(ws_agent)')
  })())
  check('ws_tool_search 描述列出可检索延迟扩展工具（含 ws_agents）', /ws_agents/.test(lean.find((t) => t.function.name === 'ws_tool_search').function.description))

  const core = lean.find((t) => t.function.name === 'ws_read_file')
  check('核心工具完整参数', Object.keys(core.function.parameters.properties || {}).length > 0)
  check('核心集不含长尾（ws_agent 用独立精简常驻 schema）', !CORE_TOOL_NAMES.has('ws_agent'))
  check('工作区视觉自检工具 ws_preview / ws_browser 常驻完整 schema', ['ws_preview', 'ws_browser'].every((n) => {
    const t = lean.find((x) => x.function.name === n)
    return !!t && Object.keys(t.function.parameters?.properties || {}).length > 0
  }))
  check('全量模式包含全部工具', full.every((t) => Object.keys(t.function.parameters.properties || {}).length > 0) && full.length > lean.length)

  console.log('\n== token 节省 ==')
  const leanTokens = estTokens(JSON.stringify(lean))
  const fullTokens = estTokens(JSON.stringify(full))
  const saved = Math.round((1 - leanTokens / fullTokens) * 100)
  check('节省 >= 35%', saved >= 35, `lean=${leanTokens} full=${fullTokens} saved=${saved}%`)
  console.log(`  (实测 ${fullTokens} → ${leanTokens} token，省 ${saved}%)`)

  console.log('\n== 无工作区 / 无工具请求 ==')
  check('无请求返回空', selectToolSpec({}).length === 0)
  const noWs = selectToolSpec({ tools: true })
  check('无 ws_id 不含工作区工具', !noWs.some((t) => ['ws_read_file', 'ws_write_file'].includes(t.function.name)))

  console.log('\n== ws_tool_search 返回完整参数 ==')
  const root = mkdtempSync(join(tmpdir(), 'aivoice-lazy-'))
  const store = new SessionStore(root)
  const ctx = { store, body: { tools: true, ws_id: 'w' }, readState: {} }
  const r = await runTool('ws_tool_search', { query: 'ws_agent' }, ctx)
  check('搜索命中长尾工具', /ws_agent/.test(r.for_model || ''), JSON.stringify(r).slice(0, 200))
  check('搜索命中后返回待激活工具名', Array.isArray(r.activated_tools) && r.activated_tools.includes('ws_agent'), JSON.stringify(r.activated_tools))
  check('返回参数详情', /参数：/.test(r.for_model || '') && /task|kind/.test(r.for_model || ''), JSON.stringify(r).slice(0, 400))
  check('返回必填标记', /必填/.test(r.for_model || ''), JSON.stringify(r).slice(0, 400))
  store.close()

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  setTimeout(() => { process.exit(fail ? 1 : 0) }, 100)
}
main().catch((e) => { console.error(e); process.exit(2) })
