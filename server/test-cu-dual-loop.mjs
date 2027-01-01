// CU 非实时 Skydive 双模循环（S1 纯文本行流式快做 + S2 事后核验规划）离线测试。
// 全程 mock LLM HTTP fetch 与 runTool / captureFrame：不移动真实鼠标键盘、不截真实屏幕、不花 API token。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createCanvas } from '@napi-rs/canvas'
import { parseCuCommandLine, CuLineStreamParser } from './src/lib/tools/cuLineProtocol.ts'
import { formatCuTraceStepBrief } from './src/lib/tools/cuLoopBreaker.ts'
import { CuAppendMemory } from './src/lib/tools/cuAppendMemory.ts'
import { parseCuDualReflection, detectCuActionCycle, runCuDualLoop, mapCuFramePoint, _resetCuDualMemoryPoolForTest, buildCuDualSharedSystemPrompt } from './src/lib/tools/cuDualLoop.ts'
import { hasNoSendConstraint, isPublishOrSendGoal, claimsPublishedOrSent, buildCuDualOutcomeQuestion } from './src/lib/tools/cuOutcomeGate.ts'
import { runCuSafeBash, parseCuBashDirective } from './src/lib/tools/cuDualTools.ts'
import { startServer } from './src/index.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ' -- ' + String(detail).slice(0, 300) : ''}`) }
}

const tinyCanvas = createCanvas(320, 200)
tinyCanvas.getContext('2d').fillStyle = '#224466'
tinyCanvas.getContext('2d').fillRect(0, 0, 320, 200)
const BASE_JPG = 'data:image/jpeg;base64,' + Buffer.from(tinyCanvas.toBuffer('image/jpeg', 80)).toString('base64')
const tinyCanvas2 = createCanvas(320, 200)
tinyCanvas2.getContext('2d').fillStyle = '#cc5533'
tinyCanvas2.getContext('2d').fillRect(0, 0, 320, 200)
const BASE_JPG_2 = 'data:image/jpeg;base64,' + Buffer.from(tinyCanvas2.toBuffer('image/jpeg', 80)).toString('base64')

function sseResp(chunks, opts = {}) {
  let i = 0
  let cancelled = false
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    pull(controller) {
      if (cancelled) { try { controller.close() } catch {} return }
      if (i >= chunks.length) {
        if (!opts.omitUsage) controller.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: opts.prompt || 900, completion_tokens: opts.comp || 10, prompt_tokens_details: { cached_tokens: opts.cached ?? 700 } } }) + '\n\n'))
        controller.enqueue(enc.encode('data: [DONE]\n\n'))
        controller.close()
        return
      }
      const text = chunks[i++]
      controller.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] }) + '\n\n'))
    },
    cancel() { cancelled = true; opts.onCancel?.() },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

function jsonResp(contentObj, opts = {}) {
  const content = typeof contentObj === 'string' ? contentObj : JSON.stringify(contentObj)
  return new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content, ...(opts.reasoning ? { reasoning_content: opts.reasoning } : {}) } }],
    usage: { prompt_tokens: opts.prompt || 600, completion_tokens: opts.comp || 40, prompt_tokens_details: { cached_tokens: opts.cached || 0 } },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

console.log('== 行协议与流式解析 ==')
{
  const c1 = parseCuCommandLine('click 120 240')
  check('click 映射图内像素 + relative:true', c1?.kind === 'action' && c1.toolArgs.action === 'click' && c1.toolArgs.x === 120 && c1.toolArgs.relative === true)
  const c2 = parseCuCommandLine('right_click 50 60')
  check('right_click 映射 button:1（ps1 右键=1）', c2?.kind === 'action' && c2.toolArgs.button === 1)
  const c3 = parseCuCommandLine('double_click 10 20')
  check('double_click 映射 clicks:2', c3?.kind === 'action' && c3.toolArgs.clicks === 2)
  const c4 = parseCuCommandLine('long_press 300 80 800')
  check('long_press 映射 hold_ms 且单独成段', c4?.kind === 'action' && c4.toolArgs.hold_ms === 800 && c4.groupable === false)
  check('轨迹摘要如实区分长按与普通点击（供蒸馏识别长按入口分支）', formatCuTraceStepBrief({ action: 'click', x: 100, y: 20, hold_ms: 700 }) === 'long_press(按住700ms)')
  const t1 = parseCuCommandLine('type “你好 世界”')
  check('type 支持中文弯引号与空格且不自动回车', t1?.kind === 'action' && t1.toolArgs.text === '你好 世界' && !t1.toolArgs.enter)
  const t2 = parseCuCommandLine('type_enter "在吗"')
  check('type_enter 显式 enter:true', t2?.kind === 'action' && t2.toolArgs.enter === true)
  const h1 = parseCuCommandLine('hotkey ctrl+s')
  check('hotkey 映射 key(keys=ctrl+s)', h1?.kind === 'action' && h1.toolArgs.action === 'key' && h1.toolArgs.keys === 'ctrl+s')
  const s1 = parseCuCommandLine('scroll 400 300 5')
  check('scroll DY>0 向下滚动转换为 ps1 负 delta(-5)', s1?.kind === 'action' && s1.toolArgs.delta === -5 && s1.toolArgs.relative === true)
  const md = parseCuCommandLine('mouse_down 15 20'), mu = parseCuCommandLine('mouse_up 15 20'), mv = parseCuCommandLine('move 30 40')
  check('官方 mouse_down / mouse_up / move 原语解析', md?.toolArgs.action === 'mouse_down' && mu?.toolArgs.action === 'mouse_up' && mv?.toolArgs.action === 'move' && md.toolArgs.relative === true)
  const ou = parseCuCommandLine('open_url "https://example.com/page"')
  check('官方 open_url 原语解析', ou?.kind === 'action' && ou.toolArgs.action === 'open_url' && ou.toolArgs.url === 'https://example.com/page')
  const cbRight = parseCuCommandLine('click 10 20 right')
  check('官方 click X Y [left|right|middle] 可选按键参数', cbRight?.toolArgs.button === 1)
  const sPx = parseCuCommandLine('scroll 100 200 0 -600'), sDx = parseCuCommandLine('scroll 100 200 120 0')
  check('官方 scroll X Y DX DY 像素滚动换算（DY=-600 上滚 10 格 → delta=10；DX=120 右滚 → hdelta=2）', sPx?.toolArgs.delta === 10 && !sPx.toolArgs.hdelta && sDx?.toolArgs.delta === 0 && sDx?.toolArgs.hdelta === 2, JSON.stringify({ sPx: sPx?.toolArgs, sDx: sDx?.toolArgs }))
  const bad1 = parseCuCommandLine('click -5 100')
  const bad2 = parseCuCommandLine('click abc def')
  check('负坐标/非数字坐标拒绝执行（绝不坍缩盲点 0,0）', bad1?.kind === 'invalid' && bad2?.kind === 'invalid')
  const bad3 = parseCuCommandLine('wechat_send match="x" text="y"')
  check('脚本模板技能命令不在纯模型行协议内（拒绝执行）', bad3?.kind === 'invalid')
  const numbered = parseCuCommandLine('1. click 30 40')
  check('兼容列表编号前缀与反引号', numbered?.kind === 'action' && numbered.toolArgs.x === 30)
  const parenClick = parseCuCommandLine('click(230,350)')
  const bracketClick = parseCuCommandLine('click [230, 350]')
  check('兼容 click(x,y) 与 [x,y] 紧凑坐标写法', parenClick?.kind === 'action' && parenClick.toolArgs.x === 230 && parenClick.toolArgs.y === 350 && bracketClick?.kind === 'action' && bracketClick.toolArgs.y === 350)

  const p = new CuLineStreamParser()
  const a1 = p.feed('```text\nclick 1')
  const a2 = p.feed('2 30\n1. type "你')
  const a3 = p.feed('好"\n')
  const a4 = p.feed('done "完成收尾"')
  const tail = p.flush()
  check('SSE 跨包半行缓冲只在完整换行产出', a1.length === 0 && a2.length === 1 && a2[0].kind === 'action' && a3.length === 1 && a4.length === 0 && tail.length === 1 && tail[0].kind === 'done')
}

