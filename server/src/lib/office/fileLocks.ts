// 办公室文件级写入锁：只在单次真实落盘调用期间持有，避免两个角色同一毫秒覆盖同一文件。
// 非办公室请求（无 office_task_id）直接透传，主聊天零影响。
type Cfg = Record<string, any>

interface FileLockInfo {
  taskId: string
  ownerLabel: string
  since: number
}

const FILE_LOCKS = new Map<string, FileLockInfo>()

export function activeOfficeFileLocks(): Array<{ path: string; taskId: string; ownerLabel: string }> {
  const now = Date.now()
  const out: Array<{ path: string; taskId: string; ownerLabel: string }> = []
  for (const [p, info] of FILE_LOCKS) {
    if (now - info.since > 60_000) { FILE_LOCKS.delete(p); continue }
    out.push({ path: p, taskId: info.taskId, ownerLabel: info.ownerLabel })
  }
  return out
}

export async function runOfficeWriteWithLock(
  targetPath: string,
  relLabel: string,
  ctx: any,
  exec: () => Promise<Cfg>,
): Promise<Cfg> {
  const taskId = String(ctx?.body?.office_task_id || '').trim()
  if (!taskId) return exec()
  const key = (process.platform === 'win32' ? targetPath.toLowerCase() : targetPath) || `${taskId}:${relLabel}`
  activeOfficeFileLocks() // 顺手清理超时残留
  const holder = FILE_LOCKS.get(key)
  if (holder && holder.taskId !== taskId) {
    return {
      ok: false,
      summary: '文件正被同事写入',
      for_model: `文件「${relLabel}」此刻正被「${holder.ownerLabel}」的任务写入，为避免互相覆盖本次未执行。请稍等几秒后重新读取该文件最新内容再修改，或先完成你负责的其他部分，不要连续硬重试。`,
    }
  }
  FILE_LOCKS.set(key, { taskId, ownerLabel: String(ctx?.body?.office_owner_name || taskId), since: Date.now() })
  try {
    return await exec()
  } finally {
    if (FILE_LOCKS.get(key)?.taskId === taskId) FILE_LOCKS.delete(key)
  }
}
