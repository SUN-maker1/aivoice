// 办公室角色权限、能力包与计划解析：纯函数，不依赖 chat.ts（避免循环引用）。
import { isAbsolute, relative, resolve } from 'node:path'
import { READ_ONLY_TOOLS } from '../agent/planmode.js'
import { patchTargetPaths } from '../tools/applyPatch.js'

type Cfg = Record<string, any>

export const OFFICE_CAPABILITIES: Array<{ id: string; label: string; desc: string; icon: string; tools: string[] }> = [
  {
    id: 'files_read', label: '文件与代码读取', icon: 'folder', desc: '浏览目录、读文件、搜索代码与查看 Git 状态',
    tools: ['ws_list_dir', 'ws_read_file', 'ws_grep', 'ws_glob', 'ws_symbols', 'ws_find', 'ws_definition', 'ws_references', 'ws_diagnostics', 'ws_git'],
  },
  {
    id: 'files_write', label: '文件编辑', icon: 'edit', desc: '新建与修改工作区文件（受权限档约束）',
    tools: ['ws_write_file', 'ws_edit_file', 'apply_patch', 'ws_replace_in_files'],
  },
  {
    id: 'shell', label: '运行命令与测试', icon: 'terminal', desc: '执行构建、测试和脚本命令',
    tools: ['ws_run_command'],
  },
  {
    id: 'web', label: '联网检索', icon: 'globe', desc: '搜索网页与读取网页正文',
    tools: ['web_search', 'agent_search', 'read_url', 'deep_research'],
  },
  {
    id: 'kb', label: '知识库与文档', icon: 'file', desc: '检索知识库、读取 PDF 与表格',
    tools: ['search_knowledge', 'ws_pdf_page', 'ws_sheet_query'],
  },
  {
    id: 'browser', label: '浏览器与预览', icon: 'monitor', desc: '预览页面、操作预览浏览器',
    tools: ['ws_browser', 'ws_preview'],
  },
  {
    id: 'mcp', label: 'MCP 扩展工具', icon: 'cpu', desc: '调用已配置的 MCP 服务工具',
    tools: ['mcp__*'],
  },
]

const CAP_MAP = new Map(OFFICE_CAPABILITIES.map((c) => [c.id, c]))

export const COMMON_OFFICE_TOOLS = [
  'todo_write', 'use_skill', 'ask_choice', 'ws_progress', 'ws_recall', 'ws_tool_search', 'current_time', 'calculator',
]

const READ_EXTRAS = new Set(['ws_progress', 'ws_task_list', 'ws_usage', 'ws_recall'])
const GIT_READ_ACTIONS = new Set(['status', 'diff', 'log', 'show', 'branch', 'remote', 'rev-parse', 'blame'])

