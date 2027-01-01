import { describe, expect, it } from 'vitest'
import {
  bottomGap, createScrollFollow, innerScrollConsumesWheel, isScrollUpKey, nextStickAfterScroll,
  planAnchorKeepScroll, planToggleScroll, shouldAutoScroll,
} from './scrollFollow'

function fakeHost() {
  let now = 10_000
  let seq = 0
  const frames = new Map<number, () => void>()
  return {
    host: {
      now: () => now,
      requestFrame: (cb: () => void) => { const id = ++seq; frames.set(id, cb); return id },
      cancelFrame: (id: number) => { frames.delete(id) },
      reducedMotion: () => false,
    },
    advance(ms: number) { now += ms },
    flush() {
      for (let i = 0; i < 5 && frames.size; i++) {
        const batch = [...frames.values()]
        frames.clear()
        batch.forEach((cb) => cb())
      }
    },
    get pending() { return frames.size },
  }
}

describe('scroll follow controller', () => {
  it('non-force never moves when user paused follow, even after 60 seconds', () => {
    const fh = fakeHost()
    const f = createScrollFollow(fh.host)
    let stick = false
    const sc = { scrollTop: 300, scrollHeight: 2000, clientHeight: 600, scrollTo: () => { sc.scrollTop = 1400 } }
    fh.advance(60_000)
    expect(f.scrollToBottom(sc, { force: false, getStick: () => stick, setStick: (v) => { stick = v } })).toBe(false)
    fh.flush()
    expect(sc.scrollTop).toBe(300)
    expect(stick).toBe(false)
  })

  it('cancels already queued animation frame and second-frame pin when user scrolls up before rAF', () => {
    const fh = fakeHost()
    const f = createScrollFollow(fh.host)
    let stick = true
    const sc = { scrollTop: 1000, scrollHeight: 2000, clientHeight: 600, scrollTo: () => { sc.scrollTop = 1400 } }
    f.scrollToBottom(sc, { getStick: () => stick, setStick: (v) => { stick = v } })
    expect(fh.pending).toBe(1)
    f.stop()
    stick = false
    fh.flush()
    expect(sc.scrollTop).toBe(1000)

    // 已进入第一帧后再暂停，第二帧补钉也不能把人拽下去
    stick = true
    f.scrollToBottom(sc, { getStick: () => stick, setStick: (v) => { stick = v } })
    fh.flush()
    expect(sc.scrollTop).toBe(1400)
    sc.scrollTop = 800
    stick = false
    f.stop()
    fh.flush()
    expect(sc.scrollTop).toBe(800)
  })

  it('force re-enables follow for explicit back-to-latest / send', () => {
    const fh = fakeHost()
    const f = createScrollFollow(fh.host)
    let stick = false
    const sc = { scrollTop: 100, scrollHeight: 2000, clientHeight: 600, scrollTo: (o: { top: number }) => { sc.scrollTop = o.top } }
    f.scrollToBottom(sc, { force: true, getStick: () => stick, setStick: (v) => { stick = v } })
    expect(stick).toBe(true)
    fh.flush()
    expect(sc.scrollTop).toBe(2000)
    expect(f.isProgrammatic()).toBe(true)
  })

  it('stop() during non-smooth follow never writes scrollTo (preserves native wheel smooth scroll)', () => {
    const fh = fakeHost()
    const f = createScrollFollow(fh.host)
    let stick = true
    let calls = 0
    const sc = { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600, scrollTo: (o: { top: number }) => { calls++; sc.scrollTop = o.top } }
    f.scrollToBottom(sc, { getStick: () => stick, setStick: (v) => { stick = v } })
    fh.flush()
    expect(calls).toBeGreaterThan(0)
    calls = 0
    const beforeStop = sc.scrollTop
    sc.scrollTop = beforeStop - 60 // 用户已往上滚了一点
    f.stop(sc)
    f.stop(sc)
    expect(calls).toBe(0)
    expect(sc.scrollTop).toBe(beforeStop - 60)
  })

  it('pinNow 同帧同步贴底（无需等下一帧 rAF）并标记为程序化滚动', () => {
    const fh = fakeHost()
    const f = createScrollFollow(fh.host)
    const sc = {
      scrollTop: 1200, scrollHeight: 2600, clientHeight: 600,
      scrollTo: (o: { top: number }) => { sc.scrollTop = Math.min(o.top, sc.scrollHeight - sc.clientHeight) },
    }
    f.pinNow(sc)
    expect(fh.pending).toBe(0)
    expect(sc.scrollTop).toBe(2000)
    expect(f.isProgrammatic()).toBe(true)
  })
})

