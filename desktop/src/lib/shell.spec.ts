import { beforeEach, describe, expect, it, vi } from 'vitest'

const LS = 'aivoice.shell.v1'

function setWinWidth(w: number) {
  Object.defineProperty(window, 'innerWidth', { value: w, configurable: true })
}

async function freshShell() {
  vi.resetModules()
  return import('./shell')
}

describe('右面板拖拽宽度上限', () => {
  beforeEach(() => {
    localStorage.clear()
    setWinWidth(1920)
    if (!window.matchMedia) {
      window.matchMedia = ((q: string) => ({
        matches: false, media: q, onchange: null,
        addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false },
      })) as any
    }
  })

  it('普通模式可拖过 640px，上限为窗口宽 78% 与 w-680 的较小值', async () => {
    const m = await freshShell()
    m.setPanelW(1200, true)
    expect(m.shell.panelW).toBe(1200)
    expect(document.documentElement.style.getPropertyValue('--panel-w')).toBe('1200px')

    m.setPanelW(9999, true)
    expect(m.shell.panelW).toBe(Math.min(Math.round(1920 * 0.78), 1920 - 680))
    expect(m.shell.panelW).toBe(1240)
  })

  it('1280 窄窗下普通拖拽给侧栏+聊天区留足 680px', async () => {
    setWinWidth(1280)
    const m = await freshShell()
    m.setPanelW(9999, true)
    expect(m.shell.panelW).toBe(600)
  })

  it('放大预览模式取消 1120px 硬顶，宽屏可占更宽视口', async () => {
    setWinWidth(2560)
    const m = await freshShell()
    m.shell.panel = true
    m.shell.tab = 'preview'
    m.togglePreviewZoom()
    expect(m.shell.previewZoom).toBe(true)
    expect(m.shell.previewW).toBe(2560 - 540)
  })

  it('宽 panelW 持久化后重载不被夹回 640', async () => {
    localStorage.setItem(LS, JSON.stringify({ panelW: 1150, previewW: 1300, tab: 'preview' }))
    const m = await freshShell()
    expect(m.shell.panelW).toBe(1150)
  })
})
