import { describe, it, expect } from 'vitest'
import { canPreviewCode, mdToHtml } from './md'

describe('代码块预览按钮（流式写码时不能预览半成品）', () => {
  it('html 源码闭合后才可预览', () => {
    expect(canPreviewCode('<!doctype html><html><body>hi</body></html>', 'html')).toBe(true)
    expect(canPreviewCode('<svg></svg>', 'svg')).toBe(true)
  })

  it('流式未闭合的 html 不可预览', () => {
    expect(canPreviewCode('<!doctype html><html><body>还在写', 'html')).toBe(false)
    expect(canPreviewCode('<html><body>x', '')).toBe(false)
    expect(canPreviewCode('<svg><path', 'svg')).toBe(false)
  })

  it('非 html/svg 语言不可预览', () => {
    expect(canPreviewCode('console.log(1)', 'js')).toBe(false)
    expect(canPreviewCode('def f(): pass', 'python')).toBe(false)
  })

  it('闭合标签后带空白仍可预览', () => {
    expect(canPreviewCode('<html>...</html>\n', 'html')).toBe(true)
  })

  it('mdToHtml 渲染：闭合的 html 块带预览按钮，未闭合的不带', () => {
    const done = mdToHtml('```html\n<html><body>ok</body></html>\n```')
    const wip = mdToHtml('```html\n<html><body>还没写完')
    expect(done).toContain('code-preview')
    expect(wip).not.toContain('code-preview')
  })

  it('代码行数与行号正确渲染', () => {
    const html = mdToHtml('```js\nconst a = 1\nconsole.log(a)\n```')
    expect(html).toContain('code-ln')
    expect(html).toContain('2')
  })
})
