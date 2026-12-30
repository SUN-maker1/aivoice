import { describe, expect, it } from 'vitest'
import {
  buildCommandOutputPreview,
  formatPlainOutputLines,
  diffLineNumbers,
  highlightDiffLines,
  isDiffGapRow,
  parseNumberedSnippet,
  termLineSegs,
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

  it('ToolDetail 折叠函数保留原行为，而命令卡 displayLines 保留原始空白与列间距', () => {
    const rawCopy = '已复制         1 个文件。\nthree.module.js'
    const copyOut = buildCommandOutputPreview('copy /Y a.js b\\', rawCopy)
    expect(copyOut.isCode).toBe(false)
    expect(copyOut.displayLines).toEqual(rawCopy.split('\n'))
    expect(formatPlainOutputLines(rawCopy.split('\n'))).toEqual(['已复制 1 个文件。', 'three.module.js'])

    const dirOut = buildCommandOutputPreview('dir', 'Mode                 LastWriteTime         Length Name\n-a----        2026/12/30     10:00         123456 three.module.js')
    expect(dirOut.displayLines[0]).toBe('Mode                 LastWriteTime         Length Name')
    expect(dirOut.displayLines[1]).toContain('123456')
  })

  it('findstr/grep 行号前缀剥离到 gutter 显示真实文件行号，Tab 按代码自身列展开不留大空白', () => {
    const out = '6:const REVISION = \'160\';\n28645:\t\t\tif ( \'setAttribute\' in canvas ) canvas.setAttribute( \'data-engine\', \'three\' );\n53025:\t\trevision: REVISION,'
    const p = buildCommandOutputPreview('powershell: findstr /n "REVISION" three.module.js', out)
    expect(p.isCode).toBe(true)
    expect(p.nos).toEqual([6, 28645, 53025])
    expect(p.rawLines[1]).not.toContain('28645:')
    // 3 个 Tab 从代码列 0 展开 → 3~12 个前导空格（不出现 20+ 空格停靠点错位）
    expect(p.rawLines[1].match(/^ */)?.[0].length || 0).toBeLessThanOrEqual(12)
    expect(p.htmlLines[1]).not.toContain('28645')
  })

  it('终端列网格分段：全角逐字成段、半角成段，拼接还原原文且总列数按 2/1 计算', () => {
    const line = '2026/12/30  1 个文件'
    const segs = termLineSegs(line)
    expect(segs.map((s) => s.t).join('')).toBe(line)
    const cols = segs.reduce((sum, s) => sum + [...s.t].length * (s.wide ? 2 : 1), 0)
    expect(cols).toBe(line.length - 3 + 6)
    expect(segs.filter((s) => s.wide).map((s) => s.t)).toEqual(['个', '文', '件'])
  })

  it('普通行 Tab 按 4 列停靠展开而不是压成 1 个空格', () => {
    const p = buildCommandOutputPreview('cmd', 'a\tb\n普通行')
    expect(p.displayLines[0]).toBe('a   b')
  })
})
