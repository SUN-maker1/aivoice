// 长任务上下文治理（参照 Codex 的 compaction + 工具输出瘦身 + 阶段节奏 + 验证闭环）。

/** 长文本保头保尾截断：最近被裁掉的进展往往在尾部，直接 slice(0, N) 会把最关键的近况丢掉。 */
export function clipHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.35)
  const tail = maxChars - head - 80
  const omitted = text.length - head - tail
  return `${text.slice(0, head)}\n\n…（中间省略 ${omitted} 字符）…\n\n${text.slice(-tail)}`
}

/** 会话压缩输入序列化：除了用户/助手正文，把工具轨迹（命令+退出码、文件改动行数）一并带上。 */
export function serializeForSummary(dropped: any[]): string {
  const lines: string[] = []
  for (const m of dropped || []) {
    const c = m?.content
    const text = Array.isArray(c)
      ? c.map((p: any) => (p?.type === 'text' ? String(p.text || '') : p?.type === 'image_url' ? '[图片]' : '')).filter(Boolean).join('\n')
      : String(c || '')
    if (text.trim()) lines.push(`${m.role}: ${text}`)
    if (Array.isArray(m?.tool_calls) && m.tool_calls.length) {
      for (const tc of m.tool_calls.slice(0, 8)) {
        const fn = tc?.function?.name || '?'
        const args = String(tc?.function?.arguments || '').replace(/\s+/g, ' ').slice(0, 260)
        lines.push(`  调用工具 ${fn} 参数=${args}`)
      }
    }
    if (Array.isArray(m?.activity) && m.activity.length) {
      for (const a of m.activity) {
        const bits = [`工具(${a.kind || '操作'})`, String(a.label || '').slice(0, 160)]
        if (a.cmd) bits.push(`cmd=${String(a.cmd).slice(0, 200)}`)
        if (typeof a.exit === 'number') bits.push(`exit=${a.exit}`)
        if (typeof a.added === 'number' || typeof a.removed === 'number') bits.push(`diff=+${a.added || 0}/-${a.removed || 0}`)
        bits.push(a.ok === false ? '结果=失败' : '结果=成功')
        if (a.out) bits.push(`输出摘要=${String(a.out).replace(/\s+/g, ' ').slice(0, 300)}`)
        lines.push(`  ${bits.join(' | ')}`)
      }
    }
  }
  return lines.join('\n\n')
}

const FOLD_MARK = '[历史工具输出已折叠]'
const WRITE_TOOLS = new Set(['ws_write_file', 'ws_edit_file', 'apply_patch', 'ws_replace_in_files', 'ws_notebook_edit'])

// —— 验证命令按类别识别（Completion gate 按类别对账：宣称「测试通过」得有 test 类证据）——
const TEST_CMD_RE = /(?:^|[\s;&|])(?:npm\s+(?:run\s+)?test\b|npx\s+(?:vitest|jest)\b|vitest\b|jest\b|pytest\b|python3?\s+(?:-m\s+pytest\b|\S*test\S*\.py)|node\s+\S*(?:test|spec)\S*\.(?:js|mjs|cjs|ts)\b|cargo\s+test\b|go\s+test\b|mvn\s+test\b|gradle\w*\s+test\b|dotnet\s+test\b|bun\s+test\b|deno\s+test\b)/i
const BUILD_CMD_RE = /(?:^|[\s;&|])(?:npm\s+(?:run\s+)?build\b|tsc\b|vue-tsc\b|cargo\s+(?:check|build)\b|go\s+(?:build|vet)\b|mvn\s+(?:compile|package)\b|gradle\w*\s+build\b|dotnet\s+build\b|make\b|(?:webpack|vite|esbuild)\b)/i
const CHECK_CMD_RE = /(?:^|[\s;&|])(?:node\s+--check\s+\S+|node\s+\S+\.(?:js|mjs|cjs)\b|python3?\s+(?:-m\s+py_compile\b|\S+\.py\b)|py_compile\b|eslint\b|npm\s+(?:run\s+)?(?:typecheck|lint|check)\b|npx\s+(?:tsc|vue-tsc|eslint)\b|npx\s+tsx\s+\S+\.ts\b|(?:bun|deno)\s+(?:test|run)\b)/i
const VERIFY_CMD_RE = new RegExp(`${TEST_CMD_RE.source}|${BUILD_CMD_RE.source}|${CHECK_CMD_RE.source}`, 'i')

