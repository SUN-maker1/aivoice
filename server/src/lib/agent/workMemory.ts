// 跨轮工作记忆（Codex/Claude Code 式「会话状态卡」的轻量实现）。
//
// 背景：前端每轮只回传 user/assistant 正文（desktop/src/lib/chat.ts 只发 role+content），
// 一轮结束后 tool_calls / 读过的文件 / 跑过的命令全部丢失。下一轮模型只知道自己「说过什么」，
// 不知道自己「做过什么」——于是重新 grep/read 一遍，同一文件反复读，用户追问时甚至要
// 「先读一下我写的代码」。这是「效果差 + 重复烧 token」的头号原因。
//
// 做法：工具循环里顺手记录本轮做过什么（改动/读取/命令/失败/待办），回合结束落进
// agent_snapshots.workMemory；下一轮拼到历史尾部（不污染 system 前缀，保住 prompt cache）。
// 只放「指针级」信息（路径、行号、退出码、首条报错），不塞文件正文——正文靠 ws_read_file 现取。

export interface WorkMemoryFile {
  path: string
  added?: number
  removed?: number
  round?: number
}

export interface WorkMemoryRead {
  path: string
  from?: number
  to?: number
  round?: number
}

export interface WorkMemoryCommand {
  cmd: string
  exit: number | null
  errorLine?: string
  round?: number
}

export interface WorkMemoryFailure {
  tool: string
  summary: string
  round?: number
}

export interface WorkMemory {
  ts: number
  modified: WorkMemoryFile[]
  reads: WorkMemoryRead[]
  commands: WorkMemoryCommand[]
  failures: WorkMemoryFailure[]
  pendingTodo: string[]
}

const CAP_MODIFIED = 12
const CAP_READS = 16
const CAP_COMMANDS = 8
const CAP_FAILURES = 6
const CAP_TODO = 8
const MEMORY_TTL_S = 7 * 86400

export function emptyWorkMemory(ts = Date.now() / 1000): WorkMemory {
  return { ts, modified: [], reads: [], commands: [], failures: [], pendingTodo: [] }
}

/** 从 snapshot 里取出的旧记忆做防御性清洗：字段缺失/类型不对一律兜底成空，坏数据不拖垮对话。 */
export function normalizeWorkMemory(raw: any): WorkMemory | null {
  if (!raw || typeof raw !== 'object') return null
  const arr = (v: any) => (Array.isArray(v) ? v : [])
  return {
    ts: Number(raw.ts) || 0,
    modified: arr(raw.modified).filter((x: any) => x && typeof x.path === 'string').map((x: any) => ({
      path: String(x.path).slice(0, 300),
      added: typeof x.added === 'number' ? x.added : undefined,
      removed: typeof x.removed === 'number' ? x.removed : undefined,
      round: typeof x.round === 'number' ? x.round : undefined,
    })).slice(0, CAP_MODIFIED),
    reads: arr(raw.reads).filter((x: any) => x && typeof x.path === 'string').map((x: any) => ({
      path: String(x.path).slice(0, 300),
      from: typeof x.from === 'number' ? x.from : undefined,
      to: typeof x.to === 'number' ? x.to : undefined,
      round: typeof x.round === 'number' ? x.round : undefined,
    })).slice(0, CAP_READS),
    commands: arr(raw.commands).filter((x: any) => x && typeof x.cmd === 'string').map((x: any) => ({
      cmd: String(x.cmd).slice(0, 240),
      exit: typeof x.exit === 'number' ? x.exit : null,
      errorLine: x.errorLine ? String(x.errorLine).slice(0, 200) : undefined,
      round: typeof x.round === 'number' ? x.round : undefined,
    })).slice(0, CAP_COMMANDS),
    failures: arr(raw.failures).filter((x: any) => x && typeof x.tool === 'string').map((x: any) => ({
      tool: String(x.tool).slice(0, 60),
      summary: String(x.summary || '').slice(0, 180),
      round: typeof x.round === 'number' ? x.round : undefined,
    })).slice(0, CAP_FAILURES),
    pendingTodo: arr(raw.pendingTodo).filter((x: any) => typeof x === 'string').map((x: string) => x.slice(0, 120)).slice(0, CAP_TODO),
  }
}

function pushCapped<T>(list: T[], item: T, cap: number): void {
  list.push(item)
  if (list.length > cap) list.splice(0, list.length - cap)
}

