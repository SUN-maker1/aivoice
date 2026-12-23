/**
 * 实时语音（全双工）：浏览器 → 本服务 /api/realtime（鉴权中继）→ 上游 Realtime API
 *
 * - 采集：AudioWorklet（兜底 ScriptProcessor）抓 Float32，线性重采样到 24k，
 *   转 PCM16/base64 后按 ~100ms 一片用 input_audio_buffer.append 上行
 * - 播放：response.audio.delta 的 PCM16 增量按时间戳排队送 AudioContext，可随时打断
 * - 打断：上游 server_vad 检测到用户开口（speech_started）→ 清空播放队列
 * - 会话配置（session.update）由客户端构造：instructions/音色都从设置里取
 */
import { t } from './i18n'
import { state, ui, toast, saveStore } from './state'

const WORKLET_CODE =
  'class PCMCapture extends AudioWorkletProcessor{process(inputs){const ch=inputs[0]&&inputs[0][0];if(ch)this.port.postMessage(ch.slice(0));return true}}registerProcessor(\'pcm-capture\',PCMCapture)'

const st = {
  ws: null as WebSocket | null,
  captureCtx: null as AudioContext | null,
  playCtx: null as AudioContext | null,
  stream: null as MediaStream | null,
  worklet: null as AudioWorkletNode | null,
  processor: null as ScriptProcessorNode | null,
  zeroGain: null as GainNode | null,
  srcNode: null as MediaStreamAudioSourceNode | null,
  buf: [] as Float32Array[],
  bufLen: 0,
  nextAt: 0,
  playing: [] as AudioBufferSourceNode[],
  userTurns: [] as string[],
  assistantTurns: [] as string[],
  assistantBuf: '',
  userItemIndex: new Map<string, number>(),
  assistantItemIndex: new Map<string, number>(),
  levelTimer: null as ReturnType<typeof setInterval> | null,
}

/** 对外只暴露一个活跃标记，避免外部误碰内部状态 */
export const rt = { active: false }

export function rtActive() {
  return rt.active
}

function send(obj: Record<string, unknown>) {
  if (st.ws && st.ws.readyState === WebSocket.OPEN) st.ws.send(JSON.stringify(obj))
}

function toPcm16(f32: Float32Array): Int16Array {
  const out = new Int16Array(f32.length)
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]))
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  return out
}