export type VerifyKind = 'test' | 'build' | 'check'

/** 验证命令类别：test（测试）/ build（构建编译）/ check（语法类型 lint 冒烟执行）；不是验证命令返回 null。
 *  顺序 test → check → build：npx tsc / npx vue-tsc / node x.js / python x.py 归 check，裸 tsc / npm run build 归 build。 */
export function verifyCommandKind(cmd: string): VerifyKind | null {
  const s = String(cmd || '')
  if (TEST_CMD_RE.test(s)) return 'test'
  if (CHECK_CMD_RE.test(s)) return 'check'
  if (BUILD_CMD_RE.test(s)) return 'build'
  return null
}

export function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.has(name)
}

/** 纯文档改动（README/REPORT/docs/**）不影响运行时行为，不应使已通过的构建/测试验证失效。 */
export function isDocOnlyPath(p: string): boolean {
  const s = String(p || '').replace(/\\/g, '/')
  return /(?:^|\/)(?:docs?|documentation)\//i.test(s) || /\.(?:md|markdown|mdx|txt|rst|adoc)$/i.test(s)
}

export function isVerifyCommand(cmd: string): boolean {
  return VERIFY_CMD_RE.test(String(cmd || ''))
}

/** 估算单条消息的粗略体积（字符数），用于判断历史是否膨胀到需要折叠旧工具输出。 */
function msgChars(m: any): number {
  return typeof m?.content === 'string' ? m.content.length : JSON.stringify(m?.content || '').length
}

/**
 * 折叠较早轮次的大块工具输出（读文件全文、长编译日志等）。
 * 保留最近 keepRecentToolMsgs 条工具结果原样给模型看；更早的长输出只留头尾摘要，
 * 防止 20 轮工具调用把每轮输入滚到几十万 token。
 */
export function foldStaleToolOutputs(messages: any[], keepRecentToolMsgs = 4, maxToolChars = 2400, opts?: { protectCodeReads?: boolean }): { folded: number; savedChars: number } {
  const toolIdx: number[] = []
  for (let i = 0; i < messages.length; i++) if (messages[i]?.role === 'tool') toolIdx.push(i)
  if (toolIdx.length <= keepRecentToolMsgs) return { folded: 0, savedChars: 0 }
  const stale = new Set(keepRecentToolMsgs > 0 ? toolIdx.slice(0, -keepRecentToolMsgs) : [])
  let lastBatchIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) { lastBatchIdx = i; break }
  }
  if (lastBatchIdx >= 0) for (const i of [...stale]) if (i > lastBatchIdx) stale.delete(i)
  let folded = 0
  let savedChars = 0
  for (const i of stale) {
    const m = messages[i]
    if (typeof m.content !== 'string' || m.content.length <= maxToolChars || m.content.startsWith(FOLD_MARK)) continue
    if (opts?.protectCodeReads && m.content.startsWith('【工作区文件 ')) continue
    const orig = m.content.length
    const head = Math.floor(maxToolChars * 0.55)
    const tail = maxToolChars - head - 140
    m.content = `${FOLD_MARK}原长 ${orig} 字符，仅首尾；勿反复重读：\n${m.content.slice(0, head)}\n…（省略 ${orig - head - tail} 字符）…\n${m.content.slice(-tail)}`
    folded++
    savedChars += orig - m.content.length
  }
  return { folded, savedChars }
}

export function foldStaleToolImages(messages: any[], keepRecentImageMsgs = 2): { folded: number; savedChars: number } {
  const imageMsgIdx: number[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m?.role === 'user' && Array.isArray(m.content) && m.content.some((p: any) => p?.type === 'image_url') && m.content.some((p: any) => p?.type === 'text' && String(p.text || '').startsWith('【工具图片结果】'))) {
      imageMsgIdx.push(i)
    }
  }
  if (imageMsgIdx.length <= keepRecentImageMsgs) return { folded: 0, savedChars: 0 }
  let folded = 0
  let savedChars = 0
  for (const i of imageMsgIdx.slice(0, -keepRecentImageMsgs)) {
    const m = messages[i]
    const orig = JSON.stringify(m.content).length
    m.content = m.content
      .filter((p: any) => p?.type !== 'image_url')
      .concat({ type: 'text', text: '（历史工具图片已省略以节省上下文；文字结果仍在，需要最新画面请以最新附图或当前可用的截图/观察动作为准。）' })
    folded++
    savedChars += Math.max(0, orig - JSON.stringify(m.content).length)
  }
  return { folded, savedChars }
}

