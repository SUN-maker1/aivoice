import { describe, expect, it } from 'vitest'
import { toggleTarget, mentionQueryAt, applyMentionToPrompt } from './officeRouting'

describe('office command composer helpers', () => {
  it('single click sets one target, shift click toggles multi targets', () => {
    expect(toggleTarget(['a'], 'b', false)).toEqual(['b'])
    expect(toggleTarget(['a'], 'b', true)).toEqual(['a', 'b'])
    expect(toggleTarget(['a', 'b'], 'a', true)).toEqual(['b'])
    expect(toggleTarget([], 'a', true)).toEqual(['a'])
  })

  it('detects @ mention token at caret and removes it cleanly when picked', () => {
    const text = '帮我做个落地页 @唐'
    const m = mentionQueryAt(text, text.length)
    expect(m).toEqual({ start: text.length - 2, query: '唐' })
    expect(applyMentionToPrompt(text, m!.start, text.length)).toBe('帮我做个落地页')
    expect(mentionQueryAt('普通一句话没有艾特', 6)).toBeNull()
    expect(mentionQueryAt('看看 @林夕 的方案', 7)).toBeNull()
  })
})
