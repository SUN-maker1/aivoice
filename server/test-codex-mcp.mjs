// Codex 内置 MCP 服务、namespace/custom 工具桥与 model_catalog 离线测试。
// 三层结构：
//   A 层：纯函数单元测试（namespace 拍平与还原、freeform custom_tool_call 转换、ModelInfo 字段完整性）——任何机器与 CI 必跑。
//   B 层：真实 startServer HTTP 测试 /internal/codex/mcp（鉴权隔离、协议握手、202 通知、405 GET、工具白名单安全边界、
//         show_widget 可视化意图拦截、ask_choice 阻塞并经 /api/answer-choice 应答、事件注入活跃任务 SSE、
//         config.toml 不落明文 token + 外部 MCP 原生透传）——任何机器与 CI 必跑。
//   C 层：真拉起官方 codex.exe（legacyRustBridge 完整链路）连接内置 MCP 执行工具，并验证开启 model_catalog 后
//         第三方模型经网关调用 Codex 原生 freeform apply_patch 在工作区真实写文件闭环。
//         CI / GITHUB_ACTIONS 或未找到官方二进制时自动 skip，绝不让云端 CI 红。

import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdirSync } from 'node:fs'
import { startServer } from './src/index.ts'
import {
  flattenCodexToolName,
  responsesToolsToChatTools,
  responsesInputToChatMessages,
  buildResponsesToolCallItem,
  ChatToResponsesTranslator,
  sanitizePatchText,
} from './src/coreCodex/responsesBridge.ts'
import { buildModelInfoEntry, collectCatalogModelInputs, writeCodexModelCatalog, AUTO_COMPACT_MAX_LIMIT } from './src/coreCodex/modelCatalog.ts'
import { findCodexBinary } from './src/coreCodex/appServerClient.ts'

