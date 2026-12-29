// Office 团队协作潜能、智能分流、提速调度、同伴接力与迟到补充闭环的离线确定性回归测试。
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createConfigStore, saveConfig } from './src/config.ts'
import { SessionStore } from './src/store.ts'
import { OfficeRuntime } from './src/lib/office/runtime.ts'
import { foldStaleOfficeHistory, salvagePartialPlan, normalizeOfficePlan } from './src/lib/office/policy.ts'
import { extractPeerAssistRequests } from './src/lib/office/brain.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 600)}` : '')) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeout = 12000, step = 30) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const v = fn()
    if (v) return v
    await sleep(step)
  }
  throw new Error('waitFor 超时')
}
async function cleanupDir(d) {
  for (let i = 0; i < 10; i++) {
    try { rmSync(d, { recursive: true, force: true }); return } catch {}
    await sleep(120)
  }
}
function makeCs(dir) {
  const cs = createConfigStore(dir)
  saveConfig(cs, {
    access_token: 'tok', model: 'global-model', thinking: 'off', perm_mode: 'bypass',
    providers: [{ id: 'p1', name: 'Mock', base_url: 'http://127.0.0.1:9/v1', api_key: 'k', models: ['global-model'] }],
  })
  return cs
}

console.log('== 1. 智能分流与纯函数（按专长工具选派、多工种主管拆单、多人并行优先） ==')
const rootR = mkdtempSync(join(tmpdir(), 'of-team-'))
{
  const cs = makeCs(rootR)
  const ss = new SessionStore(rootR)
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, { chatRunner: () => ({ taskId: 'n', promise: new Promise(() => {}), cancel: () => {}, inject: () => {} }) })
  try {
    const codeR = rt.previewDispatch({ mode: 'auto', prompt: '写一个 Python 脚本解析接口数据并导出 CSV' })
    const feR = rt.previewDispatch({ mode: 'auto', prompt: '帮我写一个 HTML 落地页' })
    const desR = rt.previewDispatch({ mode: 'auto', prompt: '设计一张深海蓝配色的发布会海报' })
    const qaR = rt.previewDispatch({ mode: 'auto', prompt: '帮我做一轮回归测试和验收审阅，仔细挑刺' })
    const resR = rt.previewDispatch({ mode: 'auto', prompt: '调研一下竞品会员积分规则并给出对比' })
    check('自动分流按专长派给对应非主管专家（后端周岩/前端苏禾/设计唐棠/测试安然/调研齐墨）',
      codeR.mode === 'direct' && codeR.targetIds[0] === 'char_zhou'
      && feR.mode === 'direct' && feR.targetIds[0] === 'char_su'
      && desR.mode === 'direct' && desR.targetIds[0] === 'char_tang'
      && qaR.mode === 'direct' && qaR.targetIds[0] === 'char_an'
      && resR.mode === 'direct' && resR.targetIds[0] === 'char_qi',
      JSON.stringify({ codeR: codeR.targetIds, feR: feR.targetIds, desR: desR.targetIds, qaR: qaR.targetIds, resR: resR.targetIds }))

    const multi = rt.previewDispatch({ mode: 'auto', prompt: '开发一个完整的会员系统，包含后端 API 接口和前端页面一起落地' })
    check('跨工种生产目标自动升级主管协同拆单，候选池覆盖全部可用人手', multi.mode === 'manager' && multi.targetIds.length >= 6 && multi.targetIds.includes('char_zhou') && multi.targetIds.includes('char_su'), JSON.stringify(multi))

    const longParallelPrompt = '请同时帮我整理一下本周用户反馈里的高频问题清单，并且把重复意见合并归类，输出一份简明要点列表，另外一起留意有没有提到价格或者退款相关的条目，单独挑出来列在最后方便运营同学查看，不需要写长篇报告，条理清楚就行'
    const mp = rt.previewDispatch({ mode: 'auto', targetIds: ['char_qi', 'char_tang'], prompt: longParallelPrompt })
    check('多人已选定的并行请求（含「同时/一起」或超 80 字）默认走 parallel 并行分派而非昂贵的主管拆单', mp.mode === 'parallel', JSON.stringify(mp))

    const mention = rt.previewDispatch({ mode: 'auto', prompt: '@周岩 帮我看看这个海报怎么写文案' })
    check('显式 @名字 点名始终优先于领域启发式分流', mention.mode === 'direct' && mention.targetIds[0] === 'char_zhou')

    const sel = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: (i % 2 ? '报' : '问') + i + '字'.repeat(3000), id: 'm' + i }))
    const folded = foldStaleOfficeHistory(sel)
    const asst = folded.filter((m) => m.role === 'assistant')
    check('旧长报告历史折叠只压前段保留最近两条原文，且不修改原对象引用',
      folded.length === 8 && asst[0].content.length < 1300 && asst[1].content.length < 1300 && asst[2].content.length === sel[5].content.length && asst[3].content.length === sel[7].content.length
      && folded[1] !== sel[1] && folded[3] !== sel[3] && sel[1].content.length > 3000, JSON.stringify(asst.map((m) => m.content.length)))

    const partialText = '{"summary":"分两阶段交付","subtasks":[{"title":"第一步","prompt":"写契约含 {nested} 括号"},{"title":"第二步","prompt":"实现核心逻辑"},{"title":"第三步还没写完'
    const salv = salvagePartialPlan(partialText)
    const norm = normalizeOfficePlan(salv, { pool: [{ id: 'char_zhou', name: '周岩' }], all: [{ id: 'char_zhou', name: '周岩' }] })
    check('截断 JSON 计划抢救完整子任务对象（忽略字符串内括号与转义引号）', norm.items.length === 2 && norm.items[0].title === '第一步' && norm.items[1].title === '第二步', JSON.stringify(salv))

    const ex = extractPeerAssistRequests('正文成果\n【求助】@周岩：补充字段枚举\n【求助】周岩：重复目标合并\n【求助】@林夕：需要我把范围说清楚吗\n【求助】@齐墨：第三条不超限', [{ id: 'c1', name: '周岩' }, { id: 'c2', name: '林夕' }, { id: 'c3', name: '齐墨' }], 'selfId')
    check('求助行解析：同名去重、每任务最多 2 条、正文标记整理为可读引用行', ex.requests.length === 2 && ex.requests[0].targetCharId === 'c1' && ex.requests[1].targetCharId === 'c2' && ex.cleanedReport.includes('> 协作求助 → @周岩') && !ex.cleanedReport.includes('【求助】'), JSON.stringify(ex))
  } finally { rt.dispose(); ss.close() }
}
await cleanupDir(rootR)

