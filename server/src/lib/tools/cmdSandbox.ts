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
const CRED_PATH_RE = /(?:~[\\/]\.(?:ssh|aws|kube|gnupg)|[\\/]\.ssh[\\/]|[\\/]\.aws[\\/]|[\\/]\.gnupg[\\/]|\/etc\/|\/root\/|\/system\/)/i
const CRED_READ_BLOCK_RE = /(?:^|[\s"'<>|;&\\/='(])(?:\.npmrc\b|\.pypirc\b|id_(?:rsa|dsa|ecdsa|ed25519)\b|credentials\.json\b|\.env(?:\.(?!example\b|sample\b|template\b|dist\b)[a-z0-9_-]+)?(?:$|[\s"'<>|;&\\/]))/i

function envLookup(name: string): string {
  const target = name.toLowerCase()
  for (const k of Object.keys(process.env)) if (k.toLowerCase() === target) return String(process.env[k] ?? '')
  return ''
}

/** 展开 %VAR% 与 $env:VAR（大小写不敏感），避免攻击者用环境变量藏起系统目录或越界路径绕过字符串检查。 */
export function expandSandboxCommand(command: string): string {
  let s = String(command || '')
  s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => envLookup(k) || m)
  s = s.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (m, k) => envLookup(k) || m)
  return s
}

