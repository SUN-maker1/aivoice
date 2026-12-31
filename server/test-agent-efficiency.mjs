// 效率与上下文隔离综合离线测试：cu_free_mode 跨轮失忆修复、wire 按轮幂等、Shell exit 收尾与流式解码、
// 大文件流式读取、预置只补缺不覆盖、思考档禁 persistent、子代理默认思考/RPM/重试/写入范围/独立 wire、
// 大 HTML 整写保护与集中式策略表。全部使用临时目录与本地 mock 上游，不访问外网、不烧真实 token。
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { runTool, selectToolSpec } from './src/tools.ts'
import { createConfigStore, loadConfig, saveConfig, providerModelMeta } from './src/config.ts'
import { applyProvidersPreset } from './src/lib/llm/providerPreset.ts'
import { resolveThinking } from './src/llm.ts'
import { setCuFreeMode } from './src/lib/tools/computerUse.ts'
import { awaitProviderSlot, providerSlotWait } from './src/failover.ts'
import { recordWireToolResult, lookupWireToolResult, _resetWireForTest } from './src/lib/agent/wireLog.ts'
import { resolveTurnPolicy, checkLargeFullRewrite, subagentThinkLevel, delegationHintText, POLICY_TABLE, SUBAGENT_POLICY } from './src/lib/agent/turnPolicy.ts'
import { wantsExplicitFullFile } from './src/lib/agent/taskRhythm.ts'
import { AGENT_SYSTEM } from './src/lib/agent/agentPrompt.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ' -- ' + String(detail).slice(0, 600) : ''}`) }
}

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const usageSse = (p = 2000, c = 30) => sse({ choices: [], usage: { prompt_tokens: p, completion_tokens: c } })
const toolSse = (id, name, args) =>
  sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] })
  + usageSse() + 'data: [DONE]\n\n'
const textSse = (txt) => sse({ choices: [{ delta: { content: txt }, finish_reason: 'stop' }] }) + usageSse() + 'data: [DONE]\n\n'

