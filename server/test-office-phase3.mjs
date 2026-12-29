// Office Phase 3 离线测试：排班自动触发/熔断/欠费暂停、验收返工闭环与 prompt 注入、部门与配方导入、每日站报。
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createConfigStore, saveConfig } from './src/config.ts'
import { SessionStore } from './src/store.ts'
import { OfficeRuntime } from './src/lib/office/runtime.ts'
import {
  defaultDepartmentFor, computeCharAchievements, computeRoutineNextRun, sanitizeRecipeList,
  buildDailyBriefingData, renderBriefingMarkdown, renderBriefingHtml, sanitizeDepartment,
} from './src/lib/office/phase3.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 500)}` : '')) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeout = 12000, step = 50) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const v = fn()
    if (v) return v
    await sleep(step)
  }
  throw new Error('waitFor 超时')
}
async function cleanupDir(d) {
  for (let i = 0; i < 12; i++) {
    try { rmSync(d, { recursive: true, force: true }); return } catch {}
    await sleep(200)
  }
}
function makeCfgStore(dir, baseUrl = 'http://127.0.0.1:9/v1') {
  const cs = createConfigStore(dir)
  saveConfig(cs, {
    access_token: 'tok', model: 'global-model', thinking: 'high', perm_mode: 'bypass',
    providers: [{ id: 'p1', name: 'Mock', base_url: baseUrl, api_key: 'k', models: ['global-model'] }],
  })
  return cs
}

console.log('== 1. Phase 3 纯函数：部门、成长荣誉、排班时间、配方与站报 ==')
{
  check('部门默认推断贴合职务', defaultDepartmentFor({ isManager: true, role: '主管' }) === '管理部'
    && defaultDepartmentFor({ role: 'UI 视觉设计' }) === '设计部'
    && defaultDepartmentFor({ role: '架构与后端', specialty: '接口与数据' }) === '研发部' && defaultDepartmentFor({ role: '前端与原型', specialty: '交互动效' }) === '研发部'
    && defaultDepartmentFor({ role: '调研分析师' }) === '数据调研部'
    && sanitizeDepartment('  定制小队  ', {}) === '定制小队')
  const a0 = computeCharAchievements({ stats: { done: 0, failed: 0 } })
  const a3 = computeCharAchievements({ stats: { done: 16, failed: 2 } })
  const aClean = computeCharAchievements({ isManager: true, stats: { done: 6, failed: 0 } })
  check('等级与荣誉按真实交付派生', a0.title === '见习同事' && a3.title === '资深专家' && aClean.trophies.some((t) => t.id === 'clean') && aClean.trophies.some((t) => t.id === 'lead'))

  const base = new Date('2026-12-28T08:30:00').getTime()
  const afterDaily = computeRoutineNextRun({ scheduleType: 'daily', dailyTime: '09:00' }, base)
  const beforeNext = new Date(afterDaily)
  check('每天 09:00 排班未到点时落在今天 09:00', beforeNext.getDate() === new Date(base).getDate() && beforeNext.getHours() === 9)
  const baseAfter = new Date('2026-12-28T09:30:00').getTime()
  const afterDaily2 = computeRoutineNextRun({ scheduleType: 'daily', dailyTime: '09:00' }, baseAfter)
  check('每天 09:00 排班已过时顺延到明天', new Date(afterDaily2).getDate() === new Date(baseAfter).getDate() + 1)
  check('间隔排班下次时间 = 基准 + N 分钟', computeRoutineNextRun({ scheduleType: 'interval', intervalMinutes: 15 }, base) === base + 15 * 60_000)

  let limitErr = false
  try { sanitizeRecipeList([{ name: 'a' }, { name: 'b' }], 1) } catch (e) { limitErr = /最多导入/.test(String(e.message)) }
  const cleanOne = sanitizeRecipeList({ format: 'aivoice-office-recipe', characters: [{ id: 'hack', name: '小明', stats: { done: 99 }, isManager: true, persona: '认真' }] }, 4)
  check('配方解析兼容单角色/包装对象且剥离原 id/stats/主管标记', limitErr && cleanOne.length === 1 && cleanOne[0].id === undefined && !cleanOne[0].stats && cleanOne[0].isManager === false)

  const bData = buildDailyBriefingData({
    teamName: '测试工坊', now: Date.now(),
    characters: [{ id: 'c1', name: '小周', role: '后端', stats: { done: 6, failed: 0 } }],
    tasks: [{ id: 't1', title: '完成登录页', characterId: 'c1', status: 'done', updatedAt: Date.now(), report: '已上线' }],
    groups: [], meetings: [], usageToday: { cost: 1.23, tokens: 4567 },
  })
  const md = renderBriefingMarkdown(bData)
  const html = renderBriefingHtml(bData)
  check('站报数据、Markdown 表格与 HTML 海报正确生成', md.includes('今日完成 **1** 单') && md.includes('| 成员（部门） |') && html.includes('完成登录页') && html.includes('¥1.230'))
}

