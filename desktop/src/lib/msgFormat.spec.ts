import { describe, it, expect } from 'vitest'
import { fmtTotal, fmtClock, isTrivialText, snapToSentence } from './msgFormat'

describe('消息格式化纯函数', () => {
  it('fmtTotal 秒/分格式', () => {
    expect(fmtTotal(9)).toBe('9s')
    expect(fmtTotal(65)).toBe('1m5s')
    expect(fmtTotal(600)).toBe('10m0s')
  })

  it('fmtTotal 无效值返回空', () => {
    expect(fmtTotal(0)).toBe('')
    expect(fmtTotal(-1)).toBe('')
    expect(fmtTotal(NaN)).toBe('')
    expect(fmtTotal(700000)).toBe('')
  })

  it('isTrivialText 只识别纯标点碎文本', () => {
    expect(isTrivialText('…')).toBe(true)
    expect(isTrivialText('。。')).toBe(true)
    expect(isTrivialText('  ... ')).toBe(true)
    expect(isTrivialText('好的')).toBe(false)
    expect(isTrivialText('a.')).toBe(false)
  })

  it('snapToSentence 前移到句子边界', () => {
    const raw = '已经确认。现在开始'
    // tl 落在「现在」后，应前移到「。」之后
    const idx = raw.indexOf('现在') + 2
    expect(snapToSentence(raw, 0, idx)).toBe(raw.indexOf('。') + 1)
  })

  it('snapToSentence 无边界时保持原位置', () => {
    expect(snapToSentence('abcdefghij', 0, 8)).toBe(8)
  })

  it('snapToSentence 不越界到 prev 之前', () => {
    const raw = 'ab。cd'
    expect(snapToSentence(raw, 3, 6)).toBe(6)
  })

  it('fmtClock 补零', () => {
    const d = new Date(2026, 0, 1, 9, 5)
    expect(fmtClock(d.getTime())).toBe('09:05')
  })
})
