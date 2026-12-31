/** 连续命令折叠分组（Kimi Code 式「摘要行 → 命令清单 → 单条详情卡」渐进展开）。
 *  纯函数、无 UI 依赖，电脑端与手机端各自维护一份同名实现。 */

/** 连续多少条「已完成」命令合并为一组：1~2 条保持独立行，≥3 条收成默认关闭的一行 */
export const COMMAND_GROUP_MIN = 3

export type CommandOutcome = { ok?: boolean; exit?: number }

type GroupableRow = CommandOutcome & {
  kind: string
  dur?: number
  at?: number
  running?: boolean
  commandGroup?: GroupableRow[]
}

/** 命令是否失败：ok=false 或退出码非 0（与 summarize 的失败口径一致） */
export function isCommandFailed(r: CommandOutcome): boolean {
  return r.ok === false || (r.exit != null && r.exit !== 0)
}

export function countFailedCommands(items: readonly CommandOutcome[]): number {
  let n = 0
  for (const it of items) if (isCommandFailed(it)) n++
  return n
}

export function commandGroupFailCount(row: { commandGroup?: readonly CommandOutcome[] }): number {
  return row.commandGroup ? countFailedCommands(row.commandGroup) : 0
}

/**
 * 把「相邻且已完成」的 ≥min 条命令压成一个组行：
 * - 正在执行（running）的命令不折进组里，保持实时可见，并结束当前连续段；
 * - 其它工具 / 思考 / 过程说明穿插进来会结束当前连续段（只合并真正连续的一批）；
 * - 组行默认关闭由模板保证（rowOpenAttr 对它返回 {}）；组内保留每条原始 OpsRow，
 *   cmd/out/exit/ok 全部不丢，即使多次执行同一条命令也各自独立可查；
 * - 已分组行不会二次嵌套，重复调用幂等。
 */
export function groupConsecutiveCommands<T extends GroupableRow>(rows: readonly T[], min = COMMAND_GROUP_MIN): T[] {
  const threshold = Math.max(2, min)
  const out: T[] = []
  let run: T[] = []
  const flush = () => {
    if (!run.length) return
    if (run.length >= threshold) {
      const first = run[0]
      const items = run.slice()
      out.push({
        ...first,
        verb: '',
        target: '',
        meta: '',
        dur: items.reduce((s, r) => s + (r.dur || 0), 0),
        ok: countFailedCommands(items) === 0,
        count: items.length,
        cmd: undefined,
        out: undefined,
        exit: undefined,
        detail: null,
        commandGroup: items,
      } as unknown as T)
    } else {
      out.push(...run)
    }
    run = []
  }
  for (const r of rows) {
    if (r.kind === '命令' && !r.running && !r.commandGroup) {
      run.push(r)
    } else {
      flush()
      out.push(r)
    }
  }
  flush()
  return out
}

/** 去掉命令文本开头的 shell 前缀（powershell: / cmd: / bash: 等），便于摘要展示与复制 */
export function cleanCommandText(cmd?: string): string {
  const raw = String(cmd || '').trim()
  const m = raw.match(/^(?:powershell|pwsh|cmd|bash|sh|zsh)\s*[：:]\s*([\s\S]*)$/i)
  return (m ? m[1] : raw).trim()
}

/** 命令卡顶栏的 shell 名称：PowerShell / CMD / Shell，未标注时用 fallback */
export function shellKindLabel(cmd?: string, fallback = 'Commands'): string {
  const m = String(cmd || '').trim().match(/^(powershell|pwsh|cmd|bash|sh|zsh)\s*[：:]/i)
  if (!m) return fallback
  const k = m[1].toLowerCase()
  if (k === 'powershell' || k === 'pwsh') return 'PowerShell'
  if (k === 'cmd') return 'CMD'
  return 'Shell'
}

/**
 * 稳定行 key：组 key 只取决于首条命令的 at（后续命令并入组、或组内条数增加都不换 key，
 * 用户手动打开组后不会被新命令顶关）；普通行 key 不受前面行合并/拆开影响。
 */
export function opRowStableKey(
  rows: readonly { kind: string; at?: number; commandGroup?: readonly unknown[] }[],
  row: { kind: string; at?: number; commandGroup?: readonly unknown[] },
  index: number,
): string {
  if (row.commandGroup?.length) return `cg|${row.at ?? 0}`
  const base = `${row.kind}|${row.at ?? 0}`
  let dup = 0
  for (let j = 0; j < index && j < rows.length; j++) {
    if (`${rows[j].kind}|${rows[j].at ?? 0}` === base) dup++
  }
  return `${base}|${dup}`
}

/** 一次性 O(N) 生成全数组行 key，结果与逐行 opRowStableKey 完全一致（避免渲染期逐行 O(N²) 回溯）。 */
export function buildOpRowKeys<T extends { kind: string; at?: number; commandGroup?: readonly unknown[] }>(rows: readonly T[]): Map<T, string> {
  const out = new Map<T, string>()
  const dup = new Map<string, number>()
  for (const row of rows) {
    const base = `${row.kind}|${row.at ?? 0}`
    const n = dup.get(base) || 0
    dup.set(base, n + 1)
    out.set(row, row.commandGroup?.length ? `cg|${row.at ?? 0}` : `${base}|${n}`)
  }
  return out
}

/** 过程行窗口切片：长任务几百步工具调用时默认只挂载最后 limit 行，hidden 为已折叠行数。 */
export function windowToolRows<T>(rows: readonly T[], limit = 50, expanded = false): { rows: T[]; hidden: number } {
  if (limit <= 0 || expanded || rows.length <= limit) return { rows: [...rows], hidden: 0 }
  return { rows: rows.slice(rows.length - limit), hidden: rows.length - limit }
}
