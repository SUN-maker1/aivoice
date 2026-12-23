// 扩展点（对齐 ios/extensions.py）：Hooks（工具前后钩子）+ 自定义斜杠命令。
import { spawnSync } from 'node:child_process'

export const HOOK_EVENTS = [
  'pre_tool', 'post_tool', 'permission_request', 'permission_denied',
  'user_prompt_submit', 'user_prompt_queued', 'session_start', 'session_end', 'session_heartbeat',
  'stop', 'stop_failure', 'turn_started', 'interrupt',
  'pre_compact', 'post_compact', 'subagent_start', 'subagent_stop',
  'notification', 'task_completed', 'task_started', 'config_change',
  'post_tool_failure', 'permission_result',
]
/** 可阻断主流程的事件（其余为观察型，fail-open） */
export const BLOCKABLE_HOOK_EVENTS = new Set(['pre_tool', 'post_tool', 'user_prompt_submit', 'stop', 'permission_request'])

export function normHooks(cfg: Record<string, any>): any[] {
  if (!Array.isArray(cfg.hooks)) cfg.hooks = []
  return cfg.hooks.filter((h: any) => h && typeof h === 'object')
}

export function saveHook(cfg: Record<string, any>, body: Record<string, any>, hid = ''): { ok: boolean; id: string; err: string } {
  const name = String(body.name || '').trim().slice(0, 40)
  const event = String(body.event || 'pre_tool').trim()
  const matcher = String(body.matcher || '*').trim().slice(0, 100) || '*'
  const command = String(body.command || '').trim()
  if (!name) return { ok: false, id: '', err: '钩子名称不能为空' }
  if (!HOOK_EVENTS.includes(event)) return { ok: false, id: '', err: `事件必须是 ${HOOK_EVENTS.join(', ')}` }
  if (!command) return { ok: false, id: '', err: '命令不能为空' }
  const timeout = Math.max(1, Math.min(Math.trunc(Number(body.timeout) || 10), 60))
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : true
  const hooks = normHooks(cfg)
  const ts = Math.trunc(Date.now() / 1000)
  if (hid) {
    const target = hooks.find((h) => h.id === hid)
    if (!target) return { ok: false, id: '', err: '钩子不存在' }
    Object.assign(target, { name, event, matcher, command, timeout, enabled, ts })
  } else {
    hid = 'hk' + String(Date.now()).slice(-10)
    hooks.push({ id: hid, name, event, matcher, command, timeout, enabled, ts })
    cfg.hooks = hooks
  }
  return { ok: true, id: hid, err: '' }
}

function globMatch(pattern: string, name: string): boolean {
  const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
  return re.test(name)
}
function hookMatch(matcher: string, name: string): boolean {
  const m = String(matcher || '*').trim()
  if (m === '*' || m === '') return true
  if (m.startsWith('mcp__')) return name.startsWith(m)
  for (const part of m.split(',')) {
    const p = part.trim()
    if (p && (p === name || (p.includes('*') && globMatch(p, name)))) return true
  }
  return false
}

export function runHooks(cfg: Record<string, any>, event: string, toolName: string, context: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { block: false, reason: '', logs: [], args: {}, replace: {}, additionalContext: '', updatedToolOutput: null }
  const hooks = normHooks(cfg).filter((h) => h.enabled === true && h.event === event && hookMatch(String(h.matcher || '*'), toolName))
  if (!hooks.length) return out
  const hookCtx = JSON.stringify({ event, tool: toolName, ...context }).slice(0, 20000)
  for (const h of hooks) {
    const label = String(h.name || h.id || 'hook')
    const timeout = Math.max(1, Math.min(Math.trunc(Number(h.timeout) || 10), 60))
    try {
      const p = spawnSync(String(h.command || ''), {
        shell: true, encoding: 'utf-8', timeout: timeout * 1000, windowsHide: true,
        env: { ...process.env, AIVOICE_HOOK: hookCtx },
      })
      const stdout = p.stdout || ''
      const stderr = p.stderr || ''
      const msg = (stdout || stderr).trim().slice(0, 800)
      out.logs.push({ name: label, ok: p.status === 0, output: msg })
      const parseEvents = ['pre_tool', 'post_tool', 'permission_request', 'user_prompt_submit', 'stop', 'session_start', 'turn_started']
      if (parseEvents.includes(event) && p.status === 0 && msg.startsWith('{')) {
        try {
          const j = JSON.parse(msg)
          if (j && typeof j === 'object') {
            // Kimi Code hookSpecificOutput 风格：permissionDecision=deny 等价于 block
            const hso = j.hookSpecificOutput && typeof j.hookSpecificOutput === 'object' ? j.hookSpecificOutput : {}
            const denied = j.block === true || hso.permissionDecision === 'deny'
            if (denied && BLOCKABLE_HOOK_EVENTS.has(event)) {
              out.block = true
              out.reason = String(hso.permissionDecisionReason || j.reason || '钩子拦截了这次调用').slice(0, 500)
            }
            if (event === 'pre_tool' && (j.args && typeof j.args === 'object' ? j.args : hso.updatedInput)) {
              const updated = j.args && typeof j.args === 'object' ? j.args : hso.updatedInput
              const ctxArgs = context.args || {}
              for (const [k, v] of Object.entries(updated)) if (String(k) in ctxArgs) out.args[String(k)] = v
            }
            if (event === 'post_tool' && (j.replace && typeof j.replace === 'object' ? j.replace : hso.updatedToolOutput)) {
              const replaced = j.replace && typeof j.replace === 'object' ? j.replace : hso.updatedToolOutput
              if (typeof replaced === 'string') out.replace.for_model = replaced.slice(0, 8000)
              else for (const k of ['summary', 'for_model', 'ok', 'label']) if (k in replaced) out.replace[k] = replaced[k]
            }
            // 会话/提示词事件：注入一段只有模型可见的背景（不显示在界面）
            if ((event === 'user_prompt_submit' || event === 'session_start' || event === 'turn_started')) {
              const extra = String(hso.additionalContext || j.additionalContext || '').trim()
              if (extra) out.additionalContext = (out.additionalContext ? out.additionalContext + '\n' : '') + extra.slice(0, 4000)
            }
          }
        } catch { /* 忽略坏 JSON */ }
      }
    } catch (e: any) {
      const output = e?.code === 'ETIMEDOUT' || /timed? ?out/i.test(e?.message || '')
        ? `超时（${timeout}s)` : `${e?.name || 'Error'}: ${e?.message || e}`
      out.logs.push({ name: label, ok: false, output: String(output).slice(0, 300) })
    }
  }
  return out
}

