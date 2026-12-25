// 办公室 Git worktree 隔离：每个任务在独立目录与分支里改代码，验收确认后再合并回主工作区。
// 安全底线：绝不动用户未提交改动、绝不自动 push、合并冲突立即 merge --abort 保护现场。
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { SessionStore } from '../../store.js'

type Cfg = Record<string, any>

export interface GitResult {
  code: number
  stdout: string
  stderr: string
}

export function runGit(cwd: string, args: string[], timeoutMs = 40_000): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const code = !err ? 0 : typeof (err as any).code === 'number' ? (err as any).code : 1
        resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') })
      },
    )
  })
}

export async function isGitRepo(path: string): Promise<boolean> {
  if (!path || !existsSync(path)) return false
  const r = await runGit(path, ['rev-parse', '--is-inside-work-tree'])
  return r.code === 0 && r.stdout.trim() === 'true'
}

function safeKey(raw: string): string {
  const alnum = String(raw || '').replace(/[^a-zA-Z0-9]/g, '')
  return (alnum.slice(-8) || randomBytes(4).toString('hex')).toLowerCase()
}

export async function createOfficeWorktree(
  store: SessionStore,
  mainWsRow: Cfg,
  taskId: string,
): Promise<Cfg> {
  const mainPath = String(mainWsRow.path || '')
  if (!(await isGitRepo(mainPath))) throw new Error('当前工作目录不是 Git 仓库，无法创建独立工作树')
  const head = await runGit(mainPath, ['rev-parse', 'HEAD'])
  if (head.code !== 0 || !head.stdout.trim()) throw new Error('仓库还没有任何提交（HEAD 不存在），请先做一次初始提交再使用独立工作树')
  const baseCommit = head.stdout.trim()

  const key = safeKey(taskId) + randomBytes(2).toString('hex')
  const branch = `office/${key}`
  const rootDir = join(store.getDataDir(), 'office_worktrees', String(mainWsRow.id || 'ws'))
  mkdirSync(rootDir, { recursive: true })
  const dir = join(rootDir, key)

  const add = await runGit(mainPath, ['worktree', 'add', '-b', branch, dir, 'HEAD'], 60_000)
  if (add.code !== 0) throw new Error(`创建 git worktree 失败：${(add.stderr || add.stdout).trim().slice(0, 300)}`)

  const wsId = 'w' + randomBytes(5).toString('hex').slice(0, 9)
  const name = `${String(mainWsRow.name || basename(mainPath))} · 工作树 ${key}`
  store.open().prepare('INSERT OR REPLACE INTO workspaces(id,path,name,ts,perm,grp,rules) VALUES(?,?,?,?,?,?,?)')
    .run(wsId, dir, name.slice(0, 80), Date.now() / 1000, 'auto', '办公室工作树', '[]')

  return {
    wsId,
    mainWsId: String(mainWsRow.id || ''),
    mainPath,
    path: dir,
    branch,
    baseCommit,
    headCommit: baseCommit,
    hasChanges: false,
    filesChanged: [],
    stat: '',
    diffPreview: '',
    merged: false,
    cleaned: false,
    createdAt: Date.now(),
  }
}

export async function finalizeOfficeWorktree(wt: Cfg, taskTitle: string): Promise<Cfg> {
  const out = { ...wt }
  if (!out.wsId || out.cleaned) return out
  const status = await runGit(out.path, ['status', '--porcelain'])
  if (status.code === 0 && status.stdout.trim()) {
    await runGit(out.path, ['add', '-A'])
    const msg = `office: ${String(taskTitle || 'task').replace(/[\r\n]+/g, ' ').slice(0, 80)}`
    const commit = await runGit(out.path, [
      '-c', 'user.name=SCODE Office', '-c', 'user.email=office@local.invalid',
      'commit', '-m', msg,
    ])
    if (commit.code !== 0 && !/nothing to commit/i.test(commit.stdout + commit.stderr)) {
      out.error = `工作树分支提交未完成：${(commit.stderr || commit.stdout).slice(0, 200)}`
    }
  }
  const head = await runGit(out.path, ['rev-parse', 'HEAD'])
  if (head.code === 0) out.headCommit = head.stdout.trim()
  const names = await runGit(out.path, ['diff', '--name-only', `${out.baseCommit}..${out.headCommit}`])
  out.filesChanged = names.code === 0 ? names.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : []
  out.hasChanges = out.filesChanged.length > 0
  const stat = await runGit(out.path, ['diff', '--stat', `${out.baseCommit}..${out.headCommit}`])
  out.stat = stat.code === 0 ? stat.stdout.trim().slice(0, 2000) : ''
  const diff = await runGit(out.path, ['diff', `${out.baseCommit}..${out.headCommit}`])
  out.diffPreview = diff.code === 0 ? diff.stdout.slice(0, 160_000) : ''
  const clean = await runGit(out.path, ['status', '--porcelain'])
  out.clean = clean.code === 0 && !clean.stdout.trim()
  return out
}

