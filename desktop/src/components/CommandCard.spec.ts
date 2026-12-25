import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('../lib/state', () => ({ toast: vi.fn() }))
vi.mock('../lib/clipboard', () => ({ copyText: vi.fn(async () => {}) }))

import CommandCard from './CommandCard.vue'

describe('CommandCard 命令详情卡', () => {
  it('去掉 shell 前缀展示命令，普通日志超过 8 行默认预览并可展开/收起', async () => {
    const out = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n')
    const w = mount(CommandCard, { props: { cmd: 'powershell: Get-ChildItem -Force', out, ok: true } })
    expect(w.find('.cmd-title').text()).toBe('PowerShell')
    expect(w.find('.cmd-text').text()).toBe('Get-ChildItem -Force')
    expect(w.findAll('.cmd-out-ln')).toHaveLength(8)
    expect(w.find('.cmd-more-bar').exists()).toBe(true)

    await w.find('.cmd-more-bar').trigger('click')
    expect(w.findAll('.cmd-out-ln')).toHaveLength(12)
    expect(w.find('.cmd-more-bar').text()).toContain('收起')

    await w.find('.cmd-more-bar').trigger('click')
    expect(w.findAll('.cmd-out-ln')).toHaveLength(8)
  })

  it('多个实例的展开状态互不影响（命令组内子项各自独立）', async () => {
    const out = Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n')
    const a = mount(CommandCard, { props: { cmd: 'echo a', out } })
    const b = mount(CommandCard, { props: { cmd: 'echo b', out } })
    await a.find('.cmd-more-bar').trigger('click')
    expect(a.findAll('.cmd-out-ln')).toHaveLength(10)
    expect(b.findAll('.cmd-out-ln')).toHaveLength(8)
  })

  it('失败时带 fail 边框类；无输出显示占位', () => {
    const w = mount(CommandCard, { props: { cmd: 'cmd: bad', out: '', ok: false } })
    expect(w.find('.cmd-card').classes()).toContain('fail')
    expect(w.find('.cmd-title').text()).toBe('CMD')
    expect(w.find('.cmd-out-empty').exists()).toBe(true)
  })
})
