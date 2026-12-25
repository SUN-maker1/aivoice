// 非实时 Skydive 双模循环的纯文本行协议与流式切分器（纯函数、零副作用、无 LLM 调用）。
// 模型在 System 1 只输出一行一个的原语命令；解析器在 SSE 流遇到换行即产出完整命令，
// 坐标/参数非法时返回 invalid（绝不坍缩成 (0,0) 盲点），由循环层反馈给模型纠正。

export type CuToolArgs = Record<string, any>

export type CuLineCommand =
  | { kind: 'action'; verb: string; toolArgs: CuToolArgs; groupable: boolean; raw: string }
  | { kind: 'done' | 'escalate' | 'say'; text: string; raw: string }
  | { kind: 'wait'; ms: number; text: string; raw: string }
  | { kind: 'noop'; raw: string }
  | { kind: 'invalid'; text: string; raw: string }

/** 按空白切分参数，支持英文双/单引号与中文弯引号，保留引号内空格 */
export function tokenizeCuLineArgs(rest: string): string[] {
  const raw = String(rest || '').trim()
  // 无引号纯数值/按键参数兼容 click(230,350)、click [230,350]、scroll(400,300,5) 等紧凑写法
  if (raw && !/["'“「]/.test(raw) && /[,，()\[\]]/.test(raw)) {
    const parts = raw.replace(/[()\[\]]/g, ' ').split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean)
    if (parts.length) return parts
  }
  const out: string[] = []
  const s = raw
  let i = 0
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i]!)) i++
    if (i >= s.length) break
    const ch = s[i]!
    let close = ''
    if (ch === '"' || ch === "'") close = ch
    else if (ch === '“') close = '”'
    else if (ch === '「') close = '」'
    if (close) {
      i++
      let val = ''
      while (i < s.length && s[i] !== close) {
        if (s[i] === '\\' && close === '"' && i + 1 < s.length) { val += s[i + 1]; i += 2; continue }
        val += s[i]; i++
      }
      if (i < s.length && s[i] === close) i++
      out.push(val)
    } else {
      let val = ''
      while (i < s.length && !/\s/.test(s[i]!)) { val += s[i]; i++ }
      out.push(val)
    }
  }
  return out
}

function cleanRawLine(line: string): string {
  let s = String(line || '').trim()
  s = s.replace(/^`+|`+$/g, '').trim()
  s = s.replace(/^(?:[-*•]|\d{1,2}[.)、])\s+/, '').trim()
  return s
}

function toNum(v: unknown): number {
  if (typeof v === 'number') return v
  const m = /-?\d+(?:\.\d+)?/.exec(String(v ?? '').replace(/[[\](),，]/g, ''))
  return m ? Number(m[0]) : NaN
}

function badCoord(raw: string, why = '坐标不是有效数字'): CuLineCommand {
  return { kind: 'invalid', text: `${why}（原始行：${raw.slice(0, 80)}）。请按当前附图像素尺寸给出非负整数 X Y，或改用 click_text "文字"。`, raw }
}

