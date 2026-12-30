/// <reference lib="webworker" />
/* diff 行语法高亮 Worker：整段用轻量高亮器算完，分块回传，主线程逐块写入（不阻塞滚动/输入）。 */
import { highlightLines } from '../lib/codehl'

export interface DiffHighlightRequest {
  id: number
  lines: string[]
  lang: string
}
export interface DiffHighlightResponse {
  id: number
  start?: number
  html?: string[]
  done?: boolean
}

const CHUNK = 600

self.onmessage = (event: MessageEvent<DiffHighlightRequest>) => {
  const { id, lines, lang } = event.data || { id: 0, lines: [], lang: 'txt' }
  const rows = highlightLines((lines || []).join('\n'), lang || 'txt')
  for (let i = 0; i < rows.length; i += CHUNK) {
    ;(self as unknown as Worker).postMessage({
      id,
      start: i,
      html: rows.slice(i, i + CHUNK),
    } satisfies DiffHighlightResponse)
  }
  ;(self as unknown as Worker).postMessage({ id, done: true } satisfies DiffHighlightResponse)
}
