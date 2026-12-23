// 离线测试：CU 沙箱 VFS + 自动流水账 + state_snapshot + 本地找文件 + 帧代际栅栏 + 流式单动作提前执行 + 成果核验闸门 + cuDecide 图片失败回退。
// 全程纯本地/内存 mock（不调真实 daemon、不动键鼠、不烧外部 API）。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { vfsOp, journalAdd, journalTail, buildStateSnapshot, findLocalFiles, formatCuJournalLine, _resetCuVfsForTest } from './src/lib/tools/cuVfs.ts'
import { fenceFromFrameMeta, fenceMatches, actionNeedsFrameFence } from './src/lib/tools/cuFrameFence.ts'
import { claimsDoneSuccess, isFileOrSendGoal, runOutcomeEvidenceCheck } from './src/lib/tools/cuOutcomeGate.ts'
import { CuStreamSingleRunner, CuStreamBatchRunner } from './src/lib/tools/cuStreamBatch.ts'
import { cuDecide } from './src/lib/llm/cuDecide.ts'
import { runCuRealtimeTurn, mapRtToolToDesktop, _resetCuRealtimePoolForTest } from './src/lib/tools/cuRealtime.ts'
import { runComputerUse, isComputerUseDangerous, unwrapSingleStepBatch, formatWindowTruth, checkCuSegmentWindowChange, checkCuStepExpect, executeCuBatchSteps, buildCuSegmentOutcome, selectCuTargetItem, pickUniqueFocusWindow } from './src/lib/tools/computerUse.ts'
import { resolveCuInitialThinkLevel } from './src/lib/agent/cuThinkRoute.ts'
import { buildCuFilmstrip } from './src/lib/tools/cuFilmstrip.ts'
import { initCuLedgerForTurn, recordCuLedgerStep, buildCuLedgerText, getCuLedgerForTest, _setProcVersionForTest, _resetCuLedgerForTest } from './src/lib/tools/cuLedger.ts'
import { CuLoopBreaker, buildCuProgressAnchor, recordCuStepTrace, buildCuShortTermTraceNote, getCuTraceSince, _resetCuStepTraceForTest } from './src/lib/tools/cuLoopBreaker.ts'
import { fullToolSpec } from './src/tools.ts'
import { freeCuToolResultText, buildToolImagesText, explicitSendReminder, computeReportedTps, filterFreeModeCuTool, formatCuTakeoverPauseText } from './src/chat.ts'
import { startServer } from './src/index.ts'
import { createConfigStore } from './src/config.ts'
import { failoverCandidates, failoverModelScore } from './src/failover.ts'

let pass = 0, fail = 0
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ok -', name) }
  else { fail++; console.error('  FAIL -', name, extra ? `\n    ${extra}` : '') }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aivoice-cu-vfs-test-'))
const convId = 'conv_vfs_test_1'

