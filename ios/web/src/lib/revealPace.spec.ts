import { describe, expect, it } from 'vitest'
import { REVEAL_DRAIN_MAX_STEP_CHARS, REVEAL_MAX_STEP_CHARS, revealDrainFrameChars, revealFrameChars } from './revealPace'

describe('Codex 式贴人读速率揭示（手机端与桌面端同款）', () => {
  it('边界：0/极小积压不超发', () => {
    expect(revealFrameChars(0)).toBe(0)
    expect(revealFrameChars(1)).toBe(1)
    expect(revealDrainFrameChars(0)).toBe(0)
  })

  it('300 字突发包摊成连续水流：不瞬砸也不拖沓，步长单调不增', () => {
    let left = 300
    const steps: number[] = []
    while (left > 0 && steps.length < 300) {
      const n = revealFrameChars(left)
      expect(n).toBeGreaterThan(0)
      expect(n).toBeLessThanOrEqual(left)
      if (steps.length > 0) expect(n).toBeLessThanOrEqual(steps[steps.length - 1]!)
      left -= n
      steps.push(n)
    }
    expect(left).toBe(0)
    expect(steps.length).toBeGreaterThanOrEqual(15)
    expect(steps.length).toBeLessThanOrEqual(180)
  })

  it('匀速小 chunk 输入时揭示步长稳定', () => {
    let backlog = 0
    const steps: number[] = []
    for (let f = 0; f < 40; f++) {
      backlog += 4
      const n = revealFrameChars(backlog)
      backlog -= n
      if (f >= 10) steps.push(n)
    }
    for (let i = 1; i < steps.length; i++) expect(Math.abs(steps[i]! - steps[i - 1]!)).toBeLessThanOrEqual(2)
  })

  it('收流排水上限放宽且大积压匀速排完', () => {
    expect(REVEAL_DRAIN_MAX_STEP_CHARS).toBeGreaterThan(REVEAL_MAX_STEP_CHARS)
    let left = 5000
    let frames = 0
    while (left > 0 && frames < 300) {
      const n = revealDrainFrameChars(left)
      expect(n).toBeGreaterThan(0)
      expect(n).toBeLessThanOrEqual(Math.min(left, REVEAL_DRAIN_MAX_STEP_CHARS))
      left -= n
      frames++
    }
    expect(left).toBe(0)
    expect(frames).toBeLessThanOrEqual(200)
  })
})