export function toolMatchesPattern(name: string, pattern: string): boolean {
  const p = String(pattern || '').trim()
  if (!p) return false
  if (p === '*') return true
  if (!p.includes('*')) return name === p
  const esc = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${esc}$`).test(name)
}

export function resolveCapabilityTools(capabilities: unknown, customTools?: unknown): string[] {
  const caps = Array.isArray(capabilities) ? capabilities.map(String) : []
  const custom = Array.isArray(customTools) ? customTools.map(String) : []
  const out = new Set<string>()
  for (const cap of caps) {
    const spec = CAP_MAP.get(cap)
    if (spec) for (const t of spec.tools) out.add(t)
  }
  for (const t of custom) {
    const clean = t.trim().slice(0, 100)
    if (clean) out.add(clean)
  }
  if (out.size) for (const t of COMMON_OFFICE_TOOLS) out.add(t)
  return [...out]
}

export function isOfficeReadOnlyTool(name: string, args: Cfg = {}): boolean {
  if (name === 'ws_git') {
    const action = String(args.action || args.op || 'status').trim().toLowerCase()
    return GIT_READ_ACTIONS.has(action)
  }
  if (READ_EXTRAS.has(name)) return true
  if (name === 'ws_agent' || name === 'ws_agents') return false
  return READ_ONLY_TOOLS.has(name)
}

/** 角色权限档 → 主循环权限刻度（只写进本轮 body，不改 config.json）。 */
export function officePermMode(body: Cfg): string | null {
  const raw = String(body?.office_perm_mode || '').trim().toLowerCase()
  if (raw === 'readonly') return 'plan'
  if (raw === 'ask') return 'default'
  if (raw === 'auto') return 'auto'
  return null
}

export function officeToolGate(body: Cfg, name: string, args: Cfg = {}): { ok: boolean; reason: string } {
  if (body?.office_meta_task === true && name === 'ask_choice') {
    return { ok: false, reason: '当前是自动审阅/汇总收尾任务，禁止弹出向用户提问的卡片（无人值守会导致整单卡死）。请直接基于手头材料给出最终结论或 JSON，把不确定的地方写进风险或意见字段，不要再次调用 ask_choice。' }
  }
  const mode = String(body?.office_perm_mode || '').trim().toLowerCase()
  if (mode === 'readonly' && !isOfficeReadOnlyTool(name, args)) {
    return { ok: false, reason: `该办公室角色处于「只读调研」权限，${name} 属于写操作，已被拦截。请把建议写进汇报交给主管或用户执行。` }
  }
  if (Array.isArray(body?.tool_allow)) {
    const allow: string[] = body.tool_allow.map(String)
    if (!allow.some((p) => toolMatchesPattern(name, p))) {
      return { ok: false, reason: `该角色未被授予 ${name} 工具权限，本次未执行。请用已有能力完成，或在汇报中说明所需权限。` }
    }
  }
  if (OFFICE_WRITE_SCOPE_TOOLS.has(name) && Array.isArray(body?.write_scopes) && body.write_scopes.length) {
    const targets = extractWriteTargetPaths(name, args, body)
    // schema 过滤时 args 为空不拦；真正执行且带目标路径时逐项校验写入范围
    if (targets.length) {
      const bad = targets.find((p) => !pathMatchesScope(p, body.write_scopes.map(String)))
      if (bad) {
        const allowedText = body.write_scopes.join('、')
        return { ok: false, reason: `目标文件「${bad}」超出本任务的写入范围（仅允许写：${allowedText}）。请在自己负责的范围内交付文件，或在汇报中写明建议由负责该区域的同学修改。` }
      }
    }
  }
  return { ok: true, reason: '' }
}

const OFFICE_WRITE_SCOPE_TOOLS = new Set(['ws_write_file', 'ws_edit_file', 'apply_patch', 'ws_replace_in_files', 'ws_notebook_edit'])

export function extractWriteTargetPaths(name: string, args: Cfg, body: Cfg = {}): string[] {
  const rawPaths: string[] = []
  if (typeof args?.path === 'string' && args.path.trim()) rawPaths.push(args.path.trim())
  if (Array.isArray(args?.paths)) {
    for (const p of args.paths) if (typeof p === 'string' && p.trim()) rawPaths.push(p.trim())
  }
  if (typeof args?.file_path === 'string' && args.file_path.trim()) rawPaths.push(args.file_path.trim())
  if (name === 'apply_patch' && typeof args?.patch === 'string') {
    rawPaths.push(...patchTargetPaths(args.patch))
  }
  return rawPaths.map((p) => normalizeWorkspaceRelPath(p, String(body?.office_ws_base || ''))).filter(Boolean)
}

export function normalizeWorkspaceRelPath(p: string, wsBase = ''): string {
  let rel = String(p || '').trim().replace(/\\/g, '/')
  if (isAbsolute(String(p || '')) || /^[a-zA-Z]:[\\/]/.test(String(p || ''))) {
    const base = String(wsBase || '').replace(/\\/g, '/')
    if (base) rel = relative(resolve(base), resolve(String(p))).replace(/\\/g, '/')
  }
  rel = rel.replace(/^\.\//, '').replace(/^\/+/, '')
  return rel.includes('..') ? '' : rel
}

export function globToRegExp(pattern: string): RegExp {
  const p = String(pattern || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  let out = ''
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]!
    if (ch === '*') {
      if (p[i + 1] === '*') {
        i++
        if (p[i + 1] === '/') { i++; out += '(?:[^/]+/)*' } else out += '.*'
      } else out += '[^/]*'
    } else if (ch === '?') out += '[^/]'
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`, 'i')
}

export function pathMatchesScope(relPath: string, patterns: string[]): boolean {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase()
  if (!rel) return false
  for (const raw of patterns) {
    const p = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
    if (!p) continue
    if (!p.includes('*') && !p.includes('?')) {
      const dir = p.replace(/\/+$/, '').toLowerCase()
      if (rel === dir || rel.startsWith(dir + '/')) return true
      continue
    }
    if (globToRegExp(p).test(rel)) return true
  }
  return false
}

