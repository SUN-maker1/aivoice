// 源代码管理面板的 Git 封装层（ios/gitpanel.py 的 TS 移植，行为逐条对齐）。
// 把 git 命令输出解析成前端好渲染的结构；统一处理中文 Windows 的 GBK/UTF-8 双解码；
// 所有操作限定在单个工作区目录内，不推送远程。
import { spawnSync } from 'node:child_process'

function dec(buf: Buffer | null): string {
  if (!buf || !buf.length) return ''
  for (const enc of ['utf-8', 'gbk', 'cp936'] as const) {
    try {
      return new TextDecoder(enc).decode(buf)
    } catch {
      /* 试下一种编码 */
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buf)
}

function run(base: string, args: string[], timeout = 30_000): { rc: number; out: string } {
  try {
    const p = spawnSync('git', ['-C', base, ...args], { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    if (p.error) {
      const anyErr = p.error as NodeJS.ErrnoException
      if (anyErr.code === 'ENOENT') return { rc: -2, out: '电脑上没有安装 Git 命令。' }
      if (anyErr.code === 'ETIMEDOUT' || anyErr.message?.includes('ETIMEDOUT')) return { rc: -3, out: 'Git 命令超时（30 秒），请缩小范围再试。' }
      return { rc: -1, out: `Git 执行失败：${anyErr.message || anyErr}` }
    }
    const out = dec(p.stdout).trim()
    const err = dec(p.stderr).trim()
    return { rc: p.status == null ? -1 : p.status, out: (out + (err ? '\n' + err : '')).trim() }
  } catch (e: any) {
    return { rc: -1, out: `Git 执行失败：${(e && e.message) || e}` }
  }
}

function notRepo(out: string): boolean {
  const o = (out || '').toLowerCase()
  return o.includes('not a git repository') || o.includes('safe.repository') || o.includes('dubious ownership') || o.includes('detected dubious')
}

export function isRepo(base: string): { ok: boolean; why: string } {
  const r = run(base, ['rev-parse', '--is-inside-work-tree'])
  if (r.rc === -2 || notRepo(r.out)) return { ok: false, why: r.out }
  return { ok: r.rc === 0 && r.out.trim().toLowerCase() === 'true', why: r.out }
}

export interface GitFileItem {
  path: string
  code: string
  added: number
  removed: number
}

function applyNumstat(items: GitFileItem[], text: string) {
  const byPath = new Map(items.map((it) => [it.path, it]))
  for (const line of (text || '').split(/\r?\n/)) {
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const it = byPath.get(parts[2] || '')
    if (!it) continue
    it.added = /^\d+$/.test(parts[0] || '') ? parseInt(parts[0] || '0', 10) : 0
    it.removed = /^\d+$/.test(parts[1] || '') ? parseInt(parts[1] || '0', 10) : 0
  }
}

export function status(base: string): Record<string, any> {
  const repo = isRepo(base)
  if (!repo.ok) return { ok: false, error: repo.why || '不是 git 仓库', branch: '', groups: {} }
  const r = run(base, ['status', '--porcelain=v1', '--branch', '-u'])
  if (r.rc !== 0) return { ok: false, error: r.out.slice(0, 1000), branch: '', groups: {} }

  let branch = ''
  let aheadBehind = ''
  const groups: { unstaged: GitFileItem[]; staged: GitFileItem[]; untracked: GitFileItem[] } = { unstaged: [], staged: [], untracked: [] }
  for (const line of r.out.split(/\r?\n/)) {
    if (!line.trim()) continue
    if (line.startsWith('## ')) {
      const head = line.slice(3).trim()
      branch = (head.split('...')[0] || '').trim()
      const i = head.indexOf('[')
      if (i >= 0 && head.includes(']')) aheadBehind = head.slice(i + 1, head.lastIndexOf(']'))
      continue
    }
    if (line.length < 4) continue
    const xy = line.slice(0, 2)
    let path = line.slice(3).trim()
    if (path.includes(' -> ')) path = path.split(' -> ', 1)[1] || path
    path = path.replace(/^"|"$/g, '')
    const item: GitFileItem = { path, code: xy, added: 0, removed: 0 }
    if (xy === '??') {
      groups.untracked.push(item)
      continue
    }
    const x = xy[0] || ' '
    const y = xy[1] || ' '
    if (x !== ' ' && x !== '?') groups.staged.push({ ...item, code: x })
    if (y !== ' ' && y !== '?') groups.unstaged.push({ ...item, code: y })
  }
  const ns = run(base, ['diff', '--numstat'])
  if (ns.rc === 0) applyNumstat(groups.unstaged || [], ns.out)
  const ns2 = run(base, ['diff', '--cached', '--numstat'])
  if (ns2.rc === 0) applyNumstat(groups.staged || [], ns2.out)

  const total = (groups.unstaged?.length || 0) + (groups.staged?.length || 0) + (groups.untracked?.length || 0)
  return { ok: true, branch: branch || '(detached)', ahead_behind: aheadBehind, groups, summary: `${total} 处改动` }
}

export function diff(base: string, path: string, staged = false): Record<string, any> {
  const rel = (path || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!rel) return { ok: false, error: '缺少文件路径', text: '' }
  const args = ['diff', '--no-color', '-U3']
  if (staged) args.push('--cached')
  args.push('--', rel)
  const r = run(base, args)
  if (r.rc !== 0) return { ok: false, error: r.out.slice(0, 1000), text: '' }
  return { ok: true, text: r.out.slice(0, 200_000), path: rel, staged }
}

function safePaths(paths: any): string[] {
  const out: string[] = []
  for (const p of paths || []) {
    const s = String(p).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (s && !s.startsWith('../') && !s.includes('/../') && s !== '.' && s !== '..') out.push(s)
  }
  return out
}

export function stage(base: string, paths: any, allFiles = false): Record<string, any> {
  const repo = isRepo(base)
  if (!repo.ok) return { ok: false, error: repo.why || '不是 git 仓库' }
  if (allFiles) {
    const r = run(base, ['add', '-A'])
    return { ok: r.rc === 0, error: r.rc === 0 ? '' : r.out.slice(0, 1000) }
  }
  const safe = safePaths(paths)
  if (!safe.length) return { ok: false, error: '没有要暂存的文件' }
  const r = run(base, ['add', '--', ...safe])
  return { ok: r.rc === 0, error: r.rc === 0 ? '' : r.out.slice(0, 1000) }
}

export function unstage(base: string, paths: any): Record<string, any> {
  const repo = isRepo(base)
  if (!repo.ok) return { ok: false, error: repo.why || '不是 git 仓库' }
  const safe = safePaths(paths)
  if (!safe.length) return { ok: false, error: '没有要取消暂存的文件' }
  const r = run(base, ['restore', '--staged', '--', ...safe])
  return { ok: r.rc === 0, error: r.rc === 0 ? '' : r.out.slice(0, 1000) }
}

/** 丢弃工作区改动（不碰已暂存的），恢复到最近一次提交或暂存区。 */
export function discard(base: string, paths: any): Record<string, any> {
  const repo = isRepo(base)
  if (!repo.ok) return { ok: false, error: repo.why || '不是 git 仓库' }
  const safe = safePaths(paths)
  if (!safe.length) return { ok: false, error: '没有要丢弃的文件' }
  const r = run(base, ['restore', '--', ...safe])
  return { ok: r.rc === 0, error: r.rc === 0 ? '' : r.out.slice(0, 1000) }
}

export function commit(base: string, message: string, stagedOnly = false): Record<string, any> {
  const repo = isRepo(base)
  if (!repo.ok) return { ok: false, error: repo.why || '不是 git 仓库' }
  const msg = (message || '').trim()
  if (!msg) return { ok: false, error: '提交说明不能为空' }
  if (!stagedOnly) {
    const st = stage(base, [], true)
    if (!st.ok) return { ok: false, error: st.error }
  }
  let r = run(base, ['commit', '-m', msg])
  const low = r.out.toLowerCase()
  if (r.rc !== 0 && (low.includes('identity') || low.includes('user.name') || low.includes('tell me who you are'))) {
    run(base, ['config', 'user.name', 'AI 助手'])
    run(base, ['config', 'user.email', 'ai@aivoice.local'])
    r = run(base, ['commit', '-m', msg])
  }
  if (r.rc !== 0) return { ok: false, error: r.out.slice(0, 1500) }
  const last = run(base, ['log', '--oneline', '-1'])
  return { ok: true, commit: last.out.slice(0, 300), message: msg }
}

export function branches(base: string): Record<string, any> {
  const repo = isRepo(base)
  if (!repo.ok) return { ok: false, error: repo.why || '不是 git 仓库', branches: [], current: '' }
  const r = run(base, ['branch', '--format=%(refname:short)'])
  const cur = run(base, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (r.rc !== 0) return { ok: false, error: r.out.slice(0, 1000), branches: [], current: '' }
  return {
    ok: true,
    branches: r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    current: cur.rc === 0 ? cur.out.trim() : '',
  }
}

export function checkout(base: string, name: string, create = false): Record<string, any> {
  const repo = isRepo(base)
  if (!repo.ok) return { ok: false, error: repo.why || '不是 git 仓库' }
  const n = (name || '').trim()
  if (!n || /[ \\:~^?*[]/.test(n)) return { ok: false, error: '分支名不合法' }
  const r = run(base, create ? ['checkout', '-b', n] : ['checkout', n])
  return { ok: r.rc === 0, error: r.rc === 0 ? '' : r.out.slice(0, 1000) }
}

export function log(base: string, limit = 20): Record<string, any> {
  const repo = isRepo(base)
  if (!repo.ok) return { ok: false, error: repo.why || '不是 git 仓库', items: [] }
  const n = Math.max(1, Math.min(Math.trunc(Number(limit) || 20), 100))
  const r = run(base, ['log', `--max-count=${n}`, '--pretty=format:%h%x1f%an%x1f%ad%x1f%s', '--date=short'])
  if (r.rc !== 0) return { ok: false, error: r.out.slice(0, 1000), items: [] }
  const items: Record<string, string>[] = []
  for (const line of r.out.split(/\r?\n/)) {
    const parts = line.split('\x1f')
    if (parts.length >= 4) items.push({ hash: parts[0] || '', author: parts[1] || '', date: parts[2] || '', subject: parts[3] || '' })
  }
  return { ok: true, items }
}