/** 工具循环到关键轮数时的收尾引导（附加在最后一条工具结果后，不额外破坏消息角色交替）。 */
export function buildProgressNudge(toolRounds: number, modifiedFiles: string[], nudgesAt: number[] = [15, 30]): string {
  if (!nudgesAt.includes(toolRounds)) return ''
  const files = modifiedFiles.length ? modifiedFiles.slice(-6).join(', ') : '暂无'
  return `\n\n（系统进度提醒：本轮任务已执行 ${toolRounds} 轮工具。已改动文件：${files}。如果核心改动已完成，请立即运行构建/测试验证并给出最终总结；只在确有未解决的问题时继续探索。）`
}

/** 单条工具结果进入上下文前的统一预算（对齐 Codex 目录默认 truncation_policy tokens=10000 + 20% 序列化余量：20,000 字符混合中英文量级）。 */
export const TOOL_RESULT_MAX_CHARS = 20_000

/**
 * 工具结果统一预算：超长结果保头保尾截断，并告诉模型「怎么拿到更多」——
 * 换更窄的参数重调（offset/limit、更精确的 pattern、重定向到文件再 grep），
 * 而不是把上万字符的整段输出塞回上下文、让后面每一轮都为它重复付费。
 */
export function budgetToolResult(content: string, maxChars = TOOL_RESULT_MAX_CHARS): string {
  const text = String(content ?? '')
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.5)
  const tail = maxChars - head - 120
  const omitted = text.length - head - tail
  return `${text.slice(0, head)}\n…（工具结果过长，中间已省略 ${omitted} 字符。需要细节请用更精确的参数重新调用：ws_read_file 指定 offset/limit，ws_grep 缩小 pattern/path/include，命令输出重定向到文件后再 grep/分段读）…\n${text.slice(-tail)}`
}

/** 改完文件后是否还欠一次验证（用于收尾前的代码级检查，不依赖模型自觉）。 */
export function needsVerificationNudge(modifiedFiles: string[], lastWriteRound: number, lastVerifyRound: number): boolean {
  return modifiedFiles.length > 0 && lastWriteRound >= 0 && lastVerifyRound < lastWriteRound
}

/** 用户当轮明确禁止跑测试/构建时，后端不再强塞「还没运行验证」nudge（与 AGENT_SYSTEM「不要跑测试严格照办」对齐；不屏蔽真实 redVerify 与虚报拦截）。 */
export function userExplicitlyForbidsTestRun(text: string): boolean {
  return /不要跑测试|别跑测试|不要运行测试|别运行测试|不用跑测试|不需要跑测试|无需跑测试|无需测试|不要执行测试|不要跑构建|不用跑构建|不要运行构建/i.test(String(text || ''))
}

export function totalHistoryChars(messages: any[]): number {
  return (messages || []).reduce((n, m) => n + msgChars(m), 0)
}

/**
 * 进程重启恢复时修补悬空的 tool_calls：为没有对应 tool 结果的 call_id 补一条占位响应，
 * 避免上游报「tool_calls must be followed by tool messages」，同时明确告知模型该步骤未确认完成。
 */
export function repairDanglingToolCalls(messages: any[]): any[] {
  const out = (messages || []).map((m) => ({ ...m }))
  for (let i = 0; i < out.length; i++) {
    const m = out[i]
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue
    const answered = new Set<string>()
    let j = i + 1
    while (j < out.length && out[j]?.role === 'tool') {
      if (out[j].tool_call_id) answered.add(String(out[j].tool_call_id))
      j++
    }
    const missing = m.tool_calls.filter((tc: any) => tc?.id && !answered.has(String(tc.id)))
    if (missing.length) {
      out.splice(j, 0, ...missing.map((tc: any) => ({
        role: 'tool',
        tool_call_id: String(tc.id),
        content: '（应用重启，上一轮该工具调用未完成。请先用只读工具核对文件/命令当前状态，不要直接假设成功。）',
      })))
    }
  }
  return out
}

