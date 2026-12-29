// Office 办公室运行时、策略与真实主循环集成离线测试：
// 使用临时目录 + 127.0.0.1 本地 mock 上游，不烧真实 API、不改仓库 ios 数据、不动键鼠。
import http from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createConfigStore, saveConfig, loadConfig } from './src/config.ts'
import { SessionStore } from './src/store.ts'
import { startServer } from './src/index.ts'
import { OfficeRuntime, sanitizeOfficeCharacterInput } from './src/lib/office/runtime.ts'
import {
  officeToolGate, resolveCapabilityTools, normalizeOfficePlan, selectOfficeHistory, extractJsonObject,
} from './src/lib/office/policy.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 500)}` : '')) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeout = 15000, step = 50) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const v = fn()
    if (v) return v
    await sleep(step)
  }
  throw new Error('等待条件超时')
}

console.log('\n== Office 策略层纯函数 ==')
{
  check('能力包映射工具白名单并附公共工具', (() => {
    const t = resolveCapabilityTools(['files_read', 'web'], ['mcp__demo__*'])
    return t.includes('ws_read_file') && t.includes('web_search') && t.includes('mcp__demo__*') && t.includes('ask_choice') && !t.includes('ws_write_file')
  })())
  const roBody = { office_perm_mode: 'readonly', tool_allow: resolveCapabilityTools(['files_read']) }
  check('只读角色拦截写文件与危险 git 操作、允许只读读取', !officeToolGate(roBody, 'ws_write_file', {}).ok && !officeToolGate(roBody, 'ws_git', { action: 'commit' }).ok && officeToolGate(roBody, 'ws_read_file', {}).ok)
  const askBody = { office_perm_mode: 'auto', tool_allow: resolveCapabilityTools(['files_read']) }
  check('未授予工具即使模型点名调用也被白名单拦截', !officeToolGate(askBody, 'ws_run_command', {}).ok)
  const plan = normalizeOfficePlan({
    summary: '两路并行后汇总',
    subtasks: [
      { title: '查资料', prompt: '查 A', assignee: '周岩', dependsOn: [99] },
      { title: '写方案', prompt: '写 B', assignee: 'char_tang', dependsOn: [0] },
      { title: '坏下标', prompt: '依赖未来项', assignee: '不存在的名字', dependsOn: [2] },
    ],
  }, { pool: [{ id: 'char_zhou', name: '周岩', role: '后端' }, { id: 'char_tang', name: '唐棠', role: '设计' }], all: [{ id: 'char_zhou', name: '周岩' }], maxTasks: 5 })
  check('计划清洗：名字解析 id、依赖只取前序防环、未知负责人回退候选池', plan.items.length === 3 && plan.items[0].assigneeId === 'char_zhou' && plan.items[0].dependsOn.length === 0 && plan.items[1].dependsOn[0] === 0 && plan.items[2].dependsOn.length === 0 && plan.items[2].assigneeId === 'char_zhou')
  check('从 markdown 包裹文本提取 JSON', extractJsonObject('```json\n{"subtasks":[]}\n```')?.subtasks?.length === 0)
  const hist = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `第${i}条` + '字'.repeat(200) }))
  const sel = selectOfficeHistory(hist, 2, 600, (s) => String(s).length)
  check('上下文轮数与 token 预算双重裁剪', sel.selected.length <= 4 && sel.selected.length > 0 && sel.selected.every((m) => hist.includes(m)))

  // 人森 3D 深度捏脸扩展字段：合法值保留、越界夹紧、局部更新继承旧值、旧眼镜迁移
  const fullAv = {
    avVer: 2, species: 'human', hair: 14, outfit: 7, face: 6, eyes: 4, brows: 4, nose: 3, mouth: 4, blush: 3, beard: 5, mole: 3,
    glasses: 5, accessory: 2, headW: 62, chinSharp: 80, eyeSize: 65, eyeTilt: 68, browThick: 72, noseTone: 35, mouthY: 44,
    bodyW: 60, shoulderW: 58, pantsColor: '#2f374d', browColor: '#3f2e27', beardColor: '', blushColor: '#ff9aa8', mouthColor: '#c4606b', glassesColor: '#b58b45',
  }
  const avSaved = sanitizeOfficeCharacterInput({ name: '捏脸测试', avatar: fullAv }).avatar
  check('人森 3D 深度捏脸五官/发型/体型/40+滑杆与扩展色板全部保留',
    avSaved.hair === 14 && avSaved.outfit === 7 && avSaved.eyes === 4 && avSaved.brows === 4 && avSaved.nose === 3 && avSaved.mouth === 4 &&
    avSaved.beard === 5 && avSaved.glasses === 5 && avSaved.accessory === 2 && avSaved.headW === 62 && avSaved.chinSharp === 80 &&
    avSaved.eyeTilt === 68 && avSaved.bodyW === 60 && avSaved.pantsColor === '#2f374d' && avSaved.browColor === '#3f2e27' && avSaved.beardColor === '')
  const avClamp = sanitizeOfficeCharacterInput({ name: '越界测试', avatar: { ...fullAv, eyeGap: 120, headW: -5, hair: 42, glasses: 99, eyeTilt: 999 } }).avatar
  check('越界深度捏脸滑杆与部件参数按新上限夹紧', avClamp.eyeGap === 100 && avClamp.headW === 0 && avClamp.hair === 19 && avClamp.glasses === 11 && avClamp.eyeTilt === 100)
  const avPatch = sanitizeOfficeCharacterInput({ avatar: { eyes: 4 } }, { name: '旧角色', avatar: fullAv }).avatar
  check('局部更新 eyes 时继承旧有细调滑杆与颜色参数', avPatch.eyes === 4 && avPatch.nose === 3 && avPatch.headW === 62 && avPatch.glasses === 5 && avPatch.pantsColor === '#2f374d')
  const legacyGlasses = sanitizeOfficeCharacterInput({ name: '旧眼镜角色' }, { name: '旧', avatar: { avVer: 2, accessory: 1, hair: 2 } }).avatar
  check('旧版 accessory=1 圆框眼镜自动迁移到 glasses=1 并释放头饰位', legacyGlasses.glasses === 1 && legacyGlasses.accessory === 0 && legacyGlasses.hair === 2)
  const legacyParts = sanitizeOfficeCharacterInput({ name: '旧部件角色', avatar: { hair: 31, eyes: 3, mouth: 3 } }).avatar
  check('旧版非人部件序号（爆炸头/豆豆眼/猫嘴）迁移为自然人类部件', legacyParts.avVer === 2 && legacyParts.hair === 6 && legacyParts.eyes === 0 && legacyParts.mouth === 0)
}

