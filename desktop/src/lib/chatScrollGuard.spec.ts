import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** 回归护栏：曾因在 .msg / .op-row / .dl 上叠 content-visibility:auto 导致 Chromium 跳过态尺寸缓存失同步，
 *  #scroller 的 scrollHeight 被压小（maxScrollTop≈0）永久滑不到底，或内层已挂载 diff 行空白不绘制。 */
function blockOf(css: string, selector: string): string {
  const idx = css.indexOf(selector)
  expect(idx).toBeGreaterThanOrEqual(0)
  const open = css.indexOf('{', idx)
  const close = css.indexOf('}', open)
  return css.slice(open + 1, close)
}

describe('聊天滚动容器禁止 content-visibility:auto（防 scrollHeight 失同步滑不到底）', () => {
  const read = (rel: string) => readFileSync(resolve(__dirname, rel), 'utf8')

  it('桌面 .msg / .op-row / .dl / .code-row 不含 content-visibility:auto', () => {
    const style = read('../style.css')
    const shell = read('../styles/shell.css')
    const row = read('../components/MessageRow.vue')
    expect(blockOf(style, '.msg{')).not.toMatch(/content-visibility\s*:\s*auto/)
    expect(blockOf(row, '.op-row {')).not.toMatch(/content-visibility\s*:\s*auto/)
    expect(blockOf(row, '.ac-lines .dl {')).not.toMatch(/content-visibility\s*:/)
    expect(blockOf(shell, '.md .code-row {')).not.toMatch(/content-visibility\s*:/)
  })

  it('桌面 .cmd-out-ln / .td-cl 不含 content-visibility:auto，手机端对应行同样不加', () => {
    const cmd = read('../components/CommandCard.vue')
    const td = read('../components/ToolDetail.vue')
    expect(blockOf(cmd, '.cmd-out-ln {')).not.toMatch(/content-visibility\s*:\s*auto/)
    expect(blockOf(td, '.td-cl {')).not.toMatch(/content-visibility\s*:\s*auto/)
    const mobileStyle = read('../../../ios/web/src/style.css')
    const mobileRow = read('../../../ios/web/src/components/MessageRow.vue')
    expect(blockOf(mobileStyle, '.msg{')).not.toMatch(/content-visibility\s*:\s*auto/)
    expect(blockOf(mobileRow, '.ac-lines .dl {')).not.toMatch(/content-visibility\s*:/)
  })
})
