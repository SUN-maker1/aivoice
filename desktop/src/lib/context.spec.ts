import { describe, expect, it } from 'vitest'
import { fullContextTokens, messagesTokens } from './context'

describe('上下文窗口估算', () => {
  it('工具结果/命令输出与思考链计入窗口估算（不再只算正文导致几十次读文件仍显示几十 token）', () => {
    const code = 'function makeModel() {\n'.repeat(400) // ~8.8k 字符工具输出
    const msgs = [
      { role: 'user', content: '帮我做个游戏', ts: 1 },
      {
        role: 'assistant',
        content: '',
        ts: 2,
        reasoning: '我先读取相关源码文件定位函数位置。'.repeat(30),
        activity: [{ kind: '查阅', label: '已读取 js/game.js', ok: true, out: code }],
      },
    ] as never[]
    const basic = messagesTokens(msgs, '系统提示')
    const full = fullContextTokens(msgs, '系统提示')
    expect(full).toBeGreaterThan(basic * 10)
    expect(full).toBeGreaterThan(2000)
    // 流式当前思考与正文也计入
    const withLive = fullContextTokens(msgs, '系统提示', '新的一段实时思考'.repeat(100), '正在输出的正文'.repeat(50))
    expect(withLive).toBeGreaterThan(full)
  })
})
