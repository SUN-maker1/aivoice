import { nextTick } from 'vue'
import {
  state,
  live,
  ui,
  toast,
  sendQueue,
  saveStore,
  pushUndoSnapshot,
  activeConv,
  newConv,
  hooks,
  reduceMotion,
  type Msg,
  type Conv,
  type ResumeTask,
  type Source,
  type Usage,
} from './state'
import { mdToHtml } from './md'
import { revealDrainFrameChars, revealFrameChars } from './revealPace'
import { createScrollFollow } from './scrollFollow'
import { enqueueServerAudio, enqueueSpeechChunk, stopSpeaking, waitTtsIdle } from './tts'
import { openSettings, apiHeaders, withToken } from './api'
import { playDoneSound } from './sound'
import { shrinkDataUrl } from './images'
import { activeModel, activeModelMeta, modelMeta } from './models'


/** 手动 /compact：直接调后端真实压缩接口（原文先落盘存档、可撤销） */
export async function compactConversationNow(convId: string): Promise<void> {
  const conv = state.convs.find((c: Conv) => c.id === convId)
  if (!conv) return
  if ((state as any).streaming || (state as any).streamingConvIds?.includes?.(convId)) {
    toast('正在生成回答，请等本轮结束后再压缩上下文')
    return
  }
  const model = activeModel()?.model || undefined
  try {
    const cleanMsgs = conv.messages
      .filter((m: Msg) => !m.error && (m.role === 'user' || m.role === 'assistant'))
      .map((m: Msg) => ({ role: m.role, content: m.content || '' }))
    const res = await fetch(withToken('/api/chat/compact'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ conv_id: conv.id, messages: cleanMsgs, keep: 6, model }),
    })
    const body = await res.json().catch(() => null)
    if (!body?.ok || !(Number(body.cutCount) > 0) || !String(body.digest || '').trim()) {
      toast(body?.message || body?.error || '当前上下文无需压缩或压缩失败，历史未改动')
      return
    }
    const cleanMsgs2 = conv.messages.filter((m: Msg) => !m.error && (m.role === 'user' || m.role === 'assistant'))
    const tail = cleanMsgs2.slice(Number(body.cutCount))
    if (!tail.length) { toast('当前上下文无需压缩，历史未改动'); return }
    pushUndoSnapshot(conv.id)
    const digestMsg: Msg = { role: 'assistant', content: '【前情提要（自动压缩）】\n' + body.digest, ts: Date.now() }
    conv.messages = [digestMsg, ...tail]
    saveStore()
    toast('上下文已压缩（可用撤销恢复）')
  } catch (e: any) {
    toast('压缩上下文失败，历史未改动：' + String(e?.message || e).slice(0, 60))
  }
}

export function splitSentences(buf: string, force: boolean) {
  const parts: string[] = []
  let rest = buf
  const re = /[^。！？!?\n]*[。！？!?\n]+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(rest)) !== null) parts.push(m[0])
  const consumed = parts.join('').length
  rest = rest.slice(consumed)
  // 第一段不必等句号：攒够一段就先在逗号处断开，让 TTS 早点出声
  if (!parts.length && rest.length >= 16) {
    const cut = Math.max(rest.lastIndexOf('，', 16), rest.lastIndexOf('、', 16), rest.lastIndexOf(',', 16))
    if (cut >= 6) {
      parts.push(rest.slice(0, cut + 1))
      rest = rest.slice(cut + 1)
    }
  }
  if (force && rest.trim()) {
    parts.push(rest)
    rest = ''
  }
  return { parts, rest }
}

const scrollFollow = createScrollFollow({
  reducedMotion: () => matchMedia('(prefers-reduced-motion: reduce)').matches,
})
export function markProgrammaticScroll(ms = 160) {
  scrollFollow.markProgrammatic(ms)
}
export function isProgrammaticScroll() {
  return scrollFollow.isProgrammatic()
}

/** 非 force 只在 ui.stick 为 true 时滚底；传 convId 时仅允许当前可见对话滚底（跨会话互斥），rAF 执行前也会复核归属。 */
export function scrollToBottom(force = false, smooth = false, convId?: string) {
  if (convId !== undefined && convId !== state.activeId) return
  const sc = document.querySelector<HTMLElement>('#scroller')
  const owned = () => convId === undefined || convId === state.activeId
  const ok = scrollFollow.scrollToBottom(sc, {
    force,
    smooth,
    getStick: () => ui.stick && owned(),
    setStick: (v) => { if (!owned()) return; ui.stick = v; if (v) ui.lastUserScrollAt = 0 },
  })
  if (!ok) { updateJumpLatest(); return }
  ui.jumpLatest = false
}

export function pauseFollowBottom() {
  ui.stick = false
  ui.lastUserScrollAt = Date.now()
  const sc = document.querySelector<HTMLElement>('#scroller')
  // 不在这里回写 scrollTop，避免打断原生惯性滚动；仅取消排队跟随帧（必要时中止 smooth 跟随）
  scrollFollow.stop(sc)
  updateJumpLatest()
}

export function updateJumpLatest() {
  const conv = activeConv()
  ui.jumpLatest = !ui.stick && !!(conv && conv.messages.length)
}

/** 按展开/收起或前插锚定算出的目标位置落滚动：取消未执行的跟随帧、显式设定 stick、程序滚动不触发上滚判定。 */
export function applyScrollPlan(top: number, stick: boolean) {
  scrollFollow.stop()
  ui.stick = stick
  ui.lastUserScrollAt = stick ? 0 : Date.now()
  const sc = document.querySelector<HTMLElement>('#scroller')
  if (sc) {
    scrollFollow.markProgrammatic(240)
    const maxTop = Math.max(0, sc.scrollHeight - sc.clientHeight)
    const target = Math.max(0, Math.min(top, maxTop))
    if (typeof sc.scrollTo === 'function') {
      try { sc.scrollTo({ top: target, behavior: 'auto' }) } catch { sc.scrollTop = target }
    }
    if (Math.abs(sc.scrollTop - target) > 1) sc.scrollTop = target
  }
  updateJumpLatest()
}

export interface SendOpts {
  images?: string[]
  /** 文件附件（已解析为文本） */
  files?: { name: string; chars: number; truncated?: boolean; text: string }[]
  resume?: boolean
  continue?: boolean
  convId?: string
  taskId?: string
  then?: () => void
  /** 编辑重发：把第 index 条用户消息改成 content，丢弃它之后的所有消息 */
  editIndex?: number
}

function upsertResumeTask(conv: Conv, taskId: string, cursor = 0) {
  if (!taskId) return null
  if (!conv.resumeTasks) conv.resumeTasks = []
  let task = conv.resumeTasks.find((item) => item.taskId === taskId)
  if (!task) {
    task = { taskId, cursor: 0, startedAt: Date.now(), status: 'pending' }
    conv.resumeTasks.push(task)
  }
  task.cursor = Math.max(task.cursor || 0, cursor || 0)
  task.status = 'pending'
  saveStore(true)
  return task
}

function updateResumeTaskCursor(conv: Conv, taskId: string | null, cursor: number) {
  if (!taskId || !Number.isFinite(cursor)) return
  const task = conv.resumeTasks?.find((item) => item.taskId === taskId)
  if (task) task.cursor = Math.max(task.cursor || 0, cursor)
}

