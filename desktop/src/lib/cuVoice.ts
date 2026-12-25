// 语音全双工桌面操控前端（Skydive voice-live）：
// 浏览器麦克风 AudioWorklet 采集 → 线性重采样到 16kHz PCM16 → WS /api/cu/voice；
// 后端把音频送进千问 Omni Realtime（server_vad）并注入屏幕帧、执行 function call；
// 下行 PCM（24kHz）在 AudioContext 时间戳队列播放，用户开口（speech_started）立即清空播放实现打断。
// 字幕写进当前对话 conv.messages 便于后续追问衔接；画面与工具步骤复用 aivoice-cu 事件驱动 PanelComputer。
import { reactive } from 'vue'
import { t } from './i18n'
import { state, toast, saveStore } from './state'
import { apiHeaders, withToken } from './api'

const WORKLET_CODE =
  'class CuVoicePCM extends AudioWorkletProcessor{process(inputs){const ch=inputs[0]&&inputs[0][0];if(ch)this.port.postMessage(ch.slice(0));return true}}registerProcessor("cu-voice-pcm",CuVoicePCM)'

export type CuVoicePhase = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'tool'

export const cuVoice = reactive({
  active: false,
  connecting: false,
  phase: 'idle' as CuVoicePhase,
  phaseText: '',
  model: '',
  userText: '',
  assistantText: '',
  errorText: '',
  muted: false,
  pausedTakeover: false,
  confirm: null as null | { id: string; action: string; summary: string },
  micLevel: 0,
  lastToolSummary: '',
})

const st = {
  ws: null as WebSocket | null,
  convId: '',
  stream: null as MediaStream | null,
  captureCtx: null as AudioContext | null,
  playCtx: null as AudioContext | null,
  worklet: null as AudioWorkletNode | null,
  processor: null as ScriptProcessorNode | null,
  zeroGain: null as GainNode | null,
  srcNode: null as MediaStreamAudioSourceNode | null,
  buf: [] as Float32Array[],
  bufLen: 0,
  nextAt: 0,
  playing: [] as AudioBufferSourceNode[],
  readyReceived: false,
  userMsgIndex: new Map<string, number>(),
  assistantMsgIndex: new Map<string, number>(),
  assistantTurnBuf: '',
  assistantTurnItemId: '',
  level: 0,
  persist: true,
  modelOverride: '',
  onTranscript: null as null | ((role: 'user' | 'assistant', key: string, content: string) => void),
  pendingTyped: new Map<string, string>(),
}

export function isCuRealtimeModelConfigured(): boolean {
  const cfg = state.cfg as any
  const mainM = String(cfg?.model || '')
  const visM = String(cfg?.vision_model || '')
  return /realtime/i.test(mainM) || /realtime/i.test(visM) || !!findAnyRealtimeModel()
}

function findAnyRealtimeModel(): string {
  for (const p of state.providers || []) {
    for (const m of (p as any).models || []) {
      if (/realtime/i.test(String(m))) return String(m)
    }
  }
  return ''
}

export function resolveVoiceModel(preferred?: string): string {
  const cfg = state.cfg as any
  const mainM = String(cfg?.model || '')
  const visM = String(cfg?.vision_model || '')
  if (preferred && /realtime/i.test(preferred)) return preferred
  if (mainM && /realtime/i.test(mainM)) return mainM
  if (visM && /realtime/i.test(visM)) return visM
  return findAnyRealtimeModel()
}

function resolveRtModel(): string {
  return resolveVoiceModel(st.modelOverride)
}

function toPcm16(f32: Float32Array): Int16Array {
  const out = new Int16Array(f32.length)
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]))
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  return out
}

function resample(data: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return data
  const ratio = fromRate / toRate
  const outLen = Math.max(1, Math.floor(data.length / ratio))
  const out = new Float32Array(outLen)
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio
    const j = Math.floor(pos)
    const frac = pos - j
    const a = data[j] ?? 0
    const b = data[Math.min(j + 1, data.length - 1)] ?? a
    out[i] = a + (b - a) * frac
  }
  return out
}

function b64FromInt16(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)) as unknown as number[])
  }
  return btoa(binary)
}

function int16FromB64(b64: string): Int16Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Int16Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 2))
}

