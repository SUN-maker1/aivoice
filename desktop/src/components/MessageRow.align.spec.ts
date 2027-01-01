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
    // 查阅/搜索合并组收起态只留一行 summary，不再铺额外的预览子行；点击展开才看明细
    expect(w.find('.op-col-pv.read-pv').exists()).toBe(false)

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

  it('单条查阅不成组：显示「已读取 + 文件 + 行范围」，不再只剩没有信息的「探索」', () => {
    setLang('zh')
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '完成',
        ts: 5000,
        streaming: false,
        activity: [
          { kind: '查阅', label: '已读取 README.md（第 1-50 行，共 300 行）', ok: true, ts: 1000, secs: 1, tl: 0 },
        ],
      },
    })
    const row = w.find('.op-row.k-查阅')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('已读取')
    expect(row.text()).toContain('README.md')
    expect(row.text()).toContain('第 1-50 行')
    expect(row.text()).not.toContain('探索')
    w.unmount()
  })

  it('查阅组展开：Codex 式列表卡（图标 + 读取/搜索 + 目标 + 行数/处数）；列目录、0 命中、失败读取与失败命令都不进时间线', async () => {
    setLang('zh')
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '完成',
        ts: 5000,
        streaming: false,
        activity: [
          { kind: '查阅', label: '已读取 README.md', ok: true, ts: 1000, secs: 1, tl: 0 },
          { kind: '查阅', label: '已读取 docs/HANDOFF_PROGRESS.md（第 1-44 行，共 44 行）', ok: true, ts: 1100, secs: 1, tl: 0 },
          { kind: '查阅', label: '已搜索 grip（5 处）', ok: true, ts: 1200, secs: 1, tl: 0 },
          { kind: '查阅', label: '已列出 ..（8 项）', ok: true, ts: 1250, secs: 1, tl: 0 },
          { kind: '查阅', label: '找到 0 个文件', ok: true, ts: 1260, secs: 1, tl: 0 },
          { kind: '查阅', label: '已读取 ghost.js', ok: false, ts: 1270, secs: 1, tl: 0 },
          { kind: '命令', label: '已执行 cmd：type nope.txt（退出码 1）', ok: false, ts: 1300, secs: 1, tl: 0, cmd: 'type nope.txt', out: 'nope', exit: 1 },
        ],
      },
    })
    // 失败命令、列目录、0 命中、失败读取全被过滤 → 时间线只剩 1 个查阅组
    expect(w.findAll('.op-row')).toHaveLength(1)
    expect(w.findAll('.op-row.k-命令')).toHaveLength(0)
    const group = w.find('.op-row.k-查阅')
    expect(group.text()).toContain('查阅 3 次')
    expect(w.text()).not.toContain('ghost.js')
    expect(w.text()).not.toContain('nope.txt')
    ;(group.element as HTMLDetailsElement).open = true
    group.element.dispatchEvent(new Event('toggle'))
    await w.vm.$nextTick()
    const rows = group.findAll('.od-explore .od-x-row')
    expect(rows).toHaveLength(3)
    expect(rows[0].find('.od-x-ico svg').exists()).toBe(true)
    expect(rows[0].text()).toContain('读取')
    expect(rows[0].text()).toContain('README.md')
    expect(rows[1].text()).toContain('docs/')
    expect(rows[1].text()).toContain('HANDOFF_PROGRESS.md')
    expect(rows[1].text()).toContain('第 1-44 行')
    expect(rows[2].text()).toContain('搜索')
    expect(rows[2].text()).toContain('grip')
    expect(rows[2].text()).toContain('5 处')
    w.unmount()
  })

  it('收流定稿顺序兜底：旧版 reset 遗留的超长 tl 不再把整段正文顶到最上面，正文仍与思考/命令交错', () => {
    setLang('zh')
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '第一段正文。\n\n第二段正文。',
        ts: 5000,
        streaming: false,
        thinkSegs: [{ sec: 1, at: 1000, text: '先想想', tl: 500 }],
        activity: [
          { kind: '命令', label: '已执行 cmd：echo ok（退出码 0）', ok: true, ts: 1200, secs: 1, tl: 6, cmd: 'echo ok', out: 'ok', exit: 0 },
        ],
      },
    })
    const nodes = w.findAll('.assistant-body > .md, .assistant-body > .op-group')
    expect(nodes.length).toBeGreaterThanOrEqual(4)
    expect(nodes[0]!.classes()).toContain('op-group')
    expect(nodes[0]!.text()).toContain('深度思考')
    expect(nodes[1]!.classes()).toContain('md')
    expect(nodes[1]!.text()).toContain('第一段正文。')
    expect(nodes[2]!.classes()).toContain('op-group')
    expect(nodes[2]!.text()).toContain('echo ok')
    expect(nodes[3]!.classes()).toContain('md')
    expect(nodes[3]!.text()).toContain('第二段正文。')
    w.unmount()
  })

  it('流式多轮思考：已完成段在前、「正在思考」行按 tl 锚点插回原位（无正文时按时间排在已完成段之后）', () => {
    setLang('zh')
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '',
        ts: 900,
        streaming: true,
        reasoningLive: true,
        reasoningSegAt: 2000,
        reasoningSegTl: 0,
        thinkSegs: [{ sec: 1, at: 1000, text: '第一轮思考', tl: 0 }],
        activity: [],
      },
    })
    const liveRows = w.findAll('.work-live')
    const doneRows = w.findAll('.op-row.think')
    expect(doneRows.length).toBe(1)
    expect(liveRows.length).toBe(1)
    // 已完成「深度思考」行必须在「正在思考」行之前（同一 ops 组内按发生时间排序）
    const all = w.findAll('.assistant-body .op-row.think, .assistant-body .work-live')
    const idxDone = all.findIndex((n) => n.classes().includes('op-row'))
    const idxLive = all.findIndex((n) => n.classes().includes('work-live'))
    expect(idxDone).toBeGreaterThanOrEqual(0)
    expect(idxLive).toBeGreaterThan(idxDone)
    w.unmount()
  })

  it('「正在思考」行 tl 锚点绝不超出可见正文：burst 起点带旧正文长度（跨 reset 脏数据）时收到正文尾部，不插到已完成思考链之上', () => {
    setLang('zh')
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: 'reset 后的新正文。',
        ts: 900,
        streaming: true,
        reasoningLive: true,
        reasoningSegAt: 2000,
        reasoningSegTl: 8000,
        thinkSegs: [{ sec: 1, at: 1000, text: '第一轮思考', tl: 0 }],
        activity: [],
      },
    })
    const all = w.findAll('.assistant-body .op-row.think, .assistant-body .work-live, .assistant-body > .md')
    const kinds = all.map((n) => (n.classes().includes('work-live') ? 'live' : n.classes().includes('op-row') ? 'think' : 'text'))
    // 期望顺序：已完成思考段 → 正文 → 正在思考（live 永远在已完成思考链之后）
    expect(kinds).toEqual(['think', 'text', 'live'])
    w.unmount()
  })

  it('间隙态「正在思考」行永远排在时间线最尾部，不因 at 停在旧 burst 起点而插进已完成思考链中间', () => {
    setLang('zh')
    const t0 = Date.now()
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '',
        ts: t0 - 120000,
        streaming: true,
        // burst 已收束（reasoningLive=false）但 reasoning 还在、reasoningDur 未定格：工具轮间隙态
        reasoning: '第一段思考\n第二段思考',
        reasoningSec: 118,
        reasoningLive: false,
        reasoningSegAt: t0 - 118000,
        thinkSegs: [
          { sec: 2, at: t0 - 119000, text: '第一段思考', tl: 0 },
          { sec: 3, at: t0 - 60000, text: '第二段思考', tl: 0 },
        ],
        activity: [
          { kind: '命令', label: '已执行：node --check js/game.js', ok: true, ts: t0 - 115000, secs: 1, tl: 0, cmd: 'node --check js/game.js' },
          { kind: '命令', label: '已执行：node --check js/main.js', ok: true, ts: t0 - 55000, secs: 1, tl: 0, cmd: 'node --check js/main.js' },
        ],
      },
    })
    const rows = w.findAll('.assistant-body .op-row, .assistant-body .work-live')
    expect(rows.length).toBeGreaterThanOrEqual(5)
    // 实时行必须在最后一行，后面不能再有已完成的工具/思考行
    expect(rows[rows.length - 1]!.classes()).toContain('work-live')
    expect(rows[0]!.text()).toContain('深度思考')
    // 间隙秒数不拿整轮累计的 118s 冒充当前这一段
    expect(rows[rows.length - 1]!.text()).not.toContain('118')
    w.unmount()
  })

  it('reasoningLive=true 但 burst 起点早于后续已完成段时，实时思考行同样收到最尾', () => {
    setLang('zh')
    const t0 = Date.now()
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '',
        ts: t0 - 120000,
        streaming: true,
        reasoning: '第一段思考\n第二段思考',
        reasoningLive: true,
        reasoningSegAt: t0 - 118000,
        reasoningSegTl: 0,
        reasoningSegOffset: 0,
        thinkSegs: [
          { sec: 2, at: t0 - 119000, text: '第一段思考', tl: 0 },
          { sec: 3, at: t0 - 60000, text: '第二段思考', tl: 0 },
        ],
        activity: [
          { kind: '命令', label: '已执行：node --check js/game.js', ok: true, ts: t0 - 55000, secs: 1, tl: 0, cmd: 'node --check js/game.js' },
        ],
      },
    })
    const rows = w.findAll('.assistant-body .op-row, .assistant-body .work-live')
    expect(rows[rows.length - 1]!.classes()).toContain('work-live')
    expect(rows[rows.length - 1]!.text()).toContain('正在思考')
    w.unmount()
  })
})
