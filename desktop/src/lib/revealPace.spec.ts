import { describe, expect, it } from 'vitest'
import { REVEAL_DRAIN_MAX_STEP_CHARS, REVEAL_MAX_STEP_CHARS, revealDrainFrameChars, revealFrameChars } from './revealPace'

describe('Codex 式贴人读速率揭示', () => {
  it('边界：0/极小积压不超发', () => {
    expect(revealFrameChars(0)).toBe(0)
    expect(revealFrameChars(1)).toBe(1)
    expect(revealFrameChars(2)).toBe(1)
    expect(revealDrainFrameChars(0)).toBe(0)
    expect(revealDrainFrameChars(1)).toBe(1)
  })

  it('300 字突发包摊成连续水流：不瞬砸（≥15 帧）也不拖沓（≤3s），步长随积压衰减柔和落地', () => {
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
    expect(steps.length).toBeGreaterThanOrEqual(15) // 60fps 下 ≥250ms，肉眼是流动不是瞬现
    expect(steps.length).toBeLessThanOrEqual(180)
  })

  it('1000 字大突发也摊开（≥30 帧），单帧步长不超过上限', () => {
    let left = 1000
    let frames = 0
    while (left > 0 && frames < 600) {
      const n = revealFrameChars(left)
      expect(n).toBeGreaterThan(0)
      expect(n).toBeLessThanOrEqual(REVEAL_MAX_STEP_CHARS)
      left -= n
      frames++
    }
    expect(left).toBe(0)
    expect(frames).toBeGreaterThanOrEqual(30)
  })

  it('匀速小 chunk 输入时揭示步长稳定（水流连续，不 0/N 抖动）', () => {
    let backlog = 0
    const steps: number[] = []
    for (let f = 0; f < 40; f++) {
      backlog += 4 // ≈240cps 的稳定模型输出
      const n = revealFrameChars(backlog)
      backlog -= n
      if (f >= 10) steps.push(n)
    }
    for (let i = 1; i < steps.length; i++) expect(Math.abs(steps[i]! - steps[i - 1]!)).toBeLessThanOrEqual(2)
  })

  it('快速模型（8 字/帧≈480cps）稳态落后量有界，不无限积压', () => {
    let backlog = 0
    for (let f = 0; f < 600; f++) {
      backlog += 8
      backlog -= revealFrameChars(backlog)
    }
    // 稳态落后 ≈ (480−200)/0.5 = 560 字以内，且不再增长
    expect(backlog).toBeLessThanOrEqual(800)
    let backlog2 = backlog
    backlog2 += 8 * 60
    for (let f = 0; f < 60; f++) backlog2 -= revealFrameChars(backlog2)
    expect(Math.abs(backlog2 - backlog)).toBeLessThanOrEqual(80)
  })

  it('收流排水：追赶加强，大积压 ~2s 内匀速排完不瞬砸', () => {
    expect(REVEAL_DRAIN_MAX_STEP_CHARS).toBeGreaterThan(REVEAL_MAX_STEP_CHARS)
    for (const initialBacklog of [50, 1_000, 5_000]) {
      let left = initialBacklog
      let frames = 0
      while (left > 0 && frames < 300) {
        const n = revealDrainFrameChars(left)
        expect(n).toBeGreaterThan(0)
        expect(n).toBeLessThanOrEqual(Math.min(left, REVEAL_DRAIN_MAX_STEP_CHARS))
        left -= n
        frames++
      }
      expect(left).toBe(0)
      // 5000 字积压 ≤200 帧（3.3s 内排完），单帧最大 60 字
      if (initialBacklog === 5_000) expect(frames).toBeLessThanOrEqual(200)
    }
  })
})
