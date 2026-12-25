// 辅助模型（视觉定位 / 成果核验等）用量落库出口：由 createApp 注入 SessionStore.logUsage。
// 防止未挂 store 的纯离线单测/独立脚本误写用户真实 sessions.db。
type Entry = Record<string, any>
let sink: ((entry: Entry) => void) | null = null

export function setAuxUsageLogger(fn: ((entry: Entry) => void) | null): void {
  sink = fn
}

export function logAuxUsage(entry: Entry): void {
  if (!sink) return
  try {
    sink({ ts: Date.now() / 1000, cached: 0, rounds: 0, ...entry })
  } catch {
    /* 记账失败不影响业务 */
  }
}
