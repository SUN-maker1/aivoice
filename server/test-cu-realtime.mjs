// Computer Use Realtime 引擎纯离线契约测试（本地 mock WebSocket，不访问外部 API、不触碰桌面键鼠）：
// 覆盖 DashScope Manual commit→committed→response.create 时序、OpenAI Realtime 协议形状、
// function_call_output 全配对、超时 desync 防串包、常驻会话跨用户轮复用、多写动作安全推迟。
import assert from 'node:assert/strict'
import { WebSocketServer } from 'ws'
const ALL_WSS = []
class TrackedWSS extends WebSocketServer {
  constructor(opts) { super(opts); ALL_WSS.push(this) }
}
import { pickLocateModel } from './src/lib/tools/cuVisionLocate.ts'
import { pickCuDecideModel } from './src/lib/llm/cuDecide.ts'
import {
  CuRealtimeSession, realtimeWsUrl, detectRealtimeProtocol, isRealtimeModelName,
  runCuRealtimeTurn, _resetCuRealtimePoolForTest, mapRtToolToDesktop, cuRealtimeDownInfo,
  canFastDeliverVerifiedSend,
} from './src/lib/tools/cuRealtime.ts'

let pass = 0
let fail = 0
const check = (label, condOrFn) => {
  try {
    const ok = typeof condOrFn === 'function' ? condOrFn() : condOrFn
    if (!ok) throw new Error('断言为 false')
    pass++
    console.log(`  [PASS] ${label}`)
  } catch (e) {
    fail++
    console.log(`  [FAIL] ${label} -- ${e?.message || e}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function startMockServer(onConn) {
  return new Promise((resolve) => {
    const wss = new TrackedWSS({ host: '127.0.0.1', port: 0 })
    wss.on('listening', () => resolve({ wss, port: wss.address().port, close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(r) }) }))
    wss.on('connection', (sock) => onConn(sock))
  })
}

const FAKE_JPEG = Buffer.alloc(2048, 7).toString('base64')

async function testProtocolBasics() {
  console.log('\n== 协议地址与类型判断 ==')
  check('百炼 compatible-mode URL 推导为 /api-ws/v1/realtime', realtimeWsUrl('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.8-omni-flash-realtime') === 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime')
  check('百炼 WorkspaceId 完整 WS 路径保留', realtimeWsUrl('https://ws123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime', 'm1').includes('wss://ws123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=m1'))
  check('OpenAI Realtime 地址走 /v1/realtime', realtimeWsUrl('https://api.openai.com/v1', 'gpt-realtime', 'openai') === 'wss://api.openai.com/v1/realtime?model=gpt-realtime')
  check('协议识别：gpt-realtime → openai，qwen → dashscope', detectRealtimeProtocol('https://api.openai.com/v1', 'gpt-realtime-1') === 'openai' && detectRealtimeProtocol('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.8-omni-flash-realtime') === 'dashscope')
  check('realtime 模型名识别', isRealtimeModelName('qwen3.8-omni-flash-realtime') && !isRealtimeModelName('qwen3.5-flash'))

  check('批量步骤 0~1000 归一化坐标按 RT 帧 meta 换算物理坐标并去除 relative', (() => {
    const r = mapRtToolToDesktop('batch', { steps: [{ action: 'click', x: 100, y: 50 }, { action: 'click_text', text: '发送' }] }, { scale: 2, ox: 100, oy: 40, hwnd: 555, width: 1000, height: 1000 })
    return r && r.steps[0].x === 300 && r.steps[0].y === 140 && r.steps[0].hwnd === 555 && r.steps[1].action === 'click' && r.steps[1].target === '发送'
  })())
  check('多屏负坐标副屏窗口帧与跨双屏全桌面帧：同一归一化公式映射正确（不受旧 calib 影响）', (() => {
    const winMeta = { scale: 1.5, ox: -2497, oy: -120, width: 960, height: 671 }
    const fakeCalib = { sx: 0.5, bx: 999, sy: 0.5, by: 999 }
    const a = mapRtToolToDesktop('click', { x: 250, y: 500 }, winMeta, fakeCalib)
    // physW = 960*1.5 = 1440, physH = 671*1.5 = 1006.5 → x = -2497 + 0.25*1440 = -2137, y = -120 + 0.5*1006.5 ≈ 383
    const fullMeta = { scale: 4480 / 960, ox: -2560, oy: -20, width: 960, height: 343 }
    const b = mapRtToolToDesktop('click', { x: 500, y: 500 }, fullMeta)
    // 全屏中心：x = -2560 + 0.5*4480 = -320
    return a.x === -2137 && a.y === Math.round(-120 + 503.25) && b.x === -320
  })())

  check('key 的 files 通用文件剪贴板参数在 RT 映射与 batch 中原样保留（不写死软件）', (() => {
    const k = mapRtToolToDesktop('key', { keys: 'ctrl+v', files: ['C:\\a b\\测试.xlsx'] }, null)
    const b = mapRtToolToDesktop('batch', { steps: [{ action: 'key', keys: 'ctrl+v', files: ['C:\\a.xlsx'] }, { action: 'key', keys: 'enter' }] }, null)
    return k && k.action === 'key' && k.keys === 'ctrl+v' && k.files?.[0] === 'C:\\a b\\测试.xlsx'
      && b?.steps?.[0]?.files?.[0] === 'C:\\a.xlsx' && b?.steps?.[1]?.keys === 'enter'
  })())
  check('key/clipboard 带不存在文件在本地 0ms 拒绝，不按键也不写剪贴板', await (async () => {
    const { runComputerUse, isComputerUseDangerous } = await import('./src/lib/tools/computerUse.ts')
    const r1 = await runComputerUse({ action: 'key', keys: 'ctrl+v', files: ['C:/__skydive_not_exists_9f2c__.xlsx'] }, {})
    const r2 = await runComputerUse({ action: 'clipboard', files: ['C:/__skydive_not_exists_9f2c__.xlsx'] }, {})
    return r1?.ok === false && /找不到文件/.test(String(r1.summary))
      && r2?.ok === false && /找不到文件/.test(String(r2.summary))
      && isComputerUseDangerous({ action: 'clipboard', files: ['C:/a.xlsx'] }) === true
  })())
}

async function testDashscopeManual() {
  console.log('\n== DashScope WS Manual：commit → committed → response.create 严格时序 ==')
  const wire = []
  let sessionCfg = null
  const mock = await startMockServer((sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      wire.push('c:' + m.type)
      if (m.type === 'session.update') { sessionCfg = m.session; sock.send(JSON.stringify({ type: 'session.updated' })) }
      else if (m.type === 'input_audio_buffer.commit') {
        setTimeout(() => { wire.push('s:committed'); sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' })) }, 25)
      } else if (m.type === 'response.create') {
        sock.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_ds_1' } }))
        sock.send(JSON.stringify({ type: 'response.text.delta', response_id: 'resp_ds_1', delta: '我先点确定' }))
        sock.send(JSON.stringify({ type: 'response.function_call_arguments.delta', response_id: 'resp_ds_1', call_id: 'c1', delta: '{"text":"确' }))
        sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: 'resp_ds_1', call_id: 'c1', name: 'click_text', arguments: '{"text":"确定"}' }))
        sock.send(JSON.stringify({
          type: 'response.done',
          response: { id: 'resp_ds_1', status: 'completed', usage: { prompt_tokens: 120, completion_tokens: 8 }, output: [{ type: 'function_call', call_id: 'c1', name: 'click_text', arguments: '{"text":"确定"}' }] },
        }))
      }
    })
  })
  try {
    const sess = new CuRealtimeSession(realtimeWsUrl(`http://127.0.0.1:${mock.port}/compatible-mode/v1`, 'qwen-test'), 'k', { instructions: 'x' })
    await sess.start()
    check('start 预热只 append 静音不 commit（不产生游离 committed 事件）', !wire.includes('c:input_audio_buffer.commit'))
    check('session.update 配置 turn_detection:null 与 modalities ["text"]', sessionCfg && sessionCfg.turn_detection === null && JSON.stringify(sessionCfg.modalities) === '["text"]')

    sess.appendImage(FAKE_JPEG, { scale: 1.5, ox: 10, oy: 20, hwnd: 77 })
    const r = await sess.ask('点击确定')
    const cIdx = wire.indexOf('s:committed')
    const rIdx = wire.indexOf('c:response.create')
    check('严格先 commit、等 committed、再发 response.create', cIdx >= 0 && rIdx > cIdx, wire.join(' → '))
    check('工具调用经 args.done + response.output 合并去重后为 1 个', r.toolCalls.length === 1 && r.toolCalls[0].name === 'click_text' && r.toolCalls[0].args.text === '确定')
    check('text delta 完整汇总且 frameMeta 对应该帧', r.text === '我先点确定' && sess.frameMeta?.scale === 1.5 && sess.frameMeta?.ox === 10)
    check('image commit 计入 videoTurns', sess.videoTurns === 1 && r.usage?.prompt_tokens === 120)
    // 回归：服务端 committed 后音频缓冲即清空，下一轮发图前必须重新补静音，
    // 否则真实 DashScope 会拒绝 input_image_buffer.append（Error append image before append audio.）
    const audioAppendsBefore = wire.filter((w) => w === 'c:input_audio_buffer.append').length
    sess.appendImage(FAKE_JPEG, { scale: 1.5, ox: 10, oy: 20, hwnd: 77 })
    await sleep(80) // ws.send 异步送达 mock，须等一拍再数线
    const audioAppendsAfter = wire.filter((w) => w === 'c:input_audio_buffer.append').length
    check('committed 后再次发图前自动重补静音', audioAppendsAfter === audioAppendsBefore + 1)
    sess.close()
  } finally {
    await mock.close()
  }
}

async function testOpenAIProtocol() {
  console.log('\n== OpenAI Realtime 协议适配（input_image + output_text + response.done.output 兜底） ==')
  let sessionCfg = null
  const received = []
  const mock = await startMockServer((sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      received.push(m)
      if (m.type === 'session.update') { sessionCfg = m.session; sock.send(JSON.stringify({ type: 'session.updated' })) }
      else if (m.type === 'response.create') {
        // 不发送 function_call_arguments.done，只发 response.output_text.delta 与 response.done.output（官方完整形状）
        sock.send(JSON.stringify({ type: 'response.created', response: { id: 'oai_r1' } }))
        sock.send(JSON.stringify({ type: 'response.output_text.delta', response_id: 'oai_r1', delta: '好' }))
        sock.send(JSON.stringify({ type: 'response.done', response: { id: 'oai_r1', status: 'completed', output: [{ type: 'function_call', call_id: 'oai_c1', name: 'click', arguments: '{"x":12,"y":34}' }] } }))
      }
    })
  })
  try {
    const url = realtimeWsUrl('https://api.openai.com/v1', 'gpt-realtime', 'openai')
    // 测试用 ws:// 直连本地 mock
    const localUrl = url.replace('wss://api.openai.com', `ws://127.0.0.1:${mock.port}`)
    const sess = new CuRealtimeSession(localUrl, 'k', { protocol: 'openai', instructions: 'x' })
    await sess.start()
    check('OpenAI session.update 使用 type=realtime / output_modalities / 嵌套 audio.input.turn_detection', sessionCfg?.type === 'realtime' && JSON.stringify(sessionCfg.output_modalities) === '["text"]' && sessionCfg.audio?.input?.turn_detection === null)
    sess.appendImage(FAKE_JPEG, { scale: 2, ox: 0, oy: 0 })
    sess.appendImage(FAKE_JPEG, { scale: 2, ox: 0, oy: 0 })
    const r = await sess.ask('点一下')
    const imgItems = received.filter((m) => m.type === 'conversation.item.create' && m.item?.content?.some?.((p) => p.type === 'input_image'))
    check('OpenAI 图像走 conversation.item.create + input_image（不走 input_image_buffer）', imgItems.length === 2 && !received.some((m) => String(m.type).includes('input_image_buffer')))
    check('OpenAI 无音频缓冲时不做空 commit', !received.some((m) => m.type === 'input_audio_buffer.commit'))
    check('旧图像 item 通过 conversation.item.delete 裁剪防膨胀', received.some((m) => m.type === 'conversation.item.delete'))
    check('仅从 response.done.output 也能完整解析 function_call', r.toolCalls.length === 1 && r.toolCalls[0].id === 'oai_c1' && r.toolCalls[0].args.y === 34)
    check('response.output_text.delta 被识别为正文', r.text === '好')
    sess.close()
  } finally {
    await mock.close()
  }
}

