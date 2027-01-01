// Responses API（Codex 唯一 wire_api）⇄ OpenAI Chat Completions 纯转换层。
// 注意：Codex 0.180.0 的 model-provider-info 已移除 wire_api="chat"，只接受 Responses 流。
// 本模块负责：
//   1. Codex 发来的 Responses input/tools 转成 Chat messages/tools（之后可直接喂给项目现有 buildChatRequestBody /
//      openAIToAnthropicBody / AnthropicStreamTranslator，自动复用双协议与 Anthropic 严格角色交替）。
//   2. Chat 流式 chunk（原生 OpenAI 或 AnthropicStreamTranslator 产出）转成 Codex 认的 Responses SSE 事件。
// 源码核对依据（codex-api/src/sse/responses.rs @ rust-v0.180.0）：
//   - response.output_text.delta 读 delta 字符串；
//   - response.reasoning_summary_text.delta 读 delta + summary_index（数字必填）；
//   - response.output_item.added / done 的 item 必须能被 codex_protocol::ResponseItem 反序列化；
//   - response.function_call_arguments.delta 被 Codex 忽略，工具参数以 output_item.done 的 item.arguments 为准；
//   - response.completed 必须有 response.id，usage 含 input_tokens/output_tokens/total_tokens。

import { randomBytes } from 'node:crypto'
import type { Cfg } from '../config.js'

export interface ResponsesSseEvent {
  event: string
  data: Cfg
}

function rid(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v)
}

function normalizeToolArgs(raw: unknown): string {
  if (typeof raw === 'string') {
    const t = raw.trim()
    if (!t) return '{}'
    try { JSON.parse(t); return t } catch { return t }
  }
  if (raw && typeof raw === 'object') {
    try { return JSON.stringify(raw) } catch { return '{}' }
  }
  return '{}'
}

/** 从 Responses 内容片段提取 Chat content 片段（text / image_url） */
function contentPartsOf(raw: unknown): { parts: Cfg[]; hasImage: boolean } {
  if (typeof raw === 'string') {
    return { parts: raw.trim() ? [{ type: 'text', text: raw }] : [], hasImage: false }
  }
  if (!Array.isArray(raw)) return { parts: [], hasImage: false }
  const parts: Cfg[] = []
  let hasImage = false
  for (const p of raw) {
    if (typeof p === 'string') {
      if (p.trim()) parts.push({ type: 'text', text: p })
      continue
    }
    if (!p || typeof p !== 'object') continue
    const t = str((p as Cfg).type)
    if (t === 'input_text' || t === 'output_text' || t === 'text' || (!t && typeof (p as Cfg).text === 'string')) {
      const text = str((p as Cfg).text)
      if (text) parts.push({ type: 'text', text })
    } else if (t === 'input_image' || t === 'image_url' || t === 'image') {
      const url = str((p as Cfg).image_url || (p as Cfg).url)
      if (url) {
        hasImage = true
        parts.push({ type: 'image_url', image_url: { url } })
      }
    }
  }
  return { parts, hasImage }
}

function packContent(parts: Cfg[]): string | Cfg[] {
  if (!parts.length) return ''
  const hasImage = parts.some((p) => p.type !== 'text')
  if (!hasImage) {
    return parts.map((p) => str(p.text)).filter(Boolean).join('\n')
  }
  // 合并相邻 text 片段，避免图片接口对零散 text block 过于敏感
  const merged: Cfg[] = []
  for (const p of parts) {
    if (p.type === 'text') {
      const prev = merged[merged.length - 1]
      if (prev && prev.type === 'text') prev.text = `${str(prev.text)}\n${str(p.text)}`
      else merged.push({ type: 'text', text: str(p.text) })
    } else merged.push(p)
  }
  return merged
}

function toolOutputText(output: unknown): string {
  if (typeof output === 'string') return output
  if (!Array.isArray(output)) {
    if (output == null) return ''
    try { return JSON.stringify(output) } catch { return String(output) }
  }
  const texts: string[] = []
  for (const p of output) {
    if (typeof p === 'string') texts.push(p)
    else if (p && typeof p === 'object') {
      const o = p as Cfg
      if (typeof o.text === 'string') texts.push(o.text)
    }
  }
  return texts.join('\n')
}