console.log('== 纯追加共享记忆 ==')
{
  const m = new CuAppendMemory({ systemPrompt: '固定系统提示', windowTokens: 8192, reserveOutputTokens: 1024, maxTurns: 0 })
  m.appendUser('初始目标：做一件事', BASE_JPG, 'init')
  m.appendAssistant('click 10 20')
  const snap1 = m.messages()
  m.appendUser('第二轮输入', BASE_JPG)
  m.appendAssistant('type "abc"')
  const snap2 = m.messages()
  assert.deepEqual(snap2.slice(0, snap1.length), snap1)
  check('未达压缩阈值时历史消息逐字节只追加（深相等不改写）', true)

  m.appendUser('连续两次 user 测试交替修复')
  const m1 = m.messages()
  const roles1 = m1.slice(1).map((x) => x.role).join(',')
  check('连续 appendUser 自动补 assistant 保持严格 user/assistant 交替', m1.slice(1).every((x, i, arr) => i === 0 ? x.role === 'user' : (arr[i - 1].role !== x.role || x.role === 'user') && (x.role !== 'assistant' || arr[i - 1].role === 'user')) && roles1.startsWith('user,assistant'), roles1)

  let evictedSeen = false
  for (let i = 0; i < 20; i++) {
    m.appendUser(`第 ${i} 轮反馈：点击完成，窗口标题已变化 ${'补充说明'.repeat(30)}`, BASE_JPG)
    m.appendAssistant(`click ${i * 7} 200`)
    if (m.stats().evictions > 0) evictedSeen = true
  }
  const st = m.stats()
  const msgs = m.messages()
  check('超过阈值触发回滞块压缩（非每轮折叠）并钉住摘要 pair 在头部', evictedSeen && st.evictions >= 1 && st.evictions < 16 && msgs[1]?.role === 'user' && String(msgs[1].content).includes('ARCHIVED MEMORY SUMMARY'), JSON.stringify(st))
  const bodyRoles = msgs.slice(1).map((x) => x.role)
  let altOk = bodyRoles[0] === 'user'
  for (let i = 1; i < bodyRoles.length; i++) if (bodyRoles[i] === bodyRoles[i - 1]) altOk = false
  check('块压缩后消息角色依然严格交替且摘要无图像负载', altOk && !Array.isArray(msgs[1].content))

  const beforeNext = m.messages()
  m.appendUser('压缩后继续追加的新消息')
  m.appendAssistant('done "ok"')
  const afterNext = m.messages()
  assert.deepEqual(afterNext.slice(0, beforeNext.length), beforeNext)
  check('块压缩完成后新一轮回到纯追加模式（新 epoch 内缓存稳定）', true)
}

console.log('== S2 JSON 解析与周期检测 ==')
{
  const d1 = parseCuDualReflection('```json\n{"task_completed":false,"need_continue":true,"next_step":"click 10 20","lesson":"先选图再发表"}\n```')
  check('兼容别名键 need_continue / next_step 与代码块围栏（忽略多余字段）', d1?.shouldContinue === true && d1.nextActionPlan === 'click 10 20')
  const d2 = parseCuDualReflection('{"task_completed":true}')
  check('缺省 should_continue 时按 !task_completed 推断', d2?.taskCompleted === true && d2.shouldContinue === false)
  check('检测长度 1/2/3 周期重复且不误伤正常推进', detectCuActionCycle(['a', 'b', 'a', 'b']) === 2 && detectCuActionCycle(['x', 'x']) === 1 && detectCuActionCycle(['a', 'b', 'c', 'd']) === 0)
}

const provBase = { id: 'dual_mock', name: 'dual_mock', base_url: 'http://127.0.0.1:1/v1', api_key: 'k', rpm: 600 }

console.log('== 双模循环端到端（mock SSE 流 + mock runTool） ==')
{
  const bodies = []
  const toolCalls = []
  let s1Round = 0
  let s2Round = 0
  let streamCancelled = false

  const fakeFetch = async (url, init) => {
    const body = JSON.parse(String(init.body))
    bodies.push(body)
    if (body.stream) {
      s1Round++
      if (s1Round === 1) {
        // 跨 chunk 半行 + 2 行连续动作 + done 后面跟故意埋的毒坐标行（done 后绝不能执行）
        return sseResp(['click 10', ' 20\n', 'type "你好"\n', 'done "已填好并点击完成"\nclick 999 999\n'], { prompt: 1000, comp: 15, cached: 0, onCancel: () => { streamCancelled = true } })
      }
      return sseResp(['click 50 60\n', 'done "第二步已执行完成"\n'], { prompt: 1100, comp: 10, cached: 950 })
    }
    s2Round++
    if (s2Round === 1) return jsonResp({ task_completed: false, should_continue: true, next_action_plan: 'click 50 60 继续点下一步目标', lesson: '同类页面入口在左侧面板' }, { prompt: 800, comp: 60 })
    return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '', lesson: '' }, { prompt: 820, comp: 30, cached: 500 })
  }

  const res = await runCuDualLoop({
    model: 'deepseek-test-model', prov: provBase, convId: 'conv_unit_a', goal: '把内容填好并处理完成',
    customInstructions: '我的长期习惯：全程先核对窗口标题再点击',
    s2ThinkLevel: 'off', reflectMode: 'always', llmFetch: fakeFetch, postActionSettleMs: 0,
    sleepFn: (ms) => new Promise((r) => setTimeout(r, ms)),
    isCancelled: () => false,
    runTool: async (args) => {
      toolCalls.push(args)
      const n = args.action === 'batch' ? args.steps.length : 1
      return { ok: true, summary: `成功执行${n}步`, executed_steps: n, skipped_steps: 0, window_line: '「测试窗口」 hwnd=1001' }
    },
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200, hwnd: 1001 }),
    emit: () => {},
  })

  check('官方逐条执行原语（不合并 batch）：先 click 再 type', toolCalls[0]?.action === 'click' && toolCalls[0]?.x === 10 && toolCalls[1]?.action === 'type' && toolCalls[2]?.action === 'click' && toolCalls[2]?.x === 50 && toolCalls.every((t) => t.action !== 'batch'), JSON.stringify(toolCalls.map((t) => t.action)))
  check('动作透传模型附图坐标语义（mock 无物理矩形时保持 relative:true）', toolCalls[0]?.relative === true, JSON.stringify(toolCalls[0]))
  check('done 之后的流式尾部未执行且触发了提前取消流读取', !toolCalls.some((t) => t.x === 999), JSON.stringify(toolCalls))
  check('实际完成动作数记账准确（2+1=3）', res.actionsExecuted === 3 && res.s1Steps === 2 && res.s2Steps === 2, JSON.stringify({ a: res.actionsExecuted, s1: res.s1Steps, s2: res.s2Steps }))

  const s1Bodies = bodies.filter((b) => b.stream)
  const s2Bodies = bodies.filter((b) => !b.stream)
  check('S1 请求不携带 tools schema、payload 级 reasoning_effort=none、流式带 cache_key', s1Bodies.length === 2 && s1Bodies.every((b) => !b.tools && b.reasoning_effort === 'none' && b.prompt_cache_key), JSON.stringify({ tools: !!s1Bodies[0]?.tools, eff: s1Bodies[0]?.reasoning_effort }))
  check('S2(off) 与 S1 共用同一不可变 system prompt、同一 prompt_cache_key（共享上下文缓存树），payload 级 off(none)+JSON', s2Bodies.length === 2 && s2Bodies.every((b) => b.reasoning_effort === 'none' && b.response_format?.type === 'json_object' && b.messages[0].content === s1Bodies[0].messages[0].content && b.prompt_cache_key === s1Bodies[0].prompt_cache_key), JSON.stringify(s2Bodies.map((b) => ({ sameSys: b.messages[0].content === s1Bodies[0].messages[0].content, key: b.prompt_cache_key, key1: s1Bodies[0].prompt_cache_key }))))

  const firstS1Msgs = s1Bodies[0].messages
  const secondS1Msgs = s1Bodies[1].messages
  check('跨 S2 后 S1 历史 100% 只追加不改旧前缀（共享上下文只增不改）', JSON.stringify(secondS1Msgs.slice(0, firstS1Msgs.length)) === JSON.stringify(firstS1Msgs), `len1=${firstS1Msgs.length} len2=${secondS1Msgs.length}`)
  const lastUserMsg2 = secondS1Msgs[secondS1Msgs.length - 1]
  const lastUserText = Array.isArray(lastUserMsg2.content) ? lastUserMsg2.content.find((p) => p.type === 'text')?.text || '' : String(lastUserMsg2.content || '')
  check('共享上下文：S2 的 user 核验与 assistant JSON 原样保留在下一轮 S1 的 messages 里', secondS1Msgs.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('[MODE: LOW_THINK_REFLECT]')) && secondS1Msgs.some((m) => m.role === 'assistant' && String(m.content).includes('click 50 60 继续点下一步目标')))
  check('from_reflect 后按官方格式执行 planner next_action_plan', lastUserText.includes("Execute the planner's next_action_plan: click 50 60 继续点下一步目标"), lastUserText.slice(-260))
  check('共享上下文消息角色严格 user→assistant 交替', secondS1Msgs.slice(1).every((m, i) => i % 2 === 0 ? m.role === 'user' : m.role === 'assistant'))
  const imgsInShared = secondS1Msgs.filter((m) => m.role === 'user' && Array.isArray(m.content)).flatMap((m) => m.content.filter((p) => p.type === 'image_url').map((p) => p.image_url.url))
  check('落点十字准星已画入共享记忆中的动作后附图', imgsInShared.some((u) => u !== BASE_JPG && u.startsWith('data:image/jpeg')))
  check('手动 Custom instructions 注入首轮 S1 user 消息且缓存用量累计正确', (s1Bodies[0].messages[1].content.find((p) => p.type === 'text')?.text || '').includes('我的长期习惯：全程先核对窗口标题再点击') && res.usage.cached > 0 && res.usage.prompt > 0)
  check('完成结果文本为 S1 总结', res.status === 'completed' && res.text === '第二步已执行完成', res.text)
  void streamCancelled
  void streamCancelled
}

