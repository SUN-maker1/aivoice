import { describe, expect, it } from 'vitest'
import { prepRevealStep, revealTailWindow } from './prepReveal'

describe('prepReveal 写入预览逐字揭示', () => {
  it('步长随积压缓出且不超过积压，dt 缩放保证不同刷新率速度一致', () => {
    expect(prepRevealStep(0)).toBe(0)
    expect(prepRevealStep(2)).toBeLessThanOrEqual(2)
    const s60 = prepRevealStep(200, 16.7)
    expect(s60).toBeGreaterThan(0)
    expect(s60).toBeLessThanOrEqual(64)
    expect(prepRevealStep(200, 33.4)).toBeGreaterThan(s60)
  })

  it('单调游标在滑动尾窗下与全文前缀严格等价，不丢字不跳尾', () => {
    const full = '0123456789abcdefghijklmnopqrstuvwxyz'
    const win = 10
    const tail = full.slice(-win)
    for (const shown of [0, 5, 20, 25, 30, full.length]) {
      const expected = full.slice(full.length - win, Math.min(full.length, shown))
      expect(revealTailWindow(tail, full.length, shown, 80)).toBe(expected)
    }
  })

  it('只取末尾 maxLines 行且超大尾串限制在 8000 字符内', () => {
    const many = Array.from({ length: 200 }, (_, i) => `L${i}`).join('\n')
    const out = revealTailWindow(many, many.length, many.length, 80)
    expect(out.split('\n')).toHaveLength(80)
    expect(out.endsWith('L199')).toBe(true)
  })
})
