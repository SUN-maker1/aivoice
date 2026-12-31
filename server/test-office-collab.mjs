// Office 第二阶段离线测试：写入范围锁、真实 git worktree 隔离与安全合并、会议室控场/额度/取消与转协同、交接与补跑。
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createConfigStore, saveConfig } from './src/config.ts'
import { SessionStore } from './src/store.ts'
import { runTool } from './src/tools.ts'
import { OfficeRuntime } from './src/lib/office/runtime.ts'
import {
  officeToolGate, filterOfficeToolSpecs, pathMatchesScope, writeScopesOverlap,
} from './src/lib/office/policy.ts'
import { runOfficeWriteWithLock } from './src/lib/office/fileLocks.ts'
import {
  createOfficeWorktree, finalizeOfficeWorktree, mergeOfficeWorktree, cleanupOfficeWorktree, runGit,
} from './src/lib/office/worktrees.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 500)}` : '')) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function cleanupDir(d) {
  for (let i = 0; i < 15; i++) {
    try { rmSync(d, { recursive: true, force: true }); return } catch {}
    await sleep(300)
  }
  try { rmSync(d, { recursive: true, force: true }) } catch (e) { console.warn('临时目录留待系统清理：' + d) }
}
async function waitFor(fn, timeout = 20000, step = 60) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const v = fn()
    if (v) return v
    await sleep(step)
  }
  throw new Error('waitFor 超时')
}
function makeCfgStore(dir) {
  const cs = createConfigStore(dir)
  saveConfig(cs, {
    access_token: 'tok', model: 'global-model', thinking: 'high', perm_mode: 'bypass',
    providers: [{ id: 'p1', name: 'Mock', base_url: 'http://127.0.0.1:9/v1', api_key: 'k', models: ['global-model'] }],
  })
  return cs
}
function mockRunnerFactory(handlers = {}) {
  const state = { calls: [], active: 0, maxActive: 0, overlapScopePair: false, activeTags: [] }
  const runner = (body, onEvent) => {
    const text = String(body.messages?.[body.messages.length - 1]?.content || '')
    let cancelled = false
    let finish = null
    state.calls.push({ body, text })
    const rule = (handlers.match || (() => null))(body, text) || {}
    const dur = rule.delay ?? 40
    const reply = rule.reply ?? '完成结果'
    const err = rule.error || ''
    const promise = new Promise((resolve) => {
      state.active++
      state.maxActive = Math.max(state.maxActive, state.active)
      state.activeTags.push(rule.tag || text.slice(0, 12))
      const done = (cancelledNow) => {
        state.active--
        state.activeTags = state.activeTags.filter((t) => t !== (rule.tag || text.slice(0, 12)))
        resolve({
          cancelled: cancelledNow || rule.cancelled === true,
          text: cancelledNow ? '' : reply, error: err,
          usage: cancelledNow ? null : { prompt: 100, completion: 40, cached: 0, cost: 0.001, model: body.model || 'global-model', last_prompt: 1200 },
        })
      }
      finish = done
      setTimeout(() => done(false), dur)
    })
    return {
      taskId: 'mock_' + Math.random().toString(36).slice(2),
      promise,
      cancel: () => { if (!cancelled && finish) { cancelled = true; finish(true) } },
      inject: () => {},
    }
  }
  return { runner, state }
}

