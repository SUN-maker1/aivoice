import { describe, it, expect, beforeEach } from 'vitest'
import { setLang } from './i18n'
import { parseToolLabel, localizeToolLabel } from './toolLabel'

describe('toolLabel：后端工具摘要本地化', () => {
  beforeEach(() => setLang('en'))

  it('截图回归：已列出 工作区根目录（1 项）→ 动作/目标/数量全部英文', () => {
    expect(parseToolLabel('已列出 工作区根目录（1 项）')).toEqual({
      verb: 'Listed',
      target: 'workspace root',
      tail: '1 item',
    })
    expect(localizeToolLabel('已列出 工作区根目录（1 项）')).toBe('Listed workspace root (1 item)')
    expect(parseToolLabel('已列出 src（3 项）')).toEqual({ verb: 'Listed', target: 'src', tail: '3 items' })
  })

  it('读取行段 / 搜索命中 / 命令退出码 / 批量编排', () => {
    expect(parseToolLabel('已读取 src/a.ts（第 1-60 行，共 83 行）')).toEqual({
      verb: 'Read',
      target: 'src/a.ts',
      tail: 'lines 1-60 of 83',
    })
    expect(parseToolLabel('已搜索 foo（3 处，已截断）')).toEqual({
      verb: 'Searched',
      target: 'foo',
      tail: '3 matches, truncated',
    })
    expect(parseToolLabel('已执行 cmd：npm test（退出码 0）')).toEqual({
      verb: 'Ran',
      target: 'cmd: npm test',
      tail: 'exit 0',
    })
    expect(parseToolLabel('命令失败：npm test（退出码 1）')).toEqual({
      verb: 'Failed',
      target: 'npm test',
      tail: 'exit 1',
    })
    expect(parseToolLabel('只读批量编排：4 项（120ms）')).toEqual({
      verb: 'Read-only batch',
      target: '4 calls',
      tail: '120ms',
    })
  })

  it('写入/编辑带语法错误、图片、网页、MCP 等', () => {
    expect(parseToolLabel('已写入 src/a.ts，但有语法错误')).toEqual({
      verb: 'Wrote',
      target: 'src/a.ts',
      tail: 'syntax errors',
    })
    expect(parseToolLabel('已编辑 src/a.ts，但文件已被外部改动')).toEqual({
      verb: 'Edited',
      target: 'src/a.ts',
      tail: 'file changed externally',
    })
    expect(parseToolLabel('已读取图片 a.png（12.3 KB）')).toEqual({
      verb: 'Read image',
      target: 'a.png',
      tail: '12.3 KB',
    })
    expect(parseToolLabel('已读取网页（1024 字）')).toEqual({ verb: 'Read page', target: '', tail: '1024 chars' })
    // MCP / 专名原样保留
    expect(parseToolLabel('MCP files › list_allowed_directories')).toEqual({
      verb: '',
      target: 'MCP files › list_allowed_directories',
      tail: '',
    })
  })

  it('短失败摘要精确翻译', () => {
    expect(parseToolLabel('路径无效').target).toBe('Invalid path')
    expect(parseToolLabel('不是 git 仓库').target).toBe('Not a git repository')
    expect(parseToolLabel('用户未批准写入').target).toBe('Write not approved')
  })

  it('Computer Use 桌面操控标签', () => {
    expect(parseToolLabel('桌面 › 截图')).toEqual({ verb: 'Screenshot', target: '', tail: '' })
    expect(parseToolLabel('桌面 › 批量操作')).toEqual({ verb: 'Batch actions', target: '', tail: '' })
    expect(parseToolLabel('桌面 › 鼠标点击')).toEqual({ verb: 'Click', target: '', tail: '' })
    expect(parseToolLabel('用户未批准桌面操作').target).toBe('Desktop action not approved')
  })

  it('中文界面保持原样拆句（不翻译、不提前改括号）', () => {
    setLang('zh')
    expect(parseToolLabel('已列出 工作区根目录（1 项）')).toEqual({
      verb: '已列出',
      target: '工作区根目录',
      tail: '1 项',
    })
    expect(parseToolLabel('已读取 src/a.ts（第 1-60 行，共 83 行）')).toEqual({
      verb: '已读取',
      target: 'src/a.ts',
      tail: '第 1-60 行，共 83 行',
    })
    // 「，但…」不并进文件名：目标仍是文件，原因放尾部
    expect(parseToolLabel('已编辑 src/a.ts，但文件已被外部改动')).toEqual({
      verb: '已编辑',
      target: 'src/a.ts',
      tail: '文件已被外部改动',
    })
  })

  it('通用查询工具摘要英文界面不露中文', () => {
    setLang('en')
    expect(parseToolLabel('已获取当前时间')).toEqual({ verb: 'Got time', target: '', tail: '' })
    expect(parseToolLabel('已查 深圳 天气')).toEqual({ verb: 'Checked weather', target: '深圳', tail: '' })
    expect(parseToolLabel('已翻译（zh→en）')).toEqual({ verb: 'Translated', target: '', tail: 'zh→en' })
    expect(parseToolLabel('已查 IP 1.1.1.1')).toEqual({ verb: 'Looked up IP', target: '1.1.1.1', tail: '' })
    expect(parseToolLabel('已查域名 example.com')).toEqual({ verb: 'Looked up domain', target: 'example.com', tail: '' })
    expect(parseToolLabel('已生成二维码')).toEqual({ verb: 'Generated QR code', target: '', tail: '' })
    expect(parseToolLabel('已查行情')).toEqual({ verb: 'Checked market', target: '', tail: '' })
    expect(parseToolLabel('已调研「RAG 原理」')).toEqual({ verb: 'Researched', target: '"RAG 原理"', tail: '' })
  })
})
