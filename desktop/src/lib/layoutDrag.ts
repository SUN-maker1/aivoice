/** 布局分割条拖拽（左栏 / 右视图通用，对齐 Kimi Code resize-drag-shield 方案）：
 *  - 全屏透明 shield 盖住 iframe / 代码区 / 悬停态，拖拽中鼠标事件全走 window，不依赖 pointer capture；
 *  - rAF 合并 pointermove：一帧最多回调一次 onMove；松手按最后一次坐标精确落值；
 *  - 完整处理 pointerup / pointercancel / window blur / buttons===0（鼠标在窗外松开也能自动结束不卡死）；
 *  - 拖拽期间挂 html.layout-dragging（禁过渡/动画、统一 col-resize 光标、禁内容区 pointer-events）。 */

export interface LayoutDragOptions {
  e: PointerEvent
  onMove: (clientX: number) => void
  onEnd: (clientX: number) => void
  cursor?: string
}

export function isLayoutDragging(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('layout-dragging')
}

export function startLayoutDrag(opts: LayoutDragOptions): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  opts.e.preventDefault()

  const root = document.documentElement
  const cursor = opts.cursor || 'col-resize'
  root.classList.add('layout-dragging')

  const shield = document.createElement('div')
  shield.className = 'resize-drag-shield'
  shield.style.cursor = cursor
  shield.setAttribute('aria-hidden', 'true')
  document.body.appendChild(shield)

  let active = true
  let rafId: number | null = null
  let pendingX = opts.e.clientX

  const flush = () => {
    rafId = null
    if (active) opts.onMove(pendingX)
  }

  const cleanup = () => {
    if (!active) return false
    active = false
    window.removeEventListener('pointermove', onMove, true)
    window.removeEventListener('pointerup', onUp, true)
    window.removeEventListener('pointercancel', onCancel, true)
    window.removeEventListener('blur', onBlur)
    root.classList.remove('layout-dragging')
    shield.remove()
    return true
  }

  const finish = () => {
    if (!cleanup()) return
    if (rafId !== null) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    // 所有结束路径都提交最后一次坐标：保证元素内联变量清理、dragSbW/dragPanelW 临时态复位
    opts.onEnd(pendingX)
  }

  const onMove = (ev: PointerEvent) => {
    if (!active) return
    pendingX = ev.clientX
    if (ev.buttons === 0) {
      finish()
      return
    }
    if (rafId === null) rafId = requestAnimationFrame(flush)
  }
  const onUp = (ev: PointerEvent) => {
    pendingX = ev.clientX
    finish()
  }
  const onCancel = () => finish()
  const onBlur = () => finish()

  window.addEventListener('pointermove', onMove, true)
  window.addEventListener('pointerup', onUp, true)
  window.addEventListener('pointercancel', onCancel, true)
  window.addEventListener('blur', onBlur)

  return () => finish()
}