console.log('\n== 1. 写入范围 glob / 重叠检测 / 文件级写锁 ==')
const rootScope = mkdtempSync(join(tmpdir(), 'ofc-scope-'))
try {
  const base = join(rootScope, 'ws')
  mkdirSync(join(base, 'src'), { recursive: true })
  check('glob 与目录前缀匹配正确', pathMatchesScope('src/ui/Button.vue', ['src/ui/**']) && pathMatchesScope('docs/a.md', ['docs']) && !pathMatchesScope('src/api/a.ts', ['src/ui/**']) && pathMatchesScope('src/a/b.ts', ['src/**/b.ts']))
  check('范围重叠检测能识别父子目录且不冤判兄弟目录', Boolean(writeScopesOverlap(['src/ui/**'], ['src/ui/Button.vue'])) && Boolean(writeScopesOverlap(['src/ui/**'], ['src/**'])) && !writeScopesOverlap(['src/ui/**'], ['src/api/**']) && !writeScopesOverlap(['a.md'], ['b.md']))
  const scopedBody = { office_perm_mode: 'auto', tool_allow: ['ws_write_file', 'ws_read_file'], write_scopes: ['src/ui/**'], office_ws_base: base }
  check('带范围的 schema 过滤仍保留写工具、执行时按路径拦截越界写入', (() => {
    const specs = [{ function: { name: 'ws_write_file' } }, { function: { name: 'ws_read_file' } }]
    const filtered = filterOfficeToolSpecs(specs, scopedBody)
    return filtered.length === 2
      && officeToolGate(scopedBody, 'ws_write_file', { path: 'src/ui/a.vue' }).ok
      && officeToolGate(scopedBody, 'ws_write_file', { path: resolve(base, 'src/ui/abs.vue') }).ok
      && !officeToolGate(scopedBody, 'ws_write_file', { path: 'src/api/a.ts' }).ok
  })())

  let releaseFirst = null
  let secondRan = false
  const firstP = runOfficeWriteWithLock(join(base, 'same.txt'), 'same.txt', { body: { office_task_id: 't1', office_owner_name: '甲' } }, () => new Promise((r) => { releaseFirst = r }))
  await sleep(20)
  const secondRes = await runOfficeWriteWithLock(join(base, 'same.txt'), 'same.txt', { body: { office_task_id: 't2', office_owner_name: '乙' } }, async () => { secondRan = true; return { ok: true } })
  check('文件级写锁拦截并发写同文件且不执行第二方写入函数', secondRes.ok === false && secondRan === false && /正被.*写入/.test(secondRes.for_model), JSON.stringify(secondRes))
  const otherRes = await runOfficeWriteWithLock(join(base, 'other.txt'), 'other.txt', { body: { office_task_id: 't2' } }, async () => ({ ok: true, summary: 'ok' }))
  check('不同文件的写锁互不阻塞、非办公室任务直接透传', otherRes.ok === true)
  releaseFirst({ ok: true })
  await firstP
  const thirdRes = await runOfficeWriteWithLock(join(base, 'same.txt'), 'same.txt', { body: { office_task_id: 't2' } }, async () => ({ ok: true }))
  check('锁释放后其他角色可正常写入同一文件', thirdRes.ok === true)
} finally {
  await cleanupDir(rootScope)
}

console.log('\n== 2. 调度器写入范围冲突排队 ==')
const rootSched = mkdtempSync(join(tmpdir(), 'ofc-sched-'))
try {
  const cs = makeCfgStore(rootSched)
  const ss = new SessionStore(rootSched)
  let pairOverlapped = false
  const activeSet = new Set()
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      const text = String(body.messages[body.messages.length - 1].content)
      const tag = text.includes('任务P1') ? 'P1' : text.includes('任务P2') ? 'P2' : 'API'
      let finish
      const promise = new Promise((resolve) => {
        if (tag === 'P1' && activeSet.has('P2')) pairOverlapped = true
        if (tag === 'P2' && activeSet.has('P1')) pairOverlapped = true
        activeSet.add(tag)
        setTimeout(() => { activeSet.delete(tag); resolve({ cancelled: false, text: tag + ' 完成', error: '', usage: { prompt: 50, completion: 20 } }) }, tag === 'API' ? 120 : 200)
      })
      void finish
      return { taskId: 'm_' + tag + '_' + Date.now(), promise, cancel: () => {}, inject: () => {} }
    },
  })
  const d1 = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '执行任务P1 改 UI', writeScopes: ['src/ui/**'] })
  const d2 = await rt.dispatch({ mode: 'direct', targetIds: ['char_tang'], prompt: '执行任务P2 改按钮', writeScopes: ['src/ui/part.ts'] })
  const d3 = await rt.dispatch({ mode: 'direct', targetIds: ['char_an'], prompt: '执行任务P3 改接口', writeScopes: ['src/api/**'] })
  await sleep(80)
  const q2 = rt.getTask(d2.taskId)
  check('重叠写入范围的任务留在队列并写明在等谁、不重叠任务并行开跑', rt.getTask(d1.taskId).status === 'running' && q2.status === 'queued' && Boolean(q2.waitingReason) && /写入范围冲突/.test(q2.waitingReason) && rt.getTask(d3.taskId).status === 'running', JSON.stringify({ p1: rt.getTask(d1.taskId).status, p2: q2.status, reason: q2.waitingReason, p3: rt.getTask(d3.taskId).status }))
  await waitFor(() => rt.getTask(d2.taskId)?.status === 'done' && rt.getTask(d3.taskId)?.status === 'done')
  check('持锁任务完成后自动唤醒排队任务并清空等待原因且无重叠执行', !pairOverlapped && !rt.getTask(d2.taskId).waitingReason)
  try { rt.stopAll() } catch {}
  await sleep(200)
  ss.close()
} finally {
  await cleanupDir(rootSched)
}

