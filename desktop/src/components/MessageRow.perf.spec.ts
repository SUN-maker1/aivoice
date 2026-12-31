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
    details.element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()

    const before = w.findAll('.ac-lines .dl').map((d) => d.element)
    // 虚拟滚动：600 行 diff 只挂载视口附近几十行，不再把 600 个节点全塞进 DOM
    expect(before.length).toBeGreaterThan(10)
    expect(before.length).toBeLessThan(80)
    expect(w.find('.ac-lines .dl-code').text()).toContain('value0')

    await w.setProps({ liveSec: 999 })
    const afterTick = w.findAll('.ac-lines .dl').map((d) => d.element)
    expect(afterTick.length).toBe(before.length)
    expect(afterTick.every((el, i) => el === before[i])).toBe(true)

    await w.setProps({ activity: [{ ...activity[0] }], wsFiles: [{ ...wsFiles[0] }] })
    const afterActCopy = w.findAll('.ac-lines .dl').map((d) => d.element)
    expect(afterActCopy.length).toBe(before.length)
    expect(afterActCopy.every((el, i) => el === before[i])).toBe(true)
    w.unmount()
  })

  it('同一文件多次修改不合并成 ×N（Kimi Code 式每次修改独立成行、各自看本次 diff 与 +A -R）', async () => {
    const activity = [
      { kind: '修改', label: '已修改 v1.0.5/js/textures.js', ok: true, ts: 1000, added: 230, removed: 0, diff: [{ t: '+', s: 'tex-edit-1', b: 1 }] },
      { kind: '修改', label: '已修改 v1.0.5/js/world.js', ok: true, ts: 1100, added: 213, removed: 0, diff: [{ t: '+', s: 'world-edit-1', b: 1 }] },
      { kind: '修改', label: '已修改 v1.0.5/js/textures.js', ok: true, ts: 1200, added: 1, removed: 1, diff: [{ t: '-', s: 'tex-old', a: 1 }, { t: '+', s: 'tex-edit-2', b: 1 }] },
      { kind: '修改', label: '已修改 v1.0.5/js/textures.js', ok: true, ts: 1300, added: 54, removed: 39, diff: [{ t: '+', s: 'tex-edit-3', b: 2 }] },
    ]
    const w = mount(MessageRow, {
      props: { role: 'assistant', content: '完成了', ts: 5000, activity, wsFiles: [], streaming: false },
    })
    const rows = w.findAll('details.op-row.k-修改')
    expect(rows.length).toBe(4)
    expect(w.findAll('.op-count').length).toBe(0)
    expect(rows.some((r) => r.text().includes('×'))).toBe(false)
    // 时间顺序保留，每次修改显示本次 +A -R（不出现 +0/-0 空项）
    expect(rows[0].text()).toContain('textures.js')
    expect(rows[1].text()).toContain('world.js')
    expect(rows[2].text()).toContain('textures.js')
    expect(rows[0].find('.d-add').text()).toBe('+230')
    expect(rows[0].find('.d-rem').exists()).toBe(false)
    expect(rows[2].find('.d-add').text()).toBe('+1')
    expect(rows[2].find('.d-rem').text()).toBe('-1')

    // 折叠行未展开前不挂载 DiffLines；展开第 1、3 行各自看到当次修改的 diff
    expect(w.findAll('.ac-lines').length).toBe(0)
    const d0 = rows[0].element as HTMLDetailsElement
    d0.open = true
    rows[0].element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()
    expect(rows[0].find('.ac-lines').text()).toContain('tex-edit-1')
    expect(rows[0].find('.ac-lines').text()).not.toContain('tex-edit-3')
    const d2 = rows[2].element as HTMLDetailsElement
    d2.open = true
    rows[2].element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()
    expect(rows[2].find('.ac-lines').text()).toContain('tex-edit-2')
    w.unmount()
  })

  it('运行中的编辑预览显示多行内容并标注当前处/字段，不再卡在旧的一行', async () => {
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '',
        ts: 5000,
        streaming: true,
        activity: [],
        runningTool: { kind: '修改', label: '正在编辑 v1.0.5/js/main.js', at: 1000 },
        prep: { kind: 'file', path: 'v1.0.5/js/main.js', field: 'new', editIndex: 2, lines: 3, chars: 20, tail: 'const a = 1\nconst b = 2\nconst c = 3', cps: 0, at: 1000 },
      },
    })
    const box = w.find('.wp-body')
    expect(box.exists()).toBe(true)
    expect(box.text()).toContain('const a = 1')
    expect(box.text()).toContain('const c = 3')
    expect(w.find('.ac-diff-head').text()).toContain('第 2 处')
    await w.setProps({ prep: { kind: 'file', path: 'v1.0.5/js/main.js', field: 'old', editIndex: 3, lines: 2, chars: 12, tail: 'let x = 1\nlet y = 2', cps: 0, at: 1100 } })
    expect(w.find('.ac-diff-head').text()).toContain('正在读取原文')
    expect(w.find('.ac-diff-head').text()).toContain('第 3 处')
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

  it('运行中的命令默认收起：用户点开才出骨架卡并流式补齐，手动收起不被后续参数流顶开', async () => {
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
    expect((skelRow.element as HTMLDetailsElement).open).toBe(false)
    expect(skelRow.find('.cmd-card.running').exists()).toBe(false)

    ;(skelRow.element as HTMLDetailsElement).open = true
    skelRow.element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()
    expect(skelRow.find('.cmd-card.running').exists()).toBe(true)
    expect(skelRow.find('.cmd-out-skel').exists()).toBe(true)
    expect(skelRow.find('.cmd-out-empty').exists()).toBe(false)

    ;(skelRow.element as HTMLDetailsElement).open = false
    skelRow.element.dispatchEvent(new Event('toggle'))
    await w.setProps({
      runningTool: { kind: '命令', label: '正在执行', at: 1000, phase: 'composing' },
      prep: { kind: 'cmd', path: '', lines: 0, chars: 20, tail: 'npm run build', cps: 30, at: 1100 },
    })
    expect((skelRow.element as HTMLDetailsElement).open).toBe(false)
    w.unmount()

    const w2 = mount(MessageRow, {
      props: {
        ...baseProps,
        prep: { kind: 'cmd', path: '', lines: 0, chars: 26, tail: 'node scripts/check.mjs --all', cps: 50, at: 1000 },
      },
    })
    const row = w2.find('details.op-row.k-命令')
    expect(row.exists()).toBe(true)
    expect((row.element as HTMLDetailsElement).open).toBe(false)
    ;(row.element as HTMLDetailsElement).open = true
    row.element.dispatchEvent(new Event('toggle'))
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
