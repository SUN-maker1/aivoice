import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { reactive } from 'vue'

vi.mock('../lib/state', () => ({
  toast: vi.fn(),
  activeConv: () => null,
  state: reactive({ prefill: null }),
  ui: reactive({ processFull: false }),
}))
vi.mock('../lib/tts', () => ({ speak: vi.fn() }))
vi.mock('../lib/shell', () => ({ setPanelTab: vi.fn() }))

import MessageRow from './MessageRow.vue'

describe('MessageRow 运行中命令行展示（手机端）', () => {
  it('运行中不把命令参数没流完的行渲染成「无输出」卡；完成后展示真实 cmd 与输出', async () => {
    const runningProps = {
      role: 'assistant' as const,
      content: '',
      ts: 5000,
      streaming: true,
      activity: [],
      runningTool: { kind: '命令', label: '运行命令', at: 1000 },
    }
    const w = mount(MessageRow, { props: { ...runningProps, prep: null } })
    expect(w.findAll('.cmd-card').length).toBe(0)
    expect(w.findAll('.cmd-out-empty').length).toBe(0)

    await w.setProps({
      runningTool: null,
      streaming: false,
      activity: [{
        kind: '命令',
        label: '已执行命令：npm run build（退出码 0）',
        ok: true,
        ts: 2000,
        cmd: 'npm run build',
        out: 'built ok',
        exit: 0,
      }],
    })
    await w.vm.$nextTick()
    // 手机端「过程」汇总默认收起且不挂载内部操作树；打开后再展开命令行看输出
    const agg = w.find('details.wf-agg')
    expect(agg.exists()).toBe(true)
    ;(agg.element as HTMLDetailsElement).open = true
    agg.element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()
    const det = w.find('details.op-row.k-命令')
    expect(det.exists()).toBe(true)
    ;(det.element as HTMLDetailsElement).open = true
    det.element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()
    expect(w.find('details.op-row.k-命令 .cmd-strip').text()).toBe('npm run build')
    expect(w.text()).toContain('built ok')
    w.unmount()
  })
})
