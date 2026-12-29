import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('../lib/state', () => ({ toast: vi.fn() }))
vi.mock('../lib/i18n', () => ({
  t: (k: string, vars?: Record<string, string>) => {
    let s = k
    if (vars) for (const [a, b] of Object.entries(vars)) s = s.replaceAll(`{${a}}`, b)
    return s
  },
}))

import ToolDetail from './ToolDetail.vue'

const html77 = ['<!DOCTYPE html>', '<html><body>']
  .concat(Array.from({ length: 74 }, (_, i) => `<div id="o${i}">立方体 ${i}</div>`))
  .concat(['</body></html>'])
  .join('\n')

const reqres = (req: string, res: string) =>
  ({ t: 'reqres', title: 'files › write_file', ok: true, req, res }) as any

describe('ToolDetail grep 明细（不高亮、不省略回归）', () => {
  it('命中行纯文本渲染，无 <mark> 高亮，全部文件与行完整展示', () => {
    const longLine = 'const x = ' + 'A'.repeat(400)
    const detail = {
      t: 'grep', pattern: 'const x', matches: 2, moreFiles: 0, truncated: false,
      files: [
        { path: 'src/very/deep/nested/folder/with/a/long/file/name.ts', count: 1, total: 120, lines: [{ n: 12, text: longLine }] },
        { path: 'src/other.ts', count: 1, total: 30, lines: [{ n: 5, text: 'const x = 1' }] },
      ],
    } as any
    const w = mount(ToolDetail, { props: { detail } })
    expect(w.findAll('mark')).toHaveLength(0)
    expect(w.findAll('.td-match')).toHaveLength(2)
    expect(w.find('.td-mtext').text()).toBe(longLine)
    expect(w.findAll('.td-more')).toHaveLength(0)
  })
})

describe('ToolDetail reqres 明细（截断回归）', () => {
  it('完整 req：字段级展示、content 代码块不再「内容已截断」', () => {
    const req = JSON.stringify({ path: 'scene.html', content: html77 })
    const w = mount(ToolDetail, { props: { detail: reqres(req, 'Successfully wrote to scene.html') } })
    const head = w.find('.td-codeblk-head').text()
    expect(head).toContain('content')
    expect(head).toContain('html')
    expect(head).toContain('77 行')
    expect(head).toContain('点击展开')
    expect(head).not.toContain('内容已截断')
    // 短字段照常键值展示
    expect(w.find('.td-kv .td-k').text()).toBe('path')
    expect(w.find('.td-kv .td-v').text()).toBe('scene.html')
    // 77 行 > 12 行：默认折叠，展开后有全部行
    expect(w.find('details').attributes('open')).toBeUndefined()
    expect(w.findAll('.td-cl').length).toBe(77)
    // Result 块的 pre 是最后一个（第一个是 content 代码块）
    const pres = w.findAll('.td-pre')
    expect(pres[pres.length - 1].text()).toContain('Successfully wrote to scene.html')
  })

  it('截断 req（旧会话遗留）：仍展示已有内容并诚实标注「内容已截断」', () => {
    const full = JSON.stringify({ path: 'scene.html', content: html77 })
    const cut = full.slice(0, Math.floor(full.length / 2)) // 从中间切断 = 旧版上限截断的 JSON
    const w = mount(ToolDetail, { props: { detail: reqres(cut, 'ok') } })
    const head = w.find('.td-codeblk-head').text()
    expect(head).toContain('内容已截断')
    // 容错解析出的已收到内容仍完整渲染（不丢已有信息）
    expect(w.findAll('.td-cl').length).toBeGreaterThan(0)
  })

  it('非 JSON req（纯文本）退回原样展示，不报错', () => {
    const w = mount(ToolDetail, { props: { detail: reqres('plain text args', 'ok') } })
    expect(w.findAll('.td-codeblk').length).toBe(0)
    expect(w.find('.td-pre').text()).toContain('plain text args')
  })

  it('read 片段把后端数字行号拆到 gutter，HTML 内嵌 JS 也有高亮', () => {
    const detail = { t: 'read', path: 'a.html', from: 111, to: 112, total: 130, snippet: '111\tvar x = 1;\n112\tif (x > 0) x++;' } as any
    const w = mount(ToolDetail, { props: { detail } })
    expect(w.findAll('.td-rc-no').map((n) => n.text())).toEqual(['111', '112'])
    expect(w.find('.td-rc-code').text()).toBe('var x = 1;')
    expect(w.findAll('.td-rc-code')[1].html()).toContain('tk-k')
  })
})
