// usage_log 聚合（/api/billing/usage 用）：总量 / 按模型 / 按天 / 最近请求（含耗时指标）。
// 纯函数，方便离线单测；旧库没有新列时按 0/空值兜底，不挑数据。
import type { Cfg } from '../../config.js'

const pad2 = (n: number) => String(n).padStart(2, '0')
function dayKey(tsSec: number): string {
  const d = new Date((Number(tsSec) || 0) * 1000)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function summarizeUsage(rows: Cfg[], opts: { recentLimit?: number } = {}): Cfg {
  const total = {
    requests: 0, prompt: 0, completion: 0, cached: 0, cost: 0, unpriced: 0,
    avg_ttft_ms: 0, avg_tps: 0, retries: 0, failovers: 0, ok: 0, errors: 0,
  }
  const models = new Map<string, any>()
  const days = new Map<string, any>()
  let ttftSum = 0
  let ttftN = 0
  let tpsWeighted = 0
  let tpsCompletion = 0

  for (const r of rows || []) {
    const prompt = Number(r.prompt) || 0
    const completion = Number(r.completion) || 0
    const cached = Math.min(Number(r.cached) || 0, prompt || Number(r.cached) || 0)
    const cost = r.cost == null ? null : Number(r.cost)
    const ttft = Number(r.ttft_ms) || 0
    const tps = Number(r.tps) || 0
    const status = String(r.status || 'ok')

    total.requests += 1
    total.prompt += prompt
    total.completion += completion
    total.cached += cached
    if (cost == null || !Number.isFinite(cost)) total.unpriced += 1
    else total.cost += cost
    total.retries += Number(r.retries) || 0
    total.failovers += Number(r.failovers) || 0
    if (status === 'ok') total.ok += 1
    else if (status === 'error') total.errors += 1
    if (ttft > 0) {
      ttftSum += ttft
      ttftN += 1
    }
    if (tps > 0 && completion > 0) {
      tpsWeighted += tps * completion
      tpsCompletion += completion
    }

    const mkey = `${String(r.provider || '')}||${String(r.model || '')}`
    const m = models.get(mkey) || {
      model: String(r.model || ''), provider: String(r.provider || ''),
      requests: 0, prompt: 0, completion: 0, cached: 0, cost: 0, unpriced: 0,
      _ttftSum: 0, _ttftN: 0, _tpsW: 0, _tpsC: 0,
    }
    m.requests += 1
    m.prompt += prompt
    m.completion += completion
    m.cached += cached
    if (cost == null || !Number.isFinite(cost)) m.unpriced += 1
    else m.cost += cost
    if (ttft > 0) { m._ttftSum += ttft; m._ttftN += 1 }
    if (tps > 0 && completion > 0) { m._tpsW += tps * completion; m._tpsC += completion }
    models.set(mkey, m)

    const dkey = dayKey(Number(r.ts) || 0)
    const d = days.get(dkey) || { day: dkey, requests: 0, tokens: 0, cost: 0 }
    d.requests += 1
    d.tokens += prompt + completion
    if (cost != null && Number.isFinite(cost)) d.cost += cost
    days.set(dkey, d)
  }

  total.avg_ttft_ms = ttftN ? Math.round(ttftSum / ttftN) : 0
  total.avg_tps = tpsCompletion ? Number((tpsWeighted / tpsCompletion).toFixed(1)) : 0

  const by_model = [...models.values()]
    .map((m) => ({
      model: m.model, provider: m.provider, requests: m.requests,
      prompt: m.prompt, completion: m.completion, cached: m.cached,
      cost: Number(m.cost.toFixed(6)), priced: m.unpriced === 0,
      avg_ttft_ms: m._ttftN ? Math.round(m._ttftSum / m._ttftN) : 0,
      avg_tps: m._tpsC ? Number((m._tpsW / m._tpsC).toFixed(1)) : 0,
    }))
    .sort((a, b) => (b.cost - a.cost) || (b.requests - a.requests))

  const by_day = [...days.values()].sort((a, b) => a.day.localeCompare(b.day))

  const recentLimit = Math.max(1, Math.min(200, opts.recentLimit ?? 40))
  const recent = (rows || []).slice(0, recentLimit).map((r) => {
    const prompt = Number(r.prompt) || 0
    const cached = Number(r.cached) || 0
    return {
      ts: Number(r.ts) || 0,
      provider: String(r.provider || ''),
      model: String(r.model || ''),
      prompt, completion: Number(r.completion) || 0, cached,
      cost: r.cost == null ? null : Number(r.cost),
      rounds: Number(r.rounds) || 0,
      kind: String(r.kind || 'chat'),
      ttft_ms: Number(r.ttft_ms) || 0,
      ttft_avg_ms: Number(r.ttft_avg_ms) || 0,
      gen_ms: Number(r.gen_ms) || 0,
      tps: Number(r.tps) || 0,
      retries: Number(r.retries) || 0,
      retry_reasons: String(r.retry_reasons || ''),
      failovers: Number(r.failovers) || 0,
      status: String(r.status || 'ok'),
      cached_pct: prompt > 0 ? Math.round((Math.min(cached, prompt) / prompt) * 100) : null,
      conv_id: String(r.conv_id || ''),
    }
  })

  // 任务级效率（每次对话调用 = 一个任务）：轮次分布与长任务占比。
  // 经验：少数超长任务吃掉大部分 token——这张表就是给「省 token」立可见标尺。
  const chatRows = (rows || []).filter((r) => !r.kind || r.kind === 'chat')
  const roundsList = chatRows.map((r) => Math.max(0, Number(r.rounds) || 0)).sort((a, b) => a - b)
  const totalPrompt = chatRows.reduce((n, r) => n + (Number(r.prompt) || 0), 0)
  const longRows = chatRows.filter((r) => (Number(r.rounds) || 0) >= 10)
  const longPrompt = longRows.reduce((n, r) => n + (Number(r.prompt) || 0), 0)
  const pct = (arr: number[], p: number) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))]! : 0)
  const tasks = {
    turns: chatRows.length,
    avg_rounds: roundsList.length ? Number((roundsList.reduce((a, b) => a + b, 0) / roundsList.length).toFixed(1)) : 0,
    median_rounds: pct(roundsList, 0.5),
    p90_rounds: pct(roundsList, 0.9),
    max_rounds: roundsList.length ? roundsList[roundsList.length - 1]! : 0,
    rounds_ge_10: longRows.length,
    rounds_ge_20: chatRows.filter((r) => (Number(r.rounds) || 0) >= 20).length,
    long_turn_prompt_pct: totalPrompt > 0 ? Math.round((longPrompt / totalPrompt) * 100) : 0,
    avg_prompt_per_turn: chatRows.length ? Math.round(totalPrompt / chatRows.length) : 0,
  }

  return { total, by_model, by_day, recent, tasks }
}
