// L1 模块单元测试：验证翻译后的纯逻辑模块行为对齐 Python。
import {
  commandRisk, permMode, allows, commandSig, approveSessionTool, isSessionApproved, configure,
} from './src/lib/agent/permissions.ts'
import {
  isPlanIntent, stripPlanPrefix, buildPlan, planApprovedText, isWaitingApproval, READ_ONLY_TOOLS,
} from './src/lib/agent/planmode.ts'
import { parseJsonObject, withJsonObject, withoutJsonObject, supportsJsonObject } from './src/lib/common/jsonmode.ts'
import { applyCacheControl, useExplicitCache, stablePrefixReport } from './src/lib/llm/promptcache.ts'
import {
  setGoal, getGoal, budgetView, budgetTick, budgetAddTokens, configureGoalStore, deleteGoal,
} from './src/lib/agent/goalstore.ts'
import { foldStaleToolImages } from './src/lib/agent/longtask.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${detail}` : '')) }
}

function main() {
  console.log('\n== permissions ==')
  check('只读命令判定', commandRisk('git status', 'bash').level === 'readonly')
  check('危险命令判定', commandRisk('rm -rf /', 'bash').level === 'dangerous')
  check('敏感路径判定', commandRisk('cat .env', 'bash').level === 'sensitive')
  check('普通命令', commandRisk('python main.py', 'bash').level === 'normal')
  check('模式别名 ask→default', permMode({ perm_mode: 'ask' }) === 'default')
  check('模式别名 yolo→auto', permMode({ perm_mode: 'yolo' }) === 'auto')
  check('非法模式回落 default', permMode({ perm_mode: 'xxx' }) === 'default')
  configure(() => ({ perm_mode: 'plan' }), ['ws_write_file'])
  check('plan 模式拦写工具', allows({ perm_mode: 'plan' }, 'ws_write_file').ok === false)
  check('plan 模式放行读工具', allows({ perm_mode: 'plan' }, 'ws_read_file').ok === true)
  check('loader 提供 perm_mode', permMode(null) === 'plan')
  check('会话批准签名', (approveSessionTool('c1', 'ws_write_file', 'sig1'), isSessionApproved('c1', 'ws_write_file', 'sig1')))
  const s1 = commandSig('Get-Content  file.txt'), s2 = commandSig('get-content file.txt')
  check('命令签名归一化', s1 === s2, `${s1} vs ${s2}`)

  console.log('\n== planmode ==')
  check('计划意图识别', isPlanIntent('先给个计划') && isPlanIntent('/plan 做这个'))
  check('非计划意图', !isPlanIntent('你好'))
  check('去除 /plan 前缀', stripPlanPrefix('/plan 做这个') === '做这个')
  const plan = buildPlan(['步骤一', '步骤二', '步骤三', '步骤四', '步骤五', '步骤六', '步骤七'])
  check('计划最多 6 步', plan.steps.length === 6)
  check('计划状态 waiting', plan.status === 'waiting')
  check('批准文本含步骤', /1\. 步骤一/.test(planApprovedText(plan)))
  check('只读工具集合含 ws_git', READ_ONLY_TOOLS.has('ws_git'))

  console.log('\n== jsonmode ==')
  check('纯 JSON 解析', parseJsonObject('{"a":1}')?.a === 1)
  check('代码块 JSON 解析', parseJsonObject('```json\n{"a":2}\n```')?.a === 2)
  check('夹解释 JSON 解析', parseJsonObject('好的：{"a":3} 希望有帮助')?.a === 3)
  check('解析失败返回 null', parseJsonObject('没有 json') === null)
  check('response_format 注入', withJsonObject({ a: 1 }).response_format.type === 'json_object')
  check('response_format 移除', !('response_format' in withoutJsonObject(withJsonObject({ a: 1 }))))
  check('老模型不支持 json_object', supportsJsonObject('qwen-plus') === false)

  console.log('\n== promptcache ==')
  const msgs = [{ role: 'system', content: '你是助手' }, { role: 'user', content: 'hi' }]
  const info = applyCacheControl(msgs, [{ fn: 1 }])
  check('缓存断点统计（system+历史尾+工具）', info.applied && info.breakpoints === 3, JSON.stringify(info))
  check('system content 转块', Array.isArray(msgs[0].content))
  check('历史尾消息打断点', Array.isArray(msgs[1].content) && msgs[1].content[0].cache_control?.type === 'ephemeral', JSON.stringify(msgs[1]))
  check('anthropic 端点判定', useExplicitCache('https://api.anthropic.com/v1') === true)
  check('openai 端点不打标记', useExplicitCache('https://api.deepseek.com/v1') === false)
  check('稳定前缀检测 UUID', stablePrefixReport([{ role: 'system', content: 'id 550e8400-e29b-41d4-a716-446655440000' }]).issues.includes('UUID'))

  console.log('\n== tool images ==')
  const toolImageMessages = Array.from({ length: 4 }, (_, i) => ({
    role: 'user',
    content: [
      { type: 'text', text: `【工具图片结果】第 ${i + 1} 张` },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ],
  }))
  const foldedImages = foldStaleToolImages(toolImageMessages, 2)
  check('旧工具图片折叠、最近两张保留', foldedImages.folded === 2 && !toolImageMessages[0].content.some((p) => p.type === 'image_url') && toolImageMessages[3].content.some((p) => p.type === 'image_url'), JSON.stringify(foldedImages))

  console.log('\n== goalstore ==')
  let persisted = 0
  configureGoalStore(() => { persisted++ }, () => {})
  const g = { goal: '完成迁移', state: 'running', budget_sec: 100, budget_tokens: 1000, last_tick: Date.now() / 1000 - 5 }
  setGoal('c1', g)
  check('目标读取', getGoal('c1')?.goal === '完成迁移')
  check('预算视图剩余', budgetView(g).remain_tokens === 1000)
  budgetAddTokens('c1', { prompt: 600, completion: 500 })
  check('token 超预算自动 blocked', getGoal('c1')?.state === 'blocked')
  check('落库被调用', persisted > 0)
  deleteGoal('c1')
  check('目标删除', getGoal('c1') === undefined)

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}
main()
