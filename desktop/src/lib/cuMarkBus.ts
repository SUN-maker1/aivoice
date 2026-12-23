// 全屏透明协作标注层（Skydive 式屏幕圈选/画框/箭头/文字/涟漪）的事件总线。
// 主窗口监听 aivoice-cu 事件 → 通过 BroadcastChannel 广播标注指令 → cuMark 窗口渲染。
// 与 skydiveBus 同款模式：同源跨窗口、零后端改动、不改任何 CU 循环逻辑。

export type CuMarkCmd =
  | { op: 'pulse'; x: number; y: number; label?: string }
  | { op: 'circle'; x: number; y: number; r?: number; label?: string }
  | { op: 'box'; x: number; y: number; w: number; h: number; label?: string }
  | { op: 'arrow'; x1: number; y1: number; x2: number; y2: number }
  | { op: 'text'; x: number; y: number; text: string }
  | { op: 'clear' }

const CH = 'aivoice-cumark-bus-v1'
const SELF = Math.random().toString(36).slice(2, 10)
let bc: BroadcastChannel | null = null
const handlers = new Set<(c: CuMarkCmd) => void>()

function channel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null
  if (!bc) {
    bc = new BroadcastChannel(CH)
    bc.onmessage = (ev) => {
      const m = ev.data
      if (!m || m._src === SELF || !m.cmd) return
      for (const fn of handlers) {
        try { fn(m.cmd as CuMarkCmd) } catch { /* ignore */ }
      }
    }
  }
  return bc
}

export function postCuMark(cmd: CuMarkCmd): void {
  try { channel()?.postMessage({ cmd, _src: SELF }) } catch { /* ignore */ }
}

export function onCuMark(fn: (c: CuMarkCmd) => void): () => void {
  channel()
  handlers.add(fn)
  return () => handlers.delete(fn)
}

/** 把 CU 直播事件翻译成屏幕标注指令，只标注"真实落点"，不重复、不污染截图 */
export function cuMarkFromEvent(ev: any): CuMarkCmd | null {
  if (!ev) return null
  const phase = String(ev.phase || '')
  if (phase === 'frame' && ev.point && Number.isFinite(ev.point.x) && Number.isFinite(ev.point.y)) {
    // point.x/y 是物理屏幕坐标；drag 附带终点则画箭头，其余画点击涟漪
    if (ev.point.kind === 'drag' && Number.isFinite(ev.point.to_x) && Number.isFinite(ev.point.to_y)) {
      return { op: 'arrow', x1: ev.point.x, y1: ev.point.y, x2: ev.point.to_x, y2: ev.point.to_y }
    }
    if (ev.point.kind !== 'cursor') {
      return { op: 'pulse', x: ev.point.x, y: ev.point.y }
    }
  }
  if (phase === 'paused' || phase === 'aborted' || phase === 'waiting_human') {
    return { op: 'clear' }
  }
  return null
}

/** 主窗口侧挂载一次即可：把 aivoice-cu 事件转发给标注窗口 */
export function initCuMarkBridge(): () => void {
  const onCu = (e: Event) => {
    const cmd = cuMarkFromEvent((e as CustomEvent).detail)
    if (cmd) postCuMark(cmd)
  }
  window.addEventListener('aivoice-cu', onCu)
  return () => window.removeEventListener('aivoice-cu', onCu)
}
