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

  it('收流定稿不删旁白句、不重建正文 DOM；引用资料只在结束后出现', async () => {
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '方案定了，直接改这里\n\n正在读取目录并检查文件，请稍等',
        ts: 5000,
        streaming: true,
        sources: [{ index: 1, title: '参考资料', url: 'https://example.com' }] as never[],
        activity: [{ kind: '命令', label: '已执行：node -v', ok: true, ts: 5100, tl: 0, cmd: 'node -v' }],
      },
    })
    expect(w.text()).toContain('方案定了，直接改这里')
    expect(w.text()).toContain('正在读取目录并检查文件，请稍等')
    expect(w.find('.src-holder').exists()).toBe(false)
    const mdBefore = w.find('.md').element
    await w.setProps({ streaming: false })
    expect(w.text()).toContain('方案定了，直接改这里')
    expect(w.text()).toContain('正在读取目录并检查文件，请稍等')
    expect(w.find('.md').element).toBe(mdBefore)
    expect(w.find('.src-holder').exists()).toBe(true)
    w.unmount()
  })

  it('只读组第 1→3 条原位扩容复用同一 DOM（不增删顶层行）；命令行不折叠成组；穿插正文段保持正常 .md 正文样式不降格隐藏', async () => {
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '先看一下手部结构\n\n已确认根因',
        ts: 1000,
        streaming: true,
        activity: [
          { kind: '查阅', label: '已读取 js/a.js', ok: true, ts: 1100, tl: 8 },
          { kind: '命令', label: '已执行：echo 1', ok: true, ts: 1200, tl: 8, cmd: 'echo 1' },
          { kind: '命令', label: '已执行：echo 2', ok: true, ts: 1300, tl: 8, cmd: 'echo 2' },
          { kind: '命令', label: '已执行：echo 3', ok: true, ts: 1400, tl: 8, cmd: 'echo 3' },
        ],
      },
    })
    await w.setProps({})
    const groupEl = w.find('.op-row.k-查阅').element
    expect(groupEl).toBeTruthy()
    expect(w.findAll('.op-row.k-命令').length).toBe(3)
    expect(w.find('.op-row.k-命令').exists()).toBe(true)
    // 命令不会被折叠成 1 行汇总
    expect(w.text()).not.toContain('运行了 3 条命令')
    // 工具间穿插正文段与尾部正文一样保持正常 .md 正文样式，不出现 .md-proc 灰字限高块
    expect(w.findAll('.md.md-proc').length).toBe(0)
    expect(w.findAll('.assistant-body > .md').length).toBeGreaterThanOrEqual(2)
    expect(w.find('.assistant-body > .md').text()).toContain('先看一下手部结构')

    await w.setProps({
      activity: [
        { kind: '查阅', label: '已读取 js/a.js', ok: true, ts: 1100, tl: 8 },
        { kind: '查阅', label: '已读取 js/b.js', ok: true, ts: 1150, tl: 8 },
        { kind: '查阅', label: '已读取 js/c.js', ok: true, ts: 1180, tl: 8 },
        { kind: '命令', label: '已执行：echo 1', ok: true, ts: 1200, tl: 8, cmd: 'echo 1' },
        { kind: '命令', label: '已执行：echo 2', ok: true, ts: 1300, tl: 8, cmd: 'echo 2' },
        { kind: '命令', label: '已执行：echo 3', ok: true, ts: 1400, tl: 8, cmd: 'echo 3' },
      ],
    })
    expect(w.findAll('.op-row.k-查阅').length).toBe(1)
    expect(w.find('.op-row.k-查阅').element).toBe(groupEl)
    expect(w.find('.op-row.k-查阅').text()).toContain('3')
    expect(w.findAll('.op-row.k-命令').length).toBe(3)
    w.unmount()
  })

  it('Codex Explored 预览：连续 Read 合并一行文件名、预览最多 3 行；命令严格单行无附加预览行、点开才看输出', async () => {
    setLang('zh')
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '完成',
        ts: 5000,
        streaming: false,
        activity: [
          { kind: '查阅', label: '已读取 js/a.js', ok: true, ts: 1000, secs: 1, tl: 0 },
          { kind: '查阅', label: '已读取 js/b.js', ok: true, ts: 1100, secs: 1, tl: 0 },
          { kind: '搜索', label: '已搜索 grip（5 处）', ok: true, ts: 1200, secs: 1, tl: 0 },
          { kind: '查阅', label: '已列出 js', ok: true, ts: 1300, secs: 1, tl: 0 },
          { kind: '查阅', label: '已读取 js/d.js', ok: true, ts: 1400, secs: 1, tl: 0 },
          { kind: '命令', label: '已执行：node test.js（退出码 0）', ok: true, ts: 1500, secs: 1, tl: 0, cmd: 'node test.js', out: 'L1\nL2\nL3\nL4\nL5\n' },
        ],
      },
    })
    const readPv = w.find('.op-col-pv.read-pv')
    expect(readPv.exists()).toBe(true)
    const readLines = readPv.findAll('.op-pv-ln')
    expect(readLines.length).toBe(3)
    expect(readLines[0].text()).toContain('js/a.js, js/b.js')
    expect(readLines[1].text()).toContain('grip')
    expect(readLines[2].text()).toContain('js')
    expect(readPv.text()).not.toContain('js/d.js')

    expect(w.find('.op-col-pv.cmd-pv').exists()).toBe(false)
    const cmdDetails = w.findAll('details.op-row.k-命令')
    const cmdDet = cmdDetails[cmdDetails.length - 1]
    expect(cmdDet.exists()).toBe(true)
    expect((cmdDet.element as HTMLDetailsElement).open).toBe(false)
    expect(cmdDet.find('.cmd-card').exists()).toBe(false)
    ;(cmdDet.element as HTMLDetailsElement).open = true
    cmdDet.element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()
    expect(cmdDet.find('.cmd-card').exists()).toBe(true)
    expect(cmdDet.text()).toContain('L5')
    w.unmount()
  })
})
