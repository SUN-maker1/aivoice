import { describe, it, expect, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, reactive } from 'vue'

vi.mock('../lib/state', () => ({
  toast: vi.fn(),
  activeConv: () => null,
  state: reactive({ prefill: null }),
  ui: reactive({ processFull: false }),
}))
vi.mock('../lib/tts', () => ({ speak: vi.fn() }))
vi.mock('../lib/shell', () => ({ setPanelTab: vi.fn() }))

import MessageRow from './MessageRow.vue'

describe('MessageRow 实时状态行（.work-live，与桌面一致）', () => {
  it('行首使用 .act-ico 槽位；展开后单 .tt-pre 渲染尾部 80 行而非逐行 div', async () => {
    const lines = Array.from({ length: 150 }, (_, i) => `第 ${i + 1} 行中文思考内容，分析金字塔动画结构`)
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '',
        ts: 5000,
        streaming: true,
        thinking: true,
        reasoning: lines.join('\n'),
        reasoningSec: 5,
        activity: [],
      },
    })
    const live = w.find('details.work-live')
    expect(live.exists()).toBe(true)
    expect(live.find('summary > .act-ico.wl-ico').exists()).toBe(true)
    expect(live.find('summary .wl-chev').exists()).toBe(true)

    const det = live.element as HTMLDetailsElement
    det.open = true
    det.dispatchEvent(new Event('toggle'))
    await flushPromises()
    await nextTick()

    const body = w.find('.wl-body')
    expect(body.exists()).toBe(true)
    expect(body.findAll('.tt-pre')).toHaveLength(1)
    expect(body.findAll('.tt-line')).toHaveLength(0)
    const txt = body.find('.tt-pre').text()
    expect(txt).toContain('第 150 行')
    expect(txt).toContain('第 71 行')
    expect(txt).not.toContain('第 70 行')
    w.unmount()
  })
})