/** 线性插值重采样（48k→24k 等常见比例） */
function resample(data: Float32Array, fromRate: number, toRate = 24000): Float32Array {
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

function flushPlayback() {
  st.playing.forEach((s) => {
    try {
      s.stop()
    } catch {
      /* ignore */
    }
  })
  st.playing = []
  st.nextAt = 0
}

function playPcm(pcm: Int16Array) {
  const ctx = st.playCtx
  if (!ctx) return
  const buf = ctx.createBuffer(1, pcm.length, 24000)
  const ch = buf.getChannelData(0)
  for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768
  const src = ctx.createBufferSource()
  src.buffer = buf
  src.connect(ctx.destination)
  const now = ctx.currentTime
  if (st.nextAt < now) st.nextAt = now + 0.03
  src.start(st.nextAt)
  st.nextAt += buf.duration
  st.playing.push(src)
  src.onended = () => {
    st.playing = st.playing.filter((s) => s !== src)
    if (!st.playing.length) {
      st.nextAt = 0
      if (rt.active && ui.voiceOpen && ui.phase === 'speaking') ui.phase = 'idle'
    }
  }
}

function transcriptItem(role: 'user' | 'assistant', itemId: string, delta: string, done = false) {
  const convId = ui.voiceConvId
  const conv = convId && state.convs.find((c) => c.id === convId)
  if (!conv || !delta) return
  const indexes = role === 'user' ? st.userItemIndex : st.assistantItemIndex
  const key = itemId || `${role}-${indexes.size}`
  let index = indexes.get(key)
  if (index === undefined) {
    index = conv.messages.length
    indexes.set(key, index)
    conv.messages.push({ role, content: '', ts: Date.now() })
    if (conv.title === '新对话') conv.title = delta.slice(0, 18) + (delta.length > 18 ? '…' : '')
  }
  const message = conv.messages[index]
  if (!message || message.role !== role) return
  message.content = done ? delta : message.content + delta
  conv.ts = Date.now()
  saveStore()
}

export function flushRealtimeTranscript() {
  saveStore()
}

export function setRealtimeMuted(muted: boolean) {
  st.stream?.getAudioTracks().forEach((track) => { track.enabled = !muted })
}

function handleEvent(msg: Record<string, any>) {
  const type = String(msg.type || '')
  switch (type) {
    case 'error':
      toast(t('实时语音：') + String(msg.message || msg.error?.message || t('未知错误')).slice(0, 120), 3600)
      break
    case 'input_audio_buffer.speech_started':
      // 用户开口：打断正在播的回答
      flushPlayback()
      ui.phase = 'listening'
      ui.voiceDim = true
      break
    case 'response.created':
      if (ui.phase !== 'speaking') ui.phase = 'thinking'
      break
    case 'response.audio.delta': {
      if (!msg.delta) break
      ui.phase = 'speaking'
      const bin = Uint8Array.from(atob(msg.delta), (c) => c.charCodeAt(0))
      const pcm = new Int16Array(bin.buffer, 0, Math.floor(bin.byteLength / 2))
      playPcm(pcm)
      break
    }
    case 'response.audio_transcript.delta': {
      const delta = String(msg.delta || '')
      st.assistantBuf += delta
      transcriptItem('assistant', String(msg.item_id || ''), delta)
      ui.voiceDim = false
      ui.voiceText = st.assistantBuf.length > 180 ? '…' + st.assistantBuf.slice(-180) : st.assistantBuf
      break
    }
    case 'response.audio_transcript.done':
      if (msg.transcript) {
        st.assistantTurns.push(String(msg.transcript))
        transcriptItem('assistant', String(msg.item_id || ''), String(msg.transcript), true)
      }
      st.assistantBuf = ''
      break
    case 'conversation.item.input_audio_transcription.delta':
      transcriptItem('user', String(msg.item_id || ''), String(msg.delta || ''))
      break
    case 'conversation.item.input_audio_transcription.completed':
      if (msg.transcript) {
        st.userTurns.push(String(msg.transcript))
        transcriptItem('user', String(msg.item_id || ''), String(msg.transcript), true)
        ui.voiceDim = false
        ui.voiceText = String(msg.transcript)
      }
      break
    case 'response.done':
      if (ui.phase === 'speaking' || ui.phase === 'thinking') ui.phase = 'idle'
      break
    default:
      break
  }
}

function sendSessionConfig() {
  const voice = String(state.cfg.tts_voice || 'qingchunshaonv').trim()
  const sp = String(state.cfg.system_prompt || '').trim()
  const instructions =
    (sp ? sp + '\n\n' : '') +
    t('你正在与用户进行实时语音对话：回答务必口语化、简短自然，先给结论再补充；') +
    t('不要使用 Markdown 列表、表格或代码块；单次回答控制在两三句以内。')
  send({
    type: 'session.update',
    session: {
      modalities: ['text', 'audio'],
      instructions,
      voice,
      input_audio_format: 'pcm16',
      output_audio_format: 'pcm16',
      turn_detection: { type: 'server_vad', silence_duration_ms: 700, prefix_padding_ms: 400 },
    },
  })
}

async function startCapture() {
  const stream = st.stream
  const ws = st.ws
  if (!stream || !ws || ws.readyState !== WebSocket.OPEN) return
  const Ctx = (window.AudioContext || (window as any).webkitAudioContext) as typeof AudioContext
  if (!Ctx) {
    toast(t('浏览器不支持 Web Audio'))
    return
  }
  const ctx = new Ctx()
  st.captureCtx = ctx
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {})
  const src = ctx.createMediaStreamSource(stream)
  st.srcNode = src

  // 播放上下文单独建：buffer 声明为 24k，浏览器播放时自动重采样
  const playCtx = new Ctx()
  st.playCtx = playCtx
  if (playCtx.state === 'suspended') await playCtx.resume().catch(() => {})

  const handleChunk = (f32: Float32Array) => {
    const resampled = resample(f32, ctx.sampleRate, 24000)
    st.buf.push(resampled)
    st.bufLen += resampled.length
    if (st.bufLen >= 2400) {
      // ~100ms 一片：比逐帧发省消息量，又足够 server_vad 快速响应
      const merged = new Float32Array(st.bufLen)
      let off = 0
      for (const piece of st.buf) {
        merged.set(piece, off)
        off += piece.length
      }
      st.buf = []
      st.bufLen = 0
      send({ type: 'input_audio_buffer.append', audio: b64FromInt16(toPcm16(merged)) })
    }
  }

  try {
    const blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }))
    await ctx.audioWorklet.addModule(blobUrl)
    URL.revokeObjectURL(blobUrl)
    const node = new AudioWorkletNode(ctx, 'pcm-capture')
    node.port.onmessage = (ev) => handleChunk(ev.data as Float32Array)
    src.connect(node)
    st.worklet = node
  } catch {
    // 老浏览器兜底：ScriptProcessor（输出过零增益，避免回声）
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

  // 麦克风电平：驱动语音面板的光环
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 512
  src.connect(analyser)
  const data = new Uint8Array(analyser.frequencyBinCount)
  st.levelTimer = setInterval(() => {
    analyser.getByteTimeDomainData(data)
    let sum = 0
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128
      sum += v * v
    }
    const rms = Math.sqrt(sum / data.length)
    ui.level = Math.min(1, Math.max(0, rms * 5.5))
  }, 100)
}

