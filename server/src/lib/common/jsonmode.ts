// 结构化输出 JSON mode 自适应（对齐 ios/jsonmode.py）。
export function withJsonObject(payload: Record<string, any>): Record<string, any> {
  return { ...payload, response_format: { type: 'json_object' } }
}
export function withoutJsonObject(payload: Record<string, any>): Record<string, any> {
  const out = { ...payload }
  delete out.response_format
  return out
}

/** 从模型输出里健壮取出 JSON 对象：纯 JSON → ```json 块 → 夹解释第一个平衡对象。失败返回 null。 */
export function parseJsonObject(content: string): Record<string, any> | null {
  if (!content) return null
  const text = String(content).trim()
  try {
    const obj = JSON.parse(text)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj
  } catch { /* 继续兜底 */ }
  const m = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i)
  if (m) {
    try {
      const obj = JSON.parse(m[1] ?? '')
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj
    } catch { /* 继续兜底 */ }
  }
  let start = text.indexOf('{')
  while (start >= 0) {
    let depth = 0, inStr = false, esc = false
    for (let i = start; i < text.length; i++) {
      const ch = text[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          try {
            const obj = JSON.parse(text.slice(start, i + 1))
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj
          } catch { /* 继续找下一个 */ }
          break
        }
      }
    }
    start = text.indexOf('{', start + 1)
  }
  return null
}

export function supportsJsonObject(model = ''): boolean {
  const low = String(model || '').toLowerCase()
  const bad = ['qwen', 'glm-4', 'ernie', 'spark']
  return !bad.some((b) => low.includes(b))
}