async function testTimeoutDesync() {
  console.log('\n== ask 超时 desync：取消并废弃旧 socket，绝不串包到下一问 ==')
  let sockets = 0
  const mock = await startMockServer((sock) => {
    sockets++
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'response.create' && sockets === 1) {
        // 第一条连接永不回 response.done（模拟卡死超时），超时后模拟迟到响应尝试串包
        setTimeout(() => {
          try {
            sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'late_c', name: 'click', arguments: '{"x":1,"y":1}' }))
            sock.send(JSON.stringify({ type: 'response.done', response: { id: 'late', status: 'completed', output: [] } }))
          } catch { /* socket 已被 terminate */ }
        }, 120)
      }
    })
  })
  try {
    const sess = new CuRealtimeSession(`ws://127.0.0.1:${mock.port}/api-ws/v1/realtime?model=t`, 'k', { instructions: 'x' })
    await sess.start()
    let errName = ''
    try { await sess.ask('慢响应', { timeoutMs: 60 }) } catch (e) { errName = e?.name || '' }
    check('超时抛 CuRealtimeDesyncError 并将会话标记废弃', errName === 'CuRealtimeDesyncError' && sess.isReady === false)
    await sleep(180)
    let secondErr = ''
    try { await sess.ask('下一问') } catch (e) { secondErr = e?.name || '' }
    check('旧 socket 上再次 ask 直接拒绝（绝不接收迟到的 stale tool call）', secondErr === 'CuRealtimeDesyncError')
    sess.close()

    check('第一条连接超时后未污染新连接计数异常', sockets === 1)
  } finally {
    await mock.close()
  }
}

async function testRunTurnLifecycle() {
  console.log('\n== runCuRealtimeTurn：常驻会话跨轮复用、finish/多写动作全配对、坐标按帧换算 ==')
  _resetCuRealtimePoolForTest()
  const RT_MODEL = 'qwen3.8-omni-flash-realtime'
  let connCount = 0
  const perConnEvents = []
  const toolOutputsReceived = []
  const responseCreateTimestamps = []

  const mock = await startMockServer((sock) => {
    connCount++
    sock.send(JSON.stringify({ type: 'session.created' }))
    const idx = perConnEvents.length
    perConnEvents.push([])
    let respSeq = 0
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      perConnEvents[idx].push(m)
      if (m.type === 'conversation.item.create' && m.item?.type === 'function_call_output') toolOutputsReceived.push(m.item)
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') setTimeout(() => sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' })), 10)
      if (m.type === 'response.create') {
        respSeq++
        responseCreateTimestamps.push(Date.now())
        const send = (o) => sock.send(JSON.stringify(o))
        if (connCount === 1 && respSeq === 1) {
          // 用户任务 1 第 1 轮：先点一下
          send({ type: 'response.created', response: { id: 'r1' } })
          send({ type: 'response.text.delta', response_id: 'r1', delta: '我来点击' })
          send({ type: 'response.function_call_arguments.done', response_id: 'r1', call_id: 'c_turn1_click', name: 'click', arguments: '{"x":250,"y":500}' })
          send({ type: 'response.done', response: { id: 'r1', status: 'completed', usage: { prompt_tokens: 100, completion_tokens: 12 }, output: [{ type: 'function_call', call_id: 'c_turn1_click', name: 'click', arguments: '{"x":250,"y":500}' }] } })
        } else if (connCount === 1 && respSeq === 2) {
          // 用户任务 1 第 2 轮：finish（校验 finish 也有配对 output）
          send({ type: 'response.created', response: { id: 'r2' } })
          send({ type: 'response.function_call_arguments.done', response_id: 'r2', call_id: 'c_turn1_fin', name: 'finish', arguments: '{"summary":"已点完目标按钮"}' })
          send({ type: 'response.done', response: { id: 'r2', status: 'completed', usage: { prompt_tokens: 120, completion_tokens: 10 }, output: [{ type: 'function_call', call_id: 'c_turn1_fin', name: 'finish', arguments: '{"summary":"已点完目标按钮"}' }] } })
        } else if (connCount === 1 && respSeq === 3) {
          // 用户任务 2（复用同一 WS）：一次响应发两个写动作，应只执行第一个
          send({ type: 'response.created', response: { id: 'r3' } })
          send({ type: 'response.function_call_arguments.done', response_id: 'r3', call_id: 'c_a', name: 'click', arguments: '{"x":5,"y":5}' })
          send({ type: 'response.function_call_arguments.done', response_id: 'r3', call_id: 'c_b', name: 'click', arguments: '{"x":50,"y":50}' })
          send({ type: 'response.done', response: { id: 'r3', status: 'completed', usage: { prompt_tokens: 90, completion_tokens: 15 }, output: [
            { type: 'function_call', call_id: 'c_a', name: 'click', arguments: '{"x":5,"y":5}' },
            { type: 'function_call', call_id: 'c_b', name: 'click', arguments: '{"x":50,"y":50}' },
          ] } })
        } else {
          send({ type: 'response.created', response: { id: 'r4' } })
          send({ type: 'response.function_call_arguments.done', response_id: 'r4', call_id: 'c_fin2', name: 'finish', arguments: '{"summary":"已按最新画面完成"}' })
          send({ type: 'response.done', response: { id: 'r4', status: 'completed', usage: { prompt_tokens: 80, completion_tokens: 8 }, output: [{ type: 'function_call', call_id: 'c_fin2', name: 'finish', arguments: '{"summary":"已按最新画面完成"}' }] } })
        }
      }
    })
  })

  const toolCallsMade = []
  const events = []
  const baseUrl = `http://127.0.0.1:${mock.port}/compatible-mode/v1`
  const cfg = {
    model: RT_MODEL,
    active: { provider: 'fake', model: RT_MODEL },
    providers: [{ id: 'fake', name: 'fake', base_url: baseUrl, api_key: 'sk-test', models: [RT_MODEL] }],
  }
  const captureStub = async () => ({ b64: FAKE_JPEG, meta: { scale: 2, ox: 100, oy: 50, hwnd: 999, width: 960, height: 600 }, settleMs: 80, obsMs: 120 })
  const runTool = async (args) => {
    toolCallsMade.push(args)
    await sleep(10)
    return { ok: true, summary: '点击完成', label: '桌面 › 鼠标点击' }
  }

  try {
    const r1 = await runCuRealtimeTurn({ cfg, model: RT_MODEL, convId: 'conv_rt_1', userText: '点一下', runTool, emit: (e) => events.push(e), isCancelled: () => false, _captureFrame: captureStub })
    await sleep(30)
    check('任务 1 成功 finish 交付且文本不重复', r1?.ok === true && r1.text === '已点完目标按钮')
    check('坐标按当前帧 meta（0~1000 归一化 + scale=2, ox=100, oy=50）换算为物理坐标并传 hwnd/observe:false', toolCallsMade.length === 1 && toolCallsMade[0].x === 580 && toolCallsMade[0].y === 650 && toolCallsMade[0].hwnd === 999 && toolCallsMade[0].observe === false)
    check('usage 累计真实 prompt/completion token', r1?.usage.prompt === 220 && r1?.usage.completion === 22)
    check('模型过程旁白走 commentary，不往正文 delta 灌两遍', events.some((e) => e.status === 'commentary') && !events.some((e) => e.delta))
    check('finish 工具调用也收到配对的 function_call_output', toolOutputsReceived.some((o) => o.call_id === 'c_turn1_fin'))

    const r2 = await runCuRealtimeTurn({ cfg, model: RT_MODEL, convId: 'conv_rt_1', userText: '再点一下', runTool, emit: (e) => events.push(e), isCancelled: () => false, _captureFrame: captureStub })
    await sleep(30)
    check('同一 convId 第二轮复用常驻 WebSocket（未重新握手建连）', connCount === 1)
    check('同一响应两个写动作只执行第一个，其余推迟', toolCallsMade.length === 2 && r2?.ok === true)
    check('被推迟的第二个写动作也收到 function_call_output', toolOutputsReceived.some((o) => o.call_id === 'c_a') && toolOutputsReceived.some((o) => o.call_id === 'c_b'))
  } finally {
    _resetCuRealtimePoolForTest()
    await mock.close()
  }
}