console.log('\n== 3. 真实 Git worktree 隔离、冲突自动中止与清理 ==')
const rootGit = mkdtempSync(join(tmpdir(), 'ofc-git-'))
try {
  const repo = join(rootGit, 'repo')
  mkdirSync(join(repo, 'src'), { recursive: true })
  execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: repo })
  writeFileSync(join(repo, 'src', 'shared.txt'), 'base\n', 'utf8')
  writeFileSync(join(repo, 'README.md'), '# demo\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' })

  const ss = new SessionStore(rootGit)
  ss.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,ts,perm,grp,rules) VALUES(?,?,?,?,?,?,?)')
    .run('wsmain1', repo, '主仓库', Date.now() / 1000, 'auto', '', '[]')
  const mainRow = ss.open().prepare('SELECT * FROM workspaces WHERE id=?').get('wsmain1') || { id: 'wsmain1', path: repo, name: '主仓库' }

  const wtA = await createOfficeWorktree(ss, mainRow, 'task_aaa111')
  const wtB = await createOfficeWorktree(ss, mainRow, 'task_bbb222')
  check('两个 worktree 创建出独立目录与独立分支且注册为工作区', wtA.path !== wtB.path && wtA.branch !== wtB.branch && existsSync(wtA.path) && existsSync(wtB.path) && existsSync(join(wtA.path, 'src', 'shared.txt')))

  const ctxA = { store: ss, body: { ws_id: wtA.wsId }, readState: {} }
  const ctxB = { store: ss, body: { ws_id: wtB.wsId }, readState: {} }
  await runTool('ws_read_file', { path: 'src/shared.txt' }, ctxA)
  await runTool('ws_read_file', { path: 'src/shared.txt' }, ctxB)
  const wA = await runTool('ws_write_file', { path: 'src/shared.txt', content: 'from A\n' }, ctxA)
  await runTool('ws_write_file', { path: 'src/onlyA.txt', content: 'new from A\n' }, ctxA)
  await runTool('ws_write_file', { path: 'src/shared.txt', content: 'from B\n' }, ctxB)
  await runTool('ws_write_file', { path: 'src/onlyB.txt', content: 'new from B\n' }, ctxB)
  check('两个 worktree 内真实写工具各自生效且主仓库完全未被改动', wA.ok !== false && readFileSync(join(wtA.path, 'src/shared.txt'), 'utf8') === 'from A\n' && readFileSync(join(repo, 'src/shared.txt'), 'utf8') === 'base\n' && !existsSync(join(repo, 'src/onlyA.txt')))

  const finA = await finalizeOfficeWorktree(wtA, 'A 的功能')
  const finB = await finalizeOfficeWorktree(wtB, 'B 的功能')
  check('工作树收尾在各自分支提交且目录变干净', finA.hasChanges && finB.hasChanges && finA.clean && finB.clean && finA.filesChanged.includes('src/onlyA.txt'))

  const mA = await mergeOfficeWorktree(ss, finA)
  check('非冲突工作树合并回主工作区成功并落盘新文件', mA.ok && mA.worktree.merged && readFileSync(join(repo, 'src/shared.txt'), 'utf8') === 'from A\n' && readFileSync(join(repo, 'src/onlyA.txt'), 'utf8') === 'new from A\n')

  // 主仓库存在未提交改动时拒绝合并
  writeFileSync(join(repo, 'README.md'), '# dirty user change\n', 'utf8')
  const dirtyMerge = await mergeOfficeWorktree(ss, finB)
  check('主工作区有用户未提交改动时拒绝合并并保护现场', !dirtyMerge.ok && /未提交/.test(dirtyMerge.error) && readFileSync(join(repo, 'README.md'), 'utf8').includes('dirty user change'))
  writeFileSync(join(repo, 'README.md'), '# demo\n', 'utf8')

  const wtC = await createOfficeWorktree(ss, mainRow, 'task_ccc333')
  await runTool('ws_write_file', { path: 'src/feature-c.txt', content: 'feature C\n' }, { store: ss, body: { ws_id: wtC.wsId }, readState: {} })
  const finC = await finalizeOfficeWorktree(wtC, 'C')
  writeFileSync(join(repo, 'untracked-scratch.txt'), 'user scratch keep me\n', 'utf8')
  const mergeWithUnrelatedUntracked = await mergeOfficeWorktree(ss, finC)
  check('主工作区有无关未跟踪文件时不拦截合并且文件原样保留', mergeWithUnrelatedUntracked.ok && existsSync(join(repo, 'src', 'feature-c.txt')) && readFileSync(join(repo, 'untracked-scratch.txt'), 'utf8').includes('keep me'))

  const wtD = await createOfficeWorktree(ss, mainRow, 'task_ddd444')
  await runTool('ws_write_file', { path: 'src/feature-d.txt', content: 'branch D content\n' }, { store: ss, body: { ws_id: wtD.wsId }, readState: {} })
  const finD = await finalizeOfficeWorktree(wtD, 'D')
  writeFileSync(join(repo, 'src', 'feature-d.txt'), 'untracked collision content\n', 'utf8')
  const mergeCollideUntracked = await mergeOfficeWorktree(ss, finD)
  check('同名未跟踪文件会被覆盖时拒绝合并并保留用户原文件', !mergeCollideUntracked.ok && /未跟踪文件/.test(mergeCollideUntracked.error || '') && readFileSync(join(repo, 'src', 'feature-d.txt'), 'utf8').includes('untracked collision content'))
  await cleanupOfficeWorktree(ss, finD, true)

  const mB = await mergeOfficeWorktree(ss, finB)
  const mainCleanAfter = (await runGit(repo, ['status', '--porcelain', '-uno'])).stdout.trim() === '' && !existsSync(join(repo, '.git', 'MERGE_HEAD'))
  check('冲突分支合并失败自动 merge --abort，主仓库干净且保留已合并内容', !mB.ok && mainCleanAfter && readFileSync(join(repo, 'src/shared.txt'), 'utf8') === 'from A\n', JSON.stringify({ ok: mB.ok, mainCleanAfter, err: mB.error }))

  const cleanA = await cleanupOfficeWorktree(ss, mA.worktree, false)
  check('已合并且干净的工作树可直接清理且分支引用保留可恢复', cleanA.ok && !existsSync(wtA.path) && !ss.open().prepare('SELECT id FROM workspaces WHERE id=?').get(wtA.wsId) && (await runGit(repo, ['show-ref', '--verify', `refs/heads/${finA.branch}`])).code === 0)

  const noForceB = await cleanupOfficeWorktree(ss, finB, false)
  const forcedB = await cleanupOfficeWorktree(ss, finB, true)
  check('含未合并改动的工作树需要二次确认才清理（force）', noForceB.needsConfirm === true && !noForceB.ok && forcedB.ok && !existsSync(wtB.path))
  try { rt.stopAll() } catch {}
  await sleep(200)
  ss.close()
} finally {
  await cleanupDir(rootGit)
}

