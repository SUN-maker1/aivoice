// 语音 WebSocket 中继（对齐 ios/main.py 14409+ / 14548+）：
//   /api/asr/ws   浏览器 PCM16/16kHz → 上游 step-asr-*-stream → 增量转写回传
//   /api/realtime 浏览器 ↔ 本服务 ↔ 上游实时语音，双向透明中继
// 浏览器的 WebSocket 没法带 Authorization 头，所以由服务端代为鉴权、拨号；
// 客户端事件原样透传，服务端不碰协议内容。
import { WebSocket as Upstream } from 'ws'
import { loadConfig, type ConfigStore } from '../../config.js'
import { providerForModel } from '../../llm.js'

function guardToken(store: ConfigStore, token: string): boolean {
  const main = (loadConfig(store).access_token || '').trim()
  return !!main && token.trim() === main
}

function resolveProvider(cfg: any, model: string, upstreamPath: string): { prov: any; url: string } | { error: string } {
  const prov = providerForModel(cfg, model)
  if (!prov) return { error: `没有运营商配置了模型 ${model}` }
  const root = String(prov.base_url || '').trim().replace(/\/+$/, '')
  if (!root) return { error: '该运营商没有配置 base_url' }
  return { prov, url: root.replace(/^http/, 'ws') + upstreamPath }
}

function closeQuiet(ws: { close: (code?: number, reason?: string) => void }, code?: number) {
  try { ws.close(code) } catch { /* ignore */ }
}
function sendQuiet(ws: { send: (data: string) => void }, obj: unknown) {
  try { ws.send(JSON.stringify(obj)) } catch { /* ignore */ }
}

/** 双向中继骨架：onOpen 拨上游并接通两条泵，onMessage/onClose 透传与清理 */
function relay(
  ws: any,
  url: string,
  headers: Record<string, string>,
  label: string,
  onUpOpen: (up: Upstream) => void,
): Upstream | null {
  let up: Upstream
  try {
    up = new Upstream(url, { headers, handshakeTimeout: 15000, maxPayload: 0 })
  } catch (exc: any) {
    sendQuiet(ws, { type: 'error', message: `无法连接${label}：${exc?.message || exc}`.slice(0, 300) })
    closeQuiet(ws, 1011)
    return null
  }
  up.on('open', () => {
    try { onUpOpen(up) } catch { /* ignore */ }
  })
  up.on('message', (data: Buffer, isBinary: boolean) => {
    try {
      // 上游偶发二进制帧，按 UTF-8 解（无效字节忽略），统一以文本转发给浏览器
      ws.send(isBinary ? data.toString('utf8') : data.toString('utf8'))
    } catch { /* ignore */ }
  })
  up.on('error', (err: Error) => {
    sendQuiet(ws, { type: 'error', message: `${label}连接出错：${err.message}`.slice(0, 300) })
    closeQuiet(ws, 1011)
  })
  up.on('close', () => closeQuiet(ws))
  const raw = ws.raw ?? ws
  raw.on?.('message', (data: unknown) => {
    if (up.readyState === 1) {
      try { up.send(typeof data === 'string' ? data : String(data)) } catch { /* ignore */ }
    }
  })
  raw.on?.('close', () => { try { up.close() } catch { /* ignore */ } })
  return up
}

/** /api/asr/ws：鉴权 → 拨上游 → 下发会话配置 → 双向透传 */
export function asrWsRelay(store: ConfigStore) {
  return (c: any) => {
    const token = String(c.req.query('token') || c.req.header('x-access-token') || '')
    if (!guardToken(store, token)) {
      return { onOpen: (_e: unknown, ws: any) => closeQuiet(ws, 1008), onMessage: () => {}, onClose: () => {} }
    }
    const cfg = loadConfig(store)
    const model = (String(c.req.query('model') || cfg.asr_stream_model || 'step-asr-1.1-stream')).trim() || 'step-asr-1.1-stream'
    const resolved = resolveProvider(cfg, model, '/realtime/asr/stream')
    const sessionCfg = {
      type: 'session.update',
      session: {
        audio: {
          input: {
            format: { type: 'pcm', codec: 'pcm_s16le', rate: 16000, bits: 16, channel: 1 },
            transcription: { model, language: 'zh', full_rerun_on_commit: true, enable_itn: true },
            turn_detection: { type: 'server_vad', silence_duration_ms: 700, threshold: 0.5 },
          },
        },
      },
    }
    return {
      onOpen: (_e: unknown, ws: any) => {
        if ('error' in resolved) {
          sendQuiet(ws, { type: 'error', message: resolved.error })
          closeQuiet(ws)
          return
        }
        const key = String(resolved.prov.api_key || '').trim()
        relay(ws, resolved.url, key ? { Authorization: `Bearer ${key}` } : {}, '流式识别', (up) => {
          try { up.send(JSON.stringify(sessionCfg)) } catch { /* ignore */ }
          sendQuiet(ws, { type: 'ready', model })
          console.log(`[asr-ws] 会话开始 model=${model}`)
        })
      },
      onMessage: () => { /* 透传走 relay 里挂的 raw 事件 */ },
      onClose: () => {},
    }
  }
}

/** /api/realtime：鉴权 → 拨上游 → 双向透传（session.ready 由服务端补发） */
export function realtimeWsRelay(store: ConfigStore) {
  return (c: any) => {
    const token = String(c.req.query('token') || c.req.header('x-access-token') || '')
    if (!guardToken(store, token)) {
      return { onOpen: (_e: unknown, ws: any) => closeQuiet(ws, 1008), onMessage: () => {}, onClose: () => {} }
    }
    const cfg = loadConfig(store)
    const model = (String(c.req.query('model') || cfg.realtime_model || '')).trim() || 'stepaudio-2.5-realtime'
    const resolved = resolveProvider(cfg, model, '/realtime?model=' + encodeURIComponent(model))
    return {
      onOpen: (_e: unknown, ws: any) => {
        if ('error' in resolved) {
          sendQuiet(ws, { type: 'error', message: resolved.error })
          closeQuiet(ws)
          return
        }
        const key = String(resolved.prov.api_key || '').trim()
        relay(ws, resolved.url, key ? { Authorization: `Bearer ${key}` } : {}, '实时接口', () => {
          sendQuiet(ws, { type: 'session.ready', model })
          console.log(`[realtime] 会话开始 model=${model}`)
        })
      },
      onMessage: () => { /* 透传走 relay 里挂的 raw 事件 */ },
      onClose: () => {},
    }
  }
}