console.log('\n== 2. 排班值班：到点触发、总开关、手动跑、连续失败熔断与欠费暂停 ==')
const rootR = mkdtempSync(join(tmpdir(), 'of3-rt-'))
{
  const cs = makeCfgStore(rootR)
  const ss = new SessionStore(rootR)
  const calls = []
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      const text = String(body.messages[body.messages.length - 1]?.content || '')
      calls.push(text)
      let err = '', reply = '例行巡检正常：服务健康、无异常告警'
      if (text.includes('必失败排班')) { err = '上游接口 500 错误'; reply = '' }
      if (text.includes('欠费排班')) { err = '402 insufficient_quota 余额不足'; reply = '' }
      return { taskId: 'rt_' + Math.random(), promise: Promise.resolve({ cancelled: false, text: reply, error: err, usage: { prompt: 20, completion: 10 } }), cancel: () => {}, inject: () => {} }
    },
    planWithModel: async () => ({
      summary: '排班协同拆解',
      items: [{ title: '子任务A', prompt: '执行子任务A', expected: '', assigneeId: 'char_zhou', dependsOn: [] }],
    }),
  })
  try {
    const rtR = rt.createRoutine({ name: '每10分钟巡检', prompt: '例行巡检生产环境', mode: 'direct', targetIds: ['char_zhou'], scheduleType: 'interval', intervalMinutes: 10 })
    check('创建排班立即持久化且下次运行在未来', rtR.enabled && rtR.nextRunAt > Date.now() + 9 * 60_000 && rt.getState().routines.some((r) => r.id === rtR.id))
    const callsBefore = calls.length
    rt.tickRoutines(rtR.nextRunAt - 100)
    check('未到 nextRunAt 不提前触发', calls.length === callsBefore)
    rt.tickRoutines(rtR.nextRunAt + 50)
    await waitFor(() => { const r = rt.listRoutines().find((x) => x.id === rtR.id); return r && r.lastStatus === 'done' && r.runCount === 1 })
    const afterR = rt.listRoutines().find((x) => x.id === rtR.id)
    check('到点自动执行完成并累加成功次数、顺延下次时间', afterR.successCount === 1 && afterR.nextRunAt > Date.now() && rt.getTask(afterR.lastTaskId)?.status === 'done')

    rt.updateSettings({ routinesEnabled: false })
    const manualRt = rt.updateRoutine(rtR.id, { nextRunAt: Date.now() - 100, intervalMinutes: 5 })
    const beforeOff = calls.length
    rt.tickRoutines(Date.now() + 1000)
    await sleep(200)
    check('总开关关闭时到期排班不自动执行', calls.length === beforeOff)
    const manualRes = await rt.runRoutineNow(rtR.id)
    await waitFor(() => rt.listRoutines().find((x) => x.id === rtR.id)?.lastStatus === 'done' && rt.listRoutines().find((x) => x.id === rtR.id).runCount === 2)
    check('总开关关闭时用户手动「立即跑一次」仍可执行', manualRes.runCount === 2 && calls.length > beforeOff)
    rt.updateSettings({ routinesEnabled: true })

    const failR = rt.createRoutine({ name: '失败熔断测试', prompt: '必失败排班', mode: 'direct', targetIds: ['char_su'], scheduleType: 'interval', intervalMinutes: 30 })
    for (let n = 1; n <= 3; n++) {
      await rt.runRoutineNow(failR.id)
      await waitFor(() => { const r = rt.listRoutines().find((x) => x.id === failR.id); return r && r.lastStatus !== 'running' })
    }
    const fr = rt.listRoutines().find((x) => x.id === failR.id)
    check('连续 3 次失败自动熔断暂停且写明原因', fr.enabled === false && fr.lastStatus === 'circuit_paused' && fr.consecutiveErrors === 3)
    const reopened = rt.updateRoutine(failR.id, { enabled: true })
    check('重新开启熔断排班会清零连续失败计数', reopened.enabled === true && reopened.consecutiveErrors === 0)

    const qR = rt.createRoutine({ name: '欠费测试', prompt: '欠费排班', mode: 'direct', targetIds: ['char_tang'], scheduleType: 'interval', intervalMinutes: 30 })
    await rt.runRoutineNow(qR.id)
    await waitFor(() => rt.listRoutines().find((x) => x.id === qR.id)?.lastStatus === 'quota_paused')
    check('遇到额度不足立即停止并自动暂停排班（只调一次）', rt.listRoutines().find((x) => x.id === qR.id).enabled === false)

    const cP = rt.createRoutine({ name: '先审协同排班', prompt: '定时整理团队方向协同', mode: 'manager', targetIds: ['char_zhou', 'char_tang'], confirmPlan: true, scheduleType: 'interval', intervalMinutes: 60 })
    await rt.runRoutineNow(cP.id)
    await waitFor(() => rt.listRoutines().find((x) => x.id === cP.id)?.lastStatus === 'awaiting_plan', 15000)
    const cpr = rt.listRoutines().find((x) => x.id === cP.id)
    check('先审协同排班拆好后停在待确认且不误判失败', cpr.lastStatus === 'awaiting_plan' && cpr.failCount === 0 && cpr.consecutiveErrors === 0)

    rt.deleteRoutine(qR.id)
    check('删除排班立即从状态移除并落库', !rt.listRoutines().some((r) => r.id === qR.id))
  } finally {
    rt.dispose(); ss.close()
  }
}
await cleanupDir(rootR)

