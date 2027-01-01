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

// 普通 RO 命令快路径：命中即免确认（acceptEdits 及以下档）。带管道/重定向仍不算只读。
const RO_CMD_RE = /^\s*(?:ls|dir|pwd|echo|whoami|uname|date|which|where|head|tail|wc|stat|tree|cat|type|more|less|rg|grep|findstr|select-string|get-childitem|gci|tasklist|ipconfig|find|git\s+(?:status|log|diff|show|branch|remote|rev-parse|blame)|python(?:\w*)\s+(?:--version|-V)|node\s+(?:--version|-v)|npm\s+(?:--version|-v|ls|list|view)|(?:make|cmake|gcc|g\+\+|clang)\s+--version|pip(?:3)?\s+(?:list|show|freeze)|ver|cmd\s\/c\s+(?:dir|ver))\b/i
const DANGEROUS_CMD_RE = /(?:\brm\s+-rf?\b|\bdel\s+\/[sfq]\b|\brd\s+\/s\s+\/q\b|\bformat\s+[a-z]:|\bshutdown\b|\breboot\b|\bStop-Computer\b|\bRestart-Computer\b|\bFormat-Volume\b|Remove-Item\s+.*-Recurse|\bgit\s+push\s+.*--force|\bgit\s+reset\s+--hard\b|\bdd\s+if=|\bmkfs\b)/i
// 网络类命令（Codex 默认断网 / network_proxy 对齐）：下载、安装、推送、远程连接。
// auto 档不再静默放行，走确认闸门；strict 沙箱可整类拒绝；approval_policy.network 可单独覆盖。
const NETWORK_CMD_RE = /(?:\bcurl\b|\bwget\b|\biwr\b|\birm\b|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|DownloadString|DownloadFile|\bbitsadmin\b|\bcertutil\b[^|;&]*-urlcache|\bnc\b|\bncat\b|\btelnet\b|\bssh\b|\bscp\b|\bsftp\b|\bftp\b|\bgit\s+(?:clone|fetch|pull|push|ls-remote|submodule)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|dlx|exec|create)\b|\bnpx\b|\bpip(?:3)?\s+(?:install|download)\b|\bgo\s+get\b|\bcargo\s+(?:install|add|fetch)\b|\bcomposer\s+(?:install|require)\b|\bdotnet\s+(?:add|restore)\b|\bnuget\s+install\b|\bwinget\s+install\b|\bchoco\s+install\b|\bscoop\s+install\b|\bapt(?:-get)?\s+(?:install|update)\b|\bdocker\s+pull\b)/i
// 敏感凭据文件：.env/私钥/凭据类。普通项目的 config.json 不再一刀切当敏感（大量项目用它存非密钥配置，
// 全局命中会让 auto 档反复弹确认）；服务端数据目录的 config.json 由 cmdSandbox.mentionsProtectedDataDir 单独硬拦。
const SENSITIVE_PATH_RE = /(?:^|[\s\\/'\"=])(?:\.env(?:\.[^\\/]+)?|\.npmrc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|\.ssh[\\/]|\.aws[\\/]|credentials\.json|secrets?\.(?:json|ya?ml)|[\w./-]+\.pem|[\w./-]+\.pfx)(?:$|[\s\\/'\"])/i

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
  if (NETWORK_CMD_RE.test(cmd)) return { level: 'network', reason: '命令会访问网络或安装/推送依赖' }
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
 *  readonly 只读 / normal 普通 / network 联网或安装 / dangerous 破坏性 / sensitive 碰密钥凭据。
 *  acceptEdits 只放只读命令——它承诺的是「文件编辑自动」，不是「命令随便跑」。
 *  auto 放普通命令，但 dangerous / sensitive / network 仍弹确认卡（对齐 Codex 默认断网需显式授权）。 */
export function needConfirmCommand(mode: PermMode, risk: string): boolean {
  if (mode === 'bypass') return false
  if (mode === 'auto') return risk === 'dangerous' || risk === 'sensitive' || risk === 'network'
  if (mode === 'acceptEdits') return risk !== 'readonly'
  return true // plan / default
}

/* ================= 细粒度审批策略（对齐 Codex approval_policy=granular） =================
   在五档权限之上按类别单独覆盖：write 写文件 / command 命令 / desktop 桌面操作 / network 联网命令。
   取值：ask=总是弹确认卡，auto=自动放行，deny=直接拒绝（不弹卡）。未配置的类别沿用五档权限判定。 */
export type ApprovalDecision = 'ask' | 'auto' | 'deny'
export interface ApprovalPolicy {
  write?: ApprovalDecision
  command?: ApprovalDecision
  desktop?: ApprovalDecision
  network?: ApprovalDecision
}

export function approvalPolicy(cfg?: Record<string, any> | null): ApprovalPolicy {
  const raw = (cfg || {})?.approval_policy
  if (!raw || typeof raw !== 'object') return {}
  const out: ApprovalPolicy = {}
  for (const k of ['write', 'command', 'desktop', 'network'] as const) {
    const v = String((raw as any)[k] || '').trim().toLowerCase()
    if (v === 'ask' || v === 'auto' || v === 'deny') out[k] = v
  }
  return out
}

/** 自动审查员（对齐 Codex approvals_reviewer=auto_review）：'auto' 时由本地确定性审查器放行低风险操作，其余仍弹卡。 */
export function approvalsReviewer(cfg?: Record<string, any> | null): 'user' | 'auto' {
  return String((cfg || {})?.approvals_reviewer || '').trim().toLowerCase() === 'auto' ? 'auto' : 'user'
}

/** 确认卡/选择卡等待上限（秒）：默认 300s，可通过 cfg.confirm_timeout_sec 调小/调大（30..600）。 */
export function confirmTimeoutMs(cfg?: Record<string, any> | null): number {
  const n = Number((cfg || {})?.confirm_timeout_sec)
  const sec = Number.isFinite(n) && n > 0 ? Math.min(600, Math.max(30, Math.trunc(n))) : 300
  return sec * 1000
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
