import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('../lib/state', () => ({ toast: vi.fn() }))
vi.mock('../lib/clipboard', () => ({ copyText: vi.fn(async () => {}) }))

import CommandCard from './CommandCard.vue'

describe('CommandCard 命令详情卡', () => {
  it('去掉 shell 前缀展示命令，输出全部行渲染不省略', () => {
    const out = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n')
    const w = mount(CommandCard, { props: { cmd: 'powershell: Get-ChildItem -Force', out, ok: true } })
    expect(w.find('.cmd-title').text()).toBe('PowerShell')
    expect(w.find('.cmd-text').text()).toBe('Get-ChildItem -Force')
    expect(w.findAll('.cmd-out-ln')).toHaveLength(12)
    expect(w.find('.cmd-more-bar').exists()).toBe(false)
    expect(w.find('.cmd-line-count').text()).toContain('12')
  })

  it('多个实例各自渲染全量输出（命令组内子项互不干扰）', () => {
    const out = Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n')
    const a = mount(CommandCard, { props: { cmd: 'echo a', out } })
    const b = mount(CommandCard, { props: { cmd: 'echo b', out } })
    expect(a.findAll('.cmd-out-ln')).toHaveLength(10)
    expect(b.findAll('.cmd-out-ln')).toHaveLength(10)
    expect(a.find('.cmd-more-bar').exists()).toBe(false)
    expect(b.find('.cmd-more-bar').exists()).toBe(false)
  })

  it('失败时带 fail 边框类；无输出显示占位', () => {
    const w = mount(CommandCard, { props: { cmd: 'cmd: bad', out: '', ok: false } })
    expect(w.find('.cmd-card').classes()).toContain('fail')
    expect(w.find('.cmd-title').text()).toBe('CMD')
    expect(w.find('.cmd-out-empty').exists()).toBe(true)
  })

  it('运行骨架态（composing）：命令未到时命令槽与输出槽都出骨架条，绝不显示「无输出」', () => {
    const w = mount(CommandCard, { props: { cmd: '', out: '', running: true, composing: true } })
    expect(w.find('.cmd-card').classes()).toContain('running')
    expect(w.find('.cmd-live-pill').text()).toContain('生成命令中')
    expect(w.find('.cmd-strip').exists()).toBe(true)
    expect(w.find('.cmd-skel-slot .ui-skel i').exists()).toBe(true)
    expect(w.findAll('.cmd-skel-slot .ui-skel i').length).toBe(2)
    expect(w.find('.cmd-out-skel .ui-skel').exists()).toBe(true)
    expect(w.findAll('.cmd-out-skel .ui-skel i').length).toBe(3)
    expect(w.find('.cmd-out-empty').exists()).toBe(false)
    expect(w.find('.cmd-out-meta').text()).toContain('待执行')
  })

  it('执行中骨架态（running 非 composing）：命令已写完后去掉打字光标，输出仍显示等待骨架', async () => {
    const w = mount(CommandCard, {
      props: { cmd: 'powershell: New-Item -ItemType Directory -Force -Path v1.0.1', out: '', running: true, composing: false },
    })
    expect(w.find('.cmd-live-pill').text()).toContain('执行中')
    expect(w.find('.cmd-text').text()).toContain('New-Item -ItemType Directory')
    expect(w.find('.cmd-caret').exists()).toBe(false)
    expect(w.find('.cmd-skel-slot').exists()).toBe(false)
    expect(w.find('.cmd-out-skel').exists()).toBe(true)
    expect(w.find('.cmd-out-meta').text()).toContain('等待输出')
    expect(w.find('.cmd-out-empty').exists()).toBe(false)

    await w.setProps({ out: '1272972', running: false, composing: false })
    expect(w.find('.cmd-out-skel').exists()).toBe(false)
    expect(w.findAll('.cmd-out-ln').length).toBe(1)
    expect(w.find('.cmd-out-ln').text()).toBe('1272972')
    expect(w.find('.cmd-live-pill').exists()).toBe(false)
  })

  it('composing 时有部分命令：显示已生成部分并带打字光标，不画命令骨架条', () => {
    const w = mount(CommandCard, { props: { cmd: 'powershell: New-Item -ItemTy', running: true, composing: true } })
    expect(w.find('.cmd-skel-slot').exists()).toBe(false)
    expect(w.find('.cmd-text').text()).toContain('New-Item -ItemTy')
    expect(w.find('.cmd-caret').exists()).toBe(true)
  })

  it('普通输出默认自动折行（nowrap=false），点切换按钮切到原始对齐再切回', async () => {
    const w = mount(CommandCard, { props: { cmd: 'dir', out: 'C:\\Users\\long\\path\\to\\dir\\v1.0.2 的目录', ok: true } })
    expect(w.find('.cmd-out-scroll').classes()).not.toContain('nowrap')
    const btn = w.find('.cmd-wrap-btn')
    expect(btn.exists()).toBe(true)
    expect(btn.text()).toBe('自动换行')
    await btn.trigger('click')
    expect(w.find('.cmd-out-scroll').classes()).toContain('nowrap')
    expect(btn.text()).toBe('原始对齐')
    await btn.trigger('click')
    expect(w.find('.cmd-out-scroll').classes()).not.toContain('nowrap')
  })

  it('shell prop 识别 CMD/PowerShell 卡片标题；中文行全角字符带 wch 定宽格且文本不丢', () => {
    const w = mount(CommandCard, {
      props: { cmd: 'dir v1.0.7', shell: 'cmd', out: '2026/12/30  <DIR>  目录\n1 个文件' },
    })
    expect(w.find('.cmd-title').text()).toBe('CMD')
    expect(w.findAll('.wch').map((n) => n.text())).toEqual(['目', '录', '个', '文', '件'])
    expect(w.findAll('.cmd-out-ln')[0]!.text()).toBe('2026/12/30  <DIR>  目录')
  })
})
