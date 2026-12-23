/** FLIP（First-Last-Invert-Play）：列表增删 / 重排时，让还在的行从旧位置滑到新位置，而不是瞬移。
 *
 *  用法：行上带 data-flip="稳定的 key"，组件在 onBeforeUpdate 里 flipCapture(root)、onUpdated 里 flipPlay(root)。
 *  只有「key 还在」的行会动；新行 / 删掉的行不参与，所以追加一条消息不会让上面的行抖动。
 *  root 一般就是列表容器（按需遍历带 data-flip 的后代）。 */
const prev = new Map<string, number>()

/** 记下每个 key 当前的位置（渲染前调用） */
export function flipCapture(root: HTMLElement | null) {
  prev.clear()
  if (!root) return
  root.querySelectorAll<HTMLElement>('[data-flip]').forEach((el) => {
    const k = el.dataset.flip
    if (k) prev.set(k, el.getBoundingClientRect().top)
  })
}

/** 把还在的行先按旧位置摆回去，再过渡到新位置（渲染后调用） */
export function flipPlay(root: HTMLElement | null) {
  if (!root || !prev.size) return
  root.querySelectorAll<HTMLElement>('[data-flip]').forEach((el) => {
    const k = el.dataset.flip
    const old = k ? prev.get(k) : undefined
    if (old == null) return
    const d = old - el.getBoundingClientRect().top
    if (Math.abs(d) < 1) return
    el.style.transition = 'none'
    el.style.transform = `translateY(${d}px)`
    void el.offsetHeight // 强制回流：让 transform 先落到位，再开始过渡
    el.style.transition = 'transform var(--dur-3) var(--ease-out)'
    el.style.transform = ''
  })
  prev.clear()
}
