// MiniSkydive S2 慢规划器专属工具：recall_history（回放区间文本 + 均匀抽样历史原图）与受控 run_bash。
// 逐条对照官方 history_store.py（parse_recall_directive / recall_window / HistoryRecallResult.format_text）
// 与 bash_tool.py（normalize_bash_command / check_bash_safety / run_safe_bash / format_text）实现。

import fs from 'node:fs'
import { spawn } from 'node:child_process'

export interface CuRecallFrameMeta {
  seq: number
  ts: number
  width: number
  height: number
  filePath: string
}

export interface CuArchiveEntry {
  ts: number
  text: string
  frames: CuRecallFrameMeta[]
}

export interface CuRecallDirective {
  start: string | null
  end: string | null
  lastSeconds: number | null
  lastEntries?: number | null
  keyword: string
  rangeKind: 'entries' | 'seq' | null
  rangeStart: number | null
  rangeEnd: number | null
}

export interface CuRecallResult {
  text: string
  frames: CuRecallFrameMeta[]
  totalMatchedLines: number
  totalMatchedFrames: number
  rangeDesc: string
}

const TIME_ONLY_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
const FULL_DT_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(?::\d{2})?$/
const INT_RANGE_RE = /^(\d+)\s*(?:-|\.\.|:)\s*(\d+)$/

function shellSplit(rest: string): string[] {
  const out: string[] = []
  const s = String(rest || '')
  let cur = ''
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (quote) {
      if (ch === quote) quote = ''
      else if (ch === '\\' && quote === '"' && i + 1 < s.length) { cur += s[++i]! }
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = '' }
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

function parseRelativeSeconds(tok: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|秒|m|min|mins|minute|minutes|分钟|h|hr|hour|hours|小时)?$/i.exec(String(tok || '').trim())
  if (!m) return null
  const v = Number(m[1])
  const u = (m[2] || 's').toLowerCase()
  if (u.startsWith('m') || u === '分' || u === '分钟') return v * 60
  if (u === 'h' || u.startsWith('hr') || u === 'hour' || u === 'hours' || u === '小时') return v * 3600
  return v
}