/** 粗粒度任务级写入范围重叠检测：用于调度器避免两个执行中的任务同时改同一目录/文件。 */
export function writeScopesOverlap(a: string[], b: string[]): string | null {
  const listA = (a || []).map((s) => String(s || '').trim().replace(/\\/g, '/')).filter(Boolean)
  const listB = (b || []).map((s) => String(s || '').trim().replace(/\\/g, '/')).filter(Boolean)
  for (const x of listA) {
    for (const y of listB) {
      const xWild = x.includes('*') || x.includes('?')
      const yWild = y.includes('*') || y.includes('?')
      if (!xWild && !yWild) {
        const nx = x.replace(/\/+$/, '').toLowerCase()
        const ny = y.replace(/\/+$/, '').toLowerCase()
        if (nx === ny || nx.startsWith(ny + '/') || ny.startsWith(nx + '/')) return x
        continue
      }
      const dirOf = (p: string) => {
        const star = p.search(/[*?]/)
        const head = star < 0 ? p : p.slice(0, star)
        const slash = head.lastIndexOf('/')
        return (slash < 0 ? '' : head.slice(0, slash + 1)).toLowerCase()
      }
      const dx = dirOf(x)
      const dy = dirOf(y)
      if (!dx || !dy || dx.startsWith(dy) || dy.startsWith(dx)) return `${x} ∩ ${y}`
    }
  }
  return null
}

export function filterOfficeToolSpecs(specs: any[], body: Cfg): any[] {
  if (!Array.isArray(specs)) return specs
  if (body?.office_perm_mode === undefined && body?.tool_allow === undefined) return specs
  return specs.filter((t) => {
    const name = String(t?.function?.name || '')
    return name ? officeToolGate(body, name, {}).ok : false
  })
}

export function foldStaleOfficeHistory<T extends Cfg>(selected: T[]): T[] {
  const asstIdx = selected.map((m, i) => (m.role === 'assistant' ? i : -1)).filter((i) => i >= 0)
  const keepFull = new Set(asstIdx.slice(-2))
  return selected.map((m, i) => {
    if (m.role !== 'assistant' || keepFull.has(i)) return m
    const c = String(m.content || '')
    if (c.length <= 1400) return m
    return { ...m, content: c.slice(0, 900) + '\n…（较早交付细节已折叠，完整报告见原任务记录）…\n' + c.slice(-300) }
  })
}

/** 当计划 JSON 因 max_tokens 被截断时，抢救数组中已完整闭合的 subtasks 对象（字符串感知的括号深度扫描）。 */
export function salvagePartialPlan(text: string): Cfg | null {
  const s = String(text || '')
  const m = s.match(/"(?:subtasks|tasks)"\s*:\s*\[/)
  if (!m || m.index === undefined) return null
  const arrStart = s.indexOf('[', m.index)
  if (arrStart < 0) return null
  const objs: Cfg[] = []
  let depth = 0, start = -1, inStr = false, esc = false
  for (let i = arrStart + 1; i < s.length && objs.length < 8; i++) {
    const ch = s[i]!
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') { if (depth === 0) start = i; depth++ }
    else if (ch === '}') {
      if (depth > 0) {
        depth--
        if (depth === 0 && start >= 0) {
          try { const o = JSON.parse(s.slice(start, i + 1)); if (o && typeof o === 'object' && !Array.isArray(o)) objs.push(o) } catch { /* skip */ }
          start = -1
        }
      }
    } else if (ch === ']' && depth === 0) break
  }
  if (!objs.length) return null
  let summary = ''
  const sm = s.match(/"summary"\s*:\s*"((?:\\.|[^"\\])*)"/)
  if (sm) { try { summary = JSON.parse('"' + sm[1] + '"') } catch { summary = sm[1] || '' } }
  return { summary, subtasks: objs }
}