function sendWs(obj: Record<string, unknown>) {
  if (st.ws && st.ws.readyState === WebSocket.OPEN) st.ws.send(JSON.stringify(obj))
}

function flushPlayback() {
  st.playing.forEach((s) => { try { s.stop() } catch { /* ignore */ } })
  st.playing = []
  st.nextAt = 0
}

function playPcm24k(pcm: Int16Array) {
  const ctx = st.playCtx
  if (!ctx || !pcm.length) return
  const buf = ctx.createBuffer(1, pcm.length, 24000)
  const ch = buf.getChannelData(0)
  for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i]! / 32768
  const src = ctx.createBufferSource()
  src.buffer = buf
  src.connect(ctx.destination)
  const now = ctx.currentTime
  if (st.nextAt < now) st.nextAt = now + 0.025
  src.start(st.nextAt)
  st.nextAt += buf.duration
  st.playing.push(src)
  src.onended = () => {
    st.playing = st.playing.filter((s) => s !== src)
    if (!st.playing.length) {
      st.nextAt = 0
      if (cuVoice.active && cuVoice.phase === 'speaking') {
        cuVoice.phase = 'listening'
        cuVoice.phaseText = t('继续听你说…')
      }
    }
  }
}

function activeConv(): any {
  const cid = st.convId || state.activeId
  return cid ? state.convs.find((c: any) => c.id === cid) : state.convs.find((c: any) => c.id === state.activeId)
}

function upsertConvMessage(role: 'user' | 'assistant', key: string, content: string, map: Map<string, number>) {
  if (!st.persist) { st.onTranscript?.(role, key, content); return }
  const conv = activeConv()
  if (!conv) return
  let idx: number = map.get(key) ?? -1
  if (idx < 0) {
    const nextIdx: number = Number(conv.messages.length)
    idx = nextIdx
    map.set(key, nextIdx)
    conv.messages.push({ role, content, ts: Date.now() })
    if (role === 'user' && content && conv.title === t('新对话')) conv.title = content.slice(0, 18) + (content.length > 18 ? '…' : '')
  }
  const m = conv.messages[idx]
  if (m) m.content = content
  conv.ts = Date.now()
  saveStore()
}

function handleUpstream(m: Record<string, any>) {
  const type = String(m.type || '')
  switch (type) {
    case 'input_audio_buffer.speech_started':
      flushPlayback()
      cuVoice.phase = 'listening'
      cuVoice.phaseText = t('正在听你说…')
      break
    case 'response.created':
      st.assistantTurnBuf = ''
      st.assistantTurnItemId = String(m.response?.id || `resp_${Date.now()}`)
      break
    case 'response.audio.delta':
      if (m.delta) {
        cuVoice.phase = 'speaking'
        cuVoice.phaseText = t('AI 正在回答…')
        playPcm24k(int16FromB64(String(m.delta)))
      }
      break
    case 'response.audio_transcript.delta':
    case 'response.text.delta':
    case 'response.output_text.delta': {
      const d = String(m.delta || '')
      if (!d) break
      st.assistantTurnBuf += d
      const itemKey = String(m.item_id || st.assistantTurnItemId || 'assistant-live')
      cuVoice.assistantText = st.assistantTurnBuf.slice(-240)
      upsertConvMessage('assistant', itemKey, st.assistantTurnBuf, st.assistantMsgIndex)
      break
    }
    case 'response.audio_transcript.done':
    case 'response.text.done': {
      const full = String(m.transcript || m.text || st.assistantTurnBuf || '')
      if (full) {
        const itemKey = String(m.item_id || st.assistantTurnItemId || 'assistant-live')
        cuVoice.assistantText = full.slice(-240)
        upsertConvMessage('assistant', itemKey, full, st.assistantMsgIndex)
      }
      break
    }
    case 'conversation.item.input_audio_transcription.delta': {
      const textPart = m.text !== undefined ? String(m.text || '') : ''
      const stash = String(m.stash || '')
      const preview = m.text !== undefined ? (textPart + stash) : String(m.delta || '')
      if (preview) {
        cuVoice.userText = preview.slice(-240)
        upsertConvMessage('user', String(m.item_id || 'user-live'), preview, st.userMsgIndex)
      }
      break
    }
    case 'conversation.item.input_audio_transcription.completed': {
      const tr = String(m.transcript || '').trim()
      if (tr) {
        cuVoice.userText = tr.slice(-240)
        upsertConvMessage('user', String(m.item_id || `user-${Date.now()}`), tr, st.userMsgIndex)
        saveStore(true)
      }
      break
    }
    case 'response.done':
      if (cuVoice.phase !== 'speaking' && st.playing.length === 0) {
        cuVoice.phase = 'listening'
      }
      break
    case 'error':
      cuVoice.errorText = String(m.error?.message || m.message || t('实时模型返回错误')).slice(0, 200)
      toast(cuVoice.errorText, 4000)
      break
    default:
      break
  }
}