console.log('\n== 4. 会议室：轮数、旁听/排队、纪要转协同、额度与取消 ==')
const rootMtg = mkdtempSync(join(tmpdir(), 'ofc-mtg-'))
try {
  const cs = makeCfgStore(rootMtg)
  const ss = new SessionStore(rootMtg)
  let speakCalls = 0
  let sumCalls = 0
  let mode = 'normal'
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      const prompt = String(body.messages[body.messages.length - 1]?.content || '')
      let finish
      const promise = new Promise((resolve) => {
        setTimeout(() => resolve({ cancelled: false, text: '执行任务交付：' + prompt.slice(0, 30), error: '', usage: { prompt: 40, completion: 20 } }), 60)
      })
      void finish
      return { taskId: 'w_' + Date.now(), promise, cancel: () => {}, inject: () => {} }
    },
    speakMeetingTurn: async (speaker, m, transcript) => {
      speakCalls++
      if (mode === 'quota') return { text: '', error: '402 insufficient_quota 额度不足' }
      if (mode === 'slow') await sleep(120)
      return { text: `${speaker.name} 的观点（第 ${m.currentRound} 轮）：结合 ${speaker.role} 视角，参考了前面 ${transcript.length} 字记录给出具体方案。` }
    },
    summarizeMeeting: async (host, m) => {
      sumCalls++
      return {
        summary: '会议达成方向共识：先做简洁首屏，再做可交互原型。',
        conclusions: ['首屏走温暖配色', '行动项分工到人'],
        items: [
          { title: '产出视觉规范文档', prompt: '写视觉规范', expected: '规范文档', assigneeId: m.participantIds[0], dependsOn: [] },
          { title: '实现首屏原型页面', prompt: '做首屏页面', expected: '可打开页面', assigneeId: m.participantIds[1], dependsOn: [0] },
        ],
      }
    },
  })

  const m1 = rt.createMeeting({ topic: '春季新品首页方向', hostId: 'char_linx', participantIds: ['char_tang', 'char_zhou', 'char_qi'], rounds: 2 })
  check('会议创建后成员进入会议室状态并拿到不同座位、总调用上限明确', rt.getCharRuntimeState('char_tang')?.phase === 'meeting' && m1.maxCalls === 7 && m1.status === 'running')
  let seatOk = false
  try {
    rt.createMeeting({ topic: '第二场', participantIds: ['char_tang', 'char_su'], rounds: 1 })
  } catch { seatOk = true }
  check('同一成员不能同时参加两场会议', seatOk)

  // 开会期间给参会成员派活：应排队到散会后才跑
  const queuedDispatch = await rt.dispatch({ mode: 'direct', targetIds: ['char_tang'], prompt: '散会后再做的任务' })
  await sleep(300)
  check('成员开会期间派来的任务在队列等待、不打断会议', rt.getTask(queuedDispatch.taskId)?.status === 'queued' && rt.getCharRuntimeState('char_tang')?.phase === 'meeting')

  const doneMeeting = await waitFor(() => { const m = rt.getMeeting(m1.id); return m?.status === 'done' ? m : null }, 20000)
  check('会议严格按 3人×2轮 跑满 6 次发言 + 1 次纪要，全部用量与轮次落库', speakCalls === 6 && sumCalls === 1 && doneMeeting.turns.filter((t) => t.text).length === 6 && doneMeeting.callsUsed === 7, JSON.stringify({ speakCalls, sumCalls, turns: doneMeeting.turns.length, callsUsed: doneMeeting.callsUsed }))
  check('散会后成员自动回到工位状态且开场前派发的排队任务已接续执行', rt.getCharRuntimeState('char_tang')?.phase !== 'meeting' && !rt.getCharRuntimeState('char_tang')?.meetingId)
  await waitFor(() => rt.getTask(queuedDispatch.taskId)?.status === 'done')

  const conv = rt.meetingToTasks(m1.id, 'draft')
  const convAgain = rt.meetingToTasks(m1.id, 'draft')
  check('会议行动项一键转成「待审协同单」且重复转换幂等', conv.group?.status === 'awaiting_plan' && conv.group?.planDraft?.length === 2 && convAgain.existed === true && convAgain.group?.id === conv.group?.id, JSON.stringify({ status: conv.group?.status, draft: conv.group?.planDraft?.length }))
  rt.startGroup(conv.group.id)
  await waitFor(() => rt.groups.get(conv.group.id)?.status === 'done', 15000)
  check('会议转出的协同单可直接执行并按依赖完成', rt.groups.get(conv.group.id)?.status === 'done')

  mode = 'quota'
  const beforeQuotaSpeak = speakCalls
  const mq = rt.createMeeting({ topic: '额度测试会', participantIds: ['char_su', 'char_an'], rounds: 3 })
  const doneMq = await waitFor(() => { const m = rt.getMeeting(mq.id); return m.status !== 'running' ? m : null })
  check('会议中遇到额度不足立即停止后续发言（不再呼叫剩余成员）', doneMq.status === 'stopped' && speakCalls - beforeQuotaSpeak === 1 && /额度不足/.test(doneMq.error), JSON.stringify({ deltaCalls: speakCalls - beforeQuotaSpeak, status: doneMq.status, err: doneMq.error }))

  mode = 'slow'
  const mc = rt.createMeeting({ topic: '手动结束测试会', participantIds: ['char_su', 'char_an'], rounds: 4 })
  await sleep(150)
  rt.cancelMeeting(mc.id)
  const usedAtCancel = rt.getMeeting(mc.id).callsUsed
  await sleep(600)
  check('手动结束会议立即释放会议室座位且不再发起新模型调用', rt.getMeeting(mc.id).status === 'stopped' && rt.getCharRuntimeState('char_su')?.phase !== 'meeting' && rt.getMeeting(mc.id).callsUsed === usedAtCancel)
  mode = 'normal'
  try { rt.stopAll() } catch {}
  await sleep(200)
  ss.close()
} finally {
  await cleanupDir(rootMtg)
}

