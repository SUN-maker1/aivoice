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

let seq = 1000
function act(cmdText: string, out = `stdout of ${cmdText}`, ok = true) {
  seq += 1000
  return {
    kind: '命令',
    label: `已执行命令：${cmdText}（退出码 ${ok ? 0 : 1}）`,
    ok,
    ts: seq,
    secs: 1,
    cmd: `powershell: ${cmdText}`,
    out,
    exit: ok ? 0 : 1,
  }
}

function mountAssistant(activity: any[], streaming = false) {
  return mount(MessageRow, {
    props: {
      role: 'assistant',
      content: streaming ? '' : '已完成检查',
      ts: seq + 5000,
      activity,
      streaming,
    },
  })
}

describe('MessageRow 连续命令折叠组（Kimi 式默认收起）', () => {
  beforeEach(() => setLang('zh'))

  it('2 条连续命令不折叠；≥3 条收成一行，默认关上且内部清单懒挂载', async () => {
    const two = mountAssistant([act('ls'), act('pwd')])
    expect(two.findAll('.op-row.cmd-group-row')).toHaveLength(0)
    expect(two.findAll('.op-row.k-命令')).toHaveLength(2)

    const four = mountAssistant([act('Get-ChildItem .'), act('Get-ChildItem .'), act('ls skills'), act('ls -Force')])
    const group = four.find('details.cmd-group-row')
    expect(group.exists()).toBe(true)
    expect((group.element as HTMLDetailsElement).open).toBe(false)
    expect(group.find('summary .op-verb').text()).toBe('运行了 4 条命令')
    expect(group.findAll('.cg-item')).toHaveLength(0)

    ;(group.element as HTMLDetailsElement).open = true
    group.element.dispatchEvent(new Event('toggle'))
    await four.vm.$nextTick()
    expect(group.findAll('.cg-item')).toHaveLength(4)
    expect(group.findAll('.cg-item').every((d) => !(d.element as HTMLDetailsElement).open)).toBe(true)
    expect(group.findAll('.cg-item-cmd')[0].text()).toBe('Get-ChildItem .')
  })

  it('打开组只出命令清单，再点单条才展开对应卡片；其它子项不受影响', async () => {
    const w = mountAssistant([act('echo one', 'out-one'), act('echo two', 'out-two'), act('echo three', 'out-three')])
    const group = w.find('details.cmd-group-row')
    ;(group.element as HTMLDetailsElement).open = true
    group.element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()

    const items = group.findAll('details.cg-item')
    ;(items[1].element as HTMLDetailsElement).open = true
    items[1].element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()

    expect((items[0].element as HTMLDetailsElement).open).toBe(false)
    expect((items[1].element as HTMLDetailsElement).open).toBe(true)
    expect((items[2].element as HTMLDetailsElement).open).toBe(false)
    // 第 2 个子项的命令卡渲染的是第 2 条自己的输出
    expect(items[1].find('.cmd-strip .cmd-text').text()).toBe('echo two')
    expect(items[1].find('.cmd-out-box').text()).toContain('out-two')
  })

  it('流式中用户手动打开的组不会被顶关，手动关上的组不会被新命令顶开', async () => {
    const list = [act('cmd1'), act('cmd2'), act('cmd3')]
    const w = mountAssistant(list, true)
    const group = w.find('details.cmd-group-row')
    ;(group.element as HTMLDetailsElement).open = true
    group.element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()

    // 第 4 条命令完成进来
    await w.setProps({ activity: [...list, act('cmd4')] })
    const g2 = w.find('details.cmd-group-row')
    expect((g2.element as HTMLDetailsElement).open).toBe(true)
    expect(g2.find('summary .op-verb').text()).toBe('运行了 4 条命令')
    expect(g2.findAll('.cg-item')).toHaveLength(4)

    // 用户手动关上 → 第 5 条进来也保持关闭
    ;(g2.element as HTMLDetailsElement).open = false
    await w.setProps({ activity: [...list, act('cmd4'), act('cmd5')] })
    const g3 = w.find('details.cmd-group-row')
    expect((g3.element as HTMLDetailsElement).open).toBe(false)
    expect(g3.find('summary .op-verb').text()).toBe('运行了 5 条命令')
  })

  it('组内有失败命令时摘要行标出失败数但仍保持收起；穿插其它工具只合并各自连续段', async () => {
    const mixed: any[] = [
      act('a'), act('b'),
      { kind: '查阅', label: '已读取 package.json', ok: true, ts: ++seq, secs: 1 },
      act('c'), act('d', 'boom', false), act('e'),
    ]
    const w = mountAssistant(mixed)
    // 第一段只有 2 条不折叠；第二段 3 条折成一组
    expect(w.findAll('details.cmd-group-row')).toHaveLength(1)
    const group = w.find('details.cmd-group-row')
    expect((group.element as HTMLDetailsElement).open).toBe(false)
    expect(group.find('summary .op-verb').text()).toBe('运行了 3 条命令')
    expect(group.find('.cg-fail-meta').text()).toContain('1 条失败')
    expect(group.findAll('.cg-item')).toHaveLength(0)
    ;(group.element as HTMLDetailsElement).open = true
    group.element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()
    expect(group.findAll('.cg-item')[1].classes()).toContain('fail')
  })

  it('英文界面摘要显示 Ran N commands', () => {
    setLang('en')
    const w = mountAssistant([act('ls'), act('pwd'), act('whoami')])
    expect(w.find('.cmd-group-row summary .op-verb').text()).toBe('Ran 3 commands')
  })

  it('单文件读取行不可展开；0 命中的空结果行不进时间线', () => {
    const w = mountAssistant([
      { kind: '查阅', label: '已读取 pyramid/index.html（第 570-569 行，共 542 行）', ok: true, ts: ++seq, secs: 1, detail: { t: 'read', path: 'pyramid/index.html', total: 542, from: 570, to: 569, snippet: '570\t...' } },
      { kind: '查阅', label: '找到 0 个文件', ok: true, ts: ++seq, secs: 1, detail: { t: 'glob', pattern: 'render/scene/OrbitControls.js', files: [], truncated: false } },
    ])
    expect(w.findAll('.op-row')).toHaveLength(1)
    expect(w.find('.op-row').classes()).toContain('no-detail')
    expect(w.find('.op-row .op-chev').exists()).toBe(false)
  })
})
