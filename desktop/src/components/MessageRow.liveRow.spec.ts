import { describe, it, expect, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, reactive } from 'vue'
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

describe('MessageRow 实时状态行（.work-live）', () => {
  it('行首使用与工具行一致的 .act-ico 槽位；展开后用单个 .tt-pre 渲染尾部 80 行', async () => {
    setLang('zh')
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
    expect(txt).toContain('第 71 行') // 尾部 80 行（150-80+1=71）
    expect(txt).not.toContain('第 70 行')
    w.unmount()
  })

  it('工具间隙的思考内嵌在该工具之后的时间线位置，不沉底；思考秒数按当前段计', async () => {
    setLang('zh')
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '',
        ts: 1000,
        streaming: true,
        reasoning: '第一段旧思考\n第二段正在分析模型部件',
        reasoningDur: 20,
        reasoningSec: 170,
        reasoningLive: true,
        reasoningSegAt: Date.now() - 3000,
        reasoningSegTl: 0,
        reasoningSegOffset: '第一段旧思考\n'.length,
        activity: [
          { kind: '命令', label: '已执行：node --check js/game.js', ok: true, ts: Date.now() - 10000, secs: 1, tl: 0, cmd: 'node --check js/game.js' },
        ],
      },
    })
    await flushPromises()
    const live = w.find('details.work-live')
    expect(live.exists()).toBe(true)
    expect(live.find('.wl-label').text()).not.toContain('170')
    expect(live.find('.wl-label').text()).toMatch(/正在思考/)
    // 内嵌在操作组容器里，排在已完成的命令行之后（而不是底部独立块）
    expect(live.element.parentElement?.classList.contains('wf-agg-body')).toBe(true)
    const cmdRow = w.find('.op-row.k-命令')
    expect(cmdRow.exists()).toBe(true)
    expect(cmdRow.element.compareDocumentPosition(live.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 展开只显示当前思考段的内容
    const det = live.element as HTMLDetailsElement
    det.open = true
    det.dispatchEvent(new Event('toggle'))
    await nextTick()
    expect(w.find('.wl-body .tt-pre').text()).toContain('第二段正在分析模型部件')
    expect(w.find('.wl-body .tt-pre').text()).not.toContain('第一段旧思考')
    w.unmount()
  })

  it('工具开始生成参数或执行时不再残留「正在思考」行', async () => {
    setLang('zh')
    const w = mount(MessageRow, {
      props: {
        role: 'assistant',
        content: '',
        ts: 1000,
        streaming: true,
        reasoning: '刚结束的一段思考',
        reasoningLive: false,
        reasoningSegAt: 500,
        runningTool: { kind: '命令', label: '正在执行', at: Date.now(), phase: 'running' },
        activity: [
          { kind: '命令', label: '已执行：node --check js/game.js', ok: true, ts: Date.now() - 5000, secs: 1, tl: 0, cmd: 'node --check js/game.js' },
        ],
      },
    })
    await flushPromises()
    expect(w.find('details.work-live').exists()).toBe(false)
    expect(w.text()).not.toContain('正在思考')
    w.unmount()
  })

  it('思考①→命令→思考②：每段思考收束在原位，后续命令排在下面而不是插到上面', async () => {
    setLang('zh')
    const t0 = Date.now()
    const seg1 = '第一段思考：检查材质与模型'
    const seg2 = seg1 + '\n第二段思考：确认手部和袖口命名'
    const base = {
      role: 'assistant' as const,
      content: '',
      ts: t0,
      streaming: true,
      activity: [
        { kind: '搜索', label: '已搜索 makeMats|buildModel（4 处）', ok: true, ts: t0 + 1000, secs: 1, tl: 0 },
      ],
      thinkSegs: [] as { sec: number; at: number; text?: string; tl?: number }[],
      reasoning: seg1,
      reasoningLive: true,
      reasoningSegAt: t0 + 2000,
      reasoningSegTl: 0,
      reasoningSegOffset: 0,
    }
    const w = mount(MessageRow, { props: base })
    await flushPromises()
    expect(w.find('details.work-live').exists()).toBe(true)
    expect(w.find('.op-row').element.compareDocumentPosition(w.find('details.work-live').element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // 思考①结束，模型开始跑 node --check 命令
    await w.setProps({
      reasoningLive: false,
      reasoning: seg1,
      runningTool: { kind: '命令', label: '正在执行', at: t0 + 8000, phase: 'running' },
      thinkSegs: [{ sec: 5, at: t0 + 2000, text: seg1, tl: 0 }],
    })
    await flushPromises()
    expect(w.find('details.work-live').exists()).toBe(false)

    // 命令完成进 activity，模型进入思考②
    const props2 = {
      ...base,
      reasoning: seg2,
      reasoningLive: true,
      reasoningSegAt: t0 + 20000,
      reasoningSegOffset: seg1.length + 1,
      runningTool: null,
      thinkSegs: [{ sec: 5, at: t0 + 2000, text: seg1, tl: 0 }],
      activity: [
        ...base.activity,
        { kind: '命令', label: '已执行：node --check js/game.js', ok: true, ts: t0 + 18000, secs: 2, tl: 0, cmd: 'node --check js/game.js' },
      ],
    }
    await w.setProps(props2)
    await flushPromises()
    const live = w.find('details.work-live')
    expect(live.exists()).toBe(true)
    expect(live.text()).toContain('正在思考')
    const allRows = Array.from((w.element as HTMLElement).querySelectorAll<HTMLElement>('.op-item-wrap, .wf-agg-body > details.work-live'))
    const liveIdx = allRows.indexOf(live.element as HTMLElement)
    // 它前面是两条已结束的历史行（查阅/搜索 + 命令 + 第一段思考过程），后面没有任何比它晚的工具
    const beforeTexts = allRows.slice(0, liveIdx).map((el) => el.textContent || '')
    expect(beforeTexts.some((s) => s.includes('node --check js/game.js'))).toBe(true)
    // 单条搜索只占一行：动作 + 关键词 + 处数都在摘要行里，不铺子项
    const searchWrap = w.findAll('.op-item-wrap')[0]
    expect(searchWrap!.text()).toContain('已搜索')
    expect(searchWrap!.text()).toContain('makeMats|buildModel')
    expect(searchWrap!.text()).toContain('4 处')
    expect(searchWrap!.find('.od-explore').exists()).toBe(false)
    expect(live.element.parentElement?.querySelectorAll('details.work-live').length).toBe(1)
    w.unmount()
  })
})