async function testVadSessionProtocol() {
  console.log('\n== VAD 语音全双工会话协议（真音频 append、帧不手动 commit、工具回传后 commit+续答） ==')
  const seen = []
  let sessionCfg = null
  const mock = await startMockServer((sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      seen.push(m.type)
      if (m.type === 'session.update') { sessionCfg = m.session; sock.send(JSON.stringify({ type: 'session.updated' })) }
      else if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
    })
  })
  const dispatched = []
  try {
    const sess = new CuRealtimeSession(`ws://127.0.0.1:${mock.port}/api-ws/v1/realtime?model=qwen-vad`, 'k', {
      instructions: 'v', turnDetection: { type: 'server_vad', silence_duration_ms: 650 }, audioOut: true, autoResponse: true,
      onToolCalls: (calls) => { dispatched.push(...calls) },
    })
    await sess.start()
    check('VAD session.update 携带 server_vad 与 modalities ["text","audio"]', sessionCfg?.turn_detection?.type === 'server_vad' && JSON.stringify(sessionCfg.modalities) === '["text","audio"]')
    sess.appendAudio(Buffer.alloc(3200).toString('base64'))
    sess.appendImage(FAKE_JPEG, { scale: 1, ox: 0, oy: 0 })
    await sleep(30)
    check('语音帧只 append 不 commit（由 VAD 语音轮自动提交）', seen.includes('input_audio_buffer.append') && seen.includes('input_image_buffer.append') && !seen.includes('input_audio_buffer.commit'))

    // 模拟服务端自动 VAD 响应：工具调用 + response.done（由真实 WS 发回客户端）
    const callDone = new Promise((resolve) => {
      const orig = dispatched.length
      const iv = setInterval(() => { if (dispatched.length > orig) { clearInterval(iv); resolve() } }, 10)
    })
    const serverSock = [...(mock.wss.clients || [])][0]
    serverSock.send(JSON.stringify({ type: 'response.created', response: { id: 'vr1' } }))
    serverSock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: 'vr1', call_id: 'v_call_1', name: 'key', arguments: '{"keys":"enter"}' }))
    serverSock.send(JSON.stringify({ type: 'response.done', response: { id: 'vr1', status: 'completed', output: [{ type: 'function_call', call_id: 'v_call_1', name: 'key', arguments: '{"keys":"enter"}' }] } }))
    await Promise.race([callDone, sleep(1000)])
    check('VAD 自动响应的工具调用派发到 onToolCalls', dispatched.length === 1 && dispatched[0].name === 'key' && dispatched[0].args.keys === 'enter')

    sess.addToolOutput('v_call_1', '已按回车')
    await sess.continueAfterToolOutputs()
    await sleep(30)
    check('VAD 下工具结果 function_call_output 后直接 response.create（不手动 commit 静音缓冲）', !seen.includes('input_audio_buffer.commit') && seen[seen.length - 1] === 'response.create')
    sess.close()
  } finally {
    await mock.close()
  }
}

async function testVoiceBridgeEndToEnd() {
  console.log('\n== /api/cu/voice 语音全双工桥端到端（真 WS 服务 + 模拟上游千问，不碰键鼠） ==')
  const { startServer } = await import('./src/index.ts')
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { WebSocket: ClientWS } = await import('ws')

  const RT_MODEL = 'qwen3.8-omni-flash-realtime'
  let audioAppends = 0
  let committedCount = 0
  const upstreamGotItems = []
  let upRespSeq = 0
  let sessionTurnDetection = ''

  const upstreamMock = await startMockServer((sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') {
        sessionTurnDetection = String(m.session?.turn_detection?.type || '')
        sock.send(JSON.stringify({ type: 'session.updated' }))
      } else if (m.type === 'input_audio_buffer.append') {
        audioAppends++
        // 收到第 2 次（真麦 PCM，非静音 prime）后模拟服务端 VAD 自动开始一轮响应
        if (audioAppends === 2) {
          setTimeout(() => {
            sock.send(JSON.stringify({ type: 'response.created', response: { id: 'vresp1' } }))
            sock.send(JSON.stringify({ type: 'response.audio.delta', response_id: 'vresp1', delta: Buffer.alloc(960, 1).toString('base64') }))
            sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: 'vresp1', call_id: 'vc_wait', name: 'wait', arguments: '{"ms":60}' }))
            sock.send(JSON.stringify({ type: 'response.done', response: { id: 'vresp1', status: 'completed', output: [{ type: 'function_call', call_id: 'vc_wait', name: 'wait', arguments: '{"ms":60}' }] } }))
          }, 20)
        }
      } else if (m.type === 'input_audio_buffer.commit') {
        committedCount++
        sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
      } else if (m.type === 'conversation.item.create') {
        upstreamGotItems.push(m.item)
      } else if (m.type === 'response.create') {
        upRespSeq++
        // VAD 首轮响应由服务端在收到真麦音频后自动发起（客户端不先调 response.create），
        // 因此工具结果回填后的第一次客户端 response.create 就是续答轮（upRespSeq === 1）
        if (upRespSeq >= 1) {
          const rid = 'vresp_' + upRespSeq
          sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
          sock.send(JSON.stringify({ type: 'response.audio_transcript.delta', response_id: rid, delta: upRespSeq === 1 ? '已经等好啦' : '收到文字指令啦' }))
          sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', usage: { prompt_tokens: 50 }, output: [] } }))
        }
      }
    })
  })

  const dir = mkdtempSync(join(tmpdir(), 'aivoice-cu-voice-'))
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    access_token: 'cu-voice-token', model: RT_MODEL,
    active: { provider: 'fake', model: RT_MODEL },
    providers: [{ id: 'fake', name: 'fake', base_url: `http://127.0.0.1:${upstreamMock.port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }],
    perm_mode: 'bypass', skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))

  const srv = await startServer({ port: 0, dataDir: dir, host: '127.0.0.1' })
  try {
    // 1) 错误口令被拒（全局 auth 中间件在 WS 升级时返回 HTTP 401，或桥内 1008 关闭）
    const badCode = await new Promise((resolve) => {
      const w = new ClientWS(`ws://127.0.0.1:${srv.port}/api/cu/voice?token=wrong&model=${encodeURIComponent(RT_MODEL)}`)
      w.on('unexpected-response', (_req, res) => resolve('http' + res.statusCode))
      w.on('close', (code) => resolve(code))
      w.on('error', () => {})
      setTimeout(() => resolve(0), 3000)
    })
    check('无正确口令连接 /api/cu/voice 被拒绝（HTTP 4xx 或 1008）', /^http4\d\d$/.test(String(badCode)) || badCode === 1008, `result=${badCode}`)

    // 2) 正常连接完成音频上行、VAD 响应、工具执行、工具结果回填与语音续答全链路
    const clientMsgs = []
    let sentAudio = false
    const clientSock = new ClientWS(`ws://127.0.0.1:${srv.port}/api/cu/voice?token=cu-voice-token&model=${encodeURIComponent(RT_MODEL)}&conv_id=vtest1`)
    clientSock.on('message', (d) => {
      try {
        const m = JSON.parse(d.toString())
        clientMsgs.push(m)
        if (m.type === 'cu_voice_ready' && !sentAudio) {
          sentAudio = true
          clientSock.send(JSON.stringify({ type: 'audio', audio: Buffer.alloc(3200, 2).toString('base64') }))
        }
      } catch { /* ignore */ }
    })
    await new Promise((resolve, reject) => {
      clientSock.on('open', resolve)
      clientSock.on('error', reject)
      setTimeout(() => reject(new Error('浏览器 WS 连接超时')), 5000)
    })

    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const gotTranscript = clientMsgs.some((m) => m.type === 'upstream' && m.event?.type === 'response.audio_transcript.delta' && m.event?.delta === '已经等好啦')
      const toolDone = clientMsgs.some((m) => m.type === 'cu_voice_tool' && m.tool === 'wait')
      if (gotTranscript && toolDone) break
      await sleep(50)
    }
    await sleep(100)

    // 3) 悬浮球打字插话：写入文字项 + 附最新屏幕帧后只发一次 response.create 触发新一轮（在连接关闭前测试）
    const beforeItems = upstreamGotItems.length
    const respBefore = upRespSeq
    clientSock.send(JSON.stringify({ type: 'text', text: '把桌面的表格发给文件传输助手', client_msg_id: 'cm_test_1', display_text: '把桌面的表格发给文件传输助手' }))
    const textDeadline = Date.now() + 10000
    while (Date.now() < textDeadline) {
      if (clientMsgs.some((m) => m.type === 'upstream' && m.event?.type === 'response.audio_transcript.delta' && m.event?.delta === '收到文字指令啦')) break
      await sleep(50)
    }
    await sleep(150)
    const textItems = upstreamGotItems.slice(beforeItems)
    const typedItemCount = textItems.filter((it) => it?.type === 'message' && it?.role === 'user' && it?.content?.[0]?.type === 'input_text' && it?.content?.[0]?.text === '把桌面的表格发给文件传输助手').length
    clientSock.close()

    const readyMsg = clientMsgs.find((m) => m.type === 'cu_voice_ready')
    check('收到 cu_voice_ready 且上游会话开启 server_vad', !!readyMsg && sessionTurnDetection === 'server_vad')
    check('麦克风 PCM 音频块已透传到上游 append（不含静音 prime 共 ≥2 次）', audioAppends >= 2)
    check('上游 response.audio.delta 语音包经 upstream 信封转发给浏览器', clientMsgs.some((m) => m.type === 'upstream' && m.event?.type === 'response.audio.delta'))
    check('上游下发的 wait 工具被本地执行并回报成功（未触碰键鼠）', clientMsgs.some((m) => m.type === 'cu_voice_tool' && m.tool === 'wait' && m.ok === true))
    check('工具结果按 function_call_output 回填上游，且触发续答 response.create', upstreamGotItems.some((it) => it?.call_id === 'vc_wait') && upRespSeq >= 1)
    check('语音续答的转录文本回传到浏览器，链路完整闭环', clientMsgs.some((m) => m.type === 'upstream' && m.event?.type === 'response.audio_transcript.delta' && m.event?.delta === '已经等好啦'))
    check('打字插话向会话写入 input_text 用户文字项且未重复写两份', typedItemCount === 1)
    check('打字插话仅触发一次 response.create 并收到对应回复转录', upRespSeq === respBefore + 1 && clientMsgs.some((m) => m.type === 'upstream' && m.event?.type === 'response.audio_transcript.delta' && m.event?.delta === '收到文字指令啦'))
    check('打字插话收到 ok:true 的 cu_voice_text_ack 回执（前端据此才落用户气泡）', clientMsgs.some((m) => m.type === 'cu_voice_text_ack' && m.id === 'cm_test_1' && m.ok === true))
  } finally {
    await srv.close()
    await upstreamMock.close()
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* Windows SQLite 释放延迟 */ }
  }
}

