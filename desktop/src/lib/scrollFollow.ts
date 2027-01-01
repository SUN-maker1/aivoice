export interface ScrollTarget {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  scrollTo?: (opts: { top: number; behavior?: 'auto' | 'smooth' | 'instant' }) => void
}

export function bottomGap(m: { scrollTop: number; scrollHeight: number; clientHeight: number }): number {
  return m.scrollHeight - m.scrollTop - m.clientHeight
}

/** 只有「跟随中」或用户显式 force 时才允许自动滚底；非 force 永不覆盖用户的暂停。 */
export function shouldAutoScroll(stick: boolean, force = false): boolean {
  return force || stick
}

/**
 * 外层滚动事件对 stick 的更新（桌面/手机共用，Codex 式「上滚即脱离、回到底部才恢复」）：
 * - 贴底中：实际位置往上走了且真的离开底部（gap > 20）→ 立即停跟随。拖滚动条、触控板惯性、键盘都走这里，
 *   不依赖 wheel/touch 手势窗口是否命中；内容回缩被浏览器钳 scrollTop 的假上移（仍在底部 gap≤20）不停跟随；
 * - 贴底中：明确用户手势造成的任何上移（哪怕 1px）→ 停跟随；
 * - 已脱离：只有「明确向下意图 + 实际往下走 + 回到底部（≤20px）+ 不在上滚冷却期 + 非程序化滚动」才恢复，
 *   杜绝自动贴底帧的正 delta 把用户重新粘回底部造成反复拉扯。
 */
export function nextStickAfterScroll(opts: {
  stick: boolean
  gap: number
  delta: number
  userGesture: boolean
  downIntent?: boolean
  blockResume?: boolean
  /** 这次 scroll 事件由程序化贴底/展开跟随产生（只会向下，绝不作为恢复跟随的依据） */
  programmatic?: boolean
}): boolean {
  if (opts.stick) {
    if (opts.delta < -0.5 && (opts.gap > 20 || opts.userGesture)) return false
    return true
  }
  if (opts.programmatic) return false
  if (!opts.blockResume && opts.userGesture && opts.downIntent && opts.gap <= 20 && opts.delta > 0) return true
  return false
}

export function isScrollUpKey(key: string, shiftKey = false): boolean {
  return key === 'PageUp' || key === 'Home' || key === 'ArrowUp' || (key === ' ' && shiftKey)
}

interface FollowOptions {
  force?: boolean
  smooth?: boolean
  getStick: () => boolean
  setStick: (v: boolean) => void
}

