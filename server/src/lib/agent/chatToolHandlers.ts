// chat.ts 拆分出的工具执行前置处理（写确认、命令确认、桌面/浏览器/选择题闸门）。
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { loadConfig } from '../../config.js'
import { isComputerUseDangerous, registerBgChoice, computerUseStatus, resumeAfterHumanGate, runTool, sessionApproved, waitChoice, waitConfirm, wsApplyEdits, wsGet, planApplyPatch, wsPerm, wsResolve } from '../../tools.js'
import { approvalPolicy, approvalsReviewer, commandRisk, confirmTimeoutMs, needConfirmCommand, needConfirmWrite, permMode } from './permissions.js'
import { autoReviewDecision } from './autoReview.js'
import { runHooksAsync } from '../integrations/extensions.js'
import { detectHumanGate, isCuFreeMode, buildCuSegmentOutcome, captureCuSegmentFrame, attachCuFilmstripToOutcome, type CuSegmentStopKind } from '../tools/computerUse.js'
import { requestBrowserState, getConvPreviewSnapshot, notePreviewOpened } from '../tools/browserbridge.js'
import { runCdpBrowserAction } from '../tools/cdpBrowser.js'
import { previewTicketFor } from '../tools/previewPage.js'
import { officePermMode } from '../office/policy.js'
import type { Cfg } from './chatShared.js'

// 写工具确认闸门（main.py:9909-9994 对齐：perm ask/auto+exists/会话放行）
export async function handleWriteTool(name: string, args: Cfg, convId: string, ctx: any, emit: (ev: any) => void): Promise<Cfg> {
  const wsrow = wsGet(ctx.store, String(ctx.body.ws_id || ''))
  if (!wsrow) {
    return {
      summary: '没有工作区',
      for_model: '当前会话没有绑定工作区，写入中止。请告诉用户：点输入栏的「工作区」按钮，选择或新建一个工作区（从已开放的文件夹里挑），然后再试。',
    }
  }
  let rel = String(args.path || '')
  let content: string | null = null
  if (name === 'ws_write_file') {
    if (!rel || typeof args.content !== 'string') {
      return { summary: '参数不全', for_model: 'ws_write_file 需要 path（相对路径）和 content（append=true 时为追加片段，否则为完整新内容）。', ok: false }
    }
    content = args.content
  } else {
    const r = wsApplyEdits(wsrow, args)
    if (r.err || r.content === null) {
      return { summary: '编辑未生效', for_model: r.err || '编辑失败。', label: '工作区 › 编辑 ' + (r.rel || '?'), ok: false, quiet: true }
    }
    content = r.content
    rel = rel || r.rel
  }

  const { target } = wsResolve(wsrow, rel)
  const exists = !!target && existsSync(target)
  /* 授权只认「一个旋钮」：显式设过 perm_mode 就完全以它为准，工作区 perm 不再插一脚。
     判定表在 lib/permissions.ts 的 needConfirmWrite（plan 已在 allows() 拦掉，走不到这里）。
     没设过 perm_mode 的老配置仍走工作区 perm，行为不变。
     mode 每次工具调用时实时重读配置：用户中途切到「完全访问」立即生效，
     不用等下一轮——恢复旧任务（resume）时也不会拿着发起那会的旧档位弹卡。 */
  const freshCfg = loadConfig(ctx.cfgStore)
  const mode = officePermMode(ctx.body) || permMode(freshCfg)
  const perm = wsPerm(wsrow)
  const explicit = !!ctx.body?.office_perm_mode || !!String(freshCfg?.perm_mode || '').trim()
  let needConfirm = explicit ? needConfirmWrite(mode as any) : perm === 'ask' || (perm === 'auto' && exists)
  // 细粒度审批策略（approval_policy.write）优先于五档权限；auto_review 审查员只放行工作区内低风险写入
  const pol = approvalPolicy(freshCfg)
  if (pol.write === 'deny') {
    return { summary: '写入被审批策略禁止', for_model: '当前审批策略禁止写入文件（approval_policy.write=deny）。请如实告诉用户，并建议在设置里调整审批策略，或由用户手动修改。', ok: false }
  }
  if (pol.write === 'auto') needConfirm = false
  else if (pol.write === 'ask') needConfirm = true
  if (needConfirm && sessionApproved(convId, name)) needConfirm = false
  if (needConfirm && approvalsReviewer(freshCfg) === 'auto') {
    const rv = autoReviewDecision({ category: 'write', mode, tool: name, exists, chars: content.length, insideWorkspace: true })
    if (rv.decision === 'approve') needConfirm = false
  }
  if (needConfirm) {
    try {
      const hk = await runHooksAsync(freshCfg, 'permission_request', name, { conv_id: convId, category: 'write', tool: name, path: rel, exists, chars: content.length, preview: String(content).slice(0, 800) })
      if (hk.block) {
        return { summary: '写入被钩子拦截', for_model: `permission_request 钩子拦截了这次写入：${hk.reason || '未说明原因'}。不要重复尝试；先向用户说明。`, ok: false }
      }
    } catch { /* 钩子异常 fail-open */ }
  }

  if (!needConfirm) {
    const result = await runTool(name, args, ctx)
    if (!explicit && perm === 'auto') {
      result.for_model = (result.for_model || '') + '\n（自动审核模式：新建文件已直接写入；之后覆盖已有文件仍会先请用户确认。）'
    }
    return result
  }

  const card: Cfg = {
    conv_id: convId,
    tool: name,
    ws: wsrow.name,
    path: rel,
    exists,
    chars: content.length,
    preview: String(content).slice(0, 1500),
  }
  const approved = await waitConfirm(card, convId, name, emit, confirmTimeoutMs(freshCfg))
  if (!approved) {
    return {
      summary: '用户未批准写入',
      for_model: '用户拒绝（或超时未确认）了这次文件写入。不要重复尝试同样的写入；先问清楚用户想怎么改。',
      ok: false,
    }
  }
  return runTool(name, args, ctx)
}

