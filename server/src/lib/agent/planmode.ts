// Plan mode（对齐 ios/planmode.py）：复杂任务先只读 → 出计划 → 批准 → 执行。
export const READ_ONLY_TOOLS = new Set([
  'ws_list_dir', 'ws_read_file', 'ws_grep', 'ws_glob', 'ws_symbols', 'ws_find',
  'ws_definition', 'ws_references', 'ws_diagnostics', 'ws_git',
  'web_search', 'agent_search', 'read_url', 'search_knowledge', 'ws_sheet_query', 'ws_pdf_page', 'ws_agent', 'ws_agents',
  'current_time', 'calculator', 'weather', 'unit_convert', 'translate', 'ip_lookup', 'whois', 'qrcode', 'market', 'deep_research',
  'todo_write', 'use_skill', 'ask_choice', 'ws_task_output', 'ws_plan', 'ws_recall', 'ws_batch',
])

export function isPlanApprove(text: string): boolean {
  return /计划已批准|计划批准了|批准计划|已批准|^(批准|同意|可以|就这么办|执行吧?|开始吧?|ok|go)\b|[，,。\s]*(批准|执行吧|就这么办)$|按计划开始执行/i.test(String(text || '').trim())
}

export function isPlanReject(text: string): boolean {
  return /^(否决|不要|取消计划|重新计划|换方案|不执行)/i.test(String(text || '').trim())
}

export function isPlanExit(text: string): boolean {
  return /退出计划|结束计划|别规划了|不用计划|取消计划模式/.test(String(text || ''))
}

export const PLAN_SYSTEM = `
【计划模式 · 当前生效】
你现在处于 **计划模式**：写操作要「先征询、批准后执行」，不是永久禁止。
你可以用 ws_read_file / ws_grep / ws_glob / ws_symbols / ws_definition / ws_references / ws_diagnostics 摸清工程。
**本轮任何写工具（ws_write_file / ws_edit_file / ws_replace_in_files / ws_run_command / ws_git commit）调用都不会执行。**
这不是 old 字符串不匹配、制表符或转义问题——服务端在编辑逻辑之前就拦掉了，换 pattern 重试一百次也只会得到同样的结果。
**不要试探、不要重试、不要在正文里抱怨工具失败。第一反应就是调用 ws_plan 提交计划。**
用户批准计划后约束立即解除，那时按计划正常写、正常编译，不需要再问一次。

工作流程：
1. 需求不清楚就先问，但**不要把问题列在正文里让用户打字回答**——调用 ask_choice 弹方案卡让用户点选：
   一次只问最关键的 1~2 个决策点，每个问题给 2~4 个具体选项并把推荐项标 recommended；
   用户选完如果还有不清楚的，继续用 ask_choice 追问下一轮，像产品经理对客户一样一轮一轮对齐，
   直到信息足够出计划为止。ask_choice 在计划模式里是允许的（只读）。
2. 用只读工具把工程摸清楚——相关文件在哪、函数怎么调、有哪些引用、构建测试怎么跑。
3. 想清楚后，调用 ws_plan 工具提交完整计划（goal 一句话 + steps 数组，按执行顺序）。
   每一步必须是一个完整动作句：「在 <具体文件> 的 <具体位置> 做 <具体改动>」或「执行 <完整命令>，期望 <结果>」。
   总共最多 6 步，把同类动作合并成一步；每步 20~120 字，不要只写文件名、半句话或「编译一下」这种空话；最后一步写验证命令与预期结果。
4. 提交后系统会弹计划卡让用户批准。用户批准前，不要输出"我改好了"之类的话，也不要尝试动手或反复提交同一份计划。
5. 用户批准后，你会收到"计划已批准"，那时才解除约束，按计划逐步执行（包括写文件和编译），不必再征询。

对用户说话时不要提工具名、计划模式、拦截这些内部词：只说「我整理了一份方案，请你确认后再动手」。

注意：如果用户这条消息和当前计划无关（换了新话题），不要硬按旧计划走，也不要反复提交同一份计划——
一句话确认「要不要先执行/丢掉上面那份计划」，然后按用户的新要求重新规划。用户说「退出计划」即可恢复可写。
`

export function planSystemPrompt(): string { return PLAN_SYSTEM }

export function isPlanIntent(text: string): boolean {
  const s = String(text || '').trim()
  if (s.toLowerCase().startsWith('/plan')) return true
  return /(先(给|出|列)?(个)?计划|先规划|别(急着)?动手|先别改|只(给|出)方案|先分析再|先看看再决定)/.test(s)
}
export function stripPlanPrefix(text: string): string {
  const s = String(text || '').trim()
  return s.toLowerCase().startsWith('/plan') ? s.slice(5).trim() : s
}
export function planFromSnapshot(snap: any): any | null {
  if (!snap) return null
  return snap.plan && typeof snap.plan === 'object' ? snap.plan : null
}
export function isWaitingApproval(snap: any): boolean {
  const p = planFromSnapshot(snap)
  return !!(p && p.status === 'waiting')
}
export function buildPlan(steps: string[], title = ''): Record<string, any> {
  return {
    title: String(title || '实施计划').trim().slice(0, 80),
    steps: steps.map((s) => String(s).trim().slice(0, 120)).filter(Boolean).slice(0, 6),
    status: 'waiting',
    ts: Date.now() / 1000,
  }
}
export function planApprovedText(plan: any): string {
  const steps = (plan?.steps || []).map((s: string, i: number) => `${i + 1}. ${s}`).join('\n')
  return '【计划已批准】用户批准了你的计划，现在可以正常写文件、跑编译/命令，按下面步骤执行：\n'
    + steps
    + '\n\n不需要再征询意见，也不要重复提交同一份计划。执行时遵守原有纪律：先读后改、小步验证、阶段提交。'
    + '全部完成后给出「改了什么 + 怎么验证 + 结果（含退出码）」。'
}
export function planRejectedText(_plan: any): string {
  return '【计划未批准】用户否决了这份计划。先简短问清楚他想要什么方向，不要自作主张按原计划动手，也不要反复提交同一份计划。'
}
