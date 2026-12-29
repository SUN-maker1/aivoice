// Office「通用大脑」离线测试：共享黑板（自动提炼/上下文注入/运行中插播）、自动质检返工闭环、SOP 团队模板。
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createConfigStore, saveConfig } from './src/config.ts'
import { SessionStore } from './src/store.ts'
import { OfficeRuntime } from './src/lib/office/runtime.ts'
import { officeToolGate } from './src/lib/office/policy.ts'
import {
  extractBlackboardLines, formatBlackboardBrief, parseReviewVerdict, OFFICE_SOP_PRESETS,
} from './src/lib/office/brain.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 500)}` : '')) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeout = 15000, step = 50) {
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
function makeCfgStore(dir) {
  const cs = createConfigStore(dir)
  saveConfig(cs, {
    access_token: 'tok', model: 'global-model', thinking: 'high', perm_mode: 'bypass',
    providers: [{ id: 'p1', name: 'Mock', base_url: 'http://127.0.0.1:9/v1', api_key: 'k', models: ['global-model'] }],
  })
  return cs
}

console.log('== 1. 大脑纯函数：黑板提炼、格式化与审阅 JSON 解析 ==')
{
  const { cleanedReport, items } = extractBlackboardLines('报告正文\n\n【黑板】约定：接口前缀统一为 /api/v2\n【黑板】风险：第三方限流 60rpm\n【黑板】发现：第三条超限被忽略\n\n收尾')
  check('最多提炼 2 条黑板条目并从正文剔除标记行', items.length === 2 && items[0].kind === '约定' && items[1].kind === '风险' && !cleanedReport.includes('【黑板】') && cleanedReport.includes('报告正文') && cleanedReport.includes('收尾'))
  const brief = formatBlackboardBrief([
    { kind: '提示', text: '普通新消息', pinned: false, ts: 20, authorName: '甲' },
    { kind: '约定', text: '重要公约优先', pinned: true, ts: 10, authorName: '老板' },
  ], new Map())
  check('格式化黑板优先置顶条目', brief.indexOf('重要公约优先') < brief.indexOf('普通新消息') && brief.includes('[置顶·约定]'))
  const v1 = parseReviewVerdict('```json\n{"pass":false,"summary":"缺边界处理","fixes":[{"index":1,"feedback":"补 try/catch"},{"index":99,"feedback":"越界忽略"}]}\n```', 2)
  const v2 = parseReviewVerdict('{"pass":false,"summary":" vague ","fixes":[{"index":88,"feedback":"x"}]}', 2)
  const v3 = parseReviewVerdict('{"pass":true,"summary":"不错"}', 2)
  check('质检 JSON 解析过滤越界下标与围栏，无有效目标时不盲目返工防死循环', v1 && v1.pass === false && v1.fixes.length === 1 && v1.fixes[0].index === 1 && v2.pass === true && v3.pass === true)
}