/**
 * Codex 式断点续跑：上一轮以停止/报错结束时，把已完成工具轨迹与未完成任务整理成 <turn_interrupted> 块。
 * 由调用方追加到最后一条用户消息尾部，既保住系统前缀缓存，又让「1 / 继续」能精准接上。
 */
export function buildResumeContext(history: any[]): string {
  if (!history.length) return ''
  // 发新消息（如「1」）时末尾是 user，中断的 assistant 在倒数第二条；resume 重发时末尾直接是 assistant。
  const tail = history[history.length - 1]
  const lastIdx = tail?.role === 'user' ? history.length - 2 : history.length - 1
  const last = history[lastIdx]
  if (last?.role !== 'assistant') return ''
  const how = last.interrupted || (last.error ? 'error' : '')
  if (!how) return ''
  let goal = ''
  for (let i = lastIdx - 1; i >= 0; i--) {
    if (history[i]?.role === 'user') {
      goal = typeof history[i].content === 'string' ? history[i].content : JSON.stringify(history[i].content)
      break
    }
  }
  const acts = Array.isArray(last.activity) ? last.activity : []
  const steps = acts.slice(-15).map((a: any) => {
    const bits = [`${a.kind || '操作'}: ${String(a.label || '').slice(0, 140)}`]
    if (a.cmd) bits.push(`cmd=${String(a.cmd).slice(0, 160)}`)
    if (typeof a.exit === 'number') bits.push(`exit=${a.exit}`)
    if (typeof a.added === 'number' || typeof a.removed === 'number') bits.push(`+${a.added || 0}/-${a.removed || 0}`)
    bits.push(a.ok === false ? '失败' : '成功')
    return `- ${bits.join(' | ')}`
  })
  const files = Array.isArray(last.wsFiles) ? last.wsFiles.filter((f: any) => f?.written).map((f: any) => f.path) : []
  const pending = Array.isArray(last.todo) ? last.todo.filter((t: any) => t && !t.done).map((t: any) => String(t.text || '')).slice(0, 8) : []
  const reason = how === 'stopped' ? '用户手动停止' : `出错中断（${String(last.error || '未知错误').slice(0, 200)}）`
  return [
    '<turn_interrupted>',
    `上一轮回答未正常完成：${reason}。`,
    goal ? `原始任务：${goal.slice(0, 500)}` : '',
    last.content ? `已输出正文（截断）：${String(last.content).slice(-600)}` : '',
    steps.length ? `已执行工具步骤：\n${steps.join('\n')}` : '（尚未产生工具调用）',
    files.length ? `已写入文件：${files.slice(0, 10).join('、')}` : '',
    pending.length ? `未完成清单：${pending.join('；')}` : '',
    '续跑规则：如果用户的新消息是在继续这个任务（如「1」「继续」「接着做」），请直接从断点继续，不要重复已成功的文件写入或命令；必要时先用只读工具核对文件当前状态再完成剩余步骤。如果用户明确换了新话题，忽略本块。',
    '</turn_interrupted>',
  ].filter(Boolean).join('\n')
}


// —— Completion gate（对齐 kimi-guard）：模型收尾时的「声明 vs 本地证据」对账 ——
// 模型常口头宣称「测试全部通过」「构建成功」却没真的跑过对应验证，或最近一次验证明明红着。
// 收尾前用它对账：声明的每个验证类别都必须有本轮改动之后跑过且退出码为 0 的证据。

export interface VerifyClaim {
  kind: VerifyKind
  label: string
  quote: string
}

const NEGATION_RE = /(?:未|没|没有|不曾|尚未|还没|并不|不是|无法|不能|失败)/

const CLAIM_RULES: { kind: VerifyKind; label: string; re: RegExp }[] = [
  {
    kind: 'test',
    label: '测试通过',
    re: /(?:全部|均|都|已)?(?:单元|集成|回归)?测试[^。！？!?\n]{0,10}(?:全部|均|都|已)?(?:通过|passed|全绿)|all tests passed|\d+\s*(?:个|条)?(?:测试|用例)[^。！？!?\n]{0,6}(?:全部|均)?通过/i,
  },
  {
    kind: 'build',
    label: '构建/编译通过',
    re: /(?:重新)?(?:构建|编译|打包)[^。！？!?\n]{0,10}(?:成功|通过|完成|succeeded|passed)|build\s+(?:succeeded|passed|completed)|编译通过|构建全绿/i,
  },
]

