import { describe, it, expect } from 'vitest'
import { MESSAGE_WINDOW_CAP, windowMessages, createMessageKeys } from './messageWindow'

const many = Array.from({ length: 200 }, (_, i) => ({ i }))

describe('windowMessages', () => {
  it('短列表全量渲染且没有「加载更早」', () => {
    const r = windowMessages(many.slice(0, 10))
    expect(r.items).toHaveLength(10)
    expect(r.hasEarlier).toBe(false)
    expect(r.start).toBe(0)
  })

  it('默认只挂尾部 60 条', () => {
    const r = windowMessages(many)
    expect(r.items).toHaveLength(MESSAGE_WINDOW_CAP)
    expect(r.items[0].m.i).toBe(200 - MESSAGE_WINDOW_CAP)
    expect(r.items.at(-1)?.m.i).toBe(199)
    expect(r.hasEarlier).toBe(true)
  })

  it('realIndex 始终是原数组下标，分支/回退逻辑不会错位', () => {
    const r = windowMessages(many)
    expect(r.items[0].realIndex).toBe(140)
    expect(r.items[59].realIndex).toBe(199)
  })

  it('加载更早按 60 条递增，直到全部可见', () => {
    expect(windowMessages(many, 60).items).toHaveLength(120)
    expect(windowMessages(many, 200).items).toHaveLength(200)
    expect(windowMessages(many, 200).hasEarlier).toBe(false)
  })

  it('cap 与 expanded 的异常值被收敛到合法范围', () => {
    expect(windowMessages(many, -5).items).toHaveLength(MESSAGE_WINDOW_CAP)
    expect(windowMessages(many, 0, 0).items).toHaveLength(1) // cap 最小 1，绝不开成 0/负数
    expect(windowMessages(many, 0, 200).items).toHaveLength(200)
  })
})

describe('createMessageKeys', () => {
  it('同一对象稳定拿同一个 key，不同对象不复用', () => {
    const key = createMessageKeys<{ i: number }>()
    const a = { i: 1 }
    const b = { i: 1 }
    expect(key(a)).toBe(key(a))
    expect(key(a)).not.toBe(key(b))
  })
})
