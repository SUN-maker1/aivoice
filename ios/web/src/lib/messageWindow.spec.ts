import { describe, it, expect } from 'vitest'
import { MESSAGE_WINDOW_CAP, windowMessages, createMessageKeys } from './messageWindow'

const many = Array.from({ length: 200 }, (_, i) => ({ i }))

describe('windowMessages（手机端）', () => {
  it('长会话只挂尾部 60 条，realIndex 保留原下标', () => {
    const r = windowMessages(many)
    expect(r.items).toHaveLength(MESSAGE_WINDOW_CAP)
    expect(r.items[0].m.i).toBe(140)
    expect(r.items[0].realIndex).toBe(140)
    expect(r.items.at(-1)?.realIndex).toBe(199)
    expect(r.hasEarlier).toBe(true)
  })

  it('短列表无需加载更早', () => {
    const r = windowMessages(many.slice(0, 3))
    expect(r.items).toHaveLength(3)
    expect(r.hasEarlier).toBe(false)
  })

  it('加载更早递增到全量', () => {
    expect(windowMessages(many, 60).items).toHaveLength(120)
    expect(windowMessages(many, 300).items).toHaveLength(200)
    expect(windowMessages(many, 300).hasEarlier).toBe(false)
  })
})

describe('createMessageKeys（手机端）', () => {
  it('同一消息对象 key 稳定', () => {
    const key = createMessageKeys<{ i: number }>()
    const a = { i: 1 }
    expect(key(a)).toBe(key(a))
    expect(key(a)).not.toBe(key({ i: 1 }))
  })
})
