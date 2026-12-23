const TOOL_NAMES = [
  'web_search', 'generate_image', 'manage_reminders', 'read_url', 'search_knowledge', 'save_memory',
  'ws_preview', 'use_skill', 'ws_read_file', 'ws_write_file', 'ws_edit_file', 'ws_replace_in_files',
  'ws_run_command', 'ws_task_output', 'ws_write_stdin', 'ws_task_kill', 'ws_list_dir', 'ws_grep', 'ws_glob',
  'ws_batch', 'ws_tool_search', 'ws_plan', 'ws_goal', 'ws_agent', 'ws_agents', 'ws_team', 'ws_send',
  'ws_git', 'ws_review', 'ws_verify', 'ws_workflow', 'ws_notify', 'ws_remote', 'ws_wakeup', 'ws_channel',
  'ws_read_media', 'ws_symbols', 'ws_find', 'ws_definition', 'ws_references', 'ws_diagnostics',
  'ws_toolchain', 'ws_notebook_edit', 'ws_recall', 'ws_fork', 'ws_compact', 'ws_artifact', 'ws_task_list',
  'ws_monitor', 'ws_cron', 'ws_worktree', 'show_widget', 'ask_choice', 'todo_write',
]
const TOOL_RE = new RegExp(`\\b(?:${TOOL_NAMES.join('|')})\\b`, 'i')
const TOOL_CONTEXT_RE = /(可用工具|工具列表|工具参数|工具定义|工具说明|调用工具|工具调用|function calling|available tools|my tools|tool schema|tool definitions|tool parameters|select_tools|defer_execute_tool)/i
const TOOL_LIST_LINE_RE = /^\s*[-*•]\s*[a-z_][\w-]*\s*(?:\(|（|$)/

export function sanitizeReasoning(input: string): string {
  return String(input || '')
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      if (!t) return false
      if (TOOL_RE.test(t) || TOOL_CONTEXT_RE.test(t)) return false
      if (TOOL_LIST_LINE_RE.test(t) && /(tool|工具|search|read|write|edit|run|preview|plan|goal|agent|image|memory|skill|url|file|command|browser|review|verify|workflow|notify|remote|wakeup|channel|notebook|batch|recall|fork|compact|artifact|monitor|cron|worktree|widget|choice|todo)/i.test(t)) return false
      if (/^\s*(?:工具调用|tool call|using tool|calling tool)\s*$/i.test(t)) return false
      if (/^\s*(?:I'll|I will|Let me) (?:call|use) (?:the )?\w+ tool/i.test(t)) return false
      if (/(?:工具|读取|输出|文件).{0,12}截断/.test(t)) return false
      if (/^\s*(?:先|现在|继续)?(?:并行|分段)?(?:读取|读一下|抓|定位|确认).{0,40}(?:文件|代码|函数|行)/.test(t)) return false
      return true
    })
    .join('\n')
    .trim()
}