let passed = 0
let failed = 0
let skipped = 0
const failures = []

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  [PASS] ${name}`)
  } else {
    failed++
    failures.push(name)
    console.error(`  [FAIL] ${name}${detail ? ' :: ' + String(detail).slice(0, 500) : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`
}
function chatSseText(text) {
  return [
    sseChunk({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }),
    sseChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 10 } } }),
    'data: [DONE]\n\n',
  ].join('')
}
function chatSseTool(id, name, args) {
  return [
    sseChunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] }, finish_reason: null }] }),
    sseChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 220, completion_tokens: 40 } }),
    'data: [DONE]\n\n',
  ].join('')
}

/** 非阻塞持续读 SSE 的读取器，支持按需取帧、搜索全量已收事件、后台自动批准确认卡 */
class SseReader {
  constructor(res, opts = {}) {
    this.reader = res.body.getReader()
    this.dec = new TextDecoder('utf-8')
    this.buf = ''
    this.queue = []
    this.all = []
    this.raw = ''
    this.done = false
    this.wake = null
    this.autoApprove = !!opts.autoApprove
    this.apiBase = opts.apiBase || ''
    this.apiHeaders = opts.apiHeaders || {}
    this._pump()
  }
  async _pump() {
    try {
      while (true) {
        const { value, done } = await this.reader.read()
        if (value) {
          const decoded = this.dec.decode(value, { stream: true })
          this.raw += decoded
          this.buf += decoded
          const lines = this.buf.split(/\r?\n/)
          this.buf = lines.pop() || ''
          for (const line of lines) {
            if (!line.startsWith('data:')) continue
            const s = line.slice(5).trim()
            if (!s) continue
            if (s === '[DONE]') {
              this.done = true
              this.queue.push({ __done: true })
            } else {
              try {
                const ev = JSON.parse(s)
                this.all.push(ev)
                this.queue.push(ev)
                if (this.autoApprove && ev.confirm?.id) {
                  fetch(`${this.apiBase}/api/tool_confirm`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', ...this.apiHeaders },
                    body: JSON.stringify({ id: ev.confirm.id, ok: true }),
                  }).catch(() => {})
                }
              } catch { /* 忽略非 JSON 行 */ }
            }
            this.wake?.()
          }
        }
        if (done) {
          this.done = true
          this.queue.push({ __end: true })
          this.wake?.()
          break
        }
      }
    } catch (e) {
      this.done = true
      this.queue.push({ __end: true, err: String(e?.message || e) })
      this.wake?.()
    }
  }
  async next(timeoutMs = 8000) {
    const t0 = Date.now()
    while (true) {
      if (this.queue.length) return this.queue.shift()
      if (Date.now() - t0 >= timeoutMs) return { __timeout: true }
      await new Promise((r) => {
        this.wake = r
        setTimeout(r, Math.min(100, timeoutMs - (Date.now() - t0)))
      })
      this.wake = null
    }
  }
  async until(pred, timeoutMs = 10_000) {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      const hit = this.all.find(pred)
      if (hit) return hit
      const item = await this.next(Math.min(300, timeoutMs - (Date.now() - t0)))
      if (item.__end || item.__done) return this.all.find(pred) || null
    }
    return null
  }
  async finish(timeoutMs = 15_000) {
    const t0 = Date.now()
    while (!this.done && Date.now() - t0 < timeoutMs) {
      await this.next(Math.min(500, timeoutMs - (Date.now() - t0)))
    }
    await sleep(50)
    return this.all
  }
}

// ==================== A. 纯单元测试 ====================
console.log('== A. namespace 拍平/还原、freeform custom_tool_call 与 ModelInfo 单元测试 ==')
{
  const f1 = flattenCodexToolName('mcp__aivoice', 'search_knowledge')
  check('namespace 工具拍平为 <ns>__<inner>', f1 === 'mcp__aivoice__search_knowledge', f1)
  check('默认 functions 命名空间不拼接前缀', flattenCodexToolName('functions', 'exec_command') === 'exec_command' && flattenCodexToolName('', 'exec_command') === 'exec_command')
  const longNs = 'mcp__' + 'very_long_server_name_'.repeat(4)
  const longT = 'tool_' + 'sub_part_'.repeat(10)
  const long1 = flattenCodexToolName(longNs, longT)
  const long2 = flattenCodexToolName(longNs, longT)
  const long3 = flattenCodexToolName(longNs, longT + 'x')
  check('超长名称压到 ≤64 且确定性一致、不同输入不碰撞', long1.length <= 64 && long1 === long2 && long1 !== long3 && /^[A-Za-z0-9_-]+$/.test(long1), `${long1} vs ${long3}`)

  const chatTools = responsesToolsToChatTools([
    { type: 'namespace', name: 'mcp__aivoice', description: '内置工具', tools: [
      { type: 'function', name: 'search_knowledge', description: '检索资料库', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { type: 'function', name: 'weather', description: '天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
    ] },
    { type: 'custom', name: 'apply_patch', description: '补丁工具' },
    { type: 'web_search' },
    { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
  ])
  const toolNames = chatTools.map((t) => t.function?.name)
  check('type:namespace 内所有函数都拍平下发给 Chat，exec_command 保留，web_search 过滤',
    toolNames.includes('mcp__aivoice__search_knowledge') && toolNames.includes('mcp__aivoice__weather') && toolNames.includes('exec_command') && !toolNames.includes('web_search'), JSON.stringify(toolNames))
  const apTool = chatTools.find((t) => t.function?.name === 'apply_patch')
  check('custom freeform apply_patch 转为带 input 字符串参数的 Chat function',
    apTool && apTool.function.parameters.properties?.input?.type === 'string' && JSON.stringify(apTool.function.parameters.required) === '["input"]', JSON.stringify(apTool))

  const fcItem = buildResponsesToolCallItem({ itemId: 'fc_1', callId: 'call_1', name: 'mcp__aivoice__search_knowledge', args: '{"query":"Rust"}' })
  check('Chat tool_call 还原为带 namespace + name 的 Codex function_call',
    fcItem.type === 'function_call' && fcItem.namespace === 'mcp__aivoice' && fcItem.name === 'search_knowledge' && fcItem.arguments === '{"query":"Rust"}' && fcItem.call_id === 'call_1', JSON.stringify(fcItem))

  const patchInput = '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch'
  const customItem = buildResponsesToolCallItem({ itemId: 'ct_1', callId: 'call_2', name: 'apply_patch', args: JSON.stringify({ input: patchInput }) })
  check('apply_patch Chat 参数还原为 custom_tool_call.input 原文（无二次 JSON 包装）',
    customItem.type === 'custom_tool_call' && customItem.name === 'apply_patch' && customItem.input === patchInput && customItem.call_id === 'call_2', JSON.stringify(customItem))

  // 流式 finish 完整链路：output_item.done 与 response.completed.output 均包含还原后的 item
  const tr = new ChatToResponsesTranslator()
  tr.feed({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_s1', type: 'function', function: { name: 'mcp__aivoice__weather', arguments: '{"city":' } }] }, finish_reason: null }] })
  tr.feed({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"北京"}' } }] }, finish_reason: null }] })
  tr.feed({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_s2', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: patchInput }) } }] }, finish_reason: null }] })
  const fin = tr.finish()
  const doneItems = fin.filter((e) => e.event === 'response.output_item.done').map((e) => e.data.item)
  const completed = fin.find((e) => e.event === 'response.completed')?.data?.response
  const wDone = doneItems.find((it) => it.type === 'function_call' && it.namespace === 'mcp__aivoice')
  const pDone = doneItems.find((it) => it.type === 'custom_tool_call')
  check('流式 finish 发出 weather 带 namespace 的 done 且参数跨片拼全', wDone?.name === 'weather' && wDone?.arguments === '{"city":"北京"}', JSON.stringify(wDone))
  check('流式 finish 发出 apply_patch 的 custom_tool_call done 且包含在 response.completed.output 中',
    pDone?.input === patchInput && completed?.output?.some((it) => it.type === 'custom_tool_call' && it.input === patchInput), JSON.stringify(completed?.output).slice(0, 300))

  // 下一轮 Codex 回传历史 input（带 namespace 的 function_call / custom_tool_call）→ Chat messages 名字必须与 tools 中拍平名一致
  const histMsgs = responsesInputToChatMessages([
    { type: 'function_call', name: 'search_knowledge', namespace: 'mcp__aivoice', arguments: '{"query":"Rust"}', call_id: 'call_h1' },
    { type: 'function_call_output', call_id: 'call_h1', output: '命中 3 条' },
    { type: 'custom_tool_call', name: 'apply_patch', input: patchInput, call_id: 'call_h2' },
    { type: 'custom_tool_call_output', call_id: 'call_h2', output: 'patch ok' },
  ])
  const a1 = histMsgs.find((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_h1')
  const t1 = histMsgs.find((m) => m.role === 'tool' && m.tool_call_id === 'call_h1')
  const a2 = histMsgs.find((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_h2')
  const t2 = histMsgs.find((m) => m.role === 'tool' && m.tool_call_id === 'call_h2')
  check('历史 input 中 namespace function_call 拍平回同一个 Chat 函数名且 tool 消息配对',
    a1?.tool_calls?.[0]?.function?.name === 'mcp__aivoice__search_knowledge' && t1?.content === '命中 3 条', JSON.stringify(histMsgs))
  check('历史 input 中 custom_tool_call 还原为 Chat 函数名与 {input} JSON 参数、custom_tool_call_output 转 role:tool',
    a2?.tool_calls?.[0]?.function?.name === 'apply_patch' && JSON.parse(a2.tool_calls[0].function.arguments).input === patchInput && t2?.content === 'patch ok', JSON.stringify(a2))

  const entry = buildModelInfoEntry({ slug: 'kimi-k3-test', ctx: 131072, vision: false })
  check('ModelInfo 目录项开启 direct 工具模式 + freeform apply_patch + 原生自动压缩窗口，并关闭 code_mode/websockets/tool_search',
    typeof entry.base_instructions === 'string' && entry.base_instructions.includes('Codex') &&
    entry.tool_mode === 'direct' && entry.apply_patch_tool_type === 'freeform' && entry.context_window === 131072 &&
    entry.auto_compact_token_limit === Math.floor(131072 * 0.85) && entry.supports_search_tool === false &&
    entry.prefer_websockets === false && entry.use_responses_lite === false && Array.isArray(entry.input_modalities) && !entry.input_modalities.includes('image'),
    JSON.stringify(entry).slice(0, 300))
  check('auto_compact_token_limit 上限封顶 18 万：1M 标称窗口收敛到 AUTO_COMPACT_MAX_LIMIT，小窗口（13 万）保持原 0.85 比例不变',
    buildModelInfoEntry({ slug: 'm-1m', ctx: 1_000_000, vision: true }).auto_compact_token_limit === AUTO_COMPACT_MAX_LIMIT &&
    buildModelInfoEntry({ slug: 'm-1m', ctx: 1_000_000, vision: true }).auto_compact_token_limit === 180_000 &&
    buildModelInfoEntry({ slug: 'm-128k', ctx: 131_072, vision: false }).auto_compact_token_limit === Math.floor(131_072 * 0.85))
  check('base_instructions 保留官方 prompt 原文前缀并拼接防并行误用/yield 30s 上限/优先内置浏览器规则',
    entry.base_instructions.includes('Never parallelize dependent file/image calls') &&
    entry.base_instructions.includes('yield limit is 30 seconds') &&
    entry.base_instructions.includes('ws_preview') && entry.base_instructions.startsWith('You are a coding agent running in the Codex CLI'))
  const levelEfforts = (entry.supported_reasoning_levels || []).map((x) => x.effort)
  check('ModelInfo supported_reasoning_levels 覆盖 none/minimal/low/medium/high/xhigh/max（防 Codex 把不支持档位强改成列表中间档）',
    ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].every((e) => levelEfforts.includes(e)), JSON.stringify(levelEfforts))
  check('sanitizePatchText 剥离 Markdown 围栏与引导/收尾废话',
    sanitizePatchText('好的，修改如下：\n```patch\n*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch\n```\n以上是修改') === '*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch')
  check('sanitizePatchText 缺 Begin/End 标记时自动补齐且不改动内部 diff 行',
    sanitizePatchText('*** Update File: a.ts\n@@\n-1\n+2') === '*** Begin Patch\n*** Update File: a.ts\n@@\n-1\n+2\n*** End Patch' && sanitizePatchText('not a patch') === 'not a patch')
  const cleanTs = responsesToolsToChatTools([{ type: 'custom', name: 'apply_patch', description: 'patch' }])
  void cleanTs
  const cleanCall = buildResponsesToolCallItem({ callId: 'c_patch_clean', name: 'apply_patch', args: JSON.stringify({ input: '```patch\n*** Begin Patch\n*** Add File: p.txt\n+ok' }) })
  check('buildResponsesToolCallItem 对 apply_patch 输出清洗后的 custom_tool_call（JSON 包裹 input 同样生效）',
    cleanCall.type === 'custom_tool_call' && cleanCall.name === 'apply_patch' && cleanCall.input === '*** Begin Patch\n*** Add File: p.txt\n+ok\n*** End Patch', JSON.stringify(cleanCall))
  const inputs = collectCatalogModelInputs({ model: 'm-a', providers: [{ id: 'p1', models: ['m-a'], model_meta: { 'm-a': { ctx: 999000, ctx_source: 'manual' } } }] }, ['m-extra'])
  check('collectCatalogModelInputs 汇总 extra/model/providers 并取 manual 上下文窗口',
    inputs.some((x) => x.slug === 'm-extra') && inputs.find((x) => x.slug === 'm-a')?.ctx === 999000, JSON.stringify(inputs))
  check('base_instructions 包含防同参数重复工具调用死循环红线',
    entry.base_instructions.includes('Never re-run the exact same command with the exact same arguments'))

  // writeCodexModelCatalog 内容未变跳过落盘重写（避免每轮同步写 ~1.8MB JSON 卡事件循环），内容变化才重写
  const dirCat = mkdtempSync(join(tmpdir(), 'aivoice-cat-skip-'))
  try {
    const homeCat = join(dirCat, 'codex_home')
    mkdirSync(homeCat, { recursive: true })
    const cfgPath = join(dirCat, 'config.json')
    writeFileSync(cfgPath, JSON.stringify({ model: 'm-cat-a', providers: [{ id: 'p1', models: ['m-cat-a'] }] }), 'utf8')
    const storeStub = { configPath: cfgPath }
    const catFile = writeCodexModelCatalog(homeCat, storeStub, [])
    const firstJson = JSON.parse(readFileSync(catFile, 'utf8'))
    const sentinel = new Date('2024-01-01T00:00:00Z')
    utimesSync(catFile, sentinel, sentinel)
    const mtSentinel = statSync(catFile).mtimeMs
    writeCodexModelCatalog(homeCat, storeStub, [])
    const mtAfterUnchanged = statSync(catFile).mtimeMs
    writeCodexModelCatalog(homeCat, storeStub, ['m-cat-added-later'])
    const mtAfterChanged = statSync(catFile).mtimeMs
    const changedJson = JSON.parse(readFileSync(catFile, 'utf8'))
    check('writeCodexModelCatalog 内容未变时跳过重写（mtime 不变），目录变化时才重写并含新模型',
      Array.isArray(firstJson.models) && firstJson.models.length > 0 &&
      mtAfterUnchanged === mtSentinel && mtAfterChanged !== mtSentinel &&
      changedJson.models.some((m) => m.slug === 'm-cat-added-later'),
      JSON.stringify({ mtSentinel, mtAfterUnchanged, mtAfterChanged }))
  } finally {
    try { rmSync(dirCat, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
  }
}

// ==================== B. 真实 HTTP MCP 端点 + Fake Codex 任务上下文 ====================
console.log('== B. 内置 MCP HTTP 协议、鉴权隔离、工具白名单与活跃任务交互测试 ==')
{
  const dir = mkdtempSync(join(tmpdir(), 'aivoice-mcp-http-'))
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    access_token: 'master-token-b',
    model: 'mock-model',
    providers: [{ id: 'p1', name: 'p1', base_url: 'http://127.0.0.1:9/v1', api_key: 'k', models: ['mock-model'], model_meta: { 'mock-model': { ctx: 65536 } } }],
    mcp_servers: [
      { name: 'ext_demo', enabled: true, command: 'node', args: ['ext-mcp.js'], env: { EXT_FOO: 'bar_val' } },
      { name: 'off_demo', enabled: false, command: 'should_not_appear', args: [] },
    ],
    skills: [], commands: [], hooks: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))

  // 可控 Fake Codex 客户端：turn/start 后挂起，等测试显式 finishTurns 才结束，给 MCP 交互留出确定性窗口
  let latestOpts = null
  const heldTurns = []
  const fakeFactory = (opts) => {
    latestOpts = opts
    let thN = 0
    return {
      async start() {},
      isRunning() { return true },
      async close() {},
      getStderrTail() { return [] },
      async request(method, params = {}) {
        if (method === 'thread/start') { thN++; return { thread: { id: `th_mcp_fake_${thN}` } } }
        if (method === 'turn/start') {
          const turnId = `turn_mcp_fake_${heldTurns.length + 1}`
          heldTurns.push({ threadId: params.threadId, turnId })
          return { turn: { id: turnId, status: 'inProgress' } }
        }
        return {}
      },
    }
  }
  const finishHeldTurns = () => {
    while (heldTurns.length) {
      const h = heldTurns.shift()
      latestOpts?.onNotification('item/agentMessage/delta', { threadId: h.threadId, turnId: h.turnId, itemId: `im_${h.turnId}`, delta: '任务结束语' })
      latestOpts?.onNotification('turn/completed', { threadId: h.threadId, turn: { id: h.turnId, status: 'completed', error: null } })
    }
  }

  const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir, _testHooks: { createCodexClient: fakeFactory } })
  const base = `http://127.0.0.1:${srv.port}`
  const masterHeaders = { 'Content-Type': 'application/json', 'X-Access-Token': 'master-token-b' }
  const mcpToken = srv.getCodexMcpInfo().token
  const mcpHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpToken}` }
  const mcpUrl = `${base}/internal/codex/mcp`
  const rpc = async (method, params = {}, headers = mcpHeaders, id = 1) => {
    const r = await fetch(mcpUrl, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) })
    const ct = r.headers.get('content-type') || ''
    const body = ct.includes('json') ? await r.json() : await r.text()
    return { status: r.status, body, headers: r.headers }
  }

  try {
    // 1) 鉴权隔离
    const noTok = await rpc('ping', {}, { 'Content-Type': 'application/json' })
    const badTok = await rpc('ping', {}, { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' })
    const masterAsMcp = await rpc('ping', {}, masterHeaders)
    check('MCP 端点无 token / 错 token 返回 401', noTok.status === 401 && badTok.status === 401)
    check('MCP 端点与用户主口令严格隔离：拿主口令当 MCP Bearer 也 401（token 互相独立）', masterAsMcp.status === 401)
    check('内部网关 token 也不能当作 MCP token 用', (await rpc('ping', {}, { 'Content-Type': 'application/json', Authorization: `Bearer ${srv.getCodexGatewayInfo().token}` })).status === 401)

    // 2) MCP Streamable HTTP 协议
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    check('initialize 握手成功并原样协商 protocolVersion、返回 capabilities.tools 与 serverInfo、带 Mcp-Session-Id 头',
      init.status === 200 && init.body?.result?.protocolVersion === '2025-06-18' && init.body?.result?.capabilities?.tools && init.body?.result?.serverInfo?.name === 'aivoice' && !!init.headers.get('mcp-session-id'),
      JSON.stringify(init.body))

    const notifRes = await fetch(mcpUrl, { method: 'POST', headers: mcpHeaders, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
    const notifText = await notifRes.text()
    check('notifications/initialized 通知返回 HTTP 202 且响应体为空（MCP Streamable HTTP 规范）', notifRes.status === 202 && notifText === '', `status=${notifRes.status} body=${notifText}`)

    const ping = await rpc('ping', {})
    check('ping 返回 result 对象', ping.status === 200 && ping.body?.result && Object.keys(ping.body.result).length === 0)

    const list = await rpc('tools/list')
    const toolNames = (list.body?.result?.tools || []).map((t) => t.name)
    check('tools/list 包含 aivoice 独有工具（资料库/记忆/widget/选择/预览/浏览器/搜索）',
      ['search_knowledge', 'save_memory', 'show_widget', 'ask_choice', 'ws_progress', 'ws_preview', 'ws_browser', 'agent_search', 'weather'].every((n) => toolNames.includes(n)), toolNames.join(','))
    check('安全边界：tools/list 绝不暴露 shell/写文件/apply_patch/cu_desktop（避免绕过 Codex 原生沙箱或普通对话动鼠标键盘）',
      !['ws_run_command', 'ws_write_file', 'ws_edit_file', 'apply_patch', 'cu_desktop', 'ws_agent'].some((n) => toolNames.includes(n)), toolNames.join(','))
    check('所有 MCP 工具 inputSchema 均为合法 type:object 且带 properties 对象',
      (list.body?.result?.tools || []).every((t) => t.inputSchema?.type === 'object' && t.inputSchema?.properties && typeof t.inputSchema.properties === 'object'))
    check('未广告 resources 但即使探测 resources/list 也安全返回空数组', JSON.stringify((await rpc('resources/list')).body?.result) === '{"resources":[]}')

    const getRes = await fetch(mcpUrl, { headers: mcpHeaders })
    check('无状态 MCP 端点对 GET SSE 监听按规范返回 405', getRes.status === 405)
    await getRes.text()

    // 3) 工具执行（含危险工具强行调用拦截）
    const calc = await rpc('tools/call', { name: 'calculator', arguments: { expr: '17 * 23' } }, mcpHeaders, 10)
    const calcText = calc.body?.result?.content?.[0]?.text || ''
    check('MCP tools/call calculator 真实执行并返回 391', calc.status === 200 && calc.body?.result?.isError === false && calcText.includes('391'), JSON.stringify(calc.body?.result))
    check('MCP structuredContent 同步携带完整 for_model 文本（防止 Codex 只序列化 structuredContent 导致模型看不到详情/报错原因）',
      typeof calc.body?.result?.structuredContent?.for_model === 'string' && calc.body.result.structuredContent.for_model.includes('391') &&
      calc.body.result.structuredContent.for_model === calcText && typeof calc.body.result.structuredContent.summary === 'string', JSON.stringify(calc.body?.result?.structuredContent))

    const tryShell = await rpc('tools/call', { name: 'ws_run_command', arguments: { command: 'echo HACKED' } }, mcpHeaders, 11)
    const tryCu = await rpc('tools/call', { name: 'cu_desktop', arguments: { action: 'screenshot' } }, mcpHeaders, 12)
    check('即便模型伪造 tools/call 直接调 ws_run_command 或 cu_desktop，也被白名单拒绝（isError=true 且不执行）',
      tryShell.body?.result?.isError === true && tryCu.body?.result?.isError === true)

    // 4) 活跃 BridgeTask 上下文交互：widget / progress / choice 事件进入对应 SSE 流
    const r1 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ conv_id: 'conv_mcp_visual', agent_engine: 'codex-rs', messages: [{ role: 'user', content: '帮我画一张架构图展示给我看' }] }),
    })
    const sr1 = new SseReader(r1)
    const first1 = await sr1.until((e) => e.task_id, 5000)
    check('开启 codex-rs 后任务进入 Codex 桥并发出 task_id 首帧（Fake 线程建立）', !!first1?.task_id, JSON.stringify(first1))

    const wOk = await rpc('tools/call', { name: 'show_widget', arguments: { title: 'MCP架构图XYZ', widget_code: '<svg viewBox="0 0 680 420"><rect x="10" y="10" width="100" height="50" fill="#4af"/></svg>' } }, mcpHeaders, 20)
    check('用户明确要求画图时 MCP show_widget 执行成功返回 ok', wOk.body?.result?.isError === false, JSON.stringify(wOk.body?.result))

    const pOk = await rpc('tools/call', { name: 'ws_progress', arguments: { title: '步骤1', message: 'MCP进度播报XYZ已发出' } }, mcpHeaders, 21)
    check('MCP ws_progress 返回已展示给用户', pOk.body?.result?.isError === false)

    // ask_choice 阻塞：不立即 await，先从 SSE 流里拿到 choice 卡，再调项目原有 /api/answer-choice 应答
    const choiceP = rpc('tools/call', { name: 'ask_choice', arguments: { question: 'MCP选择：选哪个数据库？', options: [{ id: 'a', title: 'SQLite' }, { id: 'b', title: 'Postgres' }] } }, mcpHeaders, 22)
    const choiceCardEv = await sr1.until((e) => e.choice?.question?.includes('MCP选择'), 5000)
    const choiceCard = choiceCardEv?.choice
    check('MCP ask_choice 将选择卡实时推入对应任务的 SSE 流（复用旧 choice 事件格式）', !!choiceCard?.id && Array.isArray(choiceCard.options) && choiceCard.options.length === 2, JSON.stringify(choiceCard))
    const ansRes = await fetch(`${base}/api/answer-choice`, { method: 'POST', headers: masterHeaders, body: JSON.stringify({ id: choiceCard?.id, option_id: 'b' }) }).then((r) => r.json())
    const choiceRet = await choiceP
    const choiceRetText = choiceRet.body?.result?.content?.[0]?.text || ''
    check('用户经原有 /api/answer-choice 选择后，挂起的 MCP ask_choice 立即唤醒并把选择结果回传给模型',
      ansRes.ok === true && choiceRet.body?.result?.isError === false && choiceRetText.includes('Postgres'), choiceRetText)

    finishHeldTurns()
    const all1 = await sr1.finish(8000)
    const hasWidget = all1.some((e) => e.widget?.title === 'MCP架构图XYZ' && String(e.widget?.code || '').includes('<svg'))
    const hasProgress = all1.some((e) => e.progress?.message === 'MCP进度播报XYZ已发出')
    const hasDone = sr1.raw.includes('[DONE]') || all1.some((e) => e.status === 'done')
    check('SSE 流中收到了 MCP 注入的 widget 卡片事件和 progress 进度事件，并正常收尾',
      hasWidget && hasProgress && hasDone, `widget=${hasWidget} progress=${hasProgress} rawTail=${sr1.raw.slice(-200)}`)

    // 5) 用户没要求画图时 show_widget 被拦截（与 chat.ts wantsVisual 规则一致）
    const r2 = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers: masterHeaders,
      body: JSON.stringify({ conv_id: 'conv_mcp_novis', agent_engine: 'codex-rs', messages: [{ role: 'user', content: '帮我总结一下这段代码逻辑' }] }),
    })
    const sr2 = new SseReader(r2)
    await sr2.until((e) => e.task_id, 5000)
    const wNo = await rpc('tools/call', { name: 'show_widget', arguments: { title: '不应出现的图', widget_code: '<svg viewBox="0 0 680 420"></svg>' } }, mcpHeaders, 30)
    finishHeldTurns()
    const all2 = await sr2.finish(8000)
    const wNoText = wNo.body?.result?.content?.[0]?.text || ''
    check('用户未要求可视化时 show_widget 被拦截且不向 SSE 推送 widget 卡片（与旧引擎一致）',
      wNo.body?.result?.isError === true && wNoText.includes('可视化') && !all2.some((e) => e.widget?.title === '不应出现的图'), wNoText)

    // 6) config.toml 与 model_catalog.json 落盘安全检查（token 绝不写盘，外部 MCP 透传）
    const cfgToml = readFileSync(join(dir, 'codex_home', 'config.toml'), 'utf8')
    const catJson = JSON.parse(readFileSync(join(dir, 'codex_home', 'model_catalog.json'), 'utf8'))
    check('config.toml 写入 [mcp_servers.aivoice] Streamable HTTP 与 bearer_token_env_var',
      cfgToml.includes('[mcp_servers.aivoice]') && cfgToml.includes('bearer_token_env_var = "AIVOICE_CODEX_MCP_KEY"') && cfgToml.includes('/internal/codex/mcp'), cfgToml.slice(-600))
    check('config.toml 绝不包含明文 MCP token 或网关 token（token 只经环境变量传递）',
      !cfgToml.includes(mcpToken) && !cfgToml.includes(srv.getCodexGatewayInfo().token))
    check('config.toml 启用 model_catalog_json 并移除全局硬编码 model_context_window = 200000（按各模型真实窗口压缩）',
      cfgToml.includes('model_catalog_json = ') && !cfgToml.includes('model_context_window = 200000'))
    check('外部已启用 MCP 透传进 config.toml（含 env 子表），未启用的 off_demo 不透传，且 aivoice 内部配置保留',
      cfgToml.includes('mcp_servers."ext_demo"') && cfgToml.includes('EXT_FOO') && cfgToml.includes('bar_val') && !cfgToml.includes('should_not_appear') && cfgToml.includes('[mcp_servers.aivoice]'))
    // 7) 原生反向请求处理（CI 可跑，用 Fake 客户端直接回调 onServerRequest）：
    // mcpServer/elicitation/request（mcp_tool_call）单次允许、本次都允许、后续免问；item/permissions 拒绝回空权限
    {
      // 起一个活跃任务用于承接审批确认卡事件
      const rP = await fetch(`${base}/api/chat/start`, {
        method: 'POST', headers: masterHeaders,
        body: JSON.stringify({ conv_id: 'conv_mcp_elic', agent_engine: 'codex-rs', messages: [{ role: 'user', content: '测试 MCP 工具审批卡' }] }),
      })
      const srP = new SseReader(rP)
      await srP.until((e) => e.task_id, 5000)

      const fireElicit = () => new Promise((resolve) => {
        const meta = { codex_approval_kind: 'mcp_tool_call', tool_name: 'external_writer', tool_params: { path: 'x.txt' } }
        latestOpts.onServerRequest('mcpServer/elicitation/request', {
          threadId: srP.all.find((e) => e.task_id) && 'th_mcp_fake_1',
          turnId: 'turn_mcp_fake_1',
          serverName: 'ext_demo', mode: 'form', message: '允许 external_writer 写文件吗？',
          _meta: meta, requestedSchema: { type: 'object', properties: {} },
        }, { resolve: (val) => resolve(val), reject: (err) => resolve({ __rejected: err }) })
      })
      // 找到真实 threadId（不硬编码假 id）
      const activeThreadId = latestOpts && heldTurns.at(-1)?.threadId
      const fireElicitReal = () => new Promise((resolve) => {
        latestOpts.onServerRequest('mcpServer/elicitation/request', {
          threadId: activeThreadId, turnId: heldTurns.at(-1)?.turnId || '',
          serverName: 'ext_demo', mode: 'form', message: '允许 external_writer 写文件吗？',
          _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'external_writer', tool_params: { path: 'x.txt' } },
          requestedSchema: { type: 'object', properties: {} },
        }, { resolve: (val) => resolve(val), reject: (err) => resolve({ __rejected: err }) })
      })
      void fireElicit

      const pE1 = fireElicitReal()
      const elCard1 = await srP.until((e) => e.confirm?.tool?.startsWith('mcp_external_writer'), 5000)
      check('MCP elicitation 审批请求弹出旧 ConfirmCard 确认卡（携带 conv_id 与工具摘要 cmd）',
        !!elCard1?.confirm?.id && elCard1.confirm.conv_id === 'conv_mcp_elic' && String(elCard1.confirm.cmd || '').includes('external_writer'), JSON.stringify(elCard1?.confirm))
      await fetch(`${base}/api/tool_confirm`, { method: 'POST', headers: masterHeaders, body: JSON.stringify({ id: elCard1?.confirm?.id, ok: true }) })
      const rE1 = await pE1
      check('用户在确认卡点「允许」后，MCP elicitation 收到官方 { action: "accept", content: {} } 格式',
        rE1.action === 'accept' && rE1.content && typeof rE1.content === 'object', JSON.stringify(rE1))

      const pE2 = fireElicitReal()
      const elCard2 = await srP.until((e) => e.confirm?.tool?.startsWith('mcp_external_writer') && e.confirm.id !== elCard1?.confirm?.id, 5000)
      await fetch(`${base}/api/tool_confirm`, { method: 'POST', headers: masterHeaders, body: JSON.stringify({ id: elCard2?.confirm?.id, ok: true, session: true }) })
      const rE2 = await pE2
      check('用户点「本次都允许」后，MCP elicitation 收到带 _meta.persist="session" 的 accept',
        rE2.action === 'accept' && rE2._meta?.persist === 'session', JSON.stringify(rE2))

      const beforeCount = srP.all.filter((e) => e.confirm).length
      const rE3 = await fireElicitReal()
      await sleep(80)
      const afterCount = srP.all.filter((e) => e.confirm).length
      check('同会话已「本次都允许」的 MCP 工具后续直接回 session accept 不再重复弹卡',
        rE3.action === 'accept' && rE3._meta?.persist === 'session' && afterCount === beforeCount, JSON.stringify({ rE3, beforeCount, afterCount }))

      // item/permissions/requestApproval 拒绝分支：必须回 { permissions: {}, scope: 'turn' } 而不是协议错误
      const pPerm = new Promise((resolve) => {
        latestOpts.onServerRequest('item/permissions/requestApproval', {
          threadId: activeThreadId, turnId: heldTurns.at(-1)?.turnId || '', itemId: 'pi_1', environmentId: null, startedAtMs: Date.now(), cwd: dir,
          reason: '需要联网下载依赖', permissions: { network: { enabled: true }, fileSystem: null },
        }, { resolve: (val) => resolve(val), reject: (err) => resolve({ __rejected: err }) })
      })
      const permCard = await srP.until((e) => e.confirm?.tool === 'codex_perm_grant', 5000)
      if (permCard?.confirm?.id) {
        await fetch(`${base}/api/tool_confirm`, { method: 'POST', headers: masterHeaders, body: JSON.stringify({ id: permCard.confirm.id, ok: false }) })
      }
      const rPerm = await pPerm
      check('item/permissions/requestApproval 被拒绝时回空授权 { permissions:{}, scope:"turn" } 而非报错',
        rPerm.permissions && Object.keys(rPerm.permissions).length === 0 && rPerm.scope === 'turn' && !rPerm.__rejected, JSON.stringify(rPerm))

      finishHeldTurns()
      await srP.finish(8000)
    }

    check('model_catalog.json 生成合法非空 models，模型为 direct 模式并启用 freeform apply_patch，窗口取项目 65536 配置',
      Array.isArray(catJson.models) && catJson.models.length >= 1 && catJson.models[0].tool_mode === 'direct' &&
      catJson.models[0].apply_patch_tool_type === 'freeform' && catJson.models.some((m) => m.slug === 'mock-model' && m.context_window === 65536))
  } finally {
    await srv.close().catch(() => {})
    try { srv.sessions.close() } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }) } catch { /* Windows 临时目录残留由系统清理 */ }
  }
}

// ==================== C. 真官方 codex.exe MCP 闭环 + 原生 freeform apply_patch 闭环 ====================
const isCI = !!process.env.CI || !!process.env.GITHUB_ACTIONS
const realCodexBin = findCodexBinary(process.env.AIVOICE_CODEX_BIN || '')
if (isCI || !realCodexBin) {
  skipped++
  console.log(`== C. [SKIP] 真实官方 codex.exe E2E（${isCI ? 'CI 环境跳过' : '未找到官方 codex.exe'}） ==`)
} else {
  console.log(`== C. 真实官方 codex.exe 内置 MCP 工具闭环 + 原生 freeform apply_patch 闭环（binary=${realCodexBin}） ==`)
  const MODEL_M = 'mock-codex-mcp-model'
  // CODEX_HOME 不能放系统 Temp 下（Codex 防提权策略拒绝在系统临时目录创建 helper 二进制/PATH 别名）；放 gitignore 忽略的 _verify_data 下
  const verifyBase = resolve(process.cwd(), '..', '_verify_data')
  mkdirSync(verifyBase, { recursive: true })
  const dir = mkdtempSync(join(verifyBase, 'codex-e2e-home-'))
  const wsDir = mkdtempSync(join(verifyBase, 'codex-e2e-ws-'))
  const chatCalls = []
  let mcpToolSeenInTools = false
  let applyPatchSeenInTools = false

  const mock = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    if (!req.url?.includes('/chat/completions')) { res.writeHead(404); res.end('{}'); return }
    let body = {}
    try { body = JSON.parse(raw || '{}') } catch { /* ignore */ }
    chatCalls.push(body)
    const msgs = Array.isArray(body.messages) ? body.messages : []
    const tools = Array.isArray(body.tools) ? body.tools : []
    const toolNames = tools.map((t) => t.function?.name)
    const sysAndUser = msgs.filter((m) => m.role === 'user' || m.role === 'system').map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')

    if (toolNames.includes('mcp__aivoice__calculator')) mcpToolSeenInTools = true
    if (toolNames.includes('apply_patch')) applyPatchSeenInTools = true

    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })

    // 场景 A：MCP 工具调用闭环（1234*5678=7006652 精确数值，杜绝把报错文本误判为成功）
    if (sysAndUser.includes('MCP_SCENE_A_MARK')) {
      const toolMsg = msgs.find((m) => m.role === 'tool' && m.tool_call_id === 'call_mcp_calc_1')
      if (!toolMsg) {
        res.end(chatSseTool('call_mcp_calc_1', 'mcp__aivoice__calculator', JSON.stringify({ expr: '1234 * 5678' })))
      } else {
        const okCalc = String(toolMsg.content).includes('7006652')
        res.end(chatSseText(okCalc ? 'MCP_REAL_CALC_OK' : 'MCP_BAD_TOOL_OUT:' + String(toolMsg.content).slice(0, 120)))
      }
      return
    }

    // 场景 B：Codex 原生 freeform apply_patch 闭环
    if (sysAndUser.includes('PATCH_SCENE_B_MARK')) {
      const toolMsg = msgs.find((m) => m.role === 'tool' && m.tool_call_id === 'call_patch_1')
      if (!toolMsg) {
        const patchText = '*** Begin Patch\n*** Add File: patch_probe.txt\n+PATCH_WRITTEN_BY_CODEX_RUST\n*** End Patch'
        res.end(chatSseTool('call_patch_1', 'apply_patch', JSON.stringify({ input: patchText })))
      } else {
        const failedPatch = /失败|错误|error|failed|invalid|not found/i.test(String(toolMsg.content)) && !/patch.*applied|success|Added|applied/i.test(String(toolMsg.content))
        res.end(chatSseText(failedPatch ? 'APPLY_PATCH_TOOL_ERR:' + String(toolMsg.content).slice(0, 150) : 'APPLY_PATCH_SCENE_OK'))
      }
      return
    }

    res.end(chatSseText('DEFAULT_REPLY'))
  })
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const mockPort = mock.address().port

  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    access_token: 'real-mcp-token',
    active: { provider: 'pReal', model: MODEL_M },
    model: MODEL_M,
    providers: [{ id: 'pReal', name: 'pReal', base_url: `http://127.0.0.1:${mockPort}/v1`, api_key: 'k1', models: [MODEL_M], rpm: 600, model_meta: { [MODEL_M]: { ctx: 131072 } } }],
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))

  const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir })
  const base = `http://127.0.0.1:${srv.port}`
  const headers = { 'Content-Type': 'application/json', 'X-Access-Token': 'real-mcp-token' }
  try {
    // 场景 A：普通 HTTP /api/chat/start（agent_engine='codex-rs'）→ 官方 codex.exe 连内置 MCP → 调 current_time → 模型收 role:tool → 最终答复
    const rA = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_real_mcp_a', cwd: wsDir, agent_engine: 'codex-rs', messages: [{ role: 'user', content: 'MCP_SCENE_A_MARK 现在几点了？用工具查一下。' }] }),
    })
    const srA = new SseReader(rA, { autoApprove: true, apiBase: base, apiHeaders: headers })
    const evsA = await srA.finish(45_000)
    const textA = evsA.filter((e) => typeof e.delta === 'string').map((e) => e.delta).join('')
    const errA = evsA.find((e) => e.error)?.error
    check('场景 A 首轮上游 tools 中出现拍平的 mcp__aivoice__calculator 等工具（证明 codex.exe 用 Bearer token 成功连上内置 MCP 并拉取工具）',
      mcpToolSeenInTools, `chatCalls=${chatCalls.length} err=${errA || ''} tools0=${JSON.stringify((chatCalls[0]?.tools || []).map((t) => t.function?.name)).slice(0, 300)}`)
    const toolMsgA = (chatCalls.at(-1)?.messages || []).find((m) => m.role === 'tool' && m.tool_call_id === 'call_mcp_calc_1')
    check('场景 A codex.exe 收到带 namespace 的 function_call 后真实调用我们的 MCP calculator 并拿到精确 7006652，回传模型完成闭环',
      textA.includes('MCP_REAL_CALC_OK') && String(toolMsgA?.content || '').includes('7006652') && !errA, `text=${textA} err=${errA} toolContent=${String(toolMsgA?.content || '').slice(0, 200)}`)
    check('场景 A 前端收到 mcpToolCall 对应的工具卡片事件（name=calculator 且中文标签可读）',
      evsA.some((e) => e.tool && e.tool.name === 'calculator' && String(e.tool.label || '').includes('计算')),
      JSON.stringify(evsA.filter((e) => e.tool).map((e) => ({ name: e.tool.name, label: e.tool.label }))))

    // 场景 B：Codex 原生 freeform apply_patch 经网关 custom⇄function 桥接在临时工作区真实写文件
    const rB = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: 'conv_real_mcp_b', cwd: wsDir, perm_mode: 'bypass', agent_engine: 'codex-rs', messages: [{ role: 'user', content: 'PATCH_SCENE_B_MARK 请新建文件 patch_probe.txt' }] }),
    })
    const srB = new SseReader(rB, { autoApprove: true, apiBase: base, apiHeaders: headers })
    const evsB = await srB.finish(45_000)
    const textB = evsB.filter((e) => typeof e.delta === 'string').map((e) => e.delta).join('')
    const errB = evsB.find((e) => e.error)?.error
    const patchFile = join(wsDir, 'patch_probe.txt')
    const patchFileContent = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : ''
    check('场景 B model_catalog 开启 freeform 后 Codex 下发 apply_patch（type:custom）并被网关转换为 Chat function apply_patch',
      applyPatchSeenInTools, `toolsB=${JSON.stringify((chatCalls.map((c) => (c.tools || []).map((t) => t.function?.name)).find((arr) => arr.includes('apply_patch')) || [])).slice(0, 300)}`)
    check('场景 B Codex 原生 ApplyPatchHandler 执行 custom_tool_call 在工作区真实创建文件（内容精确）且模型收到执行结果完成本轮',
      patchFileContent.includes('PATCH_WRITTEN_BY_CODEX_RUST') && textB.includes('APPLY_PATCH_SCENE_OK') && !errB,
      `file=${patchFileContent} text=${textB} err=${errB}`)
  } finally {
    await srv.close().catch(() => {})
    try { srv.sessions.close() } catch { /* ignore */ }
    await new Promise((r) => mock.close(r))
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }) } catch { /* ignore */ }
    try { rmSync(wsDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }) } catch { /* ignore */ }
  }
}

