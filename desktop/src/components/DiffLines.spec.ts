import { describe, it, expect, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { setLang } from '../lib/i18n'
import DiffLines from './DiffLines.vue'

const makeLines = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ t: i % 5 === 0 ? '-' : i % 5 === 1 ? '+' : ' ', s: `const value${i} = ${i} + 1;`, b: i + 1 }))

describe('DiffLines 虚拟滚动与懒激活', () => {
  beforeEach(() => setLang('zh'))

  it('大 diff 只挂载视口 + 800px 过扫描窗口，滚动后窗口跟随', async () => {
    const w = mount(DiffLines, { props: { lines: makeLines(600), target: 'a.ts' } })
    await nextTick()
    const initial = w.findAll('.ac-lines .dl')
    // 视口 320px + 上下各 800px ≈ 51 行，远小于 600 行全量
    expect(initial.length).toBeGreaterThan(40)
    expect(initial.length).toBeLessThan(80)
    expect(w.find('.ac-lines .dl-code').text()).toContain('value0')
    expect(w.find('.ac-lines .dl-spacer').exists()).toBe(true)

    const box = w.find('.ac-lines').element as HTMLElement
    box.scrollTop = 11000 // 约第 500 行
    await w.find('.ac-lines').trigger('scroll')
    await nextTick()
    const after = w.findAll('.ac-lines .dl')
    expect(after.length).toBeGreaterThan(70)
    expect(after.length).toBeLessThan(130)
    const indices = after.map((d) => Number((d.element as HTMLElement).dataset.rowIndex))
    expect(indices).toContain(500)
    expect(indices.some((i) => i < 480)).toBe(true)
    expect(indices.some((i) => i > 520)).toBe(true)
    expect(after.some((d) => d.text().includes('value500'))).toBe(true)
    w.unmount()
  })

  it('折叠在关闭的 details 里不挂载行、不高亮，展开后才渲染', async () => {
    const w = mount({
      components: { DiffLines },
      data: () => ({ lines: makeLines(300) }),
      template: '<details class="wrap"><summary>修改 a.ts</summary><DiffLines :lines="lines" target="a.ts" /></details>',
    })
    await nextTick()
    expect(w.findAll('.ac-lines .dl').length).toBe(0)

    const det = w.find('details').element as HTMLDetailsElement
    det.open = true
    det.dispatchEvent(new Event('toggle'))
    await nextTick()
    await nextTick()
    expect(w.findAll('.ac-lines .dl').length).toBeGreaterThan(40)
    expect(w.find('.ac-lines .dl-code').text()).toContain('value0')
    w.unmount()
  })

  it('展开全部后仍走虚拟窗口，不把完整 diff 全量挂 DOM', async () => {
    const lines = makeLines(600)
    const full = makeLines(1500)
    const w = mount(DiffLines, { props: { lines, fullLines: full, truncated: true, target: 'a.ts' } })
    await nextTick()
    const btn = w.find('.dl-expand')
    expect(btn.exists()).toBe(true)
    await btn.trigger('click')
    await nextTick()
    const rows = w.findAll('.ac-lines .dl[data-row-index]')
    expect(rows.length).toBeLessThan(80)
    expect(w.find('.dl-expand').text()).toContain('收起')
    w.unmount()
  })

  it('选中文本跨越的行即使滚出窗口也被钉住（不卸载）', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const w = mount(DiffLines, { props: { lines: makeLines(600), target: 'a.ts' }, attachTo: host })
    await nextTick()
    const firstCode = w.find('.dl[data-row-index="0"] .dl-code')
    const sel = window.getSelection()
    if (!sel || typeof document.createRange !== 'function') {
      w.unmount()
      host.remove()
      return
    }
    const range = document.createRange()
    range.selectNodeContents(firstCode.element)
    sel.removeAllRanges()
    sel.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    await nextTick()

    const box = w.find('.ac-lines').element as HTMLElement
    box.scrollTop = 11000
    await w.find('.ac-lines').trigger('scroll')
    await nextTick()
    const idxs = w.findAll('.dl[data-row-index]').map((d) => Number((d.element as HTMLElement).dataset.rowIndex))
    expect(idxs).toContain(0)
    expect(idxs).toContain(500)
    sel.removeAllRanges()
    w.unmount()
    host.remove()
  })
})