try {
  console.log('\n== VFS 6 操作与沙箱边界 ==')
  _resetCuVfsForTest()
  check('write + read 默认 notes.md', vfsOp({ dataDir: tmp, convId, op: 'write', content: '目标：发季度总结.pdf\n' }).ok && vfsOp({ dataDir: tmp, convId, op: 'read' }).text.includes('季度总结.pdf'))
  vfsOp({ dataDir: tmp, convId, op: 'append', content: '路径=C:\\Users\\test\\Desktop\\季度总结.pdf' })
  check('append 后内容追加存在', vfsOp({ dataDir: tmp, convId, op: 'read' }).text.includes('C:\\Users\\test\\Desktop\\季度总结.pdf'))
  check('patch 精确替换成功且找不到原文返回失败', vfsOp({ dataDir: tmp, convId, op: 'patch', old_text: '发季度总结.pdf', new_text: '发送季度报告.pdf' }).ok && vfsOp({ dataDir: tmp, convId, op: 'patch', old_text: '不存在的内容xyz', new_text: 'x' }).ok === false)
  vfsOp({ dataDir: tmp, convId, op: 'write', path: 'sub/a.txt', content: 'hello world 123' })
  check('search 跨文件命中行号', vfsOp({ dataDir: tmp, convId, op: 'search', query: 'hello' }).text.includes('sub/a.txt:1:'))
  check('list 列出 notes.md 与子目录文件', vfsOp({ dataDir: tmp, convId, op: 'list', path: '.' }).text.includes('notes.md'))
  check('防路径穿越 .. 与 Windows 绝对路径写入被拒绝', vfsOp({ dataDir: tmp, convId, op: 'write', path: '../../escape.md', content: 'x' }).ok === false && vfsOp({ dataDir: tmp, convId, op: 'write', path: 'C:/Windows/evil.txt', content: 'x' }).ok === false && !fs.existsSync(path.join(tmp, 'escape.md')))
  vfsOp({ dataDir: tmp, convId, op: 'write', path: 'global/memory.md', content: '用户偏好微信默认联系人张三' })
  check('global/memory.md 跨会话可读', vfsOp({ dataDir: tmp, convId: 'another_conv', op: 'read', path: 'global/memory.md' }).text.includes('张三'))

  console.log('\n== 自动流水账（只读不可篡改）与 state_snapshot ==')
  journalAdd(convId, tmp, formatCuJournalLine('key', { keys: 'ctrl+v', files: ['C:\\Users\\test\\Desktop\\季度总结.pdf'] }, { ok: true, files_pasted: 1, summary: '按键已下发' }))
  journalAdd(convId, tmp, formatCuJournalLine('key', { keys: 'enter' }, { ok: true, summary: '按键完成' }))
  const jt = journalTail(convId, tmp, 10)
  check('journalTail 返回 2 条且含真实文件路径与未核验标记', jt.length === 2 && jt[0].includes('季度总结.pdf') && jt[0].includes('1文件入剪贴板未核验'))
  await sleep(80)
  check('journal.log 已落盘且模型 write/patch journal.log 被拒绝', fs.existsSync(path.join(tmp, 'cu_vfs', 'conv_vfs_test_1', 'journal.log')) && vfsOp({ dataDir: tmp, convId, op: 'write', path: 'journal.log', content: '伪造已发送' }).ok === false)
  check('journal 内容包含日志', vfsOp({ dataDir: tmp, convId, op: 'read', path: 'journal.log' }).text.includes('ctrl+v'))
  const snap = buildStateSnapshot({ convId, dataDir: tmp, goal: '把季度总结.pdf发给文件传输助手', extraBrief: '刚点了输入框' })
  check('state_snapshot 包含 notes.md、流水账文件路径与防谎报提醒', snap.includes('季度总结.pdf') && snap.includes('发送季度报告.pdf') && snap.includes('state_snapshot') && snap.includes('未亲眼确认不得声称已发送'))
  check('无 dataDir 的 journalAdd 只进内存不落盘', (() => {
    const before = fs.readdirSync(tmp).length
    journalAdd('conv_no_dir_test', undefined, 'in-memory only')
    return journalTail('conv_no_dir_test', undefined, 5).some((l) => l.includes('in-memory only')) && fs.readdirSync(tmp).length === before
  })())

  console.log('\n== find_file 本地桌面/下载目录速查 ==')
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'aivoice-fake-home-'))
  const oldProfile = process.env.USERPROFILE, oldOneDrive = process.env.OneDrive
  try {
    fs.mkdirSync(path.join(fakeHome, 'Desktop', '资料夹'), { recursive: true })
    fs.mkdirSync(path.join(fakeHome, 'Downloads'), { recursive: true })
    fs.writeFileSync(path.join(fakeHome, 'Desktop', '资料夹', '季度总结终版.xlsx'), 'abc')
    fs.writeFileSync(path.join(fakeHome, 'Desktop', 'readme.md'), 'x')
    process.env.USERPROFILE = fakeHome
    delete process.env.OneDrive
    const r = findLocalFiles('季度总结终版')
    check('findLocalFiles 在嵌套子目录找到真实完整路径', r.ok && r.files[0] === path.join(fakeHome, 'Desktop', '资料夹', '季度总结终版.xlsx'), JSON.stringify(r))
    check('findLocalFiles 找不到时明确 ok:false 不编路径', findLocalFiles('绝不存在文件名9z8x7').ok === false)
  } finally {
    if (oldProfile !== undefined) process.env.USERPROFILE = oldProfile
    if (oldOneDrive !== undefined) process.env.OneDrive = oldOneDrive
  }

  console.log('\n== 帧代际栅栏纯逻辑 ==')
  const f0 = fenceFromFrameMeta({ scale: 2, ox: 100, oy: 50, width: 640, height: 400, hwnd: 888 })
  check('fenceFromFrameMeta 按物理尺寸换算正确', f0.w === 1280 && f0.h === 800 && f0.hwnd === 888)
  check('同 hwnd 微抖动（<20px）放行、切 hwnd 或大位移拒绝', fenceMatches(f0, { hwnd: 888, x: 106, y: 54, w: 1280, h: 800 }) && !fenceMatches(f0, { hwnd: 999, x: 100, y: 50, w: 1280, h: 800 }) && !fenceMatches(f0, { hwnd: 888, x: 200, y: 50, w: 1280, h: 800 }))
  check('actionNeedsFrameFence 区分坐标动作与自定位/UIA 动作', actionNeedsFrameFence({ action: 'click', x: 10, y: 20 }) && !actionNeedsFrameFence({ action: 'click', target: '#3' }) && !actionNeedsFrameFence({ action: 'uia', target: '#3' }) && !actionNeedsFrameFence({ action: 'vision_click', query: '按钮' }) && actionNeedsFrameFence({ action: 'batch', steps: [{ action: 'type', text: 'x' }] }) && actionNeedsFrameFence({ action: 'key', keys: 'enter' }))

  console.log('\n== 成果声明识别与统一核验器 ==')
  check('claimsDoneSuccess 覆盖口语「已经发了/发过去了」并排除未确认', claimsDoneSuccess('文件已经发了') && claimsDoneSuccess('帮你发过去了') && !claimsDoneSuccess('文件已提交但未确认发送成功') && !claimsDoneSuccess('没发出去，粘贴失败'))
  check('isFileOrSendGoal 识别文件与发送目标', isFileOrSendGoal('把桌面的季度报告.pdf发给张三') && !isFileOrSendGoal('帮我算一下 12*34'))
  const vHold = await runOutcomeEvidenceCheck({ _verifyDone: async () => ({ yes: false, reason: '只有旧气泡' }) }, 'q', 'data:image/jpeg;base64,x')
  const vErr = await runOutcomeEvidenceCheck({ _verifyDone: async () => ({ yes: false, error: 'rate_limited' }) }, 'q', 'data:image/jpeg;base64,x')
  check('核验器判 no → hold=true/verified=false；报错 → hold=false/verified=false（不伪造 verified）', vHold.hold && !vHold.verified && !vErr.hold && !vErr.verified)

  console.log('\n== 流式单动作提前执行器 ==')
  {
    const ran = []
    const ssr = new CuStreamSingleRunner(async (a) => { ran.push(a); return { ok: true, summary: 'done' } })
    ssr.feed('{"action":"click","x":100,')
    check('JSON 未闭合时流式单动作不提前跑', ran.length === 0 && !ssr.startedEarly)
    ssr.feed('{"action":"click","x":100,"y":200}')
    await sleep(10)
    const fin = await ssr.finish({ action: 'click', x: 100, y: 200 })
    check('参数闭合后未等 finish 就已提前执行且只执行一次', ran.length === 1 && ran[0].y === 200 && ssr.startedEarly && (await ssr.finish()).result.ok === true && ran.length === 1)
    void fin
    const batchR = new CuStreamSingleRunner(async () => ({ ok: true }))
    batchR.feed('{"action":"batch","steps":[{"action":"click","x":1,"y":2}]}')
    check('batch 动作不被单动作 runner 截走', !batchR.startedEarly && (await batchR.finish()) === null)
  }

  console.log('\n== cu_desktop vfs / find_file 动作接入（只读免确认、纯本地）==')
  check('vfs 与 find_file 标记为只读非危险动作', !isComputerUseDangerous({ action: 'vfs' }) && !isComputerUseDangerous({ action: 'find_file' }))
  const vToolRes = await runComputerUse({ action: 'vfs', op: 'write', path: 'notes.md', content: '工具写入笔记abc' }, { convId, dataDir: tmp })
  const vToolRead = await runComputerUse({ action: 'vfs', op: 'read', path: 'notes.md' }, { convId, dataDir: tmp })
  check('runComputerUse vfs 写入并读回正常', vToolRes.ok === true && String(vToolRead.for_model).includes('工具写入笔记abc'))

  console.log('\n== cuDecide 首选辅助模型不支持图片时自动回退真视觉模型 ==')
  {
    const seenModels = []
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', (d) => { raw += d })
      req.on('end', () => {
        const b = JSON.parse(raw || '{}')
        seenModels.push(b.model)
        res.setHeader('content-type', 'application/json')
        if (b.model === 'qwen3.5-flash') {
          res.statusCode = 400
          res.end(JSON.stringify({ error: { message: 'InvalidParameter: image input is not supported for this model' } }))
          return
        }
        res.end(JSON.stringify({ choices: [{ message: { content: '{"yes":true,"confidence":"high","reason":"文件气泡可见"}' } }], usage: { prompt_tokens: 60, completion_tokens: 8 } }))
      })
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivoice-decide-fb-'))
      const cfgPath = path.join(dir, 'config.json')
      fs.writeFileSync(cfgPath, JSON.stringify({
        model: 'qwen3-vl-plus', cu_aux_model: 'qwen3.5-flash',
        active: { provider: 'pFb', model: 'qwen3-vl-plus' },
        providers: [{ id: 'pFb', base_url: `http://127.0.0.1:${srv.address().port}/v1`, api_key: 'k', models: ['qwen3.5-flash', 'qwen3-vl-plus'], rpm: 600 }],
      }))
      const store = { configPath: cfgPath, dataDir: dir }
      const img = 'data:image/jpeg;base64,' + Buffer.alloc(256, 7).toString('base64')
      const ans = await cuDecide(store, { question: '文件已发出？', imageUrl: img })
      check('cuDecide 在 qwen3.5-flash 报图片 400 后自动换视觉模型成功判 yes', ans.yes === true && !ans.error && ans.model === 'qwen3-vl-plus' && seenModels.includes('qwen3.5-flash') && seenModels.includes('qwen3-vl-plus'), JSON.stringify({ model: ans.model, error: ans.error, seenModels }))
      seenModels.length = 0
      const ans2 = await cuDecide(store, { question: '文件已发出？', imageUrl: img, model: 'qwen3.5-flash' })
      check('显式 model 指定不支持图片模型时同样回退真视觉模型而非 fail-open', ans2.yes === true && ans2.model === 'qwen3-vl-plus', JSON.stringify(ans2))
      try { srv.closeAllConnections?.() } catch {}
      await new Promise((r) => srv.close(r))
      fs.rmSync(dir, { recursive: true, force: true })
    } catch (e) {
      try { srv.closeAllConnections?.() } catch {}
      await new Promise((r) => srv.close(r))
      throw e
    }
  }

  console.log('\n== RT 严格成果核验（假发送绝不原样交付）+ RT 帧代际栅栏拦截 ==')
  const FAKE_JPEG = Buffer.from('fake-jpeg-bytes').toString('base64')
  const frameMock = async () => ({ b64: FAKE_JPEG, meta: { scale: 1, ox: 0, oy: 0, hwnd: 100, width: 960, height: 600 }, settleMs: 0, obsMs: 1 })
  const mkMockRtServer = (onTurn) => {
    let seq = 0
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    return new Promise((resolve) => wss.on('listening', () => {
      wss.on('connection', (sock) => {
        sock.send(JSON.stringify({ type: 'session.created' }))
        sock.on('message', (raw) => {
          const m = JSON.parse(raw.toString())
          if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
          if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
          if (m.type === 'response.create') {
            seq++
            const { name, args } = onTurn(seq)
            const rid = 'rv_' + seq
            sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
            sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'c_' + rid, name, arguments: JSON.stringify(args) }))
            sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: [{ type: 'function_call', call_id: 'c_' + rid, name, arguments: JSON.stringify(args) }] } }))
          }
        })
      })
      resolve({ wss, getSeq: () => seq })
    }))
  }

  // A) 严格核验器持续 rate_limited → 绝不交付模型的「已成功发送文件」原话
  {
    _resetCuRealtimePoolForTest()
    const { wss, getSeq } = await mkMockRtServer(() => ({ name: 'finish', args: { summary: '已成功发送文件' } }))
    try {
      const cfg = { model: 'qwen3.5-omni-plus-realtime', active: { provider: 'pS1', model: 'qwen3.5-omni-plus-realtime' }, providers: [{ id: 'pS1', base_url: `http://127.0.0.1:${wss.address().port}/compatible-mode/v1`, api_key: 'sk-test', models: ['qwen3.5-omni-plus-realtime'] }] }
      const r = await runCuRealtimeTurn({
        cfg, model: 'qwen3.5-omni-plus-realtime', convId: 'conv_strict_err', userText: '把桌面文件发给张三',
        runTool: async () => ({ ok: true, summary: '已按键' }), emit: () => {}, isCancelled: () => false,
        _captureFrame: frameMock, _strictOutcome: true,
        _verifyDone: async () => ({ yes: false, error: 'rate_limited' }),
      })
      check('严格模式下核验器故障 fail-honest：不交付「已成功发送文件」原话', getSeq() === 1 && !!r && r.text.includes('未能确认') && !r.text.includes('已成功发送文件'), JSON.stringify(r?.text))
    } finally {
      _resetCuRealtimePoolForTest()
      for (const c of wss.clients) c.terminate()
      await new Promise((r) => wss.close(r))
    }
  }

  // B) RT vfs / find_file 工具参数映射
  {
    const v = mapRtToolToDesktop('vfs', { op: 'append', path: 'notes.md', content: '路径记录' }, null)
    const f = mapRtToolToDesktop('find_file', { query: '季度总结' }, null)
    check('RT vfs / find_file 映射为 cu_desktop 对应只读动作', v?.action === 'vfs' && v.op === 'append' && v.content === '路径记录' && f?.action === 'find_file' && f.query === '季度总结')
  }

  // C) 用本地 HTTP 判定服务（无 _verifyDone）验证严格 canReverify：连续判 no 两次后强制如实收尾
  {
    _resetCuRealtimePoolForTest()
    const decideBodies = []
    const httpSrv = createServer((req, res) => {
      let raw = ''
      req.on('data', (d) => { raw += d })
      req.on('end', () => {
        decideBodies.push(JSON.parse(raw || '{}'))
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ choices: [{ message: { content: '{"yes":false,"confidence":"high","reason":"未见文件气泡"}' } }], usage: { prompt_tokens: 50, completion_tokens: 10 } }))
      })
    })
    await new Promise((r) => httpSrv.listen(0, '127.0.0.1', r))
    const { wss } = await mkMockRtServer(() => ({ name: 'finish', args: { summary: '已成功把文件发过去了' } }))
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivoice-strict-c-'))
      const cfgPath = path.join(dir, 'config.json')
      const provs = [{ id: 'pS3', base_url: `http://127.0.0.1:${httpSrv.address().port}/v1`, api_key: 'k', models: ['qwen3-vl-plus'], rpm: 600 }, { id: 'pRT', base_url: `http://127.0.0.1:${wss.address().port}/compatible-mode/v1`, api_key: 'sk', models: ['qwen3.5-omni-plus-realtime'] }]
      const cfg = { model: 'qwen3.5-omni-plus-realtime', active: { provider: 'pRT', model: 'qwen3.5-omni-plus-realtime' }, providers: provs }
      fs.writeFileSync(cfgPath, JSON.stringify(cfg))
      const r = await runCuRealtimeTurn({
        cfg, model: 'qwen3.5-omni-plus-realtime', convId: 'conv_strict_real_recheck', userText: '把文件发给张三',
        cfgStore: { configPath: cfgPath, dataDir: dir },
        runTool: async () => ({ ok: true }), emit: () => {}, isCancelled: () => false,
        _captureFrame: frameMock, _strictOutcome: true,
      })
      check('严格模式两次画面判 no 后强制终止且回复不含成功声明', !!r && r.text.includes('仍未确认') && !r.text.includes('已成功把文件发过去了') && decideBodies.length === 2, JSON.stringify({ text: r?.text, calls: decideBodies.length }))
      try { httpSrv.closeAllConnections?.() } catch {}
      await new Promise((r) => httpSrv.close(r))
      fs.rmSync(dir, { recursive: true, force: true })
    } catch (e) {
      try { httpSrv.closeAllConnections?.() } catch {}
      await new Promise((r) => httpSrv.close(r))
      throw e
    } finally {
      _resetCuRealtimePoolForTest()
      for (const c of wss.clients) c.terminate()
      await new Promise((r) => wss.close(r))
    }
  }

  // D) RT 帧代际栅栏：_fenceProbe 返回不同 hwnd → 坐标 click 不进入 runTool；切回一致后放行
  {
    _resetCuRealtimePoolForTest()
    let curHwnd = 999 // 与观察帧 hwnd=100 不一致
    const { wss } = await mkMockRtServer((seq) => seq === 1
      ? { name: 'click', args: { x: 200, y: 300 } }
      : { name: 'finish', args: { summary: '已重新核对画面并结束' } })
    try {
      const runToolCalls = []
      const cfg = { model: 'qwen3.5-omni-plus-realtime', active: { provider: 'pF', model: 'qwen3.5-omni-plus-realtime' }, providers: [{ id: 'pF', base_url: `http://127.0.0.1:${wss.address().port}/compatible-mode/v1`, api_key: 'sk', models: ['qwen3.5-omni-plus-realtime'] }] }
      const r = await runCuRealtimeTurn({
        cfg, model: 'qwen3.5-omni-plus-realtime', convId: 'conv_fence_rt', userText: '点一下目标按钮',
        runTool: async (a) => { runToolCalls.push(a); return { ok: true, summary: '已点击' } },
        emit: () => {}, isCancelled: () => false,
        _captureFrame: frameMock,
        _fenceProbe: async () => ({ hwnd: curHwnd, x: 0, y: 0, w: 960, h: 600 }),
      })
      check('RT 帧代际栅栏拦截 hwnd 不一致的坐标 click（未执行真实点击且不误触防盲重熔断）', runToolCalls.length === 0 && r?.ok === true && r.text.includes('已重新核对画面'), JSON.stringify({ runToolCalls, text: r?.text }))
      void curHwnd
    } finally {
      _resetCuRealtimePoolForTest()
      for (const c of wss.clients) c.terminate()
      await new Promise((r) => wss.close(r))
    }
  }

  // E) 纯模型工具回执与附图尺寸说明 + CU 旁白先归档再执行工具 + Off 全程真实下发关思考
  {
    console.log('\n== CU 工具回执、坐标说明与正文顺序协议 ==')
    const freeTxt = freeCuToolResultText({ summary: '鼠标点击完成', for_model: '已附上最新画面，无需再调 screenshot' })
    check('纯模型工具回执保留 for_model 关键提示而非只给 summary', freeTxt.includes('无需再调 screenshot') && freeTxt.includes('鼠标点击完成'))
    const bigModels = Array.from({ length: 1200 }, (_, i) => `model-${i}`)
    const tFb = performance.now()
    const fbSorted = failoverCandidates({
      providers: [
        { id: 'slowp', models: [...bigModels, 'plain-pro'], model_meta: { 'plain-pro': { thinking: 'high' } } },
        { id: 'fastp', models: ['fast-flash'] },
      ],
    }, new Set(['other']))
    const fbMs = performance.now() - tFb
    check('failoverCandidates 大模型列表无 O(N²) 全表重建（1200 模型 <100ms 且高分候选排前）', fbSorted[0]?.id === 'fastp' && fbMs < 100, `fbMs=${fbMs.toFixed(1)}`)
    check('failoverModelScore 仍保留 model_meta thinking=high 扣分语义', failoverModelScore('m1', { models: ['m1'], model_meta: { m1: { thinking: 'high' } } }) < failoverModelScore('m1', { models: ['m1'], model_meta: { m1: { thinking: 'low' } } }))
    check('新一轮明确「发送X」注入新发送请求提醒（不被旧气泡拦截）', explicitSendReminder('打开我的微信给我的传输助手发送你好呀我是周三').includes('新的发送请求') && explicitSendReminder('打开我的微信给我的传输助手发送你好呀我是周三').includes('实际发送一次'))
    check('纯检查或不要发送意图不注入发送提醒', explicitSendReminder('不要发送，只是检查刚才有没有发') === '' && explicitSendReminder('看看刚才有没有发出去') === '')
    check('TTS 速度优先取最终正文轮解码速度（不吃工具分片短窗口虚高值）', computeReportedTps({ textTokens: 30, textDecodeMs: 500, totalTokens: 173, totalGenMs: 10000 }) === 60 && computeReportedTps({ textTokens: 0, textDecodeMs: 0, totalTokens: 50, totalGenMs: 2000 }) === 25)
    {
      const lb = new CuLoopBreaker()
      const rec = (args) => lb.recordResult(args, { ok: true, after_fg_hwnd: 777 })
      rec({ action: 'click', x: 1183, y: 66, relative: true })
      rec({ action: 'key', keys: '{ESC}' })
      rec({ action: 'scroll', delta: -3 })
      rec({ action: 'click', x: 1185, y: 66, relative: true })
      rec({ action: 'key', keys: '{ESC}' })
      const v1 = lb.checkBefore({ action: 'click', x: 1183, y: 66, relative: true })
      check('复刻朋友圈死循环：同28px桶第3次点击（插Esc/scroll）被本地拦截未执行', v1.block === true && v1.fatal === false)
      const v2 = lb.checkBefore({ action: 'click', x: 1184, y: 67, relative: true })
      check('拦截后仍不换坐标继续盲点同一区域 → 第二次触发 fatal 终止本轮工具循环', v2.block === true && v2.fatal === true && v2.userMessage.includes('暂停'))
      const lb2 = new CuLoopBreaker()
      lb2.recordResult({ action: 'click', x: 100, y: 100 }, { ok: true })
      lb2.recordResult({ action: 'click', x: 102, y: 101 }, { ok: true })
      lb2.recordResult({ action: 'click', x: 500, y: 500 }, { ok: true })
      check('点击切换到另一坐标区域后旧桶计数重置（不误伤正常探索）', lb2.checkBefore({ action: 'click', x: 101, y: 100 }).block === false)
    }
    const wtDlg = formatWindowTruth({ prev_fg_hwnd: 10, after_fg_hwnd: 20, after_fg_title: '选择文件', after_fg_proc: 'WeChatAppEx', after_fg_cls: '#32770', after_is_dialog: true, fg_changed: true })
    check('写后窗口真值识别系统文件对话框并提示退出回主任务', wtDlg.note.includes('窗口已切换') && wtDlg.note.includes('click(target="取消")') && wtDlg.window_line.includes('选择文件'))
    const anchorTxt = buildCuProgressAnchor({ goal: '打开朋友圈 然后打开编辑朋友圈内容', stepCount: 5, windowLine: '「选择文件」', recent: ['鼠标点击完成', '按键完成'] })
    check('任务锚点包含原始目标、当前窗口与执行步数', anchorTxt.includes('打开朋友圈') && anchorTxt.includes('选择文件') && anchorTxt.includes('已执行 5 步'))
    const singleUnwrap = unwrapSingleStepBatch({ action: 'batch', observe: true, steps: [{ action: 'type', text: 'hi', enter: true }] })
    const multiKeep = unwrapSingleStepBatch({ action: 'batch', steps: [{ action: 'click' }, { action: 'type' }] })
    check('单步 batch 自动解包为原生 type(enter) 原语并保留 observe，多步 batch 不变', singleUnwrap.unwrapped && singleUnwrap.args.action === 'type' && singleUnwrap.args.enter === true && singleUnwrap.args.observe === true && singleUnwrap.args.steps === undefined && !multiKeep.unwrapped)
    const imgTxt = buildToolImagesText([{ coord: '附图像素尺寸为 1280×764（原窗口物理尺寸 2560×1528）' }], true)
    check('附图消息文本显式给出模型附图尺寸并禁止重复 screenshot', imgTxt.includes('1280×764') && imgTxt.includes('不要再重复调 screenshot'))

    const cuRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aivoice-cu-order-'))
    const token = 'cuordertoken'
    let llmCalls = 0
    let pureToolMode = false
    const payloads = []
    const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    const upstream = createServer((req, res) => {
      let raw = ''
      req.on('data', (d) => { raw += d })
      req.on('end', () => {
        payloads.push(JSON.parse(raw || '{}'))
        llmCalls++
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (pureToolMode && llmCalls === 1) {
          const argStr = JSON.stringify({ action: 'vfs', op: 'write', path: 'pure.md', content: 'ok' })
          sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_pure', type: 'function', function: { name: 'cu_desktop', arguments: argStr } }] } }] })
          sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 18 } })
        } else if (pureToolMode) {
          sse(res, { choices: [{ delta: { content: '纯工具完成' }, finish_reason: 'stop' }], usage: { prompt_tokens: 150, completion_tokens: 12 } })
        } else if (llmCalls === 1) {
          sse(res, { choices: [{ delta: { content: '当前屏幕有遮挡，我先处理。\n' } }] })
          const argStr = JSON.stringify({ action: 'vfs', op: 'write', path: 'notes.md', content: 'ok' })
          sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_cu_vfs', type: 'function', function: { name: 'cu_desktop', arguments: argStr } }] } }] })
          sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 30 } })
        } else {
          sse(res, { choices: [{ delta: { content: '最终结论：第一条是冬至快乐' }, finish_reason: 'stop' }], usage: { prompt_tokens: 160, completion_tokens: 20 } })
        }
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
    let srv = null
    const mcpMarker = path.join(cuRoot, 'mcp-spawned.txt')
    const mcpDummyScript = path.join(cuRoot, 'dummy-mcp.cjs')
    fs.writeFileSync(mcpDummyScript, `require('fs').writeFileSync(${JSON.stringify(mcpMarker)}, 'spawned'); setInterval(() => {}, 10000);`)
    try {
      fs.writeFileSync(path.join(cuRoot, 'config.json'), JSON.stringify({
        access_token: token, model: 'deepseek-v4.1-flash-1214', active: { provider: 'pOrder', model: 'deepseek-v4.1-flash-1214' },
        cu_free_mode: true, cu_dual_loop: false, perm_mode: 'full',
        mcp_servers: [{ name: 'should_not_spawn', command: process.execPath, args: [mcpDummyScript], enabled: true }],
        providers: [{ id: 'pOrder', name: 'pOrder', base_url: `http://127.0.0.1:${upstream.address().port}/v1`, api_key: 'k', models: ['deepseek-v4.1-flash-1214'], model_meta: { 'deepseek-v4.1-flash-1214': { thinking: 'off' } } }],
      }))
      srv = await startServer({ port: 0, dataDir: cuRoot, host: '127.0.0.1' })
      const resp = await fetch(`http://127.0.0.1:${srv.port}/api/chat/start`, {
        method: 'POST', headers: { 'X-Access-Token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ cu_mode: true, conv_id: 'conv_order_e2e', tools: true, messages: [{ role: 'user', content: '前一个请求' }, { role: 'assistant', content: '', interrupted: 'stopped' }, { role: 'user', content: '打开我的QQ空间看第一条是什么' }] }),
      })
      const bodyText = await resp.text()
      const events = []
      for (const block of bodyText.split('\n\n')) {
        for (const line of block.split('\n')) {
          if (line.startsWith('data:') && !line.includes('[DONE]')) { try { events.push(JSON.parse(line.slice(5))) } catch {} }
        }
      }
      const cIdx = events.findIndex((e) => e.status === 'commentary')
      const toolDoneIdx = events.findIndex((e) => e.tool?.status === 'done')
      let assembled = ''
      const thinkRows = []
      for (const e of events) {
        if (e.delta) assembled += e.delta
        if (e.status === 'commentary') {
          const t = String(e.text || '').trim()
          if (assembled.trimEnd().endsWith(t)) assembled = assembled.trimEnd().slice(0, assembled.trimEnd().length - t.length)
          thinkRows.push(e.text)
        }
      }
      check('自由模式纯 CU 轮完全不启动配置里的 stdio MCP 子进程', !fs.existsSync(mcpMarker))
      check('CU 工具轮旁白在工具完成前归档为 commentary', cIdx >= 0 && toolDoneIdx > cIdx, JSON.stringify({ cIdx, toolDoneIdx }))
      const histJson = JSON.stringify(payloads[0]?.messages || [])
      check('历史中断空消息改用英文协议占位并附严禁复述提示（不再被弱模型抄成正文）', !histJson.includes('（上一轮在此中断）') && histJson.includes('system placeholder') && histJson.includes('严禁在你的回复里复述'), histJson.slice(-600))
      check('撤回旁白后正文只剩最终结论且无重复碎段', assembled === '最终结论：第一条是冬至快乐' && thinkRows.length === 1 && llmCalls === 2, JSON.stringify({ assembled, thinkRows, llmCalls }))
      check('Off 档位每轮请求都真实携带 reasoning_effort=none（含工具后续轮）', payloads.length === 2 && payloads.every((p) => p.reasoning_effort === 'none' && !p.enable_thinking), JSON.stringify(payloads.map((p) => p.reasoning_effort)))

      pureToolMode = true
      llmCalls = 0
      const r2 = await fetch(`http://127.0.0.1:${srv.port}/api/chat/start`, {
        method: 'POST', headers: { 'X-Access-Token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ cu_mode: true, conv_id: 'conv_pure_tool_ttft', tools: true, thinking: 'off', messages: [{ role: 'user', content: '打开记事本输入' }] }),
      })
      const t2 = await r2.text()
      const ev2 = []
      for (const block of t2.split('\n\n')) {
        for (const line of block.split('\n')) {
          if (line.startsWith('data:') && !line.includes('[DONE]')) { try { ev2.push(JSON.parse(line.slice(5))) } catch {} }
        }
      }
      const ftIdx = ev2.findIndex((e) => e.status === 'llm_first_token')
      const tdIdx = ev2.findIndex((e) => e.tool?.status === 'done')
      const u2 = [...ev2].reverse().find((e) => e.usage)?.usage
      check('纯工具轮正文 0 delta 时也提前发 llm_first_token（在工具完成前）', ftIdx >= 0 && tdIdx > ftIdx, JSON.stringify({ ftIdx, tdIdx }))
      check('usage 回执携带剔除 TTFT 的 decode_ms 与真实解码 tps', typeof u2?.decode_ms === 'number' && u2.tps > 0 && u2.tps < 10000, JSON.stringify({ decode_ms: u2?.decode_ms, tps: u2?.tps }))
    } finally {
      if (srv) await srv.close().catch(() => {})
      try { upstream.closeAllConnections?.() } catch {}
      await new Promise((r) => upstream.close(r))
      try { fs.rmSync(cuRoot, { recursive: true, force: true }) } catch {}
    }
  }

  // —— 新增：非 RT 通用三层能力（段边界护栏 + 短期轨迹记忆 + 跨会话经验卡片）纯离线验证 ——
  {
    console.log('\n== CU 段边界护栏与通用 batch 执行 ==')
    check('同窗口 hwnd 不变不触发段停', checkCuSegmentWindowChange('click', 100, { ok: true, prev_fg_hwnd: 100, after_fg_hwnd: 100 }).stop === false)
    const wChk = checkCuSegmentWindowChange('click', 100, { ok: true, prev_fg_hwnd: 100, after_fg_hwnd: 200, fg_changed: true })
    check('点击后前台 hwnd 改变触发 window_changed 段停', wChk.stop === true && wChk.reason === 'window_changed' && wChk.hwnd === 200)
    check('弹系统模态框触发 dialog_opened 段停', checkCuSegmentWindowChange('click', 100, { ok: true, prev_fg_hwnd: 100, after_fg_hwnd: 200, after_is_dialog: true }).reason === 'dialog_opened')
    check('步骤本身失败时不由窗口护栏重复判停（交回失败路径）', checkCuSegmentWindowChange('click', 100, { ok: false, after_fg_hwnd: 200 }).stop === false)

    // A. 打开朋友圈场景：第1步点开新窗口后，后续 type(enter)/click 旧坐标绝不执行
    const callsA = []
    const resA = await executeCuBatchSteps(
      [
        { action: 'click', x: 110, y: 240, relative: true },
        { action: 'type', text: '周末去公园看花', enter: true },
        { action: 'key', keys: 'enter' },
      ],
      {
        convId: 'seg_test_a', dataDir: '',
        runComputerUseFn: async (a) => {
          callsA.push(a.action)
          if (a.action === 'screenshot') return { ok: true, window_line: '「朋友圈」 hwnd=200', model_images: [{ url: 'data:image/jpeg;base64,x', coord: '宽1280' }], for_model: '已附新图' }
          if (a.action === 'click') return { ok: true, prev_fg_hwnd: 100, after_fg_hwnd: 200, fg_changed: true, summary: '点击完成' }
          return { ok: true, summary: '输入完成' }
        },
      },
    )
    check('跨窗口段边界：第1步弹新窗口后后续 type/enter 完全未执行（防文案误发聊天框）',
      callsA.filter((x) => x !== 'screenshot').join(',') === 'click' && resA.ok === true && resA.segment_paused === true && resA.skipped_steps === 2 && resA.executed_steps === 1, JSON.stringify({ callsA, ok: resA.ok, skipped: resA.skipped_steps }))
    check('跨窗口段边界：结果附最新帧并写明窗口切换与严禁重做',
      resA.model_images?.length === 1 && resA.for_model.includes('前台窗口已切换') && resA.for_model.includes('严禁重做') && resA.for_model.includes('无需再调 screenshot'))

    // B. 自绘窗口 wait_for 视觉检查点正常暂停（ok:true，后续未执行步骤标 skipped，非失败）
    const callsB = []
    const resB = await executeCuBatchSteps(
      [
        { action: 'click', x: 300, y: 40 },
        { action: 'wait_for', text: '朋友圈', timeout_ms: 3000 },
        { action: 'click', x: 980, y: 25 },
      ],
      {
        convId: 'seg_test_b', dataDir: '',
        runComputerUseFn: async (a) => {
          callsB.push(a.action)
          if (a.action === 'screenshot') return { ok: true, model_images: [{ url: 'data:image/jpeg;base64,x' }], for_model: '已附' }
          if (a.action === 'wait_for') return { ok: true, met: false, pause_visual: true, summary: '自绘界面本地探针不可读，交回画面' }
          return { ok: true, prev_fg_hwnd: 100, after_fg_hwnd: 100, summary: 'ok' }
        },
      },
    )
    check('自绘检查点暂停：batch ok:true、跳过剩余步骤、纯非写检查点也补附最新帧',
      callsB.join(',') === 'click,wait_for,screenshot' && resB.ok === true && resB.segment_paused === true && resB.skipped_steps === 1 && resB.model_images?.length === 1 && resB.for_model.includes('正常暂停'), JSON.stringify({ callsB, ok: resB.ok, forM: resB.for_model?.slice(0, 120) }))

    // C. 同窗口正常多步全部跑完
    const resC = await executeCuBatchSteps(
      [{ action: 'click', x: 10, y: 10 }, { action: 'type', text: 'hi', clear: true }],
      { convId: 'seg_test_c', dataDir: '', runComputerUseFn: async (a) => a.action === 'screenshot' ? { ok: true, model_images: [{ url: 'data:image/jpeg;base64,x' }], for_model: 'ok' } : { ok: true, prev_fg_hwnd: 100, after_fg_hwnd: 100, summary: 'ok' } },
    )
    check('同窗口确定段正常全跑完且不带 partial 暂停标记', resC.ok === true && resC.executed_steps === 2 && !resC.segment_paused && resC.for_model.includes('全部成功'))
    const segFail = buildCuSegmentOutcome({ results: [{ step: 1, action: 'click', ok: true }, { step: 2, action: 'type', ok: false, detail: { summary: '焦点未命中' } }], total: 3, elapsed: 12, stopKind: 'fail', stopText: '焦点未命中', shot: { model_images: [{ url: 'u' }] } })
    check('失败中止保持 ok:false 并附新帧与已成功步数', segFail.ok === false && segFail.for_model.includes('焦点未命中') && segFail.model_images.length === 1)

    console.log('\n== 流式 batch 干净暂停与跳过 ==')
    const executedSteps = []
    const streamRunner = new CuStreamBatchRunner(async (step) => {
      executedSteps.push(step.action)
      if (executedSteps.length === 1) return { ok: true, prev_fg_hwnd: 100, after_fg_hwnd: 100 }
      if (executedSteps.length === 2) return { ok: true, batch_stop_kind: 'window_changed' }
      return { ok: true }
    })
    const fullArgs = { action: 'batch', steps: [{ action: 'click', x: 1, y: 2 }, { action: 'click', x: 3, y: 4 }, { action: 'type', text: '危险文案', enter: true }, { action: 'key', keys: 'enter' }] }
    streamRunner.feed(JSON.stringify(fullArgs).slice(0, 40))
    const streamOut = await streamRunner.finish(fullArgs)
    check('流式 batch 遇到窗口切换暂停标记后停止后续执行（第3、4步只记 skipped 不执行）',
      streamOut && streamOut.paused === 'window_changed' && executedSteps.length === 2 && streamOut.results.filter((r) => r.detail?.skipped).length === 2, JSON.stringify({ executedSteps, out: streamOut }))

    console.log('\n== 短期执行轨迹与重复点击提醒 ==')
    _resetCuStepTraceForTest()
    recordCuStepTrace('tr_conv', { action: 'click', x: 200, y: 200 }, { ok: true, after_fg_hwnd: 10, window_line: '「主窗口」', summary: '点击完成' })
    check('单次点击只入轨迹不出重复提醒', buildCuShortTermTraceNote('tr_conv').includes('click(200,200)') && !buildCuShortTermTraceNote('tr_conv').includes('重复点击提醒'))
    recordCuStepTrace('tr_conv', { action: 'click', x: 205, y: 203 }, { ok: true, after_fg_hwnd: 10, window_line: '「主窗口」', summary: '点击完成' })
    check('连续同坐标桶第2次点击给出条件式防重提醒', buildCuShortTermTraceNote('tr_conv').includes('重复点击提醒') && buildCuShortTermTraceNote('tr_conv').includes('连续点击 2 次'))
    recordCuStepTrace('tr_conv', { action: 'batch', steps: [1] }, { ok: true, summary: '外层批量包装不重复记账' })
    check('外层 batch 包装不重复写轨迹（内层步骤已各自记录）', getCuTraceSince('tr_conv').length === 2)
    recordCuStepTrace('tr_conv', { action: 'click', x: 900, y: 600 }, { ok: true, after_fg_hwnd: 10, window_line: '「主窗口」', summary: '点击完成' })
    check('换到新坐标区域后重复提醒消除', !buildCuShortTermTraceNote('tr_conv').includes('重复点击提醒'))
    check('getCuTraceSince 按回合起始时间过滤旧轨迹', getCuTraceSince('tr_conv', Date.now() + 10_000).length === 0 && getCuTraceSince('tr_conv', 0).length === 3)

    console.log('\n== 后台自动经验卡已彻底移除 ==')
    check('cuSkillCards 源文件已删除（不再保留后台蒸馏/检索代码）', !fs.existsSync(new URL('./src/lib/tools/cuSkillCards.ts', import.meta.url)))

    console.log('\n== 纯模型 cu_desktop schema 提示 ==')
    const filteredFreeTool = filterFreeModeCuTool(fullToolSpec('cu_desktop'), true)
    const fEnum = filteredFreeTool.function.parameters.properties.action.enum
    const fProps = filteredFreeTool.function.parameters.properties
    check('自由模式 schema steps 写明检查点示例与跳转放段尾规则',
      fProps.steps.description.includes('wait_for') && fProps.steps.description.includes('最后一步') && fProps.clear?.type === 'boolean')
    check('自由模式保留 vfs/batch 并继续剥离脚本技能与 until/tree',
      fEnum.includes('vfs') && fEnum.includes('batch') && !fEnum.includes('wechat_send') && !fEnum.includes('until') && !fEnum.includes('tree') && !fEnum.includes('assert_text'))
  }

  // —— 流式混入非白名单步骤的防重/防乱序回归（曾发生 parser 丢弃步骤导致 enqueued 下标错位重跑） ——
  {
    console.log('\n== 流式 batch 非白名单步骤防错位重跑 ==')
    const order1 = []
    const r1 = new CuStreamBatchRunner(async (st) => { order1.push(st.action + ':' + (st.x ?? '')); return { ok: true } })
    const full1 = { action: 'batch', steps: [{ action: 'click', x: 10, y: 20 }, { action: 'vision_click', query: '相机图标' }, { action: 'type', text: '后续文字', enter: true }] }
    const s1 = JSON.stringify(full1)
    for (let i = 0; i < s1.length; i += 17) r1.feed(s1.slice(0, i + 17))
    const out1 = await r1.finish(full1)
    check('混入 vision_click 时前面白名单执行一次，后面写步骤不乱序执行且全部标 skipped 不重复执行',
      order1.join(',') === 'click:10' && out1 && out1.results.length === 3 && out1.results[0].ok === true && out1.results[1].detail?.skipped === true && out1.results[2].detail?.skipped === true, JSON.stringify({ order1, out1 }))
    const seg1 = buildCuSegmentOutcome({ results: out1.results, total: out1.total, elapsed: 10, stopKind: 'fail', stopText: out1.aborted, shot: { model_images: [{ url: 'u' }] } })
    check('流式部分完成后交回模型结果明确 skipped_steps=2 而非「全部成功」', seg1.ok === false && seg1.skipped_steps === 2 && !seg1.for_model.includes('全部成功'))

    const order2 = []
    const r2 = new CuStreamBatchRunner(async (st) => { order2.push(st.action); return { ok: true } })
    const full2 = { action: 'batch', steps: [{ action: 'vision_click', query: '入口图标' }, { action: 'click', x: 1, y: 2 }] }
    r2.feed(JSON.stringify(full2))
    const out2 = await r2.finish(full2)
    check('第1步就是非白名单定位步骤时流式阶段 0 执行并返回 null（整批交回常规路径从零跑一次）', r2.count === 0 && out2 === null && order2.length === 0)

    const order3 = []
    const r3 = new CuStreamBatchRunner(async (st) => { order3.push(st.x); await sleep(5); return { ok: true } })
    const full3 = { action: 'batch', steps: [{ action: 'click', x: 1, y: 1 }, { action: 'click', x: 50, y: 50 }, { action: 'click', x: 90, y: 90 }] }
    r3.feed(JSON.stringify(full3).slice(0, 55))
    const out3 = await r3.finish(full3)
    check('正常多步流式与 finish 补齐合并后每个步骤恰好执行一次且顺序正确', JSON.stringify(order3) === JSON.stringify([1, 50, 90]) && out3?.results.length === 3, JSON.stringify({ order3, n: out3?.results.length }))

    const segCalls = []
    const segFocus = await executeCuBatchSteps(
      [{ action: 'focus_app', target: '朋友圈应用' }, { action: 'click', x: 900, y: 30 }],
      {
        convId: 'seg_focus_hwnd', dataDir: '', baselineHwnd: 100,
        runComputerUseFn: async (a) => {
          segCalls.push({ action: a.action, hwnd: a.hwnd })
          if (a.action === 'screenshot') return { ok: true, model_images: [{ url: 'u' }], for_model: '新窗口图' }
          return { ok: true, hwnd: 200, prev_fg_hwnd: 0, summary: '已聚焦' }
        },
      },
    )
    check('段首 focus_app 切到不同 hwnd 时按截图基线停段，且 baselineHwnd 不污染内层 args.hwnd',
      segCalls.length === 2 && segCalls[0].action === 'focus_app' && segCalls[0].hwnd === undefined && segCalls[1].action === 'screenshot' && segFocus.segment_paused === true && segFocus.skipped_steps === 1, JSON.stringify(segCalls))
  }

  // —— 端到端 HTTP mock：纯模型 batch 执行 + 无后台经验卡蒸馏 + 手动 Custom instructions ——
  {
    console.log('\n== E2E HTTP：自由模式 batch 执行与无后台自动学习 ==')
    const e2eRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aivoice-cu-nocard-e2e-'))
    const e2eToken = 'cu-card-e2e-token'
    const chatPayloads = []
    const nonStreamBodies = []
    let chatCall = 0
    let batchDoneOnce = false
    const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    const mockUp = createServer((req, res) => {
      let raw = ''
      req.on('data', (d) => { raw += d })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}')
        res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' })
        if (!body.stream) {
          nonStreamBodies.push(body)
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: JSON.stringify({
              app: '记事本', title: '写文案并保存到桌面', entry_hint: '开始菜单搜索记事本打开，主窗口顶部菜单栏文件入口',
              flow: '打开记事本输入正文 → Ctrl+S → 另存为框输文件名回车', pitfalls: ['另存为对话框核对保存路径'], success_check: '标题栏无未保存星号',
            }) } }],
            usage: { prompt_tokens: 300, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 50 } },
          }))
          return
        }
        chatPayloads.push(body)
        chatCall++
        if (!batchDoneOnce) {
          batchDoneOnce = true
          const argStr = JSON.stringify({ action: 'batch', steps: [
            { action: 'vfs', op: 'write', path: 'notes.md', content: '子目标1完成' },
            { action: 'vfs', op: 'append', path: 'notes.md', content: '；子目标2完成' },
          ] })
          sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_b1', type: 'function', function: { name: 'cu_desktop', arguments: argStr } }] } }] })
          sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 400, completion_tokens: 40 } })
        } else {
          sse(res, { choices: [{ delta: { content: '已完成本轮测试操作' }, finish_reason: 'stop' }], usage: { prompt_tokens: 450, completion_tokens: 20 } })
        }
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise((r) => mockUp.listen(0, '127.0.0.1', r))
    let srv2 = null
    try {
      fs.writeFileSync(path.join(e2eRoot, 'config.json'), JSON.stringify({
        access_token: e2eToken, model: 'deepseek-e2e', active: { provider: 'pE', model: 'deepseek-e2e' },
        cu_free_mode: true, cu_dual_loop: false, perm_mode: 'bypass', cu_aux_model: 'deepseek-e2e',
        providers: [{ id: 'pE', name: 'pE', base_url: `http://127.0.0.1:${mockUp.address().port}/v1`, api_key: 'k', models: ['deepseek-e2e'], model_meta: { 'deepseek-e2e': { thinking: 'off' } } }],
      }))
      srv2 = await startServer({ port: 0, dataDir: e2eRoot, host: '127.0.0.1' })

      const r = await fetch(`http://127.0.0.1:${srv2.port}/api/chat/start`, {
        method: 'POST', headers: { 'X-Access-Token': e2eToken, 'content-type': 'application/json' },
        body: JSON.stringify({ cu_mode: true, conv_id: 'conv_e2e_loop', tools: true, thinking: 'off', messages: [{ role: 'user', content: '打开记事本写文案并保存到桌面' }] }),
      })
      const txt = await r.text()
      check('E2E 自由模型 batch 工具轮+收尾正文恰好 2 次 LLM 请求完成（不空转）', r.status === 200 && chatCall === 2 && txt.includes('已完成本轮测试操作'), `chatCall=${chatCall}`)
      const firstMsgs = JSON.stringify(chatPayloads[0]?.messages || [])
      check('E2E 开局不再注入任何自动经验卡片', !firstMsgs.includes('【记事本 ·') && !firstMsgs.includes('使用纪律'))
      const toolMsgs = (chatPayloads[1]?.messages || []).filter((m) => m.role === 'tool')
      check('E2E 自由模式 batch(vfs×2) 结果含全部成功汇总与持续账本（不再重复长样板锚点）', toolMsgs.length === 1 && String(toolMsgs[0]?.content).includes('全部成功') && String(toolMsgs[0]?.content).includes('持续账本'))
      const notesContent = fs.readFileSync(path.join(e2eRoot, 'cu_vfs', 'conv_e2e_loop', 'notes.md'), 'utf8')
      check('E2E batch 内两个 vfs 步骤顺序写入沙箱 notes.md', notesContent.includes('子目标1完成') && notesContent.includes('子目标2完成'))
      const cfgDisk = JSON.parse(fs.readFileSync(path.join(e2eRoot, 'config.json'), 'utf8'))
      check('E2E 执行不改用户 config.json 主模型配置', cfgDisk.model === 'deepseek-e2e')

      await new Promise((r) => setTimeout(r, 500))
      check('E2E 回合结束后没有任何后台蒸馏 LLM 调用、不生成 cu_skills 目录', nonStreamBodies.length === 0 && !fs.existsSync(path.join(e2eRoot, 'cu_skills')), `nonStream=${nonStreamBodies.length}`)

      const postCi = await fetch(`http://127.0.0.1:${srv2.port}/api/config`, {
        method: 'POST', headers: { 'X-Access-Token': e2eToken, 'content-type': 'application/json' },
        body: JSON.stringify({ cu_custom_instructions: 'E2E手动长期规则：先核对窗口标题再点击' }),
      }).then((r) => r.json())
      chatPayloads.length = 0
      chatCall = 0
      await fetch(`http://127.0.0.1:${srv2.port}/api/chat/start`, {
        method: 'POST', headers: { 'X-Access-Token': e2eToken, 'content-type': 'application/json' },
        body: JSON.stringify({ cu_mode: true, conv_id: 'conv_e2e_loop_ci', tools: true, thinking: 'off', messages: [{ role: 'user', content: '再在记事本里写文案并保存到桌面另一个文件' }] }),
      }).then((x) => x.text())
      const t2Msgs = JSON.stringify(chatPayloads[0]?.messages || [])
      check('E2E 手动 Custom instructions 经 /api/config 保存后注入下一轮旧工具循环', postCi.ok === true && chatCall === 1 && t2Msgs.includes('E2E手动长期规则：先核对窗口标题再点击'), `chatCall=${chatCall}`)

    console.log('\n== click(target) 别名匹配 ==')
    const calcItems = [
      { id: 'b1', type: 'Button', name: '一', w: 145, h: 71, cx: 285, cy: 940, patterns: ['invoke'] },
      { id: 'b2', type: 'Button', name: '二', w: 145, h: 71, cx: 432, cy: 940, patterns: ['invoke'] },
      { id: 'b3', type: 'Button', name: '三', w: 145, h: 71, cx: 580, cy: 940, patterns: ['invoke'] },
      { id: 'bAdd', type: 'Button', name: '加', w: 145, h: 71, cx: 728, cy: 940, patterns: ['invoke'] },
      { id: 'bMul', type: 'Button', name: '乘以', w: 145, h: 71, cx: 728, cy: 790, patterns: ['invoke'] },
      { id: 'bEq', type: 'Button', name: '等于', w: 145, h: 71, cx: 728, cy: 1013, patterns: ['invoke'] },
      { id: 't1', type: 'Text', name: '2026', w: 200, h: 30 },
    ]
    check('target="2" 命中中文按钮「二」而不误点含 2026 的文本', selectCuTargetItem(calcItems, '2')?.id === 'b2')
    check('target="+" 精确别名命中「加」按钮，target="×" 命中「乘以」', selectCuTargetItem(calcItems, '+')?.id === 'bAdd' && selectCuTargetItem(calcItems, '×')?.id === 'bMul')
    check('不存在的 target 返回 null 交给视觉兜底', selectCuTargetItem(calcItems, '火箭按钮') === null)
    console.log('\n== 胶片拼图、expect 标题核对与账本版本失效 ==')
    const { createCanvas: mkCanvas } = await import('@napi-rs/canvas')
    const mkJpg = (r, g, b) => { const c = mkCanvas(640, 360); const x = c.getContext('2d'); x.fillStyle = `rgb(${r},${g},${b})`; x.fillRect(0, 0, 640, 360); return 'data:image/jpeg;base64,' + c.toBuffer('image/jpeg', 80).toString('base64') }
    const fRed = mkJpg(220, 30, 30), fBlue = mkJpg(30, 60, 220)
    const film1 = await buildCuFilmstrip([{ url: fRed, label: '第1步后' }, { url: fBlue, label: '当前' }])
    check('胶片拼图把 2+ 帧合成一张紧凑 JPEG 图（省视觉 token）', !!film1 && film1.url.startsWith('data:image/jpeg;base64,') && film1.width > 800 && film1.width < 1000 && film1.height > 200, JSON.stringify(film1 && { w: film1.width, h: film1.height }))
    check('只有 1 帧时不拼胶片图（单步零开销）', (await buildCuFilmstrip([{ url: fRed, label: '单帧' }])) === null)

    // expect 纯函数与 batch 内拦截
    check('expect 窗口标题关键词核对：命中通过，未命中拦截', checkCuStepExpect('朋友圈', { after_fg_title: '朋友圈' }).pass === true && checkCuStepExpect('朋友圈', { after_fg_title: '选择文件' }).pass === false && checkCuStepExpect('', { after_fg_title: 'x' }).active === false)
    const callsExp = []
    const resExp = await executeCuBatchSteps(
      [{ action: 'click', x: 30, y: 50 }, { action: 'click', x: 50, y: 50, expect: '朋友圈' }, { action: 'type', text: '绝不能执行的文字', enter: true }],
      {
        dataDir: '', baselineHwnd: 10, grabFrameFn: async () => ({ url: fRed }),
        runComputerUseFn: async (a) => {
          callsExp.push(a.action)
          if (a.action === 'screenshot') return { ok: true, model_images: [{ url: fBlue, coord: '原图坐标说明' }], for_model: '最终原图' }
          return { ok: true, prev_fg_hwnd: 10, after_fg_hwnd: 10, after_fg_title: '主聊天窗口', window_line: '「主聊天窗口」' }
        },
      },
    )
    check('expect 第2步不符立即停段：后续 type(enter) 未执行、段暂停 ok:true、附第1步胶片图+当前原图且禁止按拼图估坐标',
      callsExp.join(',') === 'click,click,screenshot' && resExp.ok === true && resExp.segment_paused === true && resExp.skipped_steps === 1 && resExp.executed_steps === 2 && resExp.for_model.includes('未包含预期关键词') && resExp.filmstrip === true && resExp.model_images.length === 2 && resExp.model_images[1].url === fBlue, JSON.stringify({ callsExp, imgs: resExp.model_images?.length, forM: resExp.for_model?.slice(0, 100) }))

    // 持续账本：surface 切换清旧问题，版本变更作废账本
    _resetCuLedgerForTest()
    initCuLedgerForTurn('led1', '打开朋友圈并编辑一条文案')
    recordCuLedgerStep('led1', { action: 'click', x: 1, y: 1 }, { ok: false, summary: '点击无反应', after_fg_hwnd: 100, after_fg_title: '主窗口', after_fg_proc: 'DemoApp.exe' })
    check('账本记录目标与当前窗口的未决问题', buildCuLedgerText('led1').includes('打开朋友圈') && buildCuLedgerText('led1').includes('点击无反应'))
    recordCuLedgerStep('led1', { action: 'click', x: 5, y: 5 }, { ok: true, after_fg_hwnd: 200, after_fg_title: '新编辑窗口', after_fg_proc: 'DemoApp.exe' })
    check('切换新窗口后账本清除上一窗口的旧报错、更新当前界面', buildCuLedgerText('led1').includes('新编辑窗口') && !buildCuLedgerText('led1').includes('点击无反应'))
    getCuLedgerForTest('led1').version = '1.2.0'
    _setProcVersionForTest('DemoApp.exe', '2.0.0')
    recordCuLedgerStep('led1', { action: 'type', text: 'hi' }, { ok: true, after_fg_hwnd: 200, after_fg_title: '新编辑窗口', after_fg_proc: 'DemoApp.exe' })
    check('软件版本号变化触发账本作废声明并清空旧里程碑', buildCuLedgerText('led1').includes('版本已变更') && buildCuLedgerText('led1').includes('已作废') && getCuLedgerForTest('led1').stepsDone.length <= 1, buildCuLedgerText('led1'))
    initCuLedgerForTurn('led1', '帮我用计算器算一下账')
    check('新用户目标指令自动重建账本（不背旧任务包袱）', buildCuLedgerText('led1').includes('计算器算账') || buildCuLedgerText('led1').includes('算一下账'))

    console.log('\n== focus_app 窗口兜底、Off 首轮 low 边界与接管短文案 ==')
    check('窗口兜底仅接受唯一合格窗口，多候选/最小化/宿主窗口不猜',
      pickUniqueFocusWindow([{ hwnd: 11, title: '报告.docx - Word', w: 900, h: 700 }])?.hwnd === 11 &&
      pickUniqueFocusWindow([{ hwnd: 11, title: 'A', w: 900, h: 700 }, { hwnd: 12, title: 'B', w: 900, h: 700 }]) === null &&
      pickUniqueFocusWindow([{ hwnd: 11, title: '小窗', w: 900, h: 700, minimized: true }]) === null)
    check('Off 档路由：简单单步仍 off(null)，复杂多步首轮 low，非 CU 消息 null，low 档不升档',
      resolveCuInitialThinkLevel('帮我打开微信', 'off', true, true) === null &&
      resolveCuInitialThinkLevel('先把表格整理一下然后发到微信', 'off', true, false) === 'low' &&
      resolveCuInitialThinkLevel('先把代码整理一下然后解释', 'off', true, false) === null &&
      resolveCuInitialThinkLevel('先把表格整理一下然后发', 'low', true, true) === null)
    const tkTxt = formatCuTakeoverPauseText({ window_line: '「资料库 - 文件资源管理器」 (explorer)' })
    check('接管暂停文案简短明确且包含当前窗口与继续方式（不输出长篇小作文）',
      tkTxt.includes('「资料库 - 文件资源管理器」') && tkTxt.includes('不会重做') && tkTxt.includes('继续') && tkTxt.length < 130, tkTxt)
    } finally {
      if (srv2) await srv2.close().catch(() => {})
      try { mockUp.closeAllConnections?.() } catch {}
      await new Promise((r) => mockUp.close(r))
      try { fs.rmSync(e2eRoot, { recursive: true, force: true }) } catch {}
    }
  }
  // —— E2E：Off 复杂首轮单次 payload low 次轮回 off；假进展 4 轮熔断收束 ——
  {
    const stallRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aivoice-cu-stall-e2e-'))
    let modeA = true
    let callsA = 0
    const bodiesA = []
    const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    const up = createServer((req, res) => {
      let raw = ''
      req.on('data', (d) => { raw += d })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}')
        bodiesA.push(body)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (modeA) {
          callsA++
          if (callsA === 1) {
            const argStr = JSON.stringify({ action: 'batch', steps: [{ action: 'vfs', op: 'write', path: 'a.md', content: '1' }, { action: 'vfs', op: 'append', path: 'a.md', content: '2' }] })
            sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'ca1', type: 'function', function: { name: 'cu_desktop', arguments: argStr } }] } }] })
            sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 20 } })
          } else {
            sse(res, { choices: [{ delta: { content: '已完成本轮测试' }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 10 } })
          }
        } else {
          const argStr = JSON.stringify({ action: 'uia', op: 'invoke', target: '根本不存在的按钮XYZ98765', match: '绝不存在的窗口标题XYZ987654' })
          sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'cf' + bodiesA.length, type: 'function', function: { name: 'cu_desktop', arguments: argStr } }] } }] })
          sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 20 } })
        }
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise((r) => up.listen(0, '127.0.0.1', r))
    let srv3 = null
    try {
      fs.writeFileSync(path.join(stallRoot, 'config.json'), JSON.stringify({
        access_token: 'stalltk', model: 'deepseek-test', active: { provider: 'pS', model: 'deepseek-test' }, cu_free_mode: true, cu_dual_loop: false, perm_mode: 'bypass',
        providers: [{ id: 'pS', name: 'pS', base_url: `http://127.0.0.1:${up.address().port}/v1`, api_key: 'k', models: ['deepseek-test'] }],
      }))
      srv3 = await startServer({ port: 0, dataDir: stallRoot, host: '127.0.0.1' })
      await fetch(`http://127.0.0.1:${srv3.port}/api/chat/start`, {
        method: 'POST', headers: { 'X-Access-Token': 'stalltk', 'content-type': 'application/json' },
        body: JSON.stringify({ cu_mode: true, conv_id: 'conv_think_off_complex', tools: true, thinking: 'off', messages: [{ role: 'user', content: '先把桌面上的资料整理一下然后汇总记录到文件' }] }),
      }).then((r) => r.text())
      const streamBodies = bodiesA.filter((b) => b.stream)
      const cfgAfter = JSON.parse(fs.readFileSync(path.join(stallRoot, 'config.json'), 'utf8'))
      check('Off 主档复杂多步首轮 payload 为 low，第2轮恢复 off(none)，磁盘 config 未被改写',
        streamBodies[0]?.reasoning_effort === 'low' && streamBodies[1]?.reasoning_effort === 'none' && cfgAfter.thinking === undefined && cfgAfter.model === 'deepseek-test',
        JSON.stringify(streamBodies.map((b) => b.reasoning_effort)))

      modeA = false
      bodiesA.length = 0
      const rStall = await fetch(`http://127.0.0.1:${srv3.port}/api/chat/start`, {
        method: 'POST', headers: { 'X-Access-Token': 'stalltk', 'content-type': 'application/json' },
        body: JSON.stringify({ cu_mode: true, conv_id: 'conv_fake_progress_stall', tools: true, thinking: 'off', max_rounds: 12, messages: [{ role: 'user', content: '在记事本窗口里点击按钮完成任务' }] }),
      }).then((r) => r.text())
      const sBodies = bodiesA.filter((b) => b.stream)
      const hasToolLimit = rStall.includes('"status":"tool_limit"') && rStall.includes('原地打转')
      const lastNoTools = !sBodies[sBodies.length - 1]?.tools
      check('假进展（连续无画面/窗口推进）4轮即触发工具上限收尾而非换坐标假进展烧满12轮',
        sBodies.length === 5 && hasToolLimit && lastNoTools, JSON.stringify({ rounds: sBodies.length, hasToolLimit, lastNoTools }))
    } finally {
      if (srv3) await srv3.close().catch(() => {})
      try { up.closeAllConnections?.() } catch {}
      await new Promise((r) => up.close(r))
      try { fs.rmSync(stallRoot, { recursive: true, force: true }) } catch {}
    }
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

console.log(`\n=== CU VFS/栅栏/成果核验离线测试：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