// apply_patch 写确认闸门：先内存全量预演（打不上补丁时不弹卡，直接回喂模型修正），通过后整份补丁只弹一张确认卡
export async function handleApplyPatchTool(name: string, args: Cfg, convId: string, ctx: any, emit: (ev: any) => void): Promise<Cfg> {
  const wsrow = wsGet(ctx.store, String(ctx.body.ws_id || ''))
  if (!wsrow) {
    return {
      summary: '没有工作区',
      for_model: '当前会话没有绑定工作区，补丁写入中止。请告诉用户先点输入栏的「工作区」按钮绑定一个文件夹。',
      ok: false,
    }
  }
  const patchText = typeof args?.patch === 'string' ? args.patch : (typeof args?.input === 'string' ? args.input : '')
  if (!patchText.trim()) {
    return { summary: '参数不全', for_model: 'apply_patch 需要 patch 参数（*** Begin Patch ... *** End Patch 完整文本）。', ok: false }
  }

  const plan = planApplyPatch(wsrow, patchText)
  if (!plan.ok) return plan
  const files: Array<{ targetRel: string; existed: boolean }> = plan.files || []
  if (!files.length) return { summary: '补丁为空', for_model: '补丁没有产生任何文件改动。', ok: false, quiet: true }

  const freshCfg = loadConfig(ctx.cfgStore)
  const mode = officePermMode(ctx.body) || permMode(freshCfg)
  const perm = wsPerm(wsrow)
  const explicit = !!ctx.body?.office_perm_mode || !!String(freshCfg?.perm_mode || '').trim()
  const anyExists = files.some((f) => f.existed)
  let needConfirm = files.some((f) => {
    const ex = f.existed
    return explicit ? needConfirmWrite(mode as any) : (perm === 'ask' || (perm === 'auto' && ex))
  })

  const pol = approvalPolicy(freshCfg)
  if (pol.write === 'deny') {
    return { summary: '写入被审批策略禁止', for_model: '当前审批策略禁止写入文件（approval_policy.write=deny）。请如实告诉用户，并建议在设置里调整审批策略。', ok: false }
  }
  if (pol.write === 'auto') needConfirm = false
  else if (pol.write === 'ask') needConfirm = true
  if (needConfirm && sessionApproved(convId, 'apply_patch')) needConfirm = false
  if (needConfirm && approvalsReviewer(freshCfg) === 'auto') {
    const rv = autoReviewDecision({ category: 'write', mode, tool: 'apply_patch', exists: anyExists, chars: plan.totalChars, insideWorkspace: true })
    if (rv.decision === 'approve') needConfirm = false
  }

  if (needConfirm) {
    try {
      const paths = files.map((f) => f.targetRel).join(', ')
      const hk = await runHooksAsync(freshCfg, 'permission_request', name, {
        conv_id: convId, category: 'write', tool: name, path: paths, exists: anyExists,
        chars: plan.totalChars, preview: String(patchText).slice(0, 800),
      })
      if (hk.block) {
        return { summary: '写入被钩子拦截', for_model: `permission_request 钩子拦截了这次补丁写入：${hk.reason || '未说明原因'}。不要重复尝试；先向用户说明。`, ok: false }
      }
    } catch { /* 钩子异常 fail-open */ }
  }

  if (!needConfirm) {
    const r = await runTool('apply_patch', { patch: patchText }, ctx)
    if (!explicit && perm === 'auto') {
      r.for_model = (r.for_model || '') + '\n（自动审核模式：新建文件已直接写入；之后覆盖已有文件仍会先请用户确认。）'
    }
    return r
  }

  const first = files[0]!
  const card: Cfg = {
    conv_id: convId,
    tool: name,
    ws: wsrow.name,
    path: files.length > 1 ? `${first.targetRel} 等 ${files.length} 个文件` : first.targetRel,
    paths: files.map((f) => f.targetRel),
    ...(files.length > 1 ? { batch: true } : {}),
    exists: first.existed,
    chars: plan.totalChars,
    preview: String(patchText).slice(0, 1500),
  }
  const approved = await waitConfirm(card, convId, name, emit, confirmTimeoutMs(freshCfg))
  if (!approved) {
    return {
      summary: '用户未批准写入',
      for_model: '用户拒绝（或超时未确认）了这次补丁写入（整份补丁未执行、未改动任何文件）。不要重复尝试同样的写入；先问清楚用户想怎么改。',
      ok: false,
    }
  }
  return runTool('apply_patch', { patch: patchText }, ctx)
}