function removeResumeTask(conv: Conv, taskId: string | null) {
  if (!taskId || !conv.resumeTasks?.length) return
  const next = conv.resumeTasks.filter((item) => item.taskId !== taskId)
  if (next.length === conv.resumeTasks.length) return
  conv.resumeTasks = next
  saveStore(true)
}

function expireResumeTask(conv: Conv, taskId: string | null) {
  if (!taskId) return
  const task: ResumeTask | undefined = conv.resumeTasks?.find((item) => item.taskId === taskId)
  if (!task || task.status === 'expired') return
  task.status = 'expired'
  saveStore(true)
}

export async function resumeStoredTasks(convId = '') {
  if (!state.cfg.has_key && !state.cfg.api_key) return
  if (state.streaming || document.hidden || (typeof navigator !== 'undefined' && !navigator.onLine)) return
  const attempted = new Set<string>()
  while (!state.streaming && !document.hidden && (typeof navigator === 'undefined' || navigator.onLine)) {
    let target: { conv: Conv; task: ResumeTask } | null = null
    for (const conv of state.convs) {
      if (convId && conv.id !== convId) continue
      const task = conv.resumeTasks?.find(
        (item) => !attempted.has(item.taskId) && (item.status === 'pending' || (!!convId && item.status === 'expired')),
      )
      if (task) {
        target = { conv, task }
        break
      }
    }
    if (!target) break
    attempted.add(target.task.taskId)
    await sendMessage('', { resume: true, convId: target.conv.id, taskId: target.task.taskId })
  }
}

/** 编辑一条已发送的用户消息并重新生成（对齐 ChatGPT 的 Edit Message），旧回答存为分支 */
export function editAndResend(index: number, content: string, images?: string[]) {
  const conv = activeConv()
  if (!conv || state.streaming) return
  const target = conv.messages[index]
  if (!target || target.role !== 'user') return
  // 旧回答存为该消息的分支（可随时切换回来）
  if (index + 1 < conv.messages.length && conv.messages[index + 1].role === 'assistant') {
    const old = conv.messages[index + 1]
    if (!target.branches) target.branches = []
    if (!target.branches.includes(old)) target.branches.push(old)
    target.activeBranch = target.branches.indexOf(old)
  }
  conv.messages.splice(index) // 丢弃这条及之后所有消息
  target.content = content
  if (images) target.images = images.length ? images : undefined
  conv.messages.push(target)
  saveStore()
  // resume 模式不会重复插入用户消息，直接按当前历史重新生成
  sendMessage('', { resume: true })
}

/** 生图直通：不走对话模型，直接调 /api/images，图片落在助手消息里 */
async function sendImageGen(conv: Conv, prompt: string, model: string) {
  const um: Msg = { role: 'user', content: prompt, ts: Date.now() }
  conv.messages.push(um)
  if (conv.title === '新对话') {
    conv.title = prompt.slice(0, 18) + (prompt.length > 18 ? '…' : '')
  }
  conv.ts = Date.now()
  saveStore()
  nextTick(() => scrollToBottom(true, false, conv.id))

  live.active = true
  live.text = ''
  live.note = '正在生成图片…'
  live.thinking = true
  live.streaming = false
  live.error = ''
  state.streaming = true

  let images: string[] | null = null
  let error = ''
  try {
    const res = await fetch(withToken('/api/images'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prompt, model: model || undefined }),
    })
    const j = await res.json().catch(() => null)
    if (j?.ok && Array.isArray(j.images) && j.images.length) {
      const shrunk: string[] = []
      for (const u of j.images) {
        try {
          shrunk.push(await shrinkDataUrl(u, 1024, 0.85))
        } catch {
          shrunk.push(u)
        }
      }
      images = shrunk
    } else {
      error = j?.error || '生图失败'
    }
  } catch (e: any) {
    error = e?.message || String(e)
  }

  if (images) {
    conv.messages.push({ role: 'assistant', content: '', ts: Date.now(), images })
    if (ui.voiceOpen) {
      ui.voiceDim = false
      ui.voiceText = '图片画好了'
    }
  } else {
    conv.messages.push({ role: 'assistant', content: '', error, ts: Date.now() })
  }
  live.active = false
  live.note = ''
  live.runningTool = null
  live.prep = null
  live.thinking = false
  state.streaming = false
  conv.ts = Date.now()
  saveStore(true)
  nextTick(() => scrollToBottom(false, false, conv.id))
}

