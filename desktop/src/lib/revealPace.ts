/** 正文打字机平滑曲线：低延迟即出 + 均匀水流 + 有封顶的追赶速度（对齐 ChatGPT/Claude 体感）。 */
export const REVEAL_TICK_MS = 50
export const MAX_REVEAL_STEP = 80 // 80 字 / 50ms = 1600 字/秒封顶，绝不整屏瞬砸

export function revealStepSize(backlog: number): number {
  if (backlog <= 0) return 0
  if (backlog <= 6) return backlog
  const charsPerSec = Math.min(1600, 420 + backlog * 0.9)
  const n = Math.round(charsPerSec * (REVEAL_TICK_MS / 1000))
  return Math.min(backlog, MAX_REVEAL_STEP, Math.max(2, n))
}
