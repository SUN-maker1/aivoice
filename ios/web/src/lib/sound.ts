/**
 * UI 音效：回答完成音（WebAudio 合成，不依赖音频文件）。
 * 4 种可选风格 + 音量可调（设置 → 通用与外观）；偏好存 localStorage。
 */

let ctx: AudioContext | null = null

function ensureCtx(): AudioContext | null {
  try {
    if (!ctx) {
      const Ctx = window.AudioContext || (window as any).webkitAudioContext
      ctx = new Ctx()
    }
    // 浏览器自动播放策略：刚发过消息（用户手势）之后 resume 一定成功
    if (ctx!.state === 'suspended') ctx!.resume().catch(() => {})
    return ctx
  } catch {
    return null
  }
}

export type SoundStyle = 'chime' | 'drop' | 'marimba' | 'rise'

export const SOUND_STYLES: { id: SoundStyle; name: string }[] = [
  { id: 'chime', name: '清脆铃音' },
  { id: 'drop', name: '水滴' },
  { id: 'marimba', name: '马林巴' },
  { id: 'rise', name: '上扬音' },
]

export function soundStyle(): SoundStyle {
  const v = localStorage.getItem('aivoice.soundStyle') as SoundStyle | null
  return SOUND_STYLES.some((s) => s.id === v) ? v! : 'chime'
}

export function setSoundStyle(s: SoundStyle) {
  localStorage.setItem('aivoice.soundStyle', s)
}

/** 音量 0~1（默认 0.55，比旧版硬编码的 0.16 响得多） */
export function soundVol(): number {
  const v = parseFloat(localStorage.getItem('aivoice.soundVol') || '')
  return Number.isFinite(v) ? Math.min(1, Math.max(0.05, v)) : 0.55
}

export function setSoundVol(v: number) {
  localStorage.setItem('aivoice.soundVol', String(Math.min(1, Math.max(0.05, v))))
}

function tone(
  c: AudioContext,
  at: number,
  freq: number,
  vol: number,
  dur: number,
  type: OscillatorType = 'sine',
  endFreq?: number,
) {
  const osc = c.createOscillator()
  const gain = c.createGain()
  osc.type = type
  osc.frequency.setValueAtTime(freq, at)
  if (endFreq) osc.frequency.exponentialRampToValueAtTime(endFreq, at + dur)
  gain.gain.setValueAtTime(0.0001, at)
  gain.gain.exponentialRampToValueAtTime(vol, at + 0.012)
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur)
  osc.connect(gain)
  gain.connect(c.destination)
  osc.start(at)
  osc.stop(at + dur + 0.05)
}

/** 各风格：音色参数按主音量缩放 */
function schedule(c: AudioContext, style: SoundStyle, vol: number) {
  const t = c.currentTime + 0.02
  const v = Math.max(0.02, vol)
  if (style === 'chime') {
    // 清脆铃音：E6 主音 + B5 泛音，带长一点的衰减
    tone(c, t, 1318, v * 0.5, 0.35, 'sine')
    tone(c, t + 0.07, 987, v * 0.3, 0.4, 'sine')
  } else if (style === 'drop') {
    // 水滴：低起快速下滑的"啵"，再一声更轻的上扬回声
    tone(c, t, 620, v * 0.55, 0.12, 'sine', 170)
    tone(c, t + 0.06, 480, v * 0.22, 0.09, 'sine', 1150)
  } else if (style === 'marimba') {
    // 马林巴：短促双音（C6 → G6），木琴质感（三角波 + 快衰减）
    tone(c, t, 1046, v * 0.5, 0.14, 'triangle')
    tone(c, t + 0.09, 1568, v * 0.4, 0.16, 'triangle')
  } else {
    // 上扬音：三连上行（A4 → D5 → A5），完成感强
    tone(c, t, 440, v * 0.4, 0.12, 'sine')
    tone(c, t + 0.09, 587, v * 0.4, 0.12, 'sine')
    tone(c, t + 0.18, 880, v * 0.5, 0.22, 'sine')
  }
}

/** 回答完成音效（风格与音量从 localStorage 读，设置里可改可试听） */
export function playDoneSound(style?: SoundStyle, vol?: number) {
  try {
    const c = ensureCtx()
    if (!c) return
    schedule(c, style || soundStyle(), vol ?? soundVol())
  } catch {
    /* 音效失败不影响主流程 */
  }
}