// 命令执行确认闸门（main.py:10058+ 对齐：perm ask=弹确认卡展示命令全文；auto/full=放行）
export async function handleRunCommand(args: Cfg, convId: string, ctx: any, emit: (ev: any) => void): Promise<Cfg> {
  const wsrow = wsGet(ctx.store, String(ctx.body.ws_id || ''))
  if (!wsrow) {
    return {
      summary: '没有工作区',
      for_model: '当前会话没有绑定工作区，命令执行中止。请告诉用户先点输入栏的「工作区」按钮绑定一个文件夹。',
    }
  }
  const command = String(args.command || '').trim()
  if (!command) {
    return { summary: '缺少命令', for_model: 'ws_run_command 需要 command 参数（要执行的命令文本）。', ok: false }
  }
  /* 命令闸门按风险分级判定（needConfirmCommand）：
     auto 只放只读/普通命令，危险与碰密钥的仍弹卡——之前 auto 等于 bypass，rm -rf 都不问，
     和界面上写的「危险操作才问」对不上。acceptEdits 只放只读命令。
     档位实时重读配置，中途切换立即生效（与写文件闸门一致）。 */
  const freshCfg = loadConfig(ctx.cfgStore)
  const mode = officePermMode(ctx.body) || permMode(freshCfg)
  const perm = wsPerm(wsrow)
  const explicit = !!ctx.body?.office_perm_mode || !!String(freshCfg?.perm_mode || '').trim()
  const risk = commandRisk(command, String(args.kind || 'cmd')).level
  let needConfirm = explicit ? needConfirmCommand(mode as any, risk) : perm === 'ask'
  // 细粒度审批策略（approval_policy.command / .network）优先；network 类别单独配置，未配则回落 command
  const pol = approvalPolicy(freshCfg)
  const ov = risk === 'network' ? (pol.network ?? pol.command) : pol.command
  if (ov === 'deny') {
    return { summary: '命令被审批策略禁止', for_model: `当前审批策略禁止执行这类命令（风险等级：${risk}，approval_policy 拒绝）。请如实告诉用户，并改用不触碰该策略的做法。`, ok: false }
  }
  if (ov === 'auto') needConfirm = false
  else if (ov === 'ask') needConfirm = true
  if (needConfirm && sessionApproved(convId, 'ws_run_command')) needConfirm = false
  if (needConfirm && approvalsReviewer(freshCfg) === 'auto') {
    const rv = autoReviewDecision({ category: risk === 'network' ? 'network' : 'command', mode, risk, command })
    if (rv.decision === 'approve') needConfirm = false
  }
  if (needConfirm) {
    try {
      const hk = await runHooksAsync(freshCfg, 'permission_request', 'ws_run_command', { conv_id: convId, category: risk === 'network' ? 'network' : 'command', tool: 'ws_run_command', command: command.slice(0, 1200), risk })
      if (hk.block) {
        return { summary: '命令被钩子拦截', for_model: `permission_request 钩子拦截了这条命令：${hk.reason || '未说明原因'}。不要重复尝试；先向用户说明。`, ok: false }
      }
    } catch { /* 钩子异常 fail-open */ }
  }
  if (!needConfirm) return runTool('ws_run_command', args, ctx)
  const card: Cfg = {
    conv_id: convId,
    tool: 'ws_run_command',
    ws: wsrow.name,
    path: command.slice(0, 200),
    preview: command.slice(0, 1500),
  }
  const approved = await waitConfirm(card, convId, 'ws_run_command', emit, confirmTimeoutMs(freshCfg))
  if (!approved) {
    return {
      summary: '用户未批准执行',
      for_model: '用户拒绝（或超时未确认）了这条命令的执行。不要重复尝试同样的命令；先问清楚用户想怎么做。',
      ok: false,
    }
  }
  return runTool('ws_run_command', args, ctx)
}