function toolOutputImages(output: unknown): Cfg[] {
  if (!Array.isArray(output)) return []
  const imgs: Cfg[] = []
  for (const p of output) {
    if (!p || typeof p !== 'object') continue
    const o = p as Cfg
    const url = str(o.image_url || o.url)
    if (url && (o.type === 'input_image' || o.type === 'image_url' || o.image_url || o.url)) {
      imgs.push({ type: 'image_url', image_url: { url } })
    }
  }
  return imgs
}

/**
 * Responses input（字符串或 ResponseItem 数组）→ Chat Completions messages。
 * 保持 system 前缀稳定；developer 映射为 system（openAIToAnthropicBody 会自动处理中段 system 与角色严格交替）；
 * 连续的 assistant 正文与 function_call 合并为一条带 tool_calls 的 assistant 消息。
 */
export function responsesInputToChatMessages(input: unknown, instructions?: unknown): Cfg[] {
  const out: Cfg[] = []
  const ins = str(instructions).trim()
  if (ins) out.push({ role: 'system', content: ins })

  const items: Cfg[] = typeof input === 'string'
    ? [{ type: 'message', role: 'user', content: input }]
    : Array.isArray(input)
      ? input.filter((x): x is Cfg => !!x && typeof x === 'object')
      : []

  let asstParts: Cfg[] = []
  let asstTools: Cfg[] = []
  let deferredImages: Cfg[] = []

  const flushImages = () => {
    if (!deferredImages.length) return
    const imgs = deferredImages
    deferredImages = []
    out.push({ role: 'user', content: [{ type: 'text', text: '（以下是上一工具返回的图片内容）' }, ...imgs] })
  }

  const flushAssistant = () => {
    if (!asstParts.length && !asstTools.length) return
    const m: Cfg = {
      role: 'assistant',
      content: asstTools.length && !asstParts.length ? null : packContent(asstParts),
    }
    if (asstTools.length) m.tool_calls = asstTools
    out.push(m)
    asstParts = []
    asstTools = []
  }

  for (const item of items) {
    const t = str(item.type)
    if (t === 'reasoning') continue // 思考原文不灌回非推理 Chat 历史，避免污染上下文

    if (t === 'function_call') {
      const name = str(item.name).trim()
      if (!name) continue
      asstTools.push({
        id: str(item.call_id || item.id) || rid('call'),
        type: 'function',
        function: { name, arguments: normalizeToolArgs(item.arguments) },
      })
      continue
    }

    if (t === 'function_call_output' || t === 'custom_tool_call_output') {
      flushAssistant()
      const callId = str(item.call_id)
      out.push({ role: 'tool', tool_call_id: callId, content: toolOutputText(item.output) })
      deferredImages.push(...toolOutputImages(item.output))
      continue
    }

    if (t === 'local_shell_call') {
      flushAssistant()
      continue
    }

    if (t === 'custom_tool_call') {
      const name = str(item.name).trim()
      if (name) {
        asstTools.push({
          id: str(item.call_id || item.id) || rid('call'),
          type: 'function',
          function: { name, arguments: normalizeToolArgs({ input: str(item.input) }) },
        })
      }
      continue
    }

    // message（默认类型）或带 role 的对象
    const rawRole = str(item.role || 'user')
    const role = rawRole === 'developer' || rawRole === 'system' ? 'system' : rawRole === 'assistant' ? 'assistant' : 'user'
    if (role === 'assistant') {
      asstParts.push(...contentPartsOf(item.content).parts)
      continue
    }
    flushAssistant()
    flushImages()
    const { parts } = contentPartsOf(item.content)
    if (!parts.length) continue
    out.push({ role, content: role === 'system' ? packContent(parts) : packContent(parts) })
  }

  flushAssistant()
  flushImages()
  return out
}

/**
 * Responses tools → Chat Completions tools。
 * Responses function 工具字段是平铺的（{type:'function', name, parameters}），Chat 需要嵌套在 function 下。
 * 非 function 类型（web_search / tool_search / local_shell / custom freeform 等）不塞给不支持的内核，直接过滤。
 */
export function responsesToolsToChatTools(tools: unknown): Cfg[] {
  if (!Array.isArray(tools)) return []
  const out: Cfg[] = []
  const seen = new Set<string>()
  for (const raw of tools) {
    if (!raw || typeof raw !== 'object') continue
    const t = raw as Cfg
    const type = str(t.type)
    const isFn = type === 'function' || (!type && (t.name || t.function))
    if (!isFn) continue
    const fn = (t.function && typeof t.function === 'object' ? t.function : t) as Cfg
    const name = str(fn.name).trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push({
      type: 'function',
      function: {
        name,
        ...(fn.description !== undefined && fn.description !== null ? { description: String(fn.description) } : {}),
        parameters: fn.parameters && typeof fn.parameters === 'object'
          ? fn.parameters
          : { type: 'object', properties: {} },
      },
    })
  }
  return out
}