console.log('\n== Office 调度与协同运行时（Mock 执行器） ==')
const rootB = mkdtempSync(join(tmpdir(), 'aivoice-office-dag-'))
try {
  const cfgStore = createConfigStore(rootB)
  saveConfig(cfgStore, { access_token: 'tok', model: 'global-model', thinking: 'high', perm_mode: 'bypass', providers: [{ id: 'p1', name: 'Mock', base_url: 'http://127.0.0.1:9/v1', api_key: 'k', models: ['global-model'] }] })
  const sessions = new SessionStore(rootB)
  let globalActive = 0, maxGlobalActive = 0
  const charActive = new Map()
  let maxCharActive = 0
  let sawUpstream = false

  const chatRunner = (body, onEvent) => {
    const cid = body.conv_id
    const lastText = String(body.messages?.[body.messages.length - 1]?.content || '')
    let cancelled = false
    let finishFn = null
    const dur = lastText.includes('慢任务A') || lastText.includes('并行任务C') ? 160 : 60
    const text = lastText.includes('现在请作为负责人做最终汇总验收') ? 'SUMMARY_OK 最终整合汇报'
      : lastText.includes('依赖任务B') ? (lastText.includes('A成果-重要结论') && (sawUpstream = true), 'B依赖成果完成')
      : lastText.includes('慢任务A') ? 'A成果-重要结论'
      : '已完成页面\n\n```html\n<div class="demo">Office</div>\n```'
    const promise = new Promise((resolve) => {
      globalActive++
      maxGlobalActive = Math.max(maxGlobalActive, globalActive)
      charActive.set(cid, (charActive.get(cid) || 0) + 1)
      maxCharActive = Math.max(maxCharActive, charActive.get(cid))
      const done = (cancelledNow) => {
        globalActive--
        charActive.set(cid, Math.max(0, (charActive.get(cid) || 1) - 1))
        resolve({
          cancelled: cancelledNow, text: cancelledNow ? '' : text, error: '',
          usage: cancelledNow ? null : { prompt: 120, completion: 40, cached: 20, cost: 0.003, model: body.model || 'global-model', last_prompt: 1800 },
        })
      }
      finishFn = done
      setTimeout(() => {
        onEvent({ status: 'llm_first_token' })
        onEvent({ tool_start: { name: 'ws_write_file', path: 'src/demo.ts', summary: 'src/demo.ts', ts: Date.now() } })
        onEvent({ tool: { name: 'ws_write_file', ok: true, status: 'done', summary: '已写入 src/demo.ts' } })
      }, Math.min(25, dur / 2))
      setTimeout(() => done(false), dur)
    })
    return {
      taskId: 'mock_' + Math.random().toString(36).slice(2),
      promise,
      cancel: () => { if (!cancelled && finishFn) { cancelled = true; finishFn(true) } },
      inject: () => {},
    }
  }

  const rt = new OfficeRuntime({ cfg: cfgStore, sessions }, {
    chatRunner,
    planWithModel: async () => ({
      summary: '先并行推进 A 与 C，B 等 A 的成果',
      items: [
        { title: '慢任务A', prompt: '执行慢任务A 产出结论', expected: '结论', assigneeId: 'char_zhou', dependsOn: [] },
        { title: '并行任务C', prompt: '执行并行任务C', expected: '并行产物', assigneeId: 'char_tang', dependsOn: [] },
        { title: '依赖任务B', prompt: '根据上游完成依赖任务B', expected: '整合稿', assigneeId: 'char_su', dependsOn: [0] },
      ],
    }),
  })

  check('首次启动自动入驻 6 位默认成员且工位不冲突', (() => {
    const s = rt.getState()
    return s.characters.length === 6 && new Set(s.characters.map((c) => c.deskIndex)).size === 6 && s.characters.filter((c) => c.isManager).length === 1
  })())
  check('8 个工位占满或重复工位时给出清楚校验', (() => {
    try { rt.createCharacter({ name: '抢座者', deskIndex: 1 }); return false } catch (e) { return /工位/.test(e.message) }
  })())

  const d0 = await rt.dispatch({ mode: 'auto', targetIds: ['char_qi'], prompt: '画个小页面' })
  check('单目标自动分流为定向单发', d0.mode === 'direct' && !!d0.taskId)
  await until(() => { const t = rt.getTask(d0.taskId); return t?.status === 'done' ? t : null })
  const t0 = rt.getTask(d0.taskId)
  check('完成后生成真实 Outbox 汇报与 HTML 交付文件', (() => {
    const idx = t0.deliverables.findIndex((d) => d.kind === 'html')
    const content = idx >= 0 ? rt.getDeliverableContent(t0.id, idx) : null
    return t0.deliverables.length >= 2 && content?.ok && content.content.includes('Office')
  })())
  check('独立人设与上下文预览按配置输出 token 分段', (() => {
    const p = rt.buildContextPreview('char_qi', '新任务指令')
    return p.segments.length === 4 && p.segments[0].tokens > 0 && p.contextTokens > 100 && p.model === 'global-model'
  })())

  const bcast = await rt.dispatch({ mode: 'broadcast', targetIds: ['char_zhou', 'char_tang'], prompt: '各自汇报当前进度' })
  await until(() => { const g = rt.getGroupDetail(bcast.groupId); return g && g.status === 'done' ? g : null })
  const bg = rt.getGroupDetail(bcast.groupId)
  check('广播同一指令分给所有选中成员且不额外跑汇总模型', bg.taskIds.length === 2 && !bg.summaryTaskId && bg.subtasks.every((t) => t.prompt === '各自汇报当前进度'))

  const mg = await rt.dispatch({ mode: 'manager', targetIds: ['char_zhou', 'char_tang', 'char_su'], prompt: '测试协同总目标', confirmPlan: true })
  const planningGroup = await until(() => { const g = rt.getGroupDetail(mg.groupId); return g?.status === 'awaiting_plan' ? g : null })
  check('「先审协同单」模式在开工前停在待确认态', planningGroup.subtasks.length === 0 && planningGroup.planDraft.length === 3)
  rt.updateGroupPlan(mg.groupId, { items: planningGroup.planDraft.map((it, i) => i === 0 ? { ...it, expected: '更明确的验收标准' } : it) })
  rt.startGroup(mg.groupId)
  const doneGroup = await until(() => { const g = rt.getGroupDetail(mg.groupId); return g?.status === 'done' && g.finishedAt ? g : null })
  check('无依赖子任务并行执行、不同角色并发>1', maxGlobalActive >= 2)
  check('同一角色任务严格串行不重叠', maxCharActive === 1)
  check('依赖子任务等到上游完成并拿到交接产物', sawUpstream && doneGroup.subtasks.every((t) => t.status === 'done'))
  check('主管在全部子任务完成后产出唯一最终汇总', doneGroup.summaryTask && doneGroup.summaryTask.kind === 'summary' && doneGroup.finalReport.includes('SUMMARY_OK') && doneGroup.taskIds.length === 3)

  const cancelTask = await rt.dispatch({ mode: 'direct', targetIds: ['char_zhou'], prompt: '慢任务A 测试取消' })
  await sleep(30)
  rt.cancelTask(cancelTask.taskId)
  await until(() => rt.getTask(cancelTask.taskId)?.status === 'stopped' && !rt.activeRuns.has(cancelTask.taskId))
  check('运行中任务可立即取消并释放执行槽位', rt.getTask(cancelTask.taskId).status === 'stopped')

  rt.stopAll()
  sessions.close()
} finally {
  try { rmSync(rootB, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log('\n== 真实 runChatTask 主循环集成（本地假上游） ==')
const rootA = mkdtempSync(join(tmpdir(), 'aivoice-office-e2e-'))
const wsDir = join(rootA, 'project')
mkdirSync(wsDir, { recursive: true })
const requests = []

let toolSeq = 0
const toolJson = (name, args, id = `call_${Date.now()}_${++toolSeq}`) => ({
  choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 200, completion_tokens: 20 },
})
const textSse = (res, text) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 220, completion_tokens: 30 } })}\n\n`)
  res.end('data: [DONE]\n\n')
}

const upstream = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    requests.push(body)
    const hasTool = (body.messages || []).some((m) => m.role === 'tool')
    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')
    const ut = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '')
    if (!hasTool && ut.includes('请写入白名单外文件')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(toolJson('ws_write_file', { path: 'hack.txt', content: 'should-never-exist' })))
      return
    }
    if (ut.includes('请写入白名单外文件')) {
      return textSse(res, '工具权限已按预期拦截，我改用文字给出建议。')
    }
    if (!hasTool && ut.includes('请写入正常文件')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(toolJson('ws_write_file', { path: 'ok.txt', content: 'office-e2e-content' })))
      return
    }
    if (ut.includes('请写入正常文件')) {
      return textSse(res, 'ok.txt 已经写好并通过检查。')
    }
    return textSse(res, '收到')
  })
})

let srv = null
try {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const MASTER = 'office-test-token'
  writeFileSync(join(rootA, 'config.json'), JSON.stringify({
    access_token: MASTER, model: 'global-model', thinking: 'high', perm_mode: 'bypass',
    providers: [{ id: 'pMock', name: 'LocalMock', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-local', models: ['global-model', 'char-special-model'] }],
  }))
  srv = await startServer({ dataDir: rootA, port: 0, host: '127.0.0.1' })
  const H = { 'X-Access-Token': MASTER, 'Content-Type': 'application/json' }
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${srv.port}${path}`, { method, headers: H, body: body !== undefined ? JSON.stringify(body) : undefined })
    const json = await res.json().catch(() => ({}))
    return { status: res.status, json }
  }

  const wsRes = await api('/api/ws', 'POST', { path: wsDir, name: 'Office测试工作区', perm: 'auto' })
  const wsId = wsRes.json.id

  const upd = await api('/api/office/characters/char_zhou', 'PUT', {
    model: 'char-special-model', thinking: 'low', permission: 'readonly', capabilities: ['files_read'], wsId,
  })
  check('角色更新独立模型/思考/只读权限/工作目录成功', upd.json.ok && upd.json.character.model === 'char-special-model' && upd.json.character.thinking === 'low')

  const cfgBefore = (await api('/api/config')).json
  const t1 = await api('/api/office/dispatch', 'POST', { mode: 'direct', targetIds: ['char_zhou'], prompt: '请写入白名单外文件' })
  let final1 = null
  for (let i = 0; i < 200; i++) {
    const r = await api(`/api/office/tasks/${t1.json.taskId}`)
    if (r.json.task && ['done', 'failed', 'stopped'].includes(r.json.task.status)) { final1 = r.json.task; break }
    await sleep(50)
  }
  check('白名单外写工具未落盘且任务正常收尾', final1?.status === 'done' && !existsSync(join(wsDir, 'hack.txt')), JSON.stringify({ status: final1?.status, err: final1?.error }))
  const req1 = requests.find((r) => r.model === 'char-special-model')
  check('角色专属模型真实发给上游、工具 schema 不含未授权写工具', !!req1 && !(req1.tools || []).some((t) => t.function?.name === 'ws_write_file'), JSON.stringify({ model: req1?.model, tools: (req1?.tools || []).map((t) => t.function?.name).slice(0, 8) }))
  check('角色人设与团队简报注入本轮尾部上下文', JSON.stringify(req1?.messages?.[req1.messages.length - 1]?.content || '').includes('团队项目简报') && JSON.stringify(req1?.messages || []).includes('周岩'))
  const cfgAfter = (await api('/api/config')).json
  check('全局主模型、全局思考档与全局权限未被角色配置改动', cfgAfter.model === 'global-model' && cfgBefore.perm_mode === 'bypass' && loadConfig(srv.store).thinking === 'high')

  const upd2 = await api('/api/office/characters/char_zhou', 'PUT', { permission: 'ask', capabilities: ['files_read', 'files_write'] })
  check('第二次更新角色为 ask + files_write 生效', upd2.json.ok && upd2.json.character?.permission === 'ask' && upd2.json.character?.capabilities?.includes('files_write'), JSON.stringify(upd2))
  const t2 = await api('/api/office/dispatch', 'POST', { mode: 'direct', targetIds: ['char_zhou'], prompt: '请写入正常文件' })
  let card = null
  for (let i = 0; i < 200; i++) {
    const st = (await api('/api/office/state')).json
    const c = st.characters.find((x) => x.id === 'char_zhou')
    if (c?.runtime?.pendingCard) { card = c.runtime.pendingCard; break }
    await sleep(50)
  }
  check('角色设为 ask 时即使全局 bypass 也弹出确认卡且文件未先写', !!card && card.kind === 'confirm' && !existsSync(join(wsDir, 'ok.txt')))
  if (card) {
    const ans = await api('/api/tool_confirm', 'POST', { id: card.id, ok: true })
    await api('/api/office/ack-card', 'POST', { taskId: t2.json.taskId, cardId: card.id })
    check('确认批准后放行真实写入', ans.json.ok === true)
  }
  let final2 = null
  for (let i = 0; i < 200; i++) {
    const r = await api(`/api/office/tasks/${t2.json.taskId}`)
    if (r.json.task && ['done', 'failed', 'stopped'].includes(r.json.task.status)) { final2 = r.json.task; break }
    await sleep(50)
  }
  check('角色任务最终完成且文件内容真实写入、用量已记账', final2?.status === 'done' && existsSync(join(wsDir, 'ok.txt')) && readFileSync(join(wsDir, 'ok.txt'), 'utf8') === 'office-e2e-content' && final2.usage?.prompt > 0, JSON.stringify({ status: final2?.status, err: final2?.error, report: final2?.report, steps: final2?.steps }))
  const del = final2 ? await api(`/api/office/deliverables/${final2.id}?index=0`) : { json: {} }
  check('Outbox 汇报接口可读取真实 Markdown 文件', del.json.ok && String(del.json.content || '').includes('ok.txt 已经写好'))

  const agents = await api('/api/agents')
  check('/api/agents 返回真实数组结构、retry 路由可达', Array.isArray(agents.json) && (await api('/api/agents/nonexistent/retry', 'POST', {})).json.ok === false)

  const sseRes = await fetch(`http://127.0.0.1:${srv.port}/api/office/events?token=${MASTER}`)
  const sseReader = sseRes.body?.getReader()
  const firstFrame = await sseReader?.read()
  check('Office SSE 事件流可连接并首帧返回快照', sseRes.status === 200 && !!firstFrame?.value && new TextDecoder().decode(firstFrame.value).includes('snapshot'))
  await sseReader?.cancel()
} catch (e) {
  fail++
  console.error('[UNCAUGHT]', e)
} finally {
  try { await srv?.close() } catch { /* ignore */ }
  upstream.closeAllConnections?.()
  await new Promise((r) => upstream.close(r))
  try { rmSync(rootA, { recursive: true, force: true }) } catch { /* ignore */ }
  console.log(`\n=== Office 测试结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}