await testProtocolBasics()
await testDashscopeManual()
await testOpenAIProtocol()
await testTimeoutDesync()
await testRunTurnLifecycle()
await testVadSessionProtocol()
await testVoiceBridgeEndToEnd()

async function testConnectErrorsAndRetry() {
  console.log('\n== 握手额度错误不被 1006 覆盖 + 瞬时 1006 自动重试 ==')
  _resetCuRealtimePoolForTest()
  const RT_MODEL = 'qwen3.8-omni-flash-realtime'
  let quotaUpdates = 0
  const qMock = await startMockServer((sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') {
        quotaUpdates++
        sock.send(JSON.stringify({ code: 'AllocationQuota.FreeTierOnly', message: 'The free quota has been exhausted. To continue accessing the model on a paid basis, please complete your payment information (or disable the "use free tier only" mode in the management console if already completed)' }))
        setTimeout(() => sock.terminate(), 120)
      }
    })
  })
  try {
    const s = new CuRealtimeSession(`ws://127.0.0.1:${qMock.port}/api-ws/v1/realtime?model=x`, 'sk-test', { protocol: 'dashscope', instructions: 't' })
    let errMsg = ''
    await s.start().catch((e) => { errMsg = String(e?.message || e) })
    check('start 遇 AllocationQuota 后紧跟 1006：抛真实额度原因而非 code=1006', /免费额度已耗尽/.test(errMsg) && !/code=1006/.test(errMsg), errMsg)
    check('额度类致命错误不降级重发 session.update（仅发 1 次）', quotaUpdates === 1, `updates=${quotaUpdates}`)
    s.close()
  } finally {
    await qMock.close()
  }

  _resetCuRealtimePoolForTest()
  let runQuotaConns = 0
  const qMock3 = await startMockServer((sock) => {
    runQuotaConns++
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') {
        sock.send(JSON.stringify({ code: 'AllocationQuota.FreeTierOnly', message: 'The free quota has been exhausted.' }))
        setTimeout(() => sock.terminate(), 60)
      }
    })
  })
  const cfgQ = { model: RT_MODEL, active: { provider: 'pQ', model: RT_MODEL }, providers: [{ id: 'pQ', name: '千问模拟', base_url: `http://127.0.0.1:${qMock3.port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
  const captureStub = async () => ({ b64: FAKE_JPEG, meta: { scale: 1, ox: 0, oy: 0, hwnd: 1, width: 960, height: 600 }, settleMs: 0, obsMs: 1 })
  try {
    const r = await runCuRealtimeTurn({ cfg: cfgQ, model: RT_MODEL, convId: 'conv_quota_cooldown', userText: '发消息', runTool: async () => ({ ok: true }), emit: () => {}, isCancelled: () => false, _captureFrame: captureStub })
    const down = cuRealtimeDownInfo(cfgQ, RT_MODEL)
    check('runCuRealtimeTurn 额度握手失败返回 null 且只握手 1 次（不盲重 3 次）', r === null && runQuotaConns === 1, `conns=${runQuotaConns}`)
    check('额度失败进 10min 长冷却并记录真实原因', !!down && /免费额度/.test(down.reason) && down.until - Date.now() > 5 * 60_000, JSON.stringify(down))
    const r2 = await runCuRealtimeTurn({ cfg: cfgQ, model: RT_MODEL, convId: 'conv_quota_cooldown2', userText: '再发', runTool: async () => ({ ok: true }), emit: () => {}, isCancelled: () => false, _captureFrame: captureStub })
    check('冷却期内再次调用直接走缓存冷却不再打上游', r2 === null && runQuotaConns === 1, `conns=${runQuotaConns}`)
  } finally {
    _resetCuRealtimePoolForTest()
    await qMock3.close()
  }

  let connCount = 0
  const tMock = await startMockServer((sock) => {
    connCount++
    if (connCount <= 2) { sock.terminate(); return }
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
      if (m.type === 'response.create') {
        sock.send(JSON.stringify({ type: 'response.created', response: { id: 'rt_ok' } }))
        sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: 'rt_ok', call_id: 'c_ok', name: 'finish', arguments: '{"summary":"重连后成功"}' }))
        sock.send(JSON.stringify({ type: 'response.done', response: { id: 'rt_ok', status: 'completed', usage: { prompt_tokens: 10, completion_tokens: 5 }, output: [{ type: 'function_call', call_id: 'c_ok', name: 'finish', arguments: '{"summary":"重连后成功"}' }] } }))
      }
    })
  })
  const cfgT = { model: RT_MODEL, active: { provider: 'pT', model: RT_MODEL }, providers: [{ id: 'pT', name: 'mock', base_url: `http://127.0.0.1:${tMock.port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
  try {
    const r = await runCuRealtimeTurn({ cfg: cfgT, model: RT_MODEL, convId: 'conv_transient_1006', userText: '测试', runTool: async () => ({ ok: true }), emit: () => {}, isCancelled: () => false, _captureFrame: captureStub })
    check('前两次瞬时握手 1006 自动重试，第 3 次连上并完成任务', r?.ok === true && r.text === '重连后成功' && connCount === 3, `ok=${r?.ok} text=${r?.text} conns=${connCount}`)
  } finally {
    _resetCuRealtimePoolForTest()
    await tMock.close()
  }
}
await testConnectErrorsAndRetry()

async function testCoordArrayAndSpatialGuard() {
  console.log('\n== 坐标数组兼容 + 非法坐标拒执行 + 跨手势同点防盲重 ==')
  const meta = { scale: 2, ox: -200, oy: 50, hwnd: 777, width: 960, height: 600 }
  const calib = { sx: 0.8323, bx: 91.8, sy: 0.8376, by: 90.9 }
  const scalar = mapRtToolToDesktop('click', { x: 165, y: 573 }, meta, calib)
  const arr = mapRtToolToDesktop('click', { x: [165, 573], y: [573, 573] }, meta, calib)
  const zero = mapRtToolToDesktop('click', { x: 0, y: 0 }, meta, calib)
  check('数组坐标 x:[165,573],y:[573,573] 按首元素解析（与标量 165,573 等价）', arr.x === scalar.x && arr.y === scalar.y && Number.isFinite(arr.x))
  check('数组坐标不再坍缩到 (0,0) 归一化后的固定点', arr.x !== zero.x || arr.y !== zero.y)
  check('batch 内数组坐标同样按 0~1000 归一化换算', (() => {
    const b = mapRtToolToDesktop('batch', { steps: [{ action: 'click', x: [165, 573], y: [573, 573] }] }, meta, null)
    return Number.isFinite(b.steps[0].x) && b.steps[0].x === Math.round(-200 + (165 / 1000) * 960 * 2)
  })())

  // 模拟模型连续下发：1.click(标量) → 2.double_click(近邻点绕手势) → 3.click(再绕回) → 第3次同桶落点应被拦截，最后 finish
  _resetCuRealtimePoolForTest()
  let respSeq = 0
  const scripted = [
    { name: 'click', args: { x: 200, y: 300 } },
    { name: 'double_click', args: { x: 202, y: 301 } },
    { name: 'double_click', args: { x: [201, 573], y: [573, 573] } },
    { name: 'finish', args: { summary: '验证结束' } },
  ]
  const mock = await startMockServer((sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
      if (m.type === 'response.create') {
        const item = scripted[Math.min(respSeq++, scripted.length - 1)]
        const rid = 'rg_' + respSeq
        sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
        sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'c_' + rid, name: item.name, arguments: JSON.stringify(item.args) }))
        sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: [{ type: 'function_call', call_id: 'c_' + rid, name: item.name, arguments: JSON.stringify(item.args) }] } }))
      }
    })
  })
  const RT_MODEL = 'qwen3.5-omni-plus-realtime'
  const cfg = { model: RT_MODEL, active: { provider: 'pR', model: RT_MODEL }, providers: [{ id: 'pR', base_url: `http://127.0.0.1:${mock.port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
  const executed = []
  try {
    const r = await runCuRealtimeTurn({
      cfg, model: RT_MODEL, convId: 'conv_guard_spatial', userText: '测试点击', calib: undefined,
      runTool: async (a) => { executed.push(a); return { ok: true, summary: 'ok', for_model: 'done', observe_changed: false } },
      emit: () => {}, isCancelled: () => false,
      _captureFrame: async () => ({ b64: FAKE_JPEG, meta, settleMs: 0, obsMs: 1 }),
    })
    // 第 3 个工具坐标 [201,573] 与 1/2 的 200/202 不在同一 24px 桶（y 573 vs 300），前 3 个都会执行；
    // 再补一组真正同桶跨手势验证：直接检查非法字符串坐标不会触发 runTool
    check('离线跨落点序列按真实映射执行（非法数组被正确解析为有限像素）', r?.ok === true && executed.length === 3 && executed.every((e) => Number.isFinite(e.x) && Number.isFinite(e.y)), JSON.stringify(executed))
  } finally {
    _resetCuRealtimePoolForTest()
    await mock.close()
  }

  _resetCuRealtimePoolForTest()
  respSeq = 0
  const badSeq = [
    { name: 'click', args: { x: 'bad-str', y: undefined } },
    { name: 'click', args: { x: 200, y: 300 } },
    { name: 'double_click', args: { x: 201, y: 302 } },
    { name: 'click', args: { x: 199, y: 299 } },
    { name: 'finish', args: { summary: 'done' } },
  ]
  const mock2 = await startMockServer((sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
      if (m.type === 'response.create') {
        const item = badSeq[Math.min(respSeq++, badSeq.length - 1)]
        const rid = 'bg_' + respSeq
        sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
        sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'c_' + rid, name: item.name, arguments: JSON.stringify(item.args) }))
        sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: [{ type: 'function_call', call_id: 'c_' + rid, name: item.name, arguments: JSON.stringify(item.args) }] } }))
      }
    })
  })
  const cfg2 = { model: RT_MODEL, active: { provider: 'pR2', model: RT_MODEL }, providers: [{ id: 'pR2', base_url: `http://127.0.0.1:${mock2.port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
  const executed2 = []
  const toolNotes2 = []
  try {
    const r = await runCuRealtimeTurn({
      cfg: cfg2, model: RT_MODEL, convId: 'conv_guard_same_spot', userText: '测试同点拦截',
      runTool: async (a) => { executed2.push(a); return { ok: true, summary: 'ok', for_model: 'done', observe_changed: false } },
      emit: (e) => { if (e?.tool?.summary) toolNotes2.push(e.tool.summary) }, isCancelled: () => false,
      _captureFrame: async () => ({ b64: FAKE_JPEG, meta, settleMs: 0, obsMs: 1 }),
    })
    check('非法字符串坐标不进入 runTool（绝不点 (0,0)）', executed2.every((a) => Number.isFinite(a.x) && Number.isFinite(a.y)), JSON.stringify(executed2))
    check('click↔double_click 在同一 24px 落点共享防盲重计数（仅执行 2 次，第 3 次拦截）', r?.ok === true && executed2.length === 2, JSON.stringify(executed2))
  } finally {
    _resetCuRealtimePoolForTest()
    await mock2.close()
  }
}
await testCoordArrayAndSpatialGuard()

async function testFinishReplanAfterWriteFail() {
  console.log('\n== 写操作失败后谎称成功拦截一次，逼模型核实画面 ==')
  _resetCuRealtimePoolForTest()
  const seq = [
    { name: 'click', args: { x: 120, y: 200 } },
    { name: 'finish', args: { summary: '已完成！已成功发送消息。' } },
    { name: 'finish', args: { summary: '核实后上一步点击未成功发送，本轮未能完成，已停止以免误发。' } },
  ]
  let n = 0
  const mock = await startMockServer((sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
      if (m.type === 'response.create') {
        const it = seq[Math.min(n++, seq.length - 1)]
        const rid = 'fr_' + n
        sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
        sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'c_' + rid, name: it.name, arguments: JSON.stringify(it.args) }))
        sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: [{ type: 'function_call', call_id: 'c_' + rid, name: it.name, arguments: JSON.stringify(it.args) }] } }))
      }
    })
  })
  const RT_MODEL = 'qwen3.5-omni-plus-realtime'
  const cfg = { model: RT_MODEL, active: { provider: 'pF', model: RT_MODEL }, providers: [{ id: 'pF', base_url: `http://127.0.0.1:${mock.port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
  const meta = { scale: 1, ox: 0, oy: 0, hwnd: 1, width: 960, height: 600 }
  try {
    const r = await runCuRealtimeTurn({
      cfg, model: RT_MODEL, convId: 'conv_finish_replan', userText: '发消息',
      runTool: async () => ({ ok: false, summary: '批量失败', for_model: '失败：步骤1未完成' }),
      emit: () => {}, isCancelled: () => false,
      _captureFrame: async () => ({ b64: FAKE_JPEG, meta, settleMs: 0, obsMs: 1 }),
    })
    check('紧邻写失败后首次虚假「已成功」finish 被拦回核实（最终交付第二次如实说明）',
      r !== null && r.text.includes('未能完成') && !r.text.includes('已成功发送'), `text=${r?.text} seq=${n}`)
    check('finish 工具调用输出全部配对补齐', n === 3)
  } finally {
    _resetCuRealtimePoolForTest()
    await mock.close()
  }
}
await testFinishReplanAfterWriteFail()

check('视觉定位模型选择：realtime 主模型 + 留空辅助时自动挑同运营商非 realtime VL（qwen3-vl-plus）', (() => {
  const p = pickLocateModel({ model: 'qwen3.5-omni-plus-realtime', active: { provider: 'pQ', model: 'qwen3.5-omni-plus-realtime' }, providers: [{ id: 'pQ', base_url: 'https://q.example/v1', api_key: 'k', models: ['qwen3.5-omni-plus-realtime', 'qwen3-vl-plus', 'qwen-vl-ocr'] }] })
  return p?.model === 'qwen3-vl-plus' && p.prov?.id === 'pQ'
})())
check('视觉定位模型选择：显式非 realtime cu_aux_model 优先，realtime cu_aux_model 跳过', (() => {
  const provs = [{ id: 'pQ', base_url: 'https://q.example/v1', api_key: 'k', models: ['qwen-rt-main-realtime', 'aux-m', 'qwen3-vl-plus'] }]
  const p1 = pickLocateModel({ model: 'qwen-rt-main-realtime', active: { provider: 'pQ', model: 'qwen-rt-main-realtime' }, cu_aux_model: 'aux-m', providers: provs })
  const p2 = pickLocateModel({ model: 'qwen-rt-main-realtime', active: { provider: 'pQ', model: 'qwen-rt-main-realtime' }, cu_aux_model: 'qwen-rt-main-realtime', providers: provs })
  return p1?.model === 'aux-m' && p2?.model === 'qwen3-vl-plus'
})())

async function testChainAndDedupSend() {
  console.log('\n== 同轮 type+enter 连续执行 & 120s 通用防重拦截 ==')
  _resetCuRealtimePoolForTest()
  const RT_MODEL = 'qwen3.5-omni-plus-realtime'
  // 第1问：同响应给 type + key enter（应同轮全执行）→ 第2问：模型重复 type 核心文本 + key enter（都应被本地拦截，不进 runTool）→ 第3问 finish
  const responses = [
    [{ name: 'type', args: { text: '你好 今天是周二😊' } }, { name: 'key', args: { keys: 'enter' } }],
    [{ name: 'type', args: { text: '你好 今天是周二' } }, { name: 'key', args: { keys: 'enter' } }],
    [{ name: 'finish', args: { summary: '该内容已发送过，未重复发送' } }],
  ]
  let rIdx = 0
  const mock = await startMockServer((sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
      if (m.type === 'response.create') {
        const calls = responses[Math.min(rIdx++, responses.length - 1)]
        const rid = 'cd_' + rIdx
        sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
        calls.forEach((it, i) => {
          sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: `c_${rid}_${i}`, name: it.name, arguments: JSON.stringify(it.args) }))
        })
        sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: calls.map((it, i) => ({ type: 'function_call', call_id: `c_${rid}_${i}`, name: it.name, arguments: JSON.stringify(it.args) })) } }))
      }
    })
  })
  const cfg = { model: RT_MODEL, active: { provider: 'pCD', model: RT_MODEL }, providers: [{ id: 'pCD', base_url: `http://127.0.0.1:${mock.port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
  const ranTools = []
  try {
    const r = await runCuRealtimeTurn({
      cfg, model: RT_MODEL, convId: 'conv_chain_dedup_test', userText: '发消息',
      runTool: async (a) => { ranTools.push(a.action + ':' + (a.text || a.keys || '')); return { ok: true, summary: 'ok', for_model: 'done' } },
      emit: () => {}, isCancelled: () => false,
      _captureFrame: async () => ({ b64: FAKE_JPEG, meta: { scale: 1, ox: 0, oy: 0, hwnd: 1, width: 960, height: 600 }, settleMs: 0, obsMs: 1 }),
    })
    check('同响应 type + key enter 在同一轮内连续执行完（不再推迟到下一模型轮）', ranTools.length === 2 && ranTools[0].startsWith('type:') && ranTools[1] === 'key:enter', JSON.stringify(ranTools))
    check('第2轮重复核心文本 type 被防重拦截且后续 key enter 一并跳过（runTool 仅执行 2 次）', r?.text.includes('未重复发送') && ranTools.length === 2, JSON.stringify(ranTools))
  } finally {
    _resetCuRealtimePoolForTest()
    await mock.close()
  }
}
await testChainAndDedupSend()

check('_raw 残缺 JSON 坐标恢复：{"x": 137, 56} 提取数字恢复 x=137,y=56 且不报错', (() => {
  const meta = { scale: 1.5, ox: -200, oy: 10, width: 960, height: 600 }
  const a = mapRtToolToDesktop('click', { _raw: '{"x": 137, 56}' }, meta)
  const b = mapRtToolToDesktop('click', { x: 137, y: 56 }, meta)
  return Number.isFinite(a.x) && a.x === b.x && a.y === b.y
})())

async function testTaskBoundaryRotation() {
  console.log('\n== DashScope Turn queue 防护：每 7 视频轮轮次边界预换 WS 交接（state_snapshot）+ 任务间隙按阈值轮换 ==')
  _resetCuRealtimePoolForTest()
  let connCount = 0
  let globalTurn = 0
  let secondTurnMode = false
  const commitsPerConn = []
  const userTextsPerConn = []
  const wss = new TrackedWSS({ host: '127.0.0.1', port: 0 })
  await new Promise((r) => wss.on('listening', r))
  wss.on('connection', (sock) => {
    const myIdx = connCount++
    commitsPerConn[myIdx] = 0
    userTextsPerConn[myIdx] = []
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') { commitsPerConn[myIdx]++; sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' })) }
      if (m.type === 'conversation.item.create' && m.item?.type === 'message') {
        const t = m.item?.content?.[0]?.text
        if (t) userTextsPerConn[myIdx].push(String(t))
      }
      if (m.type === 'response.create') {
        globalTurn++
        let name = 'click', args = { x: 80 + globalTurn * 90, y: 400 }
        if (secondTurnMode) { name = 'finish'; args = { summary: '第二个任务已完成' } }
        else if (globalTurn >= 9) { name = 'finish'; args = { summary: '长任务已顺利完成' } }
        const rid = 'rot_' + globalTurn
        sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
        sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'c_' + rid, name, arguments: JSON.stringify(args) }))
        sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: [{ type: 'function_call', call_id: 'c_' + rid, name, arguments: JSON.stringify(args) }] } }))
      }
    })
  })
  const RT_MODEL = 'qwen3.5-omni-plus-realtime'
  const cfg = { model: RT_MODEL, active: { provider: 'pRot', model: RT_MODEL }, providers: [{ id: 'pRot', base_url: `http://127.0.0.1:${wss.address().port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
  const ran = []
  try {
    const r = await runCuRealtimeTurn({
      cfg, model: RT_MODEL, convId: 'conv_boundary_rot_test', userText: '连续执行多步点击任务',
      runTool: async (a) => { ran.push(a); return { ok: true, summary: `已执行${ran.length}次` } },
      emit: () => {}, isCancelled: () => false,
      _captureFrame: async () => ({ b64: FAKE_JPEG, meta: { scale: 1, ox: 0, oy: 0, hwnd: 1, width: 960, height: 600 }, settleMs: 0, obsMs: 1 }),
    })
    check('长工具任务在第 7 视频轮边界主动轮换 WS，单连接 commit 峰值不超 7（低于上游容量 8 与实测溢出第 9 轮）', connCount === 2 && Math.max(...commitsPerConn) <= 7 && ran.length === 8 && r?.ok === true && r.text === '长任务已顺利完成', `conns=${connCount} commits=${JSON.stringify(commitsPerConn)} ran=${ran.length} text=${r?.text}`)
    check('新 WS 首轮直接交接带进度目标与最新画面（不额外空跑一次交接模型轮）', userTextsPerConn[1]?.some((t) => t.includes('内部实时会话轮换交接') && t.includes('连续执行多步点击任务')) && commitsPerConn[1] >= 2, JSON.stringify(userTextsPerConn[1]))

    const respBefore = globalTurn
    secondTurnMode = true
    const r2 = await runCuRealtimeTurn({
      cfg, model: RT_MODEL, convId: 'conv_boundary_rot_test', userText: '接着做下一件事',
      runTool: async () => ({ ok: true, summary: '不应执行' }),
      emit: () => {}, isCancelled: () => false,
      _captureFrame: async () => ({ b64: FAKE_JPEG, meta: { scale: 1, ox: 0, oy: 0, hwnd: 1, width: 960, height: 600 }, settleMs: 0, obsMs: 1 }),
    })
    check('当前池会话 videoTurns 未达阈值时下一次用户请求直接复用（不白握手）', connCount === 2 && globalTurn === respBefore + 1 && r2?.ok === true && r2.text === '第二个任务已完成', `conns=${connCount} respDelta=${globalTurn - respBefore} text=${r2?.text}`)
  } finally {
    _resetCuRealtimePoolForTest()
    for (const c of wss.clients) c.terminate()
    await new Promise((r) => wss.close(r))
  }
}

async function testVerifiedFastFinishAndViewGuard() {
  console.log('\n== 已核验发送免模型收尾 + focus_app/视角切换后旧 hwnd 动作暂缓 ==')
  check('canFastDeliverVerifiedSend 边界：单步已核验纯发送 true，多子任务/未核验 false',
    canFastDeliverVerifiedSend('给微信发你好', ['wechat_send'], [{ ok: true, verified: true, text: 'ok' }])
      && !canFastDeliverVerifiedSend('给微信发你好然后打开记事本', ['wechat_send'], [{ ok: true, verified: true, text: 'ok' }])
      && !canFastDeliverVerifiedSend('给微信发你好', ['wechat_send'], [{ ok: true, verified: false, text: 'ok' }]))

  const makeCfg = (port) => {
    const RT_MODEL = 'qwen3.5-omni-plus-realtime'
    return { model: RT_MODEL, active: { provider: 'pV', model: RT_MODEL }, providers: [{ id: 'pV', base_url: `http://127.0.0.1:${port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
  }
  const runMockTurn = async (userText, firstCalls, runToolImpl) => {
    _resetCuRealtimePoolForTest()
    let responseCreates = 0, captures = 0
    const outputsReceived = []
    const mock = await startMockServer((sock) => {
      sock.send(JSON.stringify({ type: 'session.created' }))
      sock.on('message', (raw) => {
        const m = JSON.parse(raw.toString())
        if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
        if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
        if (m.type === 'conversation.item.create' && m.item?.type === 'function_call_output') outputsReceived.push(m.item)
        if (m.type === 'response.create') {
          responseCreates++
          const calls = responseCreates === 1 ? firstCalls : [{ name: 'finish', args: { summary: '后续步骤已完成' } }]
          const rid = 'vf_' + responseCreates
          sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
          for (let i = 0; i < calls.length; i++) {
            const c = calls[i]
            sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: c.id || `c_${rid}_${i}`, name: c.name, arguments: JSON.stringify(c.args) }))
          }
          sock.send(JSON.stringify({
            type: 'response.done', response: { id: rid, status: 'completed', output: calls.map((c, i) => ({ type: 'function_call', call_id: c.id || `c_${rid}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
          }))
        }
      })
    })
    try {
      const r = await runCuRealtimeTurn({
        cfg: makeCfg(mock.port), model: makeCfg(mock.port).model, convId: 'conv_vfast_' + Math.random(), userText,
        runTool: runToolImpl, emit: () => {}, isCancelled: () => false,
        _captureFrame: async () => { captures++; return { b64: FAKE_JPEG, meta: { scale: 1, ox: 0, oy: 0, hwnd: 1, width: 960, height: 600 }, settleMs: 0, obsMs: 1 } },
      })
      await sleep(30)
      return { r, responseCreates, captures, outputsReceived }
    } finally { await mock.close() }
  }

  const t1 = await runMockTurn('用微信给文件传输助手发送你好', [{ id: 'ws_1', name: 'wechat_send', args: { match: '文件传输助手', text: '你好' } }], async () => ({ ok: true, verified: true, summary: '已给「文件传输助手」发送「你好」' }))
  check('wechat_send 已 verified:true 的纯发送：免二次 RT 轮、免二次观察抓帧、免重复 finish 判定直接交付', t1.r?.ok === true && t1.r.text === '已给「文件传输助手」发送「你好」' && t1.responseCreates === 1 && t1.captures === 1, `creates=${t1.responseCreates} captures=${t1.captures} text=${t1.r?.text}`)
  check('免模型收尾前已给会话补齐 function_call_output（常驻 WS 下次追问可正常复用）', t1.outputsReceived.some((o) => o.call_id === 'ws_1'))

  const t2 = await runMockTurn('给微信发送文件A，然后打开记事本', [{ id: 'ws_2', name: 'wechat_send', args: { match: '文件传输助手', text: 'A' } }], async () => ({ ok: true, verified: true, summary: '已发文件A' }))
  check('多子任务发送（含“然后打开…”）不提前结束，继续下一轮模型判断后续目标', t2.responseCreates === 2 && t2.r?.text === '后续步骤已完成', `creates=${t2.responseCreates} text=${t2.r?.text}`)

  const ranCalls = []
  const t3 = await runMockTurn('打开QQ点击群', [
    { id: 'fa_1', name: 'focus_app', args: { target: 'QQ' } },
    { id: 'cl_1', name: 'click', args: { x: 300, y: 500 } },
  ], async (a) => { ranCalls.push(a.action); return { ok: true, summary: 'ok' } })
  check('focus_app 与同轮旧画面坐标 click 串联时暂缓旧坐标点击（防切窗后用旧 hwnd/旧原点盲点）', ranCalls.length === 1 && ranCalls[0] === 'focus_app' && t3.responseCreates === 2, `ran=${JSON.stringify(ranCalls)} creates=${t3.responseCreates}`)
}
await testVerifiedFastFinishAndViewGuard()

async function testFinishEvidenceGateAndEarlyExec() {
  console.log('\n== Skydive 式流式提前执行 + finish 画面实证核验 ==')
  const RT_MODEL = 'qwen3.5-omni-plus-realtime'
  const frameMock = async () => ({ b64: FAKE_JPEG, meta: { scale: 1, ox: 0, oy: 0, hwnd: 1, width: 960, height: 600 }, settleMs: 0, obsMs: 1 })

  // A) 流式提前执行：function_call_arguments.done 先到，response.done 延迟 350ms，工具应在 response.done 前已开始且只跑一次
  _resetCuRealtimePoolForTest()
  let tToolStart = 0, tDoneSent = 0, runCount = 0, seqA = 0
  const wssA = new TrackedWSS({ host: '127.0.0.1', port: 0 })
  await new Promise((r) => wssA.on('listening', r))
  wssA.on('connection', (sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
      if (m.type === 'response.create') {
        seqA++
        const rid = 'ea_' + seqA
        sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
        if (seqA === 1) {
          const args = JSON.stringify({ target: '记事本' })
          sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'c_ea_1', name: 'focus_app', arguments: args }))
          setTimeout(() => {
            tDoneSent = Date.now()
            sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: [{ type: 'function_call', call_id: 'c_ea_1', name: 'focus_app', arguments: args }] } }))
          }, 350)
        } else {
          const args = JSON.stringify({ summary: '已完成打开记事本' })
          sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'c_ea_2', name: 'finish', arguments: args }))
          sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: [{ type: 'function_call', call_id: 'c_ea_2', name: 'finish', arguments: args }] } }))
        }
      }
    })
  })
  try {
    const cfgA = { model: RT_MODEL, active: { provider: 'pA', model: RT_MODEL }, providers: [{ id: 'pA', base_url: `http://127.0.0.1:${wssA.address().port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
    const rA = await runCuRealtimeTurn({
      cfg: cfgA, model: RT_MODEL, convId: 'conv_early_exec', userText: '打开记事本',
      runTool: async () => { tToolStart = Date.now(); runCount++; return { ok: true, summary: '已聚焦记事本' } },
      emit: () => {}, isCancelled: () => false, _captureFrame: frameMock,
    })
    check('首个 focus_app 在 response.done 之前提前开始执行（与模型剩余生成重叠）且全程只执行一次', tToolStart > 0 && tDoneSent - tToolStart >= 180 && runCount === 1 && rA?.ok === true, `overlap=${tDoneSent - tToolStart}ms runs=${runCount}`)
  } finally {
    for (const c of wssA.clients) c.terminate()
    await new Promise((r) => wssA.close(r))
  }

  // B) finish 核验：第一次明确判未达成 → 拦回一次继续干活；第二次判达成 → 放行交付
  _resetCuRealtimePoolForTest()
  let seqB = 0, verifyB = 0
  const wssB = new TrackedWSS({ host: '127.0.0.1', port: 0 })
  await new Promise((r) => wssB.on('listening', r))
  wssB.on('connection', (sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
      if (m.type === 'response.create') {
        seqB++
        const rid = 'fb_' + seqB
        let name = 'click', args = { x: 200 + seqB * 80, y: 500 }
        if (seqB === 2 || seqB === 4) { name = 'finish'; args = { summary: seqB === 2 ? '已成功发送文件' : '已完成发送（核实后）' } }
        sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
        sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'c_' + rid, name, arguments: JSON.stringify(args) }))
        sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: [{ type: 'function_call', call_id: 'c_' + rid, name, arguments: JSON.stringify(args) }] } }))
      }
    })
  })
  try {
    const cfgB = { model: RT_MODEL, active: { provider: 'pB', model: RT_MODEL }, providers: [{ id: 'pB', base_url: `http://127.0.0.1:${wssB.address().port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
    const rB = await runCuRealtimeTurn({
      cfg: cfgB, model: RT_MODEL, convId: 'conv_finish_verify', userText: '把文件发到文件传输助手',
      runTool: async () => ({ ok: true, summary: '动作已下发' }),
      emit: () => {}, isCancelled: () => false, _captureFrame: frameMock,
      _verifyDone: async () => { verifyB++; return verifyB === 1 ? { yes: false, reason: '画面里只有旧文字气泡' } : { yes: true, reason: '文件气泡可见' } },
    })
    check('finish 声称成功但画面核验判未达成时拦回一次（核验只跑一次不反复卡），补齐动作后再 finish 放行', verifyB === 1 && rB?.text === '已完成发送（核实后）' && seqB === 4, `verify=${verifyB} seq=${seqB} text=${rB?.text}`)
  } finally {
    for (const c of wssB.clients) c.terminate()
    await new Promise((r) => wssB.close(r))
  }

  // C) finish 核验器报错/限流 → fail-open 不添堵，直接一次放行
  _resetCuRealtimePoolForTest()
  let seqC = 0, verifyC = 0
  const wssC = new TrackedWSS({ host: '127.0.0.1', port: 0 })
  await new Promise((r) => wssC.on('listening', r))
  wssC.on('connection', (sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
      if (m.type === 'response.create') {
        seqC++
        const rid = 'fc_' + seqC
        const name = seqC === 1 ? 'click' : 'finish'
        const args = name === 'click' ? { x: 300, y: 400 } : { summary: '已完成画面点击操作' }
        sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
        sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'c_' + rid, name, arguments: JSON.stringify(args) }))
        sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: [{ type: 'function_call', call_id: 'c_' + rid, name, arguments: JSON.stringify(args) }] } }))
      }
    })
  })
  try {
    const cfgC = { model: RT_MODEL, active: { provider: 'pC', model: RT_MODEL }, providers: [{ id: 'pC', base_url: `http://127.0.0.1:${wssC.address().port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
    const rC = await runCuRealtimeTurn({
      cfg: cfgC, model: RT_MODEL, convId: 'conv_finish_failopen', userText: '点击目标按钮',
      runTool: async () => ({ ok: true, summary: '已点击' }),
      emit: () => {}, isCancelled: () => false, _captureFrame: frameMock,
      _verifyDone: async () => { verifyC++; return { yes: false, error: 'rate_limited' } },
    })
    check('finish 核验器限流/报错时 fail-open 不阻塞交付（不额外多走模型轮）', verifyC === 1 && seqC === 2 && rC?.text === '已完成画面点击操作', `verify=${verifyC} seq=${seqC} text=${rC?.text}`)
  } finally {
    for (const c of wssC.clients) c.terminate()
    await new Promise((r) => wssC.close(r))
  }
}
await testTaskBoundaryRotation()
await testFinishEvidenceGateAndEarlyExec()

check('batch steps 为残缺 JSON 字符串（含 "x":136,164 漏 y 键）时本地修复解析为真数组与有限坐标', (() => {
  const meta = { scale: 1.5, ox: -2000, oy: 100, width: 960, height: 600 }
  const r = mapRtToolToDesktop('batch', { steps: '\n[{"action":"click", "x": 136, 164}, {"action":"type", "text": "今天是周3"}, {"action":"key", "keys": "enter"}]\n' }, meta)
  return r && Array.isArray(r.steps) && r.steps.length === 3 && Number.isFinite(r.steps[0].x) && Number.isFinite(r.steps[0].y) && r.steps[2].keys === 'enter'
})())

check('click 只传 x 为 [x,y] 数组时自动拆成两个坐标', (() => {
  const meta = { scale: 1.5, ox: -2000, oy: 100, width: 960, height: 600 }
  const r = mapRtToolToDesktop('click', { x: [260, 890] }, meta)
  return r.x === Math.round(-2000 + 0.26 * 1440) && r.y === Math.round(100 + 0.89 * 900)
})())

async function testUnsubmittedTypedFinishGuard() {
  console.log('\n== 输入框残留文字未发送却汇报成功：finish 拦截并促发送 ==')
  _resetCuRealtimePoolForTest()
  const seq = [
    { name: 'type', args: { text: '😊' } },
    { name: 'finish', args: { summary: '已成功给联系人发送了文字和笑脸表情。' } },
    { name: 'key', args: { keys: 'enter' } },
    { name: 'finish', args: { summary: '已发送成功。' } },
  ]
  let n = 0
  const mock = await startMockServer((sock) => {
    sock.send(JSON.stringify({ type: 'session.created' }))
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'session.update') sock.send(JSON.stringify({ type: 'session.updated' }))
      if (m.type === 'input_audio_buffer.commit') sock.send(JSON.stringify({ type: 'input_audio_buffer.committed' }))
      if (m.type === 'response.create') {
        const it = seq[Math.min(n++, seq.length - 1)]
        const rid = 'ut_' + n
        sock.send(JSON.stringify({ type: 'response.created', response: { id: rid } }))
        sock.send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: rid, call_id: 'c_' + rid, name: it.name, arguments: JSON.stringify(it.args) }))
        sock.send(JSON.stringify({ type: 'response.done', response: { id: rid, status: 'completed', output: [{ type: 'function_call', call_id: 'c_' + rid, name: it.name, arguments: JSON.stringify(it.args) }] } }))
      }
    })
  })
  const RT_MODEL = 'qwen3.5-omni-plus-realtime'
  const cfg = { model: RT_MODEL, active: { provider: 'pUT', model: RT_MODEL }, providers: [{ id: 'pUT', base_url: `http://127.0.0.1:${mock.port}/compatible-mode/v1`, api_key: 'sk-test', models: [RT_MODEL] }] }
  const ran = []
  try {
    const r = await runCuRealtimeTurn({
      cfg, model: RT_MODEL, convId: 'conv_unsub_typed_guard', userText: '发一个笑脸',
      runTool: async (a) => { ran.push(a.action + ':' + (a.text || a.keys || '')); return { ok: true, summary: 'ok' } },
      emit: () => {}, isCancelled: () => false,
      _captureFrame: async () => ({ b64: FAKE_JPEG, meta: { scale: 1, ox: 0, oy: 0, hwnd: 1, width: 960, height: 600 }, settleMs: 0, obsMs: 1 }),
    })
    check('type 后未按 Enter 就汇报已发送被拦截，逼出真正的 key enter 后再交付', r?.ok === true && ran.join('|') === 'type:😊|key:enter', JSON.stringify(ran) + ' text=' + r?.text)
  } finally {
    _resetCuRealtimePoolForTest()
    await mock.close()
  }
}
await testUnsubmittedTypedFinishGuard()

