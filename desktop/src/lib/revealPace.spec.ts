import { describe, expect, it } from 'vitest'
import { drainFrameChars, MAX_REVEAL_DRAIN_FRAMES, REVEAL_MAX_STEP_CHARS, revealFrameChars } from './revealPace'

describe('自适应缓出「先快后慢」揭示与限帧追平', () => {
  it('积压多先快追平、随后步长单调衰减收尾，尾字柔和落地且不超积压', () => {
    expect(revealFrameChars(0)).toBe(0)
    expect(revealFrameChars(1)).toBe(1)
    expect(revealFrameChars(5_000)).toBe(REVEAL_MAX_STEP_CHARS)
    // 模拟一帧帧揭示 300 字突发包：步长序列整体不增（先快后慢），并在合理帧数内排完
    let left = 300
    const steps: number[] = []
    while (left > 0 && steps.length < 120) {
      const n = revealFrameChars(left)
      expect(n).toBeGreaterThan(0)
      expect(n).toBeLessThanOrEqual(left)
      if (steps.length > 0) expect(n).toBeLessThanOrEqual(steps[steps.length - 1])
      left -= n
      steps.push(n)
    }
    expect(left).toBe(0)
    expect(steps.length).toBeGreaterThan(5) // 不是一两帧瞬砸
  })

  it('连续小 chunk 输入时保持平滑匀速缓冲（不每次整块瞬吐）', () => {
    let backlog = 0
    const steps: number[] = []
    for (let f = 0; f < 30; f++) {
      backlog += 13 // 模拟每帧到 13 字 chunk
      const n = revealFrameChars(backlog)
      backlog -= n
      if (f >= 5) steps.push(n)
    }
    // 稳定后相邻帧步长波动很小（水流连续，而非 0/13/0/13 抖动）
    for (let i = 1; i < steps.length; i++) expect(Math.abs(steps[i] - steps[i - 1])).toBeLessThanOrEqual(3)
  })

  it('终态追平 drain：任意大小积压都在 ≤8 帧内排空，且单调不回退', () => {
    for (const initialBacklog of [10, 500, 5_000, 50_000, 500_000]) {
      let left = initialBacklog
      let frames = 0
      let remainingFrames = MAX_REVEAL_DRAIN_FRAMES
      while (left > 0 && frames < 20) {
        const n = drainFrameChars(left, remainingFrames)
        expect(n).toBeGreaterThan(0)
        expect(n).toBeLessThanOrEqual(left)
        left -= n
        remainingFrames--
        frames++
      }
      expect(left).toBe(0)
      expect(frames).toBeLessThanOrEqual(MAX_REVEAL_DRAIN_FRAMES)
    }
  })
})
