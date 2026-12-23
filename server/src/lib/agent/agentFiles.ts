// 自定义 Agent 文件（Kimi Code 式）：Markdown frontmatter + 多作用域发现 + 工具白名单/禁止列表。
// 作用域优先级：项目 > 用户 > 内置；同名高优先级胜出。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { parseFrontmatter } from './skills.js'

export interface AgentFile {
  name: string
  description: string
  whenToUse: string
  override: boolean
  tools: string[]
  disallowedTools: string[]
  subagents: string[]
  body: string
  source: string
  path: string
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,48}$/i
function listMd(dir: string): string[] {
  const out: string[] = []
  if (!dir || !existsSync(dir)) return out
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) out.push(...listMd(p))
      else if (e.name.toLowerCase().endsWith('.md')) out.push(p)
    }
  } catch { /* ignore */ }
  return out
}

export function parseAgentMd(text: string, source = '', path = ''): AgentFile | null {
  const { meta, body } = parseFrontmatter(text)
  let name = String(meta.name || '').trim()
  if (!name && path) name = path.split(/[\\/]/).pop()!.replace(/\.md$/i, '')
  if (!name || !NAME_RE.test(name) || !body.trim()) return null
  const asList = (v: any): string[] => {
    if (Array.isArray(v)) return v.map(String).filter(Boolean)
    if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean)
    return []
  }
  return {
    name,
    description: String(meta.description || '').slice(0, 500),
    whenToUse: String(meta.whentouse || meta.when_to_use || '').slice(0, 300),
    override: meta.override === true || String(meta.override || '').toLowerCase() === 'true',
    tools: asList(meta.tools),
    disallowedTools: asList(meta.disallowedtools || meta.disallowed_tools),
    subagents: asList(meta.subagents),
    body: body.trim(),
    source, path,
  }
}

/** 发现所有自定义 Agent 文件；同名按优先级覆盖（项目 > 用户） */
export function discoverAgentFiles(opts: { dataDir?: string; workspacePath?: string; homeDir?: string }): AgentFile[] {
  const found = new Map<string, AgentFile>()
  const add = (dir: string, source: string) => {
    for (const p of listMd(dir)) {
      try {
        const a = parseAgentMd(readFileSync(p, 'utf8'), source, p)
        if (!a) continue
        // 先发现的优先级低，后发现的覆盖（所以按 用户 → 项目 顺序）
        found.set(a.name, a)
      } catch { /* ignore */ }
    }
  }
  const home = opts.homeDir || process.env.USERPROFILE || process.env.HOME || ''
  add(join(home, '.agents', 'agents'), 'user')
  add(join(home, '.kimi-code', 'agents'), 'user')
  if (opts.dataDir) add(join(opts.dataDir, 'agents'), 'user')
  if (opts.workspacePath) {
    add(join(opts.workspacePath, '.agents', 'agents'), 'project')
    add(join(opts.workspacePath, '.kimi-code', 'agents'), 'project')
  }
  return [...found.values()]
}

/** 按工具名 glob 匹配（mcp__server__* 支持通配） */
function toolMatch(pattern: string, name: string): boolean {
  if (pattern === '*') return true
  if (pattern.includes('*')) {
    const re = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i')
    return re.test(name)
  }
  return pattern === name
}

/** 把 agent 的工具白名单/禁止列表应用到工具集 */
export function applyAgentTools(agent: AgentFile, tools: any[]): any[] {
  if (!agent.tools.length && !agent.disallowedTools.length) return tools
  return tools.filter((t: any) => {
    const name = String(t?.function?.name || '')
    if (agent.tools.length && !agent.tools.some((p) => toolMatch(p, name))) return false
    if (agent.disallowedTools.some((p) => toolMatch(p, name))) return false
    return true
  })
}
