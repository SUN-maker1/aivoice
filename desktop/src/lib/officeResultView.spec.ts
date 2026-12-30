import { describe, expect, it } from 'vitest'
import { buildWorkspacePreviewPath, parseCsvRows, pickBestResultItem, prettyCodeText } from './officeResultView'

describe('buildWorkspacePreviewPath', () => {
  it('子目录 HTML 生成带编码的 /api/preview 路径，正斜杠归一', () => {
    expect(buildWorkspacePreviewPath('ws1', 'games/tetris/index.html')).toBe('/api/preview/ws1/games/tetris/index.html')
    expect(buildWorkspacePreviewPath('ws1', 'v1.1.0\\index.html')).toBe('/api/preview/ws1/v1.1.0/index.html')
    expect(buildWorkspacePreviewPath('', 'index.html')).toBe('')
  })
})

describe('officeResultView 成果查看纯函数', () => {
  it('解析带引号逗号、换行与转义引号的 CSV', () => {
    const csv = 'date,product,amount,note\r\n2025-01-01,鼠标,"1,200","含""优惠"",特价"\n2025-01-02,键盘,300,"第一行\n第二行"\n'
    const rows = parseCsvRows(csv)
    expect(rows.length).toBe(3)
    expect(rows[1]).toEqual(['2025-01-01', '鼠标', '1,200', '含"优惠",特价'])
    expect(rows[2]![3]).toBe('第一行\n第二行')
  })

  it('自动成果窗优先展示网页或结果报告而不是汇报长文', () => {
    const items = [
      { key: 'a', name: '任务汇报.md', kind: 'report' },
      { key: 'b', name: 'analyze.js', kind: 'code' },
      { key: 'c', name: 'summary.md', kind: 'md' },
      { key: 'd', name: 'sales.csv', kind: 'csv' },
    ]
    expect(pickBestResultItem(items)?.name).toBe('summary.md')
    expect(pickBestResultItem([{ key: 'h', name: 'index.html', kind: 'html' }, ...items])?.name).toBe('index.html')
    expect(pickBestResultItem([{ key: 'a', name: '任务汇报.md', kind: 'report' }])?.name).toBe('任务汇报.md')
  })

  it('JSON 代码文件自动格式化且不破坏代码内容', () => {
    expect(prettyCodeText('{"a":1,"b":[2,3]}', 'a.json')).toContain('\n  "a": 1')
    const js = 'const x = "*_abc_*";\nconsole.log(x)'
    expect(prettyCodeText(js, 'a.js')).toBe(js)
  })
})