export function createScrollFollow(host: {
  now?: () => number
  requestFrame?: (cb: () => void) => number
  cancelFrame?: (id: number) => void
  reducedMotion?: () => boolean
} = {}) {
  const now = host.now || (() => Date.now())
  const requestFrame = host.requestFrame || ((cb: () => void) => requestAnimationFrame(cb))
  const cancelFrame = host.cancelFrame || ((id: number) => cancelAnimationFrame(id))
  let raf: number | null = null
  let pinRaf: number | null = null
  let forcePending = false
  let smoothPending = false
  let smoothUntil = 0
  let progUntil = 0

  function markProgrammatic(ms = 160): void {
    progUntil = now() + ms
  }

  function isProgrammatic(): boolean {
    return now() < progUntil
  }

  /**
   * 取消尚未执行的滚动帧与 smooth 标记。
   * 注意：不再无条件 scrollTo 当前 scrollTop —— 那会打断合成器线程正在进行的原生平滑滚轮，
   * 把画面拽回主线程滞后的旧坐标造成抽搐。仅当确实有 smooth 跟随滚动在跑时才用 instant 中止它。
   */
  function stop(sc?: ScrollTarget | null): void {
    if (raf !== null) {
      cancelFrame(raf)
      raf = null
    }
    if (pinRaf !== null) {
      cancelFrame(pinRaf)
      pinRaf = null
    }
    forcePending = false
    smoothPending = false
    if (smoothUntil > now()) {
      smoothUntil = 0
      if (sc) {
        if (typeof sc.scrollTo === 'function') {
          try { sc.scrollTo({ top: sc.scrollTop, behavior: 'instant' }) } catch { sc.scrollTop = sc.scrollTop }
        } else {
          sc.scrollTop = sc.scrollTop
        }
      }
    } else {
      smoothUntil = 0
    }
  }

  function applyScroll(sc: ScrollTarget, behavior: 'auto' | 'smooth'): void {
    markProgrammatic()
    if (typeof sc.scrollTo === 'function') sc.scrollTo({ top: sc.scrollHeight, behavior })
    else sc.scrollTop = sc.scrollHeight
  }

  /** 返回 false 表示被跟随状态拦截、没有发起任何滚动。 */
  function scrollToBottom(sc: ScrollTarget | null, opts: FollowOptions): boolean {
    if (!sc || !shouldAutoScroll(opts.getStick(), opts.force)) return false
    if (opts.force) {
      // force（切会话/回最新/主动发送）必须重排为本次闭包，不能复用旧对话留下的 rAF 闭包；
      // 同时清掉上一帧遗留的 pinRaf，避免新旧帧交叉执行。
      if (raf !== null) { cancelFrame(raf); raf = null }
      if (pinRaf !== null) { cancelFrame(pinRaf); pinRaf = null }
      opts.setStick(true)
      forcePending = true
      smoothPending = false
    }
    if (opts.smooth && !forcePending) smoothPending = true
    if (raf !== null) return true

    raf = requestFrame(() => {
      raf = null
      const forced = forcePending
      const animated = smoothPending && !(host.reducedMotion?.() ?? false)
      forcePending = false
      smoothPending = false
      // 帧已排队后用户仍可能上滚：执行前必须重新读最新 stick
      if (!forced && !opts.getStick()) return
      smoothUntil = animated ? now() + 600 : 0
      applyScroll(sc, animated ? 'smooth' : 'auto')

      pinRaf = requestFrame(() => {
        pinRaf = null
        if (animated || !opts.getStick()) return
        if (bottomGap(sc) > 1) applyScroll(sc, 'auto')
      })
    })
    return true
  }

  /** ResizeObserver / 布局回调里同帧立即贴底：在浏览器绘制本帧前完成 scrollTop 修正，避免「先画出长高内容→下一帧再跳滚」的锯齿弹跳。 */
  function pinNow(sc: ScrollTarget | null): void {
    if (!sc) return
    markProgrammatic()
    if (typeof sc.scrollTo === 'function') {
      try { sc.scrollTo({ top: sc.scrollHeight, behavior: 'instant' }); return } catch { /* fallback */ }
    }
    sc.scrollTop = sc.scrollHeight
  }

  return { scrollToBottom, stop, markProgrammatic, isProgrammatic, pinNow }
}

/* =====================================================================
 * 展开/收起与前插内容的视口规则（纯函数，桌面/手机共用，Vitest 直测）
 * 原则：
 *  1. 点最底部（消息流末尾）的展开 → 视角往下走到底并保持贴底跟随；
 *  2. 点对话中部的展开 → 只向下滚到能看清展开详情（不把标题顶出屏幕），
 *     且不强行拽到全篇底部（解除 stick，防下一条流式 token 把视角拉走）；
 *  3. 高度没变（不可展开行）→ 完全不动滚动与 stick；
 *  4. 收起 → 不向下滚；原本贴底则继续钉底，否则保持标题位置稳定。
 * ===================================================================== */

export interface ToggleScrollInput {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
  /** scroller 可视区域的屏幕 Y 边界（getBoundingClientRect 的 top / top+clientHeight） */
  viewTop: number
  viewBottom: number
  /** 被点的标题行（summary / 按钮）切换后的屏幕 Y 边界 */
  anchorTop: number
  anchorBottom: number
  /** 展开体所在容器（details / 卡片）切换后的底部屏幕 Y 坐标 */
  contentBottom: number
  heightBefore: number
  heightAfter: number
  wasStick: boolean
}

export interface ScrollPlan {
  top: number
  stick: boolean
}

