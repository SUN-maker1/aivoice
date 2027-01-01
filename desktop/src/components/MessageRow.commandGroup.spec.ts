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

describe('MessageRow 命令行只增不减（不折组防弹跳）', () => {
  beforeEach(() => setLang('zh'))

  it('连续命令保持各自独立行、默认收起且不折成 cmd-group-row；展开各自查看自己的输出', async () => {
    const four = mountAssistant([act('echo one', 'out-one'), act('Get-ChildItem .'), act('echo three', 'out-three'), act('ls -Force')])
    expect(four.findAll('.cmd-group-row')).toHaveLength(0)
    const rows = four.findAll('.op-row.k-命令')
    expect(rows).toHaveLength(4)
    expect(rows.every((r) => !(r.element as HTMLDetailsElement).open)).toBe(true)

    ;(rows[2].element as HTMLDetailsElement).open = true
    rows[2].element.dispatchEvent(new Event('toggle'))
    await four.vm.$nextTick()
    expect(rows[2].find('.cmd-strip .cmd-text').text()).toBe('echo three')
    expect(rows[2].find('.cmd-out-box').text()).toContain('out-three')
    expect((rows[0].element as HTMLDetailsElement).open).toBe(false)
  })

  it('流式中第 4/5 条命令进来时，已有命令行 DOM 原地保留，手动展开的行不被顶关也不顶开其它行', async () => {
    const list = [act('cmd1', 'out1'), act('cmd2', 'out2'), act('cmd3', 'out3')]
    const w = mountAssistant(list, true)
    const firstThree = w.findAll('.op-row.k-命令').map((r) => r.element as HTMLDetailsElement)
    ;(firstThree[1] as HTMLDetailsElement).open = true
    firstThree[1].dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()

    await w.setProps({ activity: [...list, act('cmd4', 'out4')] })
    await w.setProps({ activity: [...list, act('cmd4', 'out4'), act('cmd5', 'out5')] })
    const after = w.findAll('.op-row.k-命令')
    expect(after).toHaveLength(5)
    expect(after.slice(0, 3).map((r) => r.element as HTMLDetailsElement)).toEqual(firstThree)
    expect((after[1].element as HTMLDetailsElement).open).toBe(true)
    expect((after[0].element as HTMLDetailsElement).open).toBe(false)
    expect((after[3].element as HTMLDetailsElement).open).toBe(false)
  })

  it('失败的命令不进时间线（退出码非 0 / ok=false 都隐藏），成功命令仍各自独立成行', () => {
    const w = mountAssistant([act('a'), act('d', 'boom', false), act('e')])
    const rows = w.findAll('.op-row.k-命令')
    expect(rows).toHaveLength(2)
    expect(w.findAll('.op-row.fail')).toHaveLength(0)
    expect(w.text()).not.toContain('boom')
    expect(rows[1].text()).toContain('e')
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
