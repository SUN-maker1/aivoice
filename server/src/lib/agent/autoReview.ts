// 本地确定性自动审查员（对齐 Codex approvals_reviewer=auto_review 的安全子集）：
// 只放行「明确低风险」的操作，其余一律回落人工确认（ask），绝不放行高危/未知操作，也不消耗模型调用。
// 判定原则：宁可多问一次，不可误放一次——不产生任何 deny（拒绝仍由 approval_policy / 人工点拒绝负责）。

export interface AutoReviewInput {
  category: 'write' | 'command' | 'desktop' | 'network'
  mode: string
  risk?: string
  command?: string
  tool?: string
  exists?: boolean
  chars?: number
  insideWorkspace?: boolean
}

export interface AutoReviewResult {
  decision: 'approve' | 'ask'
  reason: string
}

export function autoReviewDecision(input: AutoReviewInput): AutoReviewResult {
  const cat = input?.category
  if (cat === 'network') return { decision: 'ask', reason: '联网/安装类操作不自动放行' }
  if (cat === 'desktop') return { decision: 'ask', reason: '桌面操控影响真实界面，不自动放行' }
  if (cat === 'command') {
    const risk = String(input.risk || '')
    const cmd = String(input.command || '')
    if (cmd.length > 800) return { decision: 'ask', reason: '命令过长，人工确认更稳妥' }
    if (risk === 'normal' && input.mode !== 'plan') return { decision: 'approve', reason: '普通命令（非危险/非敏感/非联网），自动审查放行' }
    return { decision: 'ask', reason: `命令风险等级为 ${risk || 'unknown'}，需人工确认` }
  }
  if (cat === 'write') {
    const chars = Number(input.chars) || 0
    if (!input.insideWorkspace) return { decision: 'ask', reason: '写入目标不在工作区内' }
    if (chars > 50_000) return { decision: 'ask', reason: '写入内容超过 5 万字符，人工确认更稳妥' }
    if (input.exists && chars > 10_000) return { decision: 'ask', reason: '覆盖已有文件且改动较大，需人工确认' }
    return { decision: 'approve', reason: input.exists ? '工作区内小范围覆盖，自动审查放行' : '工作区内新建文件，自动审查放行' }
  }
  return { decision: 'ask', reason: '未知类别' }
}