// persistent 档专属「人工闸门守候」：遇到登录/扫码/验证码时，不碰键鼠，用本地 UIA 控件表与窗口状态检测，
// 用户完成验证后自动清除接管冷却并续跑；90s 超时或非 persistent 档则立即交还人类。
export async function execDesktopWithGateWatch(args: Cfg, convId: string, toolCtx: any, emit: (ev: any) => void, thinkLevel: string): Promise<Cfg> {
  // 纯模型模式：不做本地词表判定的自动闸门守候——是否等待人工环节由模型看帧自主决策（对齐 freefall/Skydive）
  if (isCuFreeMode()) return runTool('cu_desktop', args, toolCtx)
  const res = await runTool('cu_desktop', args, toolCtx)
  if (res?.ok === false) return res
  const action = String(args.action || '').toLowerCase()
  const procName = /process=([^\s。]+)/.exec(String(res?.for_model || ''))?.[1] || ''
  let gateHit = String(res?.for_model || '').includes('【人工闸门')
  // focus_app / launch / activate 内部已做闸门词表探测并在 for_model 带【人工闸门】标记（上方已检查）；不再重复跑 UIA tree 探针拖慢焦点切换
  if (!gateHit) return res

  emit({ cu: { phase: 'waiting_human', conv_id: convId, action: 'gate_watch', detail: '检测到需要登录/验证，请在电脑上操作（最长守候 90 秒），完成后自动继续…', ts: Date.now() } })
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 800))
    if (toolCtx?.body?.cancelled || computerUseStatus().aborted_until > Date.now()) break
    const probe = await runTool('cu_desktop', { action: 'tree', ...(procName ? { match: procName } : {}) }, toolCtx)
    if (!String(probe?.for_model || '').includes('【人工闸门') && detectHumanGate(String(probe?.for_model || '')) === '') {
      await resumeAfterHumanGate()
      emit({ cu: { phase: 'resumed', conv_id: convId, action: 'gate_watch', detail: '人工验证已完成，自动继续任务', ts: Date.now() } })
      return {
        ok: true, summary: '人工验证已完成',
        for_model: '用户已在电脑上完成登录/验证，主界面已就绪。请立即基于当前窗口继续执行原任务（如发送消息），不要重复启动应用或再次等待。',
      }
    }
  }
  emit({ cu: { phase: 'paused', conv_id: convId, action: 'gate_watch', reason: 'gate_timeout', summary: '已暂停：等待人工登录超时', ts: Date.now() } })
  return {
    ok: false, summary: '等待人工登录超时',
    for_model: '已守候 90 秒仍未完成登录/验证。请明确告知用户需要先手动完成登录，待用户回复“继续”后再接着执行原任务。',
  }
}

export function desktopNeedsConfirm(cfg: Cfg, convId: string, args: Cfg, dataDir = ''): boolean {
  if (!isComputerUseDangerous(args, dataDir)) return false
  const mode = permMode(cfg)
  const explicit = !!String(cfg?.perm_mode || '').trim()
  // 完全访问（bypass）档跳过确认；其余档位都确认（桌面操作影响面大，比写文件更该谨慎）
  const needConfirm = explicit ? mode !== 'bypass' : true
  return needConfirm && !sessionApproved(convId, 'cu_desktop')
}

