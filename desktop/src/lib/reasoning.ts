/* 思考链清洗（流式显示专用原则：只剔除协议标记/独立标签行，不按句中关键词删自然语言行）。
   旧版用 TOOL_RE（工具名）与「先读取…文件」「…截断」等正则整行删除，流式输出时关键词一旦拼齐，
   屏幕上已经显示的一整行会瞬间消失、下方文字整体上跳——用户看到的「思考文字乱飘」正是这个。
   工具名改由 humanizeToolNames 换成中文动作词展示，自然语言句子保留不动。 */
const TOOL_LABEL_LINE_RE = /^(?:工具调用|tool call|using tool|calling tool)\s*$/i
const PROTOCOL_LINE_RE = /^\s*(?:<\/?tool_call\b|<\|?\/?\s*DSML|<\|tool_call:|function calling\b)/i

export function sanitizeReasoning(input: string): string {
  return String(input || '')
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      if (!t) return false
      if (TOOL_LABEL_LINE_RE.test(t) || PROTOCOL_LINE_RE.test(t)) return false
      return true
    })
    .join('\n')
    .trim()
}
