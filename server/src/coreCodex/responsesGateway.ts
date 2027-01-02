// 面向 Codex Rust 内核的本地 Responses 网关（OpenAI Responses ⇄ 项目现有 Chat/Anthropic 链路）。
// 安全设计：
//   - 内部路由挂在 /internal/codex/v1/*（不走 /api/ 口令中间件），但强制「socket 来源为回环 IP」+「Authorization Bearer 内部随机 token」双校验；
//     internalToken 每次服务启动在内存随机生成，绝不写入 config.json、绝不通过 publicConfig 暴露。
//   - /api/codex/status 只读状态接口挂在 /api/ 下，走项目现有鉴权中间件。
// 兼容目标：Codex 0.180.0 wire_api="responses"（codex-api/src/sse/responses.rs 严格核对过事件字段与 usage 结构）。

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Hono, Context } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Cfg, ConfigStore } from '../config.js'
import {
  loadConfig,
  providerProtocol,
  chatCompletionsUrl,
  llmHeaders,
  modelParamPrefsOf,
} from '../config.js'
import { providerForModel, resolveThinking, estimateCost } from '../llm.js'
import {
  buildChatRequestBody,
  AnthropicStreamTranslator,
  parseNonStreamChatResponse,
} from '../lib/llm/transport.js'
import { buildThinkingWire } from '../lib/llm/thinkingWire.js'
import { isContextWindowError } from '../lib/agent/chatCompact.js'
import {
  buildChatPayloadFromResponses,
  chatCompletionToResponsesObject,
  ChatToResponsesTranslator,
  type ResponsesSseEvent,
} from './responsesBridge.js'
import { isMasterRequest } from '../auth.js'
import { findCodexBinary } from './appServerClient.js'
import { CODEX_RUNTIME_VERSION, ensureCodexRuntimeInstalled, getCodexRuntimeState } from './runtimeInstaller.js'

export interface CodexGatewayDeps {
  store: ConfigStore
  sessions?: { logUsage: (entry: Cfg) => void }
  /** 内存内部 token（由 index.ts 启动时生成）；测试可直接指定 */
  internalToken: string
  /** 测试覆盖：自定义 Codex 二进制路径探测（可选） */
  codexBinPath?: string
  log?: (msg: string) => void
}

/* ===== 全链路溯源（对齐 Codex thread_id / turn_id / item_id / response_id 模型） =====
 * Codex 0.180 在每次 /responses 请求中固定带 prompt_cache_key = thread_id（已用真实 codex.exe 实测验证）。
 * legacyRustBridge 启动时通过 bindCodexTraceResolver 注册反查器，网关由此把每次模型 HTTP 请求映射回
 * AIVoice conv_id 与当前 codex turn_id / task_id；同时给本机 wb-relay 传会话/轮次稳定 key 与唯一请求 ID，
 * 最终落到 usage_log（真实 conv_id/ttft_ms）与 <dataDir>/codex_trace.jsonl（元数据流水，可 1:1 join rollout）。
 */
export interface CodexThreadTraceInfo { convId?: string; turnId?: string; taskId?: string }
let traceResolverFn: ((threadId: string) => CodexThreadTraceInfo | undefined) | null = null
let codexTraceDir = ''
let lastTraceRotateCheck = 0

export function bindCodexTraceResolver(fn: ((threadId: string) => CodexThreadTraceInfo | undefined) | null): void {
  traceResolverFn = fn
}

export function appendCodexTraceEvent(ev: Cfg): void {
  try {
    const dir = codexTraceDir
    if (!dir) return
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const file = join(dir, 'codex_trace.jsonl')
    const now = Date.now()
    if (now - lastTraceRotateCheck > 10_000) {
      lastTraceRotateCheck = now
      try {
        if (statSync(file).size > 24 * 1024 * 1024) {
          const bak = join(dir, 'codex_trace.1.jsonl')
          try { rmSync(bak, { force: true }) } catch { /* ignore */ }
          renameSync(file, bak)
        }
      } catch { /* 文件尚不存在 */ }
    }
    appendFileSync(file, JSON.stringify({ ts: now, time: new Date(now).toISOString(), ...ev }) + '\n', 'utf8')
  } catch { /* 追踪日志异常绝不阻塞对话 */ }
}

