/**
 * UI 音效：回答完成时的一声气泡音。
 * 业界通行做法（Foley、tiks、beui 等前端音效库都这么合成，不依赖音频文件）：
 * 正弦波振荡器 + 快速下滑音高（气泡破裂的"啵"）+ 快进快出的衰减包络。
 * 主泡泡低沉破裂，60ms 后叠一声更轻、上扬的回声泡泡，像气泡冒走的"溜"。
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

/** 单个泡泡：音高快速滑动 + 快速衰减包络 */
function pop(c: AudioContext, at: number, from: number, to: number, vol: number, dur: number) {
  const osc = c.createOscillator()
  const gain = c.createGain()
  osc.type = 'sine'
  osc.frequency.setValueAtTime(from, at)
  osc.frequency.exponentialRampToValueAtTime(to, at + dur)
  gain.gain.setValueAtTime(0.0001, at)
  gain.gain.exponentialRampToValueAtTime(vol, at + 0.012)
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur + 0.05)
  osc.connect(gain)
  gain.connect(c.destination)
  osc.start(at)
  osc.stop(at + dur + 0.08)
}

/** 回答完成音效：一声主泡泡（破裂"啵"）+ 一声上扬的轻回声（冒走的"溜"） */
export function playDoneSound() {
  try {
    const c = ensureCtx()
    if (!c) return
    const t = c.currentTime + 0.02
    pop(c, t, 620, 170, 0.16, 0.11) // 主泡泡：低沉破裂
    pop(c, t + 0.06, 480, 1150, 0.06, 0.08) // 回声泡泡：轻快上扬
  } catch {
    /* 音效失败不影响主流程 */
  }
}
