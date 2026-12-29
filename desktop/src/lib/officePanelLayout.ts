export interface SafeInsets {
  left: number
  right: number
  top: number
  bottom: number
}

export const OVERLAY_PANEL_BREAKPOINT = 1560

export function shouldUseOverlayPanels(containerWidth: number): boolean {
  return containerWidth > 0 && containerWidth < OVERLAY_PANEL_BREAKPOINT
}

export function overlayPanelWidths(containerWidth: number, leftW: number, rightW: number): { left: number; right: number } {
  const left = Math.max(240, Math.min(420, leftW || 324))
  const right = Math.max(250, Math.min(440, rightW || 344))
  if (containerWidth <= 0) return { left, right }
  const maxTotal = Math.max(490, containerWidth - 210)
  const sum = left + right
  if (sum <= maxTotal) return { left, right }
  const scale = maxTotal / sum
  return {
    left: Math.max(230, Math.floor(left * scale)),
    right: Math.max(240, Math.floor(right * scale)),
  }
}

export function clampSafeInsets(cssW: number, cssH: number, insets?: Partial<SafeInsets> | null): SafeInsets {
  const left = Math.max(0, Math.min(Math.max(0, cssW - 120), Number(insets?.left) || 0))
  const right = Math.max(0, Math.min(Math.max(0, cssW - left - 80), Number(insets?.right) || 0))
  const top = Math.max(0, Math.min(Math.max(0, cssH - 120), Number(insets?.top) || 0))
  const bottom = Math.max(0, Math.min(Math.max(0, cssH - top - 80), Number(insets?.bottom) || 0))
  return { left, right, top, bottom }
}

export function focusCameraPan(opts: {
  cssW: number
  cssH: number
  worldW: number
  worldH: number
  baseScale: number
  currentZoom: number
  panX?: number
  panY?: number
  point: { x: number; y: number }
  insets?: Partial<SafeInsets> | null
  minZoom?: number
}): { x: number; y: number; z: number } {
  const { cssW, cssH, worldW, worldH, baseScale, point } = opts
  const ins = clampSafeInsets(cssW, cssH, opts.insets)
  const z = Math.min(1.6, Math.max(opts.currentZoom || 1, opts.minZoom ?? 1.08))
  const s = Math.max(0.05, baseScale * z)
  const marginX = Math.min(44, (cssW - ins.left - ins.right) * 0.1)
  const minX = Math.min(cssW - 40, ins.left + marginX)
  const maxX = Math.max(minX + 20, cssW - ins.right - marginX)
  const minY = Math.min(cssH - 40, ins.top + 64)
  const maxY = Math.max(minY + 20, cssH - ins.bottom - 48)
  const viewCx = (minX + maxX) / 2
  const hasHorizontalInsets = ins.left > 0 || ins.right > 0
  let x: number
  if (hasHorizontalInsets) {
    x = viewCx - (cssW - worldW * s) / 2 - point.x * s
  } else {
    const s0 = Math.max(0.05, baseScale * (opts.currentZoom || 1))
    const ox0 = (cssW - worldW * s0) / 2 + (opts.panX || 0)
    const worldCenterX = (cssW / 2 - ox0) / s0
    const basePanX = cssW / 2 - (cssW - worldW * s) / 2 - worldCenterX * s
    const px = (cssW - worldW * s) / 2 + basePanX + point.x * s
    x = basePanX
    if (px < minX) x += minX - px
    else if (px > maxX) x += maxX - px
  }
  // 纵向优先保持沙盘铺满画布，只在目标点超出安全高度时做最小补偿，避免上方空带/下方截断
  const baseOy = (cssH - worldH * s) / 2
  const py0 = baseOy + point.y * s
  let y = 0
  if (py0 < minY) y = minY - py0
  else if (py0 > maxY) y = maxY - py0
  const limX = Math.max(cssW * 0.35, (worldW * s - (maxX - minX)) / 2 + 80)
  const limY = worldH * s >= cssH ? (worldH * s - cssH) / 2 : Math.min(32, (cssH - worldH * s) / 2)
  x = Math.max(-limX, Math.min(limX, x))
  y = Math.max(-limY, Math.min(limY, y))
  return { x, y, z }
}