function cleanupAudio() {
  if (st.levelTimer) {
    clearInterval(st.levelTimer)
    st.levelTimer = null
  }
  flushPlayback()
  try {
    st.worklet?.disconnect()
  } catch {
    /* ignore */
  }
  st.worklet = null
  try {
    st.processor?.disconnect()
  } catch {
    /* ignore */
  }
  st.processor = null
  try {
    st.zeroGain?.disconnect()
  } catch {
    /* ignore */
  }
  st.zeroGain = null
  try {
    st.srcNode?.disconnect()
  } catch {
    /* ignore */
  }
  st.srcNode = null
  if (st.captureCtx) {
    try {
      st.captureCtx.close()
    } catch {
      /* ignore */
    }
    st.captureCtx = null
  }
  if (st.playCtx) {
    try {
      st.playCtx.close()
    } catch {
      /* ignore */
    }
    st.playCtx = null
  }
  st.stream?.getTracks().forEach((t) => t.stop())
  st.stream = null
  ui.level = 0
}

export async function startRealtime() {
  if (rt.active) return
  if (!state.accessToken) {
    toast(t('请先输入访问口令'))
    return
  }
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    })
  } catch (e: any) {
    toast(t('无法使用麦克风：') + (e.name === 'NotAllowedError' ? t('请允许麦克风权限') : e.name))
    return
  }
  st.stream = stream
  st.userTurns = []
  st.assistantTurns = []
  st.assistantBuf = ''
  st.userItemIndex.clear()
  st.assistantItemIndex.clear()
  st.buf = []
  st.bufLen = 0
  ui.phase = 'listening'
  ui.voiceDim = true
  ui.voiceText = ''

  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const url =
    `${proto}://${location.host}/api/realtime` +
    `?model=${encodeURIComponent(String(state.cfg.realtime_model || ''))}` +
    `&token=${encodeURIComponent(state.accessToken)}`
  let ws: WebSocket
  try {
    ws = new WebSocket(url)
  } catch {
    toast(t('无法建立实时连接'))
    cleanupAudio()
    return
  }
  st.ws = ws
  rt.active = true

  ws.onmessage = (ev) => {
    let data: any = null
    try {
      data = JSON.parse(ev.data)
    } catch {
      return
    }
    if (!data) return
    if (data.type === 'session.ready') {
      sendSessionConfig()
      startCapture()
      return
    }
    handleEvent(data)
  }
  ws.onerror = () => {
    if (rt.active) toast(t('实时连接异常'))
  }
  ws.onclose = () => {
    if (rt.active) {
      // 意外断开（正常结束会先置 active=false 再 close）
      rt.active = false
      cleanupAudio()
      ui.phase = 'idle'
      toast(t('实时语音已断开'))
    }
  }
}

export function stopRealtime(): { user: string[]; assistant: string[] } | null {
  if (!rt.active) return null
  rt.active = false
  send({ type: 'response.cancel' })
  try {
    st.ws?.close()
  } catch {
    /* ignore */
  }
  st.ws = null
  cleanupAudio()
  const result = { user: [...st.userTurns], assistant: [...st.assistantTurns] }
  st.userTurns = []
  st.assistantTurns = []
  return result
}
