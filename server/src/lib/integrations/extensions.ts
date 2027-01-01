// 扩展点（对齐 ios/extensions.py）：Hooks（工具前后钩子）+ 自定义斜杠命令。
import { spawn, spawnSync } from 'node:child_process'

export const HOOK_EVENTS = [
  'pre_tool', 'post_tool', 'permission_request', 'permission_denied',
  'user_prompt_submit', 'user_prompt_queued', 'session_start', 'session_end', 'session_heartbeat',
  'stop', 'stop_failure', 'turn_started', 'interrupt',
  'pre_compact', 'post_compact', 'subagent_start', 'subagent_stop',
  'notification', 'task_completed', 'task_started', 'config_change',
  'post_tool_failure', 'permission_result', 'file_changed',
]
/** 可阻断主流程的事件（其余为观察型，fail-open）。pre/post_compact、permission_request 对齐 Codex 可拦截语义。 */
export const BLOCKABLE_HOOK_EVENTS = new Set(['pre_tool', 'post_tool', 'user_prompt_submit', 'stop', 'permission_request', 'pre_compact', 'post_compact'])
/** 运行时代码实际会派发的事件（未在此列表里的 HOOK_EVENTS 名称只保留配置兼容，界面选项应以本列表为准） */
export const EMITTED_HOOK_EVENTS = [
  'pre_tool', 'post_tool', 'permission_request', 'user_prompt_submit', 'session_start', 'turn_started',
  'pre_compact', 'post_compact', 'stop', 'session_end', 'task_completed', 'file_changed',
  'subagent_start', 'subagent_stop', 'interrupt',
]

/** 钩子内容哈希（对齐 Codex 钩子信任模型）：命令/匹配器/超时/监听路径任一被外部改动，哈希即失配。
 *  保存时写入 reviewed_hash；运行前若已有 reviewed_hash 但内容不匹配（被绕过界面直接改配置）则跳过不执行。 */
export function hookHash(h: Record<string, any>): string {
  const parts = [
    String(h?.event || ''),
    String(h?.matcher || '*'),
    String(h?.command || ''),
    String(Number(h?.timeout) || 10),
    Array.isArray(h?.paths) ? h.paths.map(String).join(',') : '',
    String(h?.ws_id || ''),
  ]
  let hash = 0
  const s = parts.join('\u0001')
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0
  return 'hk_' + hash.toString(16).padStart(8, '0')
}