function mentionsProtectedDataDir(command: string, dataDir: string): boolean {
  const dd = String(dataDir || '').trim()
  if (!dd) return false
  const forms = new Set([dd, dd.replace(/\//g, '\\'), dd.replace(/\\/g, '/')].map((x) => x.toLowerCase()))
  const text = command.toLowerCase()
  for (const f of forms) {
    if (!f || !text.includes(f)) continue
    return true
  }
  return false
}
const SYSTEM_PATH_RE = /(?:[a-z]:[\\/](?:windows|program files|programdata)|%windir%|%systemroot%|\$env:windir)/i
// 命令开头是系统目录里的可执行文件（可带引号、可带 & 调用符）：只剥掉这一段程序路径，剩余参数照常过检查
const SYS_TOOL_HEAD_RE = /^\s*(?:&\s*)?["']?(?:[a-z]:[\\/](?:program files(?: \(x86\))?|windows)|%programfiles(?: \(x86\))?%|%windir%|%systemroot%)[^"'<>|;&]*\.(?:exe|cmd|bat|com)["']?(?=\s|$)/i
const SYSTEM_MUTATION_RE = /\b(?:reg\s+(?:delete|add)|bcdedit|sc\s+(?:delete|stop|config)|net\s+stop|netsh\b|set-executionpolicy|takeown\b|icacls\b|stop-process\b|taskkill\b[^|;&]*\/im\b|shutdown\b|restart-computer|stop-computer)\b/i
// 不透明脚本执行/编码载荷（收口绕过：Base64 编码命令与 FromBase64String 无法被静态写检查看见）
const OPAQUE_EXEC_RE = /(?:(?:powershell|pwsh)\b[^|;&]*\s-(?:e|ec|enc|encodedcommand)\b\s+[A-Za-z0-9+/=]{20,}|-encodedcommand\b|FromBase64String\s*\(|\[Convert\]::FromBase64)/i
const WRITE_VERB_RE = /(?:>>?|\bOut-File\b|\bSet-Content\b|\bAdd-Content\b|\bNew-Item\b|\bcopy\b|\bxcopy\b|\brobocopy\b|\bmove\b|\bdel\b|\brd\b|\brmdir\b|\brm\b|\bRemove-Item\b|\bmkdir\b|\bmd\b|\bmklink\b)/i

function isInsideWorkspace(target: string, wsRoot: string): boolean {
  // 相对路径必须相对「工作区根目录 wsRoot」解析，绝不能相对后端进程 process.cwd()（否则 cd 差异决定越界是否被拦）
  const base = resolve(wsRoot)
  const rel = relative(base, resolve(base, target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 提取命令里疑似写入/删除目标的绝对路径与 .. 路径，检查是否越出工作区。 */
export function checkCommandSandbox(command: string, _kind: string, wsPath: string, opts?: { allowOutsideWrite?: boolean; dataDir?: string }): { ok: boolean; reason?: string } {
  const cmd = expandSandboxCommand(String(command || ''))
  if (SYSTEM_MUTATION_RE.test(cmd)) {
    return { ok: false, reason: '沙箱拦截：不允许修改注册表、系统服务、执行策略或终止系统进程（如确需执行，请让用户手动操作）。' }
  }
  if (OPAQUE_EXEC_RE.test(cmd)) {
    return { ok: false, reason: '沙箱拦截：不允许不透明的编码/Base64 脚本载荷（-EncodedCommand / FromBase64String 会绕过静态写检查）。请直接写出明文命令或脚本文件。' }
  }
  if (CRED_PATH_RE.test(cmd) || CRED_READ_BLOCK_RE.test(cmd)) {
    return { ok: false, reason: '沙箱拦截：命令涉及敏感凭据文件/目录（.env/.npmrc/.ssh/.aws/私钥等）。' }
  }
  if (mentionsProtectedDataDir(cmd, String(opts?.dataDir || ''))) {
    return { ok: false, reason: '沙箱拦截：命令涉及服务端数据目录（含明文 API Key 的 config.json、会话数据库与证书），禁止命令行直接读写。' }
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
  if (/\.git[\\/]/i.test(normalized)) {
    return { ok: false, reason: '沙箱拦截：.git/ 为只读目录（对齐 Codex :workspace），不要直接改写 Git 内部文件；请用 git 命令操作版本库。' }
  }
  if (opts?.allowOutsideWrite) return { ok: true }

  // 匹配 Windows 盘符路径、~ 家目录、以 / 开头的类 Unix 路径，以及 .. 段
  const candidates = normalized.match(/[a-z]:[\\/][^\s"'<>|;&]+|~[\\/][^\s"'<>|;&]+|\.{2}[\\/][^\s"'<>|;&]+/gi) || []
  for (const raw of candidates) {
    const token = raw.replace(/^[\s"'=]+/, '').replace(/[),;]+$/, '')
    const expanded = token.startsWith('~') ? token.replace(/^~/, process.env.USERPROFILE || '') : token
    if (!isInsideWorkspace(expanded, wsPath)) {
      return { ok: false, reason: `沙箱拦截：写入/删除目标「${token}」超出当前工作区（${wsPath}）。` }
    }
  }
  return { ok: true }
}

/** 拦截会自动下载整包 Chromium 的裸 puppeteer / playwright install（防数百 MB 下载卡死回合），放行 puppeteer-core 或显式跳过下载。 */
export function checkHeavyBrowserInstall(command: string): { blocked: boolean; reason?: string } {
  const cmd = String(command || '')
  if (/PUPPETEER_SKIP_DOWNLOAD\s*=\s*['"]?(?:1|true)\b/i.test(cmd) || /--ignore-scripts\b/.test(cmd) || /--dry-run\b/.test(cmd)) {
    return { blocked: false }
  }
  const hasInstallCmd = /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|dlx)\b/i.test(cmd) || /\bnpx\s+puppeteer\b/i.test(cmd)
  const barePuppeteer = /\bpuppeteer(?![\w-])(?:@[^\s"'|;&]+)?/.test(cmd)
  const pwInstall = /\bplaywright\s+install\b/i.test(cmd)
  const pptrBrowsersInstall = /@puppeteer\/browsers\s+install\b/i.test(cmd)
  if (pwInstall || pptrBrowsersInstall || (hasInstallCmd && barePuppeteer)) {
    return {
      blocked: true,
      reason: '本机已有 Chrome 与可用的预览桥，禁止自动安装/下载完整版 puppeteer、@puppeteer/browsers 或执行 playwright install（单次会拉数百 MB 浏览器、卡死数分钟甚至反复重装）。不要换目录重试安装。如确实需要离线无头截图：直接用系统 Chrome 完整路径放命令最前面加引号并加 --headless=new --remote-debugging-port=<空闲端口>，用 Node 内置 fetch/WebSocket 走 CDP 截图后关闭 Chrome，无需安装任何 npm 包；否则请直接用已有代码交付给用户看右侧预览。',
    }
  }
  return { blocked: false }
}