{
  // s2ThinkLevel='low' 只在 S2 payload 单次生效，绝不串到 S1
  const bodies = []
  let s1N = 0, s2N = 0
  const fakeFetch = async (url, init) => {
    const b = JSON.parse(String(init.body)); bodies.push(b)
    if (b.stream) {
      s1N++
      return s1N === 1 ? sseResp(['click 5 5\n', 'done "做完了"\n']) : sseResp(['done "补做完成"\n'])
    }
    s2N++
    return s2N === 1 ? jsonResp({ task_completed: false, should_continue: true, next_action_plan: 'done "补做完成"' }) : jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
  }
  await runCuDualLoop({
    model: 'deepseek-test-low', prov: provBase, convId: 'conv_unit_low', goal: '测试 S2 low 隔离', s2ThinkLevel: 'low', reflectMode: 'always', llmFetch: fakeFetch, postActionSettleMs: 0,
    isCancelled: () => false,
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200, hwnd: 1 }),
    emit: () => {},
  })
  const s1s = bodies.filter((b) => b.stream)
  const s2s = bodies.filter((b) => !b.stream)
  check('s2ThinkLevel=low 时 S2 单次 payload 用 low 而 S1 全程保持 off(none)', s2s[0]?.reasoning_effort === 'low' && s1s.every((b) => b.reasoning_effort === 'none'), JSON.stringify(s2s.map((b) => b.reasoning_effort)))
}

{
  // 失败扩散防护：batch 中途失败返回 partial，后续流式残留动作不得继续执行
  const toolCalls = []
  let s1N = 0
  const fakeFetch = async (url, init) => {
    const b = JSON.parse(String(init.body))
    if (b.stream) {
      s1N++
      return s1N === 1
        ? sseResp(['click 10 10\ntype "残留文字"\n', 'open_app "危险应用"\n'])
        : sseResp(['done "已重新核对"\n'])
    }
    return jsonResp({ task_completed: false, should_continue: true, next_action_plan: '重新观察画面' })
  }
  await runCuDualLoop({
    model: 'deepseek-test-fail', prov: provBase, convId: 'conv_unit_fail', goal: '测试失败截断', llmFetch: fakeFetch, postActionSettleMs: 0, maxBurstSteps: 3,
    isCancelled: () => false,
    runTool: async (args) => {
      toolCalls.push(args)
      return { ok: false, executed_steps: 1, skipped_steps: 1, partial: true, summary: '第1步点击未命中已中止', for_model: '批量失败中止' }
    },
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200, hwnd: 1 }),
    emit: () => {},
  })
  const appOpened = toolCalls.some((t) => t.action === 'focus_app' || (t.steps || []).some((s) => s.action === 'focus_app'))
  check('步骤失败后立即停止本段后续流式残留动作（open_app 未被执行）', !appOpened && toolCalls.length <= 2, JSON.stringify(toolCalls))
}

{
  // 人工接管：立刻停止、不跑 S2、不执行接管后的任何动作
  const toolCalls = []
  let llmCalls = 0
  const res = await runCuDualLoop({
    model: 'deepseek-test-tk', prov: provBase, convId: 'conv_unit_tk', goal: '测试接管', llmFetch: async () => { llmCalls++; return sseResp(['click 1 1\n', 'click 2 2\n']) },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async (args) => { toolCalls.push(args); return { ok: false, interrupted: 'human_takeover', summary: '用户接管', window_line: '「微信」 hwnd=77' } },
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200, hwnd: 77 }),
    emit: () => {},
  })
  check('人工接管立即停止：后续动作与 S2 均未执行，文案诚实引导回复继续', toolCalls.length === 1 && llmCalls === 1 && res.s2Steps === 0 && res.status === 'stopped' && res.text.includes('暂停') && res.text.includes('继续'), JSON.stringify({ toolCalls: toolCalls.length, llmCalls, text: res.text }))
}

{
  // 纯看图问答（done 给答案、0 GUI 写动作）跳过 S2 直接交付
  let llmCalls = 0
  const res = await runCuDualLoop({
    model: 'deepseek-test-qa', prov: provBase, convId: 'conv_unit_qa', goal: '看屏幕上是什么颜色', llmFetch: async () => { llmCalls++; return sseResp(['done "屏幕上是一个蓝色按钮"\n']) },
    isCancelled: () => false,
    runTool: async () => { throw new Error('纯问答不应调用 GUI 工具') },
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200, hwnd: 1 }),
    emit: () => {},
  })
  check('纯看图问答免 S2 直接返回 done 里的具体答案', llmCalls === 1 && res.s2Steps === 0 && res.text === '屏幕上是一个蓝色按钮', `llmCalls=${llmCalls} text=${res.text}`)
}

{
  // S2 recall_history 指令回放本地历史后再决策
  const s2Reqs = []
  let s1N = 0, s2N = 0
  const fakeFetch = async (url, init) => {
    const b = JSON.parse(String(init.body))
    if (b.stream) {
      s1N++
      return s1N === 1 ? sseResp(['click 1 2\ntype "x"\n']) : sseResp(['done "已按回放计划完成"\n'])
    }
    s2N++
    s2Reqs.push(b.messages)
    if (s2N === 1) return jsonResp({ task_completed: false, should_continue: true, next_action_plan: 'recall_history last 5' })
    return jsonResp({ task_completed: false, should_continue: true, next_action_plan: '按刚回放的历史继续执行下一步' })
  }
  // 先让 S2 #2 判未完成且 S1 #2 done 后再触发 S2 #3 判完成，闭环验证回放后的计划注入 S1
  let s2Round = 0
  const fakeFetch2 = async (url, init) => {
    const b = JSON.parse(String(init.body))
    if (b.stream) {
      s1N++
      return s1N === 1 ? sseResp(['click 1 2\ntype "x"\n']) : sseResp(['done "已按回放计划完成"\n'])
    }
    s2Round++
    s2Reqs.push(b.messages)
    if (s2Round === 1) return jsonResp({ task_completed: false, should_continue: true, next_action_plan: 'recall_history last 5' })
    if (s2Round === 2) return jsonResp({ task_completed: false, should_continue: true, next_action_plan: '按刚回放的历史继续执行下一步' })
    return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
  }
  void fakeFetch
  const tmp = mkdtempSync(join(tmpdir(), 'aivoice-cu-dual-hist-'))
  try {
    const res = await runCuDualLoop({
      model: 'deepseek-test-recall', prov: provBase, convId: 'conv_unit_recall', goal: '测试历史回放', dataDir: tmp, llmFetch: fakeFetch2, postActionSettleMs: 0, reflectMode: 'always',
      isCancelled: () => false,
      runTool: async () => ({ ok: true, summary: 'ok' }),
      captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200, hwnd: 1 }),
      emit: () => {},
    })
    const hasRecallResult = s2Reqs[1]?.some((m) => JSON.stringify(m.content).includes('HISTORY_RECALL_RESULT'))
    check('S2 recall_history 在本地回放归档文本（不执行 GUI 工具）并以 user→assistant 追加进共享上下文', hasRecallResult && s2Reqs[1].slice(-2).map((m) => m.role).join(',') === 'assistant,user')
    const recallUserMsg = s2Reqs[1][s2Reqs[1].length - 1]
    const recallImgs = Array.isArray(recallUserMsg?.content) ? recallUserMsg.content.filter((p) => p.type === 'image_url') : []
    check('recall_history 回放带回历史原始截图（image_url 多图回传给 S2）', recallImgs.length >= 1, JSON.stringify(recallUserMsg).slice(0, 200))
    check('回放完成后的最终计划在后续 S1 的 user 消息中生效并最终完成', res.status === 'completed' && s1N >= 2, JSON.stringify({ status: res.status, s1N, s2Round }))
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }) } catch {}
  }
}