async function startCapture(): Promise<void> {
  if (!st.stream || st.captureCtx) return
  const Ctx = (window.AudioContext || (window as any).webkitAudioContext) as typeof AudioContext
  if (!Ctx) {
    toast(t('浏览器不支持 Web Audio'))
    return
  }
  const ctx = new Ctx()
  st.captureCtx = ctx
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {})
  const playCtx = new Ctx()
  st.playCtx = playCtx
  if (playCtx.state === 'suspended') await playCtx.resume().catch(() => {})

  const src = ctx.createMediaStreamSource(st.stream)
  st.srcNode = src

  const handleChunk = (f32: Float32Array) => {
    if (cuVoice.muted) { cuVoice.micLevel = 0; return }
    let sumSq = 0
    for (let i = 0; i < f32.length; i += 4) sumSq += f32[i]! * f32[i]!
    const rms = Math.sqrt(sumSq / Math.max(1, Math.ceil(f32.length / 4)))
    cuVoice.micLevel = Math.max(cuVoice.micLevel * 0.4, Math.min(1, rms * 9))
    const resampled = resample(f32, ctx.sampleRate, 16000)
    st.buf.push(resampled)
    st.bufLen += resampled.length
    // 1600 samples @16kHz ≈ 100ms 一片，VAD 响应及时且 WS 消息数少
    if (st.bufLen >= 1600) {
      const merged = new Float32Array(st.bufLen)
      let off = 0
      for (const piece of st.buf) { merged.set(piece, off); off += piece.length }
      st.buf = []
      st.bufLen = 0
      sendWs({ type: 'audio', audio: b64FromInt16(toPcm16(merged)) })
    }
  }

  try {
    const blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }))
    await ctx.audioWorklet.addModule(blobUrl)
    URL.revokeObjectURL(blobUrl)
    const node = new AudioWorkletNode(ctx, 'cu-voice-pcm')
    node.port.onmessage = (ev) => handleChunk(ev.data as Float32Array)
    src.connect(node)
    st.worklet = node
  } catch {
    const proc = ctx.createScriptProcessor(4096, 1, 1)
    proc.onaudioprocess = (ev) => handleChunk(new Float32Array(ev.inputBuffer.getChannelData(0)))
    const zero = ctx.createGain()
    zero.gain.value = 0
    src.connect(proc)
    proc.connect(zero)
    zero.connect(ctx.destination)
    st.processor = proc
    st.zeroGain = zero
  }
}

function cleanupAudio() {
  st.pendingTyped.clear()
  flushPlayback()
  try { st.worklet?.disconnect() } catch { /* ignore */ }
  st.worklet = null
  try { st.processor?.disconnect() } catch { /* ignore */ }
  st.processor = null
  try { st.zeroGain?.disconnect() } catch { /* ignore */ }
  st.zeroGain = null
  try { st.srcNode?.disconnect() } catch { /* ignore */ }
  st.srcNode = null
  if (st.captureCtx) { try { void st.captureCtx.close() } catch { /* ignore */ } st.captureCtx = null }
  if (st.playCtx) { try { void st.playCtx.close() } catch { /* ignore */ } st.playCtx = null }
  st.stream?.getTracks().forEach((t) => t.stop())
  st.stream = null
  st.buf = []
  st.bufLen = 0
}

function resetUi() {
  cuVoice.active = false
  cuVoice.connecting = false
  cuVoice.phase = 'idle'
  cuVoice.phaseText = ''
  cuVoice.confirm = null
  cuVoice.pausedTakeover = false
  st.readyReceived = false
}