export async function sendMessage(text: string, opts: SendOpts = {}) {
  const content = (text || '').trim()
  const images = (opts.images || []).slice()
  const files = (opts.files || []).slice()
  const resuming = !!opts.resume
  if (!resuming && ((!content && !images.length && !files.length) || state.streaming)) return
  if (resuming && state.streaming) return
  // 输入框引用的技能：插件引用不当技能注入，仅技能引用随消息落库展示
  const skillRef = opts.taskId ? '' : state.pendingSkill?.kind === 'plugin' ? '' : (state.pendingSkill?.name || '')


  if (!state.cfg.has_key && !state.cfg.api_key) {
    openSettings(true)
    toast('请先配置模型接口')
    return
  }

  let conv = opts.convId ? state.convs.find((item) => item.id === opts.convId) : activeConv()
  if (!conv && opts.convId) return
  if (!conv) conv = newConv()

  stopSpeaking()

  const wantServerTts = !!(ui.voiceOpen && state.speakOn && state.cfg.tts_model)
  const usedModel = opts.taskId ? null : state.nextModel
  live.requestedModel = usedModel?.model || String(state.cfg.active?.model || state.cfg.model || '')
  live.runtimeModel = null
  if (!opts.taskId) state.nextModel = null // 临时模型只用于这一条

  // 生图直通：下一条消息直接走 /api/images，不走对话模型
  if (state.imageGen && !resuming && content) {
    state.imageGen = false
    await sendImageGen(conv, content, usedModel?.model || '')
    return
  }

  if (resuming) {
    while (
      conv.messages.length &&
      conv.messages[conv.messages.length - 1].role === 'assistant' &&
      !conv.messages[conv.messages.length - 1].content
    ) {
      conv.messages.pop()
    }
  } else {
    pushUndoSnapshot(conv.id)
    const um: Msg = { role: 'user', content, ts: Date.now() }
    if (images.length) um.images = images
    if (files.length) um.files = files
    if (skillRef) um.skill = skillRef
    conv.messages.push(um)
    if (conv.title === '新对话') {
      const t = content || '图片'
      conv.title = t.slice(0, 18) + (t.length > 18 ? '…' : '')
    }
  }
  const lastMsg = conv.messages[conv.messages.length - 1]
  const continuationTarget: Msg | null =
    resuming && lastMsg?.role === 'assistant' && (opts.continue || !!opts.taskId) ? lastMsg : null
  if (continuationTarget?.error) continuationTarget.error = undefined
  saveStore()
  if (conv.id === state.activeId) ui.stick = true
  // 用户消息刚插进列表就先贴一次底：等首字往往要 1s+，这段时间里
  // 输入框（尤其键盘弹起时）会把刚发的消息挡住半截。
  nextTick(() => scrollToBottom(true, false, conv.id))

  live.active = true
  live.text = continuationTarget?.content || ''
  live.reasoning = ''
  live.sources = null
  live.usage = null
  live.error = ''
  live.note = ''
  live.runningTool = null
  live.prep = null
  live.thinking = true
  live.streaming = true
  live.reasoningStart = null
  live.reasoningDur = null
  live.reasoningSec = 0
  live.todo = null
  live.activity = []
  live.wsFiles = null
  // ★ 清空上一轮的可视化卡片：否则新问题刚发出去，live 行会立刻把上一次的图渲染出来，
  //   看起来像「没过模型就弹图」。每个问题必须从零开始。
  live.widgets = null
  // 带图消息的「查看图像」行不再发送瞬间就记：等模型真正开始输出（首个思考/正文 token）再补，
  // 否则用户刚点发送就弹出「正在查看 1 张图像」，看着像没思考就先看图。见下方 markImageViewed。
  let imageActPushed = false
  const markImageViewed = () => {
    if (imageActPushed || resuming || !images.length) return
    imageActPushed = true
    live.activity.push({
      kind: '图像',
      label: `已查看 ${images.length} 张图像`,
      ok: true,
      ts: Date.now(),
      tl: 0,
    })
  }
  live.thinkSegs = []
  live.ctxPrompt = 0
  live.ctxBreakdown = null
  let segStartAt = Date.now()
  /* 每段思考各自的文本起点：分段落盘时切出属于这一段的内容，
     时间线里每段「思考过程」展开是自己那段，而不是整份思考链 */
  let segStartLen = 0
  let segStartTl = 0
  live.bashRunning = false
  live.editRunning = false
  ;(ui as any).bashLogs = []

  state.streaming = true
  state.streamingConvId = conv.id
  if (ui.voiceOpen) ui.phase = 'thinking'

  // 回答耗时：流式期间每秒跳动，结束后随消息落库，在回答下方显示
  const t0 = Date.now()
  live.elapsedSec = 0
  const secTimer = setInterval(() => {
    live.elapsedSec = Math.round((Date.now() - t0) / 1000)
    // 思考的实时秒数：开始思考后跳动，正文一出由 reveal() 定格成 reasoningDur
    if (live.reasoningStart && live.reasoningDur === null) {
      live.reasoningSec = Math.max(1, Math.round((Date.now() - live.reasoningStart) / 1000))
    }
  }, 1000)

  const ctrl = new AbortController()
  state.abort = ctrl

  let full = opts.taskId ? '' : continuationTarget?.content || ''
  let shown = ''
  let reasoningFull = ''
  let speakBuf = ''
  let errored: string | null = null
  let sources: Source[] | null = null
  let toolImages: string[] | null = null
  let wsFiles: { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffFull?: { t: string; s: string }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[] | null = null
  let usageInfo: Usage | null = null
  let raf: number | null = null
  let drainResolve: (() => void) | null = null
  /* heldText 仅作兜底缓冲（正文已随到随出直进 full）；lastReasoningAt 用于思考段计时 */
  let heldText = ''
  let lastReasoningAt = 0
  /* 正文一旦开始显示，后续再来的工具 running 事件只记进 activity 时间线，
     不再把 live 行切回「正在修改/执行命令」——否则正文都出来了又弹回操作状态 */
  let bodyRevealed = false
  /* 服务端回炉（nudge/loop/verify_nudge）要求清空半成品正文时，不立刻把屏幕上的正文抹掉——
     否则用户会看到「正文写了一半→突然消失→只剩思考链」的回退。改为打一个标记，
     等新一轮正文 delta 真正到达时再一次性替换，视觉上始终有内容，不闪回。 */
  let resetPending = false

  /* tl（事件发生时正文已输出长度）是时间线把思考/工具插回正文原位的锚点。
     正文被清空重写（nudge / turn_reset / verify_nudge）或被 loop 截断后，旧 tl 会超出最终正文长度，
     收流定稿时 blocks 把所有行都钳到正文末尾 → 整段正文跑到最上面、思考链和工具全掉到最下面。
     这里在正文回退的同时把已有事件的 tl 一起回退（清空→0，截断→min(tl, 新长度)）。 */
  const clampTimelineTl = (cap: number) => {
    const max = Math.max(0, cap)
    for (const a of live.activity) if (typeof a.tl === 'number' && a.tl > max) a.tl = max
    for (const s of live.thinkSegs) if (typeof s.tl === 'number' && s.tl > max) s.tl = max
    for (const w of (live.widgets || []) as { tl?: number }[]) if (typeof w.tl === 'number' && w.tl > max) w.tl = max
  }

  const reveal = (piece: string) => {
    if (!piece) return
    if (resetPending) {
      shown = ''
      live.text = ''
      resetPending = false
    }
    bodyRevealed = true
    shown += piece
    live.text = shown
    live.thinking = false
    live.note = ''
    live.runningTool = null
    live.prep = null
    live.bashRunning = false
    live.editRunning = false
    // 正文开始 = 思考结束：把思考耗时定格（首个正文片段时算一次）
    if (live.reasoningStart && live.reasoningDur === null) {
      live.reasoningDur = Math.max(1, Math.round((Date.now() - live.reasoningStart) / 1000))
    }
    if (ui.voiceOpen && !(state.speakOn && state.cfg.tts_model)) {
      ui.voiceDim = false
      ui.voiceText = shown.length > 180 ? '…' + shown.slice(-180) : shown
    }
    const { parts, rest } = splitSentences(speakBuf + piece, false)
    speakBuf = rest
    if (parts.length) {
      const batch = parts.join('').replace(/\n+/g, ' ').trim()
      if (batch && state.speakOn && ui.voiceOpen && !wantServerTts) enqueueSpeechChunk(batch)
    }
    scrollToBottom(false, false, conv.id)
  }

  /* Codex `frameTextDeltaQueue`（oLe）式帧节奏（对齐桌面端 revealPace.ts）：网络 chunk 先合进 full 缓冲，
     rAF 每帧按「基础 200 字/秒 + 积压自适应加速」从缓冲里匀速排水——突发大 chunk 摊成连续水流，
     绝不「一大段瞬现」；流式单帧上限 15 字，收流后排水上限 30 字/帧（模型说完后文字再流 ~1s 是 Codex 同款特性）。
     之前「每帧直接吐 full.slice(shown.length)」的写法把网络节奏 1:1 播放出来，突发即瞬现。
     切后台或系统减少动态效果时直接吐出，TTS 队列不饿着。 */
  const paint = () => {
    if (resetPending && full.length > 0) shown = ''
    if (shown.length >= full.length) {
      if (drainResolve) {
        const done = drainResolve
        drainResolve = null
        done()
      }
      return
    }
    if (document.hidden || reduceMotion) {
      reveal(full.slice(shown.length))
      return
    }
    if (raf !== null) return
    raf = requestAnimationFrame(() => {
      raf = null
      const backlog = full.length - shown.length
      const n = drainResolve ? revealDrainFrameChars(backlog) : revealFrameChars(backlog)
      if (backlog > 0 && n > 0) {
        reveal(full.slice(shown.length, shown.length + n))
        paint()
      } else if (drainResolve) {
        const done = drainResolve
        drainResolve = null
        done()
      }
    })
  }

  /** 网络收完后等渲染追平再结束（rAF 停走时有 3s 兜底直接吐完） */
  const drainText = () => {
    if (resetPending && full.length > 0) shown = ''
    if (shown.length >= full.length) return Promise.resolve()
    return new Promise<void>((resolve) => {
      drainResolve = resolve
      setTimeout(() => {
        if (!drainResolve) return
        reveal(full.slice(shown.length))
        const done = drainResolve
        drainResolve = null
        done()
      }, 3000)
      paint()
    })
  }

  /** 中断/报错落盘：即使正文还没吐出来，也保留已执行的工具轨迹，供下一轮「1 / 继续」断点续跑 */
  const fillInterrupted = (am: Msg, errMsg: string | undefined, how: 'stopped' | 'error'): Msg => {
    am.interrupted = how
    if (errMsg) am.error = errMsg
    if (sources) am.sources = sources
    if (toolImages && toolImages.length) am.images = toolImages
    if (wsFiles && wsFiles.length) am.wsFiles = wsFiles
    if (reasoningFull.trim()) {
      am.reasoning = reasoningFull
      if (live.reasoningDur != null) am.reasoningDur = live.reasoningDur
    }
    if (live.todo && live.todo.length) am.todo = live.todo.map((x) => ({ ...x }))
    if (live.activity.length) am.activity = live.activity.map((x) => ({ ...x }))
    return am
  }

  try {
    // 插件中心「引用到对话」：随本条消息把技能名带给服务端（服务端直接注入技能全文），用后即清
    // 插件引用只是输入框标识，不当技能去服务端注入（插件名不是技能名）
    if (!opts.taskId) state.pendingSkill = null
    const payload = {
      search: 'auto',
      voice: !!ui.voiceOpen,
      tts: wantServerTts,
      // 工具常开：这是 agent 和聊天机器人的分界线，不再提供关闭入口
      tools: true,
      conv_id: conv.id,
      // 绑定了工作区的对话：把 ws_id 带给服务端，AI 才有工作区文件工具（读目录/读文件/写文件）
      ws_id: conv.ws || undefined,
      voice_len: state.voiceLen,
      skill: skillRef || undefined,
      model: usedModel?.model || undefined,
      agent_models: Object.keys(state.agentModels).length ? state.agentModels : undefined,
      thinking: usedModel
        ? modelMeta(usedModel.provider, usedModel.model).thinking
        : activeModelMeta().thinking,
      messages: conv.messages
        .filter((m) => !m.error && (m.role === 'user' || m.role === 'assistant'))
        .map((m) => {
          let text = m.content || ''
          if (m.files?.length) {
            text += m.files
              .map((f) => `\n\n【附件文件：${f.name}${f.truncated ? '（内容超长已截断）' : ''}】\n${f.text}`)
              .join('')
          }
          if (m.images && m.images.length) {
            return {
              role: m.role,
              content: [
                { type: 'text', text: text || '看看这张图' },
                ...m.images.map((u) => ({ type: 'image_url', image_url: { url: u } })),
              ],
            }
          }
          return { role: m.role, content: text }
        }),
    }

    // 续传走 GET，正常发送走 POST（建任务 + 收流合在一个请求里，少一次往返）
    if (opts.taskId) state.activeTask = opts.taskId
    const res = opts.taskId
      ? await fetch(withToken(`/api/chat/stream/${opts.taskId}?from=0&conv_id=${encodeURIComponent(conv.id)}`), {
          headers: { 'X-Conv-Id': conv.id },
          signal: ctrl.signal,
        })
      : await fetch(withToken('/api/chat/start'), {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
          signal: ctrl.signal,
        })
    if (!res.ok || !res.body) {
      let msg = '请求失败'
      try {
        const j = await res.json()
        msg = j.error || msg
      } catch {
        /* ignore */
      }
      if (opts.taskId && (res.status === 404 || res.status === 410)) expireResumeTask(conv, opts.taskId)
      throw new Error(msg)
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let finished = false

    while (!finished) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let idx: number
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)

        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (!data) continue
          if (data === '[DONE]') {
            removeResumeTask(conv, state.activeTask)
            finished = true
            break
          }

          let obj: any
          try {
            obj = JSON.parse(data)
          } catch {
            continue
          }

          if (Number.isFinite(Number(obj.i))) updateResumeTaskCursor(conv, state.activeTask, Number(obj.i) + 1)
          if (obj.error && !obj.status) {
            removeResumeTask(conv, state.activeTask)
            errored = obj.error + (obj.detail ? '\n' + obj.detail : '')
            finished = true
            break
          }
          if (obj.task_id) {
            state.activeTask = obj.task_id
            upsertResumeTask(conv, obj.task_id)
            continue
          }
          // 本轮实际调用的模型（含 failover 后的更新），模型胶囊据此实时显示
          if (obj.runtime_model && typeof obj.runtime_model === 'object') {
            live.runtimeModel = obj.runtime_model as typeof live.runtimeModel
          }
          if (obj.done) {
            removeResumeTask(conv, state.activeTask)
            finished = true
            break
          }
          if (obj.status === 'stopped') {
            removeResumeTask(conv, state.activeTask)
            finished = true
            break
          }
          if (obj.reasoning) {
            markImageViewed()
            reasoningFull += obj.reasoning
            live.reasoning = reasoningFull
            lastReasoningAt = Date.now()
            live.thinking = false
            if (!live.reasoningStart) live.reasoningStart = Date.now()
            // 思考中状态不只在正文未出时挂：工具轮次之间的思考也要挂，
            // 否则长任务里「改完一段→下一段思考」的间隙界面零反馈（看起来像卡死）；
            // 正文一恢复，reveal() 会把它清掉
            live.note = '正在思考…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.compact) {
            const c = obj.compact
            const digestText = String(c.digest || '').trim()
            let cutCount = Math.trunc(Number(c.cutCount || 0))
            const cleanTailList = conv.messages.filter((m) => !m.error && (m.role === 'user' || m.role === 'assistant'))
            while (cutCount < cleanTailList.length - 1 && cleanTailList[cutCount]?.role !== 'user') cutCount++
            if (cutCount <= 0 || cutCount >= cleanTailList.length || !digestText || digestText.includes('无早期历史可摘要')) {
              toast('上下文压缩未生效，已保留全部原始历史')
              continue
            }
            pushUndoSnapshot(conv.id)
            const tail = cleanTailList.slice(cutCount)
            const digest: Msg = { role: 'user', content: '【前情提要】' + digestText, ts: Date.now() }
            conv.messages = [digest, ...tail]
            saveStore()
            toast('上下文已压缩（可用撤销恢复）')
            continue
          }
          if (obj.plan) {
            const p = obj.plan
            state.plan = { conv_id: String(p.conv_id || conv.id), goal: String(p.goal || ""), steps: Array.isArray(p.steps) ? p.steps.map(String) : [], risk: String(p.risk || "") }
            continue
          }
          if (obj.goal) {
            const g = obj.goal
            state.goal = { id: String(g.conv_id || conv.id), goal: String(g.goal || ""), criteria: String(g.criteria || ""), state: String(g.state || "running"), rounds: Number(g.rounds) || 0, max: Number(g.max) || 25 }
            continue
          }
          if (obj.notify) {
            toast(obj.notify.message || "通知")
            continue
          }
          if (obj.fork) {
            // ws_fork：从当前会话复制历史新建一条对话
            const f = obj.fork
            const src = conv.messages.map((m: Msg) => ({ ...m }))
            const msgs = f.keep > 0 ? src.slice(-f.keep) : src
            const newConv: Conv = { id: String(f.id), title: String(f.title || "分叉会话"), ts: Date.now(), messages: msgs as Msg[], parentId: conv.id }
            state.convs.unshift(newConv)
            saveStore()
            toast("已分叉会话：" + newConv.title)
            continue
          }
          if (obj.status === 'searching') {
            live.thinking = false
            live.note = `正在联网搜索：${(obj.query || '').slice(0, 40)}`
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'failover') {
            live.thinking = false
            const req = String(obj.requested || live.requestedModel || '')
            const frm = String(obj.from_model || '')
            const to = String(obj.model || '备用模型')
            const cause = obj.reason === 'quota' ? '额度/余额不足' : '无响应或报错'
            const routed = !!frm && frm !== req
            live.note = routed
              ? `工作区编码模型「${frm}」${cause}，已自动降级到「${to}」（你选的「${req}」本身没问题）`
              : `${req ? `「${req}」` : '首选模型'}${cause}，已自动降级到「${to}」`
            toast(live.note, 4200)
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'retry_native_tools') {
            // 文本协议失败，服务端自动换回原生 tools 重试一轮
            live.thinking = true
            live.note = `文本工具通道报错，正在换回原生工具调用重试…`
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'tools_unsupported') {
            // 上游不认 tools：服务端会自动改走「文本工具协议」，能力不丢，只是通道变了
            live.thinking = false
            live.note = `带工具调用的请求被上游拒绝，本轮已改走文本协议（工具照常可用）`
            toast(
              '本轮：带 tools 字段的请求被上游拒绝，已自动改走文本工具协议（读写文件、跑命令仍可用，稳定性略降）。' +
                '不等于这个模型永久不支持，下轮还会再试原生通道。' +
                '编译这类多步任务建议换支持 function calling 的模型（设置 → 模型与运营商）。',
              6500,
            )
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'nudge' || obj.status === 'plan_nudge') {
            // 模型只给了方案没动手（或计划模式没交计划），服务端已要求它纠正；
            // reset：清掉已流出的半成品文字，等下重生成的完整答案干净替换（不与旧文本拼接）
            if (obj.reset) {
              full = ''
              heldText = ''
              speakBuf = ''
              resetPending = true
              clampTimelineTl(0)
            }
            live.thinking = false
            live.note = '直接开始执行…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'loop') {
            // 模型退化复读（同一句话/同一段代码刷几十遍）：服务端已截断本轮流式并裁掉重复段。
            // 这里把已流出的文本整段替换成裁剪后的版本，不让用户对着满屏复读干等。
            const trimmed = typeof obj.text === 'string' ? obj.text : ''
            if (obj.reset) {
              full = ''
              heldText = ''
              speakBuf = ''
              resetPending = true
              clampTimelineTl(0)
            }
            if (trimmed) {
              // 服务端已给出裁剪后的完整正文：必须立即把屏幕上的旧复读整段换掉。
              // 不能只设 full=trimmed 还留着 resetPending —— 此时 shown(满屏复读) 比
              // full(短) 长，paint() 里 shown.length>=full.length 会直接 return，
              // 裁剪文本永远显示不出来（纠偏两次后 break 时用户就一直对着满屏复读）。
              full = trimmed
              shown = full
              live.text = shown
              resetPending = false
              clampTimelineTl(full.length)
            }
            live.thinking = false
            live.note = '检测到重复输出，已截断重试…'
            paint()
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'tool_loop') {
            // 同一工具 + 同样参数连续重复：服务端已拦截，提示模型换路子
            live.thinking = false
            live.note = '同一个操作反复无效，已让它换个做法…'
            paint()
            continue
          }
          if (obj.status === 'cu_dual_s2_start') {
            live.thinking = false
            live.note = '正在核对执行结果与下一步…'
            paint()
            continue
          }
          if (obj.status === 'cu_dual_s2_done') {
            live.note = ''
            paint()
            continue
          }
          if (obj.status === 'retry_empty') {
            // 模型只吐了思考没给正文，服务端自动重发一次
            live.thinking = false
            live.note = '刚才回复是空的，正在重试…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'continue') {
            // 输出/工具参数撞上限，服务端已回投让模型接着写
            live.thinking = false
            live.note = '输出较长，正在分段续写…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'continue_nudge') {
            // 与桌面一致：早停续做保留已显示正文，只补段落分隔继续流式
            if (full && !full.endsWith('\n\n')) full += full.endsWith('\n') ? '\n' : '\n\n'
            resetPending = false
            live.thinking = false
            live.note = ''
            paint()
            continue
          }
          if (obj.status === 'tool_limit') {
            // 工具轮次到上限，服务端会输出交接清单
            live.thinking = false
            live.note = '步骤较多，正在整理进度与下一步…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'turn_reset') {
            if (obj.reset !== false) {
              full = ''
              heldText = ''
              speakBuf = ''
              resetPending = true
              clampTimelineTl(0)
            }
            continue
          }
          if (obj.status === 'thinking_adapted') {
            const note = String(obj.note || '思考参数已按上游支持格式调整')
            live.note = note
            toast(note, 4200)
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'verify_nudge') {
            // reset：模型没跑验证就交了终稿，服务端已强制回炉——清掉已流出的文字，等验证后重新生成
            if (obj.reset) {
              full = ''
              heldText = ''
              speakBuf = ''
              resetPending = true
              clampTimelineTl(0)
            }
            live.thinking = false
            live.note = '改完了，正在跑验证…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'tool_prep') {
            // 长写入参数生成中：模型正在一段段吐出文件内容，实时下发到界面边生成边预览
            live.thinking = false
            const nm = String(obj.name || '')
            const path = String(obj.path || '')
            const tail = typeof obj.tail === 'string' ? obj.tail : ''
            live.prep = tail
              ? {
                  kind: String(obj.kind || 'file'),
                  path,
                  lines: Number(obj.lines || 0),
                  chars: Number(obj.chars || 0),
                  tail,
                  cps: Number(obj.cps || 0),
                  at: Date.now(),
                  ...(obj.field ? { field: String(obj.field) } : {}),
                  ...(Number(obj.editIndex) > 0 ? { editIndex: Number(obj.editIndex) } : {}),
                }
              : null
            const verb = RUN_LABEL[nm] || `正在调用 ${nm}`
            const prevAt: number | undefined = (live.runningTool as { at?: number } | null)?.at
            live.runningTool = { kind: actKind(nm, nm), label: path ? `${verb} ${path}` : verb, at: prevAt || Date.now() }
            live.note = ''
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'reasoning') {
            live.thinking = false
            // 「思考中」由置顶思考块独占显示，状态行不再写一遍（WorkBuddy 式去重）
            live.note = ''
            lastReasoningAt = Date.now()
            if (!live.reasoningStart) live.reasoningStart = Date.now()
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'injected') {
            live.note = '已收到补充指令，模型稍后就会看到'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.progress) {
            const pg = obj.progress
            const title = String(pg.title || '').trim()
            const msg = String(pg.message || '').trim()
            live.activity.push({
              kind: '进展', label: title ? `进展 · ${title}` : '进展',
              out: msg, ok: true, ts: Number(pg.ts) || Date.now(),
            })
            live.note = title || '进展已更新'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'commentary') {
            // 与桌面端一致：已显示在正文里的过渡句保留原位不撤回闪没，也不重复归档
            const txt = String(obj.text || '').trim()
            if (txt && !full.includes(txt)) {
              live.thinkSegs.push({ sec: 1, at: Date.now(), text: txt, tl: full.length, commentary: true })
            }
            continue
          }
          if (obj.status === 'bg_waiting') {
            if (!obj.async) live.bashRunning = true
            live.note = obj.async ? '后台命令继续运行中，完成后自动续跑结果（当前成果可先查看）' : '后台任务运行中 · 结果出来后自动继续'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'bg_resumed') {
            live.bashRunning = false
            live.note = obj.timeout ? '后台任务仍在运行，已继续回答' : '后台任务已结束，正在继续回答'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'retry_5xx') {
            live.thinking = true
            live.note = `上游服务暂时异常（HTTP ${obj.http_status || 500}），正在自动重试…`
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'resumed_after_restart') {
            live.thinking = true
            live.note = '应用已重启，正在从上次断点继续任务…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'stream_stalled') {
            live.thinking = true
            live.note = `上游响应中断（${obj.idle_sec || 60}s 无新数据），正在自动重试或切换备用模型…`
            scrollToBottom(false, false, conv.id)
            continue
          }
          // 与桌面端保持同一套状态口径：服务端自动重试/降级时，界面不能静默。
          if (obj.status === 'first_token_timeout') {
            live.thinking = true
            live.note = '上游首字超时，正在重试或切换备用模型…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'stream_disconnected') {
            live.thinking = true
            live.note = '连接中断，正在自动重试…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'cache_param_stripped') {
            live.thinking = true
            live.note = '中转站不认缓存参数，已去掉后重试…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'completion_gate') {
            live.thinking = false
            live.note = '正在核对验证结果…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'round_usage') {
            const rp = Number(obj.prompt) || 0
            if (rp > 0) live.ctxPrompt = rp
            continue
          }
          if (obj.status === 'context_usage') {
            const p = Number(obj.prompt) || 0
            if (p > 0) {
              live.ctxPrompt = p
              if (obj.breakdown && typeof obj.breakdown === 'object') live.ctxBreakdown = obj.breakdown
            }
            continue
          }
          if (obj.status === 'empty_reply_retry') {
            live.thinking = true
            live.note = '思考占满输出额度未产出正文，已自动降低思考档续答…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'retry_temp') {
            live.thinking = false
            live.note = '接口不接受当前采样参数，已自动调整并重试…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'retry_ctx') {
            live.thinking = false
            live.note = '上下文太长，已自动精简早期对话并重试…'
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'search_empty' || obj.status === 'search_failed') continue

          // AI 请求写工作区文件：弹确认卡等用户批准，服务端挂起等待应答（最长 300s）
          if (obj.confirm && typeof obj.confirm === 'object') {
            state.pendingConfirm = { ...obj.confirm, convId: obj.confirm.conv_id || conv.id }
            live.thinking = false
            live.note = 'AI 想写入文件，等你批准…'
            scrollToBottom(false, false, conv.id)
            continue
          }

          // AI 给出多个方案让用户拍板：服务端挂起等应答，界面在输入窗上方弹卡
          if (obj.choice && typeof obj.choice === 'object') {
            // 防御：真卡必带 id + options；答案回执之类的畸形 payload 不该弹卡（与桌面端同步改）
            if (obj.choice.id && Array.isArray(obj.choice.options)) {
              state.pendingChoice = { ...obj.choice, convId: obj.choice.conv_id || conv.id }
              live.thinking = false
              live.note = '等你选一个方案，再继续做…'
              scrollToBottom(false, false, conv.id)
            }
            continue
          }

          // 回答结束时服务端下发的用量与估算费用，挂在回答下方
          if (obj.usage && typeof obj.usage === 'object') {
            usageInfo = obj.usage as Usage
            live.usage = usageInfo
            if (usageInfo.verify === 'failed') live.note = '验证未通过（退出码非 0），可发「继续修」让 AI 接着处理'
            continue
          }

          if (Array.isArray(obj.sources) && obj.sources.length) {
            sources = obj.sources
            live.sources = sources
            if (!shown) {
              live.thinking = false
              live.note = '正在阅读资料，马上回答…'
            }
            scrollToBottom(false, false, conv.id)
            continue
          }

          // AI 维护的任务清单（todo_write 工具结果）
          if (Array.isArray(obj.todo)) {
            live.todo = obj.todo
              .map((x: any) => ({ text: String(x?.text || ''), done: !!x?.done }))
              .filter((x: any) => x.text)
            scrollToBottom(false, false, conv.id)
            continue
          }

          // 工具调用：模型自己决定联网/生图，服务端执行后把结果回投
          if (obj.widget) {
            const w = obj.widget
            const cid = String(w.conv_id || '')
            if (!cid || cid === state.activeId) {
              const arr = (live.widgets || (live.widgets = []))
              arr.push({ title: String(w.title || '可视化'), code: String(w.code || ''), loading: Array.isArray(w.loading) ? w.loading : [], at: Date.now(), tl: full.length })
              live.thinking = false
            }
            continue
          }
          if (obj.tool) {
            const t = obj.tool
            live.thinking = false
            /* 正文已显示后，迟到的工具 running 事件只记时间线，不回弹 UI 状态 */
            if (!bodyRevealed) {
              if (t.name === 'ws_run_command') live.bashRunning = t.status === 'running'
              if (t.name === 'ws_write_file') live.editRunning = t.status === 'running'
            } else if (t.status !== 'running') {
              live.bashRunning = false
              live.editRunning = false
            }
            if (t.status === 'running' && reasoningFull.length > segStartLen) {
              // 只要有新思考就切段（不再限 5 秒/1.5 秒时间窗）：否则隔久了的思考
              // 不会进时间线，用户就少了一段可下拉看的「思考过程」
              live.thinkSegs.push({
                sec: Math.max(1, Math.round((Date.now() - segStartAt) / 1000)),
                at: segStartAt,
                text: reasoningFull.slice(segStartLen),
                tl: segStartTl,
              })
              segStartAt = Date.now()
              segStartLen = reasoningFull.length
              segStartTl = full.length
            }
            if (t.name === 'ws_run_command' && t.status !== 'running' && t.cmd !== undefined) {
              const logs = (ui as any).bashLogs as { label: string; cmd?: string; out?: string; exit?: number; ts: number }[]
              logs.push({ label: t.summary || t.cmd, cmd: t.cmd, out: t.output || '', exit: t.exit, ts: Date.now() })
              if (logs.length > 50) logs.splice(0, logs.length - 50)
            }
            if (t.status === 'running' && bodyRevealed) {
              // 正文已出：迟到的工具「运行中」只记时间线，不回弹到 live 行
              live.runningTool = null
              live.note = ''
            } else if (t.status === 'running') {
              // 运行行（Kimi 式蓝点慢闪）：友好的动作名 + 目标（文件路径/命令）
              // 运行行已经在时间线里展示状态，状态行不再重复一遍
              live.note = ''
            } else {
              live.runningTool = null
              live.prep = null
              // 与桌面端一致：工具链自动发现（找到 N 个工具/挂 PATH）是内部准备动作，
              // 不进用户可见的时间线，只保留在服务端日志里。
              const sum0 = String(t.summary || t.label || t.name)
              const label0 = String(t.label || '')
              const hasToolImgs = Array.isArray(t.images) && t.images.length > 0
              const skipRow =
                (t.name === 'ws_browser' && !hasToolImgs) ||
                t.name === 'ws_preview' ||
                t.name === 'ws_toolchain' ||
                // quiet（服务端标记）：模型能自行恢复的内部小失败，过程不吵用户（与桌面端一致）
                (t as any).quiet === true ||
                /^工具链/.test(label0) ||
                /^工具链[：:· ›]/.test(sum0) ||
                /计划模式禁止|没有待批计划|已退出计划模式|计划为空|已读过 \d+ 次，跳过|^已覆盖：|^未变化：/.test(sum0) ||
                // 护栏短路（重复读/重复命令/重叠行段/重复调用）：内部节流动作，不进对话时间线
                /已跳过|已短路|重复行段|重复命令|重复调用|重复读|重复只读/.test(sum0)
              // 活动历史：完成的每次工具调用追加一行（不覆盖），渲染成 ✓ 列表
              if (!skipRow) live.activity.push({
                kind: actKind(t.name, t.label || t.name),
                label: t.summary || t.label || t.name,
                ts: Date.now(),
                cmd: t.name === 'ws_run_command' ? t.cmd : undefined,
                out: t.name === 'ws_run_command' ? t.output : undefined,
                exit: t.name === 'ws_run_command' ? t.exit : undefined,
                added: t.diff && typeof t.diff.added === 'number' ? t.diff.added : undefined,
                removed: t.diff && typeof t.diff.removed === 'number' ? t.diff.removed : undefined,
                diff: Array.isArray(t.diff?.lines) && t.diff.lines.length ? t.diff.lines : undefined,
                diffFull: Array.isArray(t.diff?.full) && t.diff.full.length ? t.diff.full : undefined,
                diffTruncated: typeof t.diff?.truncated === 'boolean' ? t.diff.truncated : undefined,
                diffFullTruncated: typeof t.diff?.fullTruncated === 'boolean' ? t.diff.fullTruncated : undefined,
                detail: t.detail ?? null,
                images: t.name !== 'generate_image' && hasToolImgs ? t.images.slice(0, 4) : undefined,
                ok: t.ok !== false,
                tl: full.length,
              })
              if (t.name === 'generate_image' && hasToolImgs) {
                toolImages = t.images
              }
              // 工作区文件工具：记下读/写过的文件，回答结束后展示成可点条目（点开进代码阅读器）
              // 失败的写入/编辑未落盘，不计入底部文件改动清单
              if (t.ok !== false && t.label && t.label.startsWith('工作区 › ')) {
                const m = /^(写入|读取|编辑|修改)\s+(.+)$/.exec(t.label.slice('工作区 › '.length))
                if (m && m[2]) {
                  if (!wsFiles) wsFiles = []
                  const ex = wsFiles.find((f) => f.path === m[2])
                  if (ex) ex.written = ex.written || m[1] !== '读取'
                  else wsFiles.push({ path: m[2], written: m[1] !== '读取' })
                  // 写入/编辑携带行数统计（+新增 / -删除）
                  if (m[1] !== '读取' && t.diff && typeof t.diff.added === 'number') {
                    const f2 = wsFiles.find((f) => f.path === m[2])
                    if (f2) {
                      const changed = (t.diff.added || 0) > 0 || (t.diff.removed || 0) > 0
                      // 与桌面端一致：后续空写入不许把已经展示过的红绿改动退回成 +0 -0
                      if (changed || (!f2.added && !f2.removed)) {
                        f2.added = t.diff.added
                        f2.removed = t.diff.removed || 0
                      }
                      if (Array.isArray(t.diff.lines) && t.diff.lines.length && (changed || !f2.diff?.length)) {
                        f2.diff = t.diff.lines
                        f2.diffFull = Array.isArray(t.diff.full) ? t.diff.full : t.diff.lines
                        f2.diffTruncated = !!t.diff.truncated
                        f2.diffFullTruncated = !!t.diff.fullTruncated
                      }
                    }
                  }
                }
              }
              live.wsFiles = wsFiles || null
              if (Array.isArray(t.sources) && t.sources.length) {
                sources = t.sources
                live.sources = sources
              }
              // 工具结果已经进入操作时间线，状态行不再复述一遍 summary，
              // 否则同一件事会在「时间线」和「生成中」状态行里各出现一次（WorkBuddy 式去重）
              live.note = ''
            }
            scrollToBottom(false, false, conv.id)
            continue
          }

          // 服务端下发的语音：边生成边播，按句序号排队
          if (obj.audio) {
            if (wantServerTts) enqueueServerAudio(obj.audio)
            continue
          }

          const piece = obj.delta || ''
          if (!piece) continue
          markImageViewed()

          // WorkBuddy 式正文随到随出：服务端逐 token 推 delta，正文一到就进 full，
          // 由打字机平滑器按积压量逐帧摊平，不再等整条流结束才一次性砸出一大堆。
          // 正文先出后若 reasoning/content 交替到达，bodyRevealed 让后续 reasoning 静默累积、
          // 不再把界面切回「正在思考」，阅读节奏不被打断。
          if (heldText) {
            full += heldText
            heldText = ''
          }
          full += piece
          paint()
        }
      }
    }

    if (reasoningFull && lastReasoningAt > segStartAt) {
      live.thinkSegs.push({
        sec: Math.max(1, Math.round((lastReasoningAt - segStartAt) / 1000)),
        at: segStartAt,
        text: reasoningFull.slice(segStartLen),
        tl: segStartTl,
      })
    }
    // 流结束：思考链若一直没静默（如 reasoning 和正文粘连到达），攒住的正文在此放出
    if (heldText) {
      full += heldText
      heldText = ''
    }
    await drainText()
    const tail = (speakBuf || '').replace(/\n+/g, ' ').trim()
    if (tail && state.speakOn && ui.voiceOpen && !wantServerTts) enqueueSpeechChunk(tail)

    if (resetPending && shown.trim() && !full.trim()) {
      full = shown
      resetPending = false
    }
    live.text = full
    live.thinking = false
    live.note = ''
    live.runningTool = null
    live.prep = null
    if (full.trim() || errored) {
      const am: Msg = continuationTarget || { role: 'assistant', content: full, ts: Date.now(), elapsed: Date.now() - t0 }
      am.content = full || continuationTarget?.content || ''
      am.error = errored || undefined
      if (errored) fillInterrupted(am, errored, 'error')
      am.elapsed = Date.now() - t0
      if (sources) am.sources = sources
      if (toolImages && toolImages.length) am.images = toolImages
      if (wsFiles && wsFiles.length) am.wsFiles = wsFiles
      if (reasoningFull.trim()) {
        am.reasoning = reasoningFull
        if (live.reasoningDur != null) am.reasoningDur = live.reasoningDur
      }
      if (live.todo && live.todo.length) am.todo = live.todo.map((x) => ({ ...x }))
      if (live.widgets && live.widgets.length) am.widgets = live.widgets.map((x) => ({ ...x }))
      if (!continuationTarget) clampTimelineTl(full.length)
      if (live.activity.length) am.activity = live.activity.map((x) => ({ ...x }))
      if (live.thinkSegs.length) am.thinkSegs = live.thinkSegs.map((x) => ({ ...x }))
      if (usageInfo) am.usage = usageInfo
      if (!continuationTarget) {
        conv.messages.push(am)
        registerBranch(conv, am)
      }
      live.widgets = null
    }
    // 回答顺利完成 → 一声气泡音（手动停止/报错的不响）
    if (full.trim() && !errored && state.soundOn) playDoneSound()
    state.activeTask = null
  } catch (err: any) {
    // 正文全程攒着（正文最后输出），异常中断时先并入 full，避免各错误分支丢掉已生成内容
    if (heldText) {
      full += heldText
      heldText = ''
    }
    const netBroken = /load failed|failed to fetch|network|networkerror/i.test(err?.message || '') || err?.name === 'TypeError'
    if (netBroken) {
      if (state.activeTask) {
        // 服务端任务还在：保留恢复任务，不把半截回答落库，接回时从服务端完整重放。
        saveStore(true)
        live.note = '连接中断，任务已保存；回到前台会自动接上。'
        live.thinking = false
        errored = null
      } else {
        const msg = '连接中断，尚未收到任务编号；已保留生成内容，请重试。'
        const am: Msg = continuationTarget || { role: 'assistant', content: full, error: msg, ts: Date.now() }
        am.content = full || continuationTarget?.content || ''
        fillInterrupted(am, msg, 'error')
        if (!continuationTarget) conv.messages.push(am)
        live.text = am.content
        live.note = ''
        live.error = msg
        saveStore(true)
      }
    } else if (err?.name === 'AbortError') {
      removeResumeTask(conv, state.activeTask)
      if (heldText) {
        full += heldText
        heldText = ''
      }
      if (full.trim() || live.activity.length) {
        const am: Msg = continuationTarget || { role: 'assistant', content: full, ts: Date.now(), elapsed: Date.now() - t0 }
        am.content = full
        fillInterrupted(am, undefined, 'stopped')
        if (!continuationTarget) {
          conv.messages.push(am)
          registerBranch(conv, am)
        }
      }
      live.text = full
      live.note = ''
      live.runningTool = null
      live.prep = null
      live.thinking = false
      state.activeTask = null
    } else {
      const msg = err?.message || String(err)
      live.text = full || continuationTarget?.content || ''
      live.note = ''
      live.runningTool = null
      live.prep = null
      live.error = msg
      const am: Msg = continuationTarget || { role: 'assistant', content: full, error: msg, ts: Date.now() }
      am.content = full || continuationTarget?.content || ''
      fillInterrupted(am, msg, 'error')
      if (!continuationTarget) conv.messages.push(am)
    }
  } finally {
    if (raf !== null) cancelAnimationFrame(raf)
    clearInterval(secTimer)
    // 流结束（含出错/中断）时等待中的确认/选择卡不应残留
    state.pendingConfirm = null
    state.pendingChoice = null
    live.elapsedSec = 0
    live.reasoningSec = 0
    live.bashRunning = false
    live.editRunning = false
    drainResolve = null
    state.streaming = false
    state.streamingConvId = ''
    state.activeTask = null
    state.abort = null
    conv.ts = Date.now()
    saveStore(true)
    // 终态贴底与桌面一致：流式占位行换正式消息/布局重算会推迟到渲染后才改高度，
    // 只 nextTick 补一次常落不到底。用户仍贴底（ui.stick）时持续钉到视图稳定；上滚过绝不强拽。
    const pinFinal = () => { if (!ui.stick || conv.id !== state.activeId) return; scrollToBottom(true, false, conv.id) }
    nextTick(() => {
      if (conv.id !== state.activeId) return
      pinFinal()
      requestAnimationFrame(pinFinal)
      const msgs = document.getElementById('messages')
      const sc = document.getElementById('scroller')
      let lastMut = Date.now()
      let tries = 0
      const mo = msgs && typeof MutationObserver !== 'undefined' ? new MutationObserver(() => {
        lastMut = Date.now()
        pinFinal()
      }) : null
      if (mo) mo.observe(msgs!, { childList: true, subtree: true })
      const ro = sc && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
        lastMut = Date.now()
        pinFinal()
      }) : null
      if (ro && sc) ro.observe(sc)
      const onResize = () => { lastMut = Date.now(); pinFinal() }
      window.addEventListener('resize', onResize)
      let timer = 0
      const stop = () => {
        window.clearInterval(timer)
        mo?.disconnect()
        ro?.disconnect()
        window.removeEventListener('resize', onResize)
        pinFinal()
      }
      timer = window.setInterval(() => {
        if (conv.id !== state.activeId) { stop(); return }
        pinFinal()
        if (Date.now() - lastMut > 2500 || ++tries >= 60) stop()
      }, 150)
    })

    if (ui.voiceOpen) {
      await waitTtsIdle()
      if (ui.voiceOpen && state.handsFree && !errored) {
        // 先退回 idle 给个缓冲，别在音频刚结束的瞬间就跳回“正在听”
        ui.phase = 'idle'
        ui.voiceDim = true
        ui.voiceText = ''
        setTimeout(() => {
          if (ui.voiceOpen && !state.streaming && !ui.recording) hooks.startVoiceTurn()
        }, 1200)
      } else if (ui.voiceOpen) {
        ui.phase = 'idle'
      }
    }

    live.active = false
    live.streaming = false
    opts.then?.()

    // 排队队列：当前回答结束（且没有断线续传挂着）就自动发出下一条
    if (!conv.resumeTasks?.some((task) => task.status === 'pending') && sendQueue.length && !state.streaming) {
      const q = sendQueue.shift()!
      setTimeout(() => {
        void sendMessage(q.text, { images: q.images, files: q.files })
      }, 150)
    }
  }
}

