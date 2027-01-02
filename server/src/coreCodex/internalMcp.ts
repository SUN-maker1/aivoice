// aivoice 内置业务 MCP 服务（挂在本进程 Hono 上，供官方 Codex Rust 内核通过 Streamable HTTP 直连）。
// 设计红线：
//   1. 只暴露 Codex 原生内核没有的 aivoice 独有能力（资料库检索、长期记忆保存、show_widget、ask_choice、ws_progress、ws_preview、ws_browser、搜索/翻译/天气等）。
//      不重复暴露 shell / 文件读写 / apply_patch（避免与 Codex 原生沙箱工具抢调用、绕过原生沙箱审批）。
//      不暴露 cu_desktop：项目铁律「普通对话禁止操控鼠标键盘，桌面操控必须走 Skydive 入口且留在 legacy 引擎」。
//   2. 工具执行复用项目 chatToolHandlers / tools.ts 现有实现（含权限档位 allows、权限闸门、沙箱/预览票据、备份与规则附加）：
//      本工具集不含 ws_write_file / ws_edit_file / ws_run_command，因此不会绕过任何写确认卡；ws_browser 走原 handleBrowserTool 同一安全通道。
//   3. 前端交互事件（widget / preview / browser / progress / choice）通过所属活跃 BridgeTask 的 emit 注入该任务的旧 SSE 流，双端 UI 零改动可见。
//   4. 安全：/internal/codex/mcp 不走 /api/ 口令中间件，强制「socket 真实来源回环 IP」+「Authorization Bearer 内存随机 internalToken」双校验（timingSafeEqual）。
//      鉴权 token 通过 CODEX_HOME/config.toml 的 bearer_token_env_var='AIVOICE_CODEX_MCP_KEY' 从 Codex 进程环境变量读取，绝不写入 config.toml 或 config.json。

import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { Hono, Context } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import { loadConfig, type Cfg, type ConfigStore } from '../config.js'
import type { SessionStore } from '../store.js'
import { fullToolSpec, runTool, type ToolCtx } from '../tools.js'
import { allows } from '../lib/agent/permissions.js'
import { handleAskChoice, handleBrowserTool } from '../lib/agent/chatToolHandlers.js'
import { wantsVisual } from '../lib/agent/chatContext.js'

export const AIVOICE_INTERNAL_MCP_NAME = 'aivoice'
export const AIVOICE_MCP_TOKEN_ENV = 'AIVOICE_CODEX_MCP_KEY'

const mcpReadStates = new Map<string, Record<string, number>>()

/** 精选对 Codex 增量价值最高、互不重叠的 aivoice 工具（以 fullToolSpec 存在为准动态过滤）。 */
export const CODEX_MCP_TOOL_CANDIDATES = [
  'show_widget', 'ask_choice', 'ws_progress', 'ws_preview', 'ws_browser',
  'search_knowledge', 'save_memory',
  'agent_search', 'web_search', 'read_url',
  'current_time', 'calculator', 'weather', 'unit_convert', 'translate',
  'market', 'ip_lookup', 'whois', 'qrcode', 'ws_read_media',
]

export interface McpTaskBinding {
  taskId: string
  convId: string
  threadId: string
  body: Cfg
  emit: (ev: Cfg) => void
  isCancelled: () => boolean
}

export interface CodexInternalMcpDeps {
  internalToken: string
  store: ConfigStore
  sessions: SessionStore
  dataDir: string
  /** 由 Bridge 提供：根据 MCP _meta 定位发起本次工具调用的活跃任务（找不到时返回 undefined） */
  resolveTask: (meta: Cfg) => McpTaskBinding | undefined
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v)
}

function safeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  try { return timingSafeEqual(Buffer.from(a), Buffer.from(b)) } catch { return false }
}

function isLoopbackAddress(addr: string): boolean {
  const a = String(addr || '').trim().toLowerCase()
  return a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.')
}

function authOk(deps: CodexInternalMcpDeps, c: Context): boolean {
  let addr = ''
  try { addr = String(getConnInfo(c)?.remote?.address || '') } catch { addr = '' }
  if (!isLoopbackAddress(addr)) return false
  const auth = str(c.req.header('authorization')).trim()
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
  return safeEqual(bearer, deps.internalToken)
}