console.log('\n== 2. 调度提速与取消卫生（拆完立即开跑、并发上限、取消组连审阅一起停） ==')
const rootS = mkdtempSync(join(tmpdir(), 'of-spd-'))
{
  const cs = makeCs(rootS)
  const ss = new SessionStore(rootS)
  let planDoneAt = 0
  let firstSubRunAt = 0
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      if (!firstSubRunAt) firstSubRunAt = Date.now()
      return { taskId: 's' + Math.random(), promise: Promise.resolve({ cancelled: false, text: '快速交付', error: '', usage: { prompt: 50, completion: 10 } }), cancel: () => {}, inject: () => {} }
    },
    planWithModel: async () => {
      await sleep(40)
      planDoneAt = Date.now()
      return { summary: '并行两项', items: [
        { title: 'A', prompt: '做A', expected: '', assigneeId: 'char_zhou', dependsOn: [] },
        { title: 'B', prompt: '做B', expected: '', assigneeId: 'char_su', dependsOn: [] },
      ] }
    },
  })
  try {
    check('默认全局并发上限提升到 6，可调至 8 且超出按 8 封顶', rt.settings.concurrency === 6)
    rt.updateSettings({ concurrency: 12 })
    check('团队并发滑杆可到 8、超界收敛为 8', rt.settings.concurrency === 8)

    const g = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou', 'char_su'], prompt: '测试拆完立即开跑', autoReview: false })
    await waitFor(() => rt.groups.get(g.groupId)?.status === 'done')
    const lag = firstSubRunAt - planDoneAt
    check('自动开工协同单拆完立即 kick（不等 4 秒定时器，首子任务启动延迟 <300ms）', lag >= 0 && lag < 300, `lag=${lag}ms`)
  } finally { rt.dispose(); ss.close() }
}
await cleanupDir(rootS)

// 并发设置持久化尊重用户手动设定
{
  const dir = mkdtempSync(join(tmpdir(), 'of-conc-'))
  let cs = makeCs(dir)
  let ss = new SessionStore(dir)
  let rt = new OfficeRuntime({ cfg: cs, sessions: ss })
  rt.updateSettings({ concurrency: 3 })
  rt.dispose(); ss.close()
  ss = new SessionStore(dir)
  rt = new OfficeRuntime({ cfg: cs, sessions: ss })
  check('用户手动把并发设为 3 后，重启不会被默认值迁移覆盖', rt.settings.concurrency === 3)
  rt.dispose(); ss.close()
  await cleanupDir(dir)
}

