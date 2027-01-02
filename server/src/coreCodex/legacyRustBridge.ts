// Codex Rust 内核（官方 app-server）⇄ 现有 /api/chat/* HTTP/SSE 契约适配器。
// 设计红线（保证现有功能零损坏）：
//   1. 本模块的路由注册在 chat.ts registerChatRoutes 之前，利用 Hono 多处理器 next() 链工作：
//      只要 resolveAgentEngine 判定为 'legacy'（默认），一律 `return next()` 原样落回旧路由处理器，旧代码路径完全不变。
//   2. 即使显式开启 codex-rs，若官方 codex 二进制缺失、子进程拉起或 initialize 失败，在开始发送任何 SSE 帧之前
//      自动 return next() 回落 legacy 引擎——用户聊天永远不会因 Rust 侧车未就绪而卡死。
//   3. 一旦进入 Codex 任务，若 app-server 进程中途崩溃退出，立即给该任务推送 { error } 并置 done=true 发 [DONE]，前端绝不无限转圈。
//   4. 工具卡片映射：item/started 发 status:'running'（只改前端运行态行），item/completed 发完成状态（前端时间线恰好追加一行）；
//      正文 delta 按 itemId 去重，若已流过 delta 则 item/completed 不重复补发整段 text。

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stream } from 'hono/streaming'
import type { Hono, Context, Next } from 'hono'
import { loadConfig, type Cfg, type ConfigStore } from '../config.js'
import { resolveThinking } from '../llm.js'
import type { SessionStore } from '../store.js'
import { isCardResolved, waitConfirm, sessionApproved } from '../tools.js'
import { handleAskChoice } from '../lib/agent/chatToolHandlers.js'
import { CodexAppServerClient, findCodexBinary, type ServerRequestResponder } from './appServerClient.js'
import { resolveAgentEngine } from './engineSwitch.js'
import { writeCodexModelCatalog } from './modelCatalog.js'
import { appendCodexTraceEvent, bindCodexTraceResolver } from './responsesGateway.js'
import { AIVOICE_INTERNAL_MCP_NAME, AIVOICE_MCP_TOKEN_ENV, type McpTaskBinding } from './internalMcp.js'

interface BridgeTask {
  id: string
  convId: string
  threadId: string
  turnId: string
  model: string
  events: Cfg[]
  subs: Set<{ notify: () => void }>
  done: boolean
  cancelled: boolean
  created: number
  startedAt: number
  usage: { input: number; output: number; cached: number; reasoning: number }
  outputSeen: Set<string>
  itemOutBuf: Map<string, string>
  /** 可选：itemId → 本进程观测到的开始时间戳（用于 trace 事件计算非命令类条目的耗时） */
  itemStartAt?: Map<string, number>
  cancelHooks: Array<() => void>
  body: Cfg
}

interface ConvThreadEntry {
  threadId: string
  seenClientUsers: number
  model: string
  lastSentUserText: string
  /** 进程重启后从磁盘映射恢复的 thread：首次发送前必须先 thread/resume 挂载原生 Rollout 历史 */
  needsResume?: boolean
}

export interface CodexLegacyBridgeDeps {
  store: ConfigStore
  sessions: SessionStore
  dataDir: string
  getCodexGatewayInfo: () => { baseUrl: string; token: string }
  /** 测试可注入自定义 CodexAppServerClient 工厂（默认真实拉起官方 codex.exe） */
  createClient?: (opts: ConstructorParameters<typeof CodexAppServerClient>[0]) => CodexAppServerClient
  binaryPath?: string
  /** 内置 MCP 端点的内存随机 Bearer token（每次启动生成，仅经环境变量传给 Codex 进程） */
  mcpInternalToken?: string
}

function sse(obj: Cfg): string {
  return `data: ${JSON.stringify(obj)}\n\n`
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v)
}

function contentText(c: unknown): string {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.map((p) => (typeof p === 'string' ? p : str(p?.text || ''))).filter(Boolean).join('\n')
}

function messageImages(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const urls: string[] = []
  for (const p of content) {
    if (!p || typeof p !== 'object') continue
    const u = str(p.image_url?.url || p.image_url || p.url || '')
    if (u) urls.push(u)
  }
  return urls
}

function lastUserInfo(messages: unknown): { text: string; images: string[]; users: Array<{ text: string; images: string[] }> } {
  const list = Array.isArray(messages) ? messages : []
  const users: Array<{ text: string; images: string[] }> = []
  for (const m of list) {
    if (m && typeof m === 'object' && (m as Cfg).role === 'user') {
      users.push({ text: contentText((m as Cfg).content), images: messageImages((m as Cfg).content) })
    }
  }
  const last = users[users.length - 1] || { text: '', images: [] }
  return { text: last.text, images: last.images, users }
}

function buildUserInput(text: string, images: string[]): Cfg[] {
  const out: Cfg[] = []
  if (text.trim()) out.push({ type: 'text', text, text_elements: [] })
  for (const url of images) {
    if (url) out.push({ type: 'image', url })
  }
  if (!out.length) out.push({ type: 'text', text: text || '继续', text_elements: [] })
  return out
}

function diffStats(diffText: string): { added: number; removed: number; lines: string[] } | undefined {
  if (!diffText) return undefined
  const all = diffText.replace(/\r\n/g, '\n').split('\n').filter((l) => l.length > 0)
  let added = 0, removed = 0
  for (const l of all) {
    if (l.startsWith('+') && !l.startsWith('+++')) added++
    else if (l.startsWith('-') && !l.startsWith('---')) removed++
  }
  return { added, removed, lines: all.slice(0, 600) }
}