/** 深拷贝并清理 schema，确保 inputSchema 符合 MCP `type:'object'` 约束。 */
function cleanInputSchema(raw: unknown): Cfg {
  let s: Cfg = {}
  try { s = JSON.parse(JSON.stringify(raw && typeof raw === 'object' ? raw : {})) } catch { s = {} }
  if (s.type !== 'object') s = { ...s, type: 'object' }
  if (!s.properties || typeof s.properties !== 'object' || Array.isArray(s.properties)) s.properties = {}
  delete s.$schema
  return s
}

/** 纯只读查询工具：标注 readOnlyHint:true，使 Codex default_tools_approval_mode='auto' 下直接放行不弹审批。 */
const MCP_READ_ONLY_TOOLS = new Set([
  'search_knowledge', 'current_time', 'calculator', 'weather', 'unit_convert', 'translate',
  'market', 'ip_lookup', 'whois', 'web_search', 'agent_search', 'read_url', 'ws_read_media', 'ws_progress',
])
/** 非破坏性、非外部开放副作用的本地 UI 工具（widget 渲染、向用户提问）：同样免前置审批卡，直接展示交互界面。 */
const MCP_LOCAL_UI_TOOLS = new Set(['show_widget', 'ask_choice'])

export function listInternalMcpToolSpecs(): Array<{ name: string; description: string; inputSchema: Cfg; annotations?: Cfg }> {
  const out: Array<{ name: string; description: string; inputSchema: Cfg; annotations?: Cfg }> = []
  for (const name of CODEX_MCP_TOOL_CANDIDATES) {
    const spec = fullToolSpec(name)
    if (!spec?.function) continue
    const annotations = MCP_READ_ONLY_TOOLS.has(name)
      ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      : MCP_LOCAL_UI_TOOLS.has(name)
        ? { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
        : { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    out.push({
      name,
      description: str(spec.function.description || name),
      inputSchema: cleanInputSchema(spec.function.parameters),
      annotations,
    })
  }
  return out
}

/** 从 data URL（或裸 base64 结构）提取 MCP ImageContent 字段。 */
function toMcpImageBlock(urlRaw: unknown): Cfg | null {
  const url = str(urlRaw).trim()
  if (!url) return null
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/i.exec(url)
  if (m && m[1] && m[2]) return { type: 'image', data: m[2], mimeType: m[1].toLowerCase() }
  return null
}

function lastUserTextFromBody(body: Cfg): string {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role !== 'user') continue
    const c = msgs[i].content
    if (typeof c === 'string') return c
    if (Array.isArray(c)) return c.map((p) => str(p?.text || '')).join(' ')
  }
  return ''
}

