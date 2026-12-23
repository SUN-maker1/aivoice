// 技能系统（对齐 ios/skills.py）：frontmatter 解析 + 项目发现 + 渐进披露。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, relative, posix } from 'node:path'

const MAX_SKILL_CHARS = 30_000
const META_BUDGET = 6000

export function parseFrontmatter(text: string): { meta: Record<string, any>; body: string } {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim()
  const meta: Record<string, any> = {}
  let body = raw
  const m = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/)
  if (!m) return { meta, body: raw }
  const fm = m[1] ?? ''
  body = raw.slice(m[0].length).trim()
  const lines = fm.split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const km = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/)
    if (!km) { i++; continue }
    const key = (km[1] ?? '').trim().toLowerCase()
    const val = (km[2] ?? '').trim()
    if (['|', '|-', '>', '>-'].includes(val)) {
      const block: string[] = []
      i++
      while (i < lines.length && (!(lines[i] ?? '').trim() || /^[ \t]/.test(lines[i] ?? ''))) {
        block.push((lines[i] ?? '').trim())
        i++
      }
      meta[key] = block.join(val.startsWith('|') ? '\n' : ' ').trim()
      continue
    }
    if (val.startsWith('[') && val.endsWith(']')) {
      meta[key] = val.slice(1, -1).split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
    } else {
      meta[key] = val.replace(/^["']|["']$/g, '')
    }
    i++
  }
  return { meta, body }
}

export function skillFromMd(text: string, source = '', path = ''): Record<string, any> {
  const { meta, body } = parseFrontmatter(text)
  let name = String(meta.name || '').trim().slice(0, 60)
  if (!name) {
    const h1 = body.match(/^#\s+(.+)$/m)
    name = h1 ? (h1[1] ?? '').trim().slice(0, 60) : (path ? dirname(path).split(/[\\/]/).pop() || '' : '')
  }
  if (!name) throw new Error('没认出技能名（需要 frontmatter name 或正文首个 # 标题）')
  if (!body.trim()) throw new Error('技能正文为空')
  if (body.length > MAX_SKILL_CHARS) throw new Error(`技能正文超过 ${MAX_SKILL_CHARS} 字（当前 ${body.length}），请精简`)
  let allowed = meta['allowed-tools'] || meta.allowed_tools || []
  if (typeof allowed === 'string') allowed = allowed.split(',').map((x: string) => x.trim()).filter(Boolean)
  return {
    name, desc: String(meta.description || meta.desc || '').slice(0, 500), content: body.trim(),
    allowed_tools: Array.isArray(allowed) ? allowed : [], version: String(meta.version || '').trim().slice(0, 20),
    source, path,
  }
}

function walkSkillMd(dir: string): string[] {
  const out: string[] = []
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) out.push(...walkSkillMd(p))
      else if (e.name === 'SKILL.md') out.push(p)
    }
  } catch { /* 忽略 */ }
  return out.sort()
}

export function discoverProjectSkills(wsPath: string): Record<string, any>[] {
  try {
    if (!statSync(wsPath).isDirectory()) return []
  } catch { return [] }
  const found: Record<string, any>[] = []
  const seen = new Set<string>()
  for (const rootRel of ['.aivoice/skills', 'skills', '.claude/skills']) {
    const root = join(wsPath, rootRel)
    if (!existsSync(root)) continue
    for (const f of walkSkillMd(root)) {
      try {
        const sk = skillFromMd(readFileSync(f, 'utf-8'), 'project', relative(wsPath, f))
        if (!seen.has(sk.name)) { seen.add(sk.name); found.push(sk) }
      } catch { /* 忽略 */ }
    }
  }
  const sdir = join(wsPath, '.aivoice', 'skills')
  if (existsSync(sdir)) {
    try {
      for (const f of readdirSync(sdir).filter((x) => x.toLowerCase().endsWith('.md') && x.toLowerCase() !== 'skill.md').sort()) {
        try {
          const sk = skillFromMd(readFileSync(join(sdir, f), 'utf-8'), 'project', relative(wsPath, join(sdir, f)))
          if (!seen.has(sk.name)) { seen.add(sk.name); found.push(sk) }
        } catch { /* 忽略 */ }
      }
    } catch { /* 忽略 */ }
  }
  return found
}

export function mergeSkills(cfgSkills: any[], projectSkills: any[]): any[] {
  const out: any[] = []
  const seen = new Set<string>()
  for (const s of projectSkills) {
    const name = String(s.name || '')
    if (seen.has(name)) continue
    seen.add(name)
    out.push({ ...s, enabled: true, scope: 'project' })
  }
  for (const s of cfgSkills || []) {
    if (!s || typeof s !== 'object' || s.enabled === false) continue
    const name = String(s.name || '').trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push({
      name, desc: String(s.desc || '').slice(0, 500), content: String(s.content || ''),
      allowed_tools: s.allowed_tools || [], version: String(s.version || ''),
      source: 'user', path: '', enabled: true, scope: 'user', id: String(s.id || ''),
    })
  }
  return out
}

export function metaPrompt(skills: any[], budget = META_BUDGET): string {
  if (!skills.length) return ''
  const lines: string[] = []
  let used = 0, omitted = 0
  for (const s of skills) {
    const desc = String(s.desc || '').trim().replace(/\n/g, ' ').slice(0, 180)
    const line = desc ? `- ${s.name}：${desc}` : `- ${s.name}`
    if (used + line.length > budget) { omitted++; continue }
    lines.push(line)
    used += line.length
  }
  const tail = omitted ? `\n（另有 ${omitted} 个技能未列出。）` : ''
  return '【可用技能】下面是你可用的技能。它们默认只加载了名字和简介——'
    + '当你判断某个技能适用于当前任务时，调用 use_skill 工具传入技能名，'
    + '把它的完整指令加载进来再按其中要求执行。不要凭名字猜技能内容。\n'
    + lines.join('\n') + tail
}

export function findSkill(skills: any[], name: string): any | null {
  const target = String(name || '').trim().toLowerCase()
  for (const s of skills) if (String(s.name || '').trim().toLowerCase() === target) return s
  const norm = (x: string) => x.replace(/[\s_-]/g, '')
  for (const s of skills) if (norm(String(s.name || '').toLowerCase()) === norm(target)) return s
  return null
}

export function skillDetail(sk: any): string {
  const parts = [`# 技能：${sk.name}`]
  if (sk.desc) parts.push(`简介：${sk.desc}`)
  if (sk.allowed_tools?.length) parts.push('限制工具：' + sk.allowed_tools.join(', ') + '（只使用这些工具完成本技能）')
  if (sk.path) parts.push(`技能目录：${posix.dirname(String(sk.path))}（若技能引用了模板/脚本等资源，用工作区工具在该目录读取）`)
  parts.push('', sk.content || '')
  return parts.join('\n')
}

export function refPrompt(sk: any | null, name: string): string {
  if (!sk) return `【用户引用了技能「${name}」，但该技能不存在或已删除，请按普通任务处理并向用户说明。】`
  return `【用户在输入框引用了技能「${sk.name}」】本条回复严格按下面的技能指令执行（它优先于你的默认习惯）：\n\n` + skillDetail(sk)
}