function parseEvs(text) {
  const evs = []
  for (const block of String(text || '').split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line || line.includes('[DONE]')) continue
    try { evs.push(JSON.parse(line.slice(5).trim())) } catch { /* ignore */ }
  }
  return evs
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  // —— 纯函数与策略表 ——
  console.log('\n== 1. 集中式策略表 / 大文件整写保护纯函数 / 子代理思考默认 ==')
  {
    const pVisual = resolveTurnPolicy({ userText: '帮我画一个 3D 动画网页', hasWorkspace: true, cuRequested: false, planActive: false, persistentLongTask: false, persistentStallRounds: 15, baseMaxToolRounds: 30 })
    const pSingle = resolveTurnPolicy({ userText: '一次性给我完整文件写个网页', hasWorkspace: true, cuRequested: false, planActive: false, persistentLongTask: false, persistentStallRounds: 15, baseMaxToolRounds: 30 })
    const pPlan = resolveTurnPolicy({ userText: '重构工程', hasWorkspace: true, cuRequested: false, planActive: true, persistentLongTask: false, persistentStallRounds: 15, baseMaxToolRounds: 30 })
    const pPersist = resolveTurnPolicy({ userText: '跑长任务', hasWorkspace: true, cuRequested: false, planActive: false, persistentLongTask: true, persistentStallRounds: 15, baseMaxToolRounds: 30 })
    check('策略表：非 CU 各思考档默认无工具轮数上限且开大文件整写保护；显式完整文件关闭保护；plan 80 轮/8 轮停滞；persistent 停滞阈值透传',
      pVisual.kind === 'visual' && pVisual.maxRoundsDefault === 0 && pVisual.rewriteGuard.enabled
      && !pSingle.rewriteGuard.enabled && pPlan.maxRoundsDefault === 80 && pPlan.stallRoundsDefault === 8 && pPersist.stallRoundsDefault === 15)
    check('策略表遵守红线：token 软/硬预算闸默认全为 0（关闭）', Object.values(POLICY_TABLE).every((p) => p.tokenSoftDefault === 0 && p.tokenHardDefault === 0))

    const rPre = checkLargeFullRewrite({ policy: pVisual, contentChars: 20_000, existedCharsBeforeTurn: 20_000, alreadyFullWrittenThisTurn: false, alreadyNudgedThisTurn: false, userWantsFullFile: false })
    const rRepeat = checkLargeFullRewrite({ policy: pVisual, contentChars: 20_000, existedCharsBeforeTurn: 0, alreadyFullWrittenThisTurn: true, alreadyNudgedThisTurn: false, userWantsFullFile: false })
    check('大文件整写保护：已存在大文件覆盖与本轮重复整写各拦一次；新文件/小文件/显式全文/已提醒过不拦',
      rPre.block && rRepeat.block
      && !checkLargeFullRewrite({ policy: pVisual, contentChars: 20_000, existedCharsBeforeTurn: 0, alreadyFullWrittenThisTurn: false, alreadyNudgedThisTurn: false, userWantsFullFile: false }).block
      && !checkLargeFullRewrite({ policy: pVisual, contentChars: 3000, existedCharsBeforeTurn: 3000, alreadyFullWrittenThisTurn: true, alreadyNudgedThisTurn: false, userWantsFullFile: false }).block
      && !checkLargeFullRewrite({ policy: pVisual, contentChars: 20_000, existedCharsBeforeTurn: 20_000, alreadyFullWrittenThisTurn: false, alreadyNudgedThisTurn: false, userWantsFullFile: true }).block
      && !checkLargeFullRewrite({ policy: pVisual, contentChars: 20_000, existedCharsBeforeTurn: 20_000, alreadyFullWrittenThisTurn: false, alreadyNudgedThisTurn: true, userWantsFullFile: false }).block)
    check('显式全文重写词表匹配', wantsExplicitFullFile('请全部重写这个文件') && !wantsExplicitFullFile('只改一个按钮颜色'))
    check('子代理默认思考 explore=off、其余=low，不随主档 high；显式指定优先', subagentThinkLevel('explore') === 'off' && subagentThinkLevel('review') === 'low' && subagentThinkLevel('coder') === 'low' && subagentThinkLevel('explore', 'high') === 'high')
    check('委派提示只在并行/大范围探索时出现', delegationHintText('并行分别改这几个模块', resolveTurnPolicy({ userText: '改', hasWorkspace: true, cuRequested: false, planActive: false, persistentLongTask: false, persistentStallRounds: 15, baseMaxToolRounds: 30 })) !== '' && delegationHintText('改个按钮颜色', resolveTurnPolicy({ userText: '把按钮改成蓝色', hasWorkspace: true, cuRequested: false, planActive: false, persistentLongTask: false, persistentStallRounds: 15, baseMaxToolRounds: 30 })) === '')
    check('AGENT_SYSTEM 包含委派与局部改纪律，工具 spec 含精简 ws_agent 且 tools.json 声明 full_rewrite',
      AGENT_SYSTEM.includes('子代理委派') && AGENT_SYSTEM.includes('ws_edit_file')
      && selectToolSpec({ ws_id: 'x' }).some((t) => t.function.name === 'ws_agent' && t.function.parameters.properties?.task)
      && !!selectToolSpec({ ws_id: 'x', tool_full: true }).find((t) => t.function.name === 'ws_write_file').function.parameters.properties?.full_rewrite)
  }

  console.log('\n== 2. wire 按轮幂等与 RPM 原子占位 ==')
  {
    const wDir = mkdtempSync(join(tmpdir(), 'aivoice-wire-turn-'))
    recordWireToolResult(wDir, 'c1', 'call_0', { name: 'ws_write_file', ok: true, summary: 't1', for_model: 'old-turn1-result' }, 'turn_A')
    _resetWireForTest()
    check('wire 清内存重启后同 turn 命中，跨 turn 不命中旧结果',
      lookupWireToolResult(wDir, 'c1', 'call_0', 'turn_A')?.for_model === 'old-turn1-result' && lookupWireToolResult(wDir, 'c1', 'call_0', 'turn_B') === null)
    rmSync(wDir, { recursive: true, force: true })

    const key = `rpm-atomic-${Date.now()}`
    const waits = await Promise.all(Array.from({ length: 15 }, () => awaitProviderSlot(key, 15)))
    check('RPM 窗口原子检查+占位：15 个并发请求恰好占满 15 个额度且无一超额等待/漏记', waits.every((w) => w === 0) && providerSlotWait(key, 15) > 0, JSON.stringify(waits))
  }

  // —— 预置只补缺不覆盖 ——
  console.log('\n== 3. 运营商预置只补缺、幂等、禁模型元数据 persistent ==')
  {
    const pDir = mkdtempSync(join(tmpdir(), 'aivoice-preset-'))
    const store = createConfigStore(pDir)
    saveConfig(store, {
      active: { provider: 'local_custom_only', model: 'my-local-m' },
      model: 'my-local-m',
      model_caps: { 'pmxo62qpf|CustomCapM': { tools: false } },
      providers: [
        { id: 'pmxo62qpf', name: 'AMD', base_url: 'https://developer.amd.com.cn/radeon/api/v1', api_key: 'sk-local', models: ['DeepSeek-V4.1-Flash'], enabled: false, rpm: 7, model_meta: { 'DeepSeek-V4.1-Flash': { thinking: 'low', ctx: 123456, ctx_source: 'manual' } } },
        { id: 'local_custom_only', name: 'Mine', base_url: 'http://127.0.0.1:9/v1', api_key: 'sk-mine', models: ['my-local-m'] },
      ],
    })
    const first = applyProvidersPreset(store)
    const after1 = loadConfig(store)
    const second = applyProvidersPreset(store)
    const after2 = loadConfig(store)
    const amd = after2.providers.find((p) => p.id === 'pmxo62qpf')
    check('预置首次补齐缺失运营商，同时保留本机 enabled/rpm/api_key/thinking/ctx/active/model_caps 与本机自建运营商',
      first === true && !!amd
        && amd.enabled === false && amd.rpm === 7 && amd.api_key === 'sk-local'
        && amd.model_meta['DeepSeek-V4.1-Flash'].thinking === 'low' && amd.model_meta['DeepSeek-V4.1-Flash'].ctx === 123456
        && after2.providers.some((p) => p.id === 'local_custom_only')
        && after2.active.provider === 'local_custom_only'
        && after2.model_caps['pmxo62qpf|CustomCapM']?.tools === false, JSON.stringify({ first, amdEnabled: amd?.enabled, active: after2.active }))
    check('预置重复执行幂等（第二次无差异返回 false 且不改动配置）', second === false && JSON.stringify(after1.providers.map((p) => p.id)) === JSON.stringify(after2.providers.map((p) => p.id)))
    const metaP = providerModelMeta({ models: ['m'], model_meta: { m: { thinking: 'persistent', ctx: 100000 } } }).m
    const thinkP = resolveThinking({ providers: [{ id: 'px', models: ['m'], model_meta: { m: { thinking: 'persistent' } } }], active: { provider: 'px', model: 'm' } }, 'm')
    check('model_meta 中 thinking=persistent 正常保留并解析为 persistent 持续档', metaP.thinking === 'persistent' && thinkP === 'persistent')
    rmSync(pDir, { recursive: true, force: true })
  }

  // —— 本地 mock 上游 + 主服务 E2E ——
  const upstreamCalls = []
  let sub429Hits = 0
  const subCoderToolResults = []

  const upstream = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      const model = String(body.model || '')
      const msgs = Array.isArray(body.messages) ? body.messages : []
      upstreamCalls.push({ model, stream: body.stream !== false, body })

      if (model === 'sub-fail') {
        sub429Hits++
        res.writeHead(429, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'rate_limit_exceeded too many requests' } }))
        return
      }

      // 子代理 explore：先读 note.txt 再汇报
      if (model === 'sub-m') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (!msgs.some((m) => m.role === 'tool')) {
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'sub_t1', type: 'function', function: { name: 'ws_read_file', arguments: JSON.stringify({ path: 'note.txt' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 300, completion_tokens: 20 } }))
        } else {
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '结论：note.txt 首行是 SUBAGENT_READ_OK，来自 note.txt:1。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 400, completion_tokens: 30 } }))
        }
        return
      }

      // 子代理 coder：先尝试写范围外路径，再写范围内路径，最后汇报
      if (model === 'sub-coder') {
        const toolMsgs = msgs.filter((m) => m.role === 'tool')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (toolMsgs.length === 0) {
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c_out', type: 'function', function: { name: 'ws_write_file', arguments: JSON.stringify({ path: 'outside_dir/no.txt', content: 'BAD' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 300, completion_tokens: 20 } }))
        } else if (toolMsgs.length === 1) {
          subCoderToolResults.push(String(toolMsgs[0].content || ''))
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c_in', type: 'function', function: { name: 'ws_write_file', arguments: JSON.stringify({ path: 'allowed_dir/yes.txt', content: 'GOOD' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 350, completion_tokens: 20 } }))
        } else {
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '已完成允许目录内写入' }, finish_reason: 'stop' }], usage: { prompt_tokens: 400, completion_tokens: 20 } }))
        }
        return
      }

      // 主对话模型
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const toolCount = msgs.filter((m) => m.role === 'tool').length
      const userTexts = msgs.filter((m) => m.role === 'user').map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''))
      const lastUser = userTexts[userTexts.length - 1] || ''

      if (lastUser.includes('第一轮写文件') || lastUser.includes('第二轮重放同ID')) {
        if (lastUser.includes('第二轮重放同ID')) {
          res.end(toolCount <= 1 ? toolSse('call_0', 'ws_write_file', { path: 't2.txt', content: 'HELLO_T2_FRESH' }) : textSse('第二轮完成，已写新文件'))
        } else {
          res.end(toolCount === 0 ? toolSse('call_0', 'ws_write_file', { path: 't1.txt', content: 'HELLO_T1' }) : textSse('第一轮完成，暗号 ALPHA_1'))
        }
        return
      }

      if (lastUser.includes('把这个网页配色改一下')) {
        if (toolCount === 0) {
          res.end(toolSse('rw_full_1', 'ws_write_file', { path: 'big.html', content: 'B'.repeat(17_000) }))
        } else if (toolCount === 1) {
          res.end(toolSse('rw_edit_1', 'ws_edit_file', { path: 'big.html', edits: [{ old: 'COLOR_RED_UNIQUE_MARKER', new: 'COLOR_BLUE_OK' }] }))
        } else {
          res.end(textSse('已用局部编辑改完配色'))
        }
        return
      }

      res.end(textSse('默认测试回复'))
    })
  })

  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const dataDir = mkdtempSync(join(tmpdir(), 'aivoice-eff-data-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'aivoice-eff-ws-'))

  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    access_token: 'eff-token',
    model: 'm-main',
    active: { provider: 'pm', model: 'm-main' },
    thinking: 'low',
    temperature: 0.3,
    perm_mode: 'bypass',
    cu_free_mode: true, // 关键：用户本机配置就是 true，验证非 CU 跨轮上下文不再被全局开关关掉
    providers: [{
      id: 'pm', name: 'MockP', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-mock',
      models: ['m-main', 'sub-m', 'sub-coder', 'sub-fail'],
      model_meta: Object.fromEntries(['m-main', 'sub-m', 'sub-coder', 'sub-fail'].map((m) => [m, { ctx: 128000, thinking: 'low' }])),
    }],
    routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))

  const srv = await startServer({ port: 0, dataDir, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'eff-token', 'Content-Type': 'application/json' }
  srv.sessions.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,ts,perm) VALUES(?,?,?,?,?)').run('wsEff', wsDir, 'wsEff', Date.now() / 1000, 'full')
  writeFileSync(join(wsDir, 'note.txt'), 'SUBAGENT_READ_OK line1\nline2\n', 'utf8')
  writeFileSync(join(wsDir, 'big.html'), 'A'.repeat(9000) + 'COLOR_RED_UNIQUE_MARKER' + 'C'.repeat(8000), 'utf8')

  const runChat = async (convId, userText, extraMsgs = []) => {
    const res = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ conv_id: convId, model: 'm-main', ws_id: 'wsEff', messages: [...extraMsgs, { role: 'user', content: userText }] }),
    })
    const evs = parseEvs(await res.text())
    return { evs, text: evs.filter((e) => typeof e.delta === 'string').map((e) => e.delta).join('') }
  }

  try {
    console.log('\n== 4. cu_free_mode=true 下普通对话跨轮完整工具上下文 + 同 callId 跨轮不假重放 ==')
    const t1 = await runChat('conv-eff-xturn', '第一轮写文件')
    const persisted = srv.sessions.convContextGet('conv-eff-xturn')
    check('cu_free_mode=true 时第一轮普通对话仍写入 conv_context（含 tool 消息）', t1.text.includes('ALPHA_1') && Array.isArray(persisted) && persisted.some((m) => m.role === 'tool'), JSON.stringify({ text: t1.text, len: persisted?.length }))

    const beforeT2Idx = upstreamCalls.length
    const t2 = await runChat('conv-eff-xturn', '第二轮重放同ID', [
      { role: 'user', content: '第一轮写文件' }, { role: 'assistant', content: '第一轮完成，暗号 ALPHA_1' },
    ])
    const t2FirstReq = upstreamCalls.slice(beforeT2Idx).find((c) => c.model === 'm-main' && JSON.stringify(c.body.messages).includes('第二轮重放同ID'))?.body
    const t2FirstMsgs = t2FirstReq?.messages || []
    check('第二轮上游请求包含第一轮的 assistant.tool_calls 与 role=tool 工具结果（不再失忆重读）',
      t2FirstMsgs.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((tc) => tc.id === 'call_0'))
      && t2FirstMsgs.some((m) => m.role === 'tool' && String(m.tool_call_id) === 'call_0'))
    check('跨轮复用上游 ID call_0 时新工具真实执行（生成 t2.txt 且内容全新），不是返回旧缓存结果',
      t2.text.includes('第二轮完成') && existsSync(join(wsDir, 't2.txt')) && readFileSync(join(wsDir, 't2.txt'), 'utf8') === 'HELLO_T2_FRESH',
      JSON.stringify({ text: t2.text, t2Exists: existsSync(join(wsDir, 't2.txt')) }))

    console.log('\n== 5. 大 HTML 整写保护 E2E：首轮大文件骨架可写，后续整写被引导局部 edit 且保留原内容 ==')
    const rw = await runChat('conv-eff-rewrite', '把这个网页配色改一下')
    const bigAfter = readFileSync(join(wsDir, 'big.html'), 'utf8')
    check('大文件整文件覆盖被拦一次、随后 ws_edit_file 局部修改成功，原大文件未被全文覆盖',
      rw.text.includes('已用局部编辑改完配色') && bigAfter.includes('COLOR_BLUE_OK') && bigAfter.startsWith('AAAA') && !bigAfter.includes('BBBB') && bigAfter.length > 16_000,
      JSON.stringify({ text: rw.text, len: bigAfter.length, hasBlue: bigAfter.includes('COLOR_BLUE_OK') }))

    console.log('\n== 6. 子代理隔离、默认思考、429 重试上限、写入范围与 sidechain wire ==')
    const cfgStore = createConfigStore(dataDir)
    let subExecSpy = []
    const mkSubCtx = (extra = {}) => ({
      store: srv.sessions, cfgStore,
      body: { ws_id: 'wsEff', conv_id: 'conv-eff-sub', thinking: 'high', messages: [{ role: 'user', content: 'PARENT_PRIVATE_CONTEXT_SHOULD_NOT_LEAK' }] },
      readState: {}, currentModel: 'sub-m', currentProviderId: 'pm',
      execAgentTool: async (name, a, _rs, sc) => { subExecSpy.push({ name, args: a }); return runTool(name, a, sc || mkSubCtxBase()) },
      ...extra,
    })
    const mkSubCtxBase = () => ({ store: srv.sessions, cfgStore, body: { ws_id: 'wsEff', conv_id: 'conv-eff-sub' }, readState: {} })

    const beforeSubCalls = upstreamCalls.length
    const rSub = await runTool('ws_agent', { task: '读 note.txt 汇报首行', kind: 'explore' }, mkSubCtx())
    const subReqs = upstreamCalls.slice(beforeSubCalls).filter((c) => c.model === 'sub-m').map((c) => c.body)
    check('explore 子代理默认思考 off（reasoning_effort=none），不被主对话 thinking=high 拉高',
      rSub.ok === true && subReqs.length >= 2 && subReqs[0].reasoning_effort === 'none', JSON.stringify({ ok: rSub.ok, eff: subReqs[0]?.reasoning_effort }))
    check('子代理上下文完全隔离：首轮 messages 只有 system + 任务书（2 条），不含主对话历史',
      subReqs[0].messages.length === 2 && subReqs[0].messages[0].role === 'system' && !JSON.stringify(subReqs[0].messages).includes('PARENT_PRIVATE_CONTEXT_SHOULD_NOT_LEAK'))
    const subWireTxt = rSub.wire_path && existsSync(rSub.wire_path) ? readFileSync(rSub.wire_path, 'utf8') : ''
    const agentUsageRow = srv.sessions.open().prepare("SELECT model, kind, prompt FROM usage_log WHERE kind='agent' AND model='sub-m' LIMIT 1").get()
    check('子代理拥有独立 sidechain wire 文件且模型用量真实记入 usage_log(kind=agent)',
      !!subWireTxt && subWireTxt.includes('subagent_start') && subWireTxt.includes('subagent_end') && !!agentUsageRow, JSON.stringify({ wirePath: rSub.wire_path, agentUsageRow }))

    subExecSpy = []
    const rCoder = await runTool('ws_agent', { task: '写文件', kind: 'coder', paths: ['allowed_dir'], model: 'sub-coder' }, mkSubCtx({ currentModel: 'sub-coder' }))
    check('子代理 paths 写入范围真实强制：范围外写入未执行、未进入执行器，范围内写入成功且模型收到拦截原因',
      !existsSync(join(wsDir, 'outside_dir/no.txt'))
      && existsSync(join(wsDir, 'allowed_dir/yes.txt')) && readFileSync(join(wsDir, 'allowed_dir/yes.txt'), 'utf8') === 'GOOD'
      && subCoderToolResults[0]?.includes('写入范围')
      && !subExecSpy.some((s) => String(s.args?.path || '').startsWith('outside_dir')),
      JSON.stringify({ subCoderToolResults: subCoderToolResults[0], outExists: existsSync(join(wsDir, 'outside_dir/no.txt')) }))

    const hitsBeforeOverlap = upstreamCalls.length
    const rOverlap = await runTool('ws_agents', { tasks: [{ task: 'A', kind: 'coder', paths: ['src/a'] }, { task: 'B', kind: 'coder', paths: ['src/a/sub'] }] }, mkSubCtx())
    const rMissingPaths = await runTool('ws_agents', { tasks: [{ task: 'A', kind: 'coder' }, { task: 'B', kind: 'coder', paths: ['src/b'] }] }, mkSubCtx())
    check('ws_agents 并行 coder 路径重叠/缺 paths 在发任何模型请求前本地拒绝',
      rOverlap.ok === false && rMissingPaths.ok === false && upstreamCalls.length === hitsBeforeOverlap)

    const prevBaseMs = SUBAGENT_POLICY.backoffBaseMs
    SUBAGENT_POLICY.backoffBaseMs = 30
    try {
      sub429Hits = 0
      const rFail = await runTool('ws_agent', { task: '测试限流重试上限', kind: 'explore', model: 'sub-fail' }, mkSubCtx({ currentModel: 'sub-fail' }))
      check('子代理遇持续 429 按单次调用退避上限重试（总 HTTP=3 次），不在 8 个工具轮里无退避盲重',
        rFail.ok === false && sub429Hits === SUBAGENT_POLICY.maxAttemptsPerLlmCall && String(rFail.for_model).includes('重试'),
        JSON.stringify({ sub429Hits, ok: rFail.ok, err: rFail.report }))
    } finally {
      SUBAGENT_POLICY.backoffBaseMs = prevBaseMs
    }

    console.log('\n== 7. Shell exit 优先收尾、GBK 跨块增量解码、5MB 输出有界内存与落盘 ==')
    if (process.platform === 'win32') {
      writeFileSync(join(wsDir, 'hold_pipe.cjs'),
        "const { spawn } = require('node:child_process');\n"
        + "const c = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 6000)'], { stdio: ['ignore', 'inherit', 'inherit'] });\n"
        + "c.unref();\n"
        + "require('fs').writeSync(1, 'PARENT_OUT_DONE\\n');\n"
        + "process.exit(7);\n")
      const tCmd0 = Date.now()
      const rHold = await runTool('ws_run_command', { kind: 'cmd', command: 'node hold_pipe.cjs', timeout_ms: 30_000 }, mkSubCtxBase())
      const holdMs = Date.now() - tCmd0
      check('子进程 exit 7 但孙进程继承管道 6s 不退出：工具在 ~800ms 收尾窗口拿到真实 exit 7 而不干等管道（<4.5s 返回）',
        holdMs < 4500 && rHold.exit === 7 && String(rHold.output || rHold.for_model).includes('PARENT_OUT_DONE'), JSON.stringify({ holdMs, exit: rHold.exit }))

      writeFileSync(join(wsDir, 'gbk_out.cjs'),
        "const fs = require('fs');\nfs.writeSync(1, Buffer.from([0xD6]));\nsetTimeout(() => { fs.writeSync(1, Buffer.from([0xD0, 0xCE, 0xC4])); }, 60);\n")
      await sleep(20)
      const rGbk = await runTool('ws_run_command', { kind: 'cmd', command: 'node gbk_out.cjs' }, mkSubCtxBase())
      check('GBK 双字节字符跨分片拆断仍能正确流式解码为「中文」（不乱码、不 O(n²)）', rGbk.exit === 0 && String(rGbk.output || '').includes('中文'), JSON.stringify({ exit: rGbk.exit, out: String(rGbk.output || '').slice(0, 80) }))

      writeFileSync(join(wsDir, 'big_out.cjs'), "process.stdout.write('x'.repeat(5 * 1024 * 1024) + 'END_SENTINEL_OK');\n")
      const tBig0 = Date.now()
      const rBig = await runTool('ws_run_command', { kind: 'cmd', command: 'node big_out.cjs', timeout_ms: 30_000 }, mkSubCtxBase())
      const bigMs = Date.now() - tBig0
      const bgDir = join(dataDir, 'bg_output')
      const logs = existsSync(bgDir) ? readdirSync(bgDir).map((f) => statSync(join(bgDir, f)).size).sort((a, b) => b - a) : []
      check('5MB 输出命令快速完成且内存尾部有界、模型侧含尾部哨兵与长度上限、完整字节落盘 ≥5MB',
        bigMs < 10_000 && rBig.exit === 0 && rBig.for_model.length <= 8000 && String(rBig.for_model).includes('END_SENTINEL_OK') && (logs[0] || 0) >= 5 * 1024 * 1024,
        JSON.stringify({ bigMs, exit: rBig.exit, modelLen: rBig.for_model.length, maxLogBytes: logs[0] }))
    } else {
      check('非 Windows 平台跳过 cmd 专属管道编码测试（守卫生效）', true)
    }

    console.log('\n== 8. >2MB 大文件流式行窗口（正/负 offset）与断点过期收敛 ==')
    const bigLines = Array.from({ length: 100_000 }, (_, i) => `row_${String(i + 1).padStart(6, '0')} 内容填充 abcdefghij`).join('\n')
    writeFileSync(join(wsDir, 'big_lines.txt'), bigLines, 'utf8')
    const tR0 = Date.now()
    const rWin = await runTool('ws_read_file', { path: 'big_lines.txt', offset: 99_990, limit: 5 }, { ...mkSubCtxBase(), readState: {} })
    const rTail = await runTool('ws_read_file', { path: 'big_lines.txt', offset: -2, limit: 2 }, { ...mkSubCtxBase(), readState: {} })
    const readMs = Date.now() - tR0
    check('>2MB 大文件流式分页读精确命中第 99990~99994 行与负 offset 末尾 2 行（总行数 100000 准确、<2s）',
      readMs < 2000 && String(rWin.for_model).includes('共 100000 行') && String(rWin.for_model).includes('row_099990') && String(rWin.for_model).includes('row_099994')
      && String(rTail.for_model).includes('row_100000') && String(rTail.for_model).includes('row_099999'),
      JSON.stringify({ readMs, win: String(rWin.for_model).slice(0, 140), tail: String(rTail.for_model).slice(0, 140) }))
    srv.sessions.open().prepare('INSERT INTO turn_checkpoints(task_id, conv_id, status, body, state, updated) VALUES(?,?,?,?,?,?)')
      .run('stale_cp_old', 'conv-cp', 'running', '{}', '{}', Date.now() / 1000 - 7200)
    srv.sessions.open().prepare('INSERT INTO turn_checkpoints(task_id, conv_id, status, body, state, updated) VALUES(?,?,?,?,?,?)')
      .run('stale_cp_new', 'conv-cp', 'running', '{"model":"fresh"}', '{}', Date.now() / 1000)
    check('checkpoint 只取新鲜 running 行，旧断点不被 startContinuationTurn 误捡', srv.sessions.turnCheckpointLatestForConv('conv-cp')?.body === '{"model":"fresh"}')

    console.log('\n== 9. /model_meta 路由支持 persistent 思考档 ==')
    const rMeta = await fetch(`${base}/api/providers/pm/model_meta`, { method: 'POST', headers: H, body: JSON.stringify({ model: 'm-main', thinking: 'persistent' }) })
    const rMetaBody = await rMeta.json()
    const cfgAfterMeta = loadConfig(cfgStore)
    check('POST model_meta thinking=persistent 返回 200 并写入磁盘', rMeta.status === 200 && rMetaBody?.ok === true && cfgAfterMeta.providers[0].model_meta['m-main'].thinking === 'persistent')
  } finally {
    await srv.close()
    setCuFreeMode(false)
    upstream.closeAllConnections?.()
    await new Promise((r) => upstream.close(r))
    try { rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ }
    try { rmSync(wsDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error('[UNCAUGHT]', e); setCuFreeMode(false); process.exit(2) })
