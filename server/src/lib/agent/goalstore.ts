// ws_goal 目标状态与预算（对齐 ios/goalstore.ts）。预算只在 running 时计量。
// 存储通过注入的 persist/remove 回调落到 SessionStore 的 goals 表，保持模块可单测。
export interface Goal {
  goal: string
  state: string
  budget_sec?: number
  budget_tokens?: number
  elapsed_sec?: number
  used_tokens?: number
  last_tick?: number
  block_reason?: string
  [k: string]: any
}

const goals = new Map<string, Goal>()
let persist: ((id: string, g: Goal) => void) | null = null
let remove: ((id: string) => void) | null = null

export function configureGoalStore(
  save: (id: string, g: Goal) => void,
  del: (id: string) => void,
): void {
  persist = save
  remove = del
}

export function loadGoals(rows: { id: string; data: string }[]): void {
  for (const r of rows) {
    try {
      const obj = JSON.parse(r.data)
      if (obj && typeof obj === 'object' && obj.goal) goals.set(r.id, obj)
    } catch { /* 忽略坏数据 */ }
  }
}
export function getGoal(id: string): Goal | undefined { return goals.get(id) }
export function setGoal(id: string, g: Goal): void {
  goals.set(id, g)
  try { persist?.(id, g) } catch { /* 落库失败不影响运行 */ }
}
export function deleteGoal(id: string): void {
  goals.delete(id)
  try { remove?.(id) } catch { /* 忽略 */ }
}
export function allGoals(): Map<string, Goal> { return goals }

export function budgetView(g: Goal): Record<string, any> {
  const out: Record<string, any> = { ...g }
  out.budget_sec = Math.trunc(Number(g.budget_sec) || 0)
  out.budget_tokens = Math.trunc(Number(g.budget_tokens) || 0)
  out.elapsed_sec = Math.trunc(Number(g.elapsed_sec) || 0)
  out.used_tokens = Math.trunc(Number(g.used_tokens) || 0)
  out.remain_sec = out.budget_sec ? Math.max(0, out.budget_sec - out.elapsed_sec) : 0
  out.remain_tokens = out.budget_tokens ? Math.max(0, out.budget_tokens - out.used_tokens) : 0
  return out
}

export function budgetTick(id: string): Goal | undefined {
  const g = goals.get(id)
  if (!g || g.state !== 'running') return g
  const now = Date.now() / 1000
  const last = Number(g.last_tick) || 0
  if (last > 0) g.elapsed_sec = Number(g.elapsed_sec || 0) + Math.max(0, now - last)
  g.last_tick = now
  const ls = Math.trunc(Number(g.budget_sec) || 0)
  const lt = Math.trunc(Number(g.budget_tokens) || 0)
  let over = ''
  if (ls && Number(g.elapsed_sec || 0) >= ls) over = `时间预算 ${ls}s 已用尽`
  else if (lt && Math.trunc(Number(g.used_tokens) || 0) >= lt) over = `token 预算 ${lt} 已用尽`
  if (over) {
    g.state = 'blocked'
    g.block_reason = over
    g.last_tick = 0
    try { persist?.(id, g) } catch { /* 忽略 */ }
  }
  return g
}

export function budgetAddTokens(id: string, usage: { prompt?: number; completion?: number }): void {
  const g = goals.get(id)
  if (!g || g.state !== 'running') return
  const n = Math.trunc(Number(usage.prompt) || 0) + Math.trunc(Number(usage.completion) || 0)
  if (n <= 0) return
  g.used_tokens = Math.trunc(Number(g.used_tokens) || 0) + n
  const lt = Math.trunc(Number(g.budget_tokens) || 0)
  if (lt && g.used_tokens >= lt) {
    g.state = 'blocked'
    g.block_reason = `token 预算 ${lt} 已用尽`
    g.last_tick = 0
    try { persist?.(id, g) } catch { /* 忽略 */ }
  }
}