/** 支持官方全部召回形式 + 兼容旧 `recall_history last 20`（裸整数=最近 20 条记录）与 `recall_history kw 词` */
export function parseCuRecallDirective(plan: string): CuRecallDirective | null {
  const text = String(plan || '').trim()
  if (!text) return null
  const firstLine = text.split('\n')[0]!.trim()
  const m = /^(?:recall_history|search_history)\b(.*)$/i.exec(firstLine)
  if (!m) return null
  const rest = m[1]!.trim()
  const base: CuRecallDirective = { start: null, end: null, lastSeconds: null, keyword: '', rangeKind: null, rangeStart: null, rangeEnd: null }
  if (!rest) return { ...base, lastSeconds: 300 }

  const tokens = shellSplit(rest)
  if (!tokens.length) return { ...base, lastSeconds: 300 }

  const t0 = tokens[0]!.toLowerCase()
  if (['turn', 'turns', 'entry', 'entries', 'step', 'steps', 'seq', 'frames'].includes(t0) && tokens.length >= 2) {
    const rk = ['seq', 'frames'].includes(t0) ? 'seq' : 'entries'
    const rm = INT_RANGE_RE.exec(tokens[1]!)
    if (rm) {
      const a = Number(rm[1]), b = Number(rm[2])
      return { ...base, rangeKind: rk, rangeStart: Math.min(a, b), rangeEnd: Math.max(a, b), keyword: tokens.slice(2).join(' ').trim() }
    }
    if (/^\d+$/.test(tokens[1]!)) {
      const a = Number(tokens[1])
      let ni = 2
      if (ni < tokens.length && ['to', '~', '-', '..'].includes(tokens[ni]!.toLowerCase())) ni++
      if (ni < tokens.length && /^\d+$/.test(tokens[ni]!)) {
        const b = Number(tokens[ni])
        return { ...base, rangeKind: rk, rangeStart: Math.min(a, b), rangeEnd: Math.max(a, b), keyword: tokens.slice(ni + 1).join(' ').trim() }
      }
      return { ...base, rangeKind: rk, rangeStart: a, rangeEnd: a, keyword: tokens.slice(2).join(' ').trim() }
    }
  }

  if (t0 === 'kw' || t0 === 'keyword') {
    return { ...base, keyword: tokens.slice(1).join(' ').trim() }
  }

  const expanded: string[] = []
  for (const tok of tokens) {
    if (tok.includes('..') && !tok.startsWith('..')) {
      const [a, b] = tok.split('..', 2)
      if (a && b && TIME_ONLY_RE.test(a) && TIME_ONLY_RE.test(b)) { expanded.push(a, b); continue }
    }
    if (tok.includes('-') && !/^\d{4}-\d{2}-\d{2}/.test(tok)) {
      const [a, b] = tok.split('-', 2)
      if (a && b && TIME_ONLY_RE.test(a) && TIME_ONLY_RE.test(b)) { expanded.push(a, b); continue }
    }
    expanded.push(tok)
  }
  const cleaned: string[] = []
  for (let i = 0; i < expanded.length; i++) {
    const tok = expanded[i]!
    if (/^\d{4}-\d{2}-\d{2}$/.test(tok) && i + 1 < expanded.length && TIME_ONLY_RE.test(expanded[i + 1]!)) {
      cleaned.push(`${tok} ${expanded[i + 1]!}`); i++; continue
    }
    if (['to', '~', '->', '—', '–'].includes(tok.toLowerCase()) && cleaned.length) continue
    cleaned.push(tok)
  }

  if (cleaned[0]?.toLowerCase() === 'last' && cleaned.length >= 2) {
    // 官方 last 5m/120s；裸整数 last 20 兼容为最近 20 条记录
    const rawNum = /^(\d+)$/.exec(cleaned[1]!)
    if (rawNum) return { ...base, lastEntries: Math.min(200, Math.max(1, Number(rawNum[1]))) }
    const secs = parseRelativeSeconds(cleaned[1]!)
    if (secs !== null) return { ...base, lastSeconds: secs, keyword: cleaned.slice(2).join(' ').trim() }
    if (cleaned.length >= 3) {
      const secs2 = parseRelativeSeconds(cleaned[1]! + cleaned[2]!)
      if (secs2 !== null) return { ...base, lastSeconds: secs2, keyword: cleaned.slice(3).join(' ').trim() }
    }
  }

  const isTs = (s: string) => FULL_DT_RE.test(s) || DATE_ONLY_RE.test(s) || TIME_ONLY_RE.test(s)
  if (cleaned[0] && isTs(cleaned[0])) {
    const start = cleaned[0]
    if (cleaned.length >= 2 && isTs(cleaned[1]!)) {
      return { ...base, start, end: cleaned[1]!, keyword: cleaned.slice(2).join(' ').trim() }
    }
    return { ...base, start, end: DATE_ONLY_RE.test(start) ? start : null, keyword: cleaned.slice(1).join(' ').trim() }
  }

  if (cleaned[0]) {
    const secs = parseRelativeSeconds(cleaned[0])
    if (secs !== null) return { ...base, lastSeconds: secs, keyword: cleaned.slice(1).join(' ').trim() }
  }

  return { ...base, keyword: cleaned.join(' ').trim() }
}