/** 执行一个经白名单放行的内置 MCP 工具，复用项目原工具/交互处理器。 */
export async function executeInternalMcpTool(
  name: string,
  rawArgs: unknown,
  deps: CodexInternalMcpDeps,
  meta: Cfg,
): Promise<{ content: Cfg[]; structuredContent?: Cfg; isError?: boolean }> {
  const specs = listInternalMcpToolSpecs()
  const allowed = specs.find((s) => s.name === name)
  if (!allowed) {
    return {
      content: [{ type: 'text', text: `未知或不允许通过 Codex MCP 调用的工具：${name}` }],
      isError: true,
    }
  }

  const args: Cfg = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...(rawArgs as Cfg) } : {}
  const binding = deps.resolveTask(meta)
  const cfgNow = loadConfig(deps.store)

  // 权限档位总闸（plan 只读模式拦截写工具等；此处工具集均为只读或 UI 交互，仍严格过一遍统一策略）
  const perm = allows(cfgNow, name)
  if (!perm.ok) {
    return { content: [{ type: 'text', text: perm.reason || '当前权限档位不允许执行该工具' }], isError: true }
  }

  const convId = str(binding?.convId || args.conv_id).trim()
  const wsId = str(binding?.body?.ws_id || args.ws_id).trim()
  delete args.conv_id
  delete args.ws_id

  // 复用同一 BridgeTask 的 readState（使 rereadGuard 在同一任务内正常计数），模块内 Map 不污染 SessionStore
  const readStateKey = binding?.taskId || '__mcp_stateless__'
  if (!mcpReadStates.has(readStateKey)) {
    if (mcpReadStates.size > 256) mcpReadStates.delete(mcpReadStates.keys().next().value as string)
    mcpReadStates.set(readStateKey, {})
  }
  const readState = mcpReadStates.get(readStateKey)!

  const isCancelled = () => !!binding?.isCancelled()
  const emit = (ev: Cfg) => {
    if (binding && !isCancelled()) binding.emit(ev)
  }
  const bodyForTool: Cfg = {
    ...(binding?.body || {}),
    conv_id: convId,
    ws_id: wsId,
    cancelled: isCancelled(),
  }
  const toolCtx: ToolCtx = {
    store: deps.sessions,
    cfgStore: deps.store,
    body: bodyForTool,
    readState,
    isCancelled,
  }

  let result: Cfg
  try {
    if (isCancelled()) {
      result = { ok: false, summary: '任务已取消', for_model: '用户已停止当前任务，本次工具调用未执行。', quiet: true }
    } else if (name === 'ask_choice') {
      // Codex 工具调用是同步等待结果的，不使用后台异步续跑（background 强制 false）
      result = await handleAskChoice({ ...args, background: false }, convId, emit, toolCtx)
    } else if (name === 'ws_browser') {
      result = await handleBrowserTool(args, convId, emit, { wsId, cfgStore: deps.store })
    } else if (name === 'ws_progress') {
      const message = str(args.message).trim().slice(0, 4000)
      const title = str(args.title).trim().slice(0, 80)
      if (!message) {
        result = { ok: false, summary: '进展为空', for_model: 'ws_progress 需要 message 参数。' }
      } else {
        emit({ progress: { id: `mcp_${randomBytes(4).toString('hex')}`, title, message, ts: Date.now() } })
        result = { ok: true, summary: title || message.slice(0, 40), for_model: `进展已展示给用户：${title || message.slice(0, 40)}。继续当前任务。` }
      }
    } else {
      result = await runTool(name, args, toolCtx)
    }
  } catch (e: any) {
    result = { ok: false, summary: '工具执行异常', for_model: `工具 ${name} 执行出错：${str(e?.message || e).slice(0, 500)}` }
  }

  if (!result || typeof result !== 'object') result = { ok: true, for_model: str(result) }

  // show_widget 与旧引擎一致：用户没明确要求可视化时拦截卡片，只回文字（wantsVisual 规则复用 chatContext）
  if (name === 'show_widget' && result.widget) {
    const userText = lastUserTextFromBody(bodyForTool)
    if (!wantsVisual(userText)) {
      result = { summary: '用户没要图，卡片已拦截', for_model: '用户这次没有明确要求可视化，不要用 show_widget；直接用文字把答案讲清楚。', ok: false }
    }
  }

  // 透传旧前端所有富交互事件（与 chat.ts 4112-4119 行完全一致的字段）
  if (result.preview) emit({ preview: result.preview })
  if (result.todo) emit({ todo: result.todo })
  if (result.widget) emit({ widget: result.widget })
  if (result.plan) emit({ plan: result.plan })
  if (result.media) emit({ media: result.media })
  if (result.browser) emit({ browser: result.browser })

  const textRaw = str(result.for_model || result.summary || '').trim() || JSON.stringify(result).slice(0, 8000)
  const text = textRaw.length > 16_000 ? textRaw.slice(0, 16_000) + '\n…（结果过长已截断）' : textRaw
  const content: Cfg[] = [{ type: 'text', text }]

  // 工具返回的图片（如 ws_read_media / ws_browser 截图）以标准 MCP ImageContent 回传，Codex 原生转成模型 input_image
  if (Array.isArray(result.model_images)) {
    let imgCount = 0
    for (const img of result.model_images) {
      const block = toMcpImageBlock(img?.url || img?.dataUrl || img)
      if (block && imgCount < 4) { content.push(block); imgCount++ }
    }
  }

  return {
    content,
    // Codex 0.180 MCP 适配层对带 structuredContent 的结果优先把 structuredContent 序列化给模型（丢弃 content 文本），
    // 若这里只放短 summary，模型会只看到 {"ok":false,"summary":"浏览器 eval"} 而看不到动作错误与排障建议（实测因此弃用 ws_browser）。
    // 因此把完整文本同步写进 for_model 字段；UI 侧 legacyRustBridge 只读 summary 不受影响。
    structuredContent: { ok: result.ok !== false, summary: str(result.summary || '').slice(0, 200), for_model: text },
    isError: result.ok === false,
  }
}

