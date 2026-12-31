import { nextTick, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import { placePopover, type PopAlign, type PopPlacement } from './popover'

/** 浮层定位与监听：给定浮层元素 + 一组取值函数，负责「摆位置 → 跟随滚动/缩放 → Esc / 点外面关闭」。
 *  定位规则只有 lib/popover.ts 一处；UiPopover 是它的一层壳，Tooltip、下拉菜单这类自己摆位的浮层直接复用这里。
 *
 *  约定：浮层用 Teleport 送到 body，定位走 fixed；style 里除了 left/top/maxHeight，
 *  还写入 transform-origin（进场从贴着锚点的那一角长出来）和 --ui-pop-y（进场方向）。
 *
 *  重新定位有三个来源，缺一个就会出现「弹层跑偏 / 压住输入框」：
 *   ① 内容变高（模型列表、上下文明细都是打开后才异步到的）——ResizeObserver 盯浮层本身；
 *   ② 锚点动了（右面板展开、窗口缩放、输入卡变高）——rAF 轻量比对锚点矩形；
 *   ③ 页面滚动 / 窗口缩放——原来的 scroll / resize 监听。 */
export interface FloatSource {
  open: () => boolean
  /** 锚点元素；与 point 二选一 */
  anchor: () => HTMLElement | null | undefined
  /** 光标定位（右键菜单）：视口坐标，当成零尺寸的锚点 */
  point: () => { x: number; y: number } | null | undefined
  placement: () => PopPlacement
  align: () => PopAlign
  /** 固定宽度（px）；'anchor' = 与锚点等宽；undefined = 内容自然宽 */
  width: () => number | 'anchor' | undefined
  /** 固定高度（px）：搜索/过滤导致结果数变化时盒子高度与 top 不跳动（内层列表滚动） */
  height?: () => number | undefined
  gap: () => number
  maxHeight: () => number | undefined
  /** 顶部额外让出的高度（标题栏） */
  topReserve: () => number | undefined
  /** 按 Esc / 点外面是否关闭 */
  dismissible: () => boolean
  /** 铺了透明点击层就不用再监听外部点击（那层自己接点击） */
  backdrop: () => boolean
  z: () => string | undefined
  onClose: () => void
}

/** 量自然高度：先摘掉上一次算出的限高，否则量到的永远是夹过的值 */
function naturalHeight(node: HTMLElement) {
  const prev = node.style.maxHeight
  node.style.maxHeight = 'none'
  const h = node.offsetHeight
  node.style.maxHeight = prev
  return h
}

function rectKey(r: { left: number; top: number; width: number; height?: number }) {
  return `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height || 0)}`
}

export function useFloat(el: Ref<HTMLElement | null>, src: FloatSource) {
  /** 先摆到屏幕外：进场第一帧还没定位，透明状态下别在 (0,0) 闪一下 */
  const style = ref<Record<string, string>>({ left: '-9999px', top: '0px' })

  /** 上一次定位用的自然高度 / 锚点矩形：用来判断「真的变了」才重新摆，避免 ResizeObserver 自激 */
  let lastNatural = -1
  let lastAnchorKey = ''

  function place() {
    const a = src.anchor()
    const pt = src.point()
    const node = el.value
    if ((!a && !pt) || !node) return
    const r = pt ? { left: pt.x, right: pt.x, top: pt.y, bottom: pt.y, width: 0 } : a!.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const width = src.width()
    const w = width === 'anchor' ? r.width : typeof width === 'number' ? Math.min(width, vw - 20) : node.offsetWidth
    const fixedH = src.height?.()
    const h = typeof fixedH === 'number' && fixedH > 0 ? fixedH : naturalHeight(node)
    lastNatural = h
    lastAnchorKey = rectKey(r)
    const p = placePopover(r, { w, h }, vw, vh, {
      placement: src.placement(),
      align: src.align(),
      gap: src.gap(),
      maxHeight: src.maxHeight(),
      topReserve: src.topReserve(),
    })
    const z = src.z()
    style.value = {
      left: `${Math.round(p.left)}px`,
      top: `${Math.round(p.top)}px`,
      maxHeight: `${Math.round(p.maxHeight)}px`,
      ...(typeof fixedH === 'number' && fixedH > 0 ? { height: `${Math.round(Math.min(fixedH, p.maxHeight))}px` } : {}),
      transformOrigin: p.origin,
      '--ui-pop-y': p.above ? '6px' : '-6px',
      ...(width === 'anchor'
        ? { width: `${Math.round(r.width)}px` }
        : typeof width === 'number'
          ? { width: `${Math.round(w)}px` }
          : {}),
      ...(z ? { zIndex: z } : {}),
    }
  }

  /** 内容长高了就重摆：异步数据（运营商列表 / 上下文明细）到位前量到的只是个矮盒子，
   *  不重摆的话弹层会按矮盒子的位置固定住，然后往下长——压住输入框、甚至伸出窗口底边。 */
  let ro: ResizeObserver | null = null
  function onResize() {
    const node = el.value
    if (!node) return
    if (Math.abs(naturalHeight(node) - lastNatural) > 0.5) place()
  }

  /** 锚点位移：每 150ms 比一次矩形（只读，变了才重摆），避免浮层打开期间常驻 60fps 强制布局读取拖慢输入 */
  let raf = 0
  function watchAnchor() {
    const a = src.anchor()
    if (a) {
      const key = rectKey(a.getBoundingClientRect())
      if (key !== lastAnchorKey) place()
    }
    raf = window.setTimeout(watchAnchor, 150) as unknown as number
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && src.dismissible()) {
      e.preventDefault()
      src.onClose()
    }
  }
  /** 浮层内部列表自己滚动时不用重新定位（每次重算都要强制回流，滚动会卡） */
  function onScroll(e: Event) {
    const node = el.value
    if (node && e.target instanceof Node && node.contains(e.target)) return
    place()
  }
  /** 不铺背板时的外部点击：弹层和锚点之外都算外面，但这次点击不拦 */
  function onDocDown(e: PointerEvent) {
    const t = e.target as Node | null
    if (!t || el.value?.contains(t) || src.anchor()?.contains(t)) return
    if (src.dismissible()) src.onClose()
  }
  function listen(on: boolean) {
    if (on) {
      window.addEventListener('resize', place)
      window.addEventListener('scroll', onScroll, true)
      window.addEventListener('keydown', onKey)
      if (!src.backdrop()) document.addEventListener('pointerdown', onDocDown, true)
      if (el.value && typeof ResizeObserver !== 'undefined') {
        ro?.disconnect()
        ro = new ResizeObserver(onResize)
        ro.observe(el.value)
      }
      if (!raf) raf = window.setTimeout(watchAnchor, 150) as unknown as number
    } else {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDocDown, true)
      ro?.disconnect()
      ro = null
      if (raf) clearTimeout(raf)
      raf = 0
    }
  }

  watch(
    () => src.open(),
    async (v) => {
      if (v) {
        await nextTick()
        place()
        listen(true)
      } else listen(false)
    },
  )
  watch(
    () => [src.anchor(), src.point()],
    () => src.open() && place(),
  )
  onMounted(() => {
    if (src.open()) {
      place()
      listen(true)
    }
  })
  onUnmounted(() => listen(false))

  return { style, place, listen }
}