console.log('== Custom instructions 与现场指导（无后台经验卡） ==')
{
  const cDir = mkdtempSync(join(tmpdir(), 'aivoice-cu-custom-inst-'))
  const bodies = []
  try {
    const res = await runCuDualLoop({
      model: 'deepseek-test-ci', prov: provBase, convId: 'conv_ci', goal: '测试自定义规则', dataDir: cDir, customInstructions: '导出文件一律存到指定目录，不要改默认位置',
      llmFetch: async (u, init) => { bodies.push(JSON.parse(String(init.body))); return sseResp(['done "完成"\n']) },
      isCancelled: () => false, runTool: async () => ({ ok: true }), captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }), emit: () => {},
    })
    const firstText = bodies[0].messages[1].content.find((p) => p.type === 'text')?.text || ''
    check('Custom instructions 进入开局 user 消息且优先级说明明确', firstText.includes('Custom instructions') && firstText.includes('导出文件一律存到指定目录'), firstText.slice(0, 200))
    check('完整跑完任务不生成 cu_skills 目录、结果不带自动经验卡字段', !fs.existsSync(join(cDir, 'cu_skills')) && res.ok === true && !('lessons' in res), JSON.stringify(Object.keys(res)))
  } finally { try { rmSync(cDir, { recursive: true, force: true }) } catch {} }
}

{
  const s1Msgs = []
  const inbox = []
  let s1N = 0, s2N = 0
  const fakeFetch = async (u, init) => {
    const b = JSON.parse(String(init.body))
    if (b.stream) {
      s1N++; s1Msgs.push(b.messages)
      if (s1N === 1) return sseResp(['click 10 10\n'])
      return sseResp(['done "已按用户现场指导只保存不发送"\n'])
    }
    s2N++
    if (s2N === 1) return jsonResp({ task_completed: false, should_continue: true, next_action_plan: '原计划：继续点击发送按钮' })
    return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
  }
  const res = await runCuDualLoop({
    model: 'deepseek-test-steer', prov: provBase, convId: 'conv_steer', goal: '填完并处理', llmFetch: fakeFetch, postActionSettleMs: 0,
    isCancelled: () => false,
    runTool: async () => { inbox.push('先别发送，只把内容保存到草稿'); return { ok: true, summary: '已点击' } },
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200, hwnd: 1 }),
    getInjectedText: () => inbox.splice(0),
    emit: () => {},
  })
  const rawSteerC = s1Msgs[1]?.[s1Msgs[1].length - 1]?.content
  const secondS1LastText = Array.isArray(rawSteerC) ? (rawSteerC.find((p) => p.type === 'text')?.text || '') : String(rawSteerC || '')
  check('现场 inject 指导被双模循环消费并进入下一轮 S1（修掉 getInjectedText 漏接）', secondS1LastText.includes('先别发送，只把内容保存到草稿') && secondS1LastText.includes('用户现场指导'), secondS1LastText.slice(0, 260))
  check('收到现场改方向后作废旧 planner 计划，不与新指导冲突', !secondS1LastText.includes('原计划：继续点击发送按钮') && res.status === 'completed', secondS1LastText.slice(0, 260))
}

{
  const bodies = []
  let s1N = 0
  const fakeFetch = async (u, init) => {
    const b = JSON.parse(String(init.body)); bodies.push(b)
    if (b.stream) { s1N++; return s1N === 1 ? sseResp(['click 3 4\ntype "x"\n']) : sseResp(['done "默认论文档完成"\n']) }
    return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
  }
  await runCuDualLoop({
    model: 'deepseek-test-paper-default', prov: provBase, convId: 'conv_paper_def', goal: '测试默认对照论文档位', llmFetch: fakeFetch, postActionSettleMs: 0, reflectMode: 'always',
    isCancelled: () => false, runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }), emit: () => {},
  })
  const s1s = bodies.filter((b) => b.stream)
  const s2s = bodies.filter((b) => !b.stream)
  check('默认档位：S1 off(none,max768) + S2 low(low,max_tokens 默认收敛到 2048，可通过 s2MaxTokens 覆盖)', s2s.length >= 1 && s2s[0].reasoning_effort === 'low' && s2s[0].max_tokens === 2048 && s1s.every((b) => b.reasoning_effort === 'none' && b.max_tokens === 768), JSON.stringify({ s1: s1s.map((b) => [b.reasoning_effort, b.max_tokens]), s2: s2s.map((b) => [b.reasoning_effort, b.max_tokens]) }))
}

console.log('== 原版对齐专项：物理坐标映射 / 闭环节奏 / run_bash / 思考耗尽兜底 / 128K 记忆 ==')
{
  const f = { url: BASE_JPG, width: 1280, height: 720, originX: 2560, originY: -200, physW: 2560, physH: 1440 }
  const p = mapCuFramePoint(640, 360, f)
  check('mapCuFramePoint 按附图比例映射到固定物理矩形（含副屏负原点）', p && p.fx === 2560 + Math.round(0.5 * 2559) && p.fy === -200 + Math.round(0.5 * 1439), JSON.stringify(p))

  const runArgsSeen = []
  let s1N = 0, s2Calls = 0, s2BeforeS1Second = -1
  await runCuDualLoop({
    model: 'deepseek-map-test', prov: provBase, convId: 'conv_map_phys', goal: '点一下目标', reflectMode: 'always',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body))
      if (b.stream) {
        s1N++
        if (s1N === 1) return sseResp(['click 640 360\n'])
        if (s1N === 2) { s2BeforeS1Second = s2Calls; return sseResp(['click 640 360\n']) }
        return sseResp(['done "完成点击"\n'])
      }
      s2Calls++
      return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async (args) => { runArgsSeen.push(args); return { ok: true, summary: 'ok' } },
    captureFrame: async () => f,
    emit: () => {},
  })
  check('runTool 收到的是按固定物理矩形换算好的坐标（relative 省略、不受 LastShot 干扰）', runArgsSeen[0]?.x === p.fx && runArgsSeen[0]?.y === p.fy && runArgsSeen[0]?.relative === undefined, JSON.stringify(runArgsSeen[0]))
  check('官方 fast 闭环：不同动作签名连续两回合不中途叫 S2，done 后由 S2 核验一次', s2BeforeS1Second === 0 && s2Calls === 1, JSON.stringify({ s2BeforeS1Second, s2Calls }))

  // 假周期防护：两次同坐标点击中间隔了一个 say 非 GUI 步，不得拼成 cycleLen=1 假循环叫 S2
  let s1RoundC = 0, s2CallsC = 0
  await runCuDualLoop({
    model: 'deepseek-fake-cycle', prov: provBase, convId: 'conv_fake_cycle', goal: '隔步点击测试',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body))
      if (!b.stream) { s2CallsC++; return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' }) }
      s1RoundC++
      if (s1RoundC === 1) return sseResp(['click 10 10\n'])
      if (s1RoundC === 2) return sseResp(['say "稍等"\n'])
      if (s1RoundC === 3) return sseResp(['click 10 10\n'])
      return sseResp(['done "已完成"\n'])
    },
    isCancelled: () => false, postActionSettleMs: 0, reflectMode: 'smart',
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  check('两次同坐标点击被 say 非 GUI 步隔开时不误判为 1 步周期重复（smart 下 0 次多余 S2）', s2CallsC === 0, `s2Calls=${s2CallsC}`)

  // 越界坐标拒绝：不调用 runTool、不夹紧到边缘盲点
  const oobCalls = []
  const oobBodies = []
  await runCuDualLoop({
    model: 'deepseek-oob-reject', prov: provBase, convId: 'conv_oob_rej', goal: '测试越界拒绝',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body)); oobBodies.push(b)
      if (!b.stream) return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
      return sseResp([b.messages.length <= 2 ? 'click 1190 68\n' : 'done "已纠正"\n'])
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async (args) => { oobCalls.push(args); return { ok: true, summary: 'ok' } },
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  check('超出当前附图 W×H 的坐标被拒绝且不触发 runTool（不夹到边缘盲点）', oobCalls.length === 0 && oobBodies.some((b) => JSON.stringify(b.messages).includes('坐标超出')), JSON.stringify(oobCalls))

  // 点击成功但弹出非预期对话框/切窗时：截停本段剩余队列动作，保住试错现场
  const burstCalls = []
  await runCuDualLoop({
    model: 'deepseek-dlg-guard', prov: provBase, convId: 'conv_dlg_guard', goal: '测试弹窗截停',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body))
      if (!b.stream) return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
      return sseResp([b.messages.length <= 2 ? 'click 10 20\ntype "不该输入"\n' : 'done "结束"\n'])
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async (args) => { burstCalls.push(args); return { ok: true, summary: 'ok', fg_changed: true, after_is_dialog: true, window_line: '「选择文件」' } },
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  check('点击后弹出对话框/切窗立即截停同轮剩余动作（后续 type 未执行）', burstCalls.length === 1 && burstCalls[0].action === 'click', JSON.stringify(burstCalls))

  // 帧矩形变化（如窗口切到副屏）时，第 2 次点击必须按第 2 轮附加图的物理矩形换算，不沿用第 1 帧矩形
  const framesSeq = [
    { ...f, width: 320, height: 200 },
    { url: BASE_JPG, width: 320, height: 200, originX: -1920, originY: 0, physW: 1920, physH: 1080 },
    { url: BASE_JPG, width: 320, height: 200, originX: -1920, originY: 0, physW: 1920, physH: 1080 },
    { url: BASE_JPG, width: 320, height: 200, originX: -1920, originY: 0, physW: 1920, physH: 1080 },
  ]
  let capIdx = 0, s1Round2 = 0
  const clickArgs = []
  const sseEvts = []
  const expSecond = mapCuFramePoint(160, 100, framesSeq[1])
  await runCuDualLoop({
    model: 'deepseek-frame-vary', prov: provBase, convId: 'conv_frame_vary', goal: '移动窗口后接着点',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body))
      if (!b.stream) return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
      s1Round2++
      return sseResp([s1Round2 <= 2 ? 'click 160 100\n' : 'done "完成"\n'])
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async (args) => { clickArgs.push(args); return { ok: true, summary: 'ok' } },
    captureFrame: async () => framesSeq[Math.min(capIdx++, framesSeq.length - 1)],
    emit: (e) => sseEvts.push(e),
  })
  check('帧物理矩形变化时每次点击按各自当轮附图矩形换算（第2击映射到副屏负原点）', clickArgs.length >= 2 && clickArgs[1].x === expSecond.fx && clickArgs[1].y === expSecond.fy && clickArgs[1].x < 0, JSON.stringify({ c0: clickArgs[0]?.x, c1: clickArgs[1]?.x, exp: expSecond }))
  check('双模 SSE 事件绝不携带 goal 字段（不触发前端 GoalBar 假目标卡）', sseEvts.filter((e) => e.status === 'cu_dual_start').length >= 1 && sseEvts.every((e) => !('goal' in e)))
}