export function responsesToolChoiceToChat(choice: unknown): unknown {
  if (!choice) return undefined
  if (typeof choice === 'string') {
    if (choice === 'required' || choice === 'auto' || choice === 'none') return choice
    return undefined
  }
  if (typeof choice === 'object') {
    const o = choice as Cfg
    if (o.type === 'function' && o.name) return { type: 'function', function: { name: String(o.name) } }
    if (typeof o.type === 'string' && ['auto', 'none', 'required'].includes(o.type)) return o.type
  }
  return undefined
}

export interface BuildChatPayloadResult {
  messages: Cfg[]
  tools?: Cfg[]
  tool_choice?: unknown
  max_tokens?: number
  temperature?: number
  prompt_cache_key?: string
  parallel_tool_calls?: boolean
  reasoningEffort?: string
}

/** Responses 请求体 → Chat Completions payload（不含 model，由 provider 层决定） */
export function buildChatPayloadFromResponses(req: Cfg): BuildChatPayloadResult {
  const messages = responsesInputToChatMessages(req.input, req.instructions)
  const tools = responsesToolsToChatTools(req.tools)
  const out: BuildChatPayloadResult = { messages }
  if (tools.length) out.tools = tools
  const tc = responsesToolChoiceToChat(req.tool_choice)
  if (tc !== undefined) out.tool_choice = tc
  const maxTok = Number(req.max_output_tokens)
  if (Number.isFinite(maxTok) && maxTok > 0) out.max_tokens = Math.round(maxTok)
  const temp = Number(req.temperature)
  if (req.temperature !== undefined && req.temperature !== null && Number.isFinite(temp)) out.temperature = temp
  if (typeof req.prompt_cache_key === 'string' && req.prompt_cache_key.trim()) out.prompt_cache_key = req.prompt_cache_key.trim()
  if (typeof req.parallel_tool_calls === 'boolean') out.parallel_tool_calls = req.parallel_tool_calls
  if (req.reasoning && typeof req.reasoning === 'object' && typeof (req.reasoning as Cfg).effort === 'string') {
    out.reasoningEffort = String((req.reasoning as Cfg).effort)
  }
  return out
}

/** Responses usage 对象（严格对齐 codex-api ResponseCompletedUsage 必填字段） */
function buildUsage(u: { input: number; output: number; cached: number; reasoning: number }): Cfg {
  return {
    input_tokens: u.input,
    input_tokens_details: { cached_tokens: u.cached },
    output_tokens: u.output,
    output_tokens_details: { reasoning_tokens: u.reasoning },
    total_tokens: u.input + u.output,
  }
}

interface ToolSlot {
  itemId: string
  callId: string
  name: string
  args: string
  outputIndex: number
  closed: boolean
}

/**
 * 有状态流转换器：OpenAI Chat chunk 或 AnthropicStreamTranslator 产出的 chunk → Codex Responses SSE 事件。
 */
export class ChatToResponsesTranslator {
  readonly responseId = rid('resp')
  private createdAt = Math.floor(Date.now() / 1000)
  private seq = 0
  private nextOutputIndex = 0
  private createdEmitted = false
  private finished = false
  private reasoning: { itemId: string; outputIndex: number; text: string } | null = null
  private message: { itemId: string; outputIndex: number; text: string } | null = null
  private messageOrder: number | null = null
  private toolSlots = new Map<number, ToolSlot>()
  private itemsByOutputIndex = new Map<number, Cfg>()
  private usageState = { input: 0, output: 0, cached: 0, reasoning: 0 }
  private finishReason = ''

  private wrap(type: string, fields: Cfg): ResponsesSseEvent {
    return { event: type, data: { type, sequence_number: this.seq++, ...fields } }
  }

  private responseShell(status: string, output: Cfg[], usage: Cfg | null): Cfg {
    return {
      id: this.responseId,
      object: 'response',
      created_at: this.createdAt,
      status,
      model: '',
      output,
      usage,
      error: null,
      incomplete_details: null,
      metadata: {},
    }
  }

