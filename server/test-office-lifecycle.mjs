// Office 协同生命周期与审批卡防卡死回归测试（离线 Mock，不烧真实 API）。
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createConfigStore, saveConfig } from './src/config.ts'
import { SessionStore } from './src/store.ts'
import { OfficeRuntime } from './src/lib/office/runtime.ts'
import { waitConfirm, confirmRouteHandler } from './src/tools.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 500)}` : '')) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeout = 10000, step = 40) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const v = fn()
    if (v) return v
    await sleep(step)
  }
  throw new Error('until 超时')
}
async function cleanupDir(d) {
  for (let i = 0; i < 10; i++) {
    try { rmSync(d, { recursive: true, force: true }); return } catch {}
    await sleep(150)
  }
}
function makeStores(dir) {
  const cs = createConfigStore(dir)
  saveConfig(cs, {
    access_token: 'tok', model: 'global-model', thinking: 'high', perm_mode: 'bypass',
    providers: [{ id: 'p1', name: 'Mock', base_url: 'http://127.0.0.1:9/v1', api_key: 'k', models: ['global-model'] }],
  })
  return { cfg: cs, sessions: new SessionStore(dir) }
}

console.log('== 1. 旧汇总晚完成不得覆盖已开始的新返工；返工结束后再汇总收口 ==')
{
  const dir = mkdtempSync(join(tmpdir(), 'of-life-stale-'))
  const stores = makeStores(dir)
  let sum1Resolve = null
  let reworkResolve = null
  let sum2Called = false
  const rt = new OfficeRuntime(stores, {
    planWithModel: async () => ({ summary: '单任务', items: [{ title: '主任务A', prompt: '主任务A指令', expected: '', assigneeId: 'char_zhou', dependsOn: [] }] }),
    chatRunner: (body) => {
      const last = String(body.messages[body.messages.length - 1]?.content || '')
      let resolveP
      const promise = new Promise((r) => { resolveP = r })
      if (last.includes('现在请作为负责人做最终汇总验收')) {
        if (!sum1Resolve && !sum2Called) {
          sum1Resolve = resolveP
          // 第一轮汇总由人工退回触发取消，模拟旧执行器忽略 cancel 晚到成功
          return { taskId: 'sum1', promise, cancel: () => {}, inject: () => {} }
        }
        sum2Called = true
        setTimeout(() => resolveP({ cancelled: false, text: '第二轮最终汇总', error: '', usage: null }), 20)
        return { taskId: 'sum2', promise, cancel: () => resolveP({ cancelled: true, text: '', error: '', usage: null }), inject: () => {} }
      }
      if (last.includes('【第 1 次返工修改要求】')) {
        reworkResolve = resolveP
        return { taskId: 'rw', promise, cancel: () => {}, inject: () => {} }
      }
      setTimeout(() => resolveP({ cancelled: false, text: '初版交付内容', error: '', usage: null }), 15)
      return { taskId: 'w', promise, cancel: () => resolveP({ cancelled: true, text: '', error: '', usage: null }), inject: () => {} }
    },
  })
  try {
    const r = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou'], prompt: '测旧汇总竞态', autoReview: false })
    await until(() => sum1Resolve)
    const g = rt.groups.get(r.groupId)
    check('首轮汇总运行中时协同单处于 running 且 phaseText 为主管汇总中', g.status === 'running' && g.phaseText === '主管正在汇总验收…' && !g.finishedAt)
    const sub = g.taskIds.map((id) => rt.getTask(id))[0]
    rt.reviewTask(sub.id, { approved: false, feedback: '请补齐边界说明后重做' })
    await until(() => reworkResolve)
    check('人工退回返工后旧汇总任务被取消且 summaryTaskId 已清，组仍保持 running', g.status === 'running' && !g.finishedAt && rt.getTask(g.summaryTaskId || sub.id)?.id === sub.id)
    // 旧汇总忽略 cancel 晚到完成：绝不可把返工中的组盖成 done
    sum1Resolve({ cancelled: false, text: '过期旧汇总结果', error: '', usage: null })
    await sleep(80)
    check('过期旧汇总晚到完成不会写入 finalReport，也不会把进行中返工盖成 done', g.status === 'running' && !g.finishedAt && g.finalReport !== '过期旧汇总结果')
    reworkResolve({ cancelled: false, text: '返工后完整交付', error: '', usage: null })
    await until(() => sum2Called)
    await until(() => g.status === 'done')
    check('返工完成后正常进入第二次汇总并以「已完成」收口、phaseText 同步', g.status === 'done' && g.phaseText === '已完成' && g.finalReport === '第二轮最终汇总' && g.finishedAt > 0)
  } catch (e) {
    check('旧汇总竞态场景执行无异常', false, e?.message || e)
  } finally { rt.dispose(); stores.sessions.close(); await cleanupDir(dir) }
}