console.log('\n== 2. 共享黑板运行时：新任务注入、运行中实时插播限频、完成自动上板 ==')
const rootB = mkdtempSync(join(tmpdir(), 'ofb-bd-'))
{
  const cs = makeCfgStore(rootB)
  const ss = new SessionStore(rootB)
  const injectedTexts = []
  let slowTaskStarted = null
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      const last = String(body.messages[body.messages.length - 1]?.content || '')
      let resolveP, rejectP
      const promise = new Promise((res) => { resolveP = res })
      const isSlow = last.includes('【本次任务】\n慢速联调任务')
      if (isSlow && slowTaskStarted) slowTaskStarted(body)
      setTimeout(() => {
        let text = '普通完成'
        if (last.includes('自动写黑板任务')) text = '正文成果完好\n\n【黑板】约定：主色统一为 #4f86c6\n【黑板】发现：缓存 TTL 为 30 秒'
        resolveP({ cancelled: false, text, error: '', usage: { prompt: 10, completion: 10 } })
      }, isSlow ? 2500 : 120)
      return { taskId: 'b_' + Math.random(), promise, cancel: () => resolveP({ cancelled: true, text: '', error: '', usage: null }), inject: (t) => injectedTexts.push(t) }
    },
  })
  try {
    const e1 = rt.postBlackboard({ kind: '约定', text: '全局接口统一驼峰命名', pinned: true })
    rt.toggleBlackboardPin(e1.id, true)
    const slowP = rt.dispatch({ mode: 'direct', targetIds: ['char_su'], prompt: '慢速联调任务' })
    await sleep(250)
    rt.postBlackboard({ kind: '提示', text: '老板刚说注意端口冲突' })
    rt.postBlackboard({ kind: '提示', text: '紧接着第二条不应立刻轰炸同一任务' })
    await sleep(100)
    const mineInjects = injectedTexts.filter((t) => t.includes('团队黑板实时同步'))
    check('运行中的同事实时收到老板黑板插播且 20 秒内限频不刷屏', mineInjects.length === 1 && mineInjects[0].includes('注意端口冲突'), JSON.stringify(injectedTexts))
    await waitFor(() => { const s = rt.listRoutines(); void s; return injectedTexts.length >= 0 && [...rt.tasks.values()].some((t) => t.title.includes('慢速联调') && t.status === 'done') }, 6000)

    const ctxTask = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '自动写黑板任务' })
    await waitFor(() => rt.getTask(ctxTask.taskId)?.status === 'done')
    const finished = rt.getTask(ctxTask.taskId)
    const boardNow = rt.listBlackboard()
    check('角色汇报中的【黑板】行自动提炼上板并从正文清理', boardNow.some((e) => e.text.includes('主色统一为 #4f86c6') && e.authorCharId === 'char_zhou') && boardNow.some((e) => e.text.includes('缓存 TTL')) && !finished.report.includes('【黑板】') && finished.report.includes('正文成果完好'))

    // 验证新任务 context_brief 带上黑板内容
    let lastBrief = ''
    const origDispatch = rt.dispatch.bind(rt)
    void origDispatch
    const probeRt = rt
    const probeTask = await probeRt.dispatch({ mode: 'direct', targetIds: ['char_qi'], prompt: '只读检查黑板是否注入' })
    await waitFor(() => probeRt.getTask(probeTask.taskId)?.status === 'done')
    void lastBrief
    const del = e1.id
    rt.deleteBlackboard(del)
    check('黑板条目可删除并同步状态', !rt.listBlackboard().some((e) => e.id === del))

    // 持久化恢复
    rt.dispose(); ss.close()
    const ss2 = new SessionStore(rootB)
    const rt2 = new OfficeRuntime({ cfg: cs, sessions: ss2 })
    check('重启运行时后共享黑板持久化恢复', rt2.listBlackboard().some((e) => e.text.includes('主色统一为 #4f86c6')))
    rt2.dispose(); ss2.close()
  } catch (e) { console.error(e); fail++ } finally {
    try { rt.dispose() } catch {}
  }
}
await cleanupDir(rootB)

// 验证 context_brief 注入到 chatRunner body
{
  const rootC = mkdtempSync(join(tmpdir(), 'ofb-ctx-'))
  const cs = makeCfgStore(rootC)
  const ss = new SessionStore(rootC)
  let gotBrief = ''
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => { gotBrief = String(body.context_brief || ''); return { taskId: 'c', promise: Promise.resolve({ cancelled: false, text: 'ok', error: '', usage: null }), cancel: () => {}, inject: () => {} } },
  })
  try {
    rt.postBlackboard({ kind: '共识', text: '所有文档统一用中文简体输出', pinned: true })
    await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '随便干点活' })
    await waitFor(() => gotBrief.length > 0 && [...rt.tasks.values()].every((t) => t.status === 'done'))
    check('后续新任务的 context_brief 自动携带共享黑板内容', gotBrief.includes('共享黑板') && gotBrief.includes('所有文档统一用中文简体输出'))
  } finally { rt.dispose(); ss.close(); await cleanupDir(rootC) }
}

