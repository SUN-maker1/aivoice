// CU 全链路延迟剖析：记录 observation / transport / inference(TTFT & total) / dispatch / app-response / settle
// 六时钟与动作总耗时到本地 JSONL（异步缓冲批量写，绝不每事件全文件读盘阻塞主线程）。
// 汇总按 kind(+action) 出 count/中位数/p90/max，调「像 GPT 一样快」先看这里。
import { appendFileSync, existsSync, readFileSync, writeFileSync, appendFile, readFile, writeFile } from 'node:fs'
import { join } from 'node:path'

type Cfg = Record<string, any>

let latencyFile = ''
let buffered: string[] = []
let lineCount = 0
let flushTimer: NodeJS.Timeout | null = null
let flushing = false
let rotating = false
const MAX_ROWS = 5000

export function initCuLatency(dataDir: string): void {
  latencyFile = join(dataDir || '', 'cu_latency.jsonl')
  buffered = []
  lineCount = 0
  try {
    if (latencyFile && existsSync(latencyFile)) {
      const s = readFileSync(latencyFile, 'utf-8')
      lineCount = s.split('\n').filter(Boolean).length
    }
  } catch { lineCount = 0 }
}

function doFlush(): void {
  if (flushing || !buffered.length || !latencyFile) return
  const batch = buffered
  buffered = []
  flushing = true
  appendFile(latencyFile, batch.join(''), 'utf-8', (err) => {
    flushing = false
    if (!err && lineCount > Math.floor(MAX_ROWS * 1.5) && !rotating) {
      rotating = true
      readFile(latencyFile, 'utf-8', (re, content) => {
        if (!re && content) {
          const lines = content.split('\n').filter(Boolean)
          lineCount = Math.min(MAX_ROWS, lines.length)
          writeFile(latencyFile, lines.slice(-MAX_ROWS).join('\n') + '\n', 'utf-8', () => { rotating = false })
        } else {
          rotating = false
        }
      })
    }
    if (buffered.length) scheduleFlush()
  })
}

function scheduleFlush(): void {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    doFlush()
  }, 60)
  flushTimer.unref?.()
}

export function recordLatency(entry: Cfg): void {
  if (!latencyFile) return
  try {
    buffered.push(JSON.stringify({ ts: Date.now(), ...entry }) + '\n')
    lineCount += 1
    if (buffered.length >= 20) {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
      doFlush()
    } else {
      scheduleFlush()
    }
  } catch { /* 记录失败绝不影响主流程 */ }
}

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, i)]!
}

/** 汇总：按 kind+action 分组的延迟统计（含六时钟中位数）+ 可选最近明细。 */
export function summarizeCuLatency(recent = 0): Cfg {
  if (!latencyFile || !existsSync(latencyFile)) return { ok: true, groups: [], recent: [] }
  try {
    if (buffered.length) {
      appendFileSync(latencyFile, buffered.join(''), 'utf-8')
      buffered = []
    }
  } catch { /* ignore */ }
  let lines: string[] = []
  try { lines = readFileSync(latencyFile, 'utf-8').split('\n').filter(Boolean) } catch { return { ok: true, groups: [], recent: [] } }
  const byKey = new Map<string, Cfg[]>()
  const rows: Cfg[] = []
  for (const line of lines) {
    let r: Cfg
    try { r = JSON.parse(line) } catch { continue }
    rows.push(r)
    const key = `${r.kind}|${r.action || ''}`
    const arr = byKey.get(key) || []
    arr.push(r)
    byKey.set(key, arr)
  }
  const clockKeys = ['cycle_ms', 'observation_ms', 'transport_ms', 'model_ttft_ms', 'model_ms', 'dispatch_ms', 'settle_ms', 'overhead_ms', 'queue_ms']
  const groups = [...byKey.entries()].map(([key, rs]) => {
    const arr = rs.map((r) => Number(r.elapsed_ms)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
    const [kind, action] = key.split('|')
    const g: Cfg = {
      kind, action,
      count: arr.length,
      median_ms: pct(arr, 50),
      p90_ms: pct(arr, 90),
      max_ms: arr[arr.length - 1] || 0,
      ok_count: rs.filter((r) => r.ok !== false).length,
    }
    for (const ck of clockKeys) {
      const vals = rs.map((r) => Number(r[ck])).filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b)
      if (vals.length) g[`${ck}_median`] = pct(vals, 50)
    }
    return g
  }).sort((a, b) => b.count - a.count)
  const out: Cfg = { ok: true, total: rows.length, groups }
  if (recent > 0) out.recent = rows.slice(-recent).reverse()
  return out
}