export async function startCuVoice(opts?: { convId?: string; model?: string; persist?: boolean; onTranscript?: (role: 'user' | 'assistant', key: string, content: string) => void }): Promise<void> {
  if (cuVoice.active || cuVoice.connecting) return
  st.modelOverride = String(opts?.model || '')
  st.persist = opts?.persist !== false
  st.onTranscript = opts?.onTranscript || null
  const model = resolveRtModel()
  if (!model) {
    toast(t('没有找到可用的实时语音模型（名称含 realtime），请在悬浮球模型选择里挑选一个实时模型'), 5000)
    return
  }
  if (!state.accessToken) {
    toast(t('请先输入访问口令'))
    return
  }
  const convId = String(opts?.convId || state.activeId || '')
  cuVoice.errorText = ''
  cuVoice.pausedTakeover = false
  cuVoice.userText = ''
  cuVoice.assistantText = ''
  cuVoice.muted = false
  st.userMsgIndex.clear()
  st.assistantMsgIndex.clear()
  st.assistantTurnBuf = ''
  st.buf = []
  st.bufLen = 0

  try {
    st.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    })
  } catch (e: any) {
    toast(t('无法使用麦克风：') + (e?.name === 'NotAllowedError' ? t('请允许麦克风权限') : e?.name || ''), 4000)
    return
  }

  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const url = `${proto}://${location.host}/api/cu/voice?token=${encodeURIComponent(state.accessToken)}&model=${encodeURIComponent(model)}&conv_id=${encodeURIComponent(convId)}`
  let ws: WebSocket
  try {
    ws = new WebSocket(url)
  } catch {
    toast(t('无法建立实时连接'))
    cleanupAudio()
    return
  }
  st.ws = ws
  st.convId = convId
  cuVoice.connecting = true
  cuVoice.phase = 'connecting'
  cuVoice.phaseText = t('正在连接实时模型…')
  cuVoice.model = model

  ws.onmessage = (ev) => {
    let msg: any
    try { msg = JSON.parse(String(ev.data)) } catch { return }
    if (!msg || typeof msg !== 'object') return
    switch (msg.type) {
      case 'cu_voice_ready':
        st.readyReceived = true
        cuVoice.active = true
        cuVoice.connecting = false
        cuVoice.phase = 'listening'
        cuVoice.phaseText = String(msg.vad || 'server_vad') + ' · ' + t('我在听，直接说')
        void startCapture()
        break
      case 'cu_voice_connecting':
        cuVoice.phaseText = t('正在连接实时模型…')
        break
      case 'cu_voice_phase': {
        const ph = String(msg.phase || '') as CuVoicePhase
        // 模型音频还在播时不要急着把 phase 退回 listening/idle（由播放队列 onended 自然回落）
        if (ph === 'listening' && st.playing.length > 0 && cuVoice.phase === 'speaking') break
        if (['listening', 'thinking', 'speaking', 'tool'].includes(ph)) cuVoice.phase = ph
        if (msg.detail) cuVoice.phaseText = String(msg.detail)
        break
      }
      case 'upstream':
        if (msg.event) handleUpstream(msg.event)
        break
      case 'cu_frame':
        if (msg.image) {
          window.dispatchEvent(new CustomEvent('aivoice-cu', {
            detail: { phase: 'frame', image: msg.image, point: null, meta: msg.meta || {}, ts: Date.now() },
          }))
        }
        break
      case 'cu_voice_tool_start':
        window.dispatchEvent(new CustomEvent('aivoice-cu', {
          detail: { phase: 'start', action: msg.tool || 'cu', detail: msg.label || '', conv_id: st.convId, ts: Date.now() },
        }))
        break
      case 'cu_voice_tool':
        cuVoice.pausedTakeover = false
        cuVoice.lastToolSummary = String(msg.summary || msg.label || '').slice(0, 60)
        window.dispatchEvent(new CustomEvent('aivoice-cu', {
          detail: { phase: 'done', action: msg.tool || 'cu', summary: msg.summary || '', ok: msg.ok, elapsed_ms: msg.ms, conv_id: st.convId, ts: Date.now() },
        }))
        break
      case 'cu_voice_paused':
      case 'cu_voice_paused_event':
        cuVoice.pausedTakeover = true
        break
      case 'cu_voice_resumed':
        cuVoice.pausedTakeover = false
        toast(t('已恢复桌面操控'))
        break
      case 'cu_confirm':
        cuVoice.confirm = { id: String(msg.id), action: String(msg.action || ''), summary: String(msg.summary || '') }
        break
      case 'cu_voice_text_ack': {
        // 后端把文字真正写入实时会话并触发 response.create 后才下发回执——这时才把用户气泡写进对话；
        // 失败回执只报错不落气泡，杜绝「对话里有我的字，AI 却毫无反应」的假发送。
        const cmid = String(msg.id || '')
        const disp = st.pendingTyped.get(cmid) || String(msg.text || '')
        st.pendingTyped.delete(cmid)
        if (msg.ok === false) {
          const errTxt = String(msg.error || t('文字指令未发送成功'))
          cuVoice.errorText = errTxt
          toast(errTxt, 3600)
          break
        }
        if (disp) {
          upsertConvMessage('user', String(msg.key || `typed_${cmid}`), disp, st.userMsgIndex)
          saveStore(true)
        }
        break
      }
      case 'cu_voice_error':
        cuVoice.errorText = String(msg.message || '').slice(0, 200)
        toast(cuVoice.errorText, 4000)
        break
      default:
        break
    }
  }

  ws.onerror = () => {
    if (cuVoice.connecting || cuVoice.active) {
      cuVoice.errorText = t('语音实时连接异常')
    }
  }
  ws.onclose = () => {
    const wasActive = cuVoice.active || cuVoice.connecting
    st.ws = null
    cleanupAudio()
    resetUi()
    saveStore(true)
    if (wasActive) toast(t('语音实时操控已结束'), 2600)
  }

  // 兜底超时：20 秒内没收到 cu_voice_ready 视为失败并清理
  setTimeout(() => {
    if (!st.readyReceived && st.ws === ws && (cuVoice.connecting || cuVoice.active)) {
      toast(t('实时模型连接超时，请检查实时模型运营商配置'), 4500)
      stopCuVoice()
    }
  }, 20_000)
}