function lookupThreadTrace(threadId: string): CodexThreadTraceInfo {
  try { return (traceResolverFn && threadId ? traceResolverFn(threadId) : undefined) || {} } catch { return {} }
}

function safeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  try { return timingSafeEqual(Buffer.from(a), Buffer.from(b)) } catch { return false }
}

function isLoopbackAddress(addr: string): boolean {
  const a = String(addr || '').trim().toLowerCase()
  return a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.')
}

function gatewayAuthOk(deps: CodexGatewayDeps, c: Context): boolean {
  let addr = ''
  try { addr = String(getConnInfo(c)?.remote?.address || '') } catch { addr = '' }
  if (!isLoopbackAddress(addr)) return false
  const auth = String(c.req.header('authorization') || '').trim()
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
  return safeEqual(bearer, deps.internalToken)
}

/** 把上游非 2xx 错误映射成 Codex 认识的 HTTP 状态与 error.code（上下文超长→context_length_exceeded；额度耗尽→insufficient_quota） */
export function mapUpstreamErrorForCodex(status: number, detail: string): { status: number; body: Cfg } {
  const raw = String(detail || '').slice(0, 2000)
  let upstreamMsg = raw
  try {
    const j = JSON.parse(raw)
    upstreamMsg = String(j?.error?.message || j?.message || raw)
  } catch { /* 保留原文 */ }
  const isQuota = status === 402 || /insufficient_quota|余额不足|额度耗尽|套餐余额不足|quota.*exceeded/i.test(raw)
  const isCtx = isContextWindowError(status, raw) || (status === 413 && isContextWindowError(400, raw))
  if (isQuota) {
    return {
      status: 402,
      body: { error: { message: upstreamMsg || '模型额度已耗尽', type: 'insufficient_quota', code: 'insufficient_quota' } },
    }
  }
  if (isCtx) {
    return {
      status: 400,
      body: { error: { message: upstreamMsg || 'Input exceeds context window', type: 'invalid_request_error', code: 'context_length_exceeded' } },
    }
  }
  if (status === 429) {
    return {
      status: 429,
      body: { error: { message: upstreamMsg || 'Rate limit exceeded', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
    }
  }
  const outStatus = status === 401 || status === 403 || status === 404 || status === 400 || status === 422 ? status : status >= 500 ? 502 : 502
  return {
    status: outStatus,
    body: { error: { message: upstreamMsg || `上游错误 HTTP ${status}`, type: outStatus >= 500 ? 'server_error' : 'invalid_request_error', code: outStatus >= 500 ? 'server_error' : 'invalid_request_error' } },
  }
}

/** 解析单个 SSE data 负载，吐出供转换器的 chunk 列表；遇到内嵌 error 抛出带 status 的错误 */
export function parseUpstreamSseData(data: string, anthTr: AnthropicStreamTranslator | null): Cfg[] {
  const s = data.trim()
  if (!s || s === '[DONE]') return []
  let obj: Cfg
  try { obj = JSON.parse(s) } catch { return [] }
  if (!obj || typeof obj !== 'object') return []
  if (obj.error && (!Array.isArray(obj.choices) || !obj.choices.length)) {
    const code = Number(obj.error.code) || Number(obj.code) || 0
    const msg = String(obj.error.message || obj.error.msg || obj.msg || JSON.stringify(obj.error)).slice(0, 500)
    const err: any = new Error(msg)
    err.upstreamStatus = code >= 400 && code <= 599 ? code : /quota|余额|额度/i.test(msg) ? 402 : 400
    throw err
  }
  if (anthTr) return anthTr.feed(obj) as Cfg[]
  return Array.isArray(obj.choices) || obj.usage ? [obj] : []
}

function sseFrame(ev: ResponsesSseEvent): string {
  return `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`
}

export function registerCodexGatewayRoutes(app: Hono, deps: CodexGatewayDeps): void {
  codexTraceDir = String(deps.store.dataDir || '').trim()
  const log = deps.log || ((m: string) => console.log(`[codex-gateway] ${m}`))
  // 内部 token 指纹（sha256 前 12 位），仅用于 /api/codex/status 排查“Codex 连的是不是当前这个后端实例”，绝不暴露原文
  const tokenDigest = createHash('sha256').update(deps.internalToken).digest('hex').slice(0, 12)

  app.post('/internal/codex/v1/responses', async (c) => {
    if (!gatewayAuthOk(deps, c)) {
      return c.json({ error: { message: 'Unauthorized gateway request', type: 'invalid_request_error', code: 'invalid_api_key' } }, 401)
    }
    let body: Cfg
    try { body = await c.req.json() } catch {
      return c.json({ error: { message: 'Invalid JSON body', type: 'invalid_request_error', code: 'invalid_json' } }, 400)
    }
    const cfg = loadConfig(deps.store)
    const activeModel = String(cfg.active?.model || cfg.model || '').trim()
    let model = String(body.model || '').trim()
    let prov = model ? providerForModel(cfg, model) : null
    if (!prov) {
      // Codex 冷启动默认可能带 gpt-5-codex 等内置模型名：本地未配置该模型时回落到用户当前激活模型，绝不让首轮卡死
      if (activeModel) {
        model = activeModel
        prov = providerForModel(cfg, model, String(cfg.active?.provider || ''))
      }
    }
    if (!prov) {
      return c.json({ error: { message: '未找到可用模型运营商，请先在设置中配置模型', type: 'invalid_request_error', code: 'model_not_found' } }, 400)
    }

    const built = buildChatPayloadFromResponses(body)
    const wantStream = body.stream !== false
    const levelOverride = body.thinking_level || cfg.codex_thinking_level || undefined
    let level = resolveThinking(cfg, model, levelOverride, String(prov.id || ''))
    if (built.reasoningEffort) {
      const e = built.reasoningEffort.toLowerCase()
      const mapEff: Cfg = { none: 'off', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'persistent' }
      if (mapEff[e]) level = mapEff[e]
    }
    const wire = buildThinkingWire(prov, model, level)
    const pPrefs = modelParamPrefsOf(prov, model)
    const chatPayload: Cfg = {
      ...built,
      stream: wantStream,
      messages: built.messages,
    }
    delete (chatPayload as Cfg).reasoningEffort

    // 合入思考下发参数（尊重用户显式 max_tokens 不强抬；未显式时抬到 thinking 预算下限之上）
    const explicitMax = Number(built.max_tokens) > 0
    if (!explicitMax) {
      const floor = Math.max(Number(wire.minMaxTokens) || 0, 32768)
      chatPayload.max_tokens = floor
    } else {
      chatPayload.max_tokens = Math.round(Number(built.max_tokens))
    }
    Object.assign(chatPayload, wire.params)
    // 避免 wire.params 内 max_tokens 覆盖后低于下限；max_completion_tokens 转换交给 buildChatRequestBody
    if ('max_tokens' in wire.params) {
      const wMax = Number(wire.params.max_tokens) || 0
      if (!explicitMax) chatPayload.max_tokens = Math.max(wMax, Number(wire.minMaxTokens) || 0, 32768)
      else chatPayload.max_tokens = Math.max(Number(built.max_tokens), wMax)
    }
    if (wire.omitTemperature || pPrefs.omitTemperature) delete chatPayload.temperature
    if (!built.tools || !built.tools.length) {
      // 纯文本轮不强行带 tool_choice
      if (!Array.isArray(chatPayload.tools) || !chatPayload.tools.length) delete chatPayload.tool_choice
    }
    if (pPrefs.omitPromptCacheKey) delete chatPayload.prompt_cache_key
    const maxCompTokens = pPrefs.maxTokensKey === 'max_completion_tokens' || wire.maxCompletionTokens
    const nativeAnthropic = providerProtocol(prov) === 'anthropic'
    const reqBody = buildChatRequestBody(prov, model, chatPayload, {
      anthropicCache: nativeAnthropic,
      maxCompletionTokens: maxCompTokens,
    })
    if (pPrefs.omitStreamOptions && reqBody.stream_options) delete reqBody.stream_options

    const tr = new ChatToResponsesTranslator()
    // Codex 固定把 thread_id 放进 prompt_cache_key；据此反查 AIVoice conv_id 与当前活跃 turn_id / task_id
    const threadId = String(body.prompt_cache_key || '').trim()
    const link = lookupThreadTrace(threadId)
    const convId = String(link.convId || '').trim()
    const turnId = String(link.turnId || '').trim()
    const taskId = String(link.taskId || '').trim()
    const conversationKey = convId || threadId || 'codex-anon'
    const turnKey = turnId || threadId || 'codex-anon-turn'
    const requestId = randomUUID()
    const reqBodyJson = JSON.stringify(reqBody)
    const reqBytes = Buffer.byteLength(reqBodyJson, 'utf8')
    const traceBase = {
      convId, threadId, turnId, taskId,
      responseId: tr.responseId, requestId, model,
      reqBytes,
    }

    const url = chatCompletionsUrl(prov)
    const headers: Record<string, string> = { ...llmHeaders(prov, wantStream) }
    // 仅本机 wb-relay 走内部追踪头（不污染其它第三方运营商请求头）；wb-relay 据此生成稳定上游会话 header 与原样透传 X-Request-ID
    if (url.includes('/wb-relay/v1/chat/completions')) {
      headers['x-aivoice-conv-key'] = conversationKey
      headers['x-aivoice-turn-key'] = turnKey
      headers['x-aivoice-msg-key'] = tr.responseId
      headers['x-request-id'] = requestId
    }
    appendCodexTraceEvent({
      type: 'llm_req_start',
      ...traceBase,
      provider: String(prov.id || ''),
      msgCount: Array.isArray(chatPayload.messages) ? chatPayload.messages.length : 0,
      toolCount: Array.isArray(chatPayload.tools) ? chatPayload.tools.length : 0,
    })
    const controller = new AbortController()
    const onAbort = () => { try { controller.abort() } catch { /* ignore */ } }
    if (c.req.raw.signal.aborted) onAbort()
    else c.req.raw.signal.addEventListener('abort', onAbort, { once: true })

    const t0 = Date.now()
    let upstream: Response
    try {
      upstream = await fetch(url, {
        method: 'POST',
        headers,
        body: reqBodyJson,
        signal: controller.signal,
      })
    } catch (e: any) {
      c.req.raw.signal.removeEventListener('abort', onAbort)
      const msg = String(e?.message || e)
      appendCodexTraceEvent({ type: 'llm_call_end', ...traceBase, provider: String(prov.id || ''), status: 'unreachable', error: msg, totalMs: Date.now() - t0, ttftMs: 0 })
      return c.json({ error: { message: `上游连接失败: ${msg}`, type: 'server_error', code: 'upstream_unreachable' } }, 502)
    }

    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => '')
      c.req.raw.signal.removeEventListener('abort', onAbort)
      appendCodexTraceEvent({ type: 'llm_call_end', ...traceBase, provider: String(prov.id || ''), status: 'http_' + upstream.status, error: detail.slice(0, 300), totalMs: Date.now() - t0, ttftMs: 0 })
      const mapped = mapUpstreamErrorForCodex(upstream.status, detail)
      return c.json(mapped.body, mapped.status as any)
    }

    const contentType = String(upstream.headers.get('content-type') || '').toLowerCase()
    const isSse = contentType.includes('text/event-stream')

    // 非 SSE（部分中转忽略 stream:true 直接回 JSON）统一聚合/兜底解析
    if (!isSse || !upstream.body) {
      c.req.raw.signal.removeEventListener('abort', onAbort)
      const text = await upstream.text().catch(() => '')
      let parsed: Cfg = {}
      try { parsed = JSON.parse(text) } catch {
        return c.json({ error: { message: `上游返回非 JSON 响应（HTTP 200）：${text.slice(0, 200)}`, type: 'server_error' } }, 502)
      }
      if (parsed.error && !parsed.choices) {
        const mapped = mapUpstreamErrorForCodex(Number(parsed.error.code) || 400, text)
        return c.json(mapped.body, mapped.status as any)
      }
      const chatObj = parseNonStreamChatResponse(prov, parsed)
      if (wantStream) {
        // Codex 请求流式但上游回了 JSON：按标准 Responses SSE 帧发出，避免 Codex SSE 解析失败
        tr.feed({ choices: chatObj.choices || [], usage: chatObj.usage })
        const events = tr.finish()
        const bodyText = events.map(sseFrame).join('')
        return new Response(bodyText, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' } })
      }
      const full = chatCompletionToResponsesObject(chatObj)
      const u = full.usage as Cfg | null
      recordUsage(deps, prov, model, u, Date.now() - t0, { ...traceBase, provider: String(prov.id || ''), ttftMs: Date.now() - t0 })
      return c.json(full, 200)
    }

    const reader = upstream.body.getReader()
    const decoder = new TextDecoder('utf-8')
    const anthTr = nativeAnthropic ? new AnthropicStreamTranslator() : null

    const stream = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        const enc = new TextEncoder()
        let buf = ''
        let ttftMs = 0
        const lastUsageRef: { last: Cfg | null } = { last: null }
        const send = (ev: ResponsesSseEvent) => {
          try { ctrl.enqueue(enc.encode(sseFrame(ev))) } catch { /* 流已关闭 */ }
        }
        const noteUsage = (chunk: Cfg) => {
          if (chunk?.usage) lastUsageRef.last = chunk.usage
        }
        try {
          // 先发 created 占位由 tr 内部保证只发一次
          let keepAliveTick = 0
          while (true) {
            if (c.req.raw.signal.aborted) break
            const { value, done } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            buf = buf.replace(/\r\n/g, '\n')
            let idx: number
            let sawDone = false
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, idx)
              buf = buf.slice(idx + 2)
              if (!block.trim()) continue
              if (block.trimStart().startsWith(':')) {
                // 上游心跳注释：转成下行 SSE 注释，既重置双方空闲计时又不干扰 JSON 解析
                try { ctrl.enqueue(enc.encode(': keep-alive\n\n')) } catch { /* ignore */ }
                continue
              }
              const dataLines = block.split('\n')
                .map((l) => l.trimStart())
                .filter((l) => l.startsWith('data:'))
                .map((l) => l.slice(5).trimStart())
              if (!dataLines.length) continue
              const joined = dataLines.join('\n').trim()
              if (!joined) continue
              if (joined === '[DONE]') { sawDone = true; break }
              try {
                const chunks = parseUpstreamSseData(joined, anthTr)
                for (const ch of chunks) {
                  noteUsage(ch)
                  if (!ttftMs) {
                    const d = ch?.choices?.[0]?.delta || {}
                    if (d.content || d.reasoning_content || d.reasoning || (Array.isArray(d.tool_calls) && d.tool_calls.length)) ttftMs = Date.now() - t0
                  }
                  for (const ev of tr.feed(ch)) send(ev)
                }
              } catch (e: any) {
                const status = Number(e?.upstreamStatus) || 400
                const msg = String(e?.message || e)
                recordUsage(deps, prov, model, lastUsageRef.last || { input_tokens: 0, output_tokens: 0 }, Date.now() - t0, { ...traceBase, provider: String(prov.id || ''), ttftMs, status: 'stream_error', error: msg })
                const mapped = mapUpstreamErrorForCodex(status, msg)
                for (const ev of tr.fail(mapped.body.error.code, mapped.body.error.message)) send(ev)
                try { ctrl.close() } catch { /* ignore */ }
                return
              }
            }
            keepAliveTick++
            void sawDone
          }
          if (buf.trim()) {
            // 末尾无空行收尾的残余 SSE 块
            const tailLines = buf.split(/\r?\n/).map((l) => l.trimStart()).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart())
            const tail = tailLines.join('\n').trim()
            if (tail && tail !== '[DONE]') {
              try {
                for (const ch of parseUpstreamSseData(tail, anthTr)) {
                  noteUsage(ch)
                  for (const ev of tr.feed(ch)) send(ev)
                }
              } catch { /* 忽略尾部残片解析异常 */ }
            }
          }
          const finishEvents = tr.finish()
          for (const ev of finishEvents) send(ev)
          const lastResp = finishEvents[finishEvents.length - 1]?.data?.response as Cfg | undefined
          const lu: Cfg | null = lastUsageRef.last
          const usageObj = (lastResp?.usage as Cfg) || (lu ? {
            input_tokens: Number(lu.prompt_tokens) || 0,
            output_tokens: Number(lu.completion_tokens) || 0,
            input_tokens_details: { cached_tokens: Number(lu.prompt_tokens_details?.cached_tokens) || 0 },
          } : null)
          recordUsage(deps, prov, model, usageObj, Date.now() - t0, { ...traceBase, provider: String(prov.id || ''), ttftMs: ttftMs || Date.now() - t0 })
          try { ctrl.close() } catch { /* ignore */ }
        } catch (e: any) {
          recordUsage(deps, prov, model, lastUsageRef.last || { input_tokens: 0, output_tokens: 0 }, Date.now() - t0, {
            ...traceBase, provider: String(prov.id || ''), ttftMs, status: c.req.raw.signal.aborted ? 'aborted' : 'error', error: String(e?.message || e),
          })
          if (!c.req.raw.signal.aborted) {
            for (const ev of tr.fail('server_error', String(e?.message || e))) send(ev)
            try { ctrl.close() } catch { /* ignore */ }
          } else {
            try { ctrl.close() } catch { /* ignore */ }
          }
        } finally {
          c.req.raw.signal.removeEventListener('abort', onAbort)
          try { reader.releaseLock() } catch { /* ignore */ }
        }
      },
      cancel() {
        onAbort()
        try { reader.cancel().catch(() => {}) } catch { /* ignore */ }
      },
    })

    void log
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    })
  })

  app.get('/internal/codex/v1/models', async (c) => {
    if (!gatewayAuthOk(deps, c)) return c.json({ error: 'Unauthorized' }, 401)
    const cfg = loadConfig(deps.store)
    const models: Cfg[] = []
    for (const p of cfg.providers || []) {
      if (p.enabled === false) continue
      for (const m of p.models || []) {
        models.push({ id: String(m), object: 'model', created: 0, owned_by: String(p.id || 'provider') })
      }
    }
    return c.json({ object: 'list', data: models })
  })

  // 只读诊断状态：走 /api/ 全局鉴权中间件；不暴露 internalToken，只给指纹与二进制可用性
  app.get('/api/codex/status', (c) => {
    const cfg = loadConfig(deps.store)
    const dataDir = String(deps.store.dataDir || '')
    let bin = ''
    try { bin = deps.codexBinPath || findCodexBinary('', { dataDir }) } catch { bin = '' }
    let canSwitch = false
    try { canSwitch = isMasterRequest(deps.store, c) } catch { canSwitch = false }
    return c.json({
      ok: true,
      engine: cfg.agent_engine === 'codex-rs' ? 'codex-rs' : 'legacy',
      canSwitch,
      binaryAvailable: !!bin,
      runtimeKind: bin ? (bin.includes('custom-runtime') || bin.includes('codex_runtime_custom') || bin.includes('codex_custom_runtime') ? 'custom' : 'official') : 'none',
      runtimeVersion: CODEX_RUNTIME_VERSION,
      runtime: dataDir ? getCodexRuntimeState(dataDir) : null,
      autoDownloadSupported: process.platform === 'win32' && process.arch === 'x64',
      gatewayPath: '/internal/codex/v1',
      gatewayTokenDigest: tokenDigest,
    })
  })

  // 触发后台下载安装官方 Codex 运行时（锁版本 + 硬编码 SHA512 校验）；绝不返回 token，必须主口令身份
  app.post('/api/codex/runtime/install', (c) => {
    let master = false
    try { master = isMasterRequest(deps.store, c) } catch { master = false }
    if (!master) return c.json({ ok: false, error: '仅主口令设备可安装 Codex 运行时' }, 403)
    const dataDir = String(deps.store.dataDir || '')
    if (!dataDir) return c.json({ ok: false, error: '缺少数据目录' }, 400)

    if (deps.codexBinPath || findCodexBinary('', { dataDir })) {
      return c.json({ ok: true, alreadyAvailable: true, runtime: getCodexRuntimeState(dataDir) })
    }
    ensureCodexRuntimeInstalled({ dataDir }).catch((e: any) => {
      try { deps.log?.(`[codex-runtime] 安装失败：${String(e?.message || e).slice(0, 200)}`) } catch { /* ignore */ }
    })
    return c.json({ ok: true, started: true, runtime: getCodexRuntimeState(dataDir) })
  })
}

