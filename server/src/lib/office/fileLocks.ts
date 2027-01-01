// 文件级写入锁：只在单次真实落盘调用期间持有，由 finally 保证释放（进程内 Map 随进程消亡，不做运行中 TTL 误删）。
// 只覆盖带 office_task_id 的办公室写工具，在 tools.ts 的 runTool 入口统一加锁；主聊天零影响。
type Cfg = Record<string, any>

interface FileLockInfo {
  taskId: string
  ownerLabel: string
  since: number
}

const FILE_LOCKS = new Map<string, FileLockInfo>()

export function activeOfficeFileLocks(): Array<{ path: string; taskId: string; ownerLabel: string; since: number }> {
  const out: Array<{ path: string; taskId: string; ownerLabel: string; since: number }> = []
  for (const [p, info] of FILE_LOCKS) {
    out.push({ path: p, taskId: info.taskId, ownerLabel: info.ownerLabel, since: info.since })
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
  if (!taskId || !targetPath) return exec()
  const key = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath
  const holder = FILE_LOCKS.get(key)
  // 同 taskId 的并发子调用同样互斥：只要路径已有持锁者就拒本次并发写，提示重读后写
  if (holder) {
    const sameTask = holder.taskId === taskId
    return {
      ok: false,
      summary: '文件正被并发任务写入',
      for_model: `文件「${relLabel}」此刻正被${sameTask ? '同一任务的另一个并发写入' : `「${holder.ownerLabel}」的任务`}写入（${holder.ownerLabel}），为避免互相覆盖本次未执行。请稍后重新读取该文件最新内容再修改，或先完成其他部分，不要连续硬重试。`,
      file_locked: true,
    }
  }
  FILE_LOCKS.set(key, { taskId, ownerLabel: String(ctx?.body?.office_owner_name || taskId), since: Date.now() })
  try {
    return await exec()
  } finally {
    FILE_LOCKS.delete(key)
  }
}

/** 多文件原子占位（供 apply_patch 跨文件补丁使用）：与单文件 runOfficeWriteWithLock 共用同一个 FILE_LOCKS 表。
 *  任一目标路径已被占用则整批不占、直接返回 file_locked 冲突（不排队死等），否则全部占住执行 exec 并在 finally 统一释放。 */
export async function runOfficeMultiWriteWithLock(
  targetPaths: string[],
  ctx: any,
  exec: () => Promise<Cfg>,
): Promise<Cfg> {
  const taskId = String(ctx?.body?.office_task_id || '').trim()
  if (!taskId) return exec()
  const uniq = [...new Set(targetPaths.filter(Boolean))]
  const normKey = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  for (const p of uniq) {
    const holder = FILE_LOCKS.get(normKey(p))
    if (holder) {
      const sameTask = holder.taskId === taskId
      return {
        ok: false,
        summary: '文件正被并发任务写入',
        for_model: `补丁涉及的文件「${p}」此刻正被${sameTask ? '同一任务的另一个并发写入' : `「${holder.ownerLabel}」的任务`}写入，为避免跨文件补丁互相覆盖，本次补丁未执行（未改动任何文件）。请稍后重新读取最新文件内容再提交补丁，不要连续硬重试。`,
        file_locked: true,
      }
    }
  }
  const ownerLabel = String(ctx?.body?.office_owner_name || taskId)
  const now = Date.now()
  const held: string[] = []
  try {
    for (const p of uniq) {
      const k = normKey(p)
      FILE_LOCKS.set(k, { taskId, ownerLabel, since: now })
      held.push(k)
    }
    return await exec()
  } finally {
    for (const k of held) FILE_LOCKS.delete(k)
  }
}
