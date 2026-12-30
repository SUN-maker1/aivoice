import { readdirSync, statSync, existsSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

const RESULT_EXTS = new Set(['.html', '.htm', '.md', '.markdown', '.csv', '.tsv', '.json', '.js', '.mjs', '.cjs', '.ts', '.py', '.css', '.txt'])
const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '__pycache__'])

export interface WorkspaceFileEntry {
  relPath: string
  name: string
  mtimeMs: number
  size: number
}

function normRel(p: string): string {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '')
}

/** 有限深度遍历工作区文件（跳过隐藏目录、node_modules，有全局条目上限保护大盘目录）。 */
export function listRecentWorkspaceFiles(opts: {
  baseDir: string
  startMs?: number
  maxDepth?: number
  maxFiles?: number
  includePaths?: string[]
}): WorkspaceFileEntry[] {
  const baseDir = String(opts.baseDir || '').trim()
  if (!baseDir || !existsSync(baseDir)) return []
  const base = resolve(baseDir)
  const startMs = Number(opts.startMs) || 0
  const maxDepth = Math.max(1, Math.min(5, opts.maxDepth ?? 3))
  const maxFiles = Math.max(1, Math.min(200, opts.maxFiles ?? 40))
  const includeAbs = new Set<string>()
  for (const p of opts.includePaths || []) {
    const s = String(p || '').trim()
    if (s) includeAbs.add(resolve(base, s))
  }

  const out: WorkspaceFileEntry[] = []
  let visited = 0
  const budget = 5000

  const walk = (dir: string, depth: number) => {
    if (out.length >= maxFiles || visited >= budget) return
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
    try { entries = readdirSync(dir, { withFileTypes: true }) as unknown as Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> } catch { return }
    for (const ent of entries) {
      if (out.length >= maxFiles || visited >= budget) return
      visited++
      const name = String(ent.name || '')
      if (!name || name.startsWith('.')) continue
      const full = join(dir, name)
      if (ent.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(name)) walk(full, depth + 1)
        continue
      }
      if (!ent.isFile() || name === 'package-lock.json' || !RESULT_EXTS.has(extname(name).toLowerCase())) continue
      let st: { mtimeMs: number; size: number }
      try { st = statSync(full) } catch { continue }
      if (st.size <= 0 || st.size > 4 * 1024 * 1024) continue
      const relPath = normRel(relative(base, full))
      const forced = includeAbs.has(full)
      if (!forced && st.mtimeMs < startMs) continue
      out.push({ relPath, name, mtimeMs: st.mtimeMs, size: st.size })
    }
  }
  walk(base, 1)
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/** 写文件/生成网页代码意图识别（供自动路由决定是否避开无写权限的角色）。 */
export function extractPromptWantsFileWrite(prompt: string): boolean {
  const p = String(prompt || '').trim()
  if (!p) return false
  if (/(写|生成|做|弄|整|实现|开发|搭建|画|制作|导出|保存|拼|敲).{0,24}(网页|页面|html|脚本|代码|文件|程序|游戏|方块|动画|工具|应用|3d|渲染图|拆解|图表|表格|软件|界面|演示)/i.test(p)) return true
  return new RegExp(`\\b[\\w-]+\\.(?:html?|py|js|mjs|ts|tsx|vue|css)\\b`, 'i').test(p)
}