/** 插件 manifest 声明的 hooks 合并进配置（Kimi Code 插件 manifest hooks 同款）：
 *  manifest.hooks 与 cfg.hooks 同格式，按 id 去重，不覆盖用户已禁用的同名 hook。 */
export function mergeManifestHooks(cfg: Record<string, any>, hooks: any[]): any[] {
  const current = normHooks(cfg)
  const ids = new Set(current.map((h: any) => String(h.id || '')))
  const names = new Set(current.map((h: any) => String(h.name || '')))
  for (const raw of Array.isArray(hooks) ? hooks : []) {
    if (!raw || typeof raw !== 'object') continue
    const id = String(raw.id || '').slice(0, 60)
    const name = String(raw.name || '').slice(0, 40)
    if ((id && ids.has(id)) || (name && names.has(name))) continue
    if (!HOOK_EVENTS.includes(String(raw.event || ''))) continue
    if (!String(raw.command || '').trim()) continue
    const entry = { ...raw, id: id || 'hk' + String(Date.now()).slice(-10), enabled: raw.enabled !== false, source: 'manifest' }
    current.push(entry)
    ids.add(entry.id)
    names.add(name)
  }
  cfg.hooks = current
  return current
}

export function normCommands(cfg: Record<string, any>): any[] {
  if (!Array.isArray(cfg.commands)) cfg.commands = []
  return cfg.commands.filter((c: any) => c && typeof c === 'object')
}

export function saveCommand(cfg: Record<string, any>, body: Record<string, any>, cid = ''): { ok: boolean; id: string; err: string } {
  const name = String(body.name || '').trim().replace(/^\//, '').toLowerCase().slice(0, 32)
  const content = String(body.content || '').trim()
  if (!/^[\w\u4e00-\u9fa5-]+$/.test(name || '')) return { ok: false, id: '', err: '命令名只能用字母、数字、下划线、中文和连字符' }
  if (!content) return { ok: false, id: '', err: '命令内容不能为空' }
  const desc = String(body.desc || '').trim().slice(0, 120)
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : true
  const cmds = normCommands(cfg)
  const ts = Math.trunc(Date.now() / 1000)
  if (cid) {
    const target = cmds.find((c) => c.id === cid)
    if (!target) return { ok: false, id: '', err: '命令不存在' }
    Object.assign(target, { name, desc, content: content.slice(0, 10000), enabled, ts })
  } else {
    if (cmds.some((c) => c.name === name)) return { ok: false, id: '', err: '同名命令已存在' }
    cid = 'cmd' + String(Date.now()).slice(-10)
    cmds.push({ id: cid, name, desc, content: content.slice(0, 10000), enabled, ts })
    cfg.commands = cmds
  }
  return { ok: true, id: cid, err: '' }
}

export function expandCommand(cfg: Record<string, any>, text: string): { text: string; name: string } {
  const s = String(text || '').trim()
  if (!s.startsWith('/')) return { text, name: '' }
  const parts = s.split(/\s+/)
  const name = (parts[0] ?? '').slice(1).trim().toLowerCase()
  const args = parts.length > 1 ? parts.slice(1).join(' ').trim() : ''
  if (!name) return { text, name: '' }
  const cmd = normCommands(cfg).find((c) => c.enabled === true && String(c.name || '').toLowerCase() === name)
  if (!cmd) return { text, name: '' }
  const argv = args.split(/\s+/)
  let out = String(cmd.content || '').replace(/\$ARGUMENTS/g, args)
  argv.slice(0, 20).forEach((v, i) => { out = out.split(`$${i + 1}`).join(v) })
  return { text: out, name }
}
