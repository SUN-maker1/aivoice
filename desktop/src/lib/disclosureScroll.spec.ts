import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { handleDisclosureClick, cancelDisclosureScroll } from './disclosureScroll'
import { scrollToBottom } from './chat'
import { ui } from './state'

interface Sim {
  sc: HTMLElement
  det: HTMLDetailsElement
  summary: HTMLElement
  body: HTMLElement
  setDetHeight: (h: number) => void
  getMaxTop: () => number
}

describe('disclosureScroll 点击展开/收起联动视口', () => {
  let now = 10_000
  let seq = 0
  let frames = new Map<number, FrameRequestCallback>()
  let sims: Sim[] = []

  const flushMicro = async () => {
    await nextTick()
    await Promise.resolve()
  }
  const stepFrames = async (count: number, stepMs = 16) => {
    for (let i = 0; i < count; i++) {
      now += stepMs
      const batch = [...frames.values()]
      frames.clear()
      batch.forEach((cb) => cb(now))
      await flushMicro()
    }
  }

  /** 构造几何自洽的消息流：#scroller 屏幕 top=100 高 600，det 内容偏移 2000，尾部余量 trailing，下面可再放 belowExtra 内容 */
  function setup(opts: { detH?: number; belowExtra?: number; stick?: boolean; scrollTop?: number } = {}): Sim {
    const detH0 = opts.detH ?? 24
    const belowExtra = opts.belowExtra ?? 0
    const trailing = 56
    let detH = detH0

    const sc = document.createElement('div')
    sc.id = 'scroller'
    sc.style.overflowY = 'auto'
    Object.defineProperty(sc, 'clientHeight', { get: () => 600, configurable: true })
    Object.defineProperty(sc, 'scrollHeight', { get: () => 2000 + detH + trailing + belowExtra, configurable: true })
    sc.getBoundingClientRect = () => ({ top: 100, bottom: 700, height: 600, left: 0, right: 800, width: 800, x: 0, y: 100, toJSON() {} }) as DOMRect
    sc.scrollTo = ((o: ScrollToOptions) => {
      sc.scrollTop = Math.max(0, Math.min(o.top ?? sc.scrollTop, sc.scrollHeight - sc.clientHeight))
    }) as HTMLElement['scrollTo']
    sc.scrollTop = opts.scrollTop ?? (sc.scrollHeight - sc.clientHeight) // 默认初始贴底

    const messages = document.createElement('div')
    messages.id = 'messages'
    sc.appendChild(messages)

    const det = document.createElement('details')
    if (belowExtra === 0) det.className = 'work-live'
    else det.className = 'op-row'
    Object.defineProperty(det, 'clientHeight', { get: () => detH, configurable: true })
    det.getBoundingClientRect = () => {
      const top = 100 + (2000 - sc.scrollTop)
      return { top, bottom: top + detH, height: detH, left: 20, right: 740, width: 720, x: 20, y: top, toJSON() {} } as DOMRect
    }

    const summary = document.createElement('summary')
    summary.getBoundingClientRect = () => {
      const top = 100 + (2000 - sc.scrollTop)
      return { top, bottom: top + 24, height: 24, left: 20, right: 740, width: 720, x: 20, y: top, toJSON() {} } as DOMRect
    }
    det.appendChild(summary)

    const body = document.createElement('div')
    body.className = 'wl-body'
    Object.defineProperty(body, 'offsetHeight', { get: () => Math.max(0, detH - 24), configurable: true })
    body.getBoundingClientRect = () => ({ top: 0, bottom: 0, height: detH - 24, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON() {} }) as DOMRect
    det.appendChild(body)

    messages.appendChild(det)
    // 与 App.vue 的 @click.passive="onMessagesClick" 一致的真实事件委托接线
    messages.addEventListener('click', (ev) => { handleDisclosureClick(ev as MouseEvent) })
    document.body.appendChild(sc)

    ui.stick = opts.stick ?? true
    ui.jumpLatest = false

    const s: Sim = { sc, det, summary, body, setDetHeight: (h) => { detH = h }, getMaxTop: () => sc.scrollHeight - sc.clientHeight }
    sims.push(s)
    return s
  }

  function clickSummary(s: Sim, openAfter: boolean) {
    // 模拟浏览器 click 默认动作：先触发 Vue 容器 click 委托（capture/bubble 期间 open 还是旧值），随后改 open 并发 toggle
    s.summary.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    s.det.open = openAfter
    if (s.body) s.body.style.display = openAfter ? '' : 'none'
    s.det.dispatchEvent(new Event('toggle', { bubbles: true }))
  }

  beforeEach(() => {
    now = 10_000
    seq = 0
    frames = new Map()
    sims = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { const id = ++seq; frames.set(id, cb); return id })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
    if (!window.matchMedia) vi.stubGlobal('matchMedia', () => ({ matches: false }))
    vi.stubGlobal('CSS', { supports: (q: string) => String(q).includes('details-content') })
  })

  afterEach(() => {
    cancelDisclosureScroll()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.getElementById('scroller')?.remove()
  })

  it('点最下面「正在思考」展开：随高度动画平滑往下滚，动画结束后正好到底且保持跟随', async () => {
    const s = setup({ detH: 24, stick: true }) // 初始 scrollTop=1480 贴底
    expect(s.sc.scrollTop).toBe(1480)
    clickSummary(s, true)
    await flushMicro()

    // 模拟 300ms 内高度从 24 长到 284（每 16ms 长 ~14px），与跟滚 rAF 同步推进
    let h = 24
    for (let f = 0; f < 30; f++) {
      h = Math.min(284, h + (284 - 24) / 20)
      s.setDetHeight(h)
      await stepFrames(1, 16)
    }
    await stepFrames(10, 16) // 跑过 360ms 收尾窗口
    expect(s.sc.scrollTop).toBe(s.getMaxTop())
    expect(s.getMaxTop()).toBeGreaterThan(1480 + 200) // 视角确实往最下面走了
    expect(ui.stick).toBe(true)
    expect(ui.jumpLatest).toBe(false)
  })

  it('先上滚离开底部（stick=false），再点最底部展开：视角仍滚到最下面并恢复跟随', async () => {
    const s = setup({ detH: 24, stick: false, scrollTop: 1300 })
    clickSummary(s, true)
    await flushMicro()
    s.setDetHeight(284) // 瞬时环境（无动画）直接到底
    await stepFrames(5, 16)
    expect(s.sc.scrollTop).toBe(s.getMaxTop())
    expect(s.sc.scrollTop).toBeGreaterThan(1300)
    expect(ui.stick).toBe(true)
  })

  it('点中部的展开：只向下滚到露出详情（标题不顶出屏幕），之后流式 scrollToBottom(false) 不会拽走', async () => {
    const s = setup({ detH: 24, belowExtra: 1500, stick: true }) // 下面还有 1500px 内容
    s.sc.scrollTop = 1100 // 让该行位于屏幕偏下位置：screenTop = 100 + (2000-1100) = 1000? 调到可见下半部
    // 调整 det 内容位置不好改（固定 2000），把 scrollTop 设为 1450 → screenTop=650（视口 100..700 内贴底处）
    s.sc.scrollTop = 1450
    clickSummary(s, true)
    await flushMicro()
    s.setDetHeight(500) // 展开出 476px 详情
    await stepFrames(30, 16)

    expect(ui.stick).toBe(false)
    // 滚完之后该行 summary 仍在视口内（屏幕 108..700 之间）
    const sumTop = 100 + (2000 - s.sc.scrollTop)
    expect(sumTop).toBeGreaterThanOrEqual(100)
    expect(sumTop).toBeLessThan(700)
    // 下方能看到计划露出的详情区域（展开体底边收进视口底之上）
    expect(sumTop + 500).toBeLessThanOrEqual(700)

    // 模拟流式 delta 调非 force scrollToBottom：绝不被拉回全篇底部
    const pos = s.sc.scrollTop
    scrollToBottom(false)
    await stepFrames(5, 16)
    expect(s.sc.scrollTop).toBe(pos)
    expect(ui.stick).toBe(false)
  })

  it('不可展开行（.no-detail）和 summary 内的按钮点击：不动滚动也不打断贴底', async () => {
    const s = setup({ detH: 24, stick: true })
    s.det.classList.add('op-row', 'no-detail')
    s.summary.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushMicro()
    await stepFrames(12, 16)
    expect(ui.stick).toBe(true)
    expect(s.sc.scrollTop).toBe(1480)

    // summary 内放一个按钮（如代码块复制），点击不应触发任何展开滚动/解跟随
    const inner = document.createElement('button')
    inner.className = 'code-copy'
    s.summary.appendChild(inner)
    const ev = new MouseEvent('click', { bubbles: true })
    Object.defineProperty(ev, 'target', { value: inner })
    expect(handleDisclosureClick(ev)).toBe(false)
    await flushMicro()
    await stepFrames(12, 16)
    expect(ui.stick).toBe(true)
    expect(s.sc.scrollTop).toBe(1480)
  })

  it('展开动画进行中用户滚轮向上：立即停止本次自动跟滚，后续增高不再拽动视口', async () => {
    const s = setup({ detH: 24, stick: true })
    clickSummary(s, true)
    await flushMicro()
    s.setDetHeight(100)
    await stepFrames(2, 16)
    const posAfterTwo = s.sc.scrollTop

    // 用户在 scroller 内滚轮
    s.sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -60, bubbles: true }))
    s.setDetHeight(284)
    await stepFrames(30, 16)
    expect(s.sc.scrollTop).toBe(posAfterTwo)
  })

  it.each(['fast-open', 'cg-item'])('无 CSS 高度动画的 %s 行：视角多帧平滑滑行到完整露出详情底，滑行帧不逐帧量容器几何', async (cls) => {
    const s = setup({ detH: 24, belowExtra: 1200, stick: true })
    s.det.className = cls === 'fast-open' ? 'op-row fast-open' : 'cg-item'
    s.sc.scrollTop = 1540 // summary 屏幕 top = 560，位于视口 100..700 偏下处
    clickSummary(s, true)
    await flushMicro()
    s.setDetHeight(480) // 高度一次性到位（无 block-size 过渡）

    // 推进到 startTrack 已执行、滑行刚起步但远未结束（220ms 窗口前段）
    await stepFrames(5, 16)
    const posEarly = s.sc.scrollTop
    expect(posEarly).toBeGreaterThan(1540)
    // 起点 1540，完整露出目标 > 1850：起步位置应明显小于终值（不是 1 帧瞬移到位）
    expect(posEarly).toBeLessThan(1800)

    const origRect = s.det.getBoundingClientRect.bind(s.det)
    let rectCalls = 0
    s.det.getBoundingClientRect = () => { rectCalls++; return origRect() }
    await stepFrames(5, 16) // 仍在 220ms 滑行窗口内
    expect(rectCalls).toBe(0) // 纯 scrollTop 插值，不逐帧量 DOM
    expect(s.sc.scrollTop).toBeGreaterThan(posEarly)
    await stepFrames(25, 16)

    expect(ui.stick).toBe(false)
    const sumTop = 100 + (2000 - s.sc.scrollTop)
    expect(sumTop).toBeGreaterThanOrEqual(100)
    expect(sumTop + 480).toBeLessThanOrEqual(700)
  })

  it('fast-open 行视角滑行中用户滚轮上滚：立即停止自动滑行，不与用户抢滚动条', async () => {
    const s = setup({ detH: 24, belowExtra: 1200, stick: true })
    s.det.className = 'op-row fast-open'
    s.sc.scrollTop = 1540
    clickSummary(s, true)
    await flushMicro()
    s.setDetHeight(480)
    await stepFrames(3, 16)
    const posBeforeWheel = s.sc.scrollTop
    s.sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -60, bubbles: true }))
    await stepFrames(25, 16)
    expect(s.sc.scrollTop).toBe(posBeforeWheel)
  })

  it('非 summary 按钮：底部「还有 N 个文件」展开滚到底，「显示更早」前插保持按钮屏幕位置不动', async () => {
    const s = setup({ detH: 24, stick: true })
    const more = document.createElement('button')
    more.className = 'wc-more'
    s.det.querySelector(':scope > summary')!.after(more) // 放在容器内模拟文件卡
    // 初始容器高度包含按钮位置微调：直接把 .wc-more 当作独立测高控制
    const card = document.createElement('details')
    card.className = 'ws-card'
    card.open = true
    const cs = document.createElement('summary')
    card.appendChild(cs)
    card.appendChild(more)
    s.sc.firstElementChild!.appendChild(card)

    let cardH = 120
    const csTopOffset = 2300 // 位于原 det 下方 276px
    card.getBoundingClientRect = () => {
      const top = 100 + (csTopOffset - s.sc.scrollTop)
      return { top, bottom: top + cardH, height: cardH, left: 0, right: 700, width: 700, x: 0, y: top, toJSON() {} } as DOMRect
    }
    cs.getBoundingClientRect = () => ({ top: card.getBoundingClientRect().top, bottom: card.getBoundingClientRect().top + 24, height: 24, left: 0, right: 700, width: 700, x: 0, y: 0, toJSON() {} }) as DOMRect
    // 重设 #scroller 的 scrollHeight 由 det + card 决定
    const baseSH = 2000 + 24 + 56
    Object.defineProperty(s.sc, 'scrollHeight', { get: () => baseSH + cardH + 20 })
    s.sc.scrollTop = s.sc.scrollHeight - s.sc.clientHeight

    more.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    cardH = 320 // 展开多出 200px 文件行（上方插入，按钮下移，卡片总高 +200）
    await flushMicro()
    await stepFrames(3, 16)
    expect(s.sc.scrollTop).toBe(s.sc.scrollHeight - s.sc.clientHeight)
    expect(ui.stick).toBe(true)
  })
})