export async function finalizeStreamedCuBatch(
  out: { results: Array<{ step: number; action: string; ok: boolean; detail?: any }>; aborted: string; paused?: string; total: number; elapsed_ms: number },
  toolCtx: any,
  convId = '',
  filmFrames: Array<{ url: string; label: string }> = [],
): Promise<Cfg> {
  const { results, aborted, paused, total, elapsed_ms } = out
  let stopKind: CuSegmentStopKind = ''
  if (paused) {
    stopKind = paused === 'visual_checkpoint' || paused === 'dialog_opened' || paused === 'expect_mismatch' ? paused : 'window_changed'
  } else if (aborted) {
    const lastExecuted = results.filter((r) => !r.detail?.skipped).slice(-1)[0]
    stopKind = out.aborted === 'human_takeover' || lastExecuted?.detail?.interrupted === 'human_takeover' ? 'human_takeover' : 'fail'
  }
  const dataDir = String(toolCtx?.cfgStore?.dataDir || '')
  const anyWrite = results.some((r) => r.ok && !r.detail?.skipped && isComputerUseDangerous({ action: r.action }, dataDir))
  let shot: Cfg | null = null
  if (anyWrite || stopKind) {
    try {
      shot = await captureCuSegmentFrame({ convId, dataDir, cfgStore: toolCtx?.cfgStore, logUsage: (entry: Cfg) => { try { toolCtx?.store?.logUsage?.(entry) } catch { /* 忽略 */ } } })
    } catch { /* 补帧失败不影响结果 */ }
  }
  const failed = results.find((r) => !r.ok && !r.detail?.skipped)
  const base = buildCuSegmentOutcome({
    results, total, elapsed: elapsed_ms, stopKind,
    stopText: aborted && !paused ? `${aborted}${failed?.detail?.summary ? `（${failed.detail.summary}）` : ''}` : '',
    shot,
  })
  return attachCuFilmstripToOutcome(base, filmFrames, shot)
}

// computer use 桌面操控闸门：截图/列窗口/读控件树/读剪贴板是只读，直接执行；
// 点击/输入/按键/滚动/拖拽/窗口/启动/批量写操作会改变桌面状态，走确认卡（安全默认值：默认权限也需要用户过目）。
export async function handleDesktopTool(args: Cfg, convId: string, toolCtx: any, emit: (ev: any) => void, thinkLevel = 'auto'): Promise<Cfg> {
  const action = String(args.action || '').toLowerCase()
  const freshCfg = loadConfig(toolCtx.cfgStore)
  const pol = approvalPolicy(freshCfg)
  const dangerous = isComputerUseDangerous(args, String(toolCtx?.cfgStore?.dataDir || ''))
  if (dangerous && pol.desktop === 'deny') {
    return { ok: false, summary: '桌面操作被审批策略禁止', for_model: '当前审批策略禁止桌面操控类操作（approval_policy.desktop=deny）。请如实告诉用户，并建议改用文件/命令等非桌面方式或调整审批策略。' }
  }
  if (pol.desktop === 'auto' || !desktopNeedsConfirm(freshCfg, convId, args, String(toolCtx?.cfgStore?.dataDir || ''))) {
    return execDesktopWithGateWatch(args, convId, toolCtx, emit, thinkLevel)
  }
  const stepBrief = (s: any) => {
    const sa = String(s?.action || '')
    if (sa === 'type') return `输入「${String(s.text || '').slice(0, 120)}」`
    if (sa === 'wechat_send') return `微信发消息给「${s.match || ''}」：「${String(s.text || '').slice(0, 120)}」`
    if (sa === 'click') return s.target ? `点击控件 ${s.target}` : `点击 (${s.x ?? 0}, ${s.y ?? 0})`
    if (sa === 'key') return `${Array.isArray(s.files) && s.files.length ? `粘贴 ${s.files.length} 个文件并` : ''}按键 ${[s.ctrl ? 'Ctrl' : '', s.alt ? 'Alt' : '', s.shift ? 'Shift' : '', s.win ? 'Win' : '', s.keys || ''].filter(Boolean).join('+')}`
    return `${sa} ${s.match || s.target || s.text || ''}`.trim()
  }
  const detail = action === 'type' ? String(args.text || '').slice(0, 400)
    : action === 'key' ? `${Array.isArray(args.files) && args.files.length ? `粘贴 ${args.files.length} 个文件并` : ''}按键 ${[args.ctrl ? 'Ctrl' : '', args.alt ? 'Alt' : '', args.shift ? 'Shift' : '', args.win ? 'Win' : '', String(args.keys || '')].filter(Boolean).join('+')}`
    : action === 'click' ? (args.target ? `控件 ${args.target}（UIA/坐标）` : `坐标 (${args.x ?? 0}, ${args.y ?? 0}) ${args.button ? '右键' : '左键'}${args.clicks > 1 ? ' ×' + args.clicks : ''}`)
    : action === 'scroll' ? `在 (${args.x ?? 0}, ${args.y ?? 0}) 滚动 ${args.delta ?? -3} 格`
    : action === 'drag' ? `从 (${args.x ?? 0}, ${args.y ?? 0}) 拖到 (${args.to_x ?? 0}, ${args.to_y ?? 0})`
    : action === 'activate' || action === 'window' ? `${args.op || '激活'}「${String(args.match || '')}」`
    : action === 'launch' ? String(args.path || args.target || '')
    : action === 'uia' ? `${args.op || 'invoke'} 控件 ${args.target || ''} ${args.text || ''}`
    : action === 'batch' ? (Array.isArray(args.steps) ? args.steps.slice(0, 8).map((s: any, i: number) => `${i + 1}. ${stepBrief(s)}`).join('\n') : '批量操作')
    : action === 'clipboard' ? String(args.text || '').slice(0, 400)
    : JSON.stringify(args).slice(0, 400)
  const card: Cfg = {
    conv_id: convId,
    tool: 'cu_desktop',
    ws: '真实桌面',
    path: `桌面操作 · ${action}`,
    preview: detail,
  }
  try {
    const hk = await runHooksAsync(freshCfg, 'permission_request', 'cu_desktop', { conv_id: convId, category: 'desktop', tool: 'cu_desktop', action, detail: detail.slice(0, 800) })
    if (hk.block) {
      return { ok: false, summary: '桌面操作被钩子拦截', for_model: `permission_request 钩子拦截了这次桌面操作：${hk.reason || '未说明原因'}。不要重复尝试；先向用户说明。` }
    }
  } catch { /* 钩子异常 fail-open */ }
  const approved = await waitConfirm(card, convId, 'cu_desktop', emit, confirmTimeoutMs(freshCfg))
  if (!approved) {
    return {
      ok: false,
      summary: '用户未批准桌面操作',
      for_model: '用户拒绝（或超时未确认）了这次桌面操作。不要重复尝试；先问清楚用户想怎么做。',
    }
  }
  return execDesktopWithGateWatch(args, convId, toolCtx, emit, thinkLevel)
}

