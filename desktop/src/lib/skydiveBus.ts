// Skydive 悬浮球跨窗口状态与事件总线（主窗口 ↔ 置顶透明悬浮球窗口，同源 BroadcastChannel + Electron IPC 兜底）。
// 会话记录只由主窗口写库：悬浮窗只广播增量转录，避免两个窗口同时写 conv.messages / localStorage 互相覆盖。
import { reactive } from 'vue'
import { state, saveStore } from './state'
import { sendMessage } from './chat'
import { t } from './i18n'

export interface SkydiveDroppedFile {
  name: string
  path: string
  size: number
}

export const skydiveState = reactive({
  open: false,
  native: false,
  phase: 'idle',
  label: '',
})

const CH_NAME = 'aivoice-skydive-bus-v1'
const SELF_ID = Math.random().toString(36).slice(2, 10)
let bc: BroadcastChannel | null = null
const handlers = new Set<(m: Record<string, any>) => void>()

function ensureChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null
  if (!bc) {
    bc = new BroadcastChannel(CH_NAME)
    bc.onmessage = (ev) => {
      const m = ev.data
      if (!m || typeof m !== 'object' || m._src === SELF_ID) return
      for (const fn of handlers) {
        try { fn(m) } catch { /* ignore */ }
      }
    }
  }
  return bc
}

export function postSkydive(msg: Record<string, any>): void {
  const ch = ensureChannel()
  try { ch?.postMessage({ ...msg, _src: SELF_ID }) } catch { /* ignore */ }
}

export function onSkydiveMessage(fn: (m: Record<string, any>) => void): () => void {
  ensureChannel()
  handlers.add(fn)
  return () => handlers.delete(fn)
}

export function applySkydiveTranscript(data: { convId?: string; role: 'user' | 'assistant'; key: string; content: string }): void {
  const cid = String(data.convId || state.activeId || '')
  const conv: any = state.convs.find((c: any) => c.id === cid) || (state.convs as any[]).find((c) => c.id === state.activeId)
  if (!conv || !Array.isArray(conv.messages)) return
  const fullKey = `${data.role}:${data.key}`
  let msg = conv.messages.find((m: any) => m._skKey === fullKey)
  if (!msg) {
    msg = { role: data.role, content: data.content, ts: Date.now(), _skKey: fullKey }
    conv.messages.push(msg)
    if (data.role === 'user' && contentLooksTitleable(conv.title)) {
      conv.title = data.content.slice(0, 18) + (data.content.length > 18 ? '…' : '')
    }
  } else {
    msg.content = data.content
  }
  conv.ts = Date.now()
  saveStore()
}

function contentLooksTitleable(title: string): boolean {
  return !title || title === t('新对话')
}

export function openSkydive(options?: { convId?: string }): void {
  const shell = (window as any).aivoiceShell
  if (shell?.skydiveOpen) {
    skydiveState.native = true
    skydiveState.open = true
    void shell.skydiveOpen({ conv_id: options?.convId || state.activeId || '' }).then((r: any) => {
      if (r?.ok === false) {
        skydiveState.native = false
        skydiveState.open = true
      }
    }).catch(() => {
      skydiveState.native = false
      skydiveState.open = true
    })
  } else {
    skydiveState.native = false
    skydiveState.open = true
  }
}

export function closeSkydive(): void {
  const shell = (window as any).aivoiceShell
  skydiveState.open = false
  skydiveState.phase = 'idle'
  skydiveState.label = ''
  if (skydiveState.native && shell?.skydiveClose) {
    skydiveState.native = false
    void shell.skydiveClose().catch(() => {})
  }
  skydiveState.native = false
  postSkydive({ type: 'shutdown' })
}

let bridgeInited = false
const handledTextReqIds = new Map<string, number>()
export function initSkydiveBridge(): void {
  if (bridgeInited) return
  bridgeInited = true
  ensureChannel()
  postSkydive({ type: 'hello' })

  onSkydiveMessage((m) => {
    switch (m.type) {
      case 'state':
        if (skydiveState.native) {
          skydiveState.open = true
          skydiveState.phase = String(m.phase || 'idle')
          skydiveState.label = String(m.label || '')
        }
        break
      case 'closed':
        skydiveState.open = false
        skydiveState.native = false
        skydiveState.phase = 'idle'
        skydiveState.label = ''
        break
      case 'transcript':
        applySkydiveTranscript({ convId: String(m.convId || ''), role: m.role === 'assistant' ? 'assistant' : 'user', key: String(m.key || ''), content: String(m.content || '') })
        break
      case 'send-text': {
        const reqId = String(m.reqId || '').trim()
        if (reqId) {
          const now = Date.now()
          for (const [k, ts] of handledTextReqIds) if (now - ts > 60_000) handledTextReqIds.delete(k)
          if (handledTextReqIds.has(reqId)) {
            postSkydive({ type: 'send-ack', reqId, ok: true })
            break
          }
          handledTextReqIds.set(reqId, now)
        }
        const text = String(m.text || '').trim()
        const cid = String(m.convId || '').trim() || undefined
        if (!text) break
        const conv = cid ? state.convs.find((c: any) => c.id === cid) : null
        const targetConvId = conv ? cid : (state.activeId || undefined)
        void sendMessage(text, { convId: targetConvId, cuMode: true }).then(() => {
          postSkydive({ type: 'send-ack', reqId: m.reqId, ok: true })
        }).catch((e: any) => {
          postSkydive({ type: 'send-ack', reqId: m.reqId, ok: false, error: String(e?.message || e) })
        })
        break
      }
      case 'open-chat':
        void (window as any).aivoiceShell?.showMainWindow?.()
        if (m.convId) state.activeId = String(m.convId)
        break
      default:
        break
    }
  })

  const shell = (window as any).aivoiceShell
  try {
    shell?.onSkydiveState?.((s: any) => {
      const isOpen = !!s?.open
      skydiveState.native = isOpen
      skydiveState.open = isOpen
      if (!isOpen) { skydiveState.phase = 'idle'; skydiveState.label = '' }
    })
  } catch { /* ignore */ }

  try {
    shell?.skydiveIsOpen?.().then((isOpen: boolean) => {
      if (isOpen) { skydiveState.native = true; skydiveState.open = true }
    }).catch(() => {})
  } catch { /* ignore */ }
}