export async function readOfficeWorktreeDiff(wt: Cfg): Promise<{ ok: boolean; diff: string; error?: string }> {
  if (wt.cleaned || !wt.path || !existsSync(wt.path)) {
    return { ok: true, diff: String(wt.diffPreview || ''), error: '工作树目录已清理，展示提交时保存的 diff 快照' }
  }
  const r = await runGit(wt.path, ['diff', String(wt.baseCommit || 'HEAD')], 30_000)
  if (r.code !== 0) return { ok: false, diff: String(wt.diffPreview || ''), error: r.stderr.slice(0, 200) }
  return { ok: true, diff: r.stdout.slice(0, 220_000) || '（当前没有相对基准提交的文本 diff）' }
}

export async function mergeOfficeWorktree(store: SessionStore, wt: Cfg): Promise<{ ok: boolean; error?: string; worktree?: Cfg }> {
  void store
  if (!wt || wt.merged) return { ok: false, error: wt?.merged ? '这个工作树已经合并过了' : '找不到工作树记录' }
  if (wt.cleaned) return { ok: false, error: '工作树目录已清理，无法直接合并（分支引用仍保留在 Git 中）' }
  const fresh = await finalizeOfficeWorktree(wt, 'worktree update')
  if (!fresh.hasChanges) return { ok: false, error: '这个工作树相对基准提交没有任何代码改动，无需合并' }

  const mainPath = String(wt.mainPath || '')
  const status = await runGit(mainPath, ['status', '--porcelain', '-uno'])
  if (status.code !== 0) return { ok: false, error: `无法读取主工作区 Git 状态：${status.stderr.slice(0, 200)}` }
  if (status.stdout.trim()) {
    return { ok: false, error: '主工作区当前有已跟踪文件的未提交改动。为保护你的现场不会自动覆盖，请先提交或暂存主工作区改动后再合并（无关的未跟踪文件不影响合并）。' }
  }
  const untracked = (await runGit(mainPath, ['ls-files', '--others', '--exclude-standard'])).stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  if (untracked.length) {
    const changed = (await runGit(mainPath, ['diff', '--name-only', `${String(fresh.baseCommit || '')}..${String(fresh.branch || '')}`])).stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    const collide = untracked.filter((u) => changed.some((c) => c === u || c.startsWith(u.replace(/\/$/, '') + '/')))
    if (collide.length) {
      return { ok: false, error: `主工作区存在会被本次合并覆盖的同名未跟踪文件：${collide.slice(0, 5).join('、')}。请先备份或移走这些文件后再合并。` }
    }
  }

  const merge = await runGit(mainPath, ['merge', '--no-ff', '--no-edit', String(fresh.branch)], 60_000)
  if (merge.code !== 0) {
    await runGit(mainPath, ['merge', '--abort'])
    const after = await runGit(mainPath, ['status', '--porcelain'])
    const tip = `合并「${fresh.branch}」出现冲突，已自动执行 merge --abort，主工作区保持干净。可以在工作树分支上手动解决后再合并。`
    return {
      ok: false,
      worktree: { ...fresh, lastMergeError: tip, mainDirtyAfterAbort: Boolean(after.stdout.trim()) },
      error: `${tip}\n${(merge.stdout + merge.stderr).trim().slice(0, 400)}`,
    }
  }
  const head = await runGit(mainPath, ['rev-parse', 'HEAD'])
  return {
    ok: true,
    worktree: {
      ...fresh,
      merged: true,
      mergedAt: Date.now(),
      mergeCommit: head.code === 0 ? head.stdout.trim() : '',
      lastMergeError: '',
    },
  }
}

export async function cleanupOfficeWorktree(
  store: SessionStore,
  wt: Cfg,
  force = false,
): Promise<{ ok: boolean; error?: string; worktree?: Cfg; needsConfirm?: boolean }> {
  if (!wt || wt.cleaned) return { ok: true, worktree: wt }
  const dirtyCheck = await runGit(String(wt.path || ''), ['status', '--porcelain'])
  const isDirty = dirtyCheck.code !== 0 || Boolean(dirtyCheck.stdout.trim()) || (wt.hasChanges && !wt.merged)
  if (isDirty && !force) {
    return {
      ok: false,
      needsConfirm: true,
      error: '该工作树还有未合并或尚未提交的改动。确认放弃这些目录改动请再确认一次（分支提交记录仍会保留在 Git 中）。',
      worktree: wt,
    }
  }
  const args = ['worktree', 'remove']
  if (force) args.push('--force')
  args.push(String(wt.path))
  const r = await runGit(String(wt.mainPath || ''), args, 60_000)
  if (r.code !== 0) {
    return { ok: false, error: `移除 git worktree 失败：${(r.stderr || r.stdout).slice(0, 240)}`, worktree: wt }
  }
  try { store.open().prepare('DELETE FROM workspaces WHERE id=?').run(String(wt.wsId || '')) } catch { /* ignore */ }
  return { ok: true, worktree: { ...wt, cleaned: true, cleanedAt: Date.now() } }
}