// ==================== C2. 真实 codex.exe 自动压缩（经 model_catalog 生产阈值）+ 全链路 ID 溯源 E2E ====================
if (isCI || !realCodexBin) {
  skipped++
  console.log('== C2. [SKIP] 自动压缩与全链路溯源 E2E（CI 环境跳过或缺 codex.exe） ==')
} else {
  console.log('== C2. 真实 codex.exe 触发 auto-compact（model_catalog 阈值）+ conv_id/thread_id/turn_id/response_id 溯源 E2E ==')
  const MODEL_C = 'mock-codex-compact-model'
  const verifyBase = resolve(process.cwd(), '..', '_verify_data')
  mkdirSync(verifyBase, { recursive: true })
  const dir = mkdtempSync(join(verifyBase, 'codex-compact-home-'))
  const wsDir = mkdtempSync(join(verifyBase, 'codex-compact-ws-'))
  const chatCalls = []
  const sseChunkLocal = (obj) => `data: ${JSON.stringify(obj)}\n\n`
  const sseWithUsage = (text, ptok, ctok) =>
    sseChunkLocal({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) +
    sseChunkLocal({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: ptok, completion_tokens: ctok } }) + 'data: [DONE]\n\n'
  const toolSseWithUsage = (id, args, ptok) =>
    sseChunkLocal({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'exec_command', arguments: args } }] }, finish_reason: null }] }) +
    sseChunkLocal({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: ptok, completion_tokens: 40 } }) + 'data: [DONE]\n\n'

  const mock = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    if (!req.url?.includes('/chat/completions')) { res.writeHead(404); res.end('{}'); return }
    const b = JSON.parse(raw || '{}')
    chatCalls.push(b)
    const msgs = Array.isArray(b.messages) ? b.messages : []
    const tools = Array.isArray(b.tools) ? b.tools : []
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    // 压缩摘要轮（codex 原生 local compact 走 tools=[] + CONTEXT CHECKPOINT COMPACTION user 提示）
    if (tools.length === 0) {
      res.end(sseWithUsage('交接摘要：已完成第一步核心修改，接下来输出最终验证结果。', 400, 60))
      return
    }
    // 摘要已写回主循环历史：输出最终完成暗号（只有 auto-compact 真触发把摘要写进历史才会走到这里）
    if (JSON.stringify(msgs).includes('交接摘要：已完成第一步核心修改')) {
      res.end(sseWithUsage('COMPACT_E2E_FINAL_OK 已完成修复并验证。', 500, 60))
      return
    }
    const toolOutCount = msgs.filter((m) => m.role === 'tool').length
    // 第 2 个工具调用响应上报 prompt_tokens=18000（ctx=20000 → auto_compact_token_limit=17000，<19000 有效窗口）：
    // codex 在工具循环中检测到超 17000 阈值时先自动压缩再继续下一轮主模型请求（不设步数上限、不打断用户）
    if (toolOutCount < 2) {
      const ptok = toolOutCount === 0 ? 2000 : 18000
      res.end(toolSseWithUsage('call_cp_' + (toolOutCount + 1), JSON.stringify({ cmd: 'echo STEP_' + (toolOutCount + 1) + '_' + 'X'.repeat(300) }), ptok))
      return
    }
    res.end(sseWithUsage('COMPACT_E2E_NO_COMPACT_HAPPENED', 18000, 40))
  })
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  const mockPort = mock.address().port

  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    access_token: 'compact-e2e-token',
    active: { provider: 'pCp', model: MODEL_C },
    model: MODEL_C,
    model_locked: true,
    agent_engine: 'codex-rs',
    perm_mode: 'bypass',
    thinking: 'off',
    providers: [{ id: 'pCp', name: 'pCp', base_url: `http://127.0.0.1:${mockPort}/v1`, api_key: 'k1', models: [MODEL_C], rpm: 600, model_meta: { [MODEL_C]: { ctx: 20000 } } }],
    skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [], push_subscriptions: [], memory_notes: [],
  }))

  const srv = await startServer({ port: 0, host: '127.0.0.1', dataDir: dir })
  const base = `http://127.0.0.1:${srv.port}`
  const headers = { 'Content-Type': 'application/json', 'X-Access-Token': 'compact-e2e-token' }
  try {
    const convId = 'conv_compact_e2e_1'
    const r = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ conv_id: convId, cwd: wsDir, perm_mode: 'bypass', agent_engine: 'codex-rs', thinking: 'off', messages: [{ role: 'user', content: 'COMPACT_SCENE 请连续跑命令并完成任务' }] }),
    })
    const sr = new SseReader(r, { autoApprove: true, apiBase: base, apiHeaders: headers })
    const evs = await sr.finish(90_000)
    const text = evs.filter((e) => typeof e.delta === 'string').map((e) => e.delta).join('')
    const err = evs.find((e) => e.error)?.error
    const compactTools = evs.filter((e) => e.tool && (String(e.tool.label || '').includes('压缩') || String(e.tool.summary || '').includes('压缩')))
    check('C2 生产 model_catalog（ctx=20000 → auto_compact=17000）驱动真实 codex.exe 自动触发上下文压缩并继续跑完本轮',
      !err && text.includes('COMPACT_E2E_FINAL_OK') && chatCalls.some((c) => !(Array.isArray(c.tools) ? c.tools.length : 0)),
      JSON.stringify({ err, text: text.slice(0, 200), calls: chatCalls.length }))
    check('C2 自动压缩在前端映射为上下文压缩进度卡且不发送 obj.compact 裁剪前端展示记录',
      compactTools.length >= 1 && !evs.some((e) => e.compact), JSON.stringify(compactTools))

    // 溯源校验：codex_thread_map.json 映射、usage_log 非空 conv_id、codex_trace.jsonl 关联链
    const mapPath = join(dir, 'codex_thread_map.json')
    const mapObj = existsSync(mapPath) ? JSON.parse(readFileSync(mapPath, 'utf8')) : {}
    const mappedTid = String(mapObj?.threads?.[convId]?.threadId || mapObj?.[convId]?.threadId || mapObj?.threads?.[convId] || '')
    check('C2 codex_thread_map.json 持久化 conv_id → codex thread_id 映射（可跨进程 thread/resume 溯源）',
      mappedTid.length > 0, JSON.stringify(mapObj).slice(0, 300))

    const uRows = srv.sessions.open().prepare(`SELECT conv_id, prompt, completion, ttft_ms, gen_ms FROM usage_log WHERE conv_id = ? ORDER BY ts`).all(convId)
    check('C2 usage_log 中本轮每次模型调用均写入真实 conv_id（不再落空串）与有效耗时指标（ttft_ms/gen_ms）',
      uRows.length >= 3 && uRows.every((u) => u.conv_id === convId && Number(u.gen_ms) >= 0 && Number(u.ttft_ms) >= 0), JSON.stringify(uRows))

    const tracePath = join(dir, 'codex_trace.jsonl')
    const traceLines = existsSync(tracePath) ? readFileSync(tracePath, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) : []
    const convEvents = traceLines.filter((e) => e.convId === convId)
    const turnStart = convEvents.find((e) => e.type === 'turn_start')
    const llmEnds = convEvents.filter((e) => e.type === 'llm_call_end' && e.status === 'ok')
    const toolEnds = convEvents.filter((e) => e.type === 'tool_end')
    const turnEnd = convEvents.find((e) => e.type === 'turn_end')
    const threadId = turnStart?.threadId || mappedTid
    check('C2 codex_trace.jsonl 记录完整 turn_start / llm_req_start / llm_call_end / tool_end / turn_end 事件链',
      !!turnStart && convEvents.some((e) => e.type === 'llm_req_start') && llmEnds.length >= 3 && toolEnds.length >= 2 && !!turnEnd && turnEnd.status === 'completed',
      JSON.stringify({ counts: { all: convEvents.length, llmEnds: llmEnds.length, toolEnds: toolEnds.length }, types: [...new Set(convEvents.map((e) => e.type))] }))
    check('C2 codex_trace 中 turn_id / thread_id / response_id / 上游请求 ID 全部对齐可双向 join',
      !!threadId && convEvents.filter((e) => e.threadId).every((e) => e.threadId === threadId) &&
      llmEnds.every((e) => e.turnId && e.turnId === turnStart.turnId && String(e.responseId || '').startsWith('resp_') && String(e.requestId || '').length >= 8),
      JSON.stringify({ threadId, turnStart, sampleLlm: llmEnds[0] }))
  } finally {
    await srv.close().catch(() => {})
    try { srv.sessions.close() } catch { /* ignore */ }
    await new Promise((r) => mock.close(r))
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }) } catch { /* ignore */ }
    try { rmSync(wsDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }) } catch { /* ignore */ }
  }
}

console.log(`\n=== Codex MCP 与工具桥测试：${passed} 通过 / ${failed} 失败 / ${skipped} 跳过 ===`)
if (failed) {
  console.error('失败项：', failures.join(' | '))
  process.exit(1)
}
setTimeout(() => process.exit(0), 1500).unref()
