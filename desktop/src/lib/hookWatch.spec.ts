import { describe, expect, it } from 'vitest'
import { parseWatchPathsText, formatWatchPaths, hookEventShortLabel } from './hookWatch'

describe('hookWatch helpers', () => {
  it('按逗号/换行解析监听范围，保留含空格路径并去重', () => {
    expect(parseWatchPathsText(' src , C:\\My Dir\\a.json\nsrc\nconfig.json；docs '))
      .toEqual(['src', 'C:\\My Dir\\a.json', 'config.json', 'docs'])
    expect(parseWatchPathsText('')).toEqual([])
  })

  it('格式化回显并截断到 20 项以内', () => {
    expect(formatWatchPaths(['src', 'package.json'])).toBe('src, package.json')
    expect(formatWatchPaths(undefined)).toBe('')
    expect(parseWatchPathsText(Array.from({ length: 25 }, (_, i) => `p${i}`).join(','))).toHaveLength(20)
  })

  it('钩子事件短标签覆盖 FileChanged 与原有工具前后事件', () => {
    expect(hookEventShortLabel('pre_tool')).toBe('调用前')
    expect(hookEventShortLabel('post_tool')).toBe('调用后')
    expect(hookEventShortLabel('file_changed')).toBe('文件变更')
  })
})