function tsStrOf(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function parseBoundaryMs(s: string, dayStartMs: number, isEnd: boolean): number {
  const p = s.trim().replace('T', ' ')
  const dp = p.split(' ')
  if (dp.length === 2 && /^\d{4}-/.test(dp[0]!)) {
    const t = Date.parse(`${dp[0]}T${dp[1]!.length === 5 ? dp[1] + ':00' : dp[1]}`)
    return Number.isFinite(t) ? t : dayStartMs
  }
  if (dp.length === 1 && DATE_ONLY_RE.test(dp[0]!)) {
    const t = Date.parse(`${dp[0]!}T00:00:00`)
    return Number.isFinite(t) ? t + (isEnd ? 86399999 : 0) : dayStartMs
  }
  if (TIME_ONLY_RE.test(p)) {
    const parts = p.split(':').map(Number)
    return dayStartMs + (parts[0]! * 3600 + parts[1]! * 60 + (parts[2] || 0)) * 1000
  }
  return dayStartMs
}

export function sampleCuFramesEvenly(frames: CuRecallFrameMeta[], maxItems: number): CuRecallFrameMeta[] {
  if (maxItems <= 0) return []
  if (frames.length <= maxItems) return frames.slice()
  if (maxItems === 1) return [frames[frames.length - 1]!]
  const out: CuRecallFrameMeta[] = []
  const step = (frames.length - 1) / (maxItems - 1)
  const seen = new Set<number>()
  for (let i = 0; i < maxItems; i++) {
    const idx = Math.round(i * step)
    if (!seen.has(idx)) { seen.add(idx); out.push(frames[idx]!) }
  }
  return out
}

export function recallCuArchive(entries: CuArchiveEntry[], req: CuRecallDirective, maxLines = 80, maxImages = 4): CuRecallResult {
  const now = Date.now()
  const nowDate = new Date(now)
  const dayStartMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime()

  let matched: CuArchiveEntry[]
  let rangeDesc = ''
  if (req.rangeKind === 'entries' && req.rangeStart != null && req.rangeEnd != null) {
    const lo = Math.max(1, req.rangeStart)
    const hi = Math.min(entries.length, req.rangeEnd)
    matched = hi >= lo ? entries.slice(lo - 1, hi) : []
    rangeDesc = `entries #${lo}..#${hi}`
  } else if (req.rangeKind === 'seq' && req.rangeStart != null && req.rangeEnd != null) {
    matched = entries.filter((e) => e.frames.some((f) => f.seq >= req.rangeStart! && f.seq <= req.rangeEnd!))
    rangeDesc = `seq ${req.rangeStart}..${req.rangeEnd}`
  } else if (req.lastEntries != null) {
    matched = entries.slice(-Math.max(1, req.lastEntries))
    rangeDesc = `last ${req.lastEntries} entries`
  } else if (req.lastSeconds != null) {
    matched = entries.filter((e) => e.ts >= now - req.lastSeconds! * 1000)
    rangeDesc = `last ${req.lastSeconds}s`
  } else if (req.start) {
    const lo = parseBoundaryMs(req.start, dayStartMs, false)
    const hi = req.end ? parseBoundaryMs(req.end, dayStartMs, true) : (TIME_ONLY_RE.test(req.start) ? dayStartMs + 86399999 : lo)
    matched = entries.filter((e) => e.ts >= lo && e.ts <= hi)
    rangeDesc = `${req.start}..${req.end || ''}`.trim()
  } else {
    matched = entries.slice()
    rangeDesc = 'keyword search'
  }

  if (req.keyword) {
    const kw = req.keyword.toLowerCase()
    matched = matched.filter((e) => e.text.toLowerCase().includes(kw))
  }

  const totalMatchedFrames = matched.reduce((n, e) => n + e.frames.length, 0)
  const allFrames: CuRecallFrameMeta[] = []
  const seenPath = new Set<string>()
  for (const e of matched) {
    for (const f of e.frames) {
      if (seenPath.has(f.filePath)) continue
      seenPath.add(f.filePath)
      allFrames.push(f)
    }
  }
  const sampled = sampleCuFramesEvenly(allFrames, maxImages).map((f) => {
    const fr = { ...f }
    return fr
  })

  const lines = matched.slice(-maxLines).map((e) => `[${tsStrOf(e.ts)}] ${e.text.replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, '')}`)
  const head = `[HISTORY_RECALL_RESULT] ARCHIVED RECALL (${rangeDesc}${req.keyword ? ` kw="${req.keyword}"` : ''}) | matched_entries=${matched.length} | matched_lines=${lines.length} | attached_screenshots=${sampled.length}/${totalMatchedFrames}`
  const frameLine = sampled.length
    ? `\nAttached historical keyframes (chronological, NOT current live screen — re-ground on latest live frame before acting): ${sampled.map((f) => `seq=${f.seq}@${tsStrOf(f.ts)}(${f.width}x${f.height})`).join(', ')}`
    : ''
  let body = head + '\n' + (lines.length ? lines.join('\n') : '(no matching archived history lines in requested window)')
  if (body.length > 5000) body = body.slice(0, 4980) + '\n... (recall text truncated)'
  body += frameLine
  return { text: body, frames: sampled, totalMatchedLines: lines.length, totalMatchedFrames, rangeDesc }
}

export function cuRecallFrameDataUrl(meta: CuRecallFrameMeta): string | null {
  try {
    const buf = fs.readFileSync(meta.filePath)
    return `data:image/jpeg;base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

// —— run_bash（对齐官方 bash_tool.py 危险命令护栏、cmd 包装剥离、编码回退与 6000 字输出上限） ——

const DANGEROUS_PATTERNS: Array<[RegExp, string]> = [
  [/\brm\s+-[^\s]*r[^\s]*\s+(?:\/\s*$|\/\*|\~?\/?\s*$|~\/\*\*|\$HOME\b)/i, 'destructive recursive delete on root/home'],
  [/\b(?:mkfs|diskutil\s+erase|dd\s+if=.*of=\/dev\/)/i, 'disk formatting / raw device overwrite'],
  [/\b(?:shutdown|reboot|halt|poweroff)\b/i, 'system power command'],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, 'fork bomb'],
]

const WIN_SEG = '[^\\n;&|]*'
const WIN_TARGET = '[\\s"\']?(?:[a-z]:[\\\\/]?(?:users(?:[\\\\/][^\\\\/\\s"\'*;&|]+)?[\\\\/]?)?|~[\\\\/]?|\\$(?:env:)?(?:userprofile|home)[\\\\/]?|%(?:userprofile|homedrive|systemdrive)%[\\\\/]?)(?=[\\s"\'*;&|)}]|$)'
const WIN_START = '(?:^|[;&|({]\\s*)'
const WINDOWS_DANGEROUS: Array<[RegExp, string]> = [
  [new RegExp(WIN_START + '(?:rd|rmdir)\\b(?=' + WIN_SEG + '/s\\b)(?=' + WIN_SEG + WIN_TARGET + ')', 'i'), 'recursive delete on a drive root / user profile'],
  [new RegExp(WIN_START + '(?:del|erase)\\b(?=' + WIN_SEG + '/s\\b)(?=' + WIN_SEG + WIN_TARGET + ')', 'i'), 'recursive delete on a drive root / user profile'],
  [new RegExp(WIN_START + 'format(?:\\.com)?\\s+(?:/\\S+\\s+)*[a-z]:', 'i'), 'disk formatting'],
  [new RegExp(WIN_START + '(?:remove-item|ri|rm|rmdir|rd|del|erase)\\b(?=' + WIN_SEG + '\\s-r[a-z]*\\b)(?=' + WIN_SEG + WIN_TARGET + ')', 'i'), 'recursive delete on a drive root / user profile'],
]

const CMD_WRAPPER_RE = /^cmd(?:\.exe)?\s+(?:(?:\/[a-z0-9]+)\s+)*\/[ck]\s+/i

export function normalizeCuBashCommand(command: string, platform = process.platform): string {
  let cmd = String(command || '').trim()
  if (platform !== 'win32') return cmd
  const original = cmd
  while (cmd) {
    const m = CMD_WRAPPER_RE.exec(cmd)
    if (!m) break
    let rest = cmd.slice(m[0].length).trim()
    if (rest.length >= 2 && rest.startsWith('"') && rest.endsWith('"') && !rest.slice(1, -1).includes('"')) rest = rest.slice(1, -1).trim()
    cmd = rest
  }
  return cmd || original
}

// S2 run_bash 仅限只读检查与文件/脚本处理，禁止借 shell 绕开 GUI 原语去启动程序、激活窗口或模拟键鼠
// （实测 S2 会用 start/AppActivate/wmic 盲试十几条命令甚至卡 34s 超时，导致任务完不成）
const SHELL_GUI_AUTOMATION_PATTERNS: Array<[RegExp, string]> = [
  [/(?:^|[|&;]\s*)start(?:\.exe)?\s/i, 'launching programs via shell `start` is forbidden — use open_app GUI command'],
  [/\bStart-Process\b/i, 'Start-Process is forbidden — use open_app GUI command'],
  [/\bAppActivate\b|\bWScript\.Shell\b/i, 'shell window activation via COM is forbidden — use open_app or window GUI command'],
  [/\bSetForegroundWindow\b|\bShowWindow\b|\bSetCursorPos\b/i, 'raw Win32 foreground/cursor calls via shell are forbidden — use GUI commands'],
  [/\bSendKeys\b/i, 'SendKeys via shell is forbidden — use type/press GUI commands'],
  [/\brundll32(?:\.exe)?\b/i, 'rundll32 via run_bash is forbidden — use GUI commands'],
]

export function checkCuShellGuiAutomation(command: string): string | null {
  for (const [re, reason] of SHELL_GUI_AUTOMATION_PATTERNS) if (re.test(command)) return reason
  return null
}

export function checkCuBashSafety(command: string, platform = process.platform): string | null {
  for (const [re, reason] of DANGEROUS_PATTERNS) if (re.test(command)) return reason
  if (platform === 'win32') {
    const views = [command, command.replace(/["'`]/g, ';')]
    for (const v of views) for (const [re, reason] of WINDOWS_DANGEROUS) if (re.test(v)) return reason
  }
  return null
}

