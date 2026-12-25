import { describe, expect, it } from 'vitest'
import {
  buildCommandOutputPreview,
  diffLineNumbers,
  highlightDiffLines,
  isDiffGapRow,
  parseNumberedSnippet,
} from './codePreview'

describe('codePreview', () => {
  it('read 片段拆出独立行号与代码，raw 复制文本不带行号', () => {
    const snippet = '111\t\tvar AUTO_STEP = 30;\n112\tif (maxX <= 0) return; // 到边停\n113\t</script>'
    const r = parseNumberedSnippet(snippet, 'form-test.html', 70)
    expect(r.lang).toBe('html')
    expect(r.rows.map((x) => x.no)).toEqual([111, 112, 113])
    expect(r.raw).toBe('\tvar AUTO_STEP = 30;\nif (maxX <= 0) return; // 到边停\n</script>')
    expect(r.rows[0].html).toContain('tk-t')
    expect(r.rows[1].html).toContain('tk-k')
    expect(r.rows[2].html).not.toContain('</script>\n')
  })

  it('Get-Content 源码输出按文件语言高亮，普通命令日志不误染', () => {
    const src = '<script>\nfunction move(delta) {\n  if (delta <= 0) return;\n}\n</script>'
    const code = buildCommandOutputPreview('powershell: Get-Content -Path form-test.html -Raw', src)
    expect(code.isCode).toBe(true)
    expect(code.label).toBe('HTML')
    expect(code.htmlLines[1]).toContain('tk-t')
    expect(code.htmlLines[2]).toContain('tk-k')

    // 文件后半段输出：没有 <script> 开标签、只有结尾 </script>，JS 也必须着色
    const tail = buildCommandOutputPreview('Get-Content form-test.html', 'if (boxX > maxX) {\n  move(STEP);\n}\n</script>')
    expect(tail.isCode).toBe(true)
    expect(tail.htmlLines[0]).toContain('tk-k')

    const run = buildCommandOutputPreview('node script.js', 'listening on 8080\nGET /form-test.html 200')
    expect(run.isCode).toBe(false)

    const git = buildCommandOutputPreview('git status --short', ' M desktop/src/style.css\n M server/src/tools.ts')
    expect(git.isCode).toBe(false)
  })

  it('diff 省略行不占行号，删除行不显示新行号，代码行保留语法高亮', () => {
    const rows = [
      { t: ' ', s: '<html>', a: 1, b: 1 },
      { t: ' ', s: '…' },
      { t: '-', s: 'old();', a: 4 },
      { t: '+', s: 'const x = 1;', b: 4 },
    ]
    expect(isDiffGapRow(rows[1])).toBe(true)
    expect(isDiffGapRow({ t: ' ', s: '…', b: 9 })).toBe(false)
    expect(diffLineNumbers(rows)).toEqual([1, '', '', 4])
    expect(highlightDiffLines(rows, 'a.ts')[3]).toContain('tk-t')
  })
})