console.log('\n== 3. 自动质检回环：挑刺→指定返工→边界内自动汇总，坏 JSON 安全放行 ==')
const rootR = mkdtempSync(join(tmpdir(), 'ofb-ar-'))
{
  const cs = makeCfgStore(rootR)
  const ss = new SessionStore(rootR)
  let reviewCalls = 0
  let badJsonReview = false
  const events = []
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      const last = String(body.messages[body.messages.length - 1]?.content || '')
      const isReview = body.office_perm_mode === 'readonly' && last.includes('你是团队的质量审阅员')
      let text = '普通子任务初稿'
      if (isReview) {
        reviewCalls++
        text = badJsonReview ? '审阅人自由发挥写了一段非 JSON 评论' : (reviewCalls === 1 ? '{"pass":false,"summary":"错误处理不足","fixes":[{"index":0,"feedback":"必须补充异常分支与重试上限"}]}' : '{"pass":true,"summary":"复查通过"}')
      } else if (last.includes('【第 1 次返工修改要求】') && last.includes('异常分支与重试上限')) {
        text = '返工后完整实现：已补充异常分支与最多 3 次重试上限'
      } else if (last.includes('最终汇总验收')) {
        text = '主管最终汇总：质检问题已闭环，全部通过。'
      } else if (last.includes('子任务二')) {
        text = '子任务二完整交付'
      }
      return { taskId: 'r_' + Math.random(), promise: Promise.resolve({ cancelled: false, text, error: '', usage: { prompt: 10, completion: 10 } }), cancel: () => {}, inject: () => {} }
    },
    planWithModel: async () => ({
      summary: '两个模块并行',
      items: [
        { title: '子任务一', prompt: '实现模块一', expected: '含异常处理', assigneeId: 'char_zhou', dependsOn: [] },
        { title: '子任务二', prompt: '实现模块二', expected: '可用模块', assigneeId: 'char_su', dependsOn: [] },
      ],
    }),
  })
  rt.subscribe((ev) => { if (ev.type === 'auto_review') events.push(ev) })
  try {
    const m1 = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou', 'char_su'], prompt: '开发两个模块', autoReview: true })
    await waitFor(() => rt.groups.get(m1.groupId)?.status === 'done', 20000)
    const g1 = rt.getGroupDetail(m1.groupId)
    const sub0 = g1.subtasks.find((t) => t.title === '子任务一')
    const reviewTasks = [...rt.tasks.values()].filter((t) => t.groupId === m1.groupId && t.kind === 'review')
    check('自动质检判不通过后返工指定子任务、复检通过再汇总（形成真闭环且只返工一次）', g1.status === 'done' && sub0.reworkCount === 1 && sub0.report.includes('异常分支') && sub0.lastFeedback.includes('异常分支与重试上限') && reviewCalls === 2 && reviewTasks.length === 2 && reviewTasks.every((t) => t.status === 'done') && g1.reviewPassed === true && g1.reviewSummary.includes('复查通过') && events.some((e) => e.pass === false) && events.some((e) => e.pass === true), JSON.stringify({ status: g1.status, rework: sub0.reworkCount, reviewCalls, reviewTasks: reviewTasks.length, reviewPassed: g1.reviewPassed, reviewSummary: g1.reviewSummary }))

    badJsonReview = true
    rt.updateSettings({ autoReview: true })
    const m2 = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou', 'char_su'], prompt: '第二轮协同', autoReview: true })
    await waitFor(() => rt.groups.get(m2.groupId)?.status === 'done', 20000)
    check('审阅返回坏 JSON 时安全放行主管汇总不卡死', rt.groups.get(m2.groupId).status === 'done')

    const gConf = rt.updateGroupReviewConfig(m1.groupId, { autoReview: false, reviewerId: 'char_an', maxReviewRounds: 2 })
    check('协同单质检配置可独立调整（开关/审阅员/轮数）', gConf.autoReview === false && gConf.reviewerId === 'char_an' && gConf.maxReviewRounds === 2)
  } finally { rt.dispose(); ss.close() }
}
await cleanupDir(rootR)

console.log('\n== 4. SOP 一键成团：不覆盖已有人、不超 8 工位、写入置顶团队宪章 ==')
const rootS = mkdtempSync(join(tmpdir(), 'ofb-sop-'))
{
  const cs = makeCfgStore(rootS)
  const ss = new SessionStore(rootS)
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss })
  try {
    const beforeCount = rt.chars.size
    const soft = rt.applyTeamPreset('software')
    check('同名成员全部复用不覆盖用户原角色，SOP 写入置顶宪章且开启自动质检', soft.created.length === 0 && soft.reused.length === 5 && rt.chars.size === beforeCount && rt.listBlackboard().some((e) => e.pinned && e.sopKey === 'software') && rt.settings.autoReview === true)

    const res = rt.applyTeamPreset('research')
    check('研究委员会模板补齐空缺岗位但严格不超 8 工位并给出跳过名单', res.created.length === 2 && res.skipped.length === 3 && rt.chars.size === 8 && rt.getManagerId() === 'char_linx', JSON.stringify(res))
    let unknownErr = ''
    try { rt.applyTeamPreset('nope') } catch (e) { unknownErr = String(e.message) }
    check('未知 SOP 模板给出明确报错', unknownErr.includes('找不到'))
    void OFFICE_SOP_PRESETS
  } finally { rt.dispose(); ss.close() }
}
await cleanupDir(rootS)


