/**
 * 代码块滚动位置保持的核心算法（纯函数，可单测）。
 *
 * 背景：v-html 每次重设会把 .md 子树整体重建，代码块 .code-body（限高内部滚动）被换成新节点，
 * scrollTop 归零——流式写长代码时用户往下滚看已写出的部分，每来一段 token 就被弹回顶部。
 *
 * 做法：更新前 snapshot 每个块的滚动状态，更新后 restore。
 * - 用户贴着底部（≤ 阈值）：视为跟随最新输出，restore 时滚到新内容底部。
 * - 用户在中间/上部看代码：精确还原 scrollTop，不被顶回顶部。
 * - scrollTop=0（没滚动过）：不记录，保持默认行为。
 * - 块数量变化（新代码块出现/被折叠）：放弃还原，避免按序号错位滚到别人的块里。
 */

export type CodeBodyLike = Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>
export interface ScrollSnap { top: number; stickBottom: boolean }

export const STICK_BOTTOM_PX = 24

/** 从当前 DOM 的 .code-body 列表生成快照。返回 null 表示无需还原。 */
export function snapshotScroll(bodies: CodeBodyLike[]): { snaps: Map<string, ScrollSnap>; count: number } {
  const snaps = new Map<string, ScrollSnap>()
  bodies.forEach((el, i) => {
    if (el.scrollTop <= 0) return
    const stickBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_BOTTOM_PX
    snaps.set(String(i), { top: el.scrollTop, stickBottom })
  })
  return { snaps, count: bodies.length }
}

/** 把快照还原到（重建后的）.code-body 列表。返回是否真的还原了。 */
export function restoreScroll(
  bodies: CodeBodyLike[],
  state: { snaps: Map<string, ScrollSnap>; count: number } | null,
): boolean {
  if (!state || !state.snaps.size) return false
  // 块数量变化时序号会错位，放弃还原
  if (bodies.length !== state.count) return false
  let applied = false
  bodies.forEach((el, i) => {
    const snap = state.snaps.get(String(i))
    if (!snap) return
    // 显式算最大滚动位（scrollHeight - clientHeight），不依赖浏览器对 scrollTop=scrollHeight 的隐式 clamp
    el.scrollTop = snap.stickBottom ? Math.max(0, el.scrollHeight - el.clientHeight) : snap.top
    applied = true
  })
  return applied
}
