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

describe('MessageRow 摘要行对齐与流式正文稳定性', () => {
  beforeEach(() => setLang('zh'))

  it('命令摘要 target 去掉 cmd：全角前缀且用完整 cmd，过程说明行套用动词同款灰字样式', () => {
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '',
        ts: 5000,
        streaming: false,
        thinkSegs: [{ sec: 1, at: 900, text: '分析一下目录结构', commentary: true }],
        activity: [
          {
            kind: '命令',
            label: '已执行 cmd：dir v1.0.7\\vendor（退出码 0）',
            cmd: 'dir v1.0.7\\vendor && dir v1.0.7\\js',
            out: 'ok',
            exit: 0,
            ok: true,
            ts: 1000,
          },
        ],
      },
    })
    const verbRow = w.find('.op-row.k-命令 .op-target')
    expect(verbRow.text()).toBe('dir v1.0.7\\vendor && dir v1.0.7\\js')
    const procTarget = w.find('.op-row.k-过程 .op-target')
    expect(procTarget.text()).toBe('过程说明')
    expect(procTarget.classes()).toContain('op-as-verb')
  })

  it('流式中正文不被 stripNarration 反删（后不触发豁免词也不会整段消失/复活）', () => {
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '正在读取目录并检查文件，请稍等',
        ts: 5000,
        streaming: true,
        activity: [],
      },
    })
    expect(w.text()).toContain('正在读取目录并检查文件，请稍等')
  })
})
