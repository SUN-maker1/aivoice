import { describe, it, expect } from 'vitest'
import { stripNarration, retractTrailingCommentary } from './toolText'

describe('stripNarration：正文只留结论，过程旁白交给时间线', () => {
  it('截图回归：自我宣言 + 检索反思 + 换路旁白整段丢弃', () => {
    const input = [
      '我来帮你搜一下 GitHub 上有趣的前端设计类项目。🔍 搜索引擎返回的结果不太理想，我再换几个更精确的关键词试试。',
      '',
      '搜索结果偏泛，我换个方式，直接搜索 GitHub Trending 和几个方向。',
      '',
      '帮你翻了 GitHub「前端设计 + 好玩」这个方向，挑出下面几个项目。',
    ].join('\n')
    const out = stripNarration(input)
    expect(out).not.toContain('我来帮你搜')
    expect(out).not.toContain('结果不太理想')
    expect(out).not.toContain('搜索结果偏泛')
    expect(out).toContain('挑出下面几个项目')
  })

  it('单句旁白行在混合段里被逐行过滤', () => {
    const input = [
      '让我看看这个仓库的结构。',
      '结论：这是一个基于 react-three-fiber 的 3D 组件库。',
    ].join('\n')
    const out = stripNarration(input)
    expect(out).toBe('结论：这是一个基于 react-three-fiber 的 3D 组件库。')
  })

  it('不误伤带结论信号的句子', () => {
    const cases = [
      '构建成功，退出码 0，产物已生成。',
      '先编译验证一下，编译通过，全部测试 12 项通过。',
      '我来帮你搜一下，已经找到 5 个结果，验证通过。',
    ]
    // 带结论信号的句子整句保留（一字不动），不能被旁白规则吞掉
    for (const c of cases) expect(stripNarration(c)).toBe(c)
  })

  it('通篇旁白被清空时由调用方兜底，这里只负责 filtering', () => {
    expect(stripNarration('让我看看。\n\n我再试试搜索。')).toBe('')
  })
})


describe('retractTrailingCommentary：旁白撤回必须精准且不残留换行', () => {
  it('带尾随换行的流式旁白也能完整撤回', () => {
    const r = retractTrailingCommentary('当前屏幕有遮挡。\n', '当前屏幕有遮挡。\n')
    expect(r).toEqual({ text: '', removed: true })
  })

  it('保留旁白之前的正文并容忍末尾多余空白', () => {
    const r = retractTrailingCommentary('真实前文\n\n我先去点一下  \n', '我先去点一下')
    expect(r.removed).toBe(true)
    expect(r.text).toBe('真实前文')
  })

  it('后缀不匹配时不误删正文', () => {
    expect(retractTrailingCommentary('最终答案：冬至快乐', '我先去点一下')).toEqual({ text: '最终答案：冬至快乐', removed: false })
  })
})
