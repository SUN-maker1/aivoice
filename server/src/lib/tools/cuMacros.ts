// Computer Use 操作宏：把一串桌面步骤存成命名宏（落盘 <dataDir>/cu-macros.json），
// 支持 {{变量}} 占位符回放与「边操作边录制」，重复流程无需模型逐步推理，零 token 直达。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Cfg = Record<string, any>

export type CuMacro = {
  name: string
  description: string
  steps: Cfg[]
  created_at: number
  updated_at: number
}

const FORBIDDEN_MACRO_ACTIONS = new Set(['macro_run', 'macro_save', 'macro_delete', 'macro_record_start', 'macro_record_stop'])
const STEP_KEYS = new Set([
  'action', 'x', 'y', 'w', 'h', 'to_x', 'to_y', 'delta', 'monitor', 'text', 'keys',
  'path', 'match', 'scope', 'role', 'target', 'op', 'method', 'hwnd', 'steps',
  'button', 'clicks', 'delay', 'ctrl', 'alt', 'shift', 'win', 'annotate', 'compare',
  'image', 'side', 'left', 'right', 'timeout_ms', 'tolerance', 'allow_dangerous',
])

function macroFile(dataDir: string): string {
  if (!dataDir) throw new Error('缺少数据目录，无法保存宏')
  return join(dataDir, 'cu-macros.json')
}

export function sanitizeMacroSteps(raw: any): Cfg[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('宏至少包含 1 个步骤')
  if (raw.length > 30) throw new Error('单个宏最多 30 步')
  return raw.map((s: any, i: number) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(`第 ${i + 1} 步格式无效`)
    const action = String(s.action || '').toLowerCase()
    if (!action) throw new Error(`第 ${i + 1} 步缺少 action`)
    if (FORBIDDEN_MACRO_ACTIONS.has(action)) throw new Error(`宏不允许嵌套 ${action}`)
    const out: Cfg = {}
    for (const [k, v] of Object.entries(s)) {
      if (k.startsWith('__') || k === 'id' || k === 'req_id') continue
      if (STEP_KEYS.has(k) && v !== undefined && v !== null) out[k] = v
    }
    if (out.action === 'screenshot') delete out.path // 临时截图路径不入宏
    return out
  })
}

export function listMacros(dataDir: string): CuMacro[] {
  try {
    const p = macroFile(dataDir)
    if (!existsSync(p)) return []
    const j = JSON.parse(readFileSync(p, 'utf8'))
    return Array.isArray(j?.macros) ? j.macros : []
  } catch {
    return []
  }
}

export function getMacro(dataDir: string, name: string): CuMacro | null {
  const key = String(name || '').trim().toLowerCase()
  return listMacros(dataDir).find((m) => m.name.toLowerCase() === key) || null
}

export function saveMacro(dataDir: string, name: string, steps: Cfg[], description = ''): CuMacro {
  const cleanName = String(name || '').trim().slice(0, 40)
  if (!/^[\w\u4e00-\u9fa5-]{1,40}$/.test(cleanName)) throw new Error('宏名称只能包含中英文、数字、下划线或短横线')
  const cleanSteps = sanitizeMacroSteps(steps)
  const all = listMacros(dataDir)
  const now = Date.now()
  const old = all.find((m) => m.name.toLowerCase() === cleanName.toLowerCase())
  const macro: CuMacro = {
    name: cleanName,
    description: String(description || '').slice(0, 120),
    steps: cleanSteps,
    created_at: old?.created_at || now,
    updated_at: now,
  }
  const next = old ? all.map((m) => (m.name.toLowerCase() === cleanName.toLowerCase() ? macro : m)) : [...all, macro]
  writeFileSync(macroFile(dataDir), JSON.stringify({ macros: next }, null, 2), 'utf8')
  return macro
}

export function deleteMacro(dataDir: string, name: string): boolean {
  const all = listMacros(dataDir)
  const key = String(name || '').trim().toLowerCase()
  const next = all.filter((m) => m.name.toLowerCase() !== key)
  if (next.length === all.length) return false
  writeFileSync(macroFile(dataDir), JSON.stringify({ macros: next }, null, 2), 'utf8')
  return true
}

