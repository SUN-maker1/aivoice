// chat.ts 拆分出的共享类型与通用工具（Cfg / ChatStores / ChatTask / SSE / 工具调用解析）。
import { randomBytes } from 'node:crypto'
import type { ConfigStore } from '../../config.js'
import type { SessionStore } from '../../store.js'

export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
  Connection: 'keep-alive',
}
export const DEFAULT_CTX = 128000
export type Cfg = Record<string, any>
export const sse = (obj: any) => `data: ${JSON.stringify(obj)}\n\n`
export interface ChatTask {
  id: string
  events: any[]
  subs: Set<{ notify: () => void }>
  listeners: Set<(ev: any) => void>
  done: boolean
  cancelled: boolean
  controller: AbortController | null
  created: number
  body: Cfg | null
  /** 用户在流式期间注入当前轮的消息（Ctrl+S / Enter 插队），每轮开头取出并 appendToTail */
  injectQueue: string[]
}
export interface ChatStores {
  cfg: ConfigStore
  sessions: SessionStore
  /** 仅离线测试注入双模起始帧（仅 startServer _testHooks 传入；生产为空，HTTP 请求无法设置） */
  _testCaptureCuDualFrame?: () => Promise<any>
}
export function loadsLenient(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
export interface AccumulatedCall {
  id: string
  name: string
  argsText: string
}
export function parseToolCalls(raw: AccumulatedCall[]): { id: string; name: string; args: Cfg; argInvalid?: boolean }[] {
  const out: { id: string; name: string; args: Cfg; argInvalid?: boolean }[] = []
  for (const slot of raw) {
    const name = String(slot.name || '')
    if (!name) continue
    let args: Cfg = {}
    const rawText = String(slot.argsText || '').trim()
    let argInvalid = false
    if (rawText) {
      const parsed = loadsLenient(rawText)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed
      else argInvalid = true
    }
    out.push({ id: String(slot.id || `call_${randomBytes(8).toString('hex')}`), name, args, ...(argInvalid ? { argInvalid: true } : {}) })
  }
  return out
}
