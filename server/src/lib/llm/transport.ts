import type { Cfg } from '../../config.js'
import { providerProtocol } from '../../config.js'

export function applyAnthropicCacheControl(body: Cfg): Record<string, any> {
  const info = { applied: false, breakpoints: 0 }
  const cc = { type: 'ephemeral' }
  if (typeof body.system === 'string' && body.system) {
    body.system = [{ type: 'text', text: body.system, cache_control: { ...cc } }]
    info.breakpoints++
    info.applied = true
  } else if (Array.isArray(body.system) && body.system.length) {
    const last = body.system[body.system.length - 1]
    if (last && typeof last === 'object' && !last.cache_control) {
      last.cache_control = { ...cc }
      info.breakpoints++
      info.applied = true
    }
  }
  const msgs = Array.isArray(body.messages) ? body.messages : []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const content = msgs[i]?.content
    if (typeof content === 'string' && content) {
      msgs[i].content = [{ type: 'text', text: content, cache_control: { ...cc } }]
      info.breakpoints++
      info.applied = true
      break
    }
    if (Array.isArray(content) && content.length) {
      const last = content[content.length - 1]
      if (last && typeof last === 'object' && !last.cache_control) {
        last.cache_control = { ...cc }
        info.breakpoints++
        info.applied = true
        break
      }
    }
  }
  if (Array.isArray(body.tools) && body.tools.length) {
    const last = body.tools[body.tools.length - 1]
    if (last && typeof last === 'object' && !last.cache_control) {
      last.cache_control = { ...cc }
      info.breakpoints++
      info.applied = true
    }
  }
  return info
}

function textOfContent(content: any): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((p) => (p?.type === 'text' ? String(p.text || '') : '')).filter(Boolean).join('\n')
  }
  return content == null ? '' : String(content)
}

