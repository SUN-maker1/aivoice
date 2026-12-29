import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyScrollPlan, pauseFollowBottom, scrollToBottom } from './chat'
import { activeConv, newConv, ui } from './state'

describe('chat.ts runtime scroll follow integration', () => {
  let frames: Map<number, FrameRequestCallback>
  let seq = 0
  let sc: HTMLElement & { scrollTop: number; scrollHeight: number; clientHeight: number }
  let smoothRunning = false
  let addedMsg: { role: string; content: string; ts: number } | null = null

  const flush = () => {
    for (let i = 0; i < 6 && frames.size; i++) {
      const batch = [...frames.values()]
      frames.clear()
      batch.forEach((cb) => cb(performance.now()))
    }
  }

  beforeEach(() => {
    frames = new Map()
    seq = 0
    smoothRunning = false
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { const id = ++seq; frames.set(id, cb); return id })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
    if (!window.matchMedia) {
      vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    }

    sc = document.createElement('main') as HTMLElement & { scrollTop: number; scrollHeight: number; clientHeight: number }
    sc.id = 'scroller'
    Object.defineProperty(sc, 'scrollHeight', { configurable: true, get: () => 3000 })
    Object.defineProperty(sc, 'clientHeight', { configurable: true, get: () => 600 })
    sc.scrollTop = 2400
    sc.scrollTo = ((opts: ScrollToOptions) => {
      if (opts.behavior === 'smooth') {
        smoothRunning = true
        sc.scrollTop = 2500
      } else {
        smoothRunning = false
        sc.scrollTop = opts.top ?? sc.scrollTop
      }
    }) as HTMLElement['scrollTo']
    document.body.appendChild(sc)
    ui.stick = true
    ui.lastUserScrollAt = 0
    ui.jumpLatest = false
    newConv()
    const conv = activeConv()
    if (conv) {
      addedMsg = { role: 'user', content: 'scroll test', ts: Date.now() }
      conv.messages.push(addedMsg as any)
    }
  })

  afterEach(() => {
    pauseFollowBottom()
    const conv = activeConv()
    if (conv && addedMsg) conv.messages = conv.messages.filter((m) => m !== addedMsg)
    addedMsg = null
    document.getElementById('scroller')?.remove()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('user scroll up between scheduling and rAF prevents any downward pull', () => {
    scrollToBottom(false)
    expect(frames.size).toBeGreaterThan(0)
    sc.scrollTop = 2100
    pauseFollowBottom()
    flush()
    expect(sc.scrollTop).toBe(2100)
    expect(ui.stick).toBe(false)
    expect(ui.jumpLatest).toBe(true)
  })

  it('repeated wheel-up pause during streaming never calls scrollTo (no fighting native wheel)', () => {
    const spy = vi.spyOn(sc, 'scrollTo')
    scrollToBottom(false)
    pauseFollowBottom()
    spy.mockClear()
    // 模拟连续滚轮上滚 + 流式持续输出 + ResizeObserver 触发非 force 跟随
    for (let i = 0; i < 10; i++) {
      pauseFollowBottom()
      sc.scrollTop -= 60
      scrollToBottom(false)
      flush()
    }
    expect(spy).not.toHaveBeenCalled()
    expect(ui.stick).toBe(false)
    expect(sc.scrollTop).toBe(2400 - 10 * 60)
  })

  it('stick=false never auto-scrolls even when non-streaming and 60s later', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    pauseFollowBottom()
    sc.scrollTop = 1200
    vi.spyOn(Date, 'now').mockReturnValue(1_060_001)
    expect(ui.stick).toBe(false)
    scrollToBottom(false)
    flush()
    expect(sc.scrollTop).toBe(1200)
    expect(ui.stick).toBe(false)
  })

  it('pause stops an in-progress smooth scroll and explicit back-to-latest resumes', () => {
    scrollToBottom(false, true)
    flush()
    expect(smoothRunning).toBe(true)
    pauseFollowBottom()
    expect(smoothRunning).toBe(false)
    expect(ui.stick).toBe(false)

    scrollToBottom(true)
    flush()
    expect(ui.stick).toBe(true)
    expect(sc.scrollTop).toBe(3000)
  })

  it('applyScrollPlan: bottom-expand overrides stick=false and lands at bottom, cancelling queued follow', () => {
    pauseFollowBottom()
    expect(ui.stick).toBe(false)
    scrollToBottom(false)
    applyScrollPlan(2400, true) // 视口 600、scrollHeight 3000 → 最大 scrollTop 为 2400（贴底）
    expect(ui.stick).toBe(true)
    expect(ui.jumpLatest).toBe(false)
    expect(sc.scrollTop).toBe(2400)
    flush()
    expect(sc.scrollTop).toBe(2400)
  })

  it('applyScrollPlan: middle-expand sets stick=false and later frames do not pull back to bottom', () => {
    ui.stick = true
    scrollToBottom(false)
    expect(frames.size).toBeGreaterThan(0)
    applyScrollPlan(1500, false)
    expect(ui.stick).toBe(false)
    expect(sc.scrollTop).toBe(1500)
    expect(ui.jumpLatest).toBe(true)
    flush() // 旧排队帧已被 stop() 取消，不会再把视角拽到 3000
    expect(sc.scrollTop).toBe(1500)
    expect(ui.stick).toBe(false)
  })
})
