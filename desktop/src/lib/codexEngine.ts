// Codex 内核开关与运行时状态展示纯函数（桌面端）。
// 注意：按仓库约定与 ios/web/src/lib/codexEngine.ts 各自独立维护，改动同步双份。

export type CodexEngineChoice = 'legacy' | 'codex-rs'

export interface CodexRuntimeInfo {
  phase: string
  receivedBytes: number
  totalBytes: number
  percent: number
  message: string
  error: string
}

export interface CodexStatusInfo {
  ok?: boolean
  engine?: string
  canSwitch?: boolean
  binaryAvailable?: boolean
  runtimeKind?: string
  runtimeVersion?: string
  autoDownloadSupported?: boolean
  runtime?: CodexRuntimeInfo | null
}

export function normalizeEngineChoice(v: unknown): CodexEngineChoice {
  return String(v ?? '').trim() === 'codex-rs' ? 'codex-rs' : 'legacy'
}

/** 从 change 事件对象或直接值中解析引擎选项。 */
export function extractEngineChoice(evOrVal: unknown): CodexEngineChoice {
  if (evOrVal && typeof evOrVal === 'object' && 'target' in (evOrVal as Record<string, unknown>)) {
    const t = (evOrVal as { target?: { value?: unknown } }).target
    return normalizeEngineChoice(t?.value)
  }
  return normalizeEngineChoice(evOrVal)
}

export function isCodexRuntimeBusy(s: CodexStatusInfo | null | undefined): boolean {
  const ph = s?.runtime?.phase
  return ph === 'downloading' || ph === 'verifying' || ph === 'extracting'
}

export function shouldPollCodexStatus(s: CodexStatusInfo | null | undefined): boolean {
  return isCodexRuntimeBusy(s)
}

export function codexProgressPercent(s: CodexStatusInfo | null | undefined): number {
  if (!s) return 0
  if (isCodexRuntimeBusy(s)) return Math.max(0, Math.min(100, Math.round(Number(s.runtime?.percent) || 0)))
  return s.binaryAvailable ? 100 : 0
}

export function formatRuntimeProgressText(s: CodexStatusInfo | null | undefined): string {
  if (!s) return ''
  const r = s.runtime
  if (isCodexRuntimeBusy(s)) {
    const ph = r?.phase
    if (ph === 'verifying') return '正在校验官方运行时 SHA512 完整性…'
    if (ph === 'extracting') return '正在安全解压并验证 Codex 运行时…'
    const mb = ((Number(r?.receivedBytes) || 0) / 1048576).toFixed(0)
    if ((Number(r?.totalBytes) || 0) > 0) {
      const totMb = (Number(r?.totalBytes) / 1048576).toFixed(0)
      return `正在后台下载官方 Codex 运行时… ${codexProgressPercent(s)}%（${mb} / ${totMb} MB）`
    }
    return `正在后台下载官方 Codex 运行时…（已下载 ${mb} MB）`
  }
  if (r?.phase === 'error') {
    return `运行时自动安装未完成：${(r.error || '网络或磁盘原因').slice(0, 140)}（对话仍走默认引擎，不受影响）`
  }
  if (s.binaryAvailable) {
    if (s.runtimeKind === 'custom') return '定制 Codex Rust 内核已就绪（自编译 codex-rs，含 AIVoice 补丁）'
    return `官方 Codex 运行时已就绪（版本 ${s.runtimeVersion || '0.180.0'}）`
  }
  if (s.autoDownloadSupported === false) {
    return '当前系统未配置自动安装包，需手动设置环境变量 AIVOICE_CODEX_BIN 指向官方 codex 程序路径。'
  }
  return '尚未下载官方 Codex 运行时；开启开关后将在后台自动下载（约百余 MB，期间对话自动走默认引擎）。'
}