/** 钩子是否可信：无 reviewed_hash 的旧配置按兼容放行（由认证接口保存）；有哈希必须与当前内容一致。 */
export function isHookTrusted(h: Record<string, any>): boolean {
  if (!h || typeof h !== 'object') return false
  if (!h.reviewed_hash) return true
  return String(h.reviewed_hash) === hookHash(h)
}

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
  const paths = Array.isArray(body.paths)
    ? [...new Set<string>(body.paths.map((p: unknown) => String(p || '').trim().slice(0, 240)).filter(Boolean))].slice(0, 20)
    : []
  const wsId = String(body.ws_id || '').trim().slice(0, 80)
  const hooks = normHooks(cfg)
  const ts = Math.trunc(Date.now() / 1000)
  const reviewed_hash = hookHash({ event, matcher, command, timeout, ...(event === 'file_changed' ? { paths, ws_id: wsId } : {}) })
  if (hid) {
    const target = hooks.find((h) => h.id === hid)
    if (!target) return { ok: false, id: '', err: '钩子不存在' }
    Object.assign(target, { name, event, matcher, command, timeout, enabled, ts, reviewed_hash })
    if (event === 'file_changed') {
      target.paths = paths
      if (wsId) target.ws_id = wsId
      else delete target.ws_id
    } else {
      delete target.paths
      delete target.ws_id
    }
  } else {
    hid = 'hk' + String(Date.now()).slice(-10)
    hooks.push({ id: hid, name, event, matcher, command, timeout, enabled, ts, reviewed_hash, ...(event === 'file_changed' ? { paths, ...(wsId ? { ws_id: wsId } : {}) } : {}) })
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
  const hooks = normHooks(cfg).filter((h) => h.enabled === true && isHookTrusted(h) && h.event === event && hookMatch(String(h.matcher || '*'), toolName))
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

function spawnHookAsync(command: string, timeoutSec: number, payload: string, label: string): Promise<{ name: string; ok: boolean; output: string; stdout: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn> | null = null
    let settled = false
    let stdout = '', stderr = '', timedOut = false
    const finish = (ok: boolean, output: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ name: label, ok, output: output.slice(0, 800), stdout, timedOut })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (child?.pid && process.platform === 'win32') spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }).on('error', () => {})
        else child?.kill('SIGKILL')
      } catch { /* ignore */ }
      setTimeout(() => finish(false, `超时（${timeoutSec}s）`), 500).unref?.()
    }, timeoutSec * 1000)
    timer.unref?.()
    try {
      child = spawn(command, {
        shell: true, windowsHide: true,
        env: { ...process.env, AIVOICE_HOOK: payload.slice(0, 20000) } as Record<string, string>,
      })
    } catch (e: any) {
      finish(false, `${e?.name || 'Error'}: ${e?.message || e}`)
      return
    }
    child.stdout?.on('data', (d) => { stdout = (stdout + String(d)).slice(0, 64_000) })
    child.stderr?.on('data', (d) => { stderr = (stderr + String(d)).slice(0, 64_000) })
    child.on('error', (e: any) => finish(false, `${e?.message || e}`))
    child.on('close', (code) => {
      const msg = (stdout || stderr).trim()
      finish(code === 0 && !timedOut, msg)
    })
    try { child.stdin?.on('error', () => {}); child.stdin?.end(payload) } catch { /* ignore */ }
  })
}

/**
 * 异步 Hooks（工具循环主用）：异步 spawn 不阻塞 Electron 主进程事件循环；多个命中 hook 并行执行；
 * 完整上下文 JSON（≤200KB）走 stdin 传入（兼容 Kimi/Codex 脚本），同时 AIVOICE_HOOK 环境变量保留前 20k 兼容旧脚本。
 */
export async function runHooksAsync(cfg: Record<string, any>, event: string, toolName: string, context: Record<string, any>): Promise<Record<string, any>> {
  const hooks = normHooks(cfg).filter((h) => h.enabled === true && isHookTrusted(h) && h.event === event && hookMatch(String(h.matcher || '*'), toolName))
  return runHookEntriesAsync(hooks, event, toolName, context)
}