console.log('== 2. 部分子任务失败/跳过：协同不谎报 done，补跑后收敛 done ==')
{
  const dir = mkdtempSync(join(tmpdir(), 'of-life-part-'))
  const stores = makeStores(dir)
  let failT2 = true
  const rt = new OfficeRuntime(stores, {
    planWithModel: async () => ({
      summary: '两任务一依赖', items: [
        { title: '开发T1', prompt: '开发T1指令', expected: '', assigneeId: 'char_zhou', dependsOn: [] },
        { title: '校验T2', prompt: '校验T2指令', expected: '', assigneeId: 'char_an', dependsOn: [] },
        { title: '下游T3', prompt: '下游T3指令', expected: '', assigneeId: 'char_su', dependsOn: [0, 1] },
      ],
    }),
    chatRunner: (body) => {
      const last = String(body.messages[body.messages.length - 1]?.content || '')
      if (last.includes('校验T2指令') && failT2) {
        failT2 = false
        return { taskId: 'bad', promise: Promise.resolve({ cancelled: false, text: '', error: '模型连续返回空输出', usage: null }), cancel: () => {}, inject: () => {} }
      }
      let text = '交付完成'
      if (last.includes('现在请作为负责人做最终汇总验收')) text = '主管汇总：T2 失败，部分交付'
      return { taskId: 'ok' + Math.random(), promise: Promise.resolve({ cancelled: false, text, error: '', usage: null }), cancel: () => {}, inject: () => {} }
    },
  })
  try {
    const r = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou', 'char_an', 'char_su'], prompt: '部分失败场景', autoReview: false })
    const g = await until(() => { const x = rt.groups.get(r.groupId); return x?.finishedAt ? x : null })
    const subs = (g.taskIds || []).map((id) => rt.getTask(id))
    check('部分子任务失败且下游跳过时组状态为 failed 并写明部分完成比例（不是 done）',
      g.status === 'failed' && g.phaseText.includes('部分完成 1/3') && g.error.includes('未成功交付'), JSON.stringify({ status: g.status, phaseText: g.phaseText, error: g.error }))
    const skipped = subs.find((s) => s.title === '下游T3')
    check('被上游失败连坐的跳过任务 phase 同步为 skipped（不再是 queued）', skipped?.status === 'skipped' && skipped?.phase === 'skipped', JSON.stringify({ status: skipped?.status, phase: skipped?.phase }))
    check('finalReport 保留主管汇总汇报，summaryInFlight 已释放', g.finalReport.includes('主管汇总') && !rt.summaryInFlight.has(g.id))

    rt.retryGroupFailed(g.id)
    const g2 = await until(() => { const x = rt.groups.get(g.id); return x?.status === 'done' ? x : null }, 10000)
    check('一键补跑失败与跳过任务后协同收敛 done 且 phaseText=已完成', g2.status === 'done' && g2.phaseText === '已完成' && !rt.summaryInFlight.has(g2.id))
  } catch (e) {
    check('部分失败与补跑场景执行无异常', false, e?.message || e)
  } finally { rt.dispose(); stores.sessions.close(); await cleanupDir(dir) }
}

console.log('== 3. 确认卡等待中不被普通 delta 清掉；外部渠道处理后自动清理悬挂卡 ==')
{
  const dir = mkdtempSync(join(tmpdir(), 'of-life-card-'))
  const stores = makeStores(dir)
  let runEv = null
  let holdResolve = null
  const rt = new OfficeRuntime(stores, {
    chatRunner: (body, onEvent) => {
      runEv = onEvent
      let resolveP
      const promise = new Promise((r) => { resolveP = r })
      holdResolve = (text) => resolveP({ cancelled: false, text, error: '', usage: null })
      return { taskId: 'h', promise, cancel: () => resolveP({ cancelled: true, text: '', error: '', usage: null }), inject: () => {} }
    },
  })
  try {
    const d = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '触发确认卡任务' })
    await until(() => runEv && holdResolve)
    const card = { path: 'src/a.ts', preview: '修改文件' }
    const confirmPromise = waitConfirm(card, `office_char_zhou`, 'ws_write_file', (ev) => runEv(ev))
    await until(() => rt.charRt.get('char_zhou')?.pendingCard?.id)
    check('收到确认卡后角色进入 waiting 且 pendingCard 展示', rt.charRt.get('char_zhou').pendingCard.card.path === 'src/a.ts')

    runEv({ delta: '模型流式片段不应清掉正在等待的卡' })
    await sleep(280)
    check('确认仍挂起时，普通 delta 与流式 flush 都不会清掉 pendingCard（防任务无声卡 5 分钟）',
      !!rt.charRt.get('char_zhou')?.pendingCard && rt.getTask(d.taskId)?.phase === 'waiting_human')

    confirmRouteHandler({ id: card.id, ok: true })
    await confirmPromise
    await until(() => !rt.charRt.get('char_zhou')?.pendingCard, 2000)
    check('用户从其它入口批准后（未调 ackCard）运行时自动清理 pendingCard 并恢复任务 phase', rt.getTask(d.taskId)?.phase !== 'waiting_human')
    holdResolve('确认后完成交付')
    await until(() => rt.getTask(d.taskId)?.status === 'done')
  } catch (e) {
    check('确认卡生命周期场景执行无异常', false, e?.message || e)
  } finally { rt.dispose(); stores.sessions.close(); await cleanupDir(dir) }
}