function itemToLegacyTool(item: Cfg, forceRunning?: boolean): Cfg | null {
  if (!item || typeof item !== 'object') return null
  const type = str(item.type)
  const running = forceRunning === true || item.status === 'inProgress'
  if (type === 'commandExecution') {
    const cmd = str(item.command).trim()
    const shortCmd = cmd.length > 140 ? cmd.slice(0, 137) + '…' : cmd
    const ok = !running && item.status === 'completed'
    const out = str(item.aggregatedOutput || '')
    return {
      id: str(item.id),
      name: 'ws_run_command',
      label: running ? `执行命令 › ${shortCmd}` : `命令 › ${shortCmd}`,
      summary: shortCmd || '执行命令',
      status: running ? 'running' : 'done',
      ok: running ? true : ok,
      cmd,
      output: out.length > 24000 ? out.slice(-24000) : out,
      exit: item.exitCode == null ? undefined : Number(item.exitCode),
      secs: item.durationMs ? Number(item.durationMs) / 1000 : undefined,
    }
  }
  if (type === 'fileChange') {
    const changes: Cfg[] = Array.isArray(item.changes) ? item.changes : []
    const paths = changes.map((c) => str(c.path)).filter(Boolean)
    const first = paths[0] || '工作区文件'
    const label = `工作区 › 修改 ${first}`
    const added = changes.reduce((n, c) => n + (diffStats(str(c.diff))?.added || 0), 0)
    const removed = changes.reduce((n, c) => n + (diffStats(str(c.diff))?.removed || 0), 0)
    const firstDiff = diffStats(str(changes[0]?.diff))
    return {
      id: str(item.id),
      name: 'apply_patch',
      label,
      summary: `${paths.length > 1 ? `修改 ${paths.length} 个文件（含 ${first}）` : `修改 ${first}`}${running ? '' : ` (+${added} -${removed})`}`,
      status: running ? 'running' : 'done',
      ok: running ? true : item.status !== 'failed' && item.status !== 'declined',
      detail: paths.join('\n'),
      diff: firstDiff ? { added, removed, lines: firstDiff.lines } : undefined,
    }
  }
  if (type === 'contextCompaction' || type === 'compaction') {
    return {
      id: str(item.id),
      name: 'ws_progress',
      label: running ? '上下文 › 正在压缩历史…' : '上下文 › 历史压缩已完成',
      summary: running ? 'Codex 正在压缩历史上下文…' : '上下文压缩完成（Codex 原生上下文已精简）',
      status: running ? 'running' : 'done',
      ok: true,
      detail: 'Codex 内核上下文自动精简：早期对话已折叠为摘要，前端展示记录保持完整。',
    }
  }
  if (type === 'mcpToolCall') {
    const nm = str(item.tool || 'mcp_tool')
    const srv = str(item.server || '')
    const isInternal = srv === AIVOICE_INTERNAL_MCP_NAME
    const INTERNAL_LABELS: Record<string, string> = {
      search_knowledge: '资料库检索', save_memory: '保存记忆', show_widget: '可视化卡片', ask_choice: '询问用户',
      ws_progress: '进展播报', ws_preview: '预览页面', ws_browser: '浏览器自检', ws_read_media: '读取媒体',
      agent_search: '联网搜索', web_search: '联网搜索', read_url: '读取网页', current_time: '查询时间',
      calculator: '计算', weather: '天气查询', unit_convert: '单位换算', translate: '翻译',
      market: '行情查询', ip_lookup: 'IP 查询', whois: 'Whois 查询', qrcode: '生成二维码',
    }
    const baseLabel = isInternal ? (INTERNAL_LABELS[nm] || nm) : (srv ? `${srv} › ${nm}` : nm)
    const structSummary = str(item.result?.structuredContent?.summary || '').trim()
    const resContent = Array.isArray(item.result?.content) ? item.result.content : []
    const resText = resContent.filter((x: Cfg) => x?.type === 'text').map((x: Cfg) => str(x.text)).join('\n').slice(0, 1500)
    const argText = typeof item.arguments === 'object' && item.arguments !== null ? JSON.stringify(item.arguments).slice(0, 400) : str(item.arguments).slice(0, 400)
    const detail = [argText && argText !== '{}' ? `参数：${argText}` : '', !running && resText ? `结果：${resText}` : ''].filter(Boolean).join('\n')
    return {
      id: str(item.id),
      name: nm === 'cu_desktop' ? 'cu_desktop' : nm,
      label: structSummary ? `${baseLabel} · ${structSummary.slice(0, 40)}` : baseLabel,
      summary: structSummary || baseLabel,
      status: running ? 'running' : 'done',
      ok: running ? true : (item.status === 'completed' && !item.error && item.result?.isError !== true),
      detail,
    }
  }
  if (type === 'plan') {
    return {
      id: str(item.id),
      name: 'ws_plan',
      label: '更新计划',
      summary: '更新执行计划',
      status: running ? 'running' : 'done',
      ok: true,
      detail: str(item.text).slice(0, 2000),
    }
  }
  if (type === 'contextCompaction' && !running) {
    return { id: str(item.id), name: 'ws_compact', label: '上下文压缩', summary: '上下文已自动压缩整理', status: 'done', ok: true }
  }
  return null
}

export class CodexLegacyBridge {
  private deps: CodexLegacyBridgeDeps
  private client: CodexAppServerClient | null = null
  private clientInit: Promise<CodexAppServerClient> | null = null
  private tasks = new Map<string, BridgeTask>()
  private taskByThread = new Map<string, BridgeTask>()
  private activeTaskByConv = new Map<string, BridgeTask>()
  private convThreads = new Map<string, ConvThreadEntry>()
  /** 跨进程重启持久化的 conv_id -> threadId 映射（存于 <dataDir>/codex_thread_map.json，配合官方 Rollout JSONL thread/resume 恢复完整上下文） */
  private persistedThreads = new Map<string, string>()
  private compactingThreads = new Set<string>()
  private threadToConv = new Map<string, string>()
  /** thread_id → 最近观测到的 codex turn_id（含 turn/completed 与后台 compact 轮次通知），供网关溯源反查兜底 */
  private lastTurnIdByThread = new Map<string, string>()
  private lastUsedByConv = new Map<string, number>()

  constructor(deps: CodexLegacyBridgeDeps) {
    this.deps = deps
    this.loadPersistedThreads()
    // 供 Responses 网关按 prompt_cache_key（= codex thread_id）反查 AIVoice conv_id 与当前活跃 turn_id/task_id
    bindCodexTraceResolver((threadId: string) => {
      const convId = this.threadToConv.get(threadId) || ''
      const task = this.taskByThread.get(threadId)
      return {
        convId,
        turnId: (task && str(task.turnId)) || this.lastTurnIdByThread.get(threadId) || '',
        taskId: task && !task.done ? task.id : '',
      }
    })
  }

  private threadMapFile(): string {
    return join(this.deps.dataDir, 'codex_thread_map.json')
  }

  private loadPersistedThreads(): void {
    try {
      const f = this.threadMapFile()
      if (!existsSync(f)) return
      const parsed = JSON.parse(readFileSync(f, 'utf8'))
      const obj = parsed && typeof parsed === 'object' ? (parsed.threads || parsed) : {}
      if (!obj || typeof obj !== 'object') return
      for (const [k, v] of Object.entries(obj)) {
        const tid = typeof v === 'string' ? v : str((v as Cfg)?.threadId || '')
        if (k && tid) this.persistedThreads.set(String(k), tid)
      }
    } catch { /* 文件损坏时忽略，不影响新会话 */ }
  }

