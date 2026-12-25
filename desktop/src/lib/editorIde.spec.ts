import { describe, it, expect } from 'vitest'
import { cursorSelFromOffsets, jumpOffsetForLine, applyLinesReplacementToDraft } from './editorIde'

describe('editorIde 光标/选区与行替换', () => {
  const text = 'line1\n  const x = 1\n第三行\nline4'

  it('无选区时给出光标行与 1-based 列号', () => {
    const off = text.indexOf('x =') + 1 // 'x' 位置
    const r = cursorSelFromOffsets(text, off, off)
    expect(r.hasSel).toBe(false)
    expect(r.cursorLine).toBe(2)
    expect(r.startLine).toBe(2)
    expect(r.endLine).toBe(2)
    expect(r.charCol).toBe(10)
    expect(r.text).toBe('')
  })

  it('选区跨多行且以换行符结尾时不把下一空行算进结束行', () => {
    const a = text.indexOf('  const')
    const b = text.indexOf('第三行') // 含上一行末尾的 \n，不含第三行字符
    const r = cursorSelFromOffsets(text, a, b)
    expect(r.hasSel).toBe(true)
    expect(r.startLine).toBe(2)
    expect(r.endLine).toBe(2)
    expect(r.text).toBe('  const x = 1\n')
  })

  it('部分行选区与中文列号正确', () => {
    const a = text.indexOf('三') - 1 // 从「第」开始（中文每字 1 code unit）
    const r = cursorSelFromOffsets(text, a, a + 2)
    expect(r.startLine).toBe(3)
    expect(r.endLine).toBe(3)
    expect(r.text).toBe('第三')
    expect(r.charCol).toBe(1) // 选区起始「第」位于第 1 列，LSP 用起始列定位符号
  })

  it('按行替换保留上下文行与尾部空行，跳行偏移准确', () => {
    const out = applyLinesReplacementToDraft(text, 2, 3, 'newA\nnewB\nnewC')
    expect(out).toBe('line1\nnewA\nnewB\nnewC\nline4')
    expect(text.slice(jumpOffsetForLine(text, 3), jumpOffsetForLine(text, 3) + 3)).toBe('第三行')
    expect(jumpOffsetForLine(text, 99)).toBe(text.length)
  })
})
