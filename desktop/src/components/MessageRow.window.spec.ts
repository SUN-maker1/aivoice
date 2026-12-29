import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { reactive } from 'vue'
import { setLang } from '../lib/i18n'

vi.mock('../lib/state', () => ({
  toast: vi.fn(),
  activeConv: () => null,
  activeWorkspace: () => null,
  state: reactive({ prefill: null }),
  ui: reactive({ processFull: false }),
}))
vi.mock('../lib/tts', () => ({ speak: vi.fn() }))
vi.mock('../lib/shell', () => ({ setPanelTab: vi.fn() }))
vi.mock('../lib/api', () => ({
  apiHeaders: () => ({}),
  withToken: (u: string) => u,
  wsFile: (p: string) => p,
}))
vi.mock('../lib/clipboard', () => ({ copyText: vi.fn(async () => {}) }))

import MessageRow from './MessageRow.vue'

describe('MessageRow 思考文本单节点渲染（对齐 Kimi ThinkingBlock 单 pre，不拆千行 div）', () => {
  beforeEach(() => setLang('zh'))

  it('10 段各 300 行思考只产生 10 个 .tt-pre 文本节点，不产生 3000 个 .tt-line', () => {
    const segs = Array.from({ length: 10 }, (_, k) => ({
      text: Array.from({ length: 300 }, (_, i) => `第 ${k}-${i} 行思考内容`).join('\n'),
      sec: 2,
      at: 1000 + k * 100,
    }))
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '',
        ts: 5000,
        thinkSegs: segs,
        streaming: false,
        activity: [],
      },
    })
    const thinkRows = w.findAll('.op-row.think')
    expect(thinkRows.length).toBeGreaterThan(0)
    const pres = w.findAll('.op-row.think .tt-pre')
    expect(pres.length).toBe(thinkRows.length) // 每个思考块 1 个文本节点，与行数无关
    expect((pres[0]!.element.textContent || '').length).toBeGreaterThan(2000)
    expect(w.findAll('.op-detail .tt-line').length).toBe(0)
  })
})