// 取消协同单把正在跑的审阅也停掉
{
  const dir = mkdtempSync(join(tmpdir(), 'of-crx-'))
  const cs = makeCs(dir)
  const ss = new SessionStore(dir)
  let reviewStarted = false
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      const last = String(body.messages[body.messages.length - 1]?.content || '')
      const isRev = body.office_perm_mode === 'readonly' && last.includes('请严格按验收标准挑刺')
      let resolveP
      const promise = new Promise((r) => { resolveP = r })
      if (isRev) { reviewStarted = true; return { taskId: 'rv', promise, cancel: () => resolveP({ cancelled: true, text: '', error: '', usage: null }), inject: () => {} } }
      setTimeout(() => resolveP({ cancelled: false, text: '完成', error: '', usage: null }), 20)
      return { taskId: 'w', promise, cancel: () => resolveP({ cancelled: true, text: '', error: '', usage: null }), inject: () => {} }
    },
    planWithModel: async () => ({ summary: 's', items: [{ title: 'T1', prompt: '做1', expected: '', assigneeId: 'char_zhou', dependsOn: [] }] }),
  })
  try {
    const r = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou'], prompt: '测审阅取消', autoReview: true, reviewerId: 'char_an', maxReviewRounds: 1 })
    await waitFor(() => reviewStarted, 3000)
    rt.cancelGroup(r.groupId)
    await waitFor(() => [...rt.tasks.values()].every((t) => ['done', 'failed', 'stopped', 'skipped'].includes(t.status)), 3000)
    const revT = [...rt.tasks.values()].find((t) => t.kind === 'review')
    check('取消协同单时正在跑的审阅任务一并取消、审阅员工位状态立即释放',
      revT?.status === 'stopped' && !rt.charRt.get('char_an')?.taskId && !rt.runningByChar.has('char_an'), JSON.stringify(revT))
  } finally { rt.dispose(); ss.close() }
}