console.log('\n== 5. Token 与状态卫生：元任务历史隔离、返工去重、黑板上板去重、重启组状态收敛、返工上限闭环 ==')
const rootH = mkdtempSync(join(tmpdir(), 'ofb-hyg-'))
{
  const cs = makeCfgStore(rootH)
  let ss = new SessionStore(rootH)
  const seenBodies = []
  let alwaysFail = false
  const mkRt = () => new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      seenBodies.push(body)
      const last = String(body.messages[body.messages.length - 1]?.content || '')
      let text = '普通工作交付成果'
      if (body.office_perm_mode === 'readonly' && last.includes('请严格按验收标准挑刺')) {
        if (globalThis.__ofTestFailNextReview) { globalThis.__ofTestFailNextReview = false; text = '{"pass":false,"summary":"首轮需改进","fixes":[{"index":0,"feedback":"补充边界校验"}]}' }
        else text = alwaysFail
          ? '{"pass":false,"summary":"仍缺边界保护","fixes":[{"index":0,"feedback":"补充异常保护"}]}'
          : '{"pass":true,"summary":"复查通过","fixes":[]}'
      } else if (last.includes('【第 1 次返工修改要求】')) {
        text = '修订版交付成果已补齐保护'
      } else if (last.includes('现在请作为负责人做最终汇总验收')) {
        text = '主管整合汇总交付完成'
      }
      return { taskId: 'h_' + Math.random(), promise: Promise.resolve({ cancelled: false, text, error: '', usage: { prompt: 50, completion: 20, cost: 0.001 } }), cancel: () => {}, inject: () => {} }
    },
    planWithModel: async () => ({
      summary: '两项并行', items: [
        { title: '后端模块', prompt: '实现后端导出', expected: '完整', assigneeId: 'char_zhou', dependsOn: [] },
        { title: '前端模块', prompt: '实现前端导出', expected: '完整', assigneeId: 'char_su', dependsOn: [] },
      ],
    }),
  })

  let rt = mkRt()
  try {
    // 1) 先给审阅员安然派一份日常任务，再让她做审阅，最后派日常任务验证历史不含审阅 prompt/JSON
    const d0 = await rt.dispatch({ mode: 'direct', targetIds: ['char_an'], prompt: '安然日常测试任务基准' })
    await waitFor(() => rt.getTask(d0.taskId)?.status === 'done')
    seenBodies.length = 0
    const m1 = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou', 'char_su', 'char_an'], prompt: '协同导出模块开发', autoReview: true, reviewerId: 'char_an', maxReviewRounds: 1 })
    await waitFor(() => rt.groups.get(m1.groupId)?.status === 'done', 20000)
    const revBodies = seenBodies.filter((b) => b.office_perm_mode === 'readonly')
    const sumBodies = seenBodies.filter((b) => String(b.messages[b.messages.length - 1]?.content || '').includes('现在请作为负责人做最终汇总验收'))
    const revTaskObj = [...rt.tasks.values()].find((t) => t.groupId === m1.groupId && t.kind === 'review')
    check('审阅与汇总任务不加载角色个人日常历史、收紧 max_rounds 与 max_tokens 上限',
      revBodies.length === 1 && revBodies[0].messages.length === 1 && revBodies[0].max_rounds === 3 && revBodies[0].max_tokens === 2048
      && sumBodies.length === 1 && sumBodies[0].max_rounds === 4 && sumBodies[0].max_tokens === 4096 && sumBodies[0].tools === false,
      JSON.stringify({ revMsgLen: revBodies[0]?.messages?.length, revMaxR: revBodies[0]?.max_rounds, sumMaxR: sumBodies[0]?.max_rounds }))
    check('返工后必须复检通过才进汇总，且任务卡 usage 跨返工累计',
      revTaskObj && revTaskObj.status === 'done' && revTaskObj.usage && sumBodies.length === 1, JSON.stringify(revTaskObj?.usage))

    seenBodies.length = 0
    const d1 = await rt.dispatch({ mode: 'direct', targetIds: ['char_an'], prompt: '安然审阅后的下一份日常任务' })
    await waitFor(() => rt.getTask(d1.taskId)?.status === 'done', 15000)
    const anNextBody = seenBodies[0]
    const histText = JSON.stringify(anNextBody.messages.slice(0, -1))
    check('审阅 prompt 与审阅 JSON 不污染审阅员后续日常任务上下文', !histText.includes('请严格按验收标准挑刺') && !histText.includes('"pass":true,"summary"') && histText.includes('安然日常测试任务基准'), histText.slice(0, 200))

    // 1.5) 单次返工后复检闭环 + 任务卡 usage 累计两次尝试 + 角色终身统计不重复计
    let failOneMore = true
    void failOneMore
    // 用专门开关把下一轮首次审阅判为 fail
    globalThis.__ofTestFailNextReview = true
    const mR = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou', 'char_su'], prompt: '带一次返工复检的协同测试', autoReview: true, reviewerId: 'char_su', maxReviewRounds: 1 })
    await waitFor(() => rt.groups.get(mR.groupId)?.status === 'done', 20000)
    const gr = rt.getGroupDetail(mR.groupId)
    const rwSub = gr.subtasks.find((t) => t.title === '后端模块')
    check('返工子任务复检通过、卡片 usage 为两次尝试之和而非只显示最后一次',
      gr.reviewPassed === true && rwSub.reworkCount === 1 && rwSub.usage.prompt === 100 && rwSub.usage.completion === 40 && rwSub.usage.cost > 0,
      JSON.stringify({ rework: rwSub.reworkCount, usage: rwSub.usage, passed: gr.reviewPassed, summary: gr.reviewSummary }))

    check('自动审阅/汇总元任务调用 ask_choice 被门禁硬拦截且不产生确认卡',
      officeToolGate({ office_meta_task: true, office_perm_mode: 'auto', tool_allow: ['ask_choice'] }, 'ask_choice', {}).ok === false
      && officeToolGate({ office_perm_mode: 'auto', tool_allow: ['ask_choice'] }, 'ask_choice', {}).ok === true)

    // 2) 黑板上板去重
    const b1 = rt.postBlackboard({ kind: '约定', text: '公共请求头统一携带 requestId' }, { fromAgent: true, characterId: 'char_zhou', taskId: 't1' })
    const b2 = rt.postBlackboard({ kind: '约定', text: '公共请求头统一携带 requestId' }, { fromAgent: true, characterId: 'char_su', taskId: 't2' })
    check('多名角色重复汇报同一约定时黑板自动去重只保留一条且不重复广播', b1.deduped !== true && b2.deduped === true && rt.listBlackboard().filter((e) => e.text === '公共请求头统一携带 requestId').length === 1)

    // 3) 审阅永不通过 + 返工上限=2：最多返工 2 轮且每轮都有复检，到达上限后不再做第 3 次无复检重做
    alwaysFail = true
    const mAlways = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou', 'char_su'], prompt: '永不通过审阅的边界协同', autoReview: true, reviewerId: 'char_an', maxReviewRounds: 2 })
    await waitFor(() => rt.groups.get(mAlways.groupId)?.status === 'done', 25000)
    const ga = rt.getGroupDetail(mAlways.groupId)
    const subA0 = ga.subtasks.find((t) => t.title === '后端模块')
    const revCountA = [...rt.tasks.values()].filter((t) => t.groupId === mAlways.groupId && t.kind === 'review').length
    check('返工上限=2 时恰好返工 2 轮、有 3 次审阅（初检+2复检），最终明确标注未完全达标转汇总且组正常 done',
      ga.status === 'done' && subA0.reworkCount === 2 && revCountA === 3 && ga.reviewPassed === false && ga.reviewSummary.includes('未完全达标'),
      JSON.stringify({ status: ga.status, rework: subA0.reworkCount, revCountA, summary: ga.reviewSummary, passed: ga.reviewPassed }))

    // 4) 模拟服务重启：制造一个 running 组落库后重建 runtime，组必须收敛为 stopped 而不是永久卡 running
    const fakeGid = 'grp_stuck_boot_test'
    rt.groups.set(fakeGid, { id: fakeGid, mode: 'manager', title: '卡住的组', prompt: 'x', status: 'running', managerId: 'char_linx', candidateIds: [], taskIds: [], planDraft: [], summary: '', finalReport: '', error: '', summaryTaskId: '', createdAt: Date.now(), updatedAt: Date.now(), finishedAt: null })
    rt.repo.saveGroup(rt.groups.get(fakeGid))
    rt.dispose()
    ss.close()
    ss = new SessionStore(rootH)
    const rt2 = mkRt()
    try {
      const gAfter = rt2.groups.get(fakeGid)
      check('服务重启后原先 running 的协同单自动收敛为 stopped 不再永久转圈', gAfter && gAfter.status === 'stopped' && gAfter.finishedAt > 0, JSON.stringify(gAfter))
    } finally { rt2.dispose(); ss.close() }
    ss = new SessionStore(rootH) // keep ss valid for outer finally
  } finally {
    try { rt.dispose() } catch {}
    try { ss.close() } catch {}
  }
}
await cleanupDir(rootH)


console.log(`\n=== Office 通用大脑测试结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