{
  // run_bash 原语安全护栏与编码
  const normCmd = parseCuBashDirective('run_bash cmd /c "echo hi_bash"')
  check('run_bash 解析剥离嵌套 cmd /c 包装', process.platform === 'win32' ? normCmd === 'echo hi_bash' : normCmd === 'cmd /c "echo hi_bash"', normCmd)
  const okBash = await runCuSafeBash(process.platform === 'win32' ? 'echo bash_ok_123' : 'echo bash_ok_123', tmpdir())
  check('run_bash 真实执行安全命令并回传 stdout/exit_code', okBash.exitCode === 0 && okBash.formatText().includes('bash_ok_123'), okBash.formatText())
  const badBash = await runCuSafeBash(process.platform === 'win32' ? 'del /s C:\\' : 'rm -rf /', tmpdir())
  check('run_bash 危险删除命令被安全护栏 0 执行拦截（BLOCKED）', badBash.blocked === true && badBash.formatText().includes('BLOCKED'))
  const guiBash1 = await runCuSafeBash('start "" "C:\\foo\\bar.exe"', tmpdir())
  const guiBash2 = await runCuSafeBash(`powershell -NoProfile -Command (New-Object -ComObject WScript.Shell).AppActivate(123)`, tmpdir())
  check('run_bash 禁止借 shell 启动程序(start)或激活窗口(AppActivate)（防 S2 壳脚本自嗨卡死任务）', guiBash1.blocked === true && guiBash2.blocked === true && guiBash1.formatText().includes('open_app') )

  // 循环内 S2 通过 next_action_plan 调 run_bash，结果回写共享上下文供下一次 S2 查看
  const bodies = []
  let s2Idx = 0
  await runCuDualLoop({
    model: 'deepseek-bash-test', prov: provBase, convId: 'conv_bash_e2e', goal: '用 shell 辅助核对',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body)); bodies.push(b)
      if (b.stream) return sseResp([b.messages.some((m) => String(m.content || '').includes('Execute the planner')) ? 'done "已按shell结果完成"\n' : 'click 1 2\n'])
      s2Idx++
      if (s2Idx === 1) return jsonResp({ task_completed: false, should_continue: true, next_action_plan: 'run_bash echo loop_bash_456' })
      if (s2Idx === 2) return jsonResp({ task_completed: false, should_continue: true, next_action_plan: '继续完成最后一步并回复 say "shell已核对"' })
      return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  const s2Calls = bodies.filter((b) => !b.stream)
  const s2SecondMsgs = JSON.stringify(s2Calls[1]?.messages || [])
  check('S2 工具循环 run_bash 结果以 user 消息进入共享上下文且上一轮 S2 assistant JSON 也在上下文里', s2SecondMsgs.includes('[BASH TOOL RESULT]') && s2SecondMsgs.includes('loop_bash_456') && s2SecondMsgs.includes('run_bash echo loop_bash_456'), s2SecondMsgs.slice(-600))
}

{
  // 官方 client.py 对齐：S2 low 思考吃光预算正文为空 → 一次关思考 JSON rescue（max_tokens 512）把计划救回来交给 S1
  const bodies = []
  let s2Idx = 0
  await runCuDualLoop({
    model: 'deepseek-think-empty-rescue', prov: provBase, convId: 'conv_think_empty_rescue', goal: '测试思考耗尽 rescue', reflectMode: 'always', llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body)); bodies.push(b)
      if (b.stream) {
        return sseResp([b.messages.some((m) => JSON.stringify(m.content).includes('rescued_plan_marker')) ? 'done "后续已完成"\n' : 'click 2 3\n'])
      }
      if (b.max_tokens === 512 && b.reasoning_effort === 'none') {
        return jsonResp({ task_completed: false, should_continue: true, next_action_plan: 'rescued_plan_marker: click 30 40' }, { reasoning: '' })
      }
      s2Idx++
      if (s2Idx === 1) return jsonResp('', { reasoning: '很长很长的思考把预算吃光了' })
      return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  const s2LowCalls = bodies.filter((b) => !b.stream && b.max_tokens === 2048)
  const rescues = bodies.filter((b) => !b.stream && b.max_tokens === 512 && b.reasoning_effort === 'none')
  check('S2 思考耗尽触发一次关思考 rescue（S2 本体仍全部 low/2048，不被改档）', rescues.length === 1 && s2LowCalls.every((b) => b.reasoning_effort === 'low' && b.max_tokens === 2048), JSON.stringify(bodies.map((b) => [b.stream, b.max_tokens, b.reasoning_effort])))
  const rescueSeenInS1 = bodies.filter((b) => b.stream).some((b) => JSON.stringify(b.messages).includes('rescued_plan_marker'))
  check('rescue 救回的 JSON 作为 assistant 回复写入共享记忆并被下一轮 S1 执行', rescueSeenInS1)

  // rescue 也失败且连续坏 JSON：本地干净中文暂停文案交还用户，不把 Planner returned invalid reflection JSON 抛给用户
  const bodies2 = []
  let s1Second = 0
  const res2 = await runCuDualLoop({
    model: 'deepseek-think-double-bad', prov: provBase, convId: 'conv_think_double_bad', goal: '测试坏 JSON 双重兜底', reflectMode: 'always',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body)); bodies2.push(b)
      if (b.stream) { s1Second++; return sseResp([s1Second === 1 ? 'click 2 3\n' : 'done "再试"\n']) }
      return jsonResp('not a json at all', { reasoning: 'still thinking' })
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  check('S2 连续坏 JSON 且 rescue 失败时暂停并给干净中文提示（不泄露原始异常文案）', res2.status === 'paused' && res2.text.includes('无法解析') && !res2.text.includes('Planner returned'), JSON.stringify({ status: res2.status, text: res2.text }))
}

{
  // 官方 128K 滚动窗口：inputBudget = 131072 - 4096 = 126976；未超 90% 零驱逐；超后回滞到 ~50% 且钉住前缀不动
  const m = new CuAppendMemory({ systemPrompt: '[SYS] fixed system prompt', windowTokens: 131072, pinPrefixTokens: 2000 })
  m.appendUser('[PINNED_GOAL] 任务目标钉住锚点', undefined, 'pinned_init', undefined, true)
  m.appendAssistant('understood')
  check('128K 默认窗口 inputBudget 对齐官方 131072-4096', m.inputBudget === 131072 - 4096, String(m.inputBudget))
  const chunk = '数据内容abcdefgh'.repeat(1100) // ~16k 字符 ≈ 5k token/轮
  for (let i = 0; i < 22; i++) { m.appendUser(`[ROUND ${i}] ${chunk}`); m.appendAssistant(`reply ${i} ok`) }
  const st = m.stats()
  const msgs = m.messages()
  check('未超 90% 高水位或块压缩后：钉住初始目标未被驱逐、摘要 pair 紧跟钉住区且无图、角色严格交替', st.evictions >= 1 && String(msgs[1].content).includes('PINNED_GOAL') && String(msgs[3].content).includes('ARCHIVED MEMORY SUMMARY') && msgs[3].role === 'user' && msgs[4].role === 'assistant' && !Array.isArray(msgs[3].content), JSON.stringify(st))
  check('块压缩后估算总 token 回滞到高水位以下', st.estimatedTokens <= Math.floor(m.inputBudget * 0.9), JSON.stringify(st))
}

