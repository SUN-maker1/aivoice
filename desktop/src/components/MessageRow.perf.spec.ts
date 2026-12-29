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

describe('MessageRow 展开详情滚动性能保护', () => {
  beforeEach(() => setLang('zh'))

  it('非流式消息在 liveSec 秒针变化时保留已展开 diff 行 DOM 引用', async () => {
    const diff = Array.from({ length: 600 }, (_, i) => ({ t: '+', s: `const value${i} = ${i} + 1;`, b: i + 1 }))
    const activity = [{ kind: '修改', label: '已修改 pyramid/index.html', ok: true, ts: 1000, secs: 2, added: 600, removed: 0 }]
    const wsFiles = [{ path: 'pyramid/index.html', written: true, added: 600, removed: 0, diff }]
    const w = mount(MessageRow, {
      props: { role: 'assistant', content: '完成了', ts: 5000, activity, wsFiles, streaming: false },
    })
    const details = w.find('details.op-row')
    expect(details.exists()).toBe(true)
    ;(details.element as HTMLDetailsElement).open = true
    await w.vm.$nextTick()

    const before = w.findAll('.ac-lines .dl').map((d) => d.element)
    expect(before.length).toBe(600)

    await w.setProps({ liveSec: 999 })
    const afterTick = w.findAll('.ac-lines .dl').map((d) => d.element)
    expect(afterTick.every((el, i) => el === before[i])).toBe(true)

    await w.setProps({ activity: [{ ...activity[0] }], wsFiles: [{ ...wsFiles[0] }] })
    const afterActCopy = w.findAll('.ac-lines .dl').map((d) => d.element)
    expect(afterActCopy.every((el, i) => el === before[i])).toBe(true)
    w.unmount()
  })

  it('超长思考段默认只渲染末尾 400 行，点击后展开全文', async () => {
    const longText = Array.from({ length: 1000 }, (_, i) => `第 ${i + 1} 行分析内容`).join('\n')
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '正文',
        ts: 5000,
        streaming: false,
        thinkSegs: [{ sec: 10, at: 1200, text: longText }],
        activity: [],
      },
    })
    const details = w.find('details.op-row.k-思考')
    expect(details.exists()).toBe(true)
    ;(details.element as HTMLDetailsElement).open = true
    await w.vm.$nextTick()

    const pre = w.find('details.op-row.k-思考 .tt-pre')
    expect(pre.exists()).toBe(true)
    expect(pre.text()).toContain('第 1000 行')
    expect(pre.text()).not.toContain('第 600 行')
    const btn = w.find('details.op-row.k-思考 .seg-more-btn')
    expect(btn.exists()).toBe(true)
    await btn.trigger('click')
    expect(w.find('details.op-row.k-思考 .tt-pre').text()).toContain('第 1 行分析内容')
    w.unmount()
  })

  it('运行中的命令走 X 式骨架预处理：没拿到命令文本就先出骨架卡，拿到后同一卡片流式补齐且不误出「无输出」', async () => {
    const baseProps = {
      role: 'assistant' as const,
      content: '',
      ts: 5000,
      streaming: true,
      activity: [],
      runningTool: { kind: '命令', label: '正在执行', at: 1000, phase: 'composing' },
    }
    const w = mount(MessageRow, { props: { ...baseProps, prep: null } })
    const skelRow = w.find('details.op-row.k-命令')
    expect(skelRow.exists()).toBe(true)
    expect(skelRow.find('.op-target').text()).toBe('正在生成命令')
    expect(skelRow.find('.cmd-card.running').exists()).toBe(true)
    expect(skelRow.find('.cmd-out-skel').exists()).toBe(true)
    expect(skelRow.find('.cmd-out-empty').exists()).toBe(false)
    w.unmount()

    const w2 = mount(MessageRow, {
      props: {
        ...baseProps,
        prep: { kind: 'cmd', path: '', lines: 0, chars: 26, tail: 'node scripts/check.mjs --all', cps: 50, at: 1000 },
      },
    })
    const row = w2.find('details.op-row.k-命令')
    expect(row.exists()).toBe(true)
    await w2.vm.$nextTick()
    expect(row.find('.cmd-card.running').exists()).toBe(true)
    expect(row.find('.cmd-text').text()).toContain('node scripts/check.mjs --all')
    expect(row.find('.cmd-caret').exists()).toBe(true)
    expect(row.find('.wp-body').exists()).toBe(false)
    expect(row.find('.cmd-out-empty').exists()).toBe(false)

    // 切到正式执行态（tool_start 补齐完整命令）：phase 变为 running，光标消失，命令仍是完整全文
    await w2.setProps({
      runningTool: { kind: '命令', label: '正在执行', at: 1000, phase: 'running' },
      prep: { kind: 'cmd', path: '', lines: 0, chars: 34, tail: 'node scripts/check.mjs --all --report', cps: 0, at: 1010 },
    })
    expect(row.find('.cmd-live-pill').text()).toContain('执行中')
    expect(row.find('.cmd-caret').exists()).toBe(false)
    expect(row.find('.cmd-text').text()).toBe('node scripts/check.mjs --all --report')
    expect(row.find('.cmd-out-skel').exists()).toBe(true)
    w2.unmount()
  })
})
