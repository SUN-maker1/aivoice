// Computer Use 契约 + Windows 真机端到端测试。
// 覆盖：危险动作判定矩阵 / 状态与急停 / daemon 复用与延迟 / DPI 物理像素截图 /
//       SoM 标注截图 / 隔离记事本「启动 → 控件树 → 填值 → Ctrl+S 落盘 → 关闭」全闭环。
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import {
  CU_WRITE_ACTIONS, isComputerUseDangerous, runComputerUse,
  computerUseStatus, abortComputerUse, prewarmComputerUse, wantsComputerUse,
  onComputerUseLive, setComputerUseLiveCapture, resetComputerUseAbort, captureComputerUsePreview,
  detectHumanGate,
} from './src/lib/tools/computerUse.ts'

const __dir = dirname(fileURLToPath(import.meta.url))
const OUT = join(__dir, '..', '_verify_data', 'cu_selftest')
mkdirSync(OUT, { recursive: true })

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}` + (detail ? ` -- ${String(detail).slice(0, 300)}` : '')) }
}

async function waitFor(fn, ms = 4000, step = 150) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try { const v = await fn(); if (v) return v } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, step))
  }
  return null
}

function killPid(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve()
    const p = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    p.on('exit', resolve)
    p.on('error', resolve)
  })
}

async function main() {
  console.log('\n== 危险动作判定矩阵 ==')
  check('只读动作免确认', ['screenshot', 'windows', 'tree', 'displays', 'ping'].every((a) => !isComputerUseDangerous({ action: a })))
  check('读剪贴板免确认', !isComputerUseDangerous({ action: 'clipboard' }))
  check('写剪贴板需确认', isComputerUseDangerous({ action: 'clipboard', text: 'x' }))
  check('鼠标/键盘/窗口/启动需确认', ['click', 'move', 'type', 'key', 'scroll', 'drag', 'activate', 'window', 'launch', 'uia'].every((a) => isComputerUseDangerous({ action: a })))
  check('只读 batch 免确认', !isComputerUseDangerous({ action: 'batch', steps: [{ action: 'screenshot' }, { action: 'windows' }] }))
  check('含写操作 batch 需确认', isComputerUseDangerous({ action: 'batch', steps: [{ action: 'screenshot' }, { action: 'click', x: 1, y: 2 }] }))
  check('旧导出 CU_WRITE_ACTIONS 保持兼容', CU_WRITE_ACTIONS.has('click') && CU_WRITE_ACTIONS.has('batch'))
  check('桌面意图识别（截图/屏幕/微信/点击/QQ发消息）', ['看看我现在屏幕上是什么', '帮我截图', '打开微信点一下', '把窗口最小化', '打开我的QQ然后给我的手机发送你好我的手机'].every((s) => wantsComputerUse(s)))
  check('人工闸门识别：未登录/扫码/验证码界面命中，正常聊天界面不误报', Boolean(detectHumanGate('自动登录 账密登录 注册账号')) && !detectHumanGate('文件传输助手 你好世界'))

  console.log('\n== 快速决策模型（有界问答 JSON 解析） ==')
  {
    const { parseDecideJson } = await import('./src/lib/llm/cuDecide.ts')
    check('纯 JSON 解析', parseDecideJson('{"yes": true, "confidence": "high", "reason": "出现成功字样"}')?.yes === true)
    check('包裹废话的 JSON 解析', parseDecideJson('好的，判定如下：\n{"yes": false, "confidence": "low", "reason": "证据不足"}\n完毕')?.yes === false)
    check('非 JSON 返回 null', parseDecideJson('我觉得可以') === null)
    check('空串返回 null', parseDecideJson('') === null)
    check('confidence 缺省按 low', parseDecideJson('{"yes": true}')?.confidence === 'low')
  }

  console.log('\n== llmOnce 端点归一化（base_url 填完整端点时不再拼出双路径） ==')
  {
    const { createServer } = await import('node:http')
    const { createConfigStore } = await import('./src/config.ts')
    const { llmOnce } = await import('./src/lib/llm/llmonce.ts')
    const seen = []
    const srv = createServer(async (req, res) => {
      seen.push(req.url); for await (const _c of req) { /* drain */ }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port
    const dir = mkdtempSync(join(tmpdir(), 'aivoice-llmonce-'))
    const cfg = { base_url: `http://127.0.0.1:${port}/v1/chat/completions`, model: 'test-model', providers: [{ id: 'p1', name: 'p1', base_url: `http://127.0.0.1:${port}/v1/chat/completions`, api_key: 'k', models: ['test-model'] }] }
    writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg))
    const text = await llmOnce(createConfigStore(dir), cfg, [{ role: 'user', content: 'hi' }])
    srv.close()
    check('llmOnce 请求路径归一化为 /v1/chat/completions', seen.length === 1 && seen[0] === '/v1/chat/completions', JSON.stringify(seen))
    check('llmOnce 正常返回正文', text === 'ok', String(text))
  }

  console.log('\n== 免模型即时指令（安全子集词表） ==')
  {
    const { tryCuInstantCommand } = await import('./src/lib/tools/computerUse.ts')
    const hit = (s) => tryCuInstantCommand(s)
    check('「往下滚」→ scroll -3', hit('往下滚')?.args?.delta === -3)
    check('「向下滚动。」→ scroll -3（容忍标点）', hit('向下滚动。')?.args?.delta === -3)
    check('「往上翻」→ scroll +3', hit('往上翻')?.args?.delta === 3)
    check('「截个图」→ screenshot', hit('截个图')?.action === 'screenshot')
    check('「截个图吧！」→ screenshot（容忍语气词）', hit('截个图吧！')?.action === 'screenshot')
    check('「回车」→ key {ENTER}', hit('回车')?.args?.keys === '{ENTER}')
    check('「按esc」→ key {ESC}', hit('按esc')?.args?.keys === '{ESC}')
    check('自然语言提问不命中', hit('帮我看看屏幕上的报错是什么原因') === null)
    check('带额外指令不命中', hit('往下滚然后截个图') === null)
    check('普通聊天不命中', hit('你好') === null)
    check('空串/超长不命中', hit('') === null && hit('往下滚'.padEnd(30, '啊')) === null)
  }

  console.log('\n== 帧时间线（变化帧上下文） ==')
  {
    const { _cuTimelineResetForTest, _cuTimelinePushForTest, _cuTimelineExtrasForTest } = await import('./src/lib/tools/computerUse.ts')
    _cuTimelineResetForTest()
    const f1 = join(OUT, 'tl_1.png'), f2 = join(OUT, 'tl_2.png'), f3 = join(OUT, 'tl_3.png')
    writeFileSync(f1, 'a'); writeFileSync(f2, 'b'); writeFileSync(f3, 'c')
    _cuTimelinePushForTest(f1, 'data:image/png;base64,AAA', 'fp1')
    _cuTimelinePushForTest(f2, 'data:image/png;base64,BBB', 'fp2')
    const ex = _cuTimelineExtrasForTest('fp3', f3, 2)
    check('取当前帧之前的 2 张变化帧', ex.images.length === 2 && ex.note.includes('前'))
    const exSame = _cuTimelineExtrasForTest('fp2', f2, 2)
    check('同指纹/同文件帧被排除', exSame.images.length === 1 && exSame.images[0].path === f1)
    const exNone = _cuTimelineExtrasForTest('fp1', f1, 2)
    check('排除同指纹/同文件后只剩更早帧', exNone.images.length === 1 && exNone.images[0].path === f2)
    _cuTimelineResetForTest()
    _cuTimelinePushForTest(f1, 'data:image/png;base64,AAA', 'fp1')
    const exSingle = _cuTimelineExtrasForTest('fp1', f1, 2)
    check('时间线里没有其它帧时不附加', exSingle.images.length === 0 && exSingle.note === '')
    _cuTimelinePushForTest(f2, 'data:image/png;base64,BBB', 'fp2')
    _cuTimelinePushForTest(f1, 'data:image/png;base64,AAA', 'fp1') // 同指纹再推：只刷新时间戳不新增
    check('同指纹重复 push 不堆积', _cuTimelineExtrasForTest('fpX', f3, 8).images.length === 2)
    _cuTimelineResetForTest()
    rmSync(f1, { force: true }); rmSync(f2, { force: true }); rmSync(f3, { force: true })
  }

  console.log('\n== until 条件轮询（只读/免确认归类） ==')
  check('until 归为只读动作（免确认卡）', !isComputerUseDangerous({ action: 'until', condition: '出现完成字样' }))
  check('wait / wait_for 归为只读动作（免确认卡）', !isComputerUseDangerous({ action: 'wait', timeout_ms: 100 }) && !isComputerUseDangerous({ action: 'wait_for', text: '确定' }))

  console.log('\n== CU 流式 batch 解析与顺序执行器 ==')
  {
    const { CuStepsStreamParser, CuStreamBatchRunner, sanitizeCuStreamStep } = await import('./src/lib/tools/cuStreamBatch.ts')
    const parser = new CuStepsStreamParser()
    const c1 = parser.feed('{"act')
    const c2 = parser.feed('{"action":"batch","steps":[{"action":"wait","timeout_ms":50},{"action":"type","text":"a}b')
    const c3 = parser.feed('{"action":"batch","steps":[{"action":"wait","timeout_ms":50},{"action":"type","text":"a}b"}]}')
    check('流式分片：action 未到齐时不误判', c1.isBatch === null && c1.steps.length === 0)
    check('流式分片：首步闭合即提取，字符串内 } 不误切', c2.steps.length === 1 && c2.steps[0].action === 'wait' && c3.steps.length === 1 && c3.steps[0].text === 'a}b')
    check('非 batch 动作不进入流式批量', parser.feed('{"action":"click","x":1}').isBatch === false)
    check('嵌套 batch / macro_run 被白名单拒绝', sanitizeCuStreamStep({ action: 'batch', steps: [] }) === null && sanitizeCuStreamStep({ action: 'macro_run' }) === null)

    const order = []
    const runner = new CuStreamBatchRunner(async (st) => { order.push(st.action); return { ok: st.action !== 'bad', summary: 'ok' } })
    runner.feed('{"action":"batch","steps":[{"action":"wait","timeout_ms":40},')
    await new Promise((r) => setTimeout(r, 90))
    check('边生成边执行：流未结束首步已执行', order.length === 1 && order[0] === 'wait', JSON.stringify(order))
    const fin = await runner.finish({ steps: [{ action: 'wait' }, { action: 'ping' }] })
    check('finish 补齐剩余步骤并保序', fin?.aborted === '' && order.join(',') === 'wait,ping', JSON.stringify(order))

    const abortOrder = []
    const failRunner = new CuStreamBatchRunner(async (st) => { abortOrder.push(st.action); return { ok: st.action !== 'click', summary: st.action === 'click' ? '点击失败' : 'ok' } })
    failRunner.feed('{"action":"batch","steps":[{"action":"click","x":1},{"action":"type","text":"x"}]}')
    const failOut = await failRunner.finish({ steps: [{ action: 'click' }, { action: 'type' }, { action: 'key' }] })
    check('前序步骤失败后后续步骤自动跳过', abortOrder.join(',') === 'click' && failOut?.results.filter((r) => r.detail?.skipped).length === 2, JSON.stringify(abortOrder))
    const { runStepWithFallback } = await import('./src/lib/tools/cuStreamBatch.ts')
    const fbCalls = []
    const fbOut = await runStepWithFallback(
      sanitizeCuStreamStep({ action: 'click', target: '搜索', fallback: { action: 'key', ctrl: true, keys: 'f', fallback: { action: 'ping' } } }),
      async (s) => { fbCalls.push(s.action + ':' + (s.keys || s.target)); return { ok: s.action === 'key', summary: 'ok' } },
    )
    check('通用计划 fallback：主步骤失败自动执行兜底且剥离嵌套 fallback', fbOut.usedFallback === true && fbCalls.join(',') === 'click:搜索,key:f', fbCalls.join(','))
  }

  console.log('\n== until 本地文字优先判定 + 低 RPM 闸门 ==')
  {
    const { matchConditionLocally } = await import('./src/lib/tools/computerUse.ts')
    check('引号目标文字本地命中', matchConditionLocally('等到「发送成功」出现', '提示：发送成功') === '发送成功')
    check('短字面量前缀剥离后命中', matchConditionLocally('出现登录成功字样', '账号 登录成功') === '登录成功')
    check('疑问/多分支条件不本地误判', matchConditionLocally('是否已完成或者失败', '未完成') === null)
    const { providerRpm, registerProviderRequest, providerSlotWait } = await import('./src/failover.ts')
    check('AMD OneClick 识别为 4 RPM，支持显式 rpm 覆盖', providerRpm({ name: 'AMD' }) === 4 && providerRpm({ name: 'AMD', rpm: 30 }) === 30)
    const pid = 'test-cu-rpm-' + Date.now()
    for (let i = 0; i < 4; i++) registerProviderRequest(pid)
    check('4 次请求后窗口满并返回等待秒数', providerSlotWait(pid, 4) > 50 && providerSlotWait(pid + '-x', 4) === 0)
  }

  console.log('\n== 微信外发防重（未复核防误重发） ==')
  {
    const { _wechatDedupForTest, _resetComputerUseForTest } = await import('./src/lib/tools/computerUse.ts')
    _resetComputerUseForTest()
    check('首次发送不拦截', _wechatDedupForTest('c1', '文件传输助手', '😊') === false)
    _wechatDedupForTest('c1', '文件传输助手', '😊', true)
    check('同会话同联系人同内容 30s 内拦截', _wechatDedupForTest('c1', '文件传输助手', '😊') === true)
    check('不同内容不拦截', _wechatDedupForTest('c1', '文件传输助手', '第二条') === false)
    check('不同会话不拦截', _wechatDedupForTest('c2', '文件传输助手', '😊') === false)
    const dup = await runComputerUse({ action: 'wechat_send', match: '文件传输助手', text: '😊' }, { convId: 'c1' })
    check('runComputerUse 命中防重直接返回且不触碰桌面', dup.ok === true && dup.duplicate_blocked === true, dup.summary)
  }

  const { selectToolSpec } = await import('./src/tools.ts')
  const leanSpec = selectToolSpec({ tools: true })
  const leanCu = leanSpec.find((t) => t?.function?.name === 'cu_desktop')
  check('精简 cu_desktop 常驻核心工具列表（不依赖正则猜测意图）', Boolean(leanCu && leanCu.function.parameters.properties.focus_app !== undefined || leanCu?.function?.parameters?.properties?.action?.enum?.includes('focus_app')))

  console.log('\n== 目标级技能 send_message 本地状态机（防发错人断言） ==')
  {
    const { executeSendMessageSkill } = await import('./src/lib/tools/cuSkills.ts')
    const mkDeps = (headerOk) => {
      const calls = []
      const depsRun = async (a) => {
        calls.push(a.action + (a.target ? ':' + a.target : '') + (a.keys ? ':' + a.keys : ''))
        if (a.action === 'focus_app') return { ok: true, for_model: '已聚焦应用「QQ」，hwnd=123，process=QQ' }
        return { ok: true, for_model: 'ok' }
      }
      return {
        calls,
        run: async (a) => {
          if (a.action === 'batch') {
            for (const st of a.steps) {
              const r = await depsRun(st)
              if (st.action === 'assert_text' && !headerOk) return { ok: false, summary: '断言失败', for_model: '【断言失败】未找到目标' }
              if (!r.ok) return r
            }
            return { ok: true, summary: '批量操作完成' }
          }
          return depsRun(a)
        },
      }
    }
    const okDeps = mkDeps(true)
    const r1 = await executeSendMessageSkill({ app: 'QQ', match: '我的手机', text: '你好' }, okDeps)
    check('send_message 一次调用完成搜索→选人→核对→发送', r1.ok === true && r1.for_model.includes('核对到'), r1.summary)
    check('send_message 核验通过即返回 verified:true（供后端免模型收尾）', r1.verified === true && r1.reply.includes('核对到'), r1.reply)
    check('send_message 选中会话后包含回车发送', okDeps.calls.includes('key:{ENTER}'), okDeps.calls.join(' → '))
    const badDeps = mkDeps(false)
    const r2 = await executeSendMessageSkill({ app: 'QQ', match: '我的手机', text: '你好' }, badDeps)
    const assertIdx = badDeps.calls.findIndex((c) => c.startsWith('assert_text'))
    check('未核对到目标会话名时中止发送（防发错群）', r2.ok === false && assertIdx > 0 && !badDeps.calls.slice(assertIdx + 1).includes('key:{ENTER}'), r2.summary)
  }

  console.log('\n== 操作宏引擎（校验 / 变量替换 / 防嵌套） ==')
  const { sanitizeMacroSteps, renderMacroSteps } = await import('./src/lib/tools/cuMacros.ts')
  const rendered = renderMacroSteps([
    { action: 'click', x: '{{x}}', y: '{{y}}' },
    { action: 'type', text: '你好 {{msg}}' },
  ], { x: 320, y: 480, msg: 'SCODE' })
  check('宏变量替换保留数字坐标类型', rendered[0].x === 320 && rendered[0].y === 480 && rendered[1].text === '你好 SCODE')
  let nestBlocked = false
  try { sanitizeMacroSteps([{ action: 'macro_run', name: 'x' }]) } catch { nestBlocked = true }
  check('宏禁止嵌套回放防递归', nestBlocked)
  {
    const { _clearRecentFlowsForTest, getRecentFlow } = await import('./src/lib/tools/cuMacros.ts')
    _clearRecentFlowsForTest()
    const { recordRecentFlowStep } = await import('./src/lib/tools/cuMacros.ts')
    recordRecentFlowStep(OUT, 'conv1', { action: 'click', x: 320, y: 480, relative: true }, { for_model: '已执行鼠标点击，目标「发送」' })
    recordRecentFlowStep(OUT, 'conv1', { action: 'type', target: 'e2', text: '你好' }, { for_model: 'ok' })
    const flow = getRecentFlow(OUT, 'conv1')
    check('宏步骤语义化：命中控件文字时丢弃像素坐标改用 target', flow[0]?.target === '发送' && flow[0]?.x === undefined && flow[1]?.text === '你好')
    const sm = await runComputerUse({ action: 'macro_save', name: '语义测试宏' }, { convId: 'conv1', dataDir: OUT })
    check('无需提前录制即可 macro_save 保存最近成功流程', sm.ok === true && sm.summary.includes('(2 步)'), sm.summary)
    await runComputerUse({ action: 'macro_delete', name: '语义测试宏' }, { dataDir: OUT })
  }
  check('普通编程问题不误触发桌面意图', !wantsComputerUse('帮我修复 src/chat.ts 里的类型错误'))

  console.log('\n== 状态 / 预热 / 急停 ==')
  check('状态接口结构完整', computerUseStatus().ok === true && typeof computerUseStatus().supported === 'boolean')
  if (process.platform === 'win32') {
    prewarmComputerUse()
    const first = await runComputerUse({ action: 'ping' })
    check('ping 探测成功', first.ok === true, first.for_model)
    check('预热后 daemon 常驻运行', computerUseStatus().daemon_running === true)
    const second = await runComputerUse({ action: 'ping' })
    check('热调用 < 50ms', (second.elapsed_ms ?? 9999) < 50, `ms=${second.elapsed_ms}`)
    const liveEvents = []
    const offLive = onComputerUseLive((ev) => liveEvents.push(ev))
    await runComputerUse({ action: 'ping' })
    offLive()
    check('直播事件推送 start + done', liveEvents.length >= 2 && liveEvents[0].phase === 'start' && liveEvents.at(-1).phase === 'done')
    const frameEvents = []
    const offFrame = onComputerUseLive((ev) => frameEvents.push(ev))
    const previewFrame = await captureComputerUsePreview()
    offFrame()
    check('面板打开抓帧只发 frame 事件（不触发 start）', previewFrame?.image?.startsWith('data:image/') && frameEvents.length === 1 && frameEvents[0].phase === 'frame')
    const aborted = abortComputerUse()
    check('急停回收 daemon', aborted.ok === true && computerUseStatus().daemon_running === false)
    check('急停后 60s 内写操作被拦截', (await runComputerUse({ action: 'click', x: 10, y: 10 })).summary === '桌面操控已急停')
    check('急停后只读 ping 仍可用', (await runComputerUse({ action: 'ping' })).ok === true)

    console.log('\n== 屏幕感知（DPI 物理像素 + 多屏 + 区域截图 + SoM） ==')
    const disp = await runComputerUse({ action: 'displays' })
    check('displays 列出显示器', disp.ok === true)
    const shot = join(OUT, 'ts_full.png')
    const sr = await runComputerUse({ action: 'screenshot', scope: 'full', path: shot, annotate: true })
    check('SoM 标注截图成功且落盘', sr.ok === true && existsSync(shot), sr.for_model)
    check('截图带视觉输入 dataUrl', Array.isArray(sr.model_images) && sr.model_images[0]?.url?.startsWith('data:image/'))
    const size = readFileSync(shot)
    // PNG IHDR: width @16, height @20 (big-endian)；与 displays 返回的主屏物理尺寸对比（DPI 感知校验）
    const pw = size.readUInt32BE(16), ph = size.readUInt32BE(20)
    const dispJson = await runComputerUse({ action: 'ping' })
    const scrLine = dispJson.for_model.match(/"screen_w":(\d+),"screen_h":(\d+)/) || dispJson.for_model.match(/"screen_h":(\d+),"screen_w":(\d+)/)
    const dw = scrLine ? Number(scrLine[1]) : pw, dh = scrLine ? Number(scrLine[2]) : ph
    check(`DPI 感知：截图分辨率 ${pw}×${ph} 与主屏一致`, pw === dw && ph === dh, `${pw}x${ph} vs ${dw}x${dh}`)

    const crop = join(OUT, 'ts_crop.png')
    const cr = await runComputerUse({ action: 'screenshot', x: 100, y: 100, w: 400, h: 300, path: crop })
    const cbuf = readFileSync(crop)
    check('区域截图 400×300 精确裁剪', cr.ok === true && cbuf.readUInt32BE(16) === 400 && cbuf.readUInt32BE(20) === 300)

    console.log('\n== 隔离记事本全闭环（启动 → 深度树 → 填值 → 保存 → 关闭） ==')
    resetComputerUseAbort()
    const stamp = Date.now()
    const tmpFile = join(OUT, `cu_e2e_${stamp}.txt`)
    writeFileSync(tmpFile, '', 'utf8')
    const marker = 'SCODE-CU-E2E-' + stamp
    let launchedPid = 0
    try {
      const launched = await runComputerUse({ action: 'launch', path: `notepad.exe "${tmpFile}"` })
      launchedPid = launched.pid || 0
      check('launch 启动独立记事本', launched.ok === true, launched.for_model)
      const win = await waitFor(async () => {
        const r = await runComputerUse({ action: 'tree', match: `cu_e2e_${stamp}` })
        return r.ok ? r : null
      }, 8000)
      check('深度控件树读到记事本内部控件', !!win && win.ok === true, win?.for_model)
      const editItem = win?.ok ? (win.for_model.match(/((?:#|e)\d+) (?:Edit|Document) /) || [])[1] : null
      if (editItem) {
        setComputerUseLiveCapture(true)
        const frames = []
        const offFrames = onComputerUseLive((ev) => { if (ev.phase === 'done' && ev.image) frames.push(ev) })
        await runComputerUse({ action: 'click', x: 800, y: 700 })
        offFrames()
        setComputerUseLiveCapture(false)
        check('面板模式下写操作自动回传预览帧', frames.length === 1 && frames[0].image.startsWith('data:image/'), `frames=${frames.length}`)
        const typed = await runComputerUse({ action: 'type', target: editItem, text: marker })
        check('按控件编号填值成功', typed.ok === true, typed.for_model)
        check('前台窗口 type 默认走 UIA SetValue 直控（不动鼠标/剪贴板）', typed.ok === true && typed.for_model.includes('UIA 直控'), typed.for_model)
        await runComputerUse({ action: 'batch', steps: [
          { action: 'key', ctrl: true, keys: 's' },
          { action: 'screenshot', x: 0, y: 0, w: 200, h: 200, path: join(OUT, 'batch_step.png') },
        ] })
        await new Promise((r) => setTimeout(r, 500))
        const saved = existsSync(tmpFile) ? readFileSync(tmpFile, 'utf8') : ''
        check('Ctrl+S 真实落盘含标记文本', saved.includes(marker), saved.slice(0, 120))

        // ---- 新能力 0：含 wait / wait_for 的 Node 顺序批量 + click 文字自动定位 ----
        const seqBatch = await runComputerUse({ action: 'batch', steps: [
          { action: 'wait', timeout_ms: 60 },
          { action: 'wait_for', match: `cu_e2e_${stamp}`, timeout_ms: 3000 },
          { action: 'uia', target: editItem, op: 'set_value', text: 'SEQ-' + marker },
          { action: 'key', ctrl: true, keys: 's' },
        ] })
        await new Promise((r) => setTimeout(r, 400))
        const seqSaved = existsSync(tmpFile) ? readFileSync(tmpFile, 'utf8') : ''
        check('含 wait/wait_for 的批量顺序执行并真实落盘', seqBatch.ok === true && seqSaved.includes('SEQ-' + marker), `${seqBatch.summary} | ${seqSaved.slice(0, 80)}`)
        const wfMiss = await runComputerUse({ action: 'wait_for', text: '绝不存在的文字XYZ', match: `cu_e2e_${stamp}`, timeout_ms: 600 })
        check('wait_for 超时安全返回失败（不误判成功）', wfMiss.ok === false && wfMiss.summary.includes('等待超时'), wfMiss.summary)

        // ---- 新能力 1：免截图读控件内容 ----
        const rt = await runComputerUse({ action: 'read_text', match: `cu_e2e_${stamp}` })
        check('read_text 免截图读取文档内容', rt.ok === true && rt.for_model.includes(marker), rt.for_model?.slice(0, 120))

        // ---- 新能力 2：图像模板匹配（现场截一块静态区域模板并立即找回） ----
        const tplPath = join(OUT, 'tpl_match.png')
        const fullShot = join(OUT, 'before_tpl.png')
        await runComputerUse({ action: 'screenshot', x: 0, y: 0, w: 64, h: 64, path: tplPath })
        // 取屏幕底部任务栏中间一块 28×28 静态区域做模板（通过 C# LockBits 自校验位置）
        const fm = await runComputerUse({ action: 'find_image', image: tplPath, x: 2180, y: 160, w: 180, h: 130, tolerance: 48 })
        check('find_image 模板匹配返回坐标与耗时', fm.ok === true && fm.summary.includes('模板匹配命中'), fm.for_model)

        // ---- 写后观察 observe.changed 动作前基线真值（瞬间大变化不得因动作后才采基线而漏报） ----
        const { callCuDaemonRaw: rawCu } = await import('./src/lib/tools/computerUse.ts')
        const maxR = await rawCu({ action: 'window', op: 'maximize', match: `cu_e2e_${stamp}`, observe: true })
        check('瞬间最大化写操作 observe.changed 为 true（动作前基线不被漏报）', maxR?.ok === true && maxR?.observe?.changed === true, JSON.stringify(maxR?.observe))
        await rawCu({ action: 'window', op: 'restore', match: `cu_e2e_${stamp}`, observe: true })
        await runComputerUse({ action: 'window', op: 'focus', match: `cu_e2e_${stamp}` })
        await new Promise((r) => setTimeout(r, 300))

        // ---- 新能力 3：窗口贴边布局 ----
        const snapped = await runComputerUse({ action: 'snap', match: `cu_e2e_${stamp}`, side: 'left' })
        check('snap 窗口贴左半屏', snapped.ok === true, snapped.for_model)
        await runComputerUse({ action: 'snap', match: `cu_e2e_${stamp}`, side: 'center' })

        // ---- 新能力 4：等待画面变化（独立进程 400ms 后写入一行文字触发外部 UI 变化） ----
        // 轻量独立进程直接调 Win32 SetWindowPos 移动记事本窗口（旧版冷启动第二套 tsx+PowerShell daemon 编译 C# 超过 5s 导致假超时）
        const psMove = `$p = Get-Process notepad -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*cu_e2e_${stamp}*' } | Select-Object -First 1; if ($p) { Start-Sleep -Milliseconds 450; $sig = '[DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr h, out RECT r); [DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr after, int x, int y, int w, int height, uint flags); public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }'; Add-Type -MemberDefinition $sig -Name W -Namespace N; $r = New-Object N.RECT; [void][N.W]::GetWindowRect($p.MainWindowHandle, [ref]$r); [void][N.W]::SetWindowPos($p.MainWindowHandle, [System.IntPtr]::Zero, ($r.Left - 140), $r.Top, ($r.Right - $r.Left), ($r.Bottom - $r.Top), 0x0040) }`
        const helper = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(psMove, 'utf16le').toString('base64')], { cwd: __dir, stdio: 'ignore', windowsHide: true })
        const wc = await runComputerUse({ action: 'wait_change', x: 200, y: 150, w: 2100, h: 1100, timeout_ms: 5000 })
        if (helper.exitCode === null) await new Promise((r) => helper.once('exit', r))
        if (!helper.killed) helper.kill()
        check('wait_change 画面变化即时返回', wc.ok === true && wc.for_model.includes('检测到画面变化'), wc.for_model)

        // ---- 新能力 6：操作宏保存与带参回放 ----
        const macroDir = OUT
        const ms = await runComputerUse({ action: 'macro_save', name: 'e2e_fill', description: '测试宏', steps: [
          { action: 'uia', target: editItem, op: 'set_value', text: '{{msg}}' },
          { action: 'key', ctrl: true, keys: 's' },
        ] }, { dataDir: macroDir })
        check('macro_save 保存宏', ms.ok === true, ms.for_model)
        const mr = await runComputerUse({ action: 'macro_run', name: 'e2e_fill', vars: { msg: 'MACRO-' + stamp } }, { dataDir: macroDir })
        await new Promise((r) => setTimeout(r, 400))
        const macroSaved = readFileSync(tmpFile, 'utf8')
        check('macro_run 变量回放真实落盘', mr.ok === true && macroSaved.includes('MACRO-' + stamp), macroSaved.slice(0, 120))
        await runComputerUse({ action: 'macro_delete', name: 'e2e_fill' }, { dataDir: macroDir })

        // ---- 新能力 7：高危快捷键护栏（不真正发出按键） ----
        const guard = await runComputerUse({ action: 'key', alt: true, keys: '{F4}' })
        check('Alt+F4 被安全护栏拦截', guard.ok === false && guard.for_model.includes('安全护栏已拦截'), guard.for_model)

        // ---- 新能力 8：逐字键盘输入（绕过剪贴板，直接写入记事本） ----
        await runComputerUse({ action: 'activate', match: `cu_e2e_${stamp}` })
        await runComputerUse({ action: 'uia', target: editItem, op: 'focus' })
        const ht = await runComputerUse({ action: 'human_type', text: 'HUMAN_' + stamp, delay: 2 })
        const afterHuman = await runComputerUse({ action: 'read_text', target: editItem })
        check('human_type 逐字输入落进文档', ht.ok === true && afterHuman.for_model.includes('HUMAN_' + stamp), afterHuman.for_model)

        // ---- 新能力 9：按键长按与贝塞尔轨迹移动 ----
        const hk = await runComputerUse({ action: 'hold_key', keys: 'shift', duration_ms: 80 })
        const gl = await runComputerUse({ action: 'glide', x: 900, y: 600, duration_ms: 120 })
        check('hold_key 按键长按', hk.ok === true && hk.summary.includes('按键长按'), hk.for_model)
        check('glide 贝塞尔轨迹移动', gl.ok === true && gl.summary.includes('拟人轨迹移动'), gl.for_model)

        // ---- 新能力 10：屏幕取色器 ----
        const pc = await runComputerUse({ action: 'pick_color', x: 10, y: 10 })
        check('pick_color 返回合法 HEX 颜色', pc.ok === true && /#[0-9A-F]{6}/.test(pc.for_model), pc.for_model)

        // ---- 新能力 11：应用卡死检测 ----
        const wh = await runComputerUse({ action: 'window_health', match: 'Notepad' })
        check('window_health 返回窗口响应状态与内存', wh.ok === true && wh.summary.includes('正常'), wh.for_model)

        // ---- 新能力 12：剪贴板图片写入与读回 ----
        const cset = await runComputerUse({ action: 'clipboard_image', op: 'set', path: tplPath })
        const csavePath = join(OUT, 'clip_saved.png')
        const csave = await runComputerUse({ action: 'clipboard_image', op: 'save', path: csavePath })
        check('clipboard_image 图片写入剪贴板再读回', cset.ok === true && csave.ok === true && existsSync(csavePath), csave.for_model)
        await runComputerUse({ action: 'clipboard', text: 'restore-text-clipboard' })

        // ---- 新能力 13：Takeover 人工接管检测 → batch 立即中断 + 冷却防抢占 ----
        const wcStatus = await runComputerUse({ action: 'watch_control', op: 'status' })
        check('watch_control 接管监听已开启', wcStatus.ok === true, wcStatus.for_model)
        const armWithExe = await runComputerUse({ action: 'watch_control', op: 'arm', text: `${process.ppid},${process.pid}`, host_exe: process.execPath })
        check('watch_control arm 支持按宿主 exe 展开进程族', armWithExe.ok === true && /"armed":true/.test(armWithExe.for_model), armWithExe.for_model)
        await runComputerUse({ action: 'watch_control', op: 'debug_fire', text: 'mouse_button' })
        const interruptedBatch = await runComputerUse({ action: 'batch', steps: [{ action: 'ping' }, { action: 'windows' }, { action: 'screenshot' }] })
        check('模拟人工点击后 batch 立即中断并带最新画面', interruptedBatch.ok === false && interruptedBatch.interrupted === 'human_takeover' && /^data:image\/(png|jpeg);base64,/.test(interruptedBatch.images?.[0] || ''), interruptedBatch.for_model)
        const cooldownWrite = await runComputerUse({ action: 'click', x: 10, y: 10 })
        check('接管后 2.5s 冷却期内拦截写操作防争抢', cooldownWrite.ok === false && cooldownWrite.summary.includes('冷却中'), cooldownWrite.for_model)
        check('接管后只读列窗口不受影响', (await runComputerUse({ action: 'windows', match: `cu_e2e_${stamp}` })).ok === true)
        // 新用户指令回合开始：beginComputerUseTurn 必须清掉冷却与 pause 状态，并复位 daemon 残留钩子标志（不等到 2.5s 冷却自然过期）
        const { beginComputerUseTurn } = await import('./src/lib/tools/computerUse.ts')
        await beginComputerUseTurn('cu_e2e_turn_reset')
        check('beginComputerUseTurn 清除内存接管冷却/暂停态', computerUseStatus().takeover?.takeover == null, JSON.stringify(computerUseStatus().takeover))
        await runComputerUse({ action: 'watch_control', op: 'debug_fire', text: 'mouse_move' })
        await beginComputerUseTurn('cu_e2e_turn_reset')
        const wcAfterTurn = await runComputerUse({ action: 'watch_control', op: 'status' })
        check('beginComputerUseTurn 复位 daemon 残留 pending 标志', /"pending":0/.test(wcAfterTurn.for_model || ''), wcAfterTurn.for_model)
        await new Promise((r) => setTimeout(r, 2600))
      } else {
        check('记事本暴露 Edit/Document 控件', false, win?.for_model)
      }
    } finally {
      // 只关闭本次测试打开的标签页，不影响用户已有的记事本窗口/其它标签
      const cur = await runComputerUse({ action: 'tree', match: `cu_e2e_${stamp}` }).catch(() => null)
      const tabId = cur?.ok ? (cur.for_model.match(/(e\d+) TabItem "cu_e2e_/) || [])[1] : null
      if (tabId) {
        await runComputerUse({ action: 'uia', target: tabId, op: 'select' }).catch(() => {})
        await runComputerUse({ action: 'activate', match: `cu_e2e_${stamp}` }).catch(() => {})
        await runComputerUse({ action: 'key', ctrl: true, keys: 's' }).catch(() => {})
        await new Promise((r) => setTimeout(r, 300))
        await runComputerUse({ action: 'key', ctrl: true, keys: 'w' }).catch(() => {})
      }
      try { rmSync(tmpFile, { force: true }) } catch {}
      abortComputerUse()
    }
  } else {
    console.log('  (非 Windows，跳过真机动作)')
  }

  console.log('\n== HTTP 路由 /api/cu/status 与 /api/cu/abort（含口令鉴权） ==')
  const { createApp } = await import('./src/index.ts')
  const httpDir = mkdtempSync(join(tmpdir(), 'aivoice-cu-http-'))
  writeFileSync(join(httpDir, 'config.json'), JSON.stringify({ access_token: 'cu-test-token' }))
  const bundle = createApp({ dataDir: httpDir, port: 0 })
  try {
    prewarmComputerUse()
    await runComputerUse({ action: 'ping' })
    const unauth = await bundle.app.request('http://local/api/cu/status')
    const st = await bundle.app.request('http://local/api/cu/status', { headers: { 'X-Access-Token': 'cu-test-token' } }).then((r) => r.json())
    const ab = await bundle.app.request('http://local/api/cu/abort', { method: 'POST', headers: { 'X-Access-Token': 'cu-test-token' } }).then((r) => r.json())
    check('无口令访问 /api/cu/status 返回 401', unauth.status === 401)
    check('带口令查询 daemon 状态', st.ok === true && (process.platform !== 'win32' || st.daemon_running === true))
    check('带口令急停回收 daemon', ab.ok === true && computerUseStatus().daemon_running === false)
  } finally {
    bundle.sessions.close()
    try { rmSync(httpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* ignore */ }
  }

  console.log('\n== 通用本机应用清单与 focus_app（跨机器泛化） ==')
  const { scoreAppMatch, searchApps } = await import('./src/lib/tools/cuAppRegistry.ts')
  const sampleApps = [
    { name: '微信', target: 'C:\\Program Files\\Tencent\\Weixin\\Weixin.exe', exe: 'C:\\Program Files\\Tencent\\Weixin\\Weixin.exe', source: 'registry' },
    { name: 'Cursor', target: 'D:\\cursor\\Cursor.exe', exe: 'D:\\cursor\\Cursor.exe', source: 'shortcut' },
  ]
  check('应用模糊匹配支持中文名与英文进程名', scoreAppMatch(sampleApps[0], '微信') === 100 && scoreAppMatch(sampleApps[0], 'Weixin.exe') === 92)
  check('应用搜索排序取最佳匹配', searchApps(sampleApps, 'cursor')[0]?.target === 'D:\\cursor\\Cursor.exe')
  const { findAmbiguousApps } = await import('./src/lib/tools/cuAppRegistry.ts')
  check('通用修饰词惩罚：精确匹配优先于带前后缀的相似名', scoreAppMatch(sampleApps[0], '微信') === 100 && scoreAppMatch({ name: '企业微信', target: 'WXWork.exe', exe: 'WXWork.exe', source: 'shortcut' }, '微信') === 35)
  check('通用歧义检测：多候选相近时返回候选列表', findAmbiguousApps([{ name: '百度网盘', target: 'a.exe' }, { name: '夸克网盘', target: 'b.exe' }, { name: '微信', target: 'c.exe' }], '网盘').length === 2)
  check('精确匹配优先：QQ 与 QQ邮箱/腾讯QQ 并存时选 QQ；只有弱包含时返回候选不静默选', searchApps([{ name: 'QQ邮箱', target: 'm.lnk', exe: 'QQMail.exe' }, { name: '腾讯QQ', target: 'q.lnk', exe: '' }, { name: 'QQ', target: 'qq.lnk', exe: 'D:\\QQ.exe' }], 'QQ', 1)[0]?.name === 'QQ'
    && findAmbiguousApps([{ name: 'QQ邮箱', target: 'm.lnk', exe: 'QQMail.exe' }, { name: '腾讯QQ', target: 'q.lnk', exe: '' }], 'QQ').length === 2)
  check('应用名清洗：打开QQ客户端/微信电脑版 命中主应用', scoreAppMatch({ name: 'QQ', target: 'qq.lnk', exe: 'QQ.exe', source: 'shortcut' }, '打开QQ客户端') === 100 && scoreAppMatch({ name: '微信', target: 'w.lnk', exe: 'Weixin.exe', source: 'shortcut' }, '微信电脑版') === 100)
  if (process.platform === 'win32') {
    resetComputerUseAbort()
    const appList = await runComputerUse({ action: 'apps' })
    check('apps 自动发现本机开始菜单/注册表应用', appList.ok === true && appList.summary.includes('本机应用清单'), appList.for_model)
    const fa = await runComputerUse({ action: 'focus_app', target: 'notepad.exe' })
    check('focus_app 一步聚焦应用并返回控件树', fa.ok === true && fa.summary.includes('已聚焦'), fa.for_model)
    const crop = await runComputerUse({ action: 'screenshot', match: 'Notepad', path: join(OUT, 'win_crop.png') })
    check('screenshot 支持按窗口标题裁剪局部截图', crop.ok === true && crop.for_model.includes('局部截图'), crop.for_model?.slice(0, 160))
    await runComputerUse({ action: 'clipboard', text: '文件传输助手-进入微信-你好世界' })
    const cbRead = await runComputerUse({ action: 'clipboard' })
    check('daemon UTF-8 中文参数读写不乱码', cbRead.ok === true && cbRead.for_model.includes('文件传输助手-进入微信-你好世界'), cbRead.for_model)
    const beforeWins = await runComputerUse({ action: 'windows', match: 'Notepad' })
    const relaunch = await runComputerUse({ action: 'launch', target: 'notepad.exe' })
    const afterWins = await runComputerUse({ action: 'windows', match: 'Notepad' })
    const winCountOf = (r) => Number(/已列出 (\d+) 个窗口/.exec(String(r?.summary || ''))?.[1] || 0)
    check('已运行实例优先复用激活而非重复多开', relaunch.ok === true && winCountOf(beforeWins) >= 1 && winCountOf(afterWins) <= winCountOf(beforeWins), `${relaunch.summary} before=${winCountOf(beforeWins)} after=${winCountOf(afterWins)}`)
  }

  console.log('\n== Freefall 元素表与变化门控（cuElementTable） ==')
  {
    const { formatCuElementLines, cuElementsSignature, shouldSkipExternalReplan, resetCuElementTableForTest } = await import('./src/lib/tools/cuElementTable.ts')
    resetCuElementTableForTest()
    const items = [
      { id: 'e1', type: 'Edit', name: '搜\u200b索', x: 100, y: 200, w: 120, h: 30 },
      { id: 'e2', type: 'Button', name: '发送', x: 500, y: 800, w: 60, h: 30, enabled: true },
    ]
    const lines = formatCuElementLines(items)
    check('Freefall #N 紧凑清单格式且剥离零宽字符', lines.includes('#1 Edit "搜索" @160,215') && lines.includes('#2 Button "发送" @530,815'), lines)
    const sig = cuElementsSignature(items)
    check('控件签名对名称/位置敏感', sig !== cuElementsSignature([{ ...items[0], y: 210 }, items[1]]))
    const areas = []
    check('<2% 光标/计数器小变化跳过 replan', shouldSkipExternalReplan({ changedArea: 0.01, changedRect: [10, 10, 4, 2], changingAreas: areas }).skip === true)
    check('新区域首次变化不跳过', shouldSkipExternalReplan({ changedArea: 0.1, changedRect: [100, 100, 200, 150], elementsSig: sig, prevElementsSig: sig, changingAreas: areas }).skip === false)
    check('同一动画区域且控件表未变时跳过 replan', shouldSkipExternalReplan({ changedArea: 0.1, changedRect: [110, 105, 180, 140], elementsSig: sig, prevElementsSig: sig, changingAreas: areas }).reason === 'same_elements_in_changing_area')
    check('同一区域但控件表已变时不跳过', shouldSkipExternalReplan({ changedArea: 0.1, changedRect: [110, 105, 180, 140], elementsSig: sig + 'x', prevElementsSig: sig, changingAreas: areas }).skip === false)
  }

  console.log('\n== 感知源抽象层（CuPerceptionSource） ==')
  const { LocalDaemonPerceptionSource, createCuPerceptionSource } = await import('./src/lib/tools/cuPerception.ts')
  const calls = []
  let alive = true
  const mockSrc = createCuPerceptionSource('realtime_video', { call: async (req) => { calls.push(req); return { ok: true } }, isAlive: () => alive })
  check('工厂未识别的类型安全回退本地 daemon', mockSrc instanceof LocalDaemonPerceptionSource && mockSrc.kind === 'local_daemon')
  await mockSrc.activate('convA')
  await mockSrc.activate('convA')
  check('activate 幂等开启接管监听', calls.filter((c) => c.op === 'arm').length === 1 && mockSrc.status().armed === true)
  check('arm 携带宿主 exe 路径以放行 Electron 渲染进程窗口', calls.find((c) => c.op === 'arm')?.host_exe === process.execPath)
  check('驻留监听期内再次激活会清零残留接管标志', calls.filter((c) => c.op === 'reset').length === 1)
  mockSrc.noteTakeover('mouse_button', 'convA')
  check('接管状态记录正确', mockSrc.status().takeover?.kind === 'mouse_button')
  mockSrc.acknowledge()
  check('确认后接管状态复位', mockSrc.status().takeover === null)
  alive = false
  await mockSrc.deactivate()
  check('daemon 不在线时 deactivate 安全清理状态', mockSrc.status().armed === false && mockSrc.status().active_conv === '')

  console.log('\n== Computer Use 思考档位自动路由（外部主档不变，CU 内部高效选档） ==')
  const { resolveCuInitialThinkLevel, resolveCuNextThinkLevel } = await import('./src/lib/agent/cuThinkRoute.ts')
  check('CU 单步直达首轮 → off', resolveCuInitialThinkLevel('看看我现在屏幕上是什么', 'auto', false) === 'off')
  check('CU 复杂多步首轮最多降到 low（不再用 medium）', resolveCuInitialThinkLevel('先把 Excel 里的数据整理一下，然后发到微信文件传输助手', 'auto', false) === 'low')
  check('手动 persistent 档 CU 单步首轮内部降 off', resolveCuInitialThinkLevel('帮我打开微信', 'persistent', true) === 'off')
  check('手动 xhigh 档复杂 CU 首轮内部降 low', resolveCuInitialThinkLevel('先整理表格然后发到微信文件传输助手', 'xhigh', true) === 'low')
  check('CU 会话内「继续」也按 CU 降 off，普通会话「继续」不动', resolveCuInitialThinkLevel('继续', 'persistent', true, true) === 'off' && resolveCuInitialThinkLevel('继续', 'persistent', true, false) === null)
  check('用户主档已是 off 时简单单步保持 off，复杂多步首轮单次 payload 临时 low，已是 low 时保持 low', resolveCuInitialThinkLevel('帮我打开微信', 'off', true) === null && resolveCuInitialThinkLevel('先整理表格然后发到微信', 'off', true) === 'low' && resolveCuInitialThinkLevel('先整理表格然后发到微信', 'low', true) === null)
  check('主档 off 的非 CU 普通聊天复杂句不会被改成 low', resolveCuInitialThinkLevel('先把这份代码整理一下然后解释原理', 'off', true, false) === null)
  check('截图感知后降 off', resolveCuNextThinkLevel([{ name: 'cu_desktop', args: { action: 'screenshot' } }], 'high', true) === 'off')
  check('宏回放降 off', resolveCuNextThinkLevel([{ name: 'cu_desktop', args: { action: 'macro_run', name: 'x' } }], 'medium', false) === 'off')
  check('persistent 主档下点击/激活循环内部降 off', resolveCuNextThinkLevel([{ name: 'cu_desktop', args: { action: 'activate', match: '微信' } }], 'persistent', true) === 'off')
  check('persistent 主档下 apps/wait_for 也内部降 off（防长思考）', resolveCuNextThinkLevel([{ name: 'cu_desktop', args: { action: 'apps' } }], 'persistent', true) === 'off' && resolveCuNextThinkLevel([{ name: 'cu_desktop', args: { action: 'wait_for' } }], 'persistent', true) === 'off')
  check('混合工作区工具回到用户主档（不误判）', resolveCuNextThinkLevel([{ name: 'cu_desktop', args: { action: 'screenshot' } }, { name: 'ws_read_file', args: {} }], 'high', true) === null)

  console.log('\n== 对话全链路：桌面意图首轮直达 + 截图图片下发前端 ==')
  const { createServer } = await import('node:http')
  const { startServer } = await import('./src/index.ts')
  const chatDir = mkdtempSync(join(tmpdir(), 'aivoice-cu-chat-'))
  const chatToken = 'cutoken'
  let upstreamCalls = 0
  let firstHadCu = false
  let secondHasImage = false
  const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
  const upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const payload = JSON.parse(raw)
    upstreamCalls++
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (upstreamCalls === 1) {
      firstHadCu = payload.tools?.some((t) => t.function?.name === 'cu_desktop') === true
      sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_cu', type: 'function', function: { name: 'cu_desktop', arguments: '{"action":"screenshot"}' } }] } }] })
      sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
    } else {
      secondHasImage = payload.messages?.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url' && p.image_url?.url?.startsWith('data:image/'))) === true
      sse(res, { choices: [{ delta: { content: '已看到屏幕' }, finish_reason: 'stop' }] })
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  writeFileSync(join(chatDir, 'config.json'), JSON.stringify({
    access_token: chatToken, model: 'gpt-4o', active: { provider: 'fake', model: 'gpt-4o' },
    providers: [{ id: 'fake', name: 'fake', base_url: `http://127.0.0.1:${upstream.address().port}/v1`, api_key: 'k', models: ['gpt-4o'], model_meta: {} }],
    perm_mode: 'full', skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))
  const chatSrv = await startServer({ port: 0, dataDir: chatDir, host: '127.0.0.1' })
  try {
    const res = await fetch(`http://127.0.0.1:${chatSrv.port}/api/chat/start`, {
      method: 'POST',
      headers: { 'X-Access-Token': chatToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cu_mode: true, conv_id: 'cuconv', tools: true, messages: [{ role: 'user', content: '看看我现在屏幕上是什么' }] }),
    })
    const sseText = await res.text()
    const toolLine = sseText.split('\n').find((l) => l.includes('"cu_desktop"') && l.includes('"images"')) || ''
    check('首轮直接下发 cu_desktop（免 ws_tool_search 往返）', firstHadCu && upstreamCalls === 2, `calls=${upstreamCalls}`)
    check('模型第二轮收到屏幕视觉图片', secondHasImage)
    check('SSE tool 事件携带截图 images 供前端展示', toolLine.includes('data:image/'), toolLine.slice(0, 160))
    check('最终回答正常返回', sseText.includes('已看到屏幕'))
  } finally {
    await chatSrv.close()
    await new Promise((r) => upstream.close(r))
    try { rmSync(chatDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* Windows SQLite 句柄延迟释放 */ }
  }

  console.log('\n== 对话全链路：CU 流式 batch 边生成边执行 + 普通聊天零影响 ==')
  const { onComputerUseLive: onLiveForStream } = await import('./src/lib/tools/computerUse.ts')
  let firstStepDoneAt = 0
  let streamEndedAt = 0
  let sawCuDirective = false
  let normalChatHadCuDirective = true
  const cuPayloadEfforts = []
  let normalPayloadEffort = ''
  const sseSrv = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const payload = JSON.parse(raw)
    const isNormalChat = JSON.stringify(payload.messages).includes('重构 TypeScript')
    if (isNormalChat) {
      normalPayloadEffort = String(payload.reasoning_effort || '')
      normalChatHadCuDirective = JSON.stringify(payload.messages).includes('桌面操控模式 cuMode')
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      sse(res, { choices: [{ delta: { content: '普通代码建议' }, finish_reason: 'stop' }] })
      res.end('data: [DONE]\n\n')
      return
    }
    sawCuDirective = JSON.stringify(payload.messages).includes('桌面操控模式 cuMode')
    cuPayloadEfforts.push(String(payload.reasoning_effort || ''))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (!sawCuDirective || streamEndedAt) {
      sse(res, { choices: [{ delta: { content: sawCuDirective ? '流式批量已完成' : 'ok' }, finish_reason: 'stop' }] })
      res.end('data: [DONE]\n\n')
      return
    }
    sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_sb', type: 'function', function: { name: 'cu_desktop', arguments: '{"action":"batch","steps":[{"action":"wait","timeout_ms":40},{"action":"ping"},' } }] } }] })
    await new Promise((r) => setTimeout(r, 180))
    sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"action":"wait","timeout_ms":10}]}' } }] } }] })
    sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
    streamEndedAt = Date.now()
    res.end('data: [DONE]\n\n')
  })
  await new Promise((r) => sseSrv.listen(0, '127.0.0.1', r))
  const sseDir = mkdtempSync(join(tmpdir(), 'aivoice-cu-stream-'))
  writeFileSync(join(sseDir, 'config.json'), JSON.stringify({
    access_token: chatToken, model: 'gpt-4o', active: { provider: 'fake', model: 'gpt-4o' },
    providers: [{ id: 'fake', name: 'fake', base_url: `http://127.0.0.1:${sseSrv.address().port}/v1`, api_key: 'k', models: ['gpt-4o'], model_meta: {} }],
    perm_mode: 'full', skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))
  const sseSrvApp = await startServer({ port: 0, dataDir: sseDir, host: '127.0.0.1' })
  const offStreamLive = onLiveForStream((ev) => {
    if (ev.phase === 'done' && ev.action === 'ping' && !firstStepDoneAt) firstStepDoneAt = Date.now()
  })
  try {
    const r1 = await fetch(`http://127.0.0.1:${sseSrvApp.port}/api/chat/start`, {
      method: 'POST',
      headers: { 'X-Access-Token': chatToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cu_mode: true, conv_id: 'custream', tools: true, thinking: 'persistent', messages: [{ role: 'user', content: '帮我操作电脑执行批量测试' }] }),
    })
    const text1 = await r1.text()
    check('CU 会话注入桌面操控纪律', sawCuDirective)
    check('上游流尚未结束时首步已提前执行', firstStepDoneAt > 0 && streamEndedAt > 0 && firstStepDoneAt < streamEndedAt, `first=${firstStepDoneAt} end=${streamEndedAt}`)
    check('流式批量汇总返回完成', text1.includes('流式批量已完成') && text1.includes('流式'), text1.slice(-400))
    check('persistent 主档下 CU 首轮降 low、后续轮降 off(none)', JSON.stringify(cuPayloadEfforts) === JSON.stringify(['low', 'none']), JSON.stringify(cuPayloadEfforts))

    const r2 = await fetch(`http://127.0.0.1:${sseSrvApp.port}/api/chat/start`, {
      method: 'POST',
      headers: { 'X-Access-Token': chatToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ conv_id: 'normalchat', tools: true, thinking: 'persistent', messages: [{ role: 'user', content: '帮我重构 TypeScript 代码' }] }),
    })
    const text2 = await r2.text()
    check('普通编程对话不注入 CU 纪律且正常回复', normalChatHadCuDirective === false && text2.includes('普通代码建议'))
    check('普通编程对话 persistent 主档保持 high 不降档', normalPayloadEffort === 'high', normalPayloadEffort)
  } finally {
    offStreamLive()
    await sseSrvApp.close()
    await new Promise((r) => sseSrv.close(r))
    try { rmSync(sseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* ignore */ }
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}

if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') {
  console.log('CI 云端环境无交互桌面会话，跳过真机鼠标键盘/记事本操控测试（本地 npm test 覆盖）')
  process.exit(0)
}

main().catch((e) => { console.error(e); process.exit(2) })
