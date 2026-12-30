import { describe, expect, it } from 'vitest'
import { sanitizeReasoning } from './reasoning'

describe('sanitizeReasoning 流式思考清洗稳定性', () => {
  it('含工具名、「先读取…文件」「…截断」的自然语言思考行保留，不因关键词拼齐而整行消失', () => {
    const raw = [
      '先读取 src/main.c 文件看看实现',
      '调用 ws_read_file 查看配置，前面输出被截断了',
      '这说明问题可能是权限不足，我来验证一下',
    ].join('\n')
    const out = sanitizeReasoning(raw)
    expect(out).toBe(raw)
  })

  it('仍剔除协议标记行与独立工具调用标签', () => {
    const out = sanitizeReasoning('正常思考一句\n<tool_call>ws_read_file</tool_call>\n工具调用\n另一句')
    expect(out).toBe('正常思考一句\n另一句')
  })
})