console.log('== 4. 任务删除与批量清理：防堆叠、运行中保护、SSE 同步事件 ==')
{
  const dir = mkdtempSync(join(tmpdir(), 'of-life-del-'))
  const stores = makeStores(dir)
  const evs = []
  let finishRun = null
  const rt = new OfficeRuntime(stores, {
    chatRunner: (body) => {
      const last = String(body.messages[body.messages.length - 1]?.content || '')
      if (last.includes('HOLD_DEL')) {
        return { taskId: 'hd', promise: new Promise((r) => { finishRun = () => r({ cancelled: false, text: '跑完', error: '', usage: null }) }), cancel: () => finishRun && finishRun(), inject: () => {} }
      }
      return { taskId: 'd' + Math.random(), promise: Promise.resolve({ cancelled: false, text: '已完成汇报', error: '', usage: null }), cancel: () => {}, inject: () => {} }
    },
  })
  rt.subscribe((ev) => evs.push(ev))
  try {
    const d1 = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '第一条普通任务' })
    const d2 = await rt.dispatch({ mode: 'direct', targetIds: ['char_su'], prompt: '第二条普通任务' })
    await until(() => rt.getTask(d1.taskId)?.status === 'done' && rt.getTask(d2.taskId)?.status === 'done')
    rt.deleteTask(d1.taskId)
    const dbCheck = stores.sessions.open().prepare('SELECT COUNT(*) c FROM office_tasks WHERE id=?').get(d1.taskId)
    check('删除已完成任务后内存、状态接口与 SQLite 均移除且广播 task_deleted',
      !rt.getTask(d1.taskId) && !rt.getState().tasks.some((t) => t.id === d1.taskId)
      && evs.some((e) => e.type === 'task_deleted' && e.taskId === d1.taskId) && dbCheck.c === 0)

    const dRun = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: 'HOLD_DEL 执行中任务' })
    await until(() => rt.getTask(dRun.taskId)?.status === 'running')
    let threw = false
    try { rt.deleteTask(dRun.taskId) } catch { threw = true }
    check('运行中的任务禁止直接删除并提示先停止', threw && !!rt.getTask(dRun.taskId))

    const cl = rt.clearTasks('finished')
    check('批量清理已结束任务只删终态单、保留执行中任务并广播单条 tasks_cleared 批量事件',
      cl.removed >= 1 && !rt.getTask(d2.taskId) && !!rt.getTask(dRun.taskId) && evs.filter((e) => e.type === 'tasks_cleared').length === 1)
    finishRun && finishRun()
    await until(() => rt.getTask(dRun.taskId)?.status === 'done')
  } catch (e) {
    check('任务删除与批量清理场景无异常', false, e?.message || e)
  } finally { rt.dispose(); stores.sessions.close(); await cleanupDir(dir) }
}


console.log('== 5. 写文件意图自动分流避开只读主管，防权限拒绝返工 ==')
{
  const dir = mkdtempSync(join(tmpdir(), 'of-life-route-'))
  const stores = makeStores(dir)
  const rt = new OfficeRuntime(stores)
  try {
    const r1 = rt.resolveDispatch({ mode: 'auto', prompt: '帮我做一个3D渲染图保存成 index.html 网页文件' })
    const c1 = rt.getCharacter(r1.targetIds[0])
    check('自动模式写网页文件指令不派给只读主管，落到具备 files_write 的成员',
      r1.targetIds.length === 1 && c1.capabilities.includes('files_write') && c1.id !== rt.getManagerId(), JSON.stringify({ mode: r1.mode, target: c1.name, caps: c1.capabilities }))
    const r2 = rt.resolveDispatch({ mode: 'auto', prompt: '帮我分析一下这个季度思路，先聊聊方向' })
    check('纯讨论分析不误判为写文件', r2.mode !== 'broadcast')
  } finally { rt.dispose(); stores.sessions.close(); await cleanupDir(dir) }
}

console.log(`\n=== Office 生命周期防卡死测试：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