/** 从收尾正文里检出「验证通过」类正面声明；否定/失败语境（测试未通过、构建失败）不算。 */
export function detectVerifyClaims(text: string): VerifyClaim[] {
  const s = String(text || '')
  const out: VerifyClaim[] = []
  for (const rule of CLAIM_RULES) {
    const m = rule.re.exec(s)
    if (!m) continue
    const quote = String(m[0] || '').slice(0, 60)
    // 声明本身或紧邻前文带否定词 → 是失败描述，不是通过声明
    if (NEGATION_RE.test(quote)) continue
    const before = s.slice(Math.max(0, m.index - 8), m.index)
    if (NEGATION_RE.test(before)) continue
    out.push({ kind: rule.kind, label: rule.label, quote })
  }
  return out
}

export interface GateInput {
  /** 模型收尾正文 */
  text: string
  /** 本轮改过的文件（空 = 纯问答，不对账） */
  modifiedFiles: string[]
  lastWriteRound: number
  lastVerifyRound: number
  lastVerifyOk: boolean | null
  /** 最近一次改动之后跑过的验证类别集合 */
  verifyKinds: Set<string> | string[]
  /** 已拦截次数（达到 maxNudges 后放行，避免死循环） */
  nudgesUsed: number
  maxNudges?: number
}

export interface GateResult {
  block: boolean
  reason: '' | 'verify_failed' | 'missing_evidence'
  claims: VerifyClaim[]
  tip: string
}

export function completionGateCheck(inp: GateInput): GateResult {
  const empty: GateResult = { block: false, reason: '', claims: [], tip: '' }
  if (!inp.modifiedFiles.length) return empty
  const claims = detectVerifyClaims(inp.text)
  if (!claims.length) return empty
  if (inp.nudgesUsed >= (inp.maxNudges ?? 2)) return empty
  const kinds = inp.verifyKinds instanceof Set ? inp.verifyKinds : new Set(inp.verifyKinds)
  const verifiedAfterWrite = inp.lastWriteRound >= 0 && inp.lastVerifyRound >= inp.lastWriteRound
  if (verifiedAfterWrite && inp.lastVerifyOk === false) {
    return {
      block: true,
      reason: 'verify_failed',
      claims,
      tip: `（系统提示：收尾拦截——你宣称「${claims[0]!.quote}」，但本轮最近一次验证命令（第 ${inp.lastVerifyRound} 轮）退出码非 0，证据与结论矛盾。先按报错修复并重新验证到绿，再汇报通过；如果确认是既有问题或环境限制，就如实写明失败项，删掉「通过」类结论。）`,
    }
  }
  const missing = claims.filter((c) => !kinds.has(c.kind))
  if (missing.length) {
    const names = missing.map((c) => c.label).join('、')
    const have = kinds.size ? [...kinds].join(' / ') : '（无）'
    return {
      block: true,
      reason: 'missing_evidence',
      claims: missing,
      tip: `（系统提示：收尾拦截——你宣称「${names}」，但本轮改动之后没有对应的验证证据（已跑过的验证类别：${have}）。现在用 ws_run_command 跑对应验证命令，拿到退出码 0 再收尾；确实跑不了就如实说明未验证，不要口头宣称通过。）`,
    }
  }
  return empty
}

/** 同一文件旧版本全文写入参数折叠：只保留该文件最后一次 ws_write_file 全文，更早写后再被 edit 覆盖的旧全文折叠为合法 JSON，防过期代码误导模型。 */
export function foldSupersededWriteArgs(messages: any[], minChars = 1500): { folded: number; savedChars: number } {
  const lastWriteByPath = new Map<string, number>()
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue
    for (const tc of m.tool_calls) {
      if (tc?.function?.name !== 'ws_write_file') continue
      try {
        const o = JSON.parse(tc.function.arguments || '{}')
        if (o.path) lastWriteByPath.set(String(o.path), i)
      } catch { /* ignore */ }
    }
  }
  let folded = 0, savedChars = 0
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue
    let changed = false
    const nextCalls = m.tool_calls.map((tc: any) => {
      if (tc?.function?.name !== 'ws_write_file') return tc
      const raw = tc.function.arguments
      if (typeof raw !== 'string' || raw.length <= minChars || raw.includes('旧版本全文已折叠')) return tc
      let obj: any
      try { obj = JSON.parse(raw) } catch { return tc }
      const p = obj && obj.path ? String(obj.path) : ''
      if (!p || lastWriteByPath.get(p) === i) return tc // 只留每文件最新一次全文写入
      const nextObj = { ...obj, content: `[旧版本全文已折叠：${p} 后续已有新写入/编辑版本，勿拿旧全文作编辑 old 依据；看现况请 ws_read_file]` }
      const nextRaw = JSON.stringify(nextObj)
      folded++
      savedChars += raw.length - nextRaw.length
      changed = true
      return { ...tc, function: { ...tc.function, arguments: nextRaw } }
    })
    if (changed) messages[i] = { ...m, tool_calls: nextCalls }
  }
  return { folded, savedChars }
}