export function parseCuCommandLine(rawLine: string): CuLineCommand | null {
  const raw = String(rawLine || '').trim()
  if (/^`{3,}/.test(raw)) return null
  const s = cleanRawLine(raw)
  if (!s || s.startsWith('#')) return null
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*([\s\S]*)$/.exec(s)
  if (!m) return { kind: 'invalid', text: `无法识别的行：${s.slice(0, 80)}`, raw }
  const verb = m[1]!.toLowerCase()
  const rest = (m[2] || '').trim()
  const tok = tokenizeCuLineArgs(rest)

  const xyArgs = (extra: Record<string, unknown> = {}, overrides: CuToolArgs = {}, groupable = true): CuLineCommand => {
    const x = toNum(tok[0]); const y = toNum(tok[1])
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 20000 || y > 20000) return badCoord(raw)
    return { kind: 'action', verb, groupable, raw, toolArgs: { action: verb === 'click' ? 'click' : verb, x: Math.round(x), y: Math.round(y), relative: true, ...extra, ...overrides } }
  }

  switch (verb) {
    case 'click':
    case 'left_click': {
      const btn = String(tok[2] || '').toLowerCase()
      const button = btn === 'right' ? 1 : btn === 'middle' ? 2 : 0
      return xyArgs({}, { action: 'click', ...(button ? { button } : {}) })
    }
    case 'double_click':
      return xyArgs({}, { action: 'click', clicks: 2 })
    case 'right_click':
      return xyArgs({}, { action: 'click', button: 1 })
    case 'middle_click':
      return xyArgs({}, { action: 'click', button: 2 })
    case 'move':
      return xyArgs({}, { action: 'move' })
    case 'mouse_down':
      return xyArgs({}, { action: 'mouse_down' }, false)
    case 'mouse_up':
      return xyArgs({}, { action: 'mouse_up' }, false)
    case 'open_url': {
      const url = (tok.join(' ') || rest.replace(/^["']|["']$/g, '')).trim()
      if (!url || /\s/.test(url)) return { kind: 'invalid', text: `open_url 缺少合法网址（行：${raw.slice(0, 80)}）`, raw }
      return { kind: 'action', verb: 'open_url', groupable: false, raw, toolArgs: { action: 'open_url', url } }
    }
    case 'long_press': {
      const x = toNum(tok[0]); const y = toNum(tok[1])
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) return badCoord(raw)
      const ms = Math.min(5000, Math.max(150, Math.round(toNum(tok[2]) || 700)))
      return { kind: 'action', verb, groupable: false, raw, toolArgs: { action: 'click', x: Math.round(x), y: Math.round(y), hold_ms: ms, relative: true } }
    }
    case 'click_text':
    case 'click_name': {
      const target = tok.join(' ').trim() || rest.replace(/^["']|["']$/g, '').trim()
      if (!target) return { kind: 'invalid', text: `click_text 缺少目标文字：${raw.slice(0, 80)}`, raw }
      return { kind: 'action', verb: 'click_text', groupable: true, raw, toolArgs: { action: 'click', target } }
    }
    case 'open_app':
    case 'open': {
      const target = tok.join(' ').trim() || rest.replace(/^["']|["']$/g, '').trim()
      if (!target) return { kind: 'invalid', text: 'open_app 缺少应用名', raw }
      return { kind: 'action', verb: 'open_app', groupable: false, raw, toolArgs: { action: 'focus_app', target } }
    }
    case 'type':
    case 'input':
    case 'type_text':
      if (!tok.length) return { kind: 'invalid', text: `type 缺少文本：${raw.slice(0, 80)}`, raw }
      return { kind: 'action', verb, groupable: true, raw, toolArgs: { action: 'type', text: tok.join(' ') } }
    case 'type_enter':
      if (!tok.length) return { kind: 'invalid', text: `type_enter 缺少文本：${raw.slice(0, 80)}`, raw }
      return { kind: 'action', verb, groupable: true, raw, toolArgs: { action: 'type', text: tok.join(' '), enter: true } }
    case 'file_paste':
    case 'paste_file': {
      const rawPaths = tok.length ? tok : [rest.replace(/^["']|["']$/g, '').trim()]
      const paths = rawPaths.flatMap((s) => String(s).split(/[;；]/)).map((s) => s.trim()).filter(Boolean)
      if (!paths.length) return { kind: 'invalid', text: `file_paste 缺少文件绝对路径：${raw.slice(0, 80)}`, raw }
      return { kind: 'action', verb: 'file_paste', groupable: false, raw, toolArgs: { action: 'key', keys: 'ctrl+v', files: paths, paste_wait_ms: 800 } }
    }
    case 'press':
    case 'key': {
      const spec = tok.join(' ').trim() || rest
      if (!spec) return { kind: 'invalid', text: 'press 缺少按键名（如 enter/esc/tab）', raw }
      return { kind: 'action', verb: 'press', groupable: true, raw, toolArgs: { action: 'key', keys: spec } }
    }
    case 'hotkey': {
      const combo = (tok[0] || rest).replace(/\s*\+\s*/g, '+').trim()
      if (!combo) return { kind: 'invalid', text: 'hotkey 缺少组合键（如 ctrl+s）', raw }
      return { kind: 'action', verb, groupable: true, raw, toolArgs: { action: 'key', keys: combo } }
    }
    case 'scroll': {
      // 官方协议 scroll X Y DX DY（像素；DY>0 向下、DX>0 向右），像素→滚轮格公式与官方 scroll_pixels_to_ticks 一致：
      // <=20 按每单位 1 格，>20 按约 60px/格，1..20 格。兼容旧写法 scroll X Y DY（3 参）与 scroll DY（单参滚轮格）。
      const ticks = (px: number): number => {
        const n = Math.abs(Math.round(px))
        if (n === 0) return 0
        return Math.max(1, Math.min(20, n <= 20 ? n : Math.max(1, Math.floor(n / 60))))
      }
      const x = toNum(tok[0]); const y = toNum(tok[1])
      if (tok.length >= 3 && Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0) {
        const dy = toNum(tok.length >= 4 ? tok[3] : tok[2])
        const dx = tok.length >= 4 ? toNum(tok[2]) : 0
        if (!Number.isFinite(dy) || !Number.isFinite(dx)) return { kind: 'invalid', text: `scroll 像素量无效：${raw.slice(0, 60)}`, raw }
        const vTicks = ticks(dy)
        const hTicks = ticks(dx)
        const delta = dy !== 0 ? (dy > 0 ? -vTicks : vTicks) : 0
        const hdelta = dx !== 0 ? (dx > 0 ? hTicks : -hTicks) : 0
        return {
          kind: 'action', verb, groupable: true, raw,
          toolArgs: { action: 'scroll', x: Math.round(x), y: Math.round(y), delta, ...(hdelta ? { hdelta } : {}), relative: true },
        }
      }
      const oneNotch = toNum(tok[0])
      const legacyDelta = Number.isFinite(oneNotch) && oneNotch !== 0 ? -Math.round(oneNotch) : -3
      return { kind: 'action', verb, groupable: true, raw, toolArgs: { action: 'scroll', delta: legacyDelta } }
    }
    case 'maximize':
      return { kind: 'action', verb: 'maximize', groupable: false, raw, toolArgs: { action: 'window', op: 'maximize' } }
    case 'drag': {
      const nums = [toNum(tok[0]), toNum(tok[1]), toNum(tok[2]), toNum(tok[3])]
      if (nums.some((n) => !Number.isFinite(n) || n < 0 || n > 20000)) return badCoord(raw, '拖拽坐标无效')
      return {
        kind: 'action', verb, groupable: false, raw,
        toolArgs: { action: 'drag', x: Math.round(nums[0]!), y: Math.round(nums[1]!), to_x: Math.round(nums[2]!), to_y: Math.round(nums[3]!), relative: true },
      }
    }
    case 'wait': {
      const n = toNum(tok[0])
      const ms = Math.min(2500, Math.max(50, Math.round(Number.isFinite(n) ? n : 500)))
      return { kind: 'wait', ms, text: `等待 ${ms}ms`, raw }
    }
    case 'done':
      return { kind: 'done', text: tok.join(' ') || '任务已完成', raw }
    case 'escalate':
      return { kind: 'escalate', text: tok.join(' ') || '需要进一步规划', raw }
    case 'say':
      return { kind: 'say', text: tok.join(' '), raw }
    case 'noop':
      return { kind: 'noop', raw }
    default:
      return { kind: 'invalid', text: `不支持的原语「${verb}」（行：${s.slice(0, 60)}）。只能用规定命令清单里的命令。`, raw }
  }
}

/** 流式行切分器：只在收到完整换行时吐出命令；flush 处理末尾未换行的最后一行 */
export class CuLineStreamParser {
  private buf = ''

  feed(delta: string): CuLineCommand[] {
    this.buf += String(delta || '')
    const out: CuLineCommand[] = []
    for (;;) {
      const idx = this.buf.indexOf('\n')
      if (idx < 0) break
      const line = this.buf.slice(0, idx).replace(/\r$/, '')
      this.buf = this.buf.slice(idx + 1)
      const cmd = parseCuCommandLine(line)
      if (cmd) out.push(cmd)
    }
    return out
  }

  flush(): CuLineCommand[] {
    const line = this.buf.trim()
    this.buf = ''
    if (!line) return []
    const cmd = parseCuCommandLine(line)
    return cmd ? [cmd] : []
  }
}
