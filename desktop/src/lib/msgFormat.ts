/** 消息展示层的纯格式化函数（从 MessageRow.vue 抽离，便于单测与复用）。
 *  无外部依赖、无副作用，输入输出都是普通值。 */

/** 操作耗时汇总：秒数与「XmYs」格式。无效/超范围返回空串。 */
export function fmtTotal(s: number): string {
  if (!Number.isFinite(s) || s < 1 || s > 604800) return ''
  const sec = Math.round(s)
  return sec >= 60 ? `${Math.floor(sec / 60)}m${sec % 60}s` : `${sec}s`
}

/** 消息时间戳（Kimi Code 式操作行末尾的 HH:MM） */
export function fmtClock(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 模型在工具调用间吐的碎文本（「…」「。」）不该把时间线切成碎片组 */
export function isTrivialText(s: string): boolean {
  return s.replace(/[\s.…。·、，,！!？?：:;；-]/g, '') === ''
}

/** 把工具事件的插入点从句子中间前移到最近的句子边界，避免正文被劈开。
 *  最多前移 24 字，避免工具组离实际发生点太远。 */
export function snapToSentence(raw: string, prev: number, tl: number): number {
  if (tl <= prev) return tl
  const MAX_SNAP = 24
  const min = Math.max(prev, tl - MAX_SNAP)
  const seg = raw.slice(min, tl)
  for (let i = seg.length - 1; i >= 0; i--) {
    const ch = seg[i] || ''
    const next = seg[i + 1] || ''
    const isBoundary = ch === '。' || ch === '！' || ch === '？' || ch === '；' || ch === '\n' ||
      ((ch === '.' || ch === '!' || ch === '?') && (!next || /\s/.test(next)))
    if (isBoundary) {
      const pos = min + i + 1
      if (pos > prev) return pos
    }
  }
  return tl
}