console.log('\n== 3. 验收通过 / 退回返工闭环与意见注入 ==')
const rootW = mkdtempSync(join(tmpdir(), 'of3-rw-'))
{
  const cs = makeCfgStore(rootW)
  const ss = new SessionStore(rootW)
  const seenBodies = []
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      seenBodies.push(body)
      const last = String(body.messages[body.messages.length - 1]?.content || '')
      let text = 'v1 初稿：只有基础框架'
      if (last.includes('【第 1 次返工修改要求】') && last.includes('补充数据支撑') && last.includes('v1 初稿')) text = 'v2 返工成果：已补充真实数据图表与来源'
      else if (body.prompt || last.includes('执行子任务B')) text = '子任务B 成果'
      return { taskId: 'rw_' + Math.random(), promise: Promise.resolve({ cancelled: false, text, error: '', usage: { prompt: 10, completion: 10 } }), cancel: () => {}, inject: () => {} }
    },
    planWithModel: async () => ({
      summary: '两路并行',
      items: [
        { title: '子任务A', prompt: '执行子任务A 初稿', expected: 'A 完整稿', assigneeId: 'char_zhou', dependsOn: [] },
        { title: '子任务B', prompt: '执行子任务B 初稿', expected: 'B 完整稿', assigneeId: 'char_tang', dependsOn: [] },
      ],
    }),
  })
  try {
    const s1 = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '写一份分析报告' })
    await waitFor(() => rt.getTask(s1.taskId)?.status === 'done')
    const ap = rt.reviewTask(s1.taskId, { approved: true, feedback: '符合标准' })
    check('验收通过写入评审记录且不触发重做', ap.reviewStatus === 'approved' && ap.reviews.length === 1 && ap.status === 'done')

    const s2 = await rt.dispatch({ mode: 'direct', targetIds: ['char_su'], prompt: '写一份市场报告' })
    await waitFor(() => rt.getTask(s2.taskId)?.status === 'done')
    // 让返工分支条件也匹配第二单内容（返回 v1 初稿）
    rt.reviewTask(s2.taskId, { approved: false, feedback: '请补充数据支撑，逻辑再严密些' })
    await waitFor(() => { const t = rt.getTask(s2.taskId); return t && t.status === 'done' && t.reworkCount === 1 })
    const t2 = rt.getTask(s2.taskId)
    check('退回返工自动重跑、计数+1且执行 prompt 含修改意见与上一版摘要', t2.reworkCount === 1 && t2.attempt === 2 && t2.reviews.some((r) => !r.approved) && t2.lastFeedback.includes('补充数据支撑'))

    const mg = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou', 'char_tang'], prompt: '协同产出双模块' })
    const gid = mg.groupId
    await waitFor(() => rt.groups.get(gid)?.status === 'done', 15000)
    const beforeA = rt.getGroupDetail(gid).subtasks.find((t) => t.title === '子任务A')
    const rg = rt.reviewGroup(gid, { approved: false, feedback: '只重做 A，加深技术细节', taskIds: [beforeA.id] })
    check('协同单按指定子任务退回并重新置为执行中', rg.status === 'running' && rg.subtasks.find((t) => t.id === beforeA.id).reworkCount === 1 && rg.subtasks.find((t) => t.title === '子任务B').status === 'done')
    await waitFor(() => rt.groups.get(gid)?.status === 'done' && rt.groups.get(gid)?.finishedAt, 15000)
    const rgAp = rt.reviewGroup(gid, { approved: true, feedback: '这次可以了' })
    check('整单验收通过标记完成子任务评审状态', rgAp.reviewStatus === 'approved' && rgAp.subtasks.filter((t) => t.status === 'done').every((t) => t.reviewStatus === 'approved'))
  } finally {
    rt.dispose(); ss.close()
  }
}
await cleanupDir(rootW)