/** 折叠较早 assistant.tool_calls 里的大参数（写文件正文等），保留路径/键名/参数结构为合法 JSON。 */
export function foldStaleToolCallArgs(messages: any[], keepRecentBatches = 2, maxArgChars = 1200, opts?: { protectWriteCode?: boolean }): { folded: number; savedChars: number } {
  const batchIdx: number[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) batchIdx.push(i)
  }
  if (batchIdx.length <= keepRecentBatches) return { folded: 0, savedChars: 0 }
  const stale = new Set(batchIdx.slice(0, -keepRecentBatches))
  let folded = 0
  let savedChars = 0
  for (const i of stale) {
    const m = messages[i]
    let changed = false
    const nextCalls = m.tool_calls.map((tc: any) => {
      const raw = tc?.function?.arguments
      if (typeof raw !== 'string' || raw.length <= maxArgChars || raw.includes('[旧参数已折叠')) return tc
      if (opts?.protectWriteCode && (tc.function?.name === 'ws_write_file' || tc.function?.name === 'ws_edit_file' || tc.function?.name === 'apply_patch')) return tc
      let obj: any
      try { obj = JSON.parse(raw) } catch { return tc }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return tc
      const nextObj: Record<string, any> = { ...obj }
      let touched = false
      for (const [k, v] of Object.entries(nextObj)) {
        if (typeof v === 'string' && v.length > 600 && k !== 'path') {
          nextObj[k] = `${v.slice(0, 200)}…[旧参数已折叠：原 ${v.length} 字，已执行写入，勿重复执行；需核对请重读文件]`
          touched = true
        } else if (Array.isArray(v) && JSON.stringify(v).length > 2000) {
          nextObj[k] = `[旧数组参数已折叠，原 ${v.length} 项]`
          touched = true
        }
      }
      if (!touched) return tc
      const nextRaw = JSON.stringify(nextObj)
      if (nextRaw.length >= raw.length) return tc
      changed = true
      folded++
      savedChars += raw.length - nextRaw.length
      return { ...tc, function: { ...tc.function, arguments: nextRaw } }
    })
    if (changed) messages[i] = { ...m, tool_calls: nextCalls }
  }
  return { folded, savedChars }
}

/** 跨用户轮折叠旧附件正文：最近一条带附件的用户消息保持全文，更早附件保头尾索引避免每轮全价重发。 */
export function foldOldAttachmentText(messages: any[], keepLastAttachmentMsgs = 1): { folded: number } {
  const idxs: number[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    const has = Array.isArray(m.content)
      ? m.content.some((p: any) => p?.type === 'text' && String(p.text || '').includes('【附件文件：'))
      : typeof m.content === 'string' && m.content.includes('【附件文件：')
    if (has) idxs.push(i)
  }
  if (idxs.length <= keepLastAttachmentMsgs) return { folded: 0 }
  const stale = new Set(idxs.slice(0, -keepLastAttachmentMsgs))
  const foldText = (txt: string): string => txt.replace(/【附件文件：([^\n]+)】\n([\s\S]*?)(?=\n\n【附件文件：|$)/g, (whole, title, body: string) => {
    if (body.length <= 900 || body.includes('（旧附件已折叠')) return whole
    return `【附件文件：${title}】\n（旧附件已折叠，原 ${body.length} 字符，仅留首尾索引）\n${body.slice(0, 350)}\n…（旧附件正文已省略）…\n${body.slice(-200)}`
  })
  let folded = 0
  for (const i of stale) {
    const m = messages[i]
    if (typeof m.content === 'string') {
      const next = foldText(m.content)
      if (next !== m.content) { messages[i] = { ...m, content: next }; folded++ }
    } else if (Array.isArray(m.content)) {
      let ch = false
      const next = m.content.map((p: any) => {
        if (p?.type !== 'text' || typeof p.text !== 'string') return p
        const nt = foldText(p.text)
        if (nt !== p.text) { ch = true; return { ...p, text: nt } }
        return p
      })
      if (ch) { messages[i] = { ...m, content: next }; folded++ }
    }
  }
  return { folded }
}