/** 按已选定的 hook 配置并行执行（供 file_changed 调度器先按文件列表精确分组后直接调用） */
export async function runHookEntriesAsync(hooksIn: any[], event: string, toolName: string, context: Record<string, any>): Promise<Record<string, any>> {
  const out: Record<string, any> = { block: false, reason: '', logs: [], args: {}, replace: {}, additionalContext: '', updatedToolOutput: null }
  const hooks = (Array.isArray(hooksIn) ? hooksIn : []).filter((h) => h && h.enabled !== false && isHookTrusted(h))
  if (!hooks.length) return out
  // 先逐字段限长再 JSON.stringify，绝不从 JSON 字符串中间硬切导致 hook 端 JSON.parse 永远失败
  const safeCtx: Record<string, any> = { ...(context || {}) }
  if (typeof safeCtx.result === 'string' && safeCtx.result.length > 100_000) safeCtx.result = safeCtx.result.slice(0, 100_000) + '\n…（hook 输入过长已限长）'
  if (typeof safeCtx.text === 'string' && safeCtx.text.length > 20_000) safeCtx.text = safeCtx.text.slice(0, 20_000)
  let payload = JSON.stringify({ event, tool: toolName, session_id: context?.conv_id || '', ...safeCtx })
  if (payload.length > 190_000 && typeof safeCtx.result === 'string') {
    safeCtx.result = safeCtx.result.slice(0, 20_000)
    payload = JSON.stringify({ event, tool: toolName, session_id: context?.conv_id || '', ...safeCtx })
  }
  const results = await Promise.all(hooks.map(async (h) => {
    const label = String(h.name || h.id || 'hook')
    const timeout = Math.max(1, Math.min(Math.trunc(Number(h.timeout) || 10), 60))
    try {
      return await spawnHookAsync(String(h.command || ''), timeout, payload, label)
    } catch (e: any) {
      return { name: label, ok: false, output: String(e?.message || e).slice(0, 300), stdout: '', timedOut: false }
    }
  }))
  for (const r of results) {
    out.logs.push({ name: r.name, ok: r.ok, output: r.output })
    const msg = r.stdout.trim()
    if (event === 'file_changed' && r.ok && msg && !msg.startsWith('{')) {
      out.additionalContext = (out.additionalContext ? out.additionalContext + '\n' : '') + msg.slice(0, 2000)
    }
    const parseEvents = ['pre_tool', 'post_tool', 'permission_request', 'user_prompt_submit', 'stop', 'session_start', 'turn_started', 'pre_compact', 'post_compact', 'file_changed']
    if (parseEvents.includes(event) && r.ok && msg.startsWith('{')) {
      try {
        const j = JSON.parse(msg)
        if (j && typeof j === 'object') {
          const hso = j.hookSpecificOutput && typeof j.hookSpecificOutput === 'object' ? j.hookSpecificOutput : {}
          const denied = j.block === true || hso.permissionDecision === 'deny'
          if (denied && BLOCKABLE_HOOK_EVENTS.has(event) && !out.block) {
            out.block = true
            out.reason = String(hso.permissionDecisionReason || j.reason || '钩子拦截了这次调用').slice(0, 500)
          }
          // pre_tool 允许补充新的可选参数键（不再限制只能覆盖已有键）
          if (event === 'pre_tool' && (j.args && typeof j.args === 'object' ? j.args : hso.updatedInput)) {
            const updated = j.args && typeof j.args === 'object' ? j.args : hso.updatedInput
            Object.assign(out.args, updated)
          }
          if (event === 'post_tool' && (j.replace && typeof j.replace === 'object' ? j.replace : hso.updatedToolOutput)) {
            const replaced = j.replace && typeof j.replace === 'object' ? j.replace : hso.updatedToolOutput
            if (typeof replaced === 'string') out.replace.for_model = replaced.slice(0, 20000)
            else for (const k of ['summary', 'for_model', 'ok', 'label']) if (k in replaced) out.replace[k] = replaced[k]
          }
          if (['user_prompt_submit', 'session_start', 'turn_started', 'pre_compact', 'file_changed'].includes(event)) {
            const extra = String(hso.additionalContext || j.additionalContext || j.message || '').trim()
            if (extra) out.additionalContext = (out.additionalContext ? out.additionalContext + '\n' : '') + extra.slice(0, 4000)
          }
        }
      } catch { /* 非 JSON stdout 忽略 */ }
    }
  }
  return out
}

/** 观察型生命周期事件后台触发（不等返回、绝不阻塞主流程） */
export function emitHookAsync(cfg: Record<string, any>, event: string, toolName: string, context: Record<string, any>): void {
  try { void runHooksAsync(cfg, event, toolName, context).catch(() => {}) } catch { /* fail-open */ }
}

/** 插件 manifest 声明的 hooks 合并进配置：默认 enabled=false 待用户在扩展页人工开启，
 *  绝不让第三方 manifest 未经审核就获得静默执行任意命令的能力。 */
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
    const entry = { ...raw, id: id || 'hk' + String(Date.now()).slice(-10), enabled: false, source: 'manifest' }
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