  private savePersistedThreads(): void {
    try {
      if (!this.deps.dataDir) return
      mkdirSync(this.deps.dataDir, { recursive: true })
      const obj: Cfg = {}
      for (const [k, v] of this.persistedThreads) obj[k] = { threadId: v, updatedAt: Date.now() }
      const f = this.threadMapFile()
      const tmp = `${f}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, threads: obj }, null, 2), 'utf8')
      renameSync(tmp, f)
    } catch { /* 持久化失败不影响本轮聊天 */ }
  }

  private rememberThreadMapping(convId: string, threadId: string): void {
    if (!convId || !threadId) return
    this.persistedThreads.set(convId, threadId)
    this.savePersistedThreads()
  }

  /**
   * 手动压缩（/api/chat/compact）时后台同步触发 Codex 原生压缩：
   * HTTP 响应仍由旧压缩逻辑原样产出（保证前端 digest/cutCount 裁剪与撤销契约 100% 不变），
   * Codex 内部 thread 历史则由原生 thread/compact/start 压缩，避免两边上下文分叉。
   */
  triggerBackgroundCompact(convId: string): void {
    const id = str(convId || '').trim()
    if (!id) return
    const threadId = this.convThreads.get(id)?.threadId || this.persistedThreads.get(id) || ''
    if (!threadId || this.compactingThreads.has(threadId)) return
    this.compactingThreads.add(threadId)
    this.ensureClient()
      .then(async (client) => {
        const t = this.convThreads.get(id)
        if (!this.taskByThread.has(threadId)) {
          try {
            const cfg = loadConfig(this.deps.store)
            const pol = this.policyFor({}, cfg)
            await client.request('thread/resume', {
              threadId,
              modelProvider: 'aivoice-local',
              approvalPolicy: pol.approvalPolicy,
              sandbox: pol.sandbox,
              excludeTurns: true,
            }, 30_000)
          } catch { /* 若 resume 失败仍尝试 compact，失败静默忽略 */ }
        }
        void t
        await client.request('thread/compact/start', { threadId }, 180_000)
      })
      .catch(() => { /* 原生压缩失败不影响 HTTP 旧压缩结果 */ })
      .finally(() => { this.compactingThreads.delete(threadId) })
  }

  private bindingForTask(t: BridgeTask): McpTaskBinding {
    return {
      taskId: t.id,
      convId: t.convId,
      threadId: t.threadId,
      body: t.body,
      isCancelled: () => t.cancelled || t.done,
      emit: (ev: Cfg) => {
        if (!t.done) { this.pushEvent(t, ev); this.notifyTask(t) }
      },
    }
  }

  /** 供内置 MCP 服务定位发起工具调用的 BridgeTask：优先 _meta 中的 threadId，其次最近活跃任务（状态无关的只读工具总能执行）。 */
  resolveMcpTask(meta: Cfg = {}): McpTaskBinding | undefined {
    const candidates: string[] = []
    const scan = (v: unknown, depth: number) => {
      if (typeof v === 'string' && v.trim()) candidates.push(v.trim())
      else if (v && typeof v === 'object' && depth < 2) for (const x of Object.values(v as Cfg)) scan(x, depth + 1)
    }
    scan(meta, 0)
    for (const c of candidates) {
      const t = this.taskByThread.get(c)
      if (t && !t.done) return this.bindingForTask(t)
    }
    let best: BridgeTask | undefined
    for (const t of this.tasks.values()) {
      if (t.done) continue
      if (!best || t.startedAt >= best.startedAt) best = t
    }
    return best ? this.bindingForTask(best) : undefined
  }

  hasTask(taskId: string): boolean {
    return !!this.getTask(taskId)
  }

  getTask(taskId: string): BridgeTask | undefined {
    const t = this.tasks.get(taskId)
    if (!t) return undefined
    this.sweepOldTasks()
    return this.tasks.get(taskId)
  }

  hasActiveConv(convId: string): boolean {
    const t = this.activeTaskByConv.get(convId)
    return !!t && !t.done
  }

  cancelByQuery(taskId: string, convId: string): number {
    let n = 0
    for (const task of this.tasks.values()) {
      if (task.done) continue
      if ((taskId && task.id === taskId) || (convId && task.convId === convId)) {
        this.cancelTask(task)
        n++
      }
    }
    return n
  }

  cancelConvs(convIds: string[]): number {
    if (!convIds.length) return 0
    const set = new Set(convIds.map(String))
    let n = 0
    for (const task of this.tasks.values()) {
      if (!task.done && set.has(task.convId)) { this.cancelTask(task); n++ }
    }
    let mapChanged = false
    for (const id of set) {
      const entry = this.convThreads.get(id)
      const tid = entry?.threadId || this.persistedThreads.get(id) || ''
      if (entry) { this.convThreads.delete(id); mapChanged = true }
      if (this.persistedThreads.delete(id)) mapChanged = true
      if (tid) {
        this.threadToConv.delete(tid)
        // 释放 Codex 侧内存中的线程（不物理删除用户 rollout 文件）
        try { if (this.client && this.client.isRunning()) void this.client.request('thread/unsubscribe', { threadId: tid }, 10_000).catch(() => {}) } catch { /* ignore */ }
      }
    }
    if (mapChanged) this.savePersistedThreads()
    return n
  }

  private cancelTask(task: BridgeTask) {
    if (task.done || task.cancelled) return
    task.cancelled = true
    for (const fn of task.cancelHooks) { try { fn() } catch { /* ignore */ } }
    task.cancelHooks = []
    if (this.client && task.turnId && task.threadId) {
      this.client.request('turn/interrupt', { threadId: task.threadId, turnId: task.turnId }, 10_000).catch(() => {
        this.finishStopped(task)
      })
      // 兜底：即使中断 RPC 或 turn/completed 丢失，3s 后也保证前端流收尾
      const timer = setTimeout(() => { if (!task.done) this.finishStopped(task) }, 3_000)
      timer.unref?.()
    } else {
      this.finishStopped(task)
    }
  }

  private finishStopped(task: BridgeTask) {
    if (task.done) return
    this.pushEvent(task, { status: 'stopped', summary: '已停止' })
    task.done = true
    this.notifyTask(task)
  }

  private failTask(task: BridgeTask, message: string) {
    if (task.done) return
    // 顶层 error（不带 status 字段）是前端约定的致命错误终止帧
    this.pushEvent(task, { error: String(message || 'Codex 任务异常').slice(0, 500) })
    task.done = true
    this.notifyTask(task)
  }

  private pushEvent(task: BridgeTask, ev: Cfg) {
    task.events.push(ev)
  }

  private notifyTask(task: BridgeTask) {
    for (const s of task.subs) { try { s.notify() } catch { /* ignore */ } }
  }

  private sweepOldTasks() {
    const now = Date.now()
    for (const [id, t] of this.tasks) {
      if (t.done && now - t.created > 2 * 3600_000) {
        this.tasks.delete(id)
        if (this.taskByThread.get(t.threadId) === t) this.taskByThread.delete(t.threadId)
      }
    }
  }

  async ensureClient(): Promise<CodexAppServerClient> {
    if (this.client && this.client.isRunning()) return this.client
    if (this.clientInit) return this.clientInit
    const bin = this.deps.createClient ? (this.deps.binaryPath || '') : findCodexBinary(this.deps.binaryPath || process.env.AIVOICE_CODEX_BIN || '', { dataDir: this.deps.dataDir })
    if (!bin && !this.deps.createClient) throw new Error('未找到官方 codex 二进制（可设置 AIVOICE_CODEX_BIN 指向官方 codex.exe）')

    this.clientInit = (async () => {
      const cfg = loadConfig(this.deps.store)
      const model = String(cfg.active?.model || cfg.model || '').trim()
      const gw = this.deps.getCodexGatewayInfo()
      const codexHome = join(this.deps.dataDir, 'codex_home')
      mkdirSync(codexHome, { recursive: true })
      writeCodexConfigToml(codexHome, gw.baseUrl, model, { mcpToken: this.deps.mcpInternalToken, store: this.deps.store })

      const create = this.deps.createClient || ((o) => new CodexAppServerClient(o))
      const client = create({
        binaryPath: bin,
        codexHome,
        cwd: codexHome,
        env: {
          AIVOICE_CODEX_GW_KEY: gw.token,
          ...(this.deps.mcpInternalToken ? { [AIVOICE_MCP_TOKEN_ENV]: this.deps.mcpInternalToken } : {}),
        },
        onNotification: (method, params) => this.onNotification(method, params),
        onServerRequest: (method, params, responder) => this.onServerRequest(method, params, responder),
        onExit: (code) => this.onClientExit(code),
      })
      try {
        await client.start()
      } catch (e) {
        await client.close().catch(() => {})
        throw e
      }
      this.client = client
      return client
    })()
    try {
      return await this.clientInit
    } finally {
      this.clientInit = null
    }
  }

  private writeConfigForCurrentGateway(extraModel = ''): void {
    try {
      const cfg = loadConfig(this.deps.store)
      const model = String(extraModel || cfg.active?.model || cfg.model || '').trim()
      const gw = this.deps.getCodexGatewayInfo()
      writeCodexConfigToml(join(this.deps.dataDir, 'codex_home'), gw.baseUrl, model, { mcpToken: this.deps.mcpInternalToken, store: this.deps.store })
    } catch { /* ignore */ }
  }

  private onClientExit(code: number | null) {
    this.client = null
    for (const t of this.tasks.values()) {
      if (!t.done) this.failTask(t, `Codex 内核进程意外退出 (code=${code})，可重试；本次任务已安全终止。`)
    }
    this.convThreads.clear()
    this.threadToConv.clear()
    this.lastTurnIdByThread.clear()
  }

  private onNotification(method: string, params: Cfg) {
    const nThreadId = str(params.threadId || params.thread?.id || '')
    const nTurnId = str(params.turnId || params.turn?.id || '')
    if (nThreadId && nTurnId) this.lastTurnIdByThread.set(nThreadId, nTurnId)
    if (method === 'item/agentMessage/delta') {
      const task = this.taskByThread.get(str(params.threadId))
      if (task && !task.done) {
        const delta = str(params.delta)
        if (delta) {
          task.outputSeen.add(str(params.itemId))
          this.pushEvent(task, { delta })
          this.notifyTask(task)
        }
      }
      return
    }
    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const task = this.taskByThread.get(str(params.threadId))
      if (task && !task.done) {
        const delta = str(params.delta)
        if (delta) { this.pushEvent(task, { reasoning: delta }); this.notifyTask(task) }
      }
      return
    }
    if (method === 'item/commandExecution/outputDelta') {
      const task = this.taskByThread.get(str(params.threadId))
      if (task) {
        const id = str(params.itemId)
        task.itemOutBuf.set(id, (task.itemOutBuf.get(id) || '') + str(params.delta))
      }
      return
    }
    if (method === 'item/started') {
      const task = this.taskByThread.get(str(params.threadId))
      if (task && !task.done) {
        const it = params.item || {}
        const iid = str(it.id)
        if (iid) {
          if (!task.itemStartAt) task.itemStartAt = new Map()
          if (!task.itemStartAt.has(iid)) task.itemStartAt.set(iid, Date.now())
        }
        const t = itemToLegacyTool(params.item, true)
        if (t) {
          this.pushEvent(task, { tool: t })
          this.notifyTask(task)
          appendCodexTraceEvent({
            type: 'tool_start',
            convId: task.convId, threadId: task.threadId, turnId: str(task.turnId || params.turnId || ''), taskId: task.id,
            itemId: iid, toolType: str(it.type), toolName: str(t.name || ''), summary: str(t.summary || t.label || '').slice(0, 200),
          })
        }
      }
      return
    }
    if (method === 'item/completed') {
      const task = this.taskByThread.get(str(params.threadId))
      if (!task || task.done) return
      const item = params.item || {}
      if (item.type === 'reasoning') {
        const id = str(item.id)
        const sumArr = Array.isArray(item.summary) ? item.summary : []
        const chars = sumArr.map((s: any) => typeof s === 'string' ? s : str(s?.text || '')).join('').length
        const stAt = task.itemStartAt?.get(id) || Date.now()
        appendCodexTraceEvent({
          type: 'reasoning_item',
          convId: task.convId, threadId: task.threadId, turnId: str(task.turnId || params.turnId || ''), taskId: task.id,
          itemId: id, chars, durationMs: Math.max(0, Date.now() - stAt),
        })
        return
      }
      if (item.type === 'agentMessage') {
        const id = str(item.id)
        const text = str(item.text)
        // 仅在未通过流式 delta 发过该 item 正文时补发，杜绝正文重复两遍
        if (text && !task.outputSeen.has(id)) {
          task.outputSeen.add(id)
          this.pushEvent(task, { delta: text })
          this.notifyTask(task)
        }
        return
      }
      if (item.type === 'commandExecution' && !item.aggregatedOutput) {
        const buffered = task.itemOutBuf.get(str(item.id))
        if (buffered) item.aggregatedOutput = buffered
      }
      const t = itemToLegacyTool(item, false)
      if (t) {
        this.pushEvent(task, { tool: t })
        this.notifyTask(task)
        const id = str(item.id)
        const dur = Number(item.durationMs) || Math.max(0, Date.now() - (task.itemStartAt?.get(id) || Date.now()))
        appendCodexTraceEvent({
          type: 'tool_end',
          convId: task.convId, threadId: task.threadId, turnId: str(task.turnId || params.turnId || ''), taskId: task.id,
          itemId: id, toolType: str(item.type), toolName: str(t.name || ''), status: str(item.status), ok: t.ok !== false,
          durationMs: Math.round(dur),
          ...(item.exitCode != null ? { exitCode: Number(item.exitCode) } : {}),
        })
      }
      return
    }
    if (method === 'turn/plan/updated') {
      const task = this.taskByThread.get(str(params.threadId))
      if (task && !task.done) {
        const steps = Array.isArray(params.plan) ? params.plan : []
        const todo = steps
          .map((p: Cfg) => ({ text: str(p?.step || '').trim(), done: str(p?.status) === 'completed' }))
          .filter((p: Cfg) => p.text)
          .slice(0, 30)
        if (todo.length) { this.pushEvent(task, { todo }); this.notifyTask(task) }
      }
      return
    }
    if (method === 'thread/tokenUsage/updated') {
      const task = this.taskByThread.get(str(params.threadId))
      if (task && !task.done) {
        const last = params.tokenUsage?.last || {}
        const input = Number(last.inputTokens) || 0
        const output = Number(last.outputTokens) || 0
        const cached = Number(last.cachedInputTokens) || 0
        const reasoning = Number(last.reasoningOutputTokens) || 0
        if (input || output) {
          task.usage = { input, output, cached, reasoning }
          this.pushEvent(task, { status: 'context_usage', prompt: input, exact: true })
          this.notifyTask(task)
        }
      }
      return
    }
    if (method === 'turn/completed') {
      const turn = params.turn || {}
      const task = this.taskByThread.get(str(params.threadId))
      if (!task || task.done) return
      const tid = str(turn.id)
      if (task.turnId && tid && task.turnId !== tid) return // 非本轮（如历史残留 turn 收尾）忽略
      if (!task.turnId && tid) task.turnId = tid
      const status = str(turn.status)
      const cfg = loadConfig(this.deps.store)
      appendCodexTraceEvent({
        type: 'turn_end',
        convId: task.convId, threadId: task.threadId, turnId: task.turnId || tid, taskId: task.id,
        status: task.cancelled || status === 'interrupted' ? 'interrupted' : status,
        totalMs: Math.max(0, Date.now() - task.startedAt),
        inputTokens: task.usage.input, outputTokens: task.usage.output, cachedTokens: task.usage.cached,
        ...(turn.error ? { error: (typeof turn.error === 'string' ? turn.error : str(turn.error.message || JSON.stringify(turn.error))).slice(0, 300) } : {}),
      })
      this.pushEvent(task, {
        usage: {
          model: task.model || String(cfg.model || ''),
          provider: 'codex-rs',
          prompt: task.usage.input,
          completion: task.usage.output,
          cached: task.usage.cached,
          reasoning: task.usage.reasoning,
          gen_ms: Math.max(0, Date.now() - task.startedAt),
        },
      })
      if (task.cancelled || status === 'interrupted') {
        this.finishStopped(task)
      } else if (status === 'completed') {
        task.done = true
        this.notifyTask(task)
      } else {
        const errMsg = str(turn.error?.message || turn.error || 'Codex 轮次失败')
        this.failTask(task, errMsg)
      }
    }
  }

  private async onServerRequest(method: string, params: Cfg, responder: ServerRequestResponder): Promise<void> {
    const isCmd = method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval'
    const isFile = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
    const isElicitation = method === 'mcpServer/elicitation/request'
    const isPerms = method === 'item/permissions/requestApproval'
    const isUserInput = method === 'item/tool/requestUserInput'
    if (!isCmd && !isFile && !isElicitation && !isPerms && !isUserInput) {
      responder.reject({ code: -32601, message: `Bridge does not handle ${method}` })
      return
    }

    const threadId = str(params.threadId || params.conversationId || '')
    const task = threadId ? this.taskByThread.get(threadId) : undefined
    const convId = this.threadToConv.get(threadId) || task?.convId || ''

    // 1) item/tool/requestUserInput：Codex 原生 request_user_input 工具提问 → 复用 aivoice ask_choice 选择卡逐题询问
    if (isUserInput) {
      if (!task || task.done) {
        responder.resolve({ answers: {} })
        return
      }
      const answers: Record<string, { answers: string[] }> = {}
      const emitEv = (ev: Cfg) => { if (!task.done) { this.pushEvent(task, ev); this.notifyTask(task) } }
      try {
        const qs = (Array.isArray(params.questions) ? params.questions : []).slice(0, 6)
        for (const q of qs) {
          if (task.cancelled || task.done) break
          const qid = str(q?.id || '')
          if (!qid) continue
          const questionText = str(q.question || q.header || '请补充信息').slice(0, 300)
          const rawOpts = Array.isArray(q.options) ? q.options : []
          const opts = rawOpts
            .map((o: Cfg, i: number) => ({
              id: String.fromCharCode(97 + i),
              title: str(o?.label || o?.title || '').slice(0, 60),
              detail: str(o?.description || '').slice(0, 200),
            }))
            .filter((o: Cfg) => o.title)
            .slice(0, 6)
          const finalOpts = opts.length >= 2 ? opts : [{ id: 'a', title: '按默认继续' }, { id: 'b', title: '跳过此项' }]
          const r = await handleAskChoice({ question: questionText, options: finalOpts, allow_custom: q.isOther !== false, background: false }, convId, emitEv, { cfgStore: this.deps.store })
          if (!r || r.ok === false || !r.choice) break
          const custom = str(r.choice.custom || '').trim()
          const optId = str(r.choice.option_id || '')
          const picked = finalOpts.find((o: Cfg) => o.id === optId)
          const val = custom || str(picked?.title || '')
          if (val && !(opts.length < 2 && optId === 'b')) answers[qid] = { answers: [val] }
        }
      } catch { /* 提问异常时返回已收集答案 */ }
      responder.resolve({ answers })
      return
    }

    // 2) 各类审批请求
    const elMeta = (params._meta && typeof params._meta === 'object' ? params._meta : {}) as Cfg
    const isMcpToolApproval = isElicitation && str(elMeta.codex_approval_kind) === 'mcp_tool_call'
    const reqPerms = (params.permissions && typeof params.permissions === 'object' ? params.permissions : {}) as Cfg

    // elicitation 中无法由确认卡填写的复杂表单（url 授权模式、或带必填输入字段的外部表单）安全 decline，模型可改文字问用户
    if (isElicitation && !isMcpToolApproval) {
      const mode = str(params.mode || 'form')
      const requiredFields = Array.isArray(params.requestedSchema?.required) ? params.requestedSchema.required : []
      if (mode === 'url' || requiredFields.length > 0) {
        responder.resolve({ action: 'decline', content: null, _meta: null })
        return
      }
    }

    const buildResponse = (outcome: 'accept' | 'session' | 'decline' | 'cancel'): Cfg => {
      if (isCmd || isFile) {
        return { decision: outcome === 'accept' ? 'accept' : outcome === 'session' ? 'acceptForSession' : 'decline' }
      }
      if (isElicitation) {
        if (outcome === 'accept') return { action: 'accept', content: {}, _meta: null }
        if (outcome === 'session') return { action: 'accept', content: {}, _meta: { persist: 'session' } }
        if (outcome === 'cancel') return { action: 'cancel', content: null, _meta: null }
        return { action: 'decline', content: null, _meta: null }
      }
      // item/permissions/requestApproval：拒绝时返回空授权而非协议错误（官方响应类型）
      if (outcome === 'accept') return { permissions: reqPerms, scope: 'turn' }
      if (outcome === 'session') return { permissions: reqPerms, scope: 'session' }
      return { permissions: {}, scope: 'turn' }
    }

    if (!convId || !task || task.done) {
      responder.resolve(buildResponse('decline'))
      return
    }

    // toolTag 保持 ≤40 字符（confirmRouteHandler 的 sessionApproved 键会做 40 字符截断）
    const toolTag = isCmd
      ? 'ws_run_command'
      : isFile
        ? 'ws_edit_file'
        : isPerms
          ? 'codex_perm_grant'
          : `mcp_${str(elMeta.tool_name || params.serverName || 'tool').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 35)}`

    if (sessionApproved(convId, toolTag)) {
      responder.resolve(buildResponse('session'))
      return
    }

    let card: Cfg
    if (isCmd) {
      card = {
        conv_id: convId,
        tool: toolTag,
        cmd: str(params.command || ''),
        path: str(params.cwd || '') || undefined,
        detail: params.reason ? String(params.reason) : undefined,
      }
    } else if (isFile) {
      card = {
        conv_id: convId,
        tool: toolTag,
        path: str(params.path || params.file || params.cwd || '') || undefined,
        detail: 'Codex 请求修改工作区文件',
      }
    } else if (isPerms) {
      card = {
        conv_id: convId,
        tool: toolTag,
        cmd: `申请扩展权限：${JSON.stringify(reqPerms).slice(0, 160)}`,
        detail: str(params.reason || 'Codex 请求在沙箱外授予额外权限（网络或文件系统）'),
      }
    } else {
      const srv = str(params.serverName || 'MCP')
      const tn = str(elMeta.tool_name || elMeta.tool_title || (isMcpToolApproval ? '工具调用' : '确认请求'))
      const toolParams = elMeta.tool_params !== undefined ? JSON.stringify(elMeta.tool_params) : str(params.message || '')
      card = {
        conv_id: convId,
        tool: toolTag,
        cmd: `${srv} › ${tn}${toolParams && toolParams !== '{}' ? ' ' + toolParams.slice(0, 120) : ''}`,
        detail: `${str(params.message || 'Codex 请求调用 MCP 工具')}\n${toolParams && toolParams !== '{}' ? '\n参数：\n' + toolParams.slice(0, 1200) : ''}`.trim(),
      }
    }

    let settled = false
    const settle = (outcome: 'accept' | 'session' | 'decline' | 'cancel') => {
      if (settled) return
      settled = true
      responder.resolve(buildResponse(outcome))
    }
    const onCancel = () => settle(isElicitation ? 'cancel' : 'decline')
    task.cancelHooks.push(onCancel)

    try {
      const ok = await waitConfirm(card, convId, toolTag, (ev) => {
        if (!task.done) { this.pushEvent(task, ev); this.notifyTask(task) }
      }, 300_000)
      if (task.cancelled || task.done) {
        settle(isElicitation ? 'cancel' : 'decline')
      } else if (!ok) {
        settle('decline')
      } else if (sessionApproved(convId, toolTag)) {
        // 用户在 ConfirmCard 点了「本次都允许」→ confirmRouteHandler 已写 sessionApproved
        settle('session')
      } else {
        settle('accept')
      }
    } catch {
      settle('decline')
    } finally {
      task.cancelHooks = task.cancelHooks.filter((f) => f !== onCancel)
    }
  }

  private policyFor(body: Cfg, cfg: Cfg): { approvalPolicy: string; sandbox: string } {
    const pm = str(body.perm_mode || cfg.perm_mode || '').toLowerCase()
    // plan（计划模式）与只读别名：严格只读沙箱 + 不弹审批，绝不放写权限（与 legacy plan 语义一致）
    if (pm === 'plan' || pm === 'readonly' || pm === 'read-only' || pm === 'read_only') {
      return { approvalPolicy: 'never', sandbox: 'read-only' }
    }
    if (pm === 'bypass' || pm === 'full' || pm === 'danger-full-access') return { approvalPolicy: 'never', sandbox: 'danger-full-access' }
    return { approvalPolicy: 'on-request', sandbox: 'workspace-write' }
  }

  /** 把 pol.sandbox 转成 turn/start 要求的 SandboxPolicy 结构体（用于同 thread 中途切权限模式时逐轮覆盖生效） */
  private sandboxPolicyObject(pol: { approvalPolicy: string; sandbox: string }, cwd: string): Cfg {
    if (pol.sandbox === 'read-only') return { type: 'readOnly', networkAccess: true }
    if (pol.sandbox === 'danger-full-access') return { type: 'dangerFullAccess' }
    return { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
  }

  private workspaceCwd(body: Cfg): string {
    if (str(body.cwd).trim() && existsSync(str(body.cwd).trim())) return str(body.cwd).trim()
    if (body.ws_id) {
      try {
        const row = this.deps.sessions.open().prepare('SELECT path FROM workspaces WHERE id=?').get(String(body.ws_id)) as Cfg
        if (row?.path && existsSync(String(row.path))) return String(row.path)
      } catch { /* fallback */ }
    }
    return this.deps.dataDir
  }

  /**
   * 计算传给 Codex turn/start 的 effort：
   * - 优先 body.thinking（前端当前选择器值，非空非 auto 时）；
   * - 否则用项目 resolveThinking 解析全局/模型默认思考档，绝不交给 Codex 用列表中间档 medium 覆盖全局设置！
   * - 映射到网关 mapEff 可逆的 Codex 字面量：off->none、persistent->max（网关 max->persistent；注意绝不能给 Codex 传 persistent，它在 Codex 协议里代表 disabled）。
   */
  private effortFor(body: Cfg, cfg?: Cfg, model?: string): string {
    const raw = str(body.thinking || '').toLowerCase()
    const map: Cfg = { off: 'none', none: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', persistent: 'max' }
    if (raw && raw !== 'auto' && map[raw]) return map[raw]
    try {
      const resolved = String(resolveThinking(cfg || loadConfig(this.deps.store), model || str(body.model || ''), undefined) || '').toLowerCase()
      return map[resolved] || 'medium'
    } catch {
      return map[raw] || 'medium'
    }
  }

  /** 准备 Codex 线程（可能 thread/start + thread/inject_items 播种历史），全部在发出 SSE 前完成以便失败时安全回落 */
  private async prepareThread(client: CodexAppServerClient, body: Cfg, convId: string): Promise<{ threadId: string; text: string; images: string[] }> {
    const cfg = loadConfig(this.deps.store)
    const model = str(body.model || cfg.model || cfg.active?.model || '').trim()
    const cwd = this.workspaceCwd(body)
    const pol = this.policyFor(body, cfg)
    const info = lastUserInfo(body.messages)
    const existing = convId ? this.convThreads.get(convId) : undefined

    const startNew = async (): Promise<string> => {
      const res = await client.request('thread/start', {
        cwd,
        model: model || undefined,
        modelProvider: 'aivoice-local',
        approvalPolicy: pol.approvalPolicy,
        sandbox: pol.sandbox,
      }, 60_000)
      const tid = str(res?.thread?.id)
      if (!tid) throw new Error('Codex thread/start 未返回 thread.id')
      // 已有历史的老会话（或重写历史后的会话）：把之前的 user/assistant 文本上下文用官方 thread/inject_items 播入模型历史
      const priorMsgs = (Array.isArray(body.messages) ? body.messages : [])
        .slice(0, -1)
        .filter((m: Cfg) => m && (m.role === 'user' || m.role === 'assistant'))
        .slice(-16)
      const injectItems: Cfg[] = []
      for (const m of priorMsgs) {
        const t = contentText(m.content).trim()
        if (!t) continue
        if (m.role === 'user') injectItems.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: t }] })
        else injectItems.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] })
      }
      if (injectItems.length) {
        await client.request('thread/inject_items', { threadId: tid, items: injectItems }, 30_000).catch(() => {})
      }
      return tid
    }

    // 0) 进程重启后从磁盘映射恢复的 thread：先 thread/resume 挂载官方原生 Rollout 历史（含工具调用/补丁/思考上下文），只发本轮新输入
    if (!existing && convId && this.persistedThreads.has(convId)) {
      const tid = this.persistedThreads.get(convId)!
      try {
        await client.request('thread/resume', {
          threadId: tid,
          cwd,
          modelProvider: 'aivoice-local',
          approvalPolicy: pol.approvalPolicy,
          sandbox: pol.sandbox,
          excludeTurns: true,
        }, 60_000)
        this.convThreads.set(convId, { threadId: tid, seenClientUsers: info.users.length, model, lastSentUserText: info.text })
        this.threadToConv.set(tid, convId)
        return { threadId: tid, text: info.text, images: info.images }
      } catch {
        // Rollout 文件已被清理或损坏：丢弃映射走新建兜底（继续聊天不断线）
        this.persistedThreads.delete(convId)
        this.savePersistedThreads()
      }
    }

    if (existing && existing.threadId) {
      if (existing.needsResume) {
        try {
          await client.request('thread/resume', {
            threadId: existing.threadId,
            cwd,
            modelProvider: 'aivoice-local',
            approvalPolicy: pol.approvalPolicy,
            sandbox: pol.sandbox,
            excludeTurns: true,
          }, 60_000)
          existing.needsResume = false
          existing.seenClientUsers = info.users.length
          existing.lastSentUserText = info.text
          if (model) existing.model = model
          this.threadToConv.set(existing.threadId, convId)
          return { threadId: existing.threadId, text: info.text, images: info.images }
        } catch {
          this.convThreads.delete(convId)
          this.persistedThreads.delete(convId)
          this.savePersistedThreads()
          const tid = await startNew()
          this.rememberThreadMapping(convId, tid)
          if (convId) { this.convThreads.set(convId, { threadId: tid, seenClientUsers: info.users.length, model, lastSentUserText: info.text }); this.threadToConv.set(tid, convId) }
          return { threadId: tid, text: info.text, images: info.images }
        }
      }
      const newUsers = info.users.slice(existing.seenClientUsers)
      // 兼容两类客户端：全量历史客户端（users 增长）与增量客户端（只发最新一条 user 消息）
      const incrementalOnly = newUsers.length === 0 && info.users.length <= existing.seenClientUsers && info.text.trim() && info.text.trim() !== existing.lastSentUserText
      if ((newUsers.length >= 1 || incrementalOnly) && (!existing.model || existing.model === model || !model)) {
        const text = newUsers.length >= 1 ? newUsers.map((u) => u.text).filter(Boolean).join('\n\n') : info.text
        const images = newUsers.length >= 1 ? newUsers.flatMap((u) => u.images) : info.images
        existing.seenClientUsers = Math.max(existing.seenClientUsers, info.users.length)
        existing.lastSentUserText = info.text
        if (model) existing.model = model
        return { threadId: existing.threadId, text, images }
      }
    }

    // 新建 thread（或历史被回退/编辑/重生成 → 重建干净线程并播种前情）
    const tid = await startNew()
    if (convId) {
      const prev = this.convThreads.get(convId)
      if (prev) this.threadToConv.delete(prev.threadId)
      this.convThreads.set(convId, { threadId: tid, seenClientUsers: info.users.length, model, lastSentUserText: info.text })
      this.threadToConv.set(tid, convId)
      this.rememberThreadMapping(convId, tid)
    } else {
      this.threadToConv.set(tid, '')
    }
    void cwd
    return { threadId: tid, text: info.text, images: info.images }
  }

  async startTask(body: Cfg, _retryDepth = 0): Promise<BridgeTask> {
    this.writeConfigForCurrentGateway(str(body.model || ''))
    const client = await this.ensureClient()
    const convId = str(body.conv_id || '').trim()
    const cfg = loadConfig(this.deps.store)

    // 同一对话已有未结束任务：先按 Codex 轮次规则 steer 或先停旧轮（避免同 thread 并发 turn/start）
    const prevTask = convId ? this.activeTaskByConv.get(convId) : undefined
    if (prevTask && !prevTask.done && prevTask.turnId) {
      try { await client.request('turn/interrupt', { threadId: prevTask.threadId, turnId: prevTask.turnId }, 10_000) } catch { /* ignore */ }
      this.finishStopped(prevTask)
    }

    const prep = await this.prepareThread(client, body, convId)
    const taskId = randomBytes(16).toString('hex')
    const task: BridgeTask = {
      id: taskId,
      convId,
      threadId: prep.threadId,
      turnId: '',
      model: str(body.model || cfg.model || ''),
      events: [],
      subs: new Set(),
      done: false,
      cancelled: false,
      created: Date.now(),
      startedAt: Date.now(),
      usage: { input: 0, output: 0, cached: 0, reasoning: 0 },
      outputSeen: new Set(),
      itemOutBuf: new Map(),
      cancelHooks: [],
      body: { ...body },
    }
    this.tasks.set(taskId, task)
    this.taskByThread.set(prep.threadId, task)
    if (convId) { this.activeTaskByConv.set(convId, task); this.lastUsedByConv.set(convId, Date.now()) }

    try {
      const turnCfg = loadConfig(this.deps.store)
      const turnModel = str(body.model || turnCfg.model || turnCfg.active?.model || '').trim()
      const turnPol = this.policyFor(body, turnCfg)
      const turnCwd = this.workspaceCwd(body)
      const turnRes = await client.request('turn/start', {
        threadId: prep.threadId,
        input: buildUserInput(prep.text, prep.images),
        effort: this.effortFor(body, turnCfg, turnModel),
        approvalPolicy: turnPol.approvalPolicy,
        sandboxPolicy: this.sandboxPolicyObject(turnPol, turnCwd),
        ...(body.model ? { model: str(body.model) } : {}),
      }, 60_000)
      task.turnId = str(turnRes?.turn?.id || '')
      appendCodexTraceEvent({
        type: 'turn_start',
        convId: task.convId, threadId: task.threadId, turnId: task.turnId, taskId: task.id,
        model: task.model, userChars: prep.text.length,
      })
    } catch (e: any) {
      // 复用旧 thread 时若 Codex 侧 thread 已丢失，重建一次新 thread 再试（不重复塞旧 threadId）。
      // 红线：最多重建重试 1 次——若失败是持续性的（模型名非法/网关宕机/配置拒绝），无限递归会让
      // thread/start + turn/start 每 ~1s 空转一轮且前端永远看不到错误帧，必须立即 failTask 收尾。
      const entry = convId ? this.convThreads.get(convId) : undefined
      if (_retryDepth < 1 && entry && entry.threadId === prep.threadId && !task.cancelled) {
        task.done = true
        if (convId && this.activeTaskByConv.get(convId) === task) this.activeTaskByConv.delete(convId)
        this.convThreads.delete(convId)
        this.threadToConv.delete(prep.threadId)
        // 必须同时清掉 persistedThreads 并落盘：否则递归重试会被 prepareThread 第 0 步按旧持久化 threadId 去 thread/resume，
        // 把同一个坏 thread 捞回来重试（假重建）。清掉后 prepareThread 走 startNew 新建 thread 并播种前情。
        this.persistedThreads.delete(convId)
        this.savePersistedThreads()
        this.tasks.delete(taskId)
        this.taskByThread.delete(prep.threadId)
        return this.startTask(body, _retryDepth + 1)
      }
      this.failTask(task, `启动 Codex 轮次失败：${String(e?.message || e).slice(0, 300)}`)
    }
    return task
  }

  /** 注入插队：优先用官方 turn/steer 送进当前活跃轮次（不打断不排队） */
  async inject(taskId: string, text: string): Promise<{ ok: boolean; injected: number }> {
    const task = this.tasks.get(taskId)
    if (!task || task.done || !this.client || !task.threadId || !task.turnId) return { ok: false, injected: 0 }
    try {
      await this.client.request('turn/steer', {
        threadId: task.threadId,
        expectedTurnId: task.turnId,
        input: [{ type: 'text', text, text_elements: [] }],
      }, 15_000)
      this.pushEvent(task, { status: 'injected' })
      this.notifyTask(task)
      return { ok: true, injected: 1 }
    } catch {
      return { ok: false, injected: 0 }
    }
  }

  async *eventStream(task: BridgeTask, hello: Cfg | null, cursor: number): AsyncGenerator<string> {
    if (hello !== null) yield sse(hello)
    let waiter: (() => void) | null = null
    const sub = { notify: () => { waiter?.() } }
    task.subs.add(sub)
    try {
      while (true) {
        while (cursor < task.events.length) {
          const ev = task.events[cursor]!
          cursor += 1
          const cardId = ev?.choice?.id || ev?.confirm?.id || ''
          if (cardId && isCardResolved(String(cardId))) continue
          yield sse({ i: cursor - 1, ...ev })
        }
        if (task.done && cursor >= task.events.length) {
          yield 'data: [DONE]\n\n'
          return
        }
        await new Promise<void>((resolve) => {
          let t: NodeJS.Timeout
          const wake = () => {
            clearTimeout(t)
            if (waiter === wake) waiter = null
            resolve()
          }
          t = setTimeout(wake, 15_000)
          t.unref?.()
          waiter = wake
        })
        if (cursor >= task.events.length && !task.done) yield ': ping\n\n'
      }
    } finally {
      task.subs.delete(sub)
    }
  }

  async dispose(): Promise<void> {
    for (const t of this.tasks.values()) if (!t.done) this.failTask(t, '服务关闭')
    if (this.client) await this.client.close().catch(() => {})
    this.client = null
  }
}

function writeCodexConfigToml(
  codexHome: string,
  gatewayBaseUrl: string,
  model: string,
  opts?: { mcpToken?: string; store?: ConfigStore },
): void {
  const tomlStr = (v: unknown) => JSON.stringify(String(v ?? ''))
  let catalogPath = ''
  if (opts?.store) {
    try { catalogPath = writeCodexModelCatalog(codexHome, opts.store, model ? [model] : []) } catch { catalogPath = '' }
  }

  const lines = [
    `model_provider = "aivoice-local"`,
    ...(model ? [`model = ${tomlStr(model)}`] : []),
    `web_search = "disabled"`,
    // 有 model_catalog_json 时用每个模型各自的 context_window（不全局硬砍 200k）；catalog 生成失败才兜底 200k
    ...(catalogPath ? [`model_catalog_json = ${tomlStr(catalogPath)}`] : [`model_context_window = 200000`]),
    ``,
    `[model_providers.aivoice-local]`,
    `name = "AIVoice Responses Gateway"`,
    `base_url = ${tomlStr(gatewayBaseUrl)}`,
    `wire_api = "responses"`,
    `env_key = "AIVOICE_CODEX_GW_KEY"`,
    `requires_openai_auth = false`,
    `request_max_retries = 2`,
    `stream_max_retries = 2`,
    ``,
  ]

  // 内置 aivoice MCP 端点：URL 指向本机 Streamable HTTP，token 走环境变量名（绝不把明文 token 写进 config.toml）
  if (opts?.mcpToken) {
    let origin = ''
    try { origin = new URL(gatewayBaseUrl).origin } catch { origin = gatewayBaseUrl.replace(/\/internal\/codex\/v1.*$/, '') }
    lines.push(
      `[mcp_servers.${AIVOICE_INTERNAL_MCP_NAME}]`,
      `url = ${tomlStr(`${origin}/internal/codex/mcp`)}`,
      `bearer_token_env_var = ${tomlStr(AIVOICE_MCP_TOKEN_ENV)}`,
      `enabled = true`,
      `startup_timeout_sec = 20.0`,
      `tool_timeout_sec = 600.0`,
      ``,
    )
  }

  // 用户在 aivoice 设置里已启用的外部 MCP 服务器：原生透传给 Codex Rust MCP 客户端直连（与 getChatMcpSpecs 的启用判定一致）
  if (opts?.store) {
    try {
      const cfg = loadConfig(opts.store)
      const servers = (Array.isArray(cfg.mcp_servers) ? cfg.mcp_servers : []).filter(
        (s: Cfg) => s && s.enabled !== false && (s.command || s.url) && str(s.name).trim() && str(s.name).trim().toLowerCase() !== AIVOICE_INTERNAL_MCP_NAME,
      )
      const usedKeys = new Set<string>([AIVOICE_INTERNAL_MCP_NAME])
      for (const s of servers.slice(0, 32)) {
        const rawName = str(s.name).trim()
        if (usedKeys.has(rawName)) continue
        usedKeys.add(rawName)
        const sec = `mcp_servers.${tomlStr(rawName)}`
        lines.push(
          `[${sec}]`,
          `enabled = true`,
          `startup_timeout_sec = 20.0`,
          `tool_timeout_sec = 120.0`,
        )
        if (s.command) {
          lines.push(`command = ${tomlStr(s.command)}`)
          if (Array.isArray(s.args)) lines.push(`args = [${s.args.map(tomlStr).join(', ')}]`)
          if (s.cwd) lines.push(`cwd = ${tomlStr(s.cwd)}`)
        } else {
          lines.push(`url = ${tomlStr(s.url)}`)
          if (s.bearer_token_env_var) lines.push(`bearer_token_env_var = ${tomlStr(s.bearer_token_env_var)}`)
        }
        lines.push('')
        if (s.env && typeof s.env === 'object' && !Array.isArray(s.env) && Object.keys(s.env).length) {
          lines.push(`[${sec}.env]`)
          for (const [k, v] of Object.entries(s.env)) lines.push(`${tomlStr(k)} = ${tomlStr(v)}`)
          lines.push('')
        }
        if (s.url && s.headers && typeof s.headers === 'object' && !Array.isArray(s.headers) && Object.keys(s.headers).length) {
          lines.push(`[${sec}.http_headers]`)
          for (const [k, v] of Object.entries(s.headers)) lines.push(`${tomlStr(k)} = ${tomlStr(v)}`)
          lines.push('')
        }
      }
    } catch { /* 外部 MCP 配置异常不影响主配置写入 */ }
  }

  writeFileSync(join(codexHome, 'config.toml'), lines.join('\n'), 'utf8')
}

/**
 * 注册桥接预处理器：必须在 registerChatRoutes 之前调用。
 * 未命中 codex-rs 或未命中 Codex 任务时一律 `await next()` 交给原 chat.ts 路由处理。
 */
export function registerCodexLegacyBridge(app: Hono, deps: CodexLegacyBridgeDeps): CodexLegacyBridge {
  const bridge = new CodexLegacyBridge(deps)
  const engineOf = (body: Cfg) => resolveAgentEngine(body, loadConfig(deps.store))

  const runStreamResponse = (c: Context, task: BridgeTask, withHello: boolean) => {
    return stream(c, async (s) => {
      c.header('Content-Type', 'text/event-stream; charset=utf-8')
      c.header('Cache-Control', 'no-cache')
      c.header('X-Accel-Buffering', 'no')
      try {
        for await (const frame of bridge.eventStream(task, withHello ? { task_id: task.id } : null, withHello ? 0 : Math.max(0, Math.trunc(Number(c.req.query('from')) || 0)))) {
          await s.write(frame)
        }
      } catch {
        /* 客户端断开，Codex 任务继续服务端跑 */
      }
    })
  }

  // 关键：使用 Hono 标准前置中间件 app.use（而非重复 app.post 注册），满足路由契约测试「每个路径只注册一次」红线。
  // 所有中间件内部都严格限定精确的 c.req.method 与 pathname（防 app.use('/api/chat') 前缀误伤 /api/chat/compact 等）。
  type MwFn = (c: Context, next: Next) => Promise<any>
  const exact = (method: string, pathname: string, fn: MwFn) => async (c: Context, next: Next) => {
    if (c.req.method !== method || c.req.path !== pathname) return next()
    return fn(c, next)
  }

  const handleStartOrChat: MwFn = async (c, next) => {
    // Hono 的 c.req.json() 自带解析缓存：此处读过后，若 return next() 落给 chat.ts，下游 c.req.json() 仍拿到同一解析结果
    let body: Cfg = {}
    try { body = await c.req.json() } catch { return next() }
    if (engineOf(body) !== 'codex-rs') return next()
    try {
      const task = await bridge.startTask(body)
      return runStreamResponse(c, task, true)
    } catch (e: any) {
      // 二进制缺失/启动失败：在发任何 SSE 帧之前安全回落旧引擎，用户无感
      console.warn(`[codex-bridge] Codex 启动失败，本次请求自动回落 legacy：${String(e?.message || e).slice(0, 200)}`)
      return next()
    }
  }

  app.use('/api/chat/start', exact('POST', '/api/chat/start', handleStartOrChat))
  app.use('/api/chat', exact('POST', '/api/chat', handleStartOrChat))

  app.use('/api/chat/stream/*', async (c: Context, next: Next) => {
    const m = /^\/api\/chat\/stream\/([^/]+)$/.exec(c.req.path)
    if (c.req.method !== 'GET' || !m) return next()
    const taskId = decodeURIComponent(m[1] || '')
    const task = bridge.getTask(taskId)
    if (!task) return next()
    return runStreamResponse(c, task, false)
  })

  app.use('/api/chat/inject', exact('POST', '/api/chat/inject', async (c, next) => {
    let body: Cfg = {}
    try { body = await c.req.json() } catch { return next() }
    const taskId = str(body.task_id || '').trim()
    const text = str(body.text || '').trim().slice(0, 4000)
    if (!taskId || !text || !bridge.hasTask(taskId)) return next()
    const r = await bridge.inject(taskId, text)
    return c.json(r)
  }))

  // 手动压缩：Codex 引擎下后台并行触发 Codex 原生 thread/compact/start，同时仍 next() 走旧压缩保证前端响应契约 100% 不变
  app.use('/api/chat/compact', exact('POST', '/api/chat/compact', async (c, next) => {
    try {
      const body = await c.req.json()
      const convId = str(body?.conv_id || '').trim()
      // 只要该 conv_id 存在 codex 线程映射即触发后台原生压缩（前端 /api/chat/compact 不一定带 body.agent_engine，
      // 而配置也未必全局开启 codex-rs）；triggerBackgroundCompact 内部无 threadId 时立即返回，legacy 会话零影响。
      if (convId) bridge.triggerBackgroundCompact(convId)
    } catch { /* ignore */ }
    return next()
  }))

  app.use('/api/chat/cancel', exact('POST', '/api/chat/cancel', async (c, next) => {
    let body: Cfg = {}
    try { body = await c.req.json() } catch { return next() }
    const taskId = str(body.task_id || '').trim()
    const convId = str(body.conv_id || '').trim()
    const hasMatch = (taskId && bridge.hasTask(taskId)) || (convId && bridge.hasActiveConv(convId))
    if (!hasMatch) return next()
    const n = bridge.cancelByQuery(taskId, convId)
    return c.json({ ok: true, cancelled: n })
  }))

  app.use('/api/sync', exact('POST', '/api/sync', async (c, next) => {
    try {
      const body = await c.req.json()
      if (Array.isArray(body?.deleted_ids) && body.deleted_ids.length) {
        bridge.cancelConvs(body.deleted_ids.map((x: any) => String(x)))
      }
    } catch { /* 忽略解析异常交给原路由报错 */ }
    return next()
  }))

  // 将 bridge 实例挂在 deps 供关闭清理（测试/退出时调 dispose）
  ;(deps as any).__codexBridgeInstance = bridge
  return bridge
}