export interface OfficeRouteDomain { key: string; kw: RegExp; roleRe: RegExp; caps: string[] }
export const OFFICE_ROUTE_DOMAINS: OfficeRouteDomain[] = [
  { key: 'code', kw: /(后端|服务端|接口|API|数据库|SQL|算法|爬虫|微服务|鉴权|代码|编程|Python|Node\.js|Node|TypeScript|Go语言|Java)/i, roleRe: /(后端|架构|全栈|服务端)/, caps: ['files_write', 'shell'] },
  { key: 'frontend', kw: /(前端|网页开发|页面开发|Vue|React|组件开发|H5|小程序|交互原型|前端页面|界面实现|落地页|官网搭建|Web页面|HTML)/i, roleRe: /(前端|原型)/, caps: ['files_write', 'shell'] },
  { key: 'design', kw: /(UI|视觉|海报|配色|排版|图标设计|封面设计|设计稿|主视觉|品牌色|Logo|版式|界面风格|视觉规范)/i, roleRe: /(视觉|设计|UI)/i, caps: ['files_write', 'web'] },
  { key: 'qa', kw: /(测试|审阅|验收|挑刺|代码审查|查bug|找bug|回归测试|缺陷排查|质量检查|跑测试)/i, roleRe: /(质量|测试|审阅|风控|核查|审校)/, caps: ['shell', 'files_read'] },
  { key: 'research', kw: /(调研|竞品|查资料|检索|搜索资料|行业分析|趋势|政策|来源核实|数据分析|市场分析|文献|对比分析)/, roleRe: /(调研|分析|研究|数据)/, caps: ['web', 'kb'] },
  { key: 'copy', kw: /(文案|宣传语|推文|小红书|公众号|广告语|slogan|演讲稿|口播稿|台词)/i, roleRe: /(文案|策划|内容创作|撰稿)/, caps: ['files_write', 'web'] },
  { key: 'ops', kw: /(运维|部署上线|环境巡检|批处理|流水线|自动化脚本)/, roleRe: /(运维|自动化)/, caps: ['shell'] },
]

/** 自动分流纯函数：优先派给专长匹配且有相应工具能力的空闲非主管成员；跨多工种生产目标才交主管拆单。 */
export function routeAutoDecision(
  prompt: string,
  chars: Array<Record<string, any>>,
  opts: { runningIds?: Set<string>; managerId?: string } = {},
): { mode: 'direct' | 'manager'; targetIds: string[]; reason: string } | null {
  const text = String(prompt || '')
  if (!text.trim() || !chars.length) return null
  const matched = OFFICE_ROUTE_DOMAINS.filter((d) => d.kw.test(text))
  const prodKeys = new Set(matched.map((d) => d.key).filter((k) => ['code', 'frontend', 'design'].includes(k)))
  const strongPlan = /(全流程|端到端|拆解|分工|主管拆单|主管统筹|多角色|团队协作|跨部门|完整(项目|系统|产品|应用)|从(需求|产品|设计).{0,12}到)/
  const multiCraft = prodKeys.size >= 2 && /(开发|实现|做一|做一个|搭建|设计并|落地|完成|产出)/.test(text)
  if (strongPlan.test(text) || multiCraft) {
    const pool = chars.map((c) => c.id)
    return { mode: 'manager', targetIds: pool, reason: '多工种协作目标，交主管拆单并行推进' }
  }
  const nonMgr = chars.filter((c) => !c.isManager)
  if (!nonMgr.length || !matched.length) return null
  let best: (typeof chars)[number] | null = null
  let bestScore = 0
  for (const c of nonMgr) {
    const roleText = `${c.role || ''} ${c.specialty || ''}`
    const caps = Array.isArray(c.capabilities) ? c.capabilities : []
    let score = 0
    for (const d of matched) {
      if (d.roleRe.test(String(c.role || ''))) score += 12
      else if (d.roleRe.test(roleText)) score += 5
      if (d.caps.some((cap) => caps.includes(cap))) score += 2
    }
    if (score <= 0) continue
    if (opts.runningIds?.has(c.id)) score -= 3
    if (score > bestScore) { bestScore = score; best = c }
  }
  if (best && bestScore >= 8) return { mode: 'direct', targetIds: [best.id], reason: `匹配专长工具能力：${best.name}` }
  return null
}

export interface PlanCharacterRef {
  id: string
  name: string
  role?: string
  specialty?: string
}

export interface NormalizedPlanItem {
  title: string
  prompt: string
  expected: string
  assigneeId: string
  dependsOn: number[]
  writeScopes?: string[]
}

export interface NormalizedOfficePlan {
  summary: string
  items: NormalizedPlanItem[]
}

export function extractJsonObject(text: string): Cfg | null {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const candidates = [raw]
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(raw.slice(start, end + 1))
  for (const c of candidates) {
    try {
      const v = JSON.parse(c)
      if (v && typeof v === 'object' && !Array.isArray(v)) return v
    } catch { /* try next */ }
  }
  return null
}