console.log('\n== 5. 产物一键接力与协同失败一键补跑 ==')
const rootH = mkdtempSync(join(tmpdir(), 'ofc-handoff-'))
try {
  const cs = makeCfgStore(rootH)
  const ss = new SessionStore(rootH)
  let failFirstA = true
  let sawHandoffEvent = false
  let handoffGotUpstream = false
  const rt = new OfficeRuntime({ cfg: cs, sessions: ss }, {
    chatRunner: (body) => {
      const text = String(body.messages[body.messages.length - 1]?.content || '')
      let out = { cancelled: false, text: '', error: '', usage: { prompt: 30, completion: 10 } }
      if (text.includes('接力补充') && text.includes('交付 XYZ')) { handoffGotUpstream = true; out.text = '接力完成收到 XYZ' }
      else if (text.includes('容易失败的A') && failFirstA) { failFirstA = false; out.error = '模拟上游偶发失败'; out.text = '' }
      else out.text = '完成交付 XYZ'
      return { taskId: 'h_' + Date.now() + Math.random(), promise: Promise.resolve(out), cancel: () => {}, inject: () => {} }
    },
    planWithModel: async () => ({
      summary: 'A 完成后 B 才能开始',
      items: [
        { title: '容易失败的A', prompt: '容易失败的A 执行', expected: 'A', assigneeId: 'char_zhou', dependsOn: [] },
        { title: '下游B', prompt: '下游B 根据 A 接着做', expected: 'B', assigneeId: 'char_tang', dependsOn: [0] },
      ],
    }),
  })
  rt.subscribe((ev) => { if (ev.type === 'handoff') sawHandoffEvent = true })

  const src = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '产出一个基础模块' })
  await waitFor(() => rt.getTask(src.taskId)?.status === 'done')
  const ho = rt.handoffTask(src.taskId, 'char_su', '接力补充后续章节')
  await waitFor(() => rt.getTask(ho.id)?.status === 'done')
  check('一键「交给同事继续」生成依赖源任务的下游任务并自动携带上游汇报', handoffGotUpstream && sawHandoffEvent && rt.getTask(ho.id).dependsOn.includes(src.taskId))

  const mg = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou', 'char_tang'], prompt: '测试失败后一键补跑' })
  await waitFor(() => { const g = rt.groups.get(mg.groupId); return g && ['done', 'failed'].includes(g.status) && g.finishedAt ? g : null }, 15000)
  check('上游失败导致下游被跳过后，协同组呈失败终态', rt.groups.get(mg.groupId)?.status === 'failed' && [...rt.tasks.values()].some((t) => t.groupId === mg.groupId && t.status === 'skipped'))
  rt.retryGroupFailed(mg.groupId)
  await waitFor(() => { const g = rt.groups.get(mg.groupId); return g?.status === 'done' ? g : null }, 15000)
  check('一键补跑重置失败与被跳过任务并保持原依赖顺序直至整组完成', rt.groups.get(mg.groupId)?.status === 'done' && (rt.getGroupDetail(mg.groupId)?.subtasks || []).every((t) => t.status === 'done'))
  try { rt.stopAll() } catch {}
  await sleep(200)
  ss.close()
} finally {
  await cleanupDir(rootH)
}

console.log(`\n=== Office Phase 2 测试结果：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
