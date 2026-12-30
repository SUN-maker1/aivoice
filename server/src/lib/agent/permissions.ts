// 权限判定与命令风险分级（对齐 ios/permissions.py）。纯逻辑，不碰路由/SSE。
import { createHash } from 'node:crypto'

/* 授权刻度（唯一一套，对齐 Claude Code 的 5 个循环档位）：
   plan → default → acceptEdits → auto → bypass，从最严到最松。
   Claude Code 还有第 6 档 dontAsk（只允许预批准工具、永不进循环），那是 CI 场景专用，
   桌面单用户用不上，不做。
   每一档在「写文件」和「命令」两个维度上都必须有真实差异，否则就是「选了没功能」——
   判定逻辑集中在 needConfirmWrite / needConfirmCommand 两个函数里，便于逐档验证。 */
export const MODES = ['plan', 'default', 'acceptEdits', 'auto', 'bypass'] as const
export type PermMode = typeof MODES[number]

const ALIAS: Record<string, PermMode> = {
  ask: 'default', always_ask: 'default', manual: 'default',
  acceptedits: 'acceptEdits', accept_edits: 'acceptEdits', edits: 'acceptEdits',
  ask_when_needed: 'auto', yolo: 'auto',
  never_ask: 'bypass', auto_all: 'bypass', full: 'bypass', fullaccess: 'bypass',
  bypasspermissions: 'bypass', bypass_permissions: 'bypass',
}

const RO_CMD_RE = /^\s*(?:ls|dir|pwd|echo|whoami|uname|date|which|where|head|tail|wc|stat|tree|cat|type|more|less|rg|grep|find|git\s+(?:status|log|diff|show|branch|remote|rev-parse|blame)|python(?:\w*)\s+(?:--version|-V)|node\s+(?:--version|-v)|npm\s+(?:--version|-v)|(?:make|cmake|gcc|g\+\+|clang)\s+--version|ver|cmd\s\/c\s+(?:dir|ver))\b/i
const DANGEROUS_CMD_RE = /(?:\brm\s+-rf?\b|\bdel\s+\/[sfq]\b|\brd\s+\/s\s+\/q\b|\bformat\s+[a-z]:|\bshutdown\b|\breboot\b|\bStop-Computer\b|\bRestart-Computer\b|\bFormat-Volume\b|Remove-Item\s+.*-Recurse|\bgit\s+push\s+.*--force|\bgit\s+reset\s+--hard\b|\bdd\s+if=|\bmkfs\b)/i
const SENSITIVE_PATH_RE = /(?:^|[\s\\/'\"=])(?:\.env(?:\.[^\\/]+)?|\.npmrc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|\.ssh[\\/]|\.aws[\\/]|credentials\.json|config\.json|secrets?\.(?:json|ya?ml)|[\w./-]+\.pem|[\w./-]+\.pfx)(?:$|[\s\\/'\"])/i

const sessionApproved = new Map<string, Set<string>>()
let loader: (() => Record<string, any>) | null = null
let writeTools = new Set<string>()

export function configure(load: () => Record<string, any>, writes: string[]): void {
  loader = load
  writeTools = new Set(writes)
}

export function commandRisk(command: string, kind = ''): { level: string; reason: string } {
  const cmd = String(command || '')
  if (SENSITIVE_PATH_RE.test(cmd)) return { level: 'sensitive', reason: '命令涉及密钥/凭据文件' }
  if (DANGEROUS_CMD_RE.test(cmd)) return { level: 'dangerous', reason: '命令具有破坏性' }
  if (['cmd', 'powershell', 'bash', 'sh'].includes(String(kind || '').toLowerCase())) {
    if (RO_CMD_RE.test(cmd) && !/[><|&;`$]/.test(cmd)) return { level: 'readonly', reason: '静态判定为只读命令' }
  }
  return { level: 'normal', reason: '' }
}

export function permMode(cfg?: Record<string, any> | null): PermMode {
  try {
    const raw = String((cfg ?? (loader ? loader() : {}))?.perm_mode || 'default').trim().toLowerCase()
    const mapped = ALIAS[raw] || raw
    return (MODES as readonly string[]).includes(mapped) ? (mapped as PermMode) : 'default'
  } catch {
    return 'default'
  }
}

export function allows(cfg: Record<string, any>, name: string): { ok: boolean; reason: string } {
  const m = permMode(cfg)
  if (m === 'plan' && writeTools.has(name)) {
    return { ok: false, reason: `当前是计划模式，只允许只读工具；${name} 被拦下。先 ws_plan(approve) 批准计划再动手。` }
  }
  return { ok: true, reason: '' }
}

/* ================= 确认闸门的唯一判定来源 =================
   这两张表就是「五档到底差在哪」的可执行定义。改档位行为只改这里，
   chat.ts 只负责调用，不再各自写一遍 if。
   写文件：plan 在 allows() 就被拦掉，走不到这里，所以表里从 default 起。 */
export function needConfirmWrite(mode: PermMode): boolean {
  return mode === 'default' || mode === 'plan'
}

/** 命令按风险分级（commandRisk 的 level）：
 *  readonly 只读 / normal 普通 / dangerous 破坏性 / sensitive 碰密钥凭据。
 *  acceptEdits 只放只读命令——它承诺的是「文件编辑自动」，不是「命令随便跑」。 */
export function needConfirmCommand(mode: PermMode, risk: string): boolean {
  if (mode === 'bypass') return false
  if (mode === 'auto') return risk === 'dangerous' || risk === 'sensitive'
  if (mode === 'acceptEdits') return risk !== 'readonly'
  return true // plan / default
}

export function approveSessionTool(convId: string, tool: string, sig = ''): void {
  const key = String(convId || '').slice(0, 64)
  if (!sessionApproved.has(key)) sessionApproved.set(key, new Set())
  const set = sessionApproved.get(key)!
  set.add(tool)
  if (sig) set.add(`${tool}:${sig}`)
}
export function isSessionApproved(convId: string, tool: string, sig = ''): boolean {
  const got = sessionApproved.get(String(convId || '').slice(0, 64)) || new Set()
  return got.has(tool) || (!!sig && got.has(`${tool}:${sig}`))
}

export function commandSig(command: string): string {
  let s = String(command || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 200)
  s = s.replace(/[0-9]+/g, '#')
  return createHash('md5').update(s, 'utf8').digest('hex').slice(0, 12)
}