function toImageBlock(part: any): Cfg | null {
  const u = String(part?.image_url?.url || part?.url || '').trim()
  if (!u) return null
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(u)
  if (m) {
    const mediaType = m[1] || 'image/jpeg'
    const safeType = /^image\/(jpeg|png|gif|webp)$/i.test(mediaType) ? mediaType : 'image/jpeg'
    return { type: 'image', source: { type: 'base64', media_type: safeType, data: m[2] } }
  }
  if (/^https?:\/\//i.test(u)) return { type: 'image', source: { type: 'url', url: u } }
  return null
}

function toAnthropicBlocks(content: any, role: string): any[] {
  const out: any[] = []
  if (typeof content === 'string') {
    if (content) out.push({ type: 'text', text: content })
    return out
  }
  if (Array.isArray(content)) {
    for (const p of content) {
      if (!p || typeof p !== 'object') continue
      if (p.type === 'text' && p.text) out.push({ type: 'text', text: String(p.text) })
      else if (p.type === 'image_url' && role !== 'assistant') {
        const b = toImageBlock(p)
        if (b) out.push(b)
      } else if (p.type === 'image' && role !== 'assistant' && p.source) out.push(p)
    }
  } else if (content != null && content !== '') {
    out.push({ type: 'text', text: String(content) })
  }
  return out
}

function toolInputObj(rawArgs: any): Cfg {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs
  try {
    const parsed = JSON.parse(String(rawArgs || '{}'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed }
  } catch {
    return {}
  }
}

function toolResultContent(content: any): any {
  if (typeof content === 'string') return content || '（空）'
  if (Array.isArray(content)) {
    const blocks = toAnthropicBlocks(content, 'user')
    return blocks.length ? blocks : '（空）'
  }
  return content == null ? '（空）' : String(content)
}

/** OpenAI Chat Completions 请求体 → Anthropic Messages 原生请求体（处理角色交替、tool_result 合并、多模态与思考） */
export function openAIToAnthropicBody(payload: Cfg): Cfg {
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : []
  const systemParts: string[] = []
  const seq: Array<{ role: 'user' | 'assistant'; blocks: any[] }> = []

  rawMessages.forEach((m: Cfg, idx: number) => {
    if (!m || typeof m !== 'object') return
    if (m.role === 'system') {
      const t = textOfContent(m.content).trim()
      if (!t) return
      if (seq.length === 0) systemParts.push(t)
      else seq.push({ role: 'user', blocks: [{ type: 'text', text: `【系统提示】${t}` }] })
      return
    }
    if (m.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: String(m.tool_call_id || ''),
        content: toolResultContent(m.content),
      }
      seq.push({ role: 'user', blocks: [block] })
      return
    }
    const role: 'user' | 'assistant' = m.role === 'assistant' ? 'assistant' : 'user'
    const blocks = toAnthropicBlocks(m.content, role)
    if (role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!tc?.function?.name) continue
        blocks.push({
          type: 'tool_use',
          id: String(tc.id || `call_${idx}`),
          name: String(tc.function.name),
          input: toolInputObj(tc.function.arguments),
        })
      }
    }
    if (blocks.length) seq.push({ role, blocks })
  })

  const merged: Array<{ role: 'user' | 'assistant'; content: any[] }> = []
  for (const item of seq) {
    const prev = merged[merged.length - 1]
    if (prev && prev.role === item.role) {
      if (item.role === 'user') {
        // tool_result 必须排在 user 消息块最前，防止「工具结果 + 文本/图片」合并后顺序非法
        const trNew = item.blocks.filter((b) => b?.type === 'tool_result')
        const restNew = item.blocks.filter((b) => b?.type !== 'tool_result')
        const prevTr = prev.content.filter((b) => b?.type === 'tool_result')
        const prevRest = prev.content.filter((b) => b?.type !== 'tool_result')
        prev.content = [...prevTr, ...trNew, ...prevRest, ...restNew]
      } else {
        prev.content.push(...item.blocks)
      }
    } else {
      merged.push({ role: item.role, content: [...item.blocks] })
    }
  }
  if (merged.length && merged[0]!.role !== 'user') {
    merged.unshift({ role: 'user', content: [{ type: 'text', text: '请继续。' }] })
  }

  const thinking = payload.thinking && typeof payload.thinking === 'object' && payload.thinking.type
    ? { ...payload.thinking }
    : null
  let maxTokens = Math.trunc(Number(payload.max_tokens ?? payload.max_completion_tokens)) || 4096
  if (thinking?.type === 'enabled') {
    const budget = Math.max(1024, Math.trunc(Number(thinking.budget_tokens)) || 1024)
    thinking.budget_tokens = budget
    maxTokens = Math.max(maxTokens, budget + 1024)
  }

  const body: Cfg = {
    model: String(payload.model || ''),
    max_tokens: Math.max(1, maxTokens),
    messages: merged,
    stream: payload.stream !== false,
  }
  const sysText = systemParts.join('\n\n')
  if (sysText) body.system = sysText
  if (thinking) body.thinking = thinking

  const temp = Number(payload.temperature)
  if (thinking?.type !== 'enabled' && Number.isFinite(temp) && payload.temperature !== undefined && payload.temperature !== null) {
    body.temperature = temp
  }

  if (Array.isArray(payload.tools) && payload.tools.length) {
    body.tools = payload.tools.map((t: Cfg) => {
      const f = t?.function || t || {}
      const outTool: Cfg = {
        name: String(f.name || ''),
        description: String(f.description || '').slice(0, 4096),
        input_schema: f.parameters && typeof f.parameters === 'object' ? f.parameters : (f.input_schema || { type: 'object', properties: {} }),
      }
      if (t.cache_control) outTool.cache_control = { ...t.cache_control }
      return outTool
    }).filter((t: Cfg) => !!t.name)
  }
  return body
}

export function buildChatRequestBody(
  prov: Cfg,
  model: string,
  payload: Cfg,
  opts: { anthropicCache?: boolean; maxCompletionTokens?: boolean } = {},
): Cfg {
  const body: Cfg = { ...payload, model }
  if (providerProtocol(prov) === 'anthropic') {
    const anth = openAIToAnthropicBody(body)
    if (opts.anthropicCache !== false) applyAnthropicCacheControl(anth)
    return anth
  }
  if (opts.maxCompletionTokens && 'max_tokens' in body) {
    body.max_completion_tokens = body.max_tokens
    delete body.max_tokens
  }
  return body
}