export function renderMarkdown(text: string) {
  return mdToHtml(text)
}

/** 工具活动分类（聚合摘要「查阅 N · 命令 N · 修改 N」用） */
/** 工具运行中的友好动作名（运行行 + tool_prep 进度共用） */
const RUN_LABEL: Record<string, string> = {
  ws_read_file: '正在读取',
  ws_write_file: '正在写入',
  ws_edit_file: '正在编辑',
  apply_patch: '正在应用补丁',
  ws_list_dir: '正在列出',
  ws_run_command: '正在执行',
  ws_task_output: '查看后台任务',
  ws_grep: '正在搜索',
  ws_glob: '正在找文件',
  ws_agent: '子代理调研中',
  web_search: '正在联网搜索',
  read_url: '正在读取网页',
  generate_image: '正在生成图片',
  cu_desktop: '正在操控电脑',
  todo_write: '正在更新清单',
  manage_reminders: '正在处理提醒',
}

// 只读查询类工具：统一归「查阅」，连续调用才能合并成一行（Kimi 式折叠）。
// 新加的通用工具（天气/时间/计算/翻译/行情/IP/Whois…）与只读工作区工具都要在这里登记，
// 漏登记会被归成「执行」→ 不参与合并 → 时间线逐条刷屏。
const READ_KINDS = new Set([
  'web_search', 'agent_search', 'deep_research', 'read_url', 'search_knowledge',
  'ws_read_file', 'ws_list_dir', 'ws_grep', 'ws_glob',
  'ws_symbols', 'ws_find', 'ws_definition', 'ws_references', 'ws_diagnostics',
  'ws_usage', 'ws_tool_search', 'ws_task_list', 'ws_recall', 'ws_sheet_query', 'ws_pdf_page',
  'weather', 'current_time', 'calculator', 'unit_convert', 'translate', 'ip_lookup', 'whois', 'market',
])
function actKind(name: string, label: string): string {
  const n = name || ''
  if (READ_KINDS.has(n)) return '查阅'
  if (n === 'ws_run_command' || n === 'ws_task_output') return '命令'
  if (n === 'ws_write_file' || n === 'ws_edit_file' || n === 'apply_patch') return '修改'
  if (n === 'generate_image' || n === 'qrcode') return '生成'
  if (n === 'todo_write') return '清单'
  if (n.startsWith('mcp__')) return 'MCP'
  void label
  return '执行'
}

/** 重新生成/编辑重发后的分支登记：新回答挂到前一条用户消息的 branches 上 */
function registerBranch(conv: Conv, am: Msg) {
  const pi = conv.messages.length - 2
  if (pi < 0 || conv.messages[pi].role !== 'user') return
  const um = conv.messages[pi]
  if (!um.branches) return // 只有重新生成/编辑场景才分支
  if (um.branches.includes(am)) return
  um.branches.push(am)
  um.activeBranch = um.branches.length - 1
}
