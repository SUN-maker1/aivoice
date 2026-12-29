import { describe, expect, it } from 'vitest'
import {
  OVERLAY_PANEL_BREAKPOINT, focusCameraPan, overlayPanelWidths, shouldUseOverlayPanels,
} from './officePanelLayout'

describe('office responsive panel layout', () => {
  it('switches narrow containers to overlay drawers and keeps wide containers docked', () => {
    expect(shouldUseOverlayPanels(1244)).toBe(true)
    expect(shouldUseOverlayPanels(OVERLAY_PANEL_BREAKPOINT - 1)).toBe(true)
    expect(shouldUseOverlayPanels(OVERLAY_PANEL_BREAKPOINT)).toBe(false)
    expect(shouldUseOverlayPanels(0)).toBe(false)
  })

  it('keeps both drawers usable and preserves a visible center strip', () => {
    expect(overlayPanelWidths(1244, 324, 344)).toEqual({ left: 324, right: 344 })
    for (const width of [760, 900, 1100]) {
      const w = overlayPanelWidths(width, 420, 440)
      expect(w.left + w.right).toBeLessThan(width - 120)
      expect(w.left).toBeGreaterThanOrEqual(230)
      expect(w.right).toBeGreaterThanOrEqual(240)
    }
  })

  it('focuses a left-edge character inside the visible gap between two overlay drawers', () => {
    const cssW = 1230, cssH = 740
    const cam = focusCameraPan({
      cssW, cssH, worldW: 1280, worldH: 840,
      baseScale: Math.min(cssW / 1316, cssH / 876), currentZoom: 1,
      point: { x: 96, y: 206 }, insets: { left: 336, right: 356, top: 38, bottom: 8 },
    })
    const s = Math.min(cssW / 1316, cssH / 876) * cam.z
    const screenX = (cssW - 1280 * s) / 2 + cam.x + 96 * s
    const screenY = (cssH - 840 * s) / 2 + cam.y + 206 * s
    expect(screenX).toBeGreaterThan(336)
    expect(screenX).toBeLessThan(cssW - 356)
    expect(screenY).toBeGreaterThan(38)
    expect(screenY).toBeLessThan(cssH - 8)
    const worldTop = (cssH - 840 * s) / 2 + cam.y
    const worldBottom = worldTop + 840 * s
    expect(worldTop).toBeLessThanOrEqual(32)
    expect(worldBottom).toBeGreaterThanOrEqual(cssH - 32)
  })

  it('does not shift the overview when an unobscured character is already visible', () => {
    const cam = focusCameraPan({
      cssW: 980, cssH: 840, worldW: 1280, worldH: 840, baseScale: 0.72, currentZoom: 1,
      point: { x: 371, y: 200 }, insets: { left: 0, right: 0, top: 0, bottom: 0 },
    })
    expect(Math.abs(cam.x)).toBeLessThan(1)
    expect(Math.abs(cam.y)).toBeLessThan(1)
  })
})