function rpcOk(id: unknown, result: unknown): Cfg {
  return { jsonrpc: '2.0', id: id ?? null, result }
}

function rpcErr(id: unknown, code: number, message: string): Cfg {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

function isNotification(msg: Cfg): boolean {
  return !Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === undefined || msg.id === null
}

/** 在 Hono app 上注册 /internal/codex/mcp 端点（唯一路径用 app.use 挂载，不触发路由重复注册契约检查）。 */
export function registerCodexInternalMcp(app: Hono, deps: CodexInternalMcpDeps): void {
  app.use('/internal/codex/mcp', async (c, next) => {
    if (c.req.path !== '/internal/codex/mcp') return next()
    if (!authOk(deps, c)) {
      return c.json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null }, 401)
    }

    const method = c.req.method.toUpperCase()
    c.header('Mcp-Session-Id', 'aivoice-internal-stateless')
    if (method === 'GET') {
      // MCP Streamable HTTP 规范：不支持服务端主动推送 GET SSE 流时返回 405（Codex rmcp 客户端标准支持）
      return c.text('Method Not Allowed: stateless MCP server', 405)
    }
    if (method === 'DELETE') return c.json({ ok: true })
    if (method !== 'POST') return c.text('Method Not Allowed', 405)

    let parsed: unknown
    try { parsed = await c.req.json() } catch { return c.json(rpcErr(null, -32700, 'Parse error'), 400) }

    const handleOne = async (msg: Cfg): Promise<Cfg | null> => {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return rpcErr(null, -32600, 'Invalid Request')
      const m = str(msg.method)
      if (!m) return rpcErr(msg.id, -32600, 'Missing method')

      // 通知（无 id 或以 notifications/ 开头）：无需响应体
      if (isNotification(msg) || m.startsWith('notifications/')) return null

      if (m === 'initialize') {
        const pv = str(msg.params?.protocolVersion).trim() || '2025-06-18'
        return rpcOk(msg.id, {
          protocolVersion: pv,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: AIVOICE_INTERNAL_MCP_NAME, version: '1.0.0' },
          instructions: 'AIVoice 扩展工具集：资料库检索(search_knowledge)、记忆保存(save_memory)、可视化卡片(show_widget)、向用户提问(ask_choice)、进度播报(ws_progress)、网页预览与浏览器自检(ws_preview/ws_browser)、联网搜索与实用查询工具。',
        })
      }
      if (m === 'ping') return rpcOk(msg.id, {})
      if (m === 'tools/list') return rpcOk(msg.id, { tools: listInternalMcpToolSpecs() })
      if (m === 'tools/call') {
        const toolName = str(msg.params?.name).trim()
        if (!toolName) return rpcErr(msg.id, -32602, 'tools/call 缺少 params.name')
        const meta = (msg.params?._meta && typeof msg.params._meta === 'object' ? msg.params._meta : {}) as Cfg
        const result = await executeInternalMcpTool(toolName, msg.params?.arguments, deps, meta)
        return rpcOk(msg.id, result)
      }
      if (m === 'resources/list') return rpcOk(msg.id, { resources: [] })
      if (m === 'resources/templates/list') return rpcOk(msg.id, { resourceTemplates: [] })
      if (m === 'prompts/list') return rpcOk(msg.id, { prompts: [] })
      return rpcErr(msg.id, -32601, `Method not found: ${m}`)
    }

    if (Array.isArray(parsed)) {
      if (!parsed.length) return c.json(rpcErr(null, -32600, 'Empty batch'), 400)
      const settled = await Promise.all(parsed.map((x) => handleOne(x as Cfg)))
      const replies = settled.filter((x): x is Cfg => x !== null)
      if (!replies.length) return c.body(null, 202)
      return c.json(replies)
    }

    const single = await handleOne(parsed as Cfg)
    if (!single) return c.body(null, 202)
    return c.json(single)
  })
}
