import { describe, it, expect } from 'vitest'
import { highlightLines, highlightLinesStream, createStreamHLCache, langOf } from './codehl'

const JS_BLOCK = 'const a = 1\n/* open\nmid\nclose */\nconst b = 2'
const HTML_BLOCK = '<div class="x">\n<script>\nlet a = 1\n</script>\n</div>'
const PY_BLOCK = 'x = 1\n"""\ndoc\n"""\ny = 2'

describe('增量语法高亮（流式代码块滚动卡顿修复）', () => {
  it('逐行追加的结果与一次性全量高亮完全一致（js 块注释跨行状态延续）', () => {
    const cache = createStreamHLCache()
    const lines = JS_BLOCK.split('\n')
    let acc: string[] = []
    for (let i = 1; i <= lines.length; i++) {
      acc = highlightLinesStream(lines.slice(0, i).join('\n'), 'js', cache)
    }
    expect(acc).toEqual(highlightLines(JS_BLOCK, 'js'))
    // 块注释内的行必须是注释色；const 声明在首行
    expect(acc[2]).toContain('tk-c')
    expect(acc[0]).toContain('tk-t')
  })

  it('html 内嵌 <script> 状态延续，脚本行按 JS 上色', () => {
    const cache = createStreamHLCache()
    const lines = HTML_BLOCK.split('\n')
    let acc: string[] = []
    for (let i = 1; i <= lines.length; i++) {
      acc = highlightLinesStream(lines.slice(0, i).join('\n'), 'html', cache)
    }
    expect(acc).toEqual(highlightLines(HTML_BLOCK, 'html'))
    expect(acc[2]).toContain('tk-n') // let a = 1 里的数字
  })

  it('python 三引号跨行字符串状态延续', () => {
    const cache = createStreamHLCache()
    const lines = PY_BLOCK.split('\n')
    let acc: string[] = []
    for (let i = 1; i <= lines.length; i++) {
      acc = highlightLinesStream(lines.slice(0, i).join('\n'), 'py', cache)
    }
    expect(acc).toEqual(highlightLines(PY_BLOCK, 'py'))
    expect(acc[2]).toContain('tk-s')
  })

  it('内容截短（服务端回炉清尾）前缀行复用且不报错', () => {
    const cache = createStreamHLCache()
    const full = JS_BLOCK + '\nconst c = 3'
    const long = highlightLinesStream(full, 'js', cache)
    const short = highlightLinesStream(JS_BLOCK, 'js', cache)
    expect(short.length).toBe(5)
    expect(short).toEqual(long.slice(0, 5))
  })

  it('语言切换时缓存重置，不产生串色', () => {
    const cache = createStreamHLCache()
    highlightLinesStream(JS_BLOCK, 'js', cache)
    const html = highlightLinesStream(HTML_BLOCK, 'html', cache)
    expect(html).toEqual(highlightLines(HTML_BLOCK, 'html'))
  })

  it('增量渲染过程中未变化行的结果保持引用稳定（复用而非重算）', () => {
    const cache = createStreamHLCache()
    const lines = JS_BLOCK.split('\n')
    const step3 = highlightLinesStream(lines.slice(0, 3).join('\n'), 'js', cache)
    const firstTwo = step3.slice(0, 2)
    const step5 = highlightLinesStream(JS_BLOCK, 'js', cache)
    expect(step5.slice(0, 2)).toEqual(firstTwo)
  })
})

describe('makefile / ini 高亮', () => {
  it('makefile：注释灰、目标函数色、赋值关键字、自动变量数字色', () => {
    const [c, t, v, n] = highlightLines('# comment\nall: clean\nRM := rm -rf\n\t$(RM) $@', 'make')
    expect(c).toContain('tk-c')
    expect(t).toContain('tk-f')
    expect(v).toContain('tk-v')
    expect(v).toContain('tk-k')
    expect(n).toContain('tk-n')
  })
  it('ini/toml：节名关键字、键变量色、注释灰', () => {
    const [sec, key, c] = highlightLines('[server]\nport = 8080\n# note', 'ini')
    expect(sec).toContain('tk-k')
    expect(key).toContain('tk-v')
    expect(c).toContain('tk-c')
  })
  it('langOf 识别扩展名：mk/makefile→make，toml/cfg→ini', () => {
    expect(langOf('Makefile')).toBe('make')
    expect(langOf('x.mk')).toBe('make')
    expect(langOf('conf.toml')).toBe('ini')
    expect(langOf('app.cfg')).toBe('ini')
  })
})