/** 从命令输出里摘出最像「第一条报错」的一行：编译/测试/运行时错误都优先命中，找不到就退首行。 */
export function extractErrorLine(output: string): string {
  const lines = String(output || '').replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean)
  if (!lines.length) return ''
  const errRe = /(?:^|\s)(?:error|fatal|exception|failed|failure|not found|syntaxerror|typeerror|referenceerror|cannot find|undefined reference|错误|失败|未找到|无法|异常)/i
  const hit = lines.find((l) => errRe.test(l) && !/^\s*(?:warning|warn|info|debug)\b/i.test(l)) || lines.find((l) => /:\d+:\d+/.test(l)) || lines[0]!
  return hit.replace(/\s+/g, ' ').slice(0, 180)
}

/** 一次工具调用完成后记进工作记忆（幂等去重：同路径读/改合并成最新一条）。 */
export function recordWorkMemory(
  mem: WorkMemory,
  toolName: string,
  args: any,
  result: any,
  round: number,
): void {
  if (!mem || !toolName || !result) return
  const a = args || {}
  const rel = String(a.path || '').replace(/\\/g, '/').trim()

  if (toolName === 'apply_patch' && (result.ok !== false || result.syntax_error) && Array.isArray(result.touchedPaths) && result.touchedPaths.length) {
    for (const p of result.touchedPaths.slice(0, 20)) {
      const item: WorkMemoryFile = { path: String(p).replace(/\\/g, '/'), round }
      const i = mem.modified.findIndex((x) => x.path === item.path)
      if (i >= 0) mem.modified.splice(i, 1)
      pushCapped(mem.modified, item, CAP_MODIFIED)
    }
    return
  }

  // 改动：写入/编辑成功（含写后语法检查失败——文件已经落盘，同样算改动过）
  if (['ws_write_file', 'ws_edit_file', 'ws_replace_in_files', 'ws_notebook_edit'].includes(toolName)) {
    if (result.ok !== false || result.syntax_error) {
      const diff = result.diff || {}
      const item: WorkMemoryFile = {
        path: rel || String(result.label || toolName).slice(0, 80),
        added: typeof diff.added === 'number' ? diff.added : undefined,
        removed: typeof diff.removed === 'number' ? diff.removed : undefined,
        round,
      }
      const i = mem.modified.findIndex((x) => x.path === item.path)
      if (i >= 0) mem.modified.splice(i, 1)
      pushCapped(mem.modified, item, CAP_MODIFIED)
    }
    if (result.syntax_error) {
      pushCapped(mem.failures, { tool: toolName, summary: `写入后有语法错误：${rel}`, round }, CAP_FAILURES)
    }
    return
  }

  // 读取：只记路径与行范围，正文不进记忆（需要时现读）
  if (toolName === 'ws_read_file' && result.ok !== false) {
    const d = result.detail || {}
    const item: WorkMemoryRead = {
      path: rel || String(d.path || ''),
      from: typeof d.from === 'number' ? d.from : undefined,
      to: typeof d.to === 'number' ? d.to : undefined,
      round,
    }
    if (!item.path) return
    const i = mem.reads.findIndex((x) => x.path === item.path && x.from === item.from && x.to === item.to)
    if (i >= 0) mem.reads.splice(i, 1)
    pushCapped(mem.reads, item, CAP_READS)
    return
  }

  // Shell 命令实际写入/改动的源码文件也记入改动列表（此前只记 write_file/edit_file，脚本改代码在工作记忆里隐身）
  if (toolName === 'ws_run_command' && Array.isArray(result.changedFiles)) {
    for (const rawP of result.changedFiles.slice(0, 20)) {
      const p = String(rawP || '').replace(/\\/g, '/').trim()
      if (!p) continue
      const item: WorkMemoryFile = { path: p, round }
      const i = mem.modified.findIndex((x) => x.path === item.path)
      if (i >= 0) mem.modified.splice(i, 1)
      pushCapped(mem.modified, item, CAP_MODIFIED)
    }
  }

  // 命令：记命令、退出码与首条报错（失败时最有价值）
  if (toolName === 'ws_run_command' && typeof result.exit === 'number') {
    const cmd = String(result.cmd || a.command || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!cmd) return
    const out = String(result.output ?? result.for_model ?? '')
    const item: WorkMemoryCommand = {
      cmd,
      exit: result.exit,
      errorLine: result.exit !== 0 ? extractErrorLine(out) : undefined,
      round,
    }
    const i = mem.commands.findIndex((x) => x.cmd === item.cmd)
    if (i >= 0) mem.commands.splice(i, 1)
    pushCapped(mem.commands, item, CAP_COMMANDS)
    if (result.exit !== 0 && item.errorLine) {
      pushCapped(mem.failures, { tool: 'ws_run_command', summary: `${cmd.slice(0, 80)} → ${item.errorLine.slice(0, 100)}`, round }, CAP_FAILURES)
    }
    return
  }

  // 待办：只保留未完成项（下一轮知道还剩什么没做）
  if (toolName === 'todo_write' && Array.isArray(result.todo)) {
    mem.pendingTodo = result.todo.filter((t: any) => t && !t.done).map((t: any) => String(t.text || '')).filter(Boolean).slice(0, CAP_TODO)
    return
  }

  // 其它工具的失败：只记真正失败且非用户主动拒绝的（拒绝类不必提醒模型重试）
  if (result.ok === false) {
    const summary = String(result.summary || '').slice(0, 120)
    if (/拒绝|取消|超时未确认|用户没要图|拦截/.test(summary)) return
    const i = mem.failures.findIndex((x) => x.tool === toolName && x.summary === summary)
    if (i >= 0) mem.failures.splice(i, 1)
    pushCapped(mem.failures, { tool: toolName, summary, round }, CAP_FAILURES)
  }
}

