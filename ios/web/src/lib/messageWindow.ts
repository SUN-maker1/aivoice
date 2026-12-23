/** 长会话窗口化：DOM 里只挂尾部一段消息，避免几百条 MessageRow 把手机浏览器拖卡。
 *  纯函数，便于组件测试；两端各有一份（桌面/手机前端完全独立）。 */

export const MESSAGE_WINDOW_CAP = 60

export interface Windowed<T> {
  m: T
  realIndex: number
}

export function windowMessages<T>(all: readonly T[], expanded = 0, cap = MESSAGE_WINDOW_CAP) {
  const size = Math.max(1, cap)
  const start = Math.max(0, all.length - (size + Math.max(0, expanded)))
  return {
    start,
    items: all.slice(start).map((m, i) => ({ m, realIndex: start + i } as Windowed<T>)),
    hasEarlier: start > 0,
  }
}

export function createMessageKeys<T extends object>() {
  const keys = new WeakMap<T, number>()
  let seq = 0
  return (m: T): number => {
    let k = keys.get(m)
    if (!k) {
      k = ++seq
      keys.set(m, k)
    }
    return k
  }
}
