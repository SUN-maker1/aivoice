// 正文流式揭示策略（Codex `frameTextDeltaQueue` 式节奏，与桌面端 revealPace.ts 同款）：
//   - 显示流速贴人读速率：基础 200 字/秒，积压越多小幅加速（每字 +0.5cps），
//     突发大 chunk 摊成连续水流，绝不「一大段瞬现」，也不会越积越多；
//   - 流式单帧上限 15 字；收流后排水上限 30 字/帧，模型说完后文字再流 ~1s 是 Codex 同款特性；
//   - 切后台 / 系统减少动态效果时由调用方直接整段吐出。

export const REVEAL_BASE_CPS = 200
export const REVEAL_CATCHUP_RATIO = 0.5
export const REVEAL_MAX_STEP_CHARS = 15
export const REVEAL_DRAIN_MAX_STEP_CHARS = 60

export function revealFrameChars(backlog: number): number {
  if (backlog <= 0) return 0
  if (backlog <= 2) return 1
  const n = Math.ceil((REVEAL_BASE_CPS + backlog * REVEAL_CATCHUP_RATIO) / 60)
  return Math.min(backlog, Math.min(REVEAL_MAX_STEP_CHARS, Math.max(2, n)))
}

export function revealDrainFrameChars(backlog: number): number {
  if (backlog <= 0) return 0
  const n = Math.ceil((REVEAL_BASE_CPS + backlog * 2) / 60)
  return Math.min(backlog, Math.min(REVEAL_DRAIN_MAX_STEP_CHARS, Math.max(4, n)))
}