  private ensureCreated(model: string): ResponsesSseEvent[] {
    if (this.createdEmitted) return []
    this.createdEmitted = true
    return [this.wrap('response.created', { response: this.responseShell('in_progress', [], null) })]
  }

  private closeReasoning(out: ResponsesSseEvent[]) {
    const r = this.reasoning
    if (!r) return
    this.reasoning = null
    const item: Cfg = {
      id: r.itemId,
      type: 'reasoning',
      summary: r.text ? [{ type: 'summary_text', text: r.text }] : [],
      encrypted_content: '',
    }
    this.itemsByOutputIndex.set(r.outputIndex, item)
    out.push(this.wrap('response.output_item.done', { item_id: r.itemId, output_index: r.outputIndex, item }))
  }

  private closeMessage(out: ResponsesSseEvent[]) {
    const m = this.message
    if (!m) return
    this.message = null
    const item: Cfg = {
      id: m.itemId,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: m.text, annotations: [] }],
    }
    this.itemsByOutputIndex.set(m.outputIndex, item)
    out.push(this.wrap('response.output_item.done', { item_id: m.itemId, output_index: m.outputIndex, item }))
  }

  private closeTools(out: ResponsesSseEvent[]) {
    for (const slot of this.toolSlots.values()) {
      if (slot.closed) continue
      slot.closed = true
      const args = normalizeToolArgs(slot.args)
      slot.args = args
      const item: Cfg = {
        id: slot.itemId,
        type: 'function_call',
        status: 'completed',
        name: slot.name,
        arguments: args,
        call_id: slot.callId,
      }
      this.itemsByOutputIndex.set(slot.outputIndex, item)
      out.push(this.wrap('response.output_item.done', { item_id: slot.itemId, output_index: slot.outputIndex, item }))
    }
  }

  /** 喂入一个 Chat Completions chunk（非流式响应也可包成 choices 后喂入） */
  feed(chunk: Cfg): ResponsesSseEvent[] {
    const out = this.ensureCreated('')
    if (this.finished || !chunk || typeof chunk !== 'object') return out

    const u = chunk.usage as Cfg | undefined
    if (u && typeof u === 'object') {
      const input = Number(u.prompt_tokens ?? u.input_tokens)
      const output = Number(u.completion_tokens ?? u.output_tokens)
      const cached = Number(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens)
      const rTokens = Number(u.completion_tokens_details?.reasoning_tokens)
      if (Number.isFinite(input)) this.usageState.input = input
      if (Number.isFinite(output)) this.usageState.output = output
      if (Number.isFinite(cached)) this.usageState.cached = cached
      if (Number.isFinite(rTokens)) this.usageState.reasoning = rTokens
    }

    const choices = Array.isArray(chunk.choices) ? chunk.choices : []
    const ch = choices[0]
    if (!ch || typeof ch !== 'object') return out
    if (ch.finish_reason) this.finishReason = String(ch.finish_reason)
    const delta: Cfg = ch.delta || ch.message || {}

    const reasonPiece = str(delta.reasoning_content || delta.reasoning)
    if (reasonPiece) {
      if (!this.reasoning) {
        // 若已有正文则不再回开 reasoning item
        if (!this.message) {
          const itemId = rid('rs')
          const outputIndex = this.nextOutputIndex++
          this.reasoning = { itemId, outputIndex, text: '' }
          const item: Cfg = { id: itemId, type: 'reasoning', summary: [], encrypted_content: '' }
          out.push(this.wrap('response.output_item.added', { output_index: outputIndex, item }))
        }
      }
      if (this.reasoning) {
        this.reasoning.text += reasonPiece
        out.push(this.wrap('response.reasoning_summary_text.delta', {
          item_id: this.reasoning.itemId,
          output_index: this.reasoning.outputIndex,
          summary_index: 0,
          delta: reasonPiece,
        }))
      }
    }

    const textPiece = str(delta.content)
    if (textPiece) {
      this.closeReasoning(out)
      if (!this.message) {
        const itemId = rid('msg')
        const outputIndex = this.nextOutputIndex++
        this.message = { itemId, outputIndex, text: '' }
        this.messageOrder = outputIndex
        const item: Cfg = { id: itemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] }
        out.push(this.wrap('response.output_item.added', { output_index: outputIndex, item }))
      }
      this.message.text += textPiece
      out.push(this.wrap('response.output_text.delta', {
        item_id: this.message.itemId,
        output_index: this.message.outputIndex,
        content_index: 0,
        delta: textPiece,
        logprobs: [],
      }))
    }

    const tcs = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    if (tcs.length) {
      this.closeReasoning(out)
      this.closeMessage(out)
      for (const tc of tcs) {
        if (!tc || typeof tc !== 'object') continue
        const slotIdx = Number(tc.index ?? this.toolSlots.size) || 0
        let slot = this.toolSlots.get(slotIdx)
        if (!slot) {
          const itemId = rid('fc')
          const outputIndex = this.nextOutputIndex++
          slot = {
            itemId,
            callId: str(tc.id) || rid('call'),
            name: '',
            args: '',
            outputIndex,
            closed: false,
          }
          this.toolSlots.set(slotIdx, slot)
          const item: Cfg = {
            id: itemId,
            type: 'function_call',
            status: 'in_progress',
            name: '',
            arguments: '',
            call_id: slot.callId,
          }
          out.push(this.wrap('response.output_item.added', { output_index: outputIndex, item }))
        }
        if (tc.id && slot.args === '' && slot.name === '') slot.callId = str(tc.id)
        const fn: Cfg = tc.function || {}
        if (fn.name) {
          const fnName = str(fn.name)
          slot.name = slot.name && fnName !== slot.name && fnName.startsWith(slot.name) ? fnName : slot.name || fnName
        }
        if (typeof fn.arguments === 'string' && fn.arguments.length) {
          if (tc.__replaceArgs === true) {
            const prev = slot.args
            const nextFull = fn.arguments
            slot.args = nextFull
            const deltaArgs = nextFull.startsWith(prev) ? nextFull.slice(prev.length) : nextFull
            if (deltaArgs) {
              out.push(this.wrap('response.function_call_arguments.delta', {
                item_id: slot.itemId, output_index: slot.outputIndex, call_id: slot.callId, delta: deltaArgs,
              }))
            }
          } else {
            slot.args += fn.arguments
            out.push(this.wrap('response.function_call_arguments.delta', {
              item_id: slot.itemId, output_index: slot.outputIndex, call_id: slot.callId, delta: fn.arguments,
            }))
          }
        }
      }
    }

    return out
  }

  /** 流正常结束（收到 finish_reason 或 EOF/[DONE]）：关闭所有未闭合 item 并发出 response.completed */
  finish(finishOverride?: string): ResponsesSseEvent[] {
    if (this.finished) return []
    const out = this.ensureCreated('')
    this.closeReasoning(out)
    this.closeMessage(out)
    this.closeTools(out)
    this.finished = true
    const fr = finishOverride || this.finishReason
    const incomplete = fr === 'length' || fr === 'max_tokens'
    const resp = this.responseShell(
      incomplete ? 'incomplete' : 'completed',
      Array.from(this.itemsByOutputIndex.entries()).sort((a, b) => a[0] - b[0]).map((x) => x[1]),
      buildUsage(this.usageState),
    )
    if (incomplete) resp.incomplete_details = { reason: 'max_output_tokens' }
    out.push(this.wrap(incomplete ? 'response.incomplete' : 'response.completed', { response: resp }))
    return out
  }

  /** 流中途致命错误：发出 response.failed（Codex 解析 response.error.code） */
  fail(code: string, message: string): ResponsesSseEvent[] {
    const out = this.ensureCreated('')
    if (this.finished) return out
    this.finished = true
    const resp = this.responseShell('failed', [], null)
    resp.error = { code, message: message.slice(0, 1000) }
    out.push(this.wrap('response.failed', { response: resp }))
    return out
  }
}

/** 把非流式 Chat 响应转成完整 Responses 对象（Codex 非流式兜底） */
export function chatCompletionToResponsesObject(chat: Cfg): Cfg {
  const tr = new ChatToResponsesTranslator()
  const msg = chat?.choices?.[0]?.message || {}
  tr.feed({ choices: [{ delta: { content: msg.content || undefined, reasoning_content: msg.reasoning_content || undefined, tool_calls: msg.tool_calls || undefined }, finish_reason: chat?.choices?.[0]?.finish_reason || 'stop' }], usage: chat?.usage })
  const evs = tr.finish()
  const last = evs[evs.length - 1]?.data
  return (last?.response as Cfg) || { id: tr.responseId, object: 'response', status: 'completed', output: [] }
}