// ws_browser：优先在服务端独立无头 Chrome 的同一页面会话里执行 eval/click/key 与截图（不依赖桌面窗口可见性）；
// Chrome 不可用时回落桌面右侧「预览」面板 postMessage 桥（动作事件立即经 SSE 推给 PanelPreview，再 POST 回 /api/browser/state）。
export async function handleBrowserTool(args: Cfg, convId: string, emit: (ev: any) => void, ctx?: { wsId?: string; cfgStore?: any }): Promise<Cfg> {
  const action = String(args.action || 'status').trim().toLowerCase()
  const ACT = new Set(['key', 'click', 'eval', 'play', 'stop', 'status', 'screenshot', 'view'])
  if (!ACT.has(action)) {
    return { summary: '未知动作', for_model: `ws_browser 动作「${action}」不存在。可用：key / click / eval / play / stop / status / screenshot / view。`, ok: false }
  }
  const shotAct = action === 'screenshot' || action === 'view'
  const evalWantsShot = action === 'eval' && args.screenshot === true
  const expectShot = shotAct || evalWantsShot
  const cdpArgs: Cfg = { ...args }
  const wsId = String(ctx?.wsId || '')
  const ticket = wsId && ctx?.cfgStore ? previewTicketFor(ctx.cfgStore, wsId) : ''
  if (!String(cdpArgs.url || '').trim()) {
    const snap = getConvPreviewSnapshot(convId)
    if (ticket && snap.lastHtmlRel) {
      const u = `/api/preview/${ticket}/${wsId}/${snap.lastHtmlRel}`
      const curPath = (snap.url.startsWith('http') ? (() => { try { return new URL(snap.url).pathname } catch { return '' } })() : snap.url).split('?')[0] || ''
      if (!curPath.endsWith('/' + snap.lastHtmlRel.replace(/^\/+/, ''))) {
        notePreviewOpened(convId, u)
        cdpArgs.url = u
      }
    }
  } else {
    const raw = String(cdpArgs.url).trim().replace(/\\/g, '/')
    if (!/^https?:\/\//i.test(raw) && !raw.startsWith('/') && ticket) {
      cdpArgs.url = `/api/preview/${ticket}/${wsId}/${raw.replace(/^\/+/, '')}`
    }
  }

  const snap0 = getConvPreviewSnapshot(convId)
  const hasKnownPage = !!String(cdpArgs.url || '').trim() || !!snap0.url || !!(ticket && snap0.lastHtmlRel)
  // 没有已知目标页面时不截 about:blank 空白页：直接回落右侧 UI 预览桥截当前预览面板
  let st = hasKnownPage ? await runCdpBrowserAction(convId, cdpArgs) : null
  if (!st) {
    const runBridge = async (payloadArgs: Cfg, wantShotImg: boolean, ms: number) => {
      const bridgeId = `br_${randomBytes(8).toString('hex')}`
      emit({ browser: { ...payloadArgs, conv_id: convId, bridge_id: bridgeId } })
      return requestBrowserState(convId, ms, bridgeId, wantShotImg)
    }
    const shotPreJs = shotAct ? String(args.js || '').trim() : ''
    if (evalWantsShot || shotPreJs) {
      const preSt = await runBridge({ ...args, action: 'eval', screenshot: false, ...(shotPreJs ? { js: shotPreJs } : {}) }, false, 8000)
      if (!preSt) {
        st = null
      } else if (preSt.error) {
        st = preSt
      } else {
        const shSt = await runBridge({ ...args, action: 'screenshot' }, true, 15000)
        st = shSt
          ? { ...shSt, eval_result: preSt.eval_result !== undefined ? preSt.eval_result : shSt.eval_result, error: shSt.error || '' }
          : { ...preSt, error: '预览桥截图超时未回执' }
      }
    } else {
      st = await runBridge(args, shotAct, shotAct ? 15000 : 8000)
    }
    if (!st) {
      return {
        summary: '自检浏览器与预览桥均未回传',
        page_errors: [],
        for_model: `本次没有拿到浏览器自检回执（不代表用户看不到页面，右侧预览可能仍在正常展示）。不要连续刷相同失败截图空转；若刚改过代码或页面状态可稍后重试一次 ws_browser ${action}。也不要运行 npm install puppeteer/playwright、探测 Program Files 或自写脚本下载浏览器。若多次环境性失败仍无回执，直接交付当前文件并如实说明截图验证缺口，请用户看右侧预览效果。`,
        ok: false,
      }
    }
    if (!st.page_errors && Array.isArray(st.log)) {
      st.page_errors = st.log.filter((l) => /ONERROR|REJECT|^ERROR /.test(String(l))).map(String).slice(-10)
    }
  }
  const lines: string[] = []
  if (st.control) {
    lines.push(`操作权：${st.control === 'user' ? '用户已接管（你的动作会被拦下，等用户交还或请他点「交还给 AI」）' : st.control === 'ai' ? 'AI 操作中' : '空闲'}`)
  }
  if (st.url) lines.push(`页面：${st.url}`)
  if (typeof st.score === 'number') lines.push(`分数/状态值：${st.score}`)
  if (st.title) lines.push(`标题：${st.title}`)
  if (st.eval_result !== undefined) {
    const er = String(st.eval_result)
    lines.push(`eval 结果：${er.length > 4000 ? `${er.slice(0, 4000)}…（已截断，原 ${er.length} 字，请缩小查询范围或只返回关键字段）` : er}`)
  }
  if (st.error) lines.push(`动作错误：${st.error}`)
  if (Array.isArray(st.page_errors) && st.page_errors.length) lines.push(`页面运行报错（需修复）：${st.page_errors.slice(0, 8).join(' | ')}`)
  if (Array.isArray(st.log) && st.log.length) lines.push(`运行日志（末 20 条）：\n${st.log.slice(-20).join('\n')}`)
  if (st.text) lines.push(`页面文本：${st.text.slice(0, 800)}`)
  const out: Cfg = {
    summary: `浏览器 ${action}${typeof st.score === 'number' ? ' · 分数 ' + st.score : ''}`,
    for_model: `【自检浏览器】action=${action} ${st.error ? '未完成' : '已执行'}。\n${lines.join('\n')}`,
    ok: !st.error,
    page_errors: st.page_errors || [],
    label: '预览 › ' + action,
  }
  if (expectShot) {
    if (st.screenshot && !st.error) {
      out.ok = true
      out.model_images = [{ url: st.screenshot }]
      out.for_model = `【自检浏览器】已附最新渲染截图（含 Canvas/WebGL 与页面 UI 合成画面，下方附页面文本与报错）。\n${lines.join('\n')}\n请直接对照检查：①主体完整入镜且构图突出（不被边缘切掉或前景遮挡）；②曝光不过曝发白洗平、不死黑；③材质细节清晰有层次；④文字与背景对比度足够且不被裁切。要检查动画其它时刻/机位，下一次直接用 action=screenshot 带 js 参数先改状态再截图（一次调用完成），或用 action=eval 加 screenshot:true。${/正在加载|正在唤醒|加载中/.test(String(st.text || '')) ? '\n注意：页面文本仍含加载中字样，若画面看着像加载层可稍后传 settle_ms=3000 再截一次确认。' : ''}`
    } else {
      out.ok = false
      out.for_model = `预览截图本次未成功（${st.error || '截图通道未返回图像'}）。\n${lines.join('\n')}\n不要连续刷相同失败截图空转；若刚修改了文件（会自动重载最新代码）或刚修复了上方报错，可以再截图复检。不要运行 npm install puppeteer/playwright、探测 Program Files 或自写脚本下载浏览器。若多次尝试仍拿不到截图，直接交付现有文件给用户看右侧预览，并如实说明未拿到自检截图。`
    }
  }
  return out
}

