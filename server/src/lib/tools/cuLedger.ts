// CU 持续账本（单次任务级、绑定窗口 surface 与软件版本号）：
// 替代纯流水文本做「不随历史折叠丢失的工作记忆」，但绝不永久迷信旧界面：
//  1) 窗口 hwnd 切换 → 清掉属于上一窗口的未决问题，里程碑只留最近语义动作；
//  2) 检测到软件进程版本号变化（后台缓存读取 exe ProductVersion）→ 作废全部已推进记录并明示「版本已变，以最新截图为准」；
//  3) 新用户目标指令到达 → initCuLedgerForTurn 重建账本；「继续」类短追问保留原目标与进度。

import { execFile } from 'node:child_process'

export interface CuLedgerState {
  goal: string
  surfaceKey: string
  surfaceLabel: string
  proc: string
  version: string
  stepsDone: string[]
  lastIssue: string
  invalidatedNote: string
}

const ledgers = new Map<string, CuLedgerState>()
const versionByKey = new Map<string, string>()
const versionInflight = new Set<string>()

export function _resetCuLedgerForTest(): void {
  ledgers.clear()
  versionByKey.clear()
  versionInflight.clear()
}

export function getCachedProcVersion(procOrPid: string | number): string {
  const k = typeof procOrPid === 'number' ? `pid:${procOrPid}` : `proc:${String(procOrPid || '').toLowerCase()}`
  return versionByKey.get(k) || ''
}

export function warmProcVersion(proc: string, pid?: number): void {
  const pn = String(proc || '').replace(/\.exe$/i, '').trim().toLowerCase()
  if (!pn) return
  const key = pid ? `pid:${pid}` : `proc:${pn}`
  if (versionByKey.has(key) || versionInflight.has(key)) return
  if (!pid && versionByKey.has(`proc:${pn}`)) return
  versionInflight.add(key)
  const cmd = pid
    ? `(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).MainModule.FileVersionInfo.ProductVersion`
    : `(Get-Process -Name '${pn.replace(/'/g, '')}' -ErrorAction SilentlyContinue | Select-Object -First 1).MainModule.FileVersionInfo.ProductVersion`
  try {
    execFile('powershell.exe', ['-NoProfile', '-Command', cmd], { timeout: 3000, windowsHide: true }, (err, stdout) => {
      versionInflight.delete(key)
      const v = String(stdout || '').trim().split(/\r?\n/)[0] || ''
      if (!err && v) {
        versionByKey.set(key, v)
        if (pn) versionByKey.set(`proc:${pn}`, v)
      } else {
        versionByKey.set(key, '')
      }
    })
  } catch {
    versionInflight.delete(key)
  }
}

export function initCuLedgerForTurn(convId: string, goal: string): void {
  const cid = String(convId || '')
  if (!cid) return
  const g = String(goal || '').replace(/\s+/g, ' ').trim().slice(0, 120)
  if (!g) return
  const shortFollowUp = /^(继续|接着|好|好的|嗯|ok|是的|对|重试一下|再试一次)$/i.test(g)
  const prev = ledgers.get(cid)
  if (!prev || (g.length >= 4 && !shortFollowUp && prev.goal !== g)) {
    ledgers.set(cid, { goal: g, surfaceKey: '', surfaceLabel: '', proc: '', version: '', stepsDone: [], lastIssue: '', invalidatedNote: '' })
    if (ledgers.size > 200) {
      const k0 = ledgers.keys().next().value
      if (k0) ledgers.delete(k0)
    }
  }
}

function shortStepLabel(args: Record<string, any>): string {
  const a = String(args?.action || '').toLowerCase()
  if (a === 'click') return args?.target ? `点击「${String(args.target).slice(0, 10)}」` : '点击画面'
  if (a === 'type') return args?.enter ? '输入并回车' : '输入文字'
  if (a === 'key') return `按 ${String(args.keys || '').slice(0, 8)}`
  if (a === 'focus_app' || a === 'launch') return `聚焦/打开应用`
  if (a === 'scroll') return '滚动'
  if (a === 'uia') return `控件${args.op === 'set_value' ? '填值' : '操作'}`
  return a || '动作'
}

const MILESTONE_ACTIONS = new Set(['click', 'type', 'key', 'uia', 'focus_app', 'launch', 'scroll', 'drag', 'window', 'activate', 'clipboard'])
const READ_LIKE = new Set(['screenshot', 'tree', 'read_text', 'wait', 'wait_for', 'look', 'apps', 'windows', 'ping', 'vfs', 'find_file'])

