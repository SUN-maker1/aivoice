import { describe, expect, it } from 'vitest'
import { MAX_REVEAL_STEP, REVEAL_TICK_MS, revealStepSize } from './revealPace'

describe('正文打字机平滑曲线 revealStepSize', () => {
  it('小积压（≤6 字）零延迟直接吐完，不拖慢慢速模型跟手感', () => {
    expect(revealStepSize(0)).toBe(0)
    expect(revealStepSize(3)).toBe(3)
    expect(revealStepSize(6)).toBe(6)
  })

  it('中等积压按可读速度平稳流出，不一口爆', () => {
    const n = revealStepSize(100)
    expect(n).toBeGreaterThanOrEqual(15)
    expect(n).toBeLessThanOrEqual(40)
    const n2 = revealStepSize(500)
    expect(n2).toBeLessThanOrEqual(60)
  })

  it('大积压严格封顶在 MAX_REVEAL_STEP（1600 字/秒），不会一次性砸出整屏', () => {
    expect(revealStepSize(1000)).toBeLessThanOrEqual(MAX_REVEAL_STEP)
    expect(revealStepSize(5000)).toBe(MAX_REVEAL_STEP)
    expect(revealStepSize(50000)).toBe(MAX_REVEAL_STEP)
    const maxCps = (MAX_REVEAL_STEP / REVEAL_TICK_MS) * 1000
    expect(maxCps).toBeLessThanOrEqual(1600)
  })
})
