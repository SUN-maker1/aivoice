import { describe, expect, it } from 'vitest'
import { windowToolRows } from './toolGrouping'

describe('windowToolRows 大输出窗口切片', () => {
  it('200 行默认只挂载最后 50 行，折叠其余 150 行；展开后全量返回', () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: i }))
    const w = windowToolRows(rows, 50, false)
    expect(w.rows).toHaveLength(50)
    expect(w.hidden).toBe(150)
    expect(w.rows[0]!.id).toBe(150)
    expect(windowToolRows(rows, 50, true).rows).toHaveLength(200)
    expect(windowToolRows(rows, 50, true).hidden).toBe(0)
  })
})
