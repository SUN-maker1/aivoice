import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'

import CommandCard from './CommandCard.vue'

describe('手机端 CommandCard', () => {
  it('普通输出完整渲染，失败带 fail 类', () => {
    const w = mount(CommandCard, { props: { cmd: 'ls -la', out: 'a.txt\nb.txt', ok: false } })
    expect(w.find('.cmd-strip').text()).toBe('ls -la')
    expect(w.findAll('.cmd-m-plain').map((n) => n.text())).toEqual(['a.txt', 'b.txt'])
    expect(w.find('.cmd-card').classes()).toContain('fail')
  })
})