describe('outer scroll intent rules', () => {
  it('user scroll up away from bottom detaches even without a gesture window (scrollbar drag / inertia); content-shrink clamp at bottom keeps stick', () => {
    // 拖滚动条/惯性上滚：没有 wheel/touch 手势标记，只要真的离开底部就停跟随（防流式输出反复拉回）
    expect(nextStickAfterScroll({ stick: true, gap: 300, delta: -400, userGesture: false })).toBe(false)
    expect(nextStickAfterScroll({ stick: true, gap: 24, delta: -1, userGesture: false })).toBe(false)
    // 内容回缩被浏览器钳 scrollTop（仍在底部 gap=0）不是用户上滚，继续贴底
    expect(nextStickAfterScroll({ stick: true, gap: 0, delta: -200, userGesture: false })).toBe(true)
    // 仍在底部但明确是用户手势上移（哪怕几像素）→ 立刻脱离
    expect(nextStickAfterScroll({ stick: true, gap: 6, delta: -2, userGesture: true })).toBe(false)
    // 程序化贴底的向下 delta 绝不把已脱离的用户重新粘回底部
    expect(nextStickAfterScroll({ stick: false, gap: 0, delta: 30, userGesture: true, downIntent: true, programmatic: true })).toBe(false)
    expect(nextStickAfterScroll({ stick: false, gap: 0, delta: 20, userGesture: false })).toBe(false)
  })

  it('small upward deltas during user gesture detach immediately; downward to bottom resumes only with explicit down intent', () => {
    expect(nextStickAfterScroll({ stick: true, gap: 50, delta: -1, userGesture: true })).toBe(false)
    expect(nextStickAfterScroll({ stick: true, gap: 4, delta: 2, userGesture: true, downIntent: true })).toBe(true)
    // 没有明确向下意图（例如 700ms 手势窗口内的布局抖动 / 触控板轻微回弹）绝不恢复跟随
    expect(nextStickAfterScroll({ stick: false, gap: 4, delta: 2, userGesture: true })).toBe(false)
    expect(nextStickAfterScroll({ stick: false, gap: 4, delta: 2, userGesture: true, downIntent: false })).toBe(false)
    // 刚往上滚过的冷却期内，即使夹带向下滚轮意图也禁止恢复（防滚轮方向抖动造成抽搐）
    expect(nextStickAfterScroll({ stick: false, gap: 2, delta: 3, userGesture: true, downIntent: true, blockResume: true })).toBe(false)
    expect(shouldAutoScroll(false)).toBe(false)
    expect(bottomGap({ scrollTop: 580, scrollHeight: 1000, clientHeight: 400 })).toBe(20)
  })

  it('recognizes keyboard upward intents', () => {
    expect(isScrollUpKey('PageUp')).toBe(true)
    expect(isScrollUpKey('Home')).toBe(true)
    expect(isScrollUpKey('ArrowUp')).toBe(true)
    expect(isScrollUpKey(' ', true)).toBe(true)
    expect(isScrollUpKey(' ')).toBe(false)
  })
})