function resolveAssignee(ref: unknown, pool: PlanCharacterRef[]): string {
  const s = String(ref || '').trim().toLowerCase()
  if (s) {
    const exact = pool.find((c) => c.id.toLowerCase() === s || c.name.toLowerCase() === s)
    if (exact) return exact.id
    const partial = pool.find((c) =>
      (c.name && (s.includes(c.name.toLowerCase()) || c.name.toLowerCase().includes(s)))
      || (c.role && s.length >= 2 && s.includes(String(c.role).toLowerCase().slice(0, 4))),
    )
    if (partial) return partial.id
  }
  return ''
}

/** 清洗主管 LLM 输出：依赖只允许指向更靠前的下标，保证 DAG 无环且可串行调度。 */
export function normalizeOfficePlan(
  parsed: Cfg | null,
  opts: { pool: PlanCharacterRef[]; all: PlanCharacterRef[]; maxTasks?: number; fallbackSummary?: string },
): NormalizedOfficePlan {
  const pool = opts.pool.length ? opts.pool : opts.all
  if (!pool.length) throw new Error('办公室还没有可执行任务的成员')
  const maxTasks = Math.max(1, Math.min(8, opts.maxTasks || 6))
  const rawItems: any[] = Array.isArray(parsed?.subtasks) ? parsed!.subtasks
    : Array.isArray(parsed?.tasks) ? parsed!.tasks : []
  const items: NormalizedPlanItem[] = []
  for (let i = 0; i < rawItems.length && items.length < maxTasks; i++) {
    const r = rawItems[i] || {}
    const prompt = String(r.prompt || r.task || r.instruction || '').trim().slice(0, 6000)
    const title = String(r.title || r.name || prompt.split('\n')[0] || '').trim().slice(0, 80)
    if (!prompt || !title) continue
    const curIndex = items.length
    const depsRaw = Array.isArray(r.dependsOn) ? r.dependsOn : Array.isArray(r.depends_on) ? r.depends_on : Array.isArray(r.deps) ? r.deps : []
    const depSet = new Set<number>()
    for (const d of depsRaw) {
      let n = Number(d)
      if (typeof d === 'string' && /^[A-Za-z_-]+T\d+$/i.test(d)) n = Number(d.replace(/\D/g, '')) - 1
      if (Number.isInteger(n) && n >= 0 && n < curIndex) depSet.add(n)
    }
    const resolved = resolveAssignee(r.assigneeId || r.assignee || r.owner || r.role, pool)
    const assigneeId = resolved || pool[curIndex % pool.length]!.id
    const scopesRaw = Array.isArray(r.writeScopes) ? r.writeScopes : Array.isArray(r.write_scopes) ? r.write_scopes : Array.isArray(r.scopes) ? r.scopes : []
    const writeScopes = (scopesRaw as unknown[]).map((s) => String(s || '').trim().slice(0, 120)).filter(Boolean).slice(0, 8)
    items.push({
      title,
      prompt,
      expected: String(r.expected || r.deliverable || r.output || '').trim().slice(0, 500),
      assigneeId,
      dependsOn: [...depSet].sort((a, b) => a - b),
      ...(writeScopes.length ? { writeScopes } : {}),
    })
  }
  if (!items.length) throw new Error('主管没有拆出有效子任务')
  return {
    summary: String(parsed?.summary || opts.fallbackSummary || '团队协同计划').trim().slice(0, 600),
    items,
  }
}

export function selectOfficeHistory<T extends Cfg>(
  history: T[],
  contextTurns: number,
  maxTokens: number,
  estTokens: (s: unknown) => number,
): { selected: T[]; dropped: number } {
  const valid = history.filter((m) => (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim())
  const turnLimit = Math.max(1, Math.min(80, Math.trunc(contextTurns) || 16))
  const tail = valid.slice(-turnLimit * 2)
  const chosen: T[] = []
  let acc = 0
  const budget = Math.max(1500, Math.trunc(maxTokens) || 24000)
  for (let i = tail.length - 1; i >= 0; i--) {
    const m = tail[i]!
    const t = estTokens(m.content)
    if (chosen.length && acc + t > budget) break
    chosen.unshift(m)
    acc += t
  }
  while (chosen.length > 1 && chosen[0]!.role === 'assistant') chosen.shift()
  return { selected: chosen, dropped: valid.length - chosen.length }
}
