// 技能自动沉淀（对齐 ios/skillauto.py）：从工具序列识别重复工作流，只建议不自动保存。
const ACTION_CN: Record<string, string> = {
  ws_read_file: '读文件', ws_grep: '搜索', ws_glob: '找文件', ws_list_dir: '列目录',
  ws_write_file: '写文件', ws_edit_file: '改文件', ws_replace_in_files: '批量替换',
  ws_run_command: '执行命令', ws_git: 'Git 操作', ws_verify: '验证',
  ws_diagnostics: '诊断', ws_toolchain: '查工具链', ws_symbols: '查符号',
  ws_find: '按需查找', ws_definition: '跳定义', ws_references: '找引用',
  ws_preview: '预览页面', ws_browser: '操作预览', plan_search: '联网检索',
}
const SKIP = new Set(['ask_choice', 'todo_write', 'show_widget', 'ws_usage', 'ws_notify', 'ws_tool_search', 'ws_agents'])
const MIN_REPEAT = 3
const WIN_MIN = 3
const WIN_MAX = 6

type Pattern = string[]

export class SequenceTracker {
  private patterns = new Map<string, { pat: Pattern; count: number }>()
  private sessions = new Map<string, string[]>()
  private suggested = new Set<string>()

  private key(p: Pattern): string { return p.join('\u0001') }

  record(convId: string, toolNames: string[]): void {
    const seq = toolNames.filter((n) => !SKIP.has(n))
    if (seq.length < WIN_MIN) return
    this.sessions.set(convId, seq)
    const seen = new Map<string, Pattern>()
    for (let size = WIN_MIN; size <= Math.min(WIN_MAX, seq.length); size++) {
      for (let i = 0; i <= seq.length - size; i++) {
        const win = seq.slice(i, i + size)
        if (new Set(win).size < 2) continue // 全是同一种工具没意义
        seen.set(this.key(win), win)
      }
    }
    for (const [k, pat] of seen) {
      const cur = this.patterns.get(k)
      if (cur) cur.count++
      else this.patterns.set(k, { pat, count: 1 })
    }
  }

  popSuggestion(): Record<string, any> | null {
    const ranked = [...this.patterns.values()].sort((a, b) => (b.pat.length - a.pat.length) || (b.count - a.count))
    for (const { pat, count } of ranked) {
      if (count < MIN_REPEAT || this.suggested.has(this.key(pat))) continue
      this.suggested.add(this.key(pat))
      for (let size = WIN_MIN; size < pat.length; size++) {
        for (let i = 0; i <= pat.length - size; i++) this.suggested.add(this.key(pat.slice(i, i + size)))
      }
      const actions = pat.map((n) => ACTION_CN[n] || n)
      const title = [...new Set(actions)].join('→').slice(0, 40)
      const desc = `检测到这套操作在 ${count} 次任务里重复出现，可保存为一键复用的技能`
      const body = `# ${title}\n\n当用户要求类似任务时，按以下顺序操作：\n\n`
        + actions.map((a, i) => `${i + 1}. ${a}（${pat[i]}）`).join('\n')
        + '\n\n注意：路径和具体内容按当次任务替换，不要照搬历史参数。'
      return { pattern: pat, count, name: title, desc: desc.slice(0, 120), content: body }
    }
    return null
  }

  /** 历史建议清单（供 /api/skills/suggestions 回看；含已弹过未采纳的） */
  suggestions(limit = 12): Array<{ pattern: string[]; count: number }> {
    return [...this.patterns.values()]
      .filter((p) => p.count >= MIN_REPEAT)
      .sort((a, b) => b.count - a.count || b.pat.length - a.pat.length)
      .slice(0, limit)
      .map((p) => ({ pattern: p.pat, count: p.count }))
  }

  /** 忽略某条建议（记入 suggested，不再重复弹） */
  markSuggested(pat: string[]): void {
    this.suggested.add(this.key(pat))
  }
}

// 全局唯一实例：chat 工具循环打点、misc 的建议/忽略接口共用同一份状态
export const skillTracker = new SequenceTracker()