const CLAIM_DELIVERABLE_RE = /(已写入|已保存|已生成|已创建|已新建|已交付|已写好|已经写好|写好并|写入文件|保存至|保存到|路径为|交付在|完成，交付|双击即可|已放在|已输出到)/
/** 从汇报里提取模型明确声称已经产出的工作区相对文件路径（如 `games/tetris/index.html`） */
function extractClaimedRelPaths(report: string): string[] {
  const out = new Set<string>()
  const backtickRe = /`([^`\n]{2,200}\.(?:html?|py|mjs|cjs|js|ts|tsx|vue|css|json|csv|md))`/gi
  let m: RegExpExecArray | null
  while ((m = backtickRe.exec(report)) !== null) {
    const v = String(m[1] || '').trim().replace(/\\/g, '/')
    if (v && !/\s/.test(v) && !v.includes('://') && !v.startsWith('/') && !/^[a-zA-Z]:/.test(v) && !v.startsWith('~')) out.add(v.replace(/^\.\//, ''))
  }
  const pathRe = /(?:路径为|交付在|保存到|保存在|已写入|已保存至)\s*[：:]?\s*[`"']?((?:[\w.一-龥-]+[\\/])+[\w.一-龥-]+\.(?:html?|py|mjs|cjs|js|ts|tsx|vue|json|md))/gi
  while ((m = pathRe.exec(report)) !== null) {
    const v = String(m[1] || '').trim().replace(/\\/g, '/')
    if (v && !v.includes('://')) out.add(v.replace(/^\.\//, ''))
  }
  return [...out].slice(0, 20)
}

/** 防止「空回复续写/工具未执行却汇报已写好文件」假完成：核对汇报声称的具体文件路径在本任务窗口内真实落盘。 */
export function verifyWorkTaskWrites(opts: {
  baseDir: string
  files?: string[]
  startedAt: number
  report: string
}): { ok: boolean; reason: string } {
  const baseDir = String(opts.baseDir || '').trim()
  const report = String(opts.report || '')
  const startMs = Number(opts.startedAt || 0) - 5000
  const tFiles = Array.isArray(opts.files) ? opts.files : []
  if (!baseDir || !existsSync(baseDir)) return { ok: true, reason: '' }
  const base = resolve(baseDir)

  // 1) 汇报点名了具体路径：这些路径必须真实存在、属于工作区，且 mtime 属于本任务窗口（旧文件仅被提及不算产出）
  const claimed = extractClaimedRelPaths(report)
  const claimedOutside: string[] = []
  const missing: string[] = []
  for (const rel of claimed) {
    const full = resolve(base, rel)
    if (full !== base && !full.startsWith(base + '/') && !full.startsWith(base + '\\')) { claimedOutside.push(rel); continue }
    try {
      if (!existsSync(full) || !statSync(full).isFile() || statSync(full).mtimeMs < startMs) missing.push(rel)
    } catch { missing.push(rel) }
  }
  if (missing.length) {
    return {
      ok: false,
      reason: `汇报声称已生成/写入文件，但磁盘未检测到对应文件在本任务内落盘（路径不存在或未在本任务时间窗内更新）：${missing.slice(0, 6).join('、')}（严禁编造文件落盘与测试验证）。`,
    }
  }
  if (claimedOutside.length) {
    return { ok: false, reason: `汇报声称产出了越出工作区的文件路径（无法核验）：${claimedOutside.slice(0, 4).join('、')}` }
  }

  let existingTracked = 0
  for (const p of tFiles) {
    try {
      const full = resolve(base, String(p || ''))
      if ((full.startsWith(base + '/') || full.startsWith(base + '\\')) && existsSync(full) && statSync(full).isFile() && statSync(full).mtimeMs >= startMs) {
        existingTracked++
      }
    } catch { /* ignore */ }
  }
  // 时间窗内有改动的文件兜底：收紧为只统计非隐藏源码/产物文件，且仍有 t.files 或真实追踪优先
  const recent = existingTracked > 0 ? [] : listRecentWorkspaceFiles({
    baseDir: base,
    startMs,
    maxDepth: 4,
    maxFiles: 30,
  }).filter((f) => !f.relPath.startsWith('.') && (!(f.name.startsWith('_shot') || f.name.startsWith('test-')) || tFiles.map(String).includes(f.relPath)))

  if (claimed.length > 0) return { ok: true, reason: '' } // 声称的具体文件全部在窗口内核实存在
  if (existingTracked > 0 || recent.length > 0) return { ok: true, reason: '' }

  if (CLAIM_DELIVERABLE_RE.test(report) && /\.(?:html?|py|mjs|cjs|js|ts|tsx|vue|css|json|csv|md)\b/i.test(report)) {
    return {
      ok: false,
      reason: '模型汇报声称已写入/生成文件，但磁盘未检测到本任务写入或修改的任何文件（未调用写文件工具落盘），已按未完成处理。请检查工位写文件权限后重试。',
    }
  }
  return { ok: true, reason: '' }
}