/** 新旧记忆合并：本轮的新记录覆盖旧记录（同 key 去重），时间戳取新。 */
export function mergeWorkMemory(prev: WorkMemory | null | undefined, cur: WorkMemory): WorkMemory {
  const base = normalizeWorkMemory(prev) || emptyWorkMemory(cur.ts)
  const out: WorkMemory = {
    ts: cur.ts || Date.now() / 1000,
    modified: [...base.modified],
    reads: [...base.reads],
    commands: [...base.commands],
    failures: [...base.failures],
    pendingTodo: cur.pendingTodo.length ? [...cur.pendingTodo] : [...base.pendingTodo],
  }
  for (const item of cur.modified) {
    const i = out.modified.findIndex((x) => x.path === item.path)
    if (i >= 0) out.modified.splice(i, 1)
    pushCapped(out.modified, item, CAP_MODIFIED)
  }
  for (const item of cur.reads) {
    const i = out.reads.findIndex((x) => x.path === item.path && x.from === item.from && x.to === item.to)
    if (i >= 0) out.reads.splice(i, 1)
    pushCapped(out.reads, item, CAP_READS)
  }
  for (const item of cur.commands) {
    const i = out.commands.findIndex((x) => x.cmd === item.cmd)
    if (i >= 0) out.commands.splice(i, 1)
    pushCapped(out.commands, item, CAP_COMMANDS)
  }
  for (const item of cur.failures) {
    const i = out.failures.findIndex((x) => x.tool === item.tool && x.summary === item.summary)
    if (i >= 0) out.failures.splice(i, 1)
    pushCapped(out.failures, item, CAP_FAILURES)
  }
  return out
}

/**
 * 上一轮工具轨迹压缩（给「追问细节」用）：
 * 工作记忆只记指针（路径/行号/退出码），模型知道「读过 a.js 第 1-13 行」却不知道内容，
 * 用户追问文件里的细节时还得重读。这里把上一轮每次工具调用的参数与结果摘要保头保尾存下来
 * （单条 ≤400 字、总量 ≤4000 字），下一轮直接可引用；大文件仍只留开头，需要更多再定点读。
 */
export interface TraceEntry {
  name: string
  args: any
  result: string
}

const TRACE_ARG_KEYS = ['path', 'pattern', 'command', 'offset', 'limit', 'query', 'name', 'url', 'action']

function compactArgs(args: any): string {
  if (!args || typeof args !== 'object') return ''
  const out: Record<string, any> = {}
  for (const k of TRACE_ARG_KEYS) {
    if (args[k] === undefined || args[k] === null || args[k] === '') continue
    const v = typeof args[k] === 'string' ? args[k] : String(args[k])
    out[k] = v.length > 160 ? v.slice(0, 160) + '…' : v
  }
  if (typeof args.content === 'string') out.content = `(${args.content.length} 字)`
  if (Array.isArray(args.edits)) out.edits = `(${args.edits.length} 段)`
  try { return JSON.stringify(out) } catch { return '' }
}

function clipMiddle(text: string, maxChars: number): string {
  const s = String(text || '').replace(/\r\n/g, '\n').trim()
  if (s.length <= maxChars) return s
  const head = Math.floor(maxChars * 0.7)
  return `${s.slice(0, head)}\n…（省略 ${s.length - maxChars} 字）…\n${s.slice(-(maxChars - head - 30))}`
}

