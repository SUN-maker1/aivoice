// 正文流式揭示策略（自适应缓出「先快后慢」+ 收流前限帧追平）：
// - 平时按当前积压量指数衰减步长：积压多先快步追平（封顶 REVEAL_MAX_STEP_CHARS 字/帧），
//   积压变小步长随之衰减，尾部几字柔和落地——把成簇到达的网络 chunk 摊成连续水流，不一抖一抖也不瞬砸整屏；
// - 收流进入 drain 时把 backlog 切成最多 MAX_REVEAL_DRAIN_FRAMES 帧排完，保证模型结束后不拖着慢放。

export const REVEAL_FRAME_TARGET_CHARS = 24
export const REVEAL_MAX_STEP_CHARS = 56
export const REVEAL_EASE_RATIO = 0.22
export const MAX_REVEAL_DRAIN_FRAMES = 8

export function revealFrameChars(backlog: number): number {
  if (backlog <= 0) return 0
  if (backlog <= 3) return 1
  const eased = Math.ceil(backlog * REVEAL_EASE_RATIO)
  return Math.min(backlog, Math.min(REVEAL_MAX_STEP_CHARS, Math.max(2, eased)))
}

export function drainFrameChars(backlog: number, framesRemaining: number): number {
  if (backlog <= 0) return 0
  const left = Math.max(1, Math.floor(framesRemaining) || 1)
  return Math.min(backlog, Math.max(REVEAL_FRAME_TARGET_CHARS, Math.ceil(backlog / left)))
}