describe('disclosure (expand/collapse) scroll rules', () => {
  // 视口在屏幕上 y=100..700（高 600），初始贴底 scrollTop=2000, scrollHeight=2600 → maxTop=2000
  const base = {
    scrollTop: 2000,
    clientHeight: 600,
    scrollHeight: 2600,
    viewTop: 100,
    viewBottom: 700,
    wasStick: true,
  }

  it('expanding the bottom-most row scrolls all the way to bottom and keeps following', () => {
    // 点击「正在思考」行展开 260px 详情，下方只剩尾部 padding
    const beforeContentBottom = 644
    const afterHeight = 24 + 260
    const plan = planToggleScroll({
      ...base,
      anchorTop: 620,
      anchorBottom: 644,
      contentBottom: 620 + afterHeight,
      heightBefore: 24,
      heightAfter: afterHeight,
      scrollHeight: 2600 + (afterHeight - 24),
    })!
    // 展开后 scrollHeight=2860, maxTop=2260 → 直接滚到底并恢复跟随
    expect(plan).toEqual({ top: 2260, stick: true })
    expect(beforeContentBottom + (afterHeight - 24) - (700 + (plan.top - 2000))).toBeLessThanOrEqual(700)
  })

  it('bottom-most expand moves view down even if follow was previously paused', () => {
    // 用户先上滚了一点（stick=false），再点最下面一行的展开 → 视角仍应往最下面走
    const plan = planToggleScroll({
      ...base,
      wasStick: false,
      scrollTop: 1900,
      anchorTop: 720,
      anchorBottom: 744,
      contentBottom: 1004,
      heightBefore: 24,
      heightAfter: 284,
      scrollHeight: 2860,
    })!
    expect(plan.stick).toBe(true)
    expect(plan.top).toBe(2260)
    expect(plan.top).toBeGreaterThan(1900)
  })

  it('middle expand reveals detail downward without pushing summary above viewport or yanking to very bottom', () => {
    // 中部某行展开 500px 详情（下方还有 1400px 对话内容），视口底只露出一点 → 向下滚一点露出详情
    const plan = planToggleScroll({
      ...base,
      wasStick: true, // 原本贴底，点了中部展开也不能拽回底部
      anchorTop: 560,
      anchorBottom: 584,
      contentBottom: 1084,
      heightBefore: 24,
      heightAfter: 524,
      scrollHeight: 3100,
    })!
    expect(plan.stick).toBe(false)
    expect(plan.top).toBeGreaterThan(2000)
    // 展开容器底边整体落在视口底之上（≤ viewBottom - 边距）
    const newContentBottom = 1084 - (plan.top - 2000)
    expect(newContentBottom).toBeLessThanOrEqual(700 - 14)
    // 且标题行仍完整可见（不被顶出视口顶）
    expect(560 - (plan.top - 2000)).toBeGreaterThanOrEqual(100 + 8)
  })

  it('middle expand reveals full command card bottom even when summary sits above the old revealMax cutoff', () => {
    // 视口 y=100..700（高 600），约 480px 高的命令详情卡；标题在屏幕 y=460（偏中下但在旧 revealMax 阈值上方），展开后底 940 超出视口 240px
    for (const sumTop of [460, 360, 240]) {
      const anchorTop = sumTop
      const anchorBottom = anchorTop + 22
      const contentBottom = anchorTop + 480
      const plan = planToggleScroll({
        ...base,
        scrollTop: 1500,
        anchorTop,
        anchorBottom,
        contentBottom,
        heightBefore: 22,
        heightAfter: 480,
        scrollHeight: 5000,
      })!
      expect(plan.top).toBeGreaterThan(1500)
      const delta = plan.top - 1500
      expect(contentBottom - delta).toBeLessThanOrEqual(700 - 14)
      expect(anchorTop - delta).toBeGreaterThanOrEqual(100 + 8)
      expect(plan.stick).toBe(false)
    }
  })

  it('middle expand that already fits in view does not scroll, but detaches stick so streaming cannot pull away', () => {
    const plan = planToggleScroll({
      ...base,
      scrollTop: 1000, // 用户之前不在最底部
      scrollHeight: 4000,
      anchorTop: 200,
      anchorBottom: 224,
      contentBottom: 340, // 展开后底 340 < 视口底 700 → 完全可见
      heightBefore: 24,
      heightAfter: 140,
      wasStick: false,
    })!
    expect(plan).toEqual({ top: 1000, stick: false })
  })

  it('clicking non-expandable row (height unchanged) leaves scroll and stick completely untouched', () => {
    expect(planToggleScroll({
      ...base,
      anchorTop: 300,
      anchorBottom: 324,
      contentBottom: 324,
      heightBefore: 24,
      heightAfter: 24,
    })).toBeNull()
  })

  it('collapsing never scrolls down: stick keeps bottom, non-stick keeps position', () => {
    const collapsed = {
      ...base,
      scrollTop: 2000,
      scrollHeight: 2360,
      anchorTop: 400,
      anchorBottom: 424,
      contentBottom: 424,
      heightBefore: 284,
      heightAfter: 24,
    }
    expect(planToggleScroll(collapsed)).toEqual({ top: 1760, stick: true })
    expect(planToggleScroll({ ...collapsed, wasStick: false, scrollTop: 1500 })).toEqual({ top: 1500, stick: false })
  })
})

describe('prepend anchor keep and inner wheel consumption', () => {
  it('prepended earlier content shifts scrollTop by the delta so the anchor button stays put', () => {
    // 上方插入 400px 后锚点按钮屏幕 top 从 120 变成 520 → scrollTop 同步 +400
    const plan = planAnchorKeepScroll({
      prevScrollTop: 300,
      prevAnchorScreenTop: 120,
      nextAnchorScreenTop: 520,
      clientHeight: 600,
      scrollHeight: 3000,
      wasStick: true,
    })
    expect(plan).toEqual({ top: 700, stick: false })
    // 收起上方内容（锚点上移 400）→ scrollTop 减回 300
    const back = planAnchorKeepScroll({
      prevScrollTop: 700,
      prevAnchorScreenTop: 520,
      nextAnchorScreenTop: 120,
      clientHeight: 600,
      scrollHeight: 2600,
      wasStick: false,
    })
    expect(back.top).toBe(300)
  })

  it('wheel inside a nested scroll container only detaches outer follow when inner is at its scroll limit', () => {
    const host = document.createElement('div')
    const inner = document.createElement('div')
    const label = document.createElement('span')
    host.appendChild(inner)
    inner.appendChild(label)
    document.body.appendChild(host)
    inner.style.overflowY = 'auto'
    Object.defineProperty(inner, 'scrollHeight', { value: 500, configurable: true })
    Object.defineProperty(inner, 'clientHeight', { value: 200, configurable: true })

    inner.scrollTop = 40
    expect(innerScrollConsumesWheel(label, host, -30)).toBe(true) // 内层还能往上滚 → 外层保持跟随
    expect(innerScrollConsumesWheel(label, host, 30)).toBe(true)  // 内层还能往下滚 → 内层滚
    inner.scrollTop = 0
    expect(innerScrollConsumesWheel(label, host, -30)).toBe(false) // 内层到顶了还往上滚 → 交给外层
    inner.scrollTop = 300 // 500-200=300 到底
    expect(innerScrollConsumesWheel(label, host, 30)).toBe(false) // 内层到底还往下滚 → 交给外层
    inner.style.overflowY = 'visible'
    inner.scrollTop = 40
    expect(innerScrollConsumesWheel(label, host, -30)).toBe(false) // 非滚动元素不拦截
    host.remove()
  })
})