export function recordCuLedgerStep(convId: string | undefined, args: Record<string, any>, res: Record<string, any>, stuck = 0): void {
  const cid = String(convId || '').trim()
  if (!cid || !res || typeof res !== 'object') return
  const a = String(args?.action || '').toLowerCase()
  if (!a || a === 'batch' || READ_LIKE.has(a)) return
  let st = ledgers.get(cid)
  if (!st) {
    st = { goal: '', surfaceKey: '', surfaceLabel: '', proc: '', version: '', stepsDone: [], lastIssue: '', invalidatedNote: '' }
    ledgers.set(cid, st)
  }
  const proc = String(res.after_fg_proc || '').replace(/\.exe$/i, '')
  const pid = Number(res.after_fg_pid) || 0
  const hwnd = Number(res.after_fg_hwnd) || Number(res.hwnd) || 0
  const title = String(res.after_fg_title || '').trim() || (/^「([^」]*)」/.exec(String(res.window_line || ''))?.[1] || '').trim()
  if (proc) warmProcVersion(proc, pid || undefined)
  const vNow = proc ? getCachedProcVersion(proc) : ''

  if (proc && (!st.proc || st.proc.toLowerCase() === proc.toLowerCase())) {
    if (st.version && vNow && st.version !== vNow) {
      st.stepsDone = []
      st.lastIssue = ''
      st.invalidatedNote = `【版本已变更】检测到软件版本由 v${st.version} 变为 v${vNow}（可能刚自动更新），此前账本中的界面记录已作废，请完全按最新截图重新核对。`
      st.version = vNow
    } else if (vNow && !st.version) {
      st.version = vNow
    }
    st.proc = proc
  }

  const surfaceKey = hwnd ? `h:${hwnd}` : `t:${title}`
  const lbl = title || proc || (hwnd ? `窗口句柄 ${hwnd}` : '')
  if (surfaceKey && st.surfaceKey && surfaceKey !== st.surfaceKey) {
    st.lastIssue = ''
    if (lbl) st.surfaceLabel = lbl
  } else if (title && st.surfaceLabel && title !== st.surfaceLabel && hwnd) {
    st.surfaceLabel = title
  } else if (lbl && !st.surfaceLabel) {
    st.surfaceLabel = lbl
  }
  if (surfaceKey) st.surfaceKey = surfaceKey

  const ok = res.ok !== false && !res.interrupted
  if (!ok) {
    st.lastIssue = String(res.summary || '上一步未成功').replace(/\s+/g, ' ').slice(0, 45)
  } else if (res.pause_visual) {
    st.lastIssue = '检查点暂停看图（本地文字探针未确认，直接看最新截图判断）'
  } else if (stuck >= 2) {
    st.lastIssue = `同一位置附近已连续点击 ${stuck} 次未推进，请换方法（不要继续盲点该处）`
  } else if (MILESTONE_ACTIONS.has(a)) {
    st.lastIssue = ''
    const label = shortStepLabel(args)
    if (st.stepsDone[st.stepsDone.length - 1] !== label) st.stepsDone.push(label)
    if (st.stepsDone.length > 4) st.stepsDone.shift()
  }
}

export function _setProcVersionForTest(proc: string, version: string): void {
  versionByKey.set(`proc:${String(proc || '').toLowerCase().replace(/\.exe$/i, '')}`, version)
}

export function getCuLedgerForTest(convId: string): CuLedgerState | null {
  return ledgers.get(String(convId || '')) || null
}

export function buildCuLedgerText(convId: string): string {
  const st = ledgers.get(String(convId || ''))
  if (!st) return ''
  const goal = String(st.goal || '').slice(0, 60)
  if (!goal && !st.stepsDone.length) return ''
  const done = st.stepsDone.length ? st.stepsDone.join(' → ') : '刚开始执行'
  const surface = String(st.surfaceLabel || '以最新截图为准').slice(0, 40)
  const ver = st.version ? ` v${st.version.split('.').slice(0, 2).join('.')}` : ''
  let out = `\n【持续账本（随任务保留，不因旧图折叠丢失）】目标：${goal || '当前桌面任务'}｜当前界面：${surface}${ver}｜已推进：${done}`
  if (st.lastIssue) out += `｜未决注意：${st.lastIssue}`
  if (st.invalidatedNote) out += `\n${st.invalidatedNote}`
  return out.slice(0, 520)
}