/** 递归替换字符串里的 {{key}} 占位符；整段恰为 "{{key}}" 且变量是数字时保留数字类型（如坐标） */
export function renderMacroSteps(steps: Cfg[], vars: Cfg = {}): Cfg[] {
  const sub = (v: any): any => {
    if (typeof v === 'string') {
      const exact = /^\{\{\s*([\w-]+)\s*\}\}$/.exec(v)
      const key = exact?.[1]
      if (key && vars[key] !== undefined) return vars[key]
      return v.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (m, k: string) => (vars[k] !== undefined ? String(vars[k]) : m))
    }
    if (Array.isArray(v)) return v.map(sub)
    if (v && typeof v === 'object') {
      const o: Cfg = {}
      for (const [k, val] of Object.entries(v)) o[k] = sub(val)
      return o
    }
    return v
  }
  return sanitizeMacroSteps(steps).map(sub)
}

type Recorder = { name: string; description: string; steps: Cfg[]; startedAt: number }
const recorders = new Map<string, Recorder>()
// 会话级成功写步骤暂存：无需提前 macro_record_start，任务跑通后可直接 macro_save(name) 沉淀为宏
const recentFlows = new Map<string, Cfg[]>()

export function recordRecentFlowStep(dataDir: string, key: string, args: Cfg, result?: Cfg): void {
  if (!dataDir || !key) return
  const action = String(args.action || '').toLowerCase()
  if (!action || action.startsWith('macro_') || action === 'batch' || action === 'screenshot') return
  const step: Cfg = {}
  for (const [k, v] of Object.entries(args)) {
    if (STEP_KEYS.has(k) && v !== undefined && v !== null) step[k] = v
  }
  // 语义化：若动作实际命中了具名控件（目标「xxx」），用 target=控件文字 替代脆弱像素坐标，窗口移动后仍可回放
  const hitName = /目标「([^」]+)」/.exec(String(result?.for_model || ''))?.[1]
  if (hitName && (action === 'click' || action === 'type' || action === 'uia')) {
    delete step.x; delete step.y; delete step.relative; delete step.hwnd
    if (action === 'click') step.target = hitName
  }
  const mapKey = `${dataDir}::${key}`
  const list = recentFlows.get(mapKey) || []
  list.push(step)
  while (list.length > 30) list.shift()
  recentFlows.set(mapKey, list)
}

export function getRecentFlow(dataDir: string, key: string): Cfg[] {
  return recentFlows.get(`${dataDir}::${key}`) || []
}

export function _clearRecentFlowsForTest(): void {
  recentFlows.clear()
}

export function startMacroRecord(dataDir: string, key: string, name: string, description = ''): void {
  const cleanName = String(name || '').trim().slice(0, 40)
  if (!/^[\w\u4e00-\u9fa5-]{1,40}$/.test(cleanName)) throw new Error('宏名称只能包含中英文、数字、下划线或短横线')
  recorders.set(`${dataDir}::${key}`, { name: cleanName, description, steps: [], startedAt: Date.now() })
}

export function recordMacroStep(dataDir: string, key: string, args: Cfg): void {
  const rec = recorders.get(`${dataDir}::${key}`)
  if (!rec) return
  const action = String(args.action || '').toLowerCase()
  if (action.startsWith('macro_')) return
  if (rec.steps.length >= 30) return
  const step: Cfg = {}
  for (const [k, v] of Object.entries(args)) {
    if (STEP_KEYS.has(k) && v !== undefined && v !== null) step[k] = v
  }
  if (step.action === 'screenshot') { delete step.path; delete step.compare }
  rec.steps.push(step)
}

export function stopMacroRecord(dataDir: string, key: string): { name: string; count: number } {
  const mapKey = `${dataDir}::${key}`
  const rec = recorders.get(mapKey)
  if (!rec) throw new Error('当前没有正在录制的宏')
  recorders.delete(mapKey)
  if (!rec.steps.length) throw new Error('录制期间没有执行任何桌面动作，未保存空宏')
  saveMacro(dataDir, rec.name, rec.steps, rec.description || `录制于 ${new Date(rec.startedAt).toLocaleString('zh-CN')}`)
  return { name: rec.name, count: rec.steps.length }
}

export function _clearRecordersForTest(): void {
  recorders.clear()
}