export function buildTurnTrace(entries: TraceEntry[], opts: { maxChars?: number; perEntry?: number } = {}): string {
  const list = (entries || []).filter((e) => e && e.name)
  if (!list.length) return ''
  const maxChars = opts.maxChars ?? 4000
  const perEntry = opts.perEntry ?? 400
  const lines: string[] = []
  for (let i = 0; i < list.length; i++) {
    const e = list[i]!
    const args = compactArgs(e.args)
    const result = clipMiddle(e.result, perEntry)
    lines.push(`${i + 1}. ${e.name}${args && args !== '{}' ? ` ${args}` : ''}\n   结果：${result || '（无输出）'}`)
  }
  let body = lines.join('\n')
  if (body.length > maxChars) {
    // 超长时保留最近几步（对续做最有价值），并标明前面省略了几步
    let kept: string[] = []
    let total = 0
    for (let i = lines.length - 1; i >= 0; i--) {
      const ln = lines[i]!
      if (total + ln.length > maxChars - 80 && kept.length) break
      kept.unshift(ln)
      total += ln.length + 1
    }
    const dropped = lines.length - kept.length
    body = (dropped > 0 ? `…（更早的 ${dropped} 步已省略）\n` : '') + kept.join('\n')
  }
  return body.slice(0, maxChars)
}

export function renderTurnTrace(raw: any, opts: { maxChars?: number; now?: number } = {}): string {
  if (!raw || typeof raw !== 'object') return ''
  const ts = Number(raw.ts) || 0
  const now = opts.now ?? Date.now() / 1000
  if (ts && now - ts > 86400) return '' // 上一轮轨迹只保 24 小时，太久就不注入
  const body = String(raw.text || '').trim()
  if (!body) return ''
  const maxChars = opts.maxChars ?? 4000
  const clipped = body.length > maxChars ? body.slice(0, maxChars) + '\n…（已省略）' : body
  return `<last_turn_trace>\n【上一轮工具轨迹（压缩）】以下是你上一轮实际调用过的工具与返回摘要，供你参考定位；若需要最新内容、完整细节或要验证改动后的效果，可随时重新读取或执行。\n${clipped}\n</last_turn_trace>`
}

/**
 * 渲染成注入下一轮历史尾部的文本块。没有有效内容返回 ''。
 * 提供事实性参考记录而非行为禁令，避免妨碍验证与二次检查。
 */
export function renderWorkMemory(raw: any, opts: { maxChars?: number; now?: number } = {}): string {
  const mem = normalizeWorkMemory(raw)
  if (!mem) return ''
  const now = opts.now ?? Date.now() / 1000
  if (mem.ts && now - mem.ts > MEMORY_TTL_S) return ''
  const maxChars = Math.max(300, opts.maxChars ?? 1400)
  const hasAny = mem.modified.length || mem.reads.length || mem.commands.length || mem.failures.length || mem.pendingTodo.length
  if (!hasAny) return ''

  const lines: string[] = []
  if (mem.modified.length) {
    const items = mem.modified.map((x) => {
      const stat = typeof x.added === 'number' || typeof x.removed === 'number'
        ? `(+${x.added || 0}/-${x.removed || 0})` : ''
      return `${x.path}${stat}`
    })
    lines.push(`- 已改动文件：${items.join('、')}`)
  }
  if (mem.reads.length) {
    const items = mem.reads.map((x) => {
      const range = x.from && x.to ? `(L${x.from}-${x.to})` : ''
      return `${x.path}${range}`
    })
    lines.push(`- 已读文件：${items.join('、')}`)
  }
  if (mem.commands.length) {
    const items = mem.commands.map((x) => {
      const exit = x.exit == null ? '' : ` → exit ${x.exit}`
      const err = x.errorLine ? `（${x.errorLine}）` : ''
      return `${x.cmd.slice(0, 90)}${exit}${err}`
    })
    lines.push(`- 已跑命令：${items.join('；')}`)
  }
  if (mem.failures.length) {
    lines.push(`- 失败尝试（不要原样重试）：${mem.failures.map((x) => `${x.tool}：${x.summary}`).join('；')}`)
  }
  if (mem.pendingTodo.length) {
    lines.push(`- 未完成清单：${mem.pendingTodo.join('；')}`)
  }

  const head = '<work_memory>\n【跨轮工作记忆】以下是本会话此前轮次已做过的操作记录，供你参考避免无谓重做；若文件已修改或需确认最新画面/状态，可按上面的路径自由重新读取或运行验证。\n'
  const tail = '\n</work_memory>'
  let body = lines.join('\n')
  const budget = maxChars - head.length - tail.length
  if (body.length > budget) body = body.slice(0, Math.max(80, budget - 20)) + '\n…（更早记录已省略）'
  return `${head}${body}${tail}`
}