export function planToggleScroll(input: ToggleScrollInput): ScrollPlan | null {
  const maxTop = Math.max(0, input.scrollHeight - input.clientHeight)
  const clamp = (v: number) => Math.max(0, Math.min(v, maxTop))
  const delta = input.heightAfter - input.heightBefore
  if (Math.abs(delta) < 1) return null

  // 收起：不向下滚；原本贴底的继续钉底，否则维持 scrollTop（浏览器自动钳制上界）
  if (delta < 0) {
    if (input.wasStick) return { top: maxTop, stick: true }
    return { top: clamp(input.scrollTop), stick: false }
  }

  // 内容底之下还有多少像素的消息流内容（排除容器自身底部 margin 的误差，留 96px 余量给尾部内边距）
  const scrollContentBottomScreen = input.viewTop + (input.scrollHeight - input.scrollTop)
  const belowContent = scrollContentBottomScreen - input.contentBottom
  // 最底部展开：视角往最下面走（超大详情也保证标题行留在视口内）
  const bottomSummarySafeTop = input.scrollTop + (input.anchorTop - input.viewTop - 8)
  if (belowContent <= 96) {
    const top = clamp(Math.min(maxTop, bottomSummarySafeTop))
    return { top, stick: maxTop - top <= 20 }
  }

  const topInset = 8
  const bottomInset = 14
  // 目标底边必须是容器真实底边：若按 anchorBottom + 固定比例截断，标题偏上时命令卡（含 440px 输出框）底边仍在视口外，会被误判已可见而零滚动
  const desiredBottom = input.contentBottom
  const needed = desiredBottom - (input.viewBottom - bottomInset)
  // 向上最多允许把标题行顶到距视口顶 topInset 的位置；标题已偏上时也可向上轻推把它露全
  const summarySafeTop = input.scrollTop + (input.anchorTop - input.viewTop - topInset)
  let targetTop: number
  if (needed <= 0) {
    targetTop = input.anchorTop < input.viewTop + topInset ? Math.min(input.scrollTop, summarySafeTop) : input.scrollTop
  } else {
    targetTop = Math.min(input.scrollTop + needed, summarySafeTop)
  }
  targetTop = clamp(targetTop)
  // 中部展开后若本就落在最底部附近，保持贴底；否则停跟随防止流式增量拽走视角
  const stick = maxTop - targetTop <= 20
  return { top: stick ? maxTop : targetTop, stick }
}

/** 上方插入/移除内容（加载更早消息 / 显示更早操作）时，让指定锚点元素在屏幕上的位置不动 */
export function planAnchorKeepScroll(input: {
  prevScrollTop: number
  prevAnchorScreenTop: number
  nextAnchorScreenTop: number
  clientHeight: number
  scrollHeight: number
  wasStick: boolean
}): ScrollPlan {
  const maxTop = Math.max(0, input.scrollHeight - input.clientHeight)
  const shift = input.nextAnchorScreenTop - input.prevAnchorScreenTop
  const top = Math.max(0, Math.min(input.prevScrollTop + shift, maxTop))
  const stick = input.wasStick && maxTop - top <= 20
  return { top: stick ? maxTop : top, stick }
}

/**
 * 滚轮事件是否由内层滚动容器消化（内层还有余量可朝该方向滚）。
 * 内层还能滚时不解除外层贴底；内层滚到头后继续滚 → 交还给外层。
 */
export function innerScrollConsumesWheel(
  target: EventTarget | null,
  host: Element | null,
  deltaY: number,
  getStyle: (el: Element) => { overflowY: string } = (el) => getComputedStyle(el),
): boolean {
  if (!host || deltaY === 0 || !target || !(target as Element).closest) return false
  let el: Element | null = target as Element
  while (el && el !== host) {
    if (host.contains(el)) {
      const oy = getStyle(el).overflowY || ''
      if (/^(auto|scroll|overlay)$/.test(oy) && el.scrollHeight - el.clientHeight > 1) {
        if (deltaY < 0 && el.scrollTop > 1) return true
        if (deltaY > 0 && el.scrollHeight - el.scrollTop - el.clientHeight > 1) return true
      }
    }
    el = el.parentElement
  }
  return false
}
