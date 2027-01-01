import { describe, it, expect } from 'vitest'
import { canPreviewCode, createStreamMarkdownRenderer, mdToHtml } from './md'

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

describe('流式正文渲染（稳定前缀 + 尾巴分开，代码围栏不走 DOMPurify 重扫）', () => {
  it('闭合代码块后段落进入稳定前缀，后续追加只更新尾巴', () => {
    const r = createStreamMarkdownRenderer()
    const p1 = r.parts('第一段\n\n```js\nconst a = 1\n```\n\n第二段正在写')
    expect(p1.stableHtml).toContain('第一段')
    expect(p1.stableHtml).toContain('code-block')
    expect(p1.tailHtml).toContain('第二段正在写')
    const p2 = r.parts('第一段\n\n```js\nconst a = 1\n```\n\n第二段正在写，继续')
    expect(p2.stableHtml).toBe(p1.stableHtml)
    expect(p2.tailHtml).toContain('继续')
  })

  it('未闭合代码围栏直接增量渲染，不出现半成品预览按钮', () => {
    const r = createStreamMarkdownRenderer()
    const html = r('说明文字\n\n```html\n<html><body>hi')
    expect(html).toContain('code-block')
    expect(html).toContain('code-ln')
    expect(html).not.toContain('code-preview')
    const next = r('说明文字\n\n```html\n<html><body>hi</body></html>\n```')
    expect(next).toContain('code-preview')
  })

  it('大输出逐帧追加时稳定前缀单调增长且不丢字（Codex 增量 segment 对齐）', () => {
    const r = createStreamMarkdownRenderer()
    const chunks = ['第一段\n\n', ...Array.from({ length: 40 }, (_, i) => `第 ${i} 行内容\n\n`)]
    let src = ''
    let lastStable = ''
    for (const c of chunks) {
      src += c
      const p = r.parts(src)
      expect(p.stableHtml.startsWith(lastStable)).toBe(true)
      lastStable = p.stableHtml
    }
    const final = r.parts(src)
    expect(final.tailHtml).toBe('')
    expect(final.stableHtml).toContain('第一段')
    expect(final.stableHtml).toContain('第 39 行内容')
  })

  it('无换行超长流保真直出且不丢字（防 O(tail²) 卡顿）', () => {
    const r = createStreamMarkdownRenderer()
    const long = 'a'.repeat(5000)
    expect(r(long)).toContain(long)
  })
})