export function stopCuVoice(): void {
  const ws = st.ws
  st.ws = null
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify({ type: 'stop' })) } catch { /* ignore */ }
  }
  try { ws?.close() } catch { /* ignore */ }
  cleanupAudio()
  resetUi()
  saveStore(true)
}

export function answerCuConfirm(decision: 'once' | 'session' | 'reject'): void {
  const id = cuVoice.confirm?.id
  if (!id) return
  sendWs({ type: 'confirm', id, decision })
  cuVoice.confirm = null
}

export function resumeCuVoice(): void {
  // 先本地立即撤下暂停卡，避免等待后端往返让用户以为按钮没反应
  cuVoice.pausedTakeover = false
  if (st.ws && st.ws.readyState === WebSocket.OPEN) {
    sendWs({ type: 'resume' })
    return
  }
  // 语音 WS 已断开（含之前点结束语音把连接关掉、但暂停卡因旧状态残留的场景）：走 HTTP 清底层接管暂停标志
  fetch(withToken('/api/cu/resume'), { method: 'POST', headers: apiHeaders() })
    .catch(() => {})
  if (cuVoice.active || cuVoice.connecting) stopCuVoice()
  toast(t('已恢复桌面操控（语音会话已断开，如需继续语音请重新点麦克风）'), 3600)
}

export function toggleCuVoiceMute(): void {
  cuVoice.muted = !cuVoice.muted
  st.stream?.getAudioTracks().forEach((tr) => { tr.enabled = !cuVoice.muted })
  if (cuVoice.muted) cuVoice.micLevel = 0
}

export function sendCuVoiceText(text: string, displayText?: string): boolean {
  const txt = String(text || '').trim()
  if (!txt || !st.ws || st.ws.readyState !== WebSocket.OPEN || !cuVoice.active) return false
  const cmid = `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  const shown = String(displayText || txt).trim()
  st.pendingTyped.set(cmid, shown)
  sendWs({ type: 'text', text: txt, display_text: shown, client_msg_id: cmid })
  return true
}