export function extraBodyForAnthropic(extra: Cfg): Cfg {
  const out: Cfg = {}
  if (!extra || typeof extra !== 'object') return out
  if (extra.temperature !== undefined && Number.isFinite(Number(extra.temperature))) out.temperature = Number(extra.temperature)
  if (extra.top_p !== undefined && Number.isFinite(Number(extra.top_p))) out.top_p = Number(extra.top_p)
  if (Array.isArray(extra.stop_sequences)) out.stop_sequences = extra.stop_sequences
  if (extra.thinking && typeof extra.thinking === 'object' && extra.thinking.type) {
    out.thinking = { ...extra.thinking }
  } else if (extra.enable_thinking === false || extra.reasoning_effort === 'none' || extra.reasoning_effort === 'disabled') {
    out.thinking = { type: 'disabled' }
  } else if (extra.enable_thinking === true || (extra.reasoning_effort && extra.reasoning_effort !== 'off')) {
    const eff = String(extra.reasoning_effort || 'low')
    const budget = Number(extra.thinking_budget) || ({ low: 1024, medium: 4096, high: 16000, xhigh: 16000, max: 16000 } as Record<string, number>)[eff] || 1024
    out.thinking = { type: 'enabled', budget_tokens: Math.max(1024, budget) }
  } else if (extra.thinking_budget && Number(extra.thinking_budget) > 0) {
    out.thinking = { type: 'enabled', budget_tokens: Math.trunc(Number(extra.thinking_budget)) }
  }
  if (out.thinking?.type === 'enabled') delete out.temperature
  return out
}

export function anthropicUsageToOpenAI(u: Cfg | null | undefined): Cfg {
  const input = Number(u?.input_tokens) || 0
  const cacheRead = Number(u?.cache_read_input_tokens) || 0
  const cacheCreate = Number(u?.cache_creation_input_tokens) || 0
  const outTok = Number(u?.output_tokens) || 0
  const prompt = input + cacheRead + cacheCreate
  return {
    prompt_tokens: prompt,
    completion_tokens: outTok,
    cached_tokens: cacheRead,
    prompt_tokens_details: { cached_tokens: cacheRead },
    ...(cacheCreate ? { cache_creation_input_tokens: cacheCreate } : {}),
  }
}

const ANTH_STOP_MAP: Record<string, string> = {
  end_turn: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
  stop_sequence: 'stop',
  pause_turn: 'stop',
  refusal: 'content_filter',
}

/** Anthropic 非流式响应 → OpenAI Chat Completions 响应形状 */
export function anthropicResponseToOpenAI(data: Cfg): Cfg {
  const blocks = Array.isArray(data?.content) ? data.content : []
  const texts: string[] = []
  const thinks: string[] = []
  const toolCalls: any[] = []
  blocks.forEach((b: Cfg, i: number) => {
    if (!b || typeof b !== 'object') return
    if (b.type === 'text' && b.text) texts.push(String(b.text))
    else if (b.type === 'thinking' && b.thinking) thinks.push(String(b.thinking))
    else if (b.type === 'tool_use' && b.name) {
      toolCalls.push({
        id: String(b.id || `toolu_${i}`),
        type: 'function',
        function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) },
      })
    }
  })
  const text = texts.join('')
  const message: Cfg = {
    role: 'assistant',
    content: text || (toolCalls.length ? null : ''),
    ...(thinks.length ? { reasoning_content: thinks.join('') } : {}),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  }
  return {
    id: String(data?.id || ''),
    object: 'chat.completion',
    choices: [{
      index: 0,
      message,
      finish_reason: ANTH_STOP_MAP[String(data?.stop_reason || '')] || (data?.stop_reason ? String(data.stop_reason) : 'stop'),
    }],
    usage: anthropicUsageToOpenAI(data?.usage),
  }
}

export function parseNonStreamChatResponse(prov: Cfg, data: Cfg): Cfg {
  if (providerProtocol(prov) === 'anthropic' && !Array.isArray(data?.choices)) return anthropicResponseToOpenAI(data)
  return data
}