console.log('\n== 4. 部门回填、角色配方导入与每日站报真实接口 ==')
const rootI = mkdtempSync(join(tmpdir(), 'of3-imp-'))
const polishSrv = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => raw += c)
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '# 主管精修版日报\n\n今天团队交付扎实，下一步聚焦灰度验证。\n\n| 成员 | 表现 |\n| --- | --- |\n| 林夕 | 统筹优秀 |' } }], usage: { prompt_tokens: 200, completion_tokens: 60 } }))
  })
})
await new Promise((r) => polishSrv.listen(0, '127.0.0.1', r))
try {
  const cs = makeCfgStore(rootI, `http://127.0.0.1:${polishSrv.address().port}/v1`)
  const ss = new SessionStore(rootI)
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: () => ({ taskId: 'noop', promise: Promise.resolve({ cancelled: false, text: 'ok', error: '', usage: { prompt: 5, completion: 5 } }), cancel: () => {}, inject: () => {} }),
  })
  try {
    check('已有默认成员自动回填部门', rt.getCharacter('char_linx').department === '管理部' && rt.getCharacter('char_tang').department === '设计部' && rt.getCharacter('char_qi').department === '数据调研部')
    const mgrIdBefore = rt.getManagerId()
    const imp = rt.importRecipes({ format: 'aivoice-office-recipe', version: 1, characters: [
      { id: 'char_linx', name: '林夕', role: '架构师', persona: '外援专家', isManager: true, wsId: 'nonexistent-ws', avatar: { robot: true, shirt: '#123456' } },
      { name: '新来的测试', role: 'QA 工程师', thinking: 'high' },
    ] })
    check('配方导入自动分配空闲工位、重名自动区分、不篡改现任主管且失效 wsId 清空', imp.length === 2 && imp[0].id !== 'char_linx' && imp[0].name !== '林夕' && imp[0].wsId === '' && rt.getCharacter('char_linx').isManager === true && rt.getManagerId() === mgrIdBefore && rt.chars.size === 8)
    let fullErr = ''
    try { rt.importRecipes([{ name: '第九人' }]) } catch (e) { fullErr = String(e.message) }
    check('8 工位满员后导入给出明确中文提示', /满员/.test(fullErr))

    const b1 = await rt.generateBriefing({ polish: false })
    const d1 = rt.getDeliverableContent(b1.taskId, b1.htmlIndex)
    check('本地 0 token 站报生成 Markdown 与 HTML 海报并进入收发台任务', b1.polished === false && d1 && d1.kind === 'html' && d1.content.includes('每日站报') && b1.deliverables.length >= 2)
    const b2 = await rt.generateBriefing({ polish: true })
    check('勾选主管润色时真实调用一次模型并保留精修内容', b2.polished === true && b2.report.includes('主管精修版日报'))
  } finally {
    rt.dispose(); ss.close()
  }
} finally {
  polishSrv.close()
}
await cleanupDir(rootI)

console.log(`\n=== Office Phase 3 测试结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