// ask_choice 方案卡（main.py:10089-10163 对齐）
export async function handleAskChoice(args: Cfg, convId: string, emit: (ev: any) => void, ctx?: any): Promise<Cfg> {
  const rawOpts = Array.isArray(args.options) ? args.options : []
  const opts: any[] = []
  for (let i = 0; i < rawOpts.length && opts.length < 6; i++) {
    const o = rawOpts[i]
    if (!o || typeof o !== 'object') continue
    const title = String(o.title || '').trim()
    if (!title) continue
    opts.push({
      id: String(o.id || String.fromCharCode(97 + i)).slice(0, 24),
      title: title.slice(0, 60),
      detail: String(o.detail || '').slice(0, 300),
      recommended: !!o.recommended,
    })
  }
  if (opts.length && !opts.some((o) => o.recommended)) opts[0]!.recommended = true
  const question = String(args.question || '').trim().slice(0, 300) || '请选择一个方案'
  if (opts.length < 2) {
    return {
      summary: '选项不足',
      for_model: 'ask_choice 至少需要 2 个有效选项。请改为直接问用户想要什么，不要重复调用。',
      ok: false,
    }
  }
  const card: Cfg = {
    conv_id: convId,
    question,
    options: opts,
    context: String(args.context || '').slice(0, 600),
    allow_custom: args.allow_custom !== false,
    ws: '',
  }
  if (args.background === true) {
    // 后台提问：立刻返回，卡片留在界面；用户作答后由 onBgChoiceAnswered 自动续跑送回答案
    const cid = randomBytes(6).toString('hex')
    card.id = cid
    card.background = true
    registerBgChoice({ id: cid, convId, question, options: opts, ts: Date.now() })
    emit({ choice: card })
    return {
      ok: true,
      summary: `后台提问已发出（${cid}）`,
      for_model: `问题已作为后台卡片展示给用户（ID=${cid}）。你可以先继续做别的，不必等待；用户作答后答案会自动送回，届时再据此继续。`,
      label: '后台提问',
      background_choice_id: cid,
    }
  }
  const chosen = await waitChoice(card, emit, confirmTimeoutMs(ctx?.cfgStore ? loadConfig(ctx.cfgStore) : null))
  if (chosen === null) {
    return {
      summary: '用户未选择',
      for_model: '用户超时未选择或取消了选择。不要替他拍板；用一句话问他倾向哪个方案，等他回答。',
      ok: false,
    }
  }
  const custom = String(chosen.custom || '').trim()
  const pickId = String(chosen.option_id || '')
  const picked = opts.find((o) => o.id === pickId)
  let human: string
  if (custom) human = '用户没有选预设方案，而是自定义回答：' + custom.slice(0, 800)
  else if (picked) {
    human = `用户选择了方案「${picked.title}」（id=${picked.id}）。`
    if (picked.detail) human += `方案说明：${picked.detail}`
  } else human = '用户取消了选择，没有给出答案。'
  if (custom || picked) human += ' 这是最终拍板：直接按这个决定继续执行，不要就同一决定再调 ask_choice 追问确认。'
  return { summary: human.slice(0, 120), for_model: human, ok: true, choice: chosen }
}
