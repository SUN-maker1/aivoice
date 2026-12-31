import { nextTick } from 'vue'
import { ui } from './state'
import { applyScrollPlan } from './chat'
import { isScrollUpKey, planAnchorKeepScroll, planToggleScroll } from './scrollFollow'

/** 非 <summary> 的展开/收起按钮：同样走展开视口规则 */
const DISCLOSURE_BTN_SEL = '.wf-agg-sum, .wc-more, .dl-expand, .op-earlier-btn'
/** 覆盖 ::details-content 高度过渡（桌面 --dur-3 320ms）的跟踪窗口 */
const TRACK_MS = 360
/** fast-open / 命令子项卡片本体瞬时展开时，视角滑向预计算目标的时长（不逐帧量 DOM） */
const FAST_GLIDE_MS = 220

let activeRaf: number | null = null
let detachCancel: (() => void) | null = null

function stopTracking() {
  if (activeRaf !== null) {
    cancelAnimationFrame(activeRaf)
    activeRaf = null
  }
  if (detachCancel) {
    detachCancel()
    detachCancel = null
  }
}

/** 用户主动滚轮/触摸/滚动键时立即停止本次展开跟随，绝不和用户抢滚动条 */
export function cancelDisclosureScroll() {
  stopTracking()
}

/** <details> 展开动画期间，直接从子元素自然高度估算最终展开高度（不受 block-size 插值与 overflow:clip 影响） */
function estimateFinalDetailsHeight(det: HTMLDetailsElement, currentHeight: number): number {
  if (!det.open) {
    const sum = det.querySelector<HTMLElement>(':scope > summary')
    if (!sum) return currentHeight
    const cs = getComputedStyle(sum)
    return sum.getBoundingClientRect().height + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0)
  }
  let h = 0
  for (const ch of Array.from(det.children)) {
    const el = ch as HTMLElement
    const cs = getComputedStyle(el)
    // offsetHeight 是元素自身自然高度，不会被祖先 ::details-content 的 block-size:0 / overflow:clip 压缩
    h += (el.tagName === 'SUMMARY' ? el.getBoundingClientRect().height : el.offsetHeight) + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0)
  }
  return h > 0 ? Math.max(currentHeight, h + 4) : currentHeight
}

/**
 * 处理 #messages 内的展开/收起点击（summary、.wf-agg-sum、.wc-more、.dl-expand、.op-earlier-btn）。
 * 规则：底部展开滚到底并保持贴底；中部展开露出详情容器底边（标题不被顶出视口）且不被流式拽到全篇底部；
 * 不可展开行 / summary 内按钮不介入；展开时视角平滑跟滚，用户一滚轮/触摸立即停。
 */
