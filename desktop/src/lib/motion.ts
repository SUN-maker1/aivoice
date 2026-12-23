import { nextTick } from 'vue'
import { reduceMotion } from './state'

/** View Transitions 包装：把一次状态切换交给浏览器做快照过渡，
 *  带 view-transition-name 的元素（共享元素）会在新旧状态之间自动补间。
 *  浏览器不支持 / 用户要求减少动效时直接执行，不做任何降级动画。 */
export function withViewTransition(update: () => void) {
  const doc = document as any
  if (reduceMotion || typeof doc.startViewTransition !== 'function') {
    update()
    return
  }
  try {
    // 回调返回的 Promise 要等 DOM 真正更新完才 resolve，Vue 这里是 nextTick
    doc.startViewTransition(() => {
      update()
      return nextTick()
    })
  } catch {
    update()
  }
}

/** 记最近一次指针落点：主题切换的圆形扩散从手指 / 鼠标按下的位置开始 */
let pointerX = 0
let pointerY = 0
if (typeof window !== 'undefined') {
  window.addEventListener(
    'pointerdown',
    (e) => {
      pointerX = e.clientX
      pointerY = e.clientY
    },
    true,
  )
}

/** 主题切换：新主题从点击位置圆形扩散盖过旧主题（View Transitions + clip-path，样式在 motion.css）。
 *  不支持 / 用户要求减少动效时直接切换。 */
export function withThemeTransition(update: () => void) {
  const doc = document as any
  if (reduceMotion || typeof doc.startViewTransition !== 'function') {
    update()
    return
  }
  const root = document.documentElement
  root.style.setProperty('--vt-x', `${pointerX}px`)
  root.style.setProperty('--vt-y', `${pointerY}px`)
  root.classList.add('vt-theme')
  try {
    const t = doc.startViewTransition(() => {
      update()
      return nextTick()
    })
    t.finished
      .catch(() => {})
      .finally(() => root.classList.remove('vt-theme'))
  } catch {
    root.classList.remove('vt-theme')
    update()
  }
}