console.log('\n== 3. 排队返工取消清角色状态 + 同事互助接力（预算/防递归/黑板回流/开关） ==')
{
  const dir = mkdtempSync(join(tmpdir(), 'of-collab-'))
  const cs = makeCs(dir)
  const ss = new SessionStore(dir)
  const bodies = []
  const events = []
  let blockerResolve = null
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      bodies.push(body)
      const last = String(body.messages[body.messages.length - 1]?.content || '')
      if (last.includes('HOLD_SLOT')) {
        return { taskId: 'hold', promise: new Promise((r) => { blockerResolve = () => r({ cancelled: false, text: '占槽结束', error: '', usage: null }) }), cancel: () => blockerResolve && blockerResolve(), inject: () => {} }
      }
      let text = '普通交付完成'
      if (last.includes('【同事协作求助】')) {
        text = '帮办成果：导出字段枚举为 export_type_a/export_type_b\n【求助】@唐棠：再帮我找个人连锁'
      } else if (last.includes('主任务带求助')) {
        text = '设计初稿已出\n【求助】@周岩：补充导出枚举\n【求助】@林夕：给一句宣传标题\n【求助】@齐墨：第三个请求应被每任务上限拦截'
      }
      return { taskId: 'c' + Math.random(), promise: Promise.resolve({ cancelled: false, text, error: '', usage: { prompt: 80, completion: 20 } }), cancel: () => {}, inject: () => {} }
    },
  })
  rt.subscribe((ev) => events.push(ev))
  try {
    // 排队返工取消清 charRt
    rt.updateSettings({ concurrency: 1 })
    const holdR = await rt.dispatch({ mode: 'direct', targetIds: ['char_su'], prompt: 'HOLD_SLOT 占住唯一并发槽' })
    await waitFor(() => rt.getTask(holdR.taskId)?.status === 'running')
    const w1 = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '排队返工测试任务' })
    // w1 因并发=1 正在排队；手动构造返工态入队并打 taskId 到 charRt
    const wt = rt.getTask(w1.taskId)
    wt.status = 'done'; wt.report = '旧稿'
    rt.reviewTask(w1.taskId, { approved: false, feedback: '改一版' })
    await sleep(50)
    const hadTaskId = rt.charRt.get('char_zhou')?.taskId
    // 防御场景：即便角色槽位被返工记录占用，取消排队任务也必须清掉；且返工仅入队时不应提前占槽
    if (hadTaskId === null) rt.charRt.get('char_zhou').taskId = w1.taskId
    rt.cancelTask(w1.taskId)
    const clearedRt = rt.charRt.get('char_zhou')
    check('排队中的返工任务被取消后角色 charRt 立即回到空闲（不再假忙）',
      rt.getTask(w1.taskId).status === 'stopped' && clearedRt.taskId === null && clearedRt.phase === 'idle', JSON.stringify(clearedRt))
    if (blockerResolve) blockerResolve()
    rt.updateSettings({ concurrency: 6 })

    // 同事互助接力
    const p1 = await rt.dispatch({ mode: 'direct', targetIds: ['char_tang'], prompt: '主任务带求助：做导出页面设计' })
    await waitFor(() => rt.getTask(p1.taskId)?.status === 'done')
    await waitFor(() => {
      const assists = [...rt.tasks.values()].filter((t) => t.isAssist)
      return assists.length >= 2 && assists.every((t) => t.status === 'done') ? assists : null
    }, 8000)
    await sleep(400)
    const assists = [...rt.tasks.values()].filter((t) => t.isAssist)
    const assistBodies = bodies.filter((b) => { const t = [...rt.tasks.values()].find((x) => x.id === b.office_task_id); return t?.isAssist })
    const starts = events.filter((e) => e.type === 'peer_assist' && e.phase === 'start')
    const dones = events.filter((e) => e.type === 'peer_assist' && e.phase === 'done')
    check('同事写【求助】真实派单给被点名同事在工位帮办，且严格遵守每任务最多 2 项上限',
      assists.length === 2 && assists.every((t) => t.isAssist && t.kind === 'work' && !t.groupId) && starts.length === 2 && dones.length === 2 && assists.some((t) => t.characterId === 'char_zhou'),
      JSON.stringify({ n: assists.length, starts: starts.length, dones: dones.length, targets: assists.map((t) => t.characterId) }))
    check('协助任务防递归（汇报里再写求助不再派生新任务）且不注入求助邀请提示词、不带个人历史',
      assists.length === 2 && assistBodies.length === 2 && assistBodies.every((b) => b.messages.length === 1 && !String(b.context_brief || '').includes('遇到确实需要其他同事专长')) && !events.some((e) => e.type === 'peer_assist' && e.requesterName === '周岩' && e.phase === 'start'),
      JSON.stringify({ n: assists.length, bodyCount: assistBodies.length }))
    check('协作帮办成果自动回流共享黑板并标记来源任务',
      rt.listBlackboard().some((e) => e.kind === '发现' && e.text.includes('export_type_a') && assists.some((t) => t.id === e.taskId)), JSON.stringify(rt.listBlackboard().slice(0, 3)))

    rt.updateSettings({ peerAssist: false })
    const p2 = await rt.dispatch({ mode: 'direct', targetIds: ['char_tang'], prompt: '主任务带求助：第二次测试开关关闭' })
    await waitFor(() => rt.getTask(p2.taskId)?.status === 'done')
    await sleep(300)
    check('大脑页关闭互助接力开关后不再自动派生协助任务', [...rt.tasks.values()].filter((t) => t.isAssist).length === 2)
  } finally { rt.dispose(); ss.close() }
  await cleanupDir(dir)
}

console.log('\n== 4. 迟到现场补充自动补续答一次（模型已收工没看到也不丢老板指令） ==')
{
  const dir = mkdtempSync(join(tmpdir(), 'of-supp-'))
  const cs = makeCs(dir)
  const ss = new SessionStore(dir)
  const calls = []
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      const idx = calls.length
      calls.push(body)
      const delay = idx === 0 ? 90 : 20
      const text = idx === 0 ? '第一版浅蓝主题交付' : '最终版已按补充改为红蓝配色并保留接口契约'
      return { taskId: 's' + idx, promise: new Promise((r) => setTimeout(() => r({ cancelled: false, text, error: '', usage: { prompt: 100, completion: 40 } }), delay)), cancel: () => {}, inject: (t) => { void t } }
    },
  })
  try {
    const r = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '写一个主题方案' })
    await sleep(30)
    const inj = rt.injectTask(r.taskId, '请把主题改成红蓝配色')
    const done = await waitFor(() => { const t = rt.getTask(r.taskId); return t && t.status === 'done' ? t : null }, 8000)
    await sleep(200)
    check('现场补充若在末轮流式中迟到，最多自动补续答一次落实补充，任务 usage 累计两段 token 且不死循环',
      inj.injected === true && calls.length === 2 && done.injectContinued === true && done.report.includes('红蓝配色') && done.usage.prompt === 200 && done.usage.completion === 80
      && String(calls[1].messages[calls[1].messages.length - 1].content).includes('请把主题改成红蓝配色'),
      JSON.stringify({ calls: calls.length, usage: done.usage, report: done.report }))
  } finally { rt.dispose(); ss.close() }
  await cleanupDir(dir)
}