export function handleDisclosureClick(e: MouseEvent): boolean {
  const target = e.target as HTMLElement | null
  if (!target || !target.closest) return false
  const innerBtn = target.closest('button, a')
  const summary = target.closest('summary')
  if (summary && innerBtn && summary.contains(innerBtn) && !innerBtn.matches(DISCLOSURE_BTN_SEL)) return false

  const btn = target.closest<HTMLElement>(DISCLOSURE_BTN_SEL)
  if (!summary && !btn) return false
  if (summary && !btn && summary.closest('.no-detail')) return false

  const sc = document.getElementById('scroller')
  if (!sc) return false
  const wasStick = ui.stick
  stopTracking()

  // 「显示更早 N 条」是在按钮上方前插内容：锚定按钮在屏幕上的位置不动
  if (btn && btn.classList.contains('op-earlier-btn')) {
    const prevTop = sc.scrollTop
    const prevY = btn.getBoundingClientRect().top
    nextTick(() => requestAnimationFrame(() => {
      const plan = planAnchorKeepScroll({
        prevScrollTop: prevTop,
        prevAnchorScreenTop: prevY,
        nextAnchorScreenTop: btn.getBoundingClientRect().top,
        clientHeight: sc.clientHeight,
        scrollHeight: sc.scrollHeight,
        wasStick,
      })
      applyScrollPlan(plan.top, plan.stick)
    }))
    return true
  }

  let anchorEl: HTMLElement = summary || btn!
  let containerEl: HTMLElement | null = null
  if (summary) {
    const p = summary.parentElement
    containerEl = p && p.tagName === 'DETAILS' ? p : summary.closest<HTMLElement>('details')
  } else if (btn) {
    if (btn.classList.contains('wc-more')) {
      containerEl = btn.closest<HTMLElement>('.ws-card') || btn.parentElement
      anchorEl = (containerEl?.querySelector(':scope > summary') as HTMLElement | null) || btn
    } else if (btn.classList.contains('dl-expand')) {
      const det = btn.closest<HTMLElement>('details')
      containerEl = det || btn.parentElement
      anchorEl = (det?.querySelector(':scope > summary') as HTMLElement | null) || btn
    } else {
      containerEl = btn.closest<HTMLElement>('.op-group') || btn.parentElement
    }
  }
  if (!containerEl || !anchorEl) return false
  const cEl = containerEl
  const aEl = anchorEl
  const heightBefore = cEl.getBoundingClientRect().height
  const isDetails = cEl.tagName === 'DETAILS'

  const measurePlan = (afterH: number) => {
    const sr = sc.getBoundingClientRect()
    const cr = cEl.getBoundingClientRect()
    const ar = aEl.getBoundingClientRect()
    // 与 afterH 对齐到「展开完成后」的几何：过渡途中 cr.bottom / scrollHeight 只长了一部分，
    // 若混用当前 scrollHeight 与最终高度会把 belowContent 和 maxTop 算小，导致滚不到位
    const finalScrollHeight = Math.max(sc.clientHeight, sc.scrollHeight + (afterH - cr.height))
    return planToggleScroll({
      scrollTop: sc.scrollTop,
      clientHeight: sc.clientHeight,
      scrollHeight: finalScrollHeight,
      viewTop: sr.top,
      viewBottom: sr.top + sc.clientHeight,
      anchorTop: ar.top,
      anchorBottom: ar.bottom,
      contentBottom: cr.top + afterH,
      heightBefore,
      heightAfter: afterH,
      wasStick,
    })
  }

  const applyIfNeeded = (top: number, stick: boolean) => {
    if (stick !== ui.stick || Math.abs(top - sc.scrollTop) >= 1) {
      applyScrollPlan(top, stick)
    }
  }

  const startTrack = () => {
    if (!isDetails) {
      const plan = measurePlan(cEl.getBoundingClientRect().height)
      if (plan) applyScrollPlan(plan.top, plan.stick)
      return
    }
    const det = cEl as HTMLDetailsElement
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const hasDetailsAnim = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('selector(::details-content)')
    // 展开最终高度：动画未跑完也能从子元素自然高度估准，避免第 1 帧只量到 20px 误判为「已可见」
    const estFinal = estimateFinalDetailsHeight(det, cEl.getBoundingClientRect().height)
    const firstPlan = measurePlan(estFinal)
    if (!firstPlan) return
    // 非动画环境（reduced motion / 不支持 ::details-content）直接落终值；
    // fast-open / 命令子项自身无 CSS 高度动画：不跑逐帧量 DOM 的测量循环，只对预计算目标做 220ms 纯 scrollTop 滑行，避免「盒子弹开但视角不动或瞬移」
    const noHeightAnim = det.classList.contains('fast-open') || det.classList.contains('cg-item')
    const dur = reduced || !hasDetailsAnim ? 0 : noHeightAnim ? FAST_GLIDE_MS : TRACK_MS
    if (dur === 0) {
      applyScrollPlan(firstPlan.top, firstPlan.stick)
      return
    }

    const startTop = sc.scrollTop
    let startAt: number | null = null
    // 用户手势立即取消本次自动跟滚
    const onUserInterrupt = (ev: Event) => {
      if (ev.type === 'wheel') {
        if ((ev as WheelEvent).deltaY === 0) return
        stopTracking()
        return
      }
      if (ev.type === 'keydown') {
        const k = (ev as KeyboardEvent).key
        if (isScrollUpKey(k, (ev as KeyboardEvent).shiftKey) || k === 'PageDown' || k === 'End' || k === 'ArrowDown' || k === ' ') {
          stopTracking()
        }
        return
      }
      stopTracking()
    }
    sc.addEventListener('wheel', onUserInterrupt, { passive: true, capture: true })
    sc.addEventListener('touchstart', onUserInterrupt, { passive: true, capture: true })
    window.addEventListener('keydown', onUserInterrupt, { capture: true })
    detachCancel = () => {
      sc.removeEventListener('wheel', onUserInterrupt, true)
      sc.removeEventListener('touchstart', onUserInterrupt, true)
      window.removeEventListener('keydown', onUserInterrupt, true)
    }

    const step = (ts: number) => {
      activeRaf = null
      if (startAt === null) startAt = ts
      const elapsed = ts - startAt
      if (elapsed >= dur) {
        detachCancel?.()
        detachCancel = null
        // 终帧按真实容器高度再算一次，兜底字体/图片/lazy 高度与估算的偏差
        const finalPlan = measurePlan(cEl.getBoundingClientRect().height) || firstPlan
        applyScrollPlan(finalPlan.top, finalPlan.stick)
        return
      }
      if (firstPlan.stick) {
        // 底部跟随型：每一帧贴住当前帧真实 maxTop，随展开盒一起往下走（不会过冲也不会留白）
        const maxNow = Math.max(0, sc.scrollHeight - sc.clientHeight)
        applyIfNeeded(maxNow, true)
      } else {
        // 中部展开型：在过渡窗口内平滑插值到目标露出位置（不重算目标，避免逐帧强制同步布局）
        const t = Math.min(1, elapsed / 220)
        const eased = 1 - Math.pow(1 - t, 3)
        const want = startTop + (firstPlan.top - startTop) * eased
        applyIfNeeded(want, false)
      }
      activeRaf = requestAnimationFrame(step)
    }
    activeRaf = requestAnimationFrame(step)
  }

  if (summary) {
    // <summary> 的原生开合在 click 默认动作之后才发 toggle，等 toggle 再量最终几何
    let done = false
    let timer = 0
    const onToggle = (ev: Event) => {
      if (ev.target !== cEl) return
      runOnce()
    }
    const runOnce = () => {
      if (done) return
      done = true
      cEl.removeEventListener('toggle', onToggle)
      window.clearTimeout(timer)
      nextTick(() => requestAnimationFrame(startTrack))
    }
    cEl.addEventListener('toggle', onToggle)
    // 默认开合被阻止（如 .no-detail）不会发 toggle，兜底跑一次（高度未变则内部 no-op）
    timer = window.setTimeout(runOnce, 120)
  } else {
    // 非 summary 按钮走 Vue 状态更新，nextTick 后 DOM 已就绪，直接跟滚不额外等 120ms
    nextTick(() => requestAnimationFrame(startTrack))
  }
  return true
}