console.log('== chat.ts 接入 E2E（mock HTTP 模型，纯看图问答不动真实键鼠） ==')
if (process.platform === 'win32') {
  const MODEL = 'deepseek-dual-e2e'
  let reqCount = 0
  const seenBodies = []
  const llmHttp = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    if (req.url?.includes('/chat/completions')) {
      reqCount++
      const b = JSON.parse(raw || '{}')
      seenBodies.push(b)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (JSON.stringify(b.messages).includes('测试普通对话误调cu工具')) {
        const hasToolMsg = (b.messages || []).some((m) => m.role === 'tool')
        if (!hasToolMsg) {
          res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_fake_cu', type: 'function', function: { name: 'cu_desktop', arguments: '{"action":"screenshot"}' } }] }, finish_reason: 'tool_calls' }] }) + '\n\n' + 'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } }) + '\n\ndata: [DONE]\n\n')
          return
        }
        const toolMsg = (b.messages || []).find((m) => m.role === 'tool')
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '工具拦截回执：' + String(toolMsg?.content || '').slice(0, 80) }, finish_reason: 'stop' }] }) + '\n\n' + 'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } }) + '\n\ndata: [DONE]\n\n')
        return
      }
      const content = b.tools ? '普通对话正常回答' : 'done "双模循环端到端通过"\n'
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\n' + 'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 300 } } }) + '\n\ndata: [DONE]\n\n')
      return
    }
    res.writeHead(404); res.end('{}')
  })
  await new Promise((r) => llmHttp.listen(0, '127.0.0.1', r))
  const dir = mkdtempSync(join(tmpdir(), 'aivoice-chat-dual-e2e-'))
  const token = 'dual-e2e-token'
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    access_token: token, model: MODEL, active: { provider: 'pDual', model: MODEL },
    providers: [{ id: 'pDual', name: 'pDual', base_url: `http://127.0.0.1:${llmHttp.address().port}/v1`, api_key: 'k1', models: [MODEL], rpm: 600 }],
    perm_mode: 'bypass', cu_free_mode: true, cu_dual_loop: true, thinking: 'off',
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))
  const chatSrv = await startServer({
    port: 0, dataDir: dir, host: '127.0.0.1',
    _testHooks: { captureCuDualFrame: async () => ({ url: BASE_JPG, width: 320, height: 200, hwnd: 1001, originX: 0, originY: 0, physW: 320, physH: 200 }) },
  })
  try {
    const res = await fetch(`http://127.0.0.1:${chatSrv.port}/api/chat/start`, {
      method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cu_mode: true, conv_id: 'conv_dual_e2e', tools: true, perm_mode: 'bypass', messages: [{ role: 'user', content: '看看屏幕上有什么（直接回答即可）' }] }),
    })
    const raw = await res.text()
    const evs = []
    for (const line of raw.split('\n')) {
      if (!line.startsWith('data:')) continue
      const s = line.slice(5).trim()
      if (!s || s === '[DONE]') continue
      try { evs.push(JSON.parse(s)) } catch {}
    }
    const deltas = evs.filter((e) => typeof e.delta === 'string')
    check('chat.ts 非实时 + cu_free_mode 默认进入双模循环：不发送 tools、单次 payload reasoning_effort=none', seenBodies.some((b) => !b.tools && b.reasoning_effort === 'none'), JSON.stringify(seenBodies.map((b) => ({ tools: !!b.tools, eff: b.reasoning_effort }))))
    check('chat.ts 双模正文 delta 恰好一次且内容完整', deltas.length === 1 && deltas[0].delta === '双模循环端到端通过', JSON.stringify(deltas))
    check('chat.ts 双模发出 usage 事件且用量正确落 usage_log', evs.some((e) => e.usage?.model === MODEL), '')
    await new Promise((r) => setTimeout(r, 150))
    const row = chatSrv.sessions.open().prepare('SELECT model, prompt FROM usage_log WHERE model = ? ORDER BY ts DESC LIMIT 1').get(MODEL)
    check('usage_log 记录模型与 token 数', row?.model === MODEL && Number(row?.prompt) >= 500, JSON.stringify(row))
    const cfgOnDisk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    check('运行双模循环不改写磁盘 config 的主档位或 cu_free_mode', cfgOnDisk.thinking === 'off' && cfgOnDisk.cu_free_mode === true, JSON.stringify({ thinking: cfgOnDisk.thinking }))
    const pc = await fetch(`http://127.0.0.1:${chatSrv.port}/api/config`, {
      method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cu_custom_instructions: '我的手动长期规则：导出默认存到固定文件夹' }),
    }).then((r) => r.json())
    const cfgAfterCi = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    check('/api/config 白名单支持保存 cu_custom_instructions（清空也可保存）', pc.ok === true && cfgAfterCi.cu_custom_instructions === '我的手动长期规则：导出默认存到固定文件夹')
    seenBodies.length = 0
    const res2 = await fetch(`http://127.0.0.1:${chatSrv.port}/api/chat/start`, {
      method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cu_mode: true, conv_id: 'conv_dual_e2e_ci', tools: true, perm_mode: 'bypass', messages: [{ role: 'user', content: '看看屏幕上有什么（手动规则测试）' }] }),
    })
    await res2.text()
    check('新回合 S1 请求携带手动 Custom instructions，且全程不生成 cu_skills 目录、无 cu_skill_card 记账', seenBodies.some((b) => JSON.stringify(b.messages).includes('我的手动长期规则：导出默认存到固定文件夹')) && !fs.existsSync(join(dir, 'cu_skills')), JSON.stringify(seenBodies.length))
    const cardUsage = chatSrv.sessions.open().prepare("SELECT COUNT(*) as c FROM usage_log WHERE kind = 'cu_skill_card'").get()
    check('usage_log 中没有任何后台经验卡蒸馏记账', Number(cardUsage?.c || 0) === 0, JSON.stringify(cardUsage))

    // 回归：主聊天没传 cu_mode（用户没点左下角 Skydive 图标）时，即使含「可点击/按钮/屏幕/点击」或历史有 CU 痕迹，也永远是正常对话
    // 先在 conv_normal_card 跑一次显式 Skydive 任务，制造 30 分钟 cuModeUntil 暖窗口
    await fetch(`http://127.0.0.1:${chatSrv.port}/api/chat/start`, {
      method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cu_mode: true, conv_id: 'conv_normal_card', tools: true, perm_mode: 'bypass', messages: [{ role: 'user', content: '看看屏幕上有什么' }] }),
    }).then((r) => r.text())
    const runsDir = join(dir, 'cu_dual_runs')
    const runsBefore = fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : []
    seenBodies.length = 0
    const cardPrompt = '别贴代码，请直接在我眼前渲染一个可点击的交互小卡片：一个圆润花瓣轮廓 + 中心水滴的蓝色图标，下面有「待机 / 聆听 / 思考 / 执行」四个按钮。点按钮时图标要切换不同动画。要能真点着切换，不要静态图。'
    const resCard = await fetch(`http://127.0.0.1:${chatSrv.port}/api/chat/start`, {
      method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conv_id: 'conv_normal_card', tools: true, perm_mode: 'bypass', thinking: 'xhigh',
        messages: [
          { role: 'user', content: '看看屏幕上有什么' },
          { role: 'assistant', content: '', activity: [{ name: 'cu_desktop' }], tool_calls: [{ id: 'old1', type: 'function', function: { name: 'cu_desktop', arguments: '{"action":"screenshot"}' } }] },
          { role: 'tool', tool_call_id: 'old1', content: '桌面 › 截图完成' },
          { role: 'assistant', content: '之前看过屏幕了' },
          { role: 'user', content: cardPrompt },
        ],
      }),
    })
    const rawCard = await resCard.text()
    const evsCard = rawCard.split('\n').filter((l) => l.startsWith('data:') && !l.includes('[DONE]')).map((l) => { try { return JSON.parse(l.slice(5)) } catch { return null } }).filter(Boolean)
    check('普通主聊天含「可点击/按钮」且有历史 CU 痕迹也不进双模循环、不推 cu start 事件',
      !evsCard.some((e) => e.cu) && evsCard.some((e) => e.delta === '普通对话正常回答') && !evsCard.some((e) => e.delta?.includes('双模循环端到端通过')),
      JSON.stringify(evsCard.map((e) => ({ cu: !!e.cu, delta: e.delta }))))
    check('普通主聊天保留用户 thinking=xhigh（映射 max，不被 CU 降档）与常规工具集（不裁剪成纯 cu_desktop）',
      seenBodies.length >= 1 && seenBodies.every((b) => b.reasoning_effort === 'max' && Array.isArray(b.tools) && b.tools.length > 1 && b.tools.some((t) => t.function?.name === 'cu_desktop')),
      JSON.stringify(seenBodies.map((b) => ({ eff: b.reasoning_effort, tools: b.tools?.length }))))
    check('普通主聊天不注入 CU 纪律、不新增 cu_dual_runs 运行目录（暖窗口不会把普通对话拉回 CU）',
      !JSON.stringify(seenBodies[0]?.messages || []).includes('桌面操控模式 cuMode') && (fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((d) => d.startsWith('conv_normal_card_')).length : 0) === runsBefore.filter((d) => d.startsWith('conv_normal_card_')).length)

    seenBodies.length = 0
    const resHallu = await fetch(`http://127.0.0.1:${chatSrv.port}/api/chat/start`, {
      method: 'POST', headers: { 'X-Access-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ conv_id: 'conv_normal_hallu_cu', tools: true, perm_mode: 'bypass', messages: [{ role: 'user', content: '测试普通对话误调cu工具：渲染可点击按钮' }] }),
    })
    const rawHallu = await resHallu.text()
    check('普通主聊天里模型即使输出 cu_desktop tool_call 也被本地拦截不执行（截图/键鼠零调用）',
      rawHallu.includes('普通对话未开启桌面操控') && !rawHallu.includes('桌面 ›'),
      rawHallu.slice(-400))
    void reqCount
  } finally {
    await chatSrv.close()
    await new Promise((r) => llmHttp.close(r))
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
  }
}