/** 把 Anthropic 流式事件 JSON 翻成 OpenAI chunk 对象列表，直接喂进 chat.ts 现有流式解析器 */
export class AnthropicStreamTranslator {
  private inputTokens = 0
  private cacheRead = 0
  private cacheCreate = 0
  private nextToolIndex = 0
  private blocks = new Map<number, { toolIndex: number; id: string; name: string; args: string; hadInit: boolean; sawDelta: boolean }>()

  private usage() {
    const prompt = this.inputTokens + this.cacheRead + this.cacheCreate
    return {
      prompt_tokens: prompt,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: this.cacheRead },
      ...(this.cacheCreate ? { cache_creation_input_tokens: this.cacheCreate } : {}),
    }
  }

  feed(obj: Cfg): any[] {
    if (!obj || typeof obj !== 'object') return []
    if (Array.isArray(obj.choices)) return [obj]
    const type = String(obj.type || '')
    if (type === 'error') {
      const err = obj.error || {}
      throw new Error(`Anthropic stream error (${err.type || 'error'}): ${String(err.message || '未知错误').slice(0, 300)}`)
    }
    if (type === 'message_start') {
      const u = obj.message?.usage || {}
      this.inputTokens = Number(u.input_tokens) || 0
      this.cacheRead = Number(u.cache_read_input_tokens) || 0
      this.cacheCreate = Number(u.cache_creation_input_tokens) || 0
      return []
    }
    if (type === 'content_block_start') {
      const idx = Number(obj.index ?? 0) || 0
      const cb = obj.content_block || {}
      if (cb.type === 'tool_use') {
        const initArgs = cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length ? JSON.stringify(cb.input) : ''
        const entry = { toolIndex: this.nextToolIndex++, id: String(cb.id || `toolu_${idx}`), name: String(cb.name || ''), args: initArgs, hadInit: !!initArgs, sawDelta: false }
        this.blocks.set(idx, entry)
        return [{
          choices: [{
            delta: {
              tool_calls: [{
                index: entry.toolIndex,
                id: entry.id,
                type: 'function',
                function: { name: entry.name, arguments: entry.args },
              }],
            },
            finish_reason: null,
          }],
        }]
      }
      return []
    }
    if (type === 'content_block_delta') {
      const idx = Number(obj.index ?? 0) || 0
      const d = obj.delta || {}
      if (d.type === 'text_delta' && d.text) {
        return [{ choices: [{ delta: { content: String(d.text) }, finish_reason: null }] }]
      }
      if (d.type === 'thinking_delta' && d.thinking) {
        return [{ choices: [{ delta: { reasoning_content: String(d.thinking) }, finish_reason: null }] }]
      }
      if (d.type === 'signature_delta') return []
      if (d.type === 'input_json_delta') {
        let entry = this.blocks.get(idx)
        if (!entry) {
          entry = { toolIndex: this.nextToolIndex++, id: `toolu_${idx}`, name: '', args: '', hadInit: false, sawDelta: false }
          this.blocks.set(idx, entry)
        }
        if (!entry.sawDelta) {
          entry.args = ''
          entry.sawDelta = true
        }
        entry.args += String(d.partial_json ?? '')
        return [{
          choices: [{
            delta: {
              tool_calls: [{
                index: entry.toolIndex,
                id: entry.id,
                function: { arguments: entry.args },
                __replaceArgs: true,
              }],
            },
            finish_reason: null,
          }],
        }]
      }
      return []
    }
    if (type === 'message_delta') {
      const u = obj.usage || {}
      const outTok = Number(u.output_tokens)
      const finish = obj.delta?.stop_reason ? (ANTH_STOP_MAP[String(obj.delta.stop_reason)] || 'stop') : null
      const chunk: Cfg = {
        choices: [{ delta: {}, finish_reason: finish }],
      }
      if (Number.isFinite(outTok)) {
        chunk.usage = { ...this.usage(), completion_tokens: outTok }
      }
      return [chunk]
    }
    if (type === 'message_stop') {
      return []
    }
    // ping / content_block_stop 等事件不产生模型 token
    return []
  }
}
