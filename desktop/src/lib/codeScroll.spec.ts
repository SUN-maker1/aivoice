import { describe, it, expect } from 'vitest'
import { snapshotScroll, restoreScroll, type CodeBodyLike } from './codeScroll'

// 造一个 .code-body 的等价物：内容 1000px 高、视口 200px
const body = (scrollTop: number, scrollHeight = 1000, clientHeight = 200): CodeBodyLike => ({
  scrollTop, scrollHeight, clientHeight,
})

describe('代码块滚动位置保持', () => {
  it('用户在中间看代码：重建后精确还原 scrollTop，不被顶回顶部', () => {
    const before = [body(400)]
    const snap = snapshotScroll(before)
    // 模拟 v-html 重建：新节点 scrollTop 归零，但内容更长了
    const after = [body(0, 1200, 200)]
    expect(restoreScroll(after, snap)).toBe(true)
    expect(after[0].scrollTop).toBe(400)
  })

  it('用户贴着底部：重建后跟随到新内容底部', () => {
    // 1000 高、视口 200 → 底部 scrollTop = 800；取 790 视为贴底（差 10 ≤ 24）
    const before = [body(790)]
    const snap = snapshotScroll(before)
    expect(snap.snaps.get('0')?.stickBottom).toBe(true)
    const after = [body(0, 1200, 200)]
    restoreScroll(after, snap)
    // 新内容底部 = 1200 - 200 = 1000
    expect(after[0].scrollTop).toBe(1000)
  })

  it('用户没滚动过（scrollTop=0）：不记录，不干预', () => {
    const snap = snapshotScroll([body(0)])
    expect(snap.snaps.size).toBe(0)
    const after = [body(0)]
    expect(restoreScroll(after, snap)).toBe(false)
    expect(after[0].scrollTop).toBe(0)
  })

  it('代码块数量变化（新增块）：放弃还原，避免序号错位', () => {
    const snap = snapshotScroll([body(300), body(100)])
    const after = [body(0), body(0), body(0)] // 多了个块
    expect(restoreScroll(after, snap)).toBe(false)
    expect(after.every((b) => b.scrollTop === 0)).toBe(true)
  })

  it('多个块各自还原到对应位置', () => {
    const snap = snapshotScroll([body(100), body(300)])
    const after = [body(0), body(0)]
    restoreScroll(after, snap)
    expect(after[0].scrollTop).toBe(100)
    expect(after[1].scrollTop).toBe(300)
  })

  it('只还原滚动过的块，未滚动的块保持默认', () => {
    const snap = snapshotScroll([body(250), body(0)])
    const after = [body(0), body(0)]
    restoreScroll(after, snap)
    expect(after[0].scrollTop).toBe(250)
    expect(after[1].scrollTop).toBe(0)
  })
})