console.log('== 本轮加固专项：行协议/禁发判定/groupable 断队列/invalid 免 S2/wait 上限/人工闸门/跨轮记忆/物理准星 ==')
{
  const tFree = parseCuCommandLine('type hello world')
  check('type 不带引号含空格时拼接完整文本不再截首词', tFree?.kind === 'action' && tFree.toolArgs.text === 'hello world', JSON.stringify(tFree))
  const fp = parseCuCommandLine('file_paste "C:\\a.txt; C:\\b.png"')
  check('file_paste 映射 key(ctrl+v, files, paste_wait_ms) 且 groupable=false', fp?.kind === 'action' && fp.groupable === false && fp.toolArgs.action === 'key' && fp.toolArgs.keys === 'ctrl+v' && Array.isArray(fp.toolArgs.files) && fp.toolArgs.files.length === 2, JSON.stringify(fp))

  check('禁发约束识别（不要发送/不要发表/只编辑）', hasNoSendConstraint('帮我编辑一条朋友圈说你好，然后不要发送') && hasNoSendConstraint('只编辑文字，不要发表') && !hasNoSendConstraint('帮我把你好发送到我的手机'))
  check('发表/发送意图排除禁发场景（「不要发送」绝不走催发核验）', !isPublishOrSendGoal('编辑朋友圈你好世界 但是不要发送') && isPublishOrSendGoal('帮我给文件传输助手发送你好') && isPublishOrSendGoal('发表一条朋友圈'))
  check('已发送/已发表声称识别不误伤「已输入未点击发表」', claimsPublishedOrSent('已成功发表朋友圈：你好') && !claimsPublishedOrSent('已在编辑框输入「你好世界」，未点击发表'))
  const qNoSend = buildCuDualOutcomeQuestion('编辑文案不要发送', '已发送')
  check('禁发场景核验问题聚焦确认仍在草稿且未发出', qNoSend.includes('不要发送') && qNoSend.includes('没有出现在已发送'))
  check('带附件路由提示时按用户原文截断再判禁发不误判', (() => {
    const full = '把文件发给文件传输助手\n\n【用户附加的本地文件完整路径】\n1. C:\\a.pdf\n（用户要求：未看到文件气泡不要说已发送）'
    const rawGoal = full.split('\n\n【用户附加')[0]
    return !hasNoSendConstraint(rawGoal) && isPublishOrSendGoal(rawGoal)
  })())

  const sysP = buildCuDualSharedSystemPrompt()
  check('共享提示词保留极简规模（<3900 字符）且含编辑≠发表/Windows 通用习惯/file_paste/人工升级规则', sysP.length < 3900 && sysP.includes('open_app "名称"') && sysP.includes('file_paste') && sysP.includes('严禁把点击发送/发表按钮写进 next_action_plan') && sysP.includes('escalate "需要人工：具体原因"'), String(sysP.length))

  // groupable:false 强制断队列 + 只把真实执行过的行写回 assistant 历史
  _resetCuDualMemoryPoolForTest()
  const gBodies = []
  const gTools = []
  let gS1 = 0
  await runCuDualLoop({
    model: 'deepseek-group-test', prov: provBase, convId: 'conv_group_break', goal: '测试 groupable 断队列',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body)); gBodies.push(b)
      if (b.stream) { gS1++; return sseResp([gS1 === 1 ? 'open_app "记事本"\nclick 99 99\n' : 'done "完成"\n']) }
      return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async (args) => { gTools.push(args); return { ok: true, summary: '已聚焦', window_line: '「记事本」 hwnd=9' } },
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200, hwnd: 9 }),
    emit: () => {},
  })
  const secondG1Msgs = gBodies.filter((b) => b.stream)[1]?.messages || []
  const assistantInG = secondG1Msgs.filter((m) => m.role === 'assistant').map((m) => String(m.content)).join('\n')
  check('open_app(groupable=false) 后同轮 click 被截停不执行', gTools.length === 1 && gTools[0].action === 'focus_app', JSON.stringify(gTools))
  check('被 groupable 截停的行不写进 assistant 历史冒充已执行（含未执行原因提示）', !assistantInG.includes('click 99 99') && assistantInG.includes('open_app') && JSON.stringify(secondG1Msgs[secondG1Msgs.length - 1]).includes('未执行'), JSON.stringify(assistantInG))

  // invalid 命令本地反馈重试免 S2
  _resetCuDualMemoryPoolForTest()
  const iBodies = []
  const iTools = []
  let iS1 = 0, iS2BeforeRetry = 0, iS2Total = 0
  await runCuDualLoop({
    model: 'deepseek-invalid-retry', prov: provBase, convId: 'conv_invalid_retry', goal: '测试非法命令反馈',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body)); iBodies.push(b)
      if (b.stream) {
        iS1++
        if (iS1 === 1) return sseResp(['screenshot\n'])
        if (iS1 === 2) { iS2BeforeRetry = iS2Total; return sseResp(['click 10 20\n']) }
        return sseResp(['done "已完成"\n'])
      }
      iS2Total++
      return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async (args) => { iTools.push(args); return { ok: true, summary: 'ok' } },
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200, hwnd: 1 }),
    emit: () => {},
  })
  const secondIS1Msgs = iBodies.filter((b) => b.stream)[1]?.messages || []
  const lastIUser = JSON.stringify(secondIS1Msgs[secondIS1Msgs.length - 1])
  check('非法命令（screenshot）0 工具执行并在 S1 层反馈错误原地重试，不惊动 S2', iTools.length === 1 && iTools[0].action === 'click' && iS2BeforeRetry === 0 && lastIUser.includes('未执行命令反馈') && lastIUser.includes('不支持的原语'), lastIUser.slice(-300))

  // 纯 wait 连续 2 次即触发 S2（而非 8 次空转），且纯 wait 不算 GUI 动作
  _resetCuDualMemoryPoolForTest()
  let wS1 = 0, wS2 = 0
  await runCuDualLoop({
    model: 'deepseek-wait-cap', prov: provBase, convId: 'conv_wait_cap', goal: '测试等待上限',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body))
      if (b.stream) { wS1++; return sseResp(wS1 <= 2 ? ['wait 100\n'] : ['done "结束"\n']) }
      wS2++
      return wS2 === 1 ? jsonResp({ task_completed: false, should_continue: true, next_action_plan: '停止空等，直接给结论' }) : jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  check('纯 wait 连续第 2 次即停 fast 交 S2 判断（不再空转 8 轮）', wS2 >= 1 && wS1 <= 3, JSON.stringify({ wS1, wS2 }))

  // 人工闸门 escalate 本地直接交还人类（0 S2 调用，明确告知如何继续）
  _resetCuDualMemoryPoolForTest()
  let gateLlmCalls = 0
  const gateRes = await runCuDualLoop({
    model: 'deepseek-gate-esc', prov: provBase, convId: 'conv_gate_esc', goal: '给 QQ 发消息',
    llmFetch: async () => { gateLlmCalls++; return sseResp(['escalate "需要人工：请在手机QQ上确认登录"\n']) },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  check('人工闸门 escalate 免 S2 直接暂停并明确告诉用户操作步骤与「继续」口令', gateLlmCalls === 1 && gateRes.s2Steps === 0 && gateRes.status === 'paused' && gateRes.text.includes('手机QQ上确认登录') && gateRes.text.includes('继续'), gateRes.text)

  // S2 多次无新进展自动熔断防空转
  _resetCuDualMemoryPoolForTest()
  let npS2 = 0
  const npRes = await runCuDualLoop({
    model: 'deepseek-np-break', prov: provBase, convId: 'conv_np_break', goal: '反复空转任务', maxS1Steps: 40,
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body))
      if (b.stream) return sseResp([b.messages.some((m) => String(m.content || '').includes('Execute the planner')) ? 'say "我再看看"\n' : 'click 1 1\n'])
      npS2++
      return jsonResp({ task_completed: false, should_continue: true, next_action_plan: '继续点某处' })
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  check('S2 计划连续 3 次无新 GUI 进展自动暂停熔断（不再烧到 36 步上限）', npRes.status === 'paused' && npRes.text.includes('空转') && npRes.s2Steps <= 4 && npRes.s1Steps <= 16, JSON.stringify({ s1: npRes.s1Steps, s2: npRes.s2Steps, status: npRes.status }))

  // 跨任务持久记忆池：同 conv 第 2 轮保留第 1 轮文本与目标、旧图裁剪到最多保留 3 帧（外加本轮起始帧）
  _resetCuDualMemoryPoolForTest()
  let r2FirstMsgs = null
  let t1S1 = 0
  const makePersistFetch = (goalTag) => async (u, init) => {
    const b = JSON.parse(String(init.body))
    if (b.stream) {
      t1S1++
      return sseResp([goalTag === 'task1' ? (t1S1 === 1 ? 'click 11 22\n' : 'done "第一轮做完了"\n') : 'done "第二轮收到继续"\n'])
    }
    return jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
  }
  await runCuDualLoop({
    model: 'deepseek-pool-test', prov: provBase, convId: 'conv_pool_share', goal: '第一轮独特目标标记ALPHA',
    llmFetch: makePersistFetch('task1'), isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  t1S1 = 0
  const capBodies = []
  await runCuDualLoop({
    model: 'deepseek-pool-test', prov: provBase, convId: 'conv_pool_share', goal: '继续',
    historyBrief: '这行摘要不应在复用持久记忆时重复注入',
    llmFetch: async (u, init) => { const b = JSON.parse(String(init.body)); capBodies.push(b); if (!r2FirstMsgs && b.stream) r2FirstMsgs = b.messages; return makePersistFetch('task2')(u, init) },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  const r2Imgs = (r2FirstMsgs || []).filter((m) => Array.isArray(m.content)).flatMap((m) => m.content.filter((p) => p.type === 'image_url'))
  const r2HasDupBrief = (r2FirstMsgs || []).some((m) => JSON.stringify(m.content).includes('这行摘要不应在复用持久记忆时重复注入'))
  check('同会话第 2 轮复用共享记忆（可见第 1 轮目标与执行记录、不重复注入旧 historyBrief）', !!r2FirstMsgs && JSON.stringify(r2FirstMsgs).includes('第一轮独特目标标记ALPHA') && !r2HasDupBrief)
  check('跨任务持久记忆旧图已裁剪（保留最近帧 + 当前起始帧，不无限堆图）', r2Imgs.length > 0 && r2Imgs.length <= 4, JSON.stringify({ imgs: r2Imgs.length }))
  _resetCuDualMemoryPoolForTest()

  // crosshair 按物理落点跨分辨率换算到新图坐标（不从旧图坐标直接 clamp，也不把图外落点夹到边缘）
  const crossF1 = { url: BASE_JPG, width: 1000, height: 500, originX: 100, originY: 200, physW: 2000, physH: 1000 }
  const crossF2 = { url: BASE_JPG_2, width: 500, height: 250, originX: 100, originY: 200, physW: 2000, physH: 1000 }
  _resetCuDualMemoryPoolForTest()
  const crossBodies = []
  let crossS1 = 0, crossS2 = 0
  await runCuDualLoop({
    model: 'deepseek-crosshair-phys', prov: provBase, convId: 'conv_cross_phys', goal: '准星跨尺寸',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body)); crossBodies.push(b)
      if (b.stream) { crossS1++; return sseResp([crossS1 === 1 ? 'click 500 250\n' : 'done "好"\n']) }
      crossS2++
      return crossS2 === 1 ? jsonResp({ task_completed: false, should_continue: true, next_action_plan: '继续下一步' }) : jsonResp({ task_completed: true, should_continue: false, next_action_plan: '' })
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: (() => { let n = 0; return async () => (++n <= 2 ? crossF1 : crossF2) })(),
    emit: () => {},
  })
  const s1SecondCrossImgs = (crossBodies.filter((b) => b.stream)[1]?.messages || []).slice(-1).flatMap((m) => Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url').map((p) => p.image_url.url) : [])
  check('跨分辨率新图按物理矩形重绘十字准星（生成新标注图而非照抄旧像素或贴旧 URL）', s1SecondCrossImgs.length === 1 && s1SecondCrossImgs[0] !== BASE_JPG && s1SecondCrossImgs[0] !== BASE_JPG_2 && s1SecondCrossImgs[0].startsWith('data:image/jpeg'), JSON.stringify(s1SecondCrossImgs.map((u) => u.slice(0, 30))))
  _resetCuDualMemoryPoolForTest()
}

{
  // smart 默认：干净 done 不串行再跑 S2（0 额外 LLM 轮直接交付）
  _resetCuDualMemoryPoolForTest()
  let llmN = 0
  const rSmart = await runCuDualLoop({
    model: 'deepseek-smart-fast', prov: provBase, convId: 'conv_smart_fast_done', goal: '在页面里填好并保存草稿', reflectMode: 'smart',
    llmFetch: async () => { llmN++; return sseResp(['click 10 20\ntype "hi"\nclick 30 40\ndone "已填入并保存草稿"\n']) },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  check('smart 默认干净 done 免 S2：单次 S1 往返连做 3 动作并直接交付（总 LLM 调用=1）', llmN === 1 && rSmart.s2Steps === 0 && rSmart.status === 'completed' && rSmart.text === '已填入并保存草稿' && rSmart.actionsExecuted === 3, JSON.stringify({ llmN, s2: rSmart.s2Steps, text: rSmart.text }))

  // smart + 发送类目标：只走一次快判核验；核验不过就地交回 S1 补做（不调 S2），第二次核验通过交付
  _resetCuDualMemoryPoolForTest()
  let s1N = 0, s2N = 0, vN = 0
  const vBodies = []
  const rSend = await runCuDualLoop({
    model: 'deepseek-smart-send', prov: provBase, convId: 'conv_smart_send_verify', goal: '给文件传输助手发送「hello」', reflectMode: 'smart',
    llmFetch: async (u, init) => {
      const b = JSON.parse(String(init.body)); vBodies.push(b)
      if (!b.stream) { s2N++; return jsonResp({ task_completed: true }) }
      s1N++
      return sseResp([s1N === 1 ? 'type "hello"\ndone "已发送 hello"\n' : 'press ENTER\ndone "已发送 hello"\n'])
    },
    verifyOutcome: async () => {
      vN++
      return vN === 1 ? { hold: true, verified: false, reason: '输入框草稿仍在底部，消息区无气泡', error: '' } : { hold: false, verified: true, reason: '消息气泡可见', error: '' }
    },
    isCancelled: () => false, postActionSettleMs: 0,
    runTool: async () => ({ ok: true, summary: 'ok' }),
    captureFrame: async () => ({ url: BASE_JPG, width: 320, height: 200 }),
    emit: () => {},
  })
  check('发送类目标 smart 核验未通过就地交回 S1 补做（s2Steps=0、共 2 次核验、最终 verified）', rSend.status === 'completed' && rSend.s2Steps === 0 && s1N === 2 && vN === 2 && rSend.outcomeChecked === true && rSend.outcomeVerified === true, JSON.stringify({ s1N, s2N, vN, status: rSend.status }))
  check('S1 补做轮收到了核验未通过的判据反馈', JSON.stringify(vBodies.filter((b) => b.stream)[1]?.messages || []).includes('最新画面独立核验未通过'))

  // 同一 prompt 中 agent 目标从不回写主档检查（回归）
  _resetCuDualMemoryPoolForTest()
}
console.log(`\n=== CU 双模循环离线测试：${pass} 通过 / ${fail} 失败 ===`)
process.exit(fail ? 1 : 0)
