// 温度自动模式与通用 400 参数自适配测试（全本地 mock，不烧真实 API；临时目录操作）。
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startServer } from './src/index.ts'
import { createConfigStore, loadConfig, saveModelParamPrefs, modelParamPrefsOf, publicConfig } from './src/config.ts'
import { shouldOmitTemperatureForSend, isGenericParamError400, nextGenericParamCandidate } from './src/lib/llm/paramAdapt.ts'

let pass = 0, fail = 0
const check = (label, cond, detail = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${label}`) }
  else { fail++; console.log(`  [FAIL] ${label}${detail ? ' -- ' + String(detail).slice(0, 600) : ''}`) }
}

const SOPHNET_400 = JSON.stringify({
  status: 400,
  message: '[invalid_params]: Invalid request parameters. Please check the request against the API documentation.',
  result: null,
  timestamp: 1798682950604,
  error: { code: 'invalid_parameter', message: '[invalid_params]: Invalid request parameters. Please check the request against the API documentation.', type: 'invalid_request_error', param: null },
})
const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const textSse = (t) => sse({ choices: [{ delta: { content: t }, finish_reason: 'stop' }] }) + sse({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } }) + 'data: [DONE]\n\n'

function parseEvs(text) {
  const evs = []
  for (const block of String(text || '').split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line || line.includes('[DONE]')) continue
    try { evs.push(JSON.parse(line.slice(5).trim())) } catch { /* ignore */ }
  }
  return evs
}

async function main() {
  console.log('\n== 1. 纯函数：温度自动模式 / 通用 400 识别 / 候选顺序 ==')
  {
    check('K3 默认 auto 模式省略温度；非 K3 不省略；manual 或显式 body.temperature 不省略；已学习 omit 优先一切',
      shouldOmitTemperatureForSend({ mode: 'auto', lockedReasoning: true, explicitBodyTemp: false }) === true
      && shouldOmitTemperatureForSend({ mode: 'auto', lockedReasoning: false, explicitBodyTemp: false }) === false
      && shouldOmitTemperatureForSend({ mode: 'manual', lockedReasoning: true, explicitBodyTemp: false }) === false
      && shouldOmitTemperatureForSend({ mode: 'auto', lockedReasoning: true, explicitBodyTemp: true }) === false
      && shouldOmitTemperatureForSend({ mode: 'manual', lockedReasoning: false, learnedOmit: true, explicitBodyTemp: true }) === true)
    check('通用 400 识别精确匹配 Sophnet param:null 模板，排除点名参数/窗口超长/非 400',
      isGenericParamError400(400, SOPHNET_400)
      && !isGenericParamError400(400, '{"error":{"message":"Invalid temperature value"}}')
      && !isGenericParamError400(400, 'context_length_exceeded: too many tokens')
      && !isGenericParamError400(429, SOPHNET_400))

    const tried = new Set()
    const order = []
    const body = { temperature: 0.7, reasoning_effort: 'low', max_tokens: 8192, stream_options: { include_usage: true }, prompt_cache_key: 'k' }
    for (let i = 0; i < 8; i++) {
      const c = nextGenericParamCandidate({ status: 400, detail: SOPHNET_400, currentBody: body, triedSteps: tried })
      if (!c) break
      tried.add(c.step)
      order.push(c.step)
    }
    check('通用盲降级候选严格按 剥温度→去思考→换token键→剥stream_options→剥缓存键 且最多 5 步后停止',
      JSON.stringify(order) === JSON.stringify(['drop_temperature', 'strip_thinking', 'max_tokens_to_completion', 'drop_stream_options', 'drop_prompt_cache_key']), JSON.stringify(order))
  }

  console.log('\n== 2. param_prefs 持久化只合并不串字段、幂等 ==')
  {
    const d = mkdtempSync(join(tmpdir(), 'aivoice-pprefs-'))
    const store = createConfigStore(d)
    writeFileSync(store.configPath, JSON.stringify({
      thinking: 'low', temperature: 0.5,
      providers: [{ id: 'px', models: ['m1'], model_meta: { m1: { thinking: 'off', thinking_wire: { style: 'effort', levelParams: { off: { reasoning_effort: 'low' } } } } } }],
    }))
    const c1 = saveModelParamPrefs(store, 'px', 'm1', { omitTemperature: true })
    const c2 = saveModelParamPrefs(store, 'px', 'm1', { omitTemperature: true })
    const after = loadConfig(store)
    const meta = after.providers[0].model_meta.m1
    check('param_prefs 落盘合并保留 model_meta.thinking 与 thinking_wire、不碰全局温度/思考档、重复写幂等',
      c1 === true && c2 === false
      && modelParamPrefsOf(after.providers[0], 'm1').omitTemperature === true
      && meta.thinking === 'off' && meta.thinking_wire?.style === 'effort'
      && after.temperature === 0.5 && after.thinking === 'low'
      && saveModelParamPrefs(store, 'no_such_pid', 'm1', { omitTemperature: true }) === false)
    rmSync(d, { recursive: true, force: true })
  }

  console.log('\n== 3. E2E 主循环：K3 首发省略 / 非 K3 通用多步盲降级 + 落盘 + 下轮首发免重试 ==')
  const upstreamReqs = []
  const upstream = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      const model = String(body.model || '')
      upstreamReqs.push({ model, body })

      if (model === 'm-always-bad') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(SOPHNET_400)
        return
      }
      if (model === 'm-deep-reject-temp' && ('temperature' in body || 'max_tokens' in body)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(SOPHNET_400)
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      if (model === 'kimi-k3.2-flash') res.end(textSse('K3_OK_直出'))
      else if (model === 'm-deep-reject-temp') res.end(textSse('ADAPT_OK_两步成功'))
      else res.end(textSse('NORMAL_DEEP_OK'))
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const dataDir = mkdtempSync(join(tmpdir(), 'aivoice-padapt-data-'))
  const models = ['m-normal', 'kimi-k3.2-flash', 'm-deep-reject-temp', 'm-always-bad']
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    access_token: 'padapt-token', model: 'm-normal', active: { provider: 'pm', model: 'm-normal' },
    temperature: 0.5, temperature_mode: 'auto', max_tokens: 8192, thinking: 'low', model_locked: true,
    providers: [{ id: 'pm', name: 'MockStrict', base_url: `http://127.0.0.1:${upPort}/v1`, api_key: 'sk-x', models, model_meta: { 'kimi-k3.2-flash': { thinking: 'off', ctx: 128000 } } }],
    routing: { model_locked: true }, skills: [], commands: [], hooks: [], mcp_servers: [], jobs: [],
  }))
  const srv = await startServer({ port: 0, dataDir, host: '127.0.0.1' })
  const base = `http://127.0.0.1:${srv.port}`
  const H = { 'X-Access-Token': 'padapt-token', 'Content-Type': 'application/json' }
  const chat = async (convId, model, extra = {}) => {
    const res = await fetch(`${base}/api/chat/start`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ conv_id: convId, model, messages: [{ role: 'user', content: '你好' }], ...extra }),
    })
    return parseEvs(await res.text())
  }

  try {
    const rNormal = await chat('conv-pa-normal', 'm-normal')
    const reqNormal = upstreamReqs.filter((r) => r.model === 'm-normal')[0]?.body
    check('普通非 K3 模型温度仍按用户配置下发（temperature=0.5 原样带上）', rNormal.some((e) => e.delta === 'NORMAL_DEEP_OK') && reqNormal.temperature === 0.5)

    const k3Before = upstreamReqs.filter((r) => r.model === 'kimi-k3.2-flash').length
    const rK3 = await chat('conv-pa-k3', 'kimi-k3.2-flash')
    const k3Reqs = upstreamReqs.filter((r) => r.model === 'kimi-k3.2-flash')
    check('K3 模型 auto 模式首发就不带 temperature（0 次 400，1 次请求直接成功），thinking 保持 low 编码', (() => {
      const added = upstreamReqs.filter((r) => r.model === 'kimi-k3.2-flash')
      return k3Before === 0 && added.length === 1 && !('temperature' in added[0].body) && rK3.some((e) => e.delta === 'K3_OK_直出') && added[0].body.reasoning_effort === 'low'
    })(), JSON.stringify({ count: k3Reqs.length, hasTemp: 'temperature' in (k3Reqs[0]?.body || {}) }))

    const beforeDeep = upstreamReqs.filter((r) => r.model === 'm-deep-reject-temp').length
    const rDeep = await chat('conv-pa-deep1', 'm-deep-reject-temp')
    const deep1 = upstreamReqs.filter((r) => r.model === 'm-deep-reject-temp')
    const deepPref = loadConfig(createConfigStore(dataDir)).providers[0].model_meta['m-deep-reject-temp']?.param_prefs
    check('非 K3 模型遇笼统 param:null 400：严格按剥温度→去思考编码→换 max_completion_tokens 顺序降级至第 4 发 200 成功',
      deep1.length === 4
      && 'temperature' in deep1[0].body && 'max_tokens' in deep1[0].body
      && !('temperature' in deep1[1].body) && 'max_tokens' in deep1[1].body
      && !('temperature' in deep1[2].body) && !('reasoning_effort' in deep1[2].body) && !('enable_thinking' in deep1[2].body) && !('thinking' in deep1[2].body) && 'max_tokens' in deep1[2].body
      && !('temperature' in deep1[3].body) && 'max_completion_tokens' in deep1[3].body && !('max_tokens' in deep1[3].body)
      && rDeep.some((e) => e.delta === 'ADAPT_OK_两步成功') && rDeep.filter((e) => e.status === 'retry_param').length === 3, JSON.stringify({ calls: deep1.length, beforeDeep, prefs: deepPref }))
    check('只有被 200 验证的组合参数落盘 param_prefs（omitTemperature + maxTokensKey，不持久化临时去思考编码），不碰用户 thinking 与温度',
      deepPref?.omitTemperature === true && deepPref?.maxTokensKey === 'max_completion_tokens' && Object.keys(deepPref).filter((k) => k !== 'at').length === 2
      && loadConfig(createConfigStore(dataDir)).temperature === 0.5 && loadConfig(createConfigStore(dataDir)).thinking === 'low')

    const beforeDeep2 = upstreamReqs.filter((r) => r.model === 'm-deep-reject-temp').length
    const rDeep2 = await chat('conv-pa-deep2', 'm-deep-reject-temp')
    const deep2New = upstreamReqs.filter((r) => r.model === 'm-deep-reject-temp').slice(beforeDeep2)
    check('持久化记忆生效：下一轮首发只发 1 个请求就成功（不带 temperature、直接发 max_completion_tokens）',
      deep2New.length === 1 && !('temperature' in deep2New[0].body) && 'max_completion_tokens' in deep2New[0].body && rDeep2.some((e) => e.delta === 'ADAPT_OK_两步成功'),
      JSON.stringify({ calls: deep2New.length }))

    const beforeBad = upstreamReqs.filter((r) => r.model === 'm-always-bad').length
    const rBad = await chat('conv-pa-bad', 'm-always-bad')
    const badNew = upstreamReqs.filter((r) => r.model === 'm-always-bad').slice(beforeBad)
    check('上游对所有参数组合都报笼统 400 时严格有界（≤6 次请求封顶）并如实报错结束，绝不死循环',
      badNew.length >= 1 && badNew.length <= 6 && rBad.some((e) => !!e.error), JSON.stringify({ hits: badNew.length, err: rBad.find((e) => e.error)?.error?.slice(0, 80) }))

    const rCfgM = await fetch(`${base}/api/config`, { method: 'POST', headers: H, body: JSON.stringify({ temperature_mode: 'manual' }) })
    const cfgM = await rCfgM.json()
    const rCfgBad = await fetch(`${base}/api/config`, { method: 'POST', headers: H, body: JSON.stringify({ temperature_mode: 'bogus' }) })
    const cfgBad = await rCfgBad.json()
    check('/api/config 白名单支持 temperature_mode auto/manual 且 publicConfig 显式回显，非法值忽略',
      cfgM.config?.temperature_mode === 'manual' && cfgBad.config?.temperature_mode === 'manual' && publicConfig({}).temperature_mode === 'auto', JSON.stringify({ m: cfgM.config?.temperature_mode, bad: cfgBad.config?.temperature_mode }))
  } finally {
    await srv.close()
    upstream.closeAllConnections?.()
    await new Promise((r) => upstream.close(r))
    try { rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error('[UNCAUGHT]', e); process.exit(2) })
