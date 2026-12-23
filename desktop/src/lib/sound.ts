/**
 * UI 音效：回答完成音（WebAudio 合成，不依赖音频文件）。
 * 4 种可选风格 + 音量可调（设置 → 通用与外观）；偏好存 localStorage。
 */
import { computed } from 'vue'
import { t } from './i18n'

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

export const SOUND_STYLES = computed<{ id: SoundStyle; name: string }[]>(() => [
  { id: 'chime', name: t('清脆铃音') },
  { id: 'drop', name: t('水滴') },
  { id: 'marimba', name: t('马林巴') },
  { id: 'rise', name: t('上扬音') },
])

export function soundStyle(): SoundStyle {
  const v = localStorage.getItem('aivoice.soundStyle') as SoundStyle | null
  return SOUND_STYLES.value.some((s) => s.id === v) ? v! : 'chime'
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

/** 出错音效：低沉下滑两音，和「完成」一听就能分开（风格设置只管完成音） */
export function playErrorSound(vol?: number) {
  try {
    const c = ensureCtx()
    if (!c) return
    const v = Math.max(0.02, vol ?? soundVol())
    const t = c.currentTime + 0.02
    tone(c, t, 300, v * 0.5, 0.12, 'triangle', 220)
    tone(c, t + 0.1, 220, v * 0.45, 0.18, 'triangle', 160)
  } catch {
    /* 音效失败不影响主流程 */
  }
}

/** 微音效开关（设置 → 通用与外观），存 localStorage */
export function uiSoundOn(): boolean {
  return localStorage.getItem('aivoice.uiSound') !== '0'
}
export function setUiSoundOn(on: boolean) {
  localStorage.setItem('aivoice.uiSound', on ? '1' : '0')
}

/** 微音效：弹层开合、开关、复制、提示这类小动作给一声很轻的反馈。
 *  音量跟随「回答完成音」，开关见 uiSoundOn()。 */
export type UiSoundKind =
  | 'pop' // 弹层 / 菜单打开
  | 'close' // 弹层 / 菜单关闭
  | 'tap' // 分段控件、胶囊这类轻点
  | 'send' // 发送消息
  | 'on' // 开关打开
  | 'off' // 开关关闭
  | 'copy' // 复制成功
  | 'success' // 成功提示
  | 'error' // 出错提示
  | 'toast' // 普通提示条
  | 'delete' // 删除
  | 'tool' // 工具调用完成
  | 'toolFail' // 工具调用失败

let lastToolSoundAt = 0 // 工具音节流：长任务几十次工具调用不能每次都响（变噪音轰炸）

export function uiSound(kind: UiSoundKind) {
  try {
    if (!uiSoundOn()) return
    if (kind === 'tool' || kind === 'toolFail') {
      const now = Date.now()
      if (now - lastToolSoundAt < 1200) return // 距上一声不足 1.2s：跳过，只保留节奏感
      lastToolSoundAt = now
    }
    const c = ensureCtx()
    if (!c) return
    const v = Math.max(0.02, soundVol()) * 0.5
    const t = c.currentTime + 0.01
    if (kind === 'pop') {
      // 打开：短促上扬的「啵」
      tone(c, t, 520, v * 0.5, 0.09, 'sine', 780)
    } else if (kind === 'close') {
      // 关闭：下滑
      tone(c, t, 640, v * 0.4, 0.08, 'sine', 420)
    } else if (kind === 'send') {
      // 发送：两声上行
      tone(c, t, 660, v * 0.5, 0.1, 'sine', 990)
      tone(c, t + 0.05, 990, v * 0.3, 0.12, 'sine')
    } else if (kind === 'on') {
      // 开关打开：上扬的短「嗒」
      tone(c, t, 620, v * 0.45, 0.07, 'sine', 930)
    } else if (kind === 'off') {
      // 开关关闭：下滑
      tone(c, t, 700, v * 0.4, 0.07, 'sine', 470)
    } else if (kind === 'copy') {
      // 复制：两声很轻的「嗒嗒」
      tone(c, t, 1180, v * 0.3, 0.045, 'triangle')
      tone(c, t + 0.05, 1560, v * 0.28, 0.06, 'triangle')
    } else if (kind === 'success') {
      // 成功：上行两音
      tone(c, t, 784, v * 0.4, 0.1, 'sine')
      tone(c, t + 0.08, 1175, v * 0.38, 0.16, 'sine')
    } else if (kind === 'error') {
      // 出错：低沉下滑
      tone(c, t, 300, v * 0.5, 0.12, 'triangle', 220)
    } else if (kind === 'toast') {
      // 提示条：很轻的一声
      tone(c, t, 740, v * 0.3, 0.06, 'sine')
    } else if (kind === 'delete') {
      // 删除：短促下滑
      tone(c, t, 520, v * 0.45, 0.1, 'sine', 260)
    } else if (kind === 'tool') {
      // 工具完成：很轻的两声上行「嗒嗒」，比回答完成音低一档，连续多个工具也不会吵
      tone(c, t, 880, v * 0.26, 0.05, 'triangle')
      tone(c, t + 0.055, 1320, v * 0.24, 0.07, 'triangle')
    } else if (kind === 'toolFail') {
      // 工具失败：一声闷的下滑
      tone(c, t, 260, v * 0.36, 0.14, 'triangle', 180)
    } else {
      // 切页：极短的一下
      tone(c, t, 880, v * 0.35, 0.05, 'triangle')
    }
  } catch {
    /* 音效失败不影响主流程 */
  }
}