console.log('\n== 5. 成果速览聚合与运行输出捕获（含旧任务补全、脚本生成文件入交付、防路径穿越） ==')
{
  const dir = mkdtempSync(join(tmpdir(), 'of-res-'))
  const wsDir = join(dir, 'wsfiles')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(join(wsDir, 'sales.csv'), 'date,product,amount\n2025-01-01,键盘,200\n', 'utf8')
  writeFileSync(join(wsDir, 'analyze.js'), "import fs from 'node:fs'\nconsole.log('ok')\n", 'utf8')
  const cs = makeCs(dir)
  const ss = new SessionStore(dir)
  ss.open().prepare('INSERT INTO workspaces(id, path, name, ts, perm) VALUES(?,?,?,?,?)').run('ws_res_test', wsDir, 'ws_res_test', Date.now() / 1000, 'auto')
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: () => {
      writeFileSync(join(wsDir, 'summary.md'), '# 运行报告\n\n总销售额 **7480.00**\n', 'utf8')
      writeFileSync(join(wsDir, 'demo.html'), '<!doctype html><html><body><h1>效果页</h1></body></html>', 'utf8')
      return { taskId: 'r', promise: new Promise((res) => setTimeout(() => res({ cancelled: false, text: '执行完成', error: '', usage: { prompt: 10, completion: 5 } }), 80)), cancel: () => {}, inject: () => {} }
    },
  })
  try {
    const r1 = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '造出summary文件的任务', wsId: 'ws_res_test' })
    const t1 = await waitFor(() => { const t = rt.getTask(r1.taskId); return t && t.status === 'done' ? t : null })
    const names1 = (t1.deliverables || []).map((d) => d.name)
    check('任务结束时脚本用 fs 生成的工作区文件也被自动收入交付列表', names1.includes('summary.md') && names1.includes('demo.html'), JSON.stringify(names1))

    t1.deliverables = [{ name: '任务汇报.md', kind: 'report', index: 0, storedPath: (t1.deliverables || []).find((d) => d.kind === 'report')?.storedPath || '' }]
    const agg = rt.getTaskResult(t1.id)
    const aggNames = agg.items.map((x) => x.name)
    check('成果聚合接口对旧任务自动补全工作目录里的结果报告/CSV/HTML/代码，且网页与结果排在汇报前面',
      agg.items[0].kind === 'html' && aggNames.includes('summary.md') && aggNames.includes('sales.csv') && aggNames.includes('analyze.js') && agg.items[agg.items.length - 1].kind === 'report',
      JSON.stringify(agg.items.map((x) => [x.name, x.kind])))
    const mdItem = agg.items.find((x) => x.name === 'summary.md')
    const got = rt.getTaskResultContent(t1.id, mdItem.key)
    check('按服务端白名单 key 读取成果内容正常返回原文与工作区 id', got.ok && got.content.includes('7480.00') && got.wsId === 'ws_res_test')
    const evil = rt.getTaskResultContent(t1.id, 'r999_not_exist')
    check('未知/伪造 key 不能读取清单外文件', !evil || evil.ok === false)

    const r2 = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '记录运行日志任务', wsId: 'ws_res_test' })
    rt.handleChatEvent(r2.taskId, 'char_zhou', { tool_start: { name: 'ws_run_command', summary: 'node x', ts: Date.now() } })
    rt.handleChatEvent(r2.taskId, 'char_zhou', { tool: { name: 'ws_run_command', ok: true, status: 'done', cmd: 'node x', output: '总销售额 7480\n', exit: 0, summary: '退出码 0' } })
    await waitFor(() => rt.getTask(r2.taskId)?.status === 'done')
    check('任务捕获 ws_run_command 的真实命令与 stdout 到 runLogs 供详情直接展示',
      (rt.getTask(r2.taskId).runLogs || []).some((l) => l.cmd === 'node x' && l.output.includes('7480')), JSON.stringify(rt.getTask(r2.taskId).runLogs))
  } finally { rt.dispose(); ss.close() }
  await cleanupDir(dir)
}

console.log(`\n=== Office 团队协作与潜能测试结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