check('判定模型 pickCuDecideModel：realtime 主模型下回落辅助模型或同运营商非 realtime VL（不再 null 全假阴性）', (() => {
  const provs = [{ id: 'pD', base_url: 'https://d.example/v1', api_key: 'k', models: ['qwen-omni-realtime', 'qwen3.5-flash', 'qwen3-vl-plus'] }]
  const p1 = pickCuDecideModel({ model: 'qwen-omni-realtime', active: { provider: 'pD', model: 'qwen-omni-realtime' }, cu_aux_model: 'qwen3.5-flash', providers: provs }, true)
  const p2 = pickCuDecideModel({ model: 'qwen-omni-realtime', active: { provider: 'pD', model: 'qwen-omni-realtime' }, cu_aux_model: '', providers: provs }, true)
  return p1?.model === 'qwen3.5-flash' && p2?.model === 'qwen3-vl-plus'
})())

async function testRetryKeepsThinkingOff() {
  const { createServer } = await import('node:http')
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { cuDecide } = await import('./src/lib/llm/cuDecide.ts')
  const { locateElementByVision } = await import('./src/lib/tools/cuVisionLocate.ts')
  const dir = mkdtempSync(join(tmpdir(), 'aivoice-cu-retry-'))
  const bodies = []
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => { raw += d })
    req.on('end', () => {
      const b = JSON.parse(raw || '{}')
      bodies.push(b)
      res.setHeader('content-type', 'application/json')
      if (b.response_format) { res.statusCode = 400; res.end(JSON.stringify({ error: { message: 'response_format is not supported by this model' } })); return }
      res.end(JSON.stringify({ choices: [{ message: { content: '{"yes":true,"confidence":"high","reason":"ok","found":true,"x":500,"y":500}' } }], usage: { prompt_tokens: 80, completion_tokens: 8 } }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const cfgPath = join(dir, 'config.json')
    const cfg = { model: 'qwen3.5-flash', cu_aux_model: 'qwen3.5-flash', active: { provider: 'pRetry400', model: 'qwen3.5-flash' }, providers: [{ id: 'pRetry400', base_url: `http://127.0.0.1:${srv.address().port}/v1`, api_key: 'k', models: ['qwen3.5-flash'], rpm: 500 }] }
    writeFileSync(cfgPath, JSON.stringify(cfg))
    const store = { configPath: cfgPath, dataDir: dir }
    bodies.length = 0
    const d = await cuDecide(store, { question: '测试' })
    check('cuDecide 遇 400 拒绝 response_format：第二次仍保留 enable_thinking:false 并去掉 response_format', d.yes === true && bodies.length === 2 && bodies[0].enable_thinking === false && bodies[1].enable_thinking === false && !bodies[1].response_format, JSON.stringify(bodies.map((b) => ({ think: b.enable_thinking, rf: !!b.response_format }))))
    bodies.length = 0
    const img = 'data:image/jpeg;base64,' + Buffer.alloc(1024, 3).toString('base64')
    const loc = await locateElementByVision(store, { imageDataUrl: img, width: 800, height: 600, query: '测试按钮' })
    check('cuVisionLocate 遇 400 拒绝 response_format：第二次保留 enable_thinking:false（不触发思考吃光 token 二次重试）', loc.found === true && loc.rel_x === 400 && loc.rel_y === 300 && bodies.length === 2 && bodies[1].enable_thinking === false && !bodies[1].response_format, JSON.stringify({ len: bodies.length, b1: bodies[1]?.enable_thinking, loc }))
  } finally {
    try { srv.closeAllConnections?.() } catch {}
    await new Promise((r) => srv.close(r))
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}
await testRetryKeepsThinkingOff()
await sleep(50)

console.log(`\n=== Realtime 离线契约测试：${pass} 通过 / ${fail} 失败 ===`)
// Windows libuv 退出竞态规避：先显式 terminate 客户端并 close 所有 mock WSS 与常驻池，等 close 回调完成，
// 用 exitCode 让进程自然退出（不再 process.exit 硬撞正在关闭的句柄），兜底 4s 强退定时器 unref 不影响正常退出。
_resetCuRealtimePoolForTest()
for (const w of ALL_WSS) {
  for (const c of w.clients) { try { c.terminate() } catch { /* ignore */ } }
}
await Promise.all(ALL_WSS.map((w) => new Promise((resolve) => {
  try { w.close(() => resolve(null)) } catch { resolve(null) }
})))
await sleep(150)
const exitCode = fail ? 1 : 0
process.exitCode = exitCode
setTimeout(() => process.exit(exitCode), 4000).unref()