export function parseCuBashDirective(plan: string): string | null {
  const text = String(plan || '').trim()
  if (!text) return null
  const m = /^(?:run_bash|bash)\s+([\s\S]+)$/i.exec(text)
  if (!m) return null
  let cmd = m[1]!.trim()
  if (!cmd.includes('\n') && cmd.length >= 2 && ((cmd.startsWith('"') && cmd.endsWith('"')) || (cmd.startsWith("'") && cmd.endsWith("'")))) {
    const inner = cmd.slice(1, -1)
    if (!inner.includes(cmd[0]!)) cmd = inner
  }
  cmd = normalizeCuBashCommand(cmd).trim()
  return cmd || null
}

function decodeCuOutput(buf: Buffer): string {
  if (!buf.length) return ''
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf) } catch { /* 尝试 GBK */ }
  try { return new TextDecoder('gbk').decode(buf) } catch { /* 回退 utf-8 replace */ }
  return buf.toString('utf8')
}

export interface CuBashResult {
  command: string
  exitCode: number
  stdout: string
  stderr: string
  elapsedMs: number
  timedOut: boolean
  blocked: boolean
  blockReason: string
  formatText: (maxChars?: number) => string
}

export async function runCuSafeBash(command: string, cwd: string, timeoutSec = 30, maxOutputChars = 6000): Promise<CuBashResult> {
  const t0 = Date.now()
  const cmd = normalizeCuBashCommand(command)
  const reason = checkCuBashSafety(cmd) || checkCuShellGuiAutomation(cmd)
  const build = (partial: Omit<CuBashResult, 'formatText'>): CuBashResult => ({
    ...partial,
    formatText(maxChars = 6000) {
      if (partial.blocked) {
        return `$ ${partial.command}\n[BLOCKED by safety guardrail: ${partial.blockReason}]\nAsk the user for explicit confirmation or choose a safe alternative.`
      }
      const status = partial.timedOut ? 'TIMEOUT' : `exit_code=${partial.exitCode}`
      const parts = [`$ ${partial.command}\n[${status} | ${Math.round(partial.elapsedMs)}ms]`]
      if (partial.stdout.trim()) parts.push('STDOUT:\n' + partial.stdout.trim())
      if (partial.stderr.trim()) parts.push('STDERR:\n' + partial.stderr.trim())
      if (!partial.stdout.trim() && !partial.stderr.trim()) parts.push('(no output)')
      let joined = parts.join('\n')
      if (joined.length > maxChars) joined = joined.slice(0, Math.max(0, maxChars - 40)) + '\n... (output truncated)'
      return joined
    },
  })

  if (reason) {
    return build({ command: cmd, exitCode: -1, stdout: '', stderr: reason, elapsedMs: Date.now() - t0, timedOut: false, blocked: true, blockReason: reason })
  }

  return await new Promise<CuBashResult>((resolve) => {
    let child
    try {
      child = spawn(cmd, { shell: true, cwd: cwd || undefined, windowsHide: true })
    } catch (e: any) {
      resolve(build({ command: cmd, exitCode: -1, stdout: '', stderr: String(e?.message || e), elapsedMs: Date.now() - t0, timedOut: false, blocked: false, blockReason: '' }))
      return
    }
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outLen = 0, errLen = 0
    let done = false
    const finish = (code: number, timedOut: boolean, extraErr = '') => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(build({
        command: cmd, exitCode: code,
        stdout: decodeCuOutput(Buffer.concat(outChunks)).slice(0, maxOutputChars * 2),
        stderr: (decodeCuOutput(Buffer.concat(errChunks)) + (extraErr ? `\n${extraErr}` : '')).slice(0, maxOutputChars * 2),
        elapsedMs: Date.now() - t0, timedOut, blocked: false, blockReason: '',
      }))
    }
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        } else {
          child.kill('SIGKILL')
        }
      } catch { /* 忽略 */ }
      finish(-1, true, `Command timed out after ${timeoutSec.toFixed(1)}s`)
    }, Math.max(1, timeoutSec) * 1000)

    child.stdout?.on('data', (d: Buffer) => { if (outLen < maxOutputChars * 4) { outChunks.push(d); outLen += d.length } })
    child.stderr?.on('data', (d: Buffer) => { if (errLen < maxOutputChars * 4) { errChunks.push(d); errLen += d.length } })
    child.on('error', (e) => finish(-1, false, String(e?.message || e)))
    child.on('close', (code) => finish(code ?? 0, false))
  })
}
