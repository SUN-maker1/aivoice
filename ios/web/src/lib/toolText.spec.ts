import { describe, it, expect } from 'vitest'
import { retractTrailingCommentary } from './toolText'

describe('retractTrailingCommentary', () => {
  it('撤回尾随旁白及空白并保留前缀正文', () => {
    expect(retractTrailingCommentary('前文\n\n我先打开。\n', '我先打开。')).toEqual({ text: '前文', removed: true })
  })
  it('不匹配时不改动正文', () => {
    expect(retractTrailingCommentary('正文', '别的旁白').removed).toBe(false)
  })
})
