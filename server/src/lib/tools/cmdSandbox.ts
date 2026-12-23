// Windows 用户态命令沙箱（对齐 Codex workspace-write 的可落地子集）：
//   1. 默认擦除子进程环境变量里的 API Key / Token / Secret，防止命令行或第三方脚本顺手读走凭据。
//   2. 拦截修改系统目录、注册表/服务/执行策略，以及重定向/删除/移动出工作区边界的路径。
//   3. 允许调用装在系统目录里的命令行工具（如 C:\Program Files\LLVM\bin\llvm-objdump.exe），
//      前提是工具完整路径（可带引号）放在命令最前面——只读执行放行，写入/系统修改照拦。
// 说明：Windows 没有 Linux seccomp/Seatbelt；内核级网络/文件系统隔离需 WSL2 或原生驱动。
import { isAbsolute, relative, resolve } from 'node:path'

const SECRET_ENV_RE = /(?:API[_-]?KEY|AUTH[_-]?TOKEN|ACCESS[_-]?TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE[_-]?KEY|COOKIE|SESSION[_-]?KEY)/i
const SECRET_ENV_EXACT = new Set([
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN', 'GH_TOKEN', 'GITLAB_TOKEN', 'NPM_TOKEN', 'NODE_AUTH_TOKEN',
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'MOONSHOT_API_KEY', 'DEEPSEEK_API_KEY',
])

export function scrubEnv(env: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(env || {})) {
    if (SECRET_ENV_RE.test(k) || SECRET_ENV_EXACT.has(k.toUpperCase())) continue
    out[k] = v
  }
  return out
}

// 敏感凭据目录：无论读写都拦
const CRED_PATH_RE = /(?:~[\\/]\.(?:ssh|aws|kube|gnupg)|\/etc\/|\/root\/|\/system\/)/i
const SYSTEM_PATH_RE = /(?:[a-z]:[\\/](?:windows|program files|programdata)|%windir%|%systemroot%|\$env:windir)/i
// 命令开头是系统目录里的可执行文件（可带引号、可带 & 调用符）：只剥掉这一段程序路径，剩余参数照常过检查
const SYS_TOOL_HEAD_RE = /^\s*(?:&\s*)?["']?(?:[a-z]:[\\/](?:program files(?: \(x86\))?|windows)|%programfiles(?: \(x86\))?%|%windir%|%systemroot%)[^"'<>|;&]*\.(?:exe|cmd|bat|com)["']?(?=\s|$)/i
const SYSTEM_MUTATION_RE = /\b(?:reg\s+(?:delete|add)|bcdedit|sc\s+(?:delete|stop|config)|net\s+stop|netsh\b|set-executionpolicy|takeown\b|icacls\b|stop-process\b|taskkill\b[^|;&]*\/im\b|shutdown\b|restart-computer|stop-computer)\b/i
const WRITE_VERB_RE = /(?:>>?|\bOut-File\b|\bSet-Content\b|\bAdd-Content\b|\bNew-Item\b|\bcopy\b|\bxcopy\b|\brobocopy\b|\bmove\b|\bdel\b|\brd\b|\brmdir\b|\brm\b|\bRemove-Item\b|\bmkdir\b|\bmd\b)/i

function isInsideWorkspace(target: string, wsRoot: string): boolean {
  const rel = relative(resolve(wsRoot), resolve(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 提取命令里疑似写入/删除目标的绝对路径与 .. 路径，检查是否越出工作区。 */
export function checkCommandSandbox(command: string, _kind: string, wsPath: string, opts?: { allowOutsideWrite?: boolean }): { ok: boolean; reason?: string } {
  const cmd = String(command || '')
  if (SYSTEM_MUTATION_RE.test(cmd)) {
    return { ok: false, reason: '沙箱拦截：不允许修改注册表、系统服务、执行策略或终止系统进程（如确需执行，请让用户手动操作）。' }
  }
  if (CRED_PATH_RE.test(cmd)) {
    return { ok: false, reason: '沙箱拦截：命令涉及敏感凭据目录（.ssh/.aws/.kube/.gnupg 等）。' }
  }
  // 允许直接执行装在 Program Files / Windows 下的命令行工具（LLVM、Ghidra、VS dumpbin 等）：
  // 剥掉开头的程序路径后，其余参数仍要过系统目录与越界写入检查，
  // 这样 `powershell iwr ... -OutFile C:\Windows\x` 这类把系统路径藏在参数里的写法依然会被拦。
  const head = SYS_TOOL_HEAD_RE.exec(cmd)
  const rest = head ? cmd.slice(head[0].length) : cmd
  if (!head && SYSTEM_PATH_RE.test(cmd)) {
    return { ok: false, reason: '沙箱拦截：命令涉及系统目录（Windows/Program Files/ProgramData）。若只是调用装在其中的命令行工具，请把工具完整路径加引号放在命令最前面直接执行（不要套 powershell/cmd）。' }
  }
  if (SYSTEM_PATH_RE.test(rest)) {
    return { ok: false, reason: '沙箱拦截：命令涉及系统目录（Windows/Program Files/ProgramData）。' }
  }
  // >nul、2>&1、>&2、>/dev/null 只是丢弃/合并输出流，不是写文件；先剥掉再判断写动词，
  // 否则 `if exist C:\toolchain\... >nul` 会把工具链路径误判成越界写入目标。
  const normalized = rest
    .replace(/\b[12]?>&[12]\b/g, ' ')
    .replace(/(?:[12]?>\s*(?:nul|\/dev\/null))/gi, ' ')
  if (!WRITE_VERB_RE.test(normalized)) return { ok: true }
  if (opts?.allowOutsideWrite) return { ok: true }

  // 匹配 Windows 盘符路径、~ 家目录、以 / 开头的类 Unix 路径，以及 .. 段
  const candidates = normalized.match(/[a-z]:[\\/][^\s"'<>|;&]+|~[\\/][^\s"'<>|;&]+|(?:^|[\s"'=])(?:\.{2}[\\/])[^\s"'<>|;&]+/gi) || []
  for (const raw of candidates) {
    const token = raw.replace(/^[\s"'=]+/, '').replace(/[),;]+$/, '')
    const expanded = token.startsWith('~') ? token.replace(/^~/, process.env.USERPROFILE || '') : token
    if (!isInsideWorkspace(expanded, wsPath)) {
      return { ok: false, reason: `沙箱拦截：写入/删除目标「${token}」超出当前工作区（${wsPath}）。` }
    }
  }
  return { ok: true }
}
