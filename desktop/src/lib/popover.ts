/** 弹层定位：给定锚点矩形与弹层尺寸，算出 fixed 定位的 left / top / maxHeight、动画原点。
 *  五处弹层（模型 / 上下文 / 权限 / 模式 / 文件变更）共用这一套规则：
 *  首选方向放不下就自动翻面；左右夹在视口内；高度超出就限高，让弹层内部滚动。 */

export type PopPlacement = 'top' | 'bottom'
export type PopAlign = 'start' | 'center' | 'end'

export interface PlaceOpts {
  placement?: PopPlacement
  align?: PopAlign
  /** 弹层与锚点的间距 */
  gap?: number
  /** 距视口边缘的最小留白 */
  margin?: number
  /** 顶部额外让出的高度（标题栏等） */
  topReserve?: number
  /** 高度上限 */
  maxHeight?: number
}

export interface Placed {
  left: number
  top: number
  maxHeight: number
  /** 实际落在锚点上方（false = 翻到了下方） */
  above: boolean
  /** transform-origin：进场动画从贴着锚点的那一角长出来 */
  origin: string
}

export function placePopover(
  anchor: { left: number; right: number; top: number; bottom: number; width: number },
  pop: { w: number; h: number },
  vw: number,
  vh: number,
  o: PlaceOpts = {},
): Placed {
  const align = o.align || 'center'
  const gap = o.gap ?? 8
  const margin = o.margin ?? 10
  const reserve = o.topReserve ?? 0
  const cap = o.maxHeight ?? 520

  let left =
    align === 'start' ? anchor.left : align === 'end' ? anchor.right - pop.w : anchor.left + anchor.width / 2 - pop.w / 2
  left = Math.max(margin, Math.min(left, vw - pop.w - margin))

  const roomTop = Math.max(0, anchor.top - gap - margin - reserve)
  const roomBottom = Math.max(0, vh - anchor.bottom - gap - margin)
  // 首选方向放不下、或另一侧明显更宽裕时翻面
  const above =
    o.placement === 'bottom'
      ? !(pop.h <= roomBottom || roomBottom >= roomTop)
      : pop.h <= roomTop || roomTop >= roomBottom
  const maxHeight = Math.max(160, Math.min(cap, above ? roomTop : roomBottom))
  const h = Math.min(pop.h, maxHeight)
  let top = above ? anchor.top - gap - h : anchor.bottom + gap
  top = Math.max(margin + reserve, Math.min(top, vh - h - margin))

  const ox = align === 'start' ? 'left' : align === 'end' ? 'right' : 'center'
  return { left, top, maxHeight, above, origin: `${ox} ${above ? 'bottom' : 'top'}` }
}