interface CodexUsageTraceMeta {
  convId?: string
  threadId?: string
  turnId?: string
  taskId?: string
  responseId?: string
  requestId?: string
  reqBytes?: number
  provider?: string
  ttftMs?: number
  status?: string
  error?: string
}

function recordUsage(deps: CodexGatewayDeps, prov: Cfg, model: string, usage: Cfg | null, genMs: number, meta?: CodexUsageTraceMeta): void {
  try {
    const prompt = usage ? Math.trunc(Number(usage.input_tokens) || 0) : 0
    const completion = usage ? Math.trunc(Number(usage.output_tokens) || 0) : 0
    const cached = usage ? Math.trunc(Number(usage.input_tokens_details?.cached_tokens) || 0) : 0
    const reasoningTokens = usage ? Math.trunc(Number(usage.output_tokens_details?.reasoning_tokens) || 0) : 0
    const status = meta?.status || 'ok'
    if (deps.sessions && (prompt || completion)) {
      try {
        const cfg = loadConfig(deps.store)
        const [cost] = estimateCost(cfg, model, prompt, completion, cached)
        deps.sessions.logUsage({
          ts: Date.now() / 1000,
          provider: String(prov.id || ''),
          model,
          prompt,
          completion,
          cached,
          cost: cost == null ? null : Number(cost),
          rounds: 1,
          conv_id: meta?.convId || '',
          kind: 'chat',
          ttft_ms: Math.max(0, Math.round(Number(meta?.ttftMs) || 0)),
          gen_ms: Math.max(0, Math.round(genMs)),
          reasoning_tokens: Math.max(0, reasoningTokens),
          status,
        })
      } catch { /* usage_log 写入失败不影响 trace 文件 */ }
    }
    appendCodexTraceEvent({
      type: 'llm_call_end',
      convId: meta?.convId || '', threadId: meta?.threadId || '', turnId: meta?.turnId || '', taskId: meta?.taskId || '',
      responseId: meta?.responseId || '', requestId: meta?.requestId || '',
      model, provider: meta?.provider || String(prov.id || ''),
      prompt, cached, completion, reasoningTokens,
      ttftMs: Math.max(0, Math.round(Number(meta?.ttftMs) || 0)),
      totalMs: Math.max(0, Math.round(genMs)),
      reqBytes: meta?.reqBytes || 0,
      status,
      ...(meta?.error ? { error: String(meta.error).slice(0, 300) } : {}),
    })
  } catch { /* 记账异常绝不打断用户流 */ }
}

export function newGatewayInternalToken(): string {
  return randomBytes(24).toString('hex')
}