/**
 * 按完整消息组把单轮上下文收缩到目标 token 预算内：先折叠旧工具输出与旧工具参数，
 * 仍超预算则按「(user 或 assistant) 及其连续 tool 回执」整组从旧到新淘汰，绝不产生孤儿 tool 或半截 tool_calls。
 */
export function shrinkMessagesToTokenBudget(
  messages: any[],
  targetTokens: number,
  measure: (m: any) => number,
  opts?: { extraNote?: string },
): { messages: any[]; dropped: number; droppedMessages: any[] } {
  let sysN = 0
  while (sysN < messages.length && messages[sysN]?.role === 'system') sysN++
  const sysPart = messages.slice(0, sysN)
  const work = messages.slice(sysN).map((m) => ({ ...m }))
  foldStaleToolOutputs(work, 1, 500)
  foldStaleToolCallArgs(work, 1, 900)
  foldSupersededWriteArgs(work)

  const totalTok = (arr: any[]) => arr.reduce((n, m) => n + measure(m), 0)
  if (sysN === work.length + sysN || totalTok(work) <= targetTokens) {
    return { messages: [...sysPart, ...work], dropped: 0, droppedMessages: [] }
  }

  const groups: any[][] = []
  for (const m of work) {
    if (!groups.length) { groups.push([m]); continue }
    const prevLast = groups[groups.length - 1]![groups[groups.length - 1]!.length - 1]
    const isToolImageUser = m.role === 'user' && Array.isArray(m.content)
      && m.content.some((p: any) => p?.type === 'text' && String(p.text || '').startsWith('【工具图片结果】'))
    const startsNew = m.role === 'assistant' || (m.role === 'user' && !(isToolImageUser && prevLast?.role === 'tool'))
    if (startsNew) groups.push([m])
    else groups[groups.length - 1]!.push(m)
  }

  let lastUserGroup = -1
  for (let i = 0; i < groups.length; i++) {
    if (groups[i]!.some((m) => m.role === 'user')) lastUserGroup = i
  }

  const keep = new Set<number>()
  let acc = 0
  for (let i = groups.length - 1; i >= 0; i--) {
    const gTok = totalTok(groups[i]!)
    if (keep.size > 0 && acc + gTok > targetTokens) continue
    keep.add(i)
    acc += gTok
  }
  if (lastUserGroup >= 0 && !keep.has(lastUserGroup) && groups.length <= 12) keep.add(lastUserGroup)

  const keptGroups: any[] = []
  const droppedMessages: any[] = []
  for (let i = 0; i < groups.length; i++) {
    if (keep.has(i)) keptGroups.push(...groups[i]!)
    else droppedMessages.push(...groups[i]!)
  }
  const dropped = droppedMessages.length
  let goalAnchor = ''
  for (const m of droppedMessages) {
    if (m?.role === 'user') {
      const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')
      if (!txt.startsWith('【工具图片结果】')) { goalAnchor = txt.slice(0, 1200); break }
    }
  }
  const notice = [
    `【单轮上下文自动收缩交接】较早的 ${dropped} 条工具/过程消息已整组移出当前上下文（旧参数已先折叠），当前保留最近完整工具步骤与结果；不要重复读取或重做已完成的写入，基于最新结果推进。`,
    goalAnchor ? `【原始目标锚点】${goalAnchor}` : '',
    opts?.extraNote || '',
  ].filter(Boolean).join('\n\n')
  // 用 user 角色而非插在历史中段 system：Anthropic 转换会把非首位 system 并入 system 前缀导致整段缓存失效
  const out = [
    ...sysPart,
    ...(notice ? [{ role: 'user', content: notice }] : []),
    ...keptGroups,
  ]
  return { messages: out, dropped, droppedMessages }
}
