// Kimi Code wire.jsonl 式只追加事件日志（按会话一个文件）+ 工具调用幂等回放缓存。
// 事件一行一个 JSON（JSON.stringify 自动转义换行），带单调递增 seq 与时间戳。
// 进程内缓存尾部 tool_result 供崩溃恢复幂等查询；重启后从文件尾部（最多 4MB）重建缓存，
// 不读整文件。任何 IO 失败都静默降级，绝不影响主对话链路。
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const DIR_NAME = 'wire'
const MAX_WIRE_BYTES = 25 * 1024 * 1024
const TAIL_REBUILD_BYTES = 4 * 1024 * 1024
const MAX_TOOL_CACHE_PER_CONV = 4000

export interface WireToolRecord {
  name: string
  ok: boolean
  summary: string
  for_model: string
}

interface ConvState {
  nextSeq: number
  approxBytes: number
  /** 按 `${turn}\0${callId}` 存工具执行结果；无 turn 的旧记录以 callId 存（仅供未传 turn 的旧调用方） */
  tools: Map<string, WireToolRecord>
}

const STATES = new Map<string, ConvState>()

function safeId(convId: string): string {
  return String(convId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'unknown'
}

export function wireLogPath(dataDir: string, convId: string): string {
  return join(dataDir, DIR_NAME, `${safeId(convId)}.jsonl`)
}

function cacheToolResult(st: ConvState, callId: string, rec: WireToolRecord): void {
  if (!callId) return
  if (st.tools.has(callId)) st.tools.delete(callId)
  st.tools.set(callId, rec)
  while (st.tools.size > MAX_TOOL_CACHE_PER_CONV) st.tools.delete(st.tools.keys().next().value as string)
}

function readTailText(path: string, maxBytes: number): { text: string; fileSize: number } {
  const size = statSync(path).size
  const start = Math.max(0, size - maxBytes)
  const len = size - start
  if (len <= 0) return { text: '', fileSize: size }
  const buf = Buffer.allocUnsafe(len)
  const fd = openSync(path, 'r')
  try {
    const n = readSync(fd, buf, 0, len, start)
    return { text: buf.toString('utf-8', 0, n), fileSize: size }
  } finally {
    closeSync(fd)
  }
}

function stateFor(dataDir: string, convId: string): { path: string; st: ConvState } {
  const path = wireLogPath(dataDir, convId)
  const hit = STATES.get(path)
  if (hit) return { path, st: hit }
  let nextSeq = 1
  let approxBytes = 0
  const st: ConvState = { nextSeq, approxBytes, tools: new Map() }
  try {
    if (existsSync(path)) {
      const tail = readTailText(path, TAIL_REBUILD_BYTES)
      approxBytes = tail.fileSize
      const lines = tail.text.split('\n')
      for (const ln of lines) {
        if (!ln.trim()) continue
        try {
          const obj = JSON.parse(ln)
          const seq = Number(obj?.seq)
          if (Number.isFinite(seq) && seq >= nextSeq) nextSeq = seq + 1
          if (obj?.type === 'tool_result' && obj?.callId) {
            const key = obj.turn ? `${String(obj.turn)}\u0000${String(obj.callId)}` : String(obj.callId)
            cacheToolResult(st, key, {
              name: String(obj.name || ''),
              ok: obj.ok !== false,
              summary: String(obj.summary || ''),
              for_model: String(obj.for_model || ''),
            })
          }
        } catch { /* 截断的首行忽略 */ }
      }
    }
  } catch { /* 按新文件初始化 */ }
  st.nextSeq = nextSeq
  st.approxBytes = approxBytes
  STATES.set(path, st)
  return { path, st }
}

export function appendWire(
  dataDir: string,
  convId: string,
  type: string,
  payload: Record<string, unknown> = {},
): number {
  if (!dataDir || !convId) return 0
  try {
    const { path, st } = stateFor(dataDir, convId)
    if (st.approxBytes > MAX_WIRE_BYTES) {
      const rot = path + '.1'
      try { if (existsSync(rot)) unlinkSync(rot) } catch { /* ignore */ }
      try { renameSync(path, rot) } catch { /* ignore */ }
      st.approxBytes = 0
    }
    mkdirSync(join(dataDir, DIR_NAME), { recursive: true })
    const seq = st.nextSeq++
    const line = JSON.stringify({ seq, ts: Math.round(Date.now()), convId: String(convId), type, ...payload }) + '\n'
    appendFileSync(path, line, 'utf-8')
    st.approxBytes += Buffer.byteLength(line, 'utf-8')
    return seq
  } catch {
    return 0
  }
}

export function recordWireToolResult(dataDir: string, convId: string, callId: string, rec: WireToolRecord, turn = ''): void {
  if (!callId || !dataDir || !convId) return
  try {
    const { st } = stateFor(dataDir, convId)
    const key = turn ? `${turn}\u0000${callId}` : callId
    cacheToolResult(st, key, rec)
    appendWire(dataDir, convId, 'tool_result', {
      callId,
      ...(turn ? { turn } : {}),
      name: rec.name,
      ok: rec.ok !== false,
      summary: String(rec.summary || '').slice(0, 400),
      for_model: String(rec.for_model || '').slice(0, 5000),
    })
  } catch { /* ignore */ }
}

/** 查询同一轮内同一 tool_call_id 是否已有执行结果（含重启后恢复同一 turn 时从 wire 尾部重建）。
 *  传入 turn 时严格只匹配同一 turn，绝不命中其它用户回合的同名 tool_call_id（如 call_0）。 */
export function lookupWireToolResult(dataDir: string, convId: string, callId: string, turn = ''): WireToolRecord | null {
  if (!callId || !dataDir || !convId) return null
  try {
    const { st } = stateFor(dataDir, convId)
    return st.tools.get(turn ? `${turn}\u0000${callId}` : callId) || null
  } catch {
    return null
  }
}

export function readWireEvents(dataDir: string, convId: string, limit = 200): Record<string, any>[] {
  const path = wireLogPath(dataDir, convId)
  try {
    if (!existsSync(path)) return []
    const tail = readTailText(path, TAIL_REBUILD_BYTES)
    const out: Record<string, any>[] = []
    for (const ln of tail.text.split('\n')) {
      if (!ln.trim()) continue
      try { out.push(JSON.parse(ln)) } catch { /* 忽略半行 */ }
    }
    return out.slice(-Math.max(1, Math.min(5000, limit)))
  } catch {
    return []
  }
}

export function _resetWireForTest(): void {
  STATES.clear()
}
