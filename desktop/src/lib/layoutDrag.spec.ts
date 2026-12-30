import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startLayoutDrag, isLayoutDragging } from './layoutDrag'

describe('layoutDrag 分栏拖拽 shield 与生命周期清理', () => {
  let frames: Map<number, FrameRequestCallback>
  let seq = 0

  beforeEach(() => {
    frames = new Map()
    seq = 0
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { const id = ++seq; frames.set(id, cb); return id })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.documentElement.classList.remove('layout-dragging')
    document.querySelectorAll('.resize-drag-shield').forEach((n) => n.remove())
  })

  const moveEvent = (x: number, buttons = 1) => {
    const ev = new MouseEvent('pointermove', { clientX: x, bubbles: true })
    Object.defineProperty(ev, 'buttons', { value: buttons })
    return ev
  }

  it('拖拽挂 shield 与 layout-dragging，rAF 合并移动帧，松手提交最终位置并清理', () => {
    const onMove = vi.fn()
    const onEnd = vi.fn()
    startLayoutDrag({
      e: new MouseEvent('pointerdown', { clientX: 100, bubbles: true }) as unknown as PointerEvent,
      onMove,
      onEnd,
    })
    expect(isLayoutDragging()).toBe(true)
    expect(document.querySelectorAll('.resize-drag-shield').length).toBe(1)

    window.dispatchEvent(moveEvent(120))
    window.dispatchEvent(moveEvent(150))
    expect(onMove).not.toHaveBeenCalled()
    const batch = [...frames.values()]
    frames.clear()
    batch.forEach((cb) => cb(16))
    expect(onMove).toHaveBeenCalledTimes(1)
    expect(onMove).toHaveBeenLastCalledWith(150)

    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 172, bubbles: true }))
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(onEnd).toHaveBeenLastCalledWith(172)
    expect(isLayoutDragging()).toBe(false)
    expect(document.querySelectorAll('.resize-drag-shield').length).toBe(0)

    // 结束后不再响应移动
    window.dispatchEvent(moveEvent(300))
    expect(onMove).toHaveBeenCalledTimes(1)
  })

  it('鼠标在窗口外松开（buttons=0）自动收尾清理，不会卡死拖拽态', () => {
    const onEnd = vi.fn()
    startLayoutDrag({
      e: new MouseEvent('pointerdown', { clientX: 50, bubbles: true }) as unknown as PointerEvent,
      onMove: () => {},
      onEnd,
    })
    window.dispatchEvent(moveEvent(80, 0))
    expect(onEnd).toHaveBeenCalledWith(80)
    expect(isLayoutDragging()).toBe(false)
    expect(document.querySelectorAll('.resize-drag-shield').length).toBe(0)
  })
})
