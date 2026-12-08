import { nextTick } from 'vue'
import {
  state,
  ui,
  toast,
  sendQueue,
  saveStore,
  activeConv,
  newConv,
  hooks,
  reduceMotion,
  liveFor,
  aborts,
  refreshStreamFlags,
  recordJob,
  type Msg,
  type Conv,
  type Source,
  type Usage,
} from './state'
import { mdToHtml } from './md'
import { enqueueServerAudio, enqueueSpeechChunk, stopSpeaking, waitTtsIdle } from './tts'
import { openSettings, apiHeaders, withToken } from './api'
import { playDoneSound } from './sound'
import { shrinkDataUrl } from './images'
import { activeModelMeta, modelMeta } from './models'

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

let scrollRaf: number | null = null
let scrollForce = false
let scrollSmooth = false

/* 程序化滚动标记：scrollToBottom 造成的滚动事件会让 onScroll 误判成「用户上滑」
   而解除贴底（流式输出时表现=焦点不跟着输出走）。打了时间戳的滚动事件一律跳过。 */
let progUntil = 0
export function markProgrammaticScroll(ms = 160) {
  progUntil = Date.now() + ms
}
export function isProgrammaticScroll() {
  return Date.now() < progUntil
}

/**
 * 贴底钉住。关键点：同一帧里可能同时来了正文 / 思考链 / 任务清单 / ResizeObserver，
 * 不能因为「已经排了一帧」就把后面的强制请求丢掉——否则 force 调用被吞，stick 虽然
 * 还是 true，但视图会停在上一个位置，看起来就是「只显示最开始的输出内容」。
 */
export function scrollToBottom(force?: boolean, smooth = false) {
  const sc = document.querySelector<HTMLElement>('#scroller')
  if (!sc) return
  // 用户主动上滚后的 2.5s 内暂停跟随（用户在读上面的内容）；之后自动恢复贴底。
  // 这是兜底：即使某种边缘事件把 stick 误关了，输出也会重新跟着走
  const paused = Date.now() - (ui.lastUserScrollAt || 0) < 6000
  if (!force && !ui.stick && paused) return
  if (force) {
    ui.stick = true
    ui.lastUserScrollAt = 0
    scrollForce = true
    scrollSmooth = false // 强制请求要立刻钉到底，不能继续慢动作
  }
  if (smooth && !scrollForce) scrollSmooth = true
  ui.jumpLatest = false
  if (scrollRaf !== null) return
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = null
    const animated = scrollSmooth && !matchMedia('(prefers-reduced-motion: reduce)').matches
    scrollForce = false
    scrollSmooth = false
    markProgrammaticScroll()
    sc.scrollTo({ top: sc.scrollHeight, behavior: animated ? 'smooth' : 'auto' })
    // DOM 增长与滚动之间有时间差；补一刀确保真的贴到底，避免 onScroll 误判用户上滑。
    requestAnimationFrame(() => {
      if (!ui.stick) return
      const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight
      if (gap > (animated ? 4 : 1)) {
        markProgrammaticScroll()
        sc.scrollTop = sc.scrollHeight
      }
    })
  })
}

export function updateJumpLatest() {
  const conv = activeConv()
  ui.jumpLatest = !ui.stick && !!(conv && conv.messages.length)
}

export interface SendOpts {
  images?: string[]
  /** 文件附件（已解析为文本） */
  files?: { name: string; chars: number; truncated?: boolean; text: string }[]
  resume?: boolean
  taskId?: string
  then?: () => void
  /** 编辑重发：把第 index 条用户消息改成 content，丢弃它之后的所有消息 */
  editIndex?: number
  /** 指定目标对话（排队消息续发用）；缺省 = 当前对话 */
  convId?: string
}

/** 开始/结束某个对话的流式状态：并行生成的登记处（多对话可同时各自生成） */
function beginStream(convId: string) {
  const lv = liveFor(convId)
  lv.streaming = true
  if (!state.streamingConvIds.includes(convId)) state.streamingConvIds.push(convId)
  refreshStreamFlags()
}
function endStream(convId: string) {
  const lv = liveFor(convId)
  lv.streaming = false
  const i = state.streamingConvIds.indexOf(convId)
  if (i >= 0) state.streamingConvIds.splice(i, 1)
  delete aborts[convId]
  refreshStreamFlags()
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
  const live = liveFor(conv.id)
  const um: Msg = { role: 'user', content: prompt, ts: Date.now() }
  conv.messages.push(um)
  if (conv.title === '新对话') {
    conv.title = prompt.slice(0, 18) + (prompt.length > 18 ? '…' : '')
  }
  conv.ts = Date.now()
  saveStore()
  nextTick(() => scrollToBottom(true))

  live.active = true
  live.text = ''
  live.note = '正在生成图片…'
  live.thinking = true
  live.streaming = false
  live.error = ''
  beginStream(conv.id)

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
  endStream(conv.id)
  conv.ts = Date.now()
  saveStore(true)
  nextTick(() => scrollToBottom(false))
}

export async function sendMessage(text: string, opts: SendOpts = {}) {
  const content = (text || '').trim()
  const images = (opts.images || []).slice()
  const files = (opts.files || []).slice()
  const resuming = !!opts.resume
  // 输入框引用的技能：插件引用不当技能注入，仅技能引用随消息落库展示
  const skillRef = state.pendingSkill?.kind === 'plugin' ? '' : (state.pendingSkill?.name || '')

  let conv = (opts.convId && state.convs.find((c) => c.id === opts.convId)) || activeConv()
  if (!conv) conv = newConv()
  // 并行生成：只拦「这个对话自己正在生成」，别的对话在后台生成不影响这里
  const convLive = liveFor(conv.id)
  if (!resuming && (!content && !images.length && !files.length)) return
  if (convLive.streaming) return

  if (!state.cfg.has_key && !state.cfg.api_key) {
    openSettings(true)
    toast('请先配置模型接口')
    return
  }

  const live = convLive

  stopSpeaking()

  const wantServerTts = !!(ui.voiceOpen && state.speakOn && state.cfg.tts_model)
  const usedModel = state.nextModel
  state.nextModel = null // 临时模型只用于这一条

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
  saveStore()
  ui.stick = true
  // 用户消息刚插进列表就先贴一次底：等首字往往要 1s+，这段时间里
  // 输入框（尤其键盘弹起时）会把刚发的消息挡住半截。
  nextTick(() => scrollToBottom(true))

  live.active = true
  live.text = ''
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
  // 带图消息：先记一条「已查看 N 张图像」，让模型真的看过图这件事在操作流水里看得见
  if (!resuming && images.length) {
    live.activity.push({
      kind: '图像',
      label: `已查看 ${images.length} 张图像`,
      ok: true,
      ts: Date.now() - 1,
      tl: 0,
    })
  }
  live.thinkSegs = []
  let segStartAt = Date.now()
  /* 每段思考各自的文本起点：分段落盘时切出属于这一段的内容，
     时间线里每段「思考过程」展开是自己那段，而不是整份思考链 */
  let segStartLen = 0
  live.bashRunning = false
  live.editRunning = false
  ;(ui as any).bashLogs = []

  beginStream(conv.id)
  if (ui.voiceOpen) ui.phase = 'thinking'

  // 回答耗时：流式期间每秒跳动，结束后随消息落库，在回答下方显示
  const t0 = Date.now()
  live.elapsedSec = 0
  live.ttftMs = null
  live.tps = 0
  let firstTokAt = 0 // 首个 token（思考或正文）到达时间：首字延迟与 tok/s 的基准
  const secTimer = setInterval(() => {
    live.elapsedSec = Math.round((Date.now() - t0) / 1000)
    // 思考的实时秒数：开始思考后跳动，正文一出由 reveal() 定格成 reasoningDur
    if (live.reasoningStart && live.reasoningDur === null) {
      live.reasoningSec = Math.max(1, Math.round((Date.now() - live.reasoningStart) / 1000))
    }
    // 输出速度实时估算（字符÷1.5 ≈ tokens；结束时用真实 completion tokens 定格）
    if (firstTokAt) {
      const genSec = Math.max(0.5, (Date.now() - firstTokAt) / 1000)
      live.tps = Math.round((reasoningFull.length + full.length) / 1.5 / genSec)
    }
  }, 1000)

  const ctrl = new AbortController()
  aborts[conv.id] = ctrl
  refreshStreamFlags()

  let full = ''
  let shown = ''
  let reasoningFull = ''
  let speakBuf = ''
  let errored: string | null = null
  /** 任务结束方式：done=正常完成 / error=服务端报错 / stopped=手动停止（侧栏历史分类用） */
  let endStatus: 'done' | 'error' | 'stopped' = 'done'
  let sources: Source[] | null = null
  let toolImages: string[] | null = null
  let wsFiles: { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffTruncated?: boolean }[] | null = null
  let usageInfo: Usage | null = null
  let raf: number | null = null
  let drainResolve: (() => void) | null = null
  /* 思考链优先：reasoning 还在输出时，正文 delta 先攒着不显示，
     等思考静默 1.5s（或流结束）再一次性放出——否则正文从思考链中间蹦出来，阅读节奏全乱 */
  let heldText = ''
  let lastReasoningAt = 0
  let contentStarted = false
  /* 正文一旦开始显示，后续再来的工具 running 事件只记进 activity 时间线，
     不再把 live 行切回「正在修改/执行命令」——否则正文都出来了又弹回操作状态 */
  let bodyRevealed = false
  /* 服务端回炉（nudge/loop/verify_nudge）要求清空半成品正文时，不立刻把屏幕上的正文抹掉——
     否则用户会看到「正文写了一半→突然消失→只剩思考链」的回退。改为打一个标记，
     等新一轮正文 delta 真正到达时再一次性替换，视觉上始终有内容，不闪回。 */
  let resetPending = false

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
      // 语音播报只跟当前对话走：后台并行生成的对话不抢喇叭
      if (batch && state.speakOn && ui.voiceOpen && !wantServerTts && conv.id === state.activeId) enqueueSpeechChunk(batch)
    }
    scrollToBottom(false)
  }

  /* 网络 chunk 直接渲染：每帧最多刷一次，把「攒够字数才吐」的逐字机打节奏去掉了
     （一顿一顿、结尾还要「 draining 」一截的怪感就是 pacing 造成的）。
     文字随网络到达即时出现；md.ts 的稳定增量渲染保证长文不重排、不掉帧。
     切后台时 rAF 停摆，直接同步吐出，TTS 队列不饿着。 */
  const paint = () => {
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
      if (shown.length < full.length) {
        reveal(full.slice(shown.length))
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

  try {
    // 插件中心「引用到对话」：随本条消息把技能名带给服务端（服务端直接注入技能全文），用后即清
    // 插件引用只是输入框标识，不当技能去服务端注入（插件名不是技能名）
    state.pendingSkill = null
    const payload = {
      search: state.searchMode,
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
      ? await fetch(withToken(`/api/chat/stream/${opts.taskId}?from=0`), { signal: ctrl.signal })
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
            finished = true
            break
          }

          let obj: any
          try {
            obj = JSON.parse(data)
          } catch {
            continue
          }

          // 首字延迟：第一个携带内容的 token（思考或正文）到达即定格
          if (!firstTokAt && (obj.delta || obj.reasoning)) {
            firstTokAt = Date.now()
            live.ttftMs = firstTokAt - t0
          }

          if (obj.error) {
            errored = obj.error + (obj.detail ? '\n' + obj.detail : '')
            endStatus = 'error'
            finished = true
            break
          }
          if (obj.task_id) {
            // 首个事件就带 task_id：断线后可以凭它续传
            state.activeTask = obj.task_id
            continue
          }
          if (obj.done) {
            finished = true
            break
          }
          if (obj.reasoning) {
            reasoningFull += obj.reasoning
            live.reasoning = reasoningFull
            lastReasoningAt = Date.now()
            live.thinking = false
            if (!live.reasoningStart) live.reasoningStart = Date.now()
            // 思考中状态不只在正文未出时挂：工具轮次之间的思考也要挂，
            // 否则长任务里「改完一段→下一段思考」的间隙界面零反馈（看起来像卡死）；
            // 正文一恢复，reveal() 会把它清掉
            live.note = '正在思考…'
            scrollToBottom(false)
            continue
          }
          if (obj.compact) {
            const c = obj.compact
            const keep = Math.max(2, Number(c.keep) || 6)
            const tail = conv.messages.slice(-keep)
            const digest: Msg = { role: "assistant", content: "【前情提要】" + (c.digest || ""), ts: Date.now() }
            conv.messages = [digest, ...tail]
            saveStore()
            toast("上下文已压缩：" + c.digest.slice(0, 20))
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
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'failover') {
            live.thinking = false
            live.note = `主模型无响应，已切换到 ${obj.model || '备用模型'}`
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'retry_native_tools') {
            // 文本协议失败，服务端自动换回原生 tools 重试一轮
            live.thinking = true
            live.note = `文本工具通道报错，正在换回原生工具调用重试…`
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'tools_unsupported') {
            // 上游不认 tools：服务端会自动改走「文本工具协议」，能力不丢，只是通道变了
            live.thinking = false
            live.note = `当前接口不支持原生工具调用，已自动切换文本协议（工具照常可用）`
            toast(
              '这个模型/接口不认原生 tools，已自动切到文本工具协议：读文件、改代码、跑命令仍然可用，' +
                '只是调用方式换成文本标记。如果后续发现不稳定，到「设置 → 模型与运营商」换一个支持 function calling 的模型。',
              8000,
            )
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'nudge') {
            // 模型只给了方案没动手，服务端已要求它直接执行；
            // reset：清掉已流出的半成品文字，等下重生成的完整答案干净替换（不与旧文本拼接）
            if (obj.reset) {
              full = ''
              heldText = ''
              speakBuf = ''
              contentStarted = false
              resetPending = true
            }
            live.thinking = false
            live.note = '直接开始执行…'
            scrollToBottom(false)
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
              contentStarted = false
              resetPending = true
            }
            if (trimmed) {
              // 服务端已给出裁剪后的完整正文：必须立即把屏幕上的旧复读整段换掉。
              // 不能只设 full=trimmed 还留着 resetPending —— 此时 shown(满屏复读) 比
              // full(短) 长，paint() 里 shown.length>=full.length 会直接 return，
              // 裁剪文本永远显示不出来（纠偏两次后 break 时用户就一直对着满屏复读）。
              full = trimmed
              shown = ''
              live.text = ''
              resetPending = false
              contentStarted = true
            }
            live.thinking = false
            live.note = '检测到重复输出，已截断重试…'
            paint()
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'tool_loop') {
            // 同一工具 + 同样参数连续重复：服务端已拦截，提示模型换路子
            live.thinking = false
            live.note = '同一个操作反复无效，已让它换个做法…'
            paint()
            continue
          }
          if (obj.status === 'retry_empty') {
            // 模型只吐了思考没给正文，服务端自动重发一次
            live.thinking = false
            live.note = '刚才回复是空的，正在重试…'
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'continue') {
            // 输出/工具参数撞上限，服务端已回投让模型接着写
            live.thinking = false
            live.note = '输出较长，正在分段续写…'
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'tool_limit') {
            // 工具轮次到上限，服务端会输出交接清单
            live.thinking = false
            live.note = '步骤较多，正在整理进度与下一步…'
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'verify_nudge') {
            // reset：模型没跑验证就交了终稿，服务端已强制回炉——清掉已流出的文字，等验证后重新生成
            if (obj.reset) {
              full = ''
              heldText = ''
              speakBuf = ''
              contentStarted = false
              resetPending = true
            }
            live.thinking = false
            live.note = '改完了，正在跑验证…'
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'tool_prep') {
            // 长写入参数生成中：模型正在一段段吐出文件内容。
            // 不再只显示「正在写入 xxx」干等——把已经生成的部分实时下发到界面，
            // 用户像看打字机一样看着文件长出来（行数/字数/速度都在跳）。
            live.thinking = false
            const nm = String(obj.name || '')
            const path = String(obj.path || '')
            const tail = typeof obj.tail === 'string' ? obj.tail : ''
            if (tail) {
              live.prep = {
                kind: String(obj.kind || 'file'),
                path,
                lines: Number(obj.lines || 0),
                chars: Number(obj.chars || 0),
                tail,
                cps: Number(obj.cps || 0),
                at: Date.now(),
              }
            }
            if (!live.runningTool) {
              live.runningTool = {
                kind: actKind(nm, nm),
                label: (RUN_LABEL[nm] || `正在调用 ${nm}`) + (path ? ` ${path}` : ''),
                at: Date.now(),
              }
            } else if (path) {
              // 路径通常比内容晚一点到：拿到就补进运行行，别一直显示没有目标的「正在写入」
              const verb = RUN_LABEL[nm] || '正在调用'
              const cur = live.runningTool.label
              if (!cur.includes(path)) live.runningTool.label = `${verb} ${path}`
            }
            live.note = ''
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'reasoning') {
            live.thinking = false
            // 「思考中」由置顶思考块独占显示，状态行不再写一遍（WorkBuddy 式去重）
            live.note = ''
            lastReasoningAt = Date.now()
            if (!live.reasoningStart) live.reasoningStart = Date.now()
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'retry_temp') {
            live.thinking = false
            live.note = '接口不接受当前采样参数，已自动调整并重试…'
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'retry_ctx') {
            live.thinking = false
            live.note = '上下文太长，已自动精简早期对话并重试…'
            scrollToBottom(false)
            continue
          }
          if (obj.status === 'search_empty' || obj.status === 'search_failed') continue

          // AI 请求写工作区文件：弹确认卡等用户批准，服务端挂起等待应答（最长 300s）
          if (obj.confirm && typeof obj.confirm === 'object') {
            state.pendingConfirm = { ...obj.confirm, convId: obj.confirm.conv_id || conv.id }
            live.thinking = false
            live.note = 'AI 想写入文件，等你批准…'
            scrollToBottom(false)
            continue
          }

          // 技能自动沉淀：服务端检测到重复工作流，给一次非阻塞建议
          if (obj.skill_suggest && typeof obj.skill_suggest === 'object') {
            const s = obj.skill_suggest as { name?: string; count?: number }
            if (!state.skillSuggests.some((x) => x.name === s.name)) {
              state.skillSuggests.push({
                name: String(s.name || '复用操作'),
                desc: String((obj.skill_suggest as any).desc || ''),
                content: String((obj.skill_suggest as any).content || ''),
                pattern: Array.isArray((obj.skill_suggest as any).pattern) ? (obj.skill_suggest as any).pattern : [],
                count: Number(s.count || 0),
              })
              toast(`发现重复操作「${s.name || '工作流'}」，可在插件中心存为技能`, 4000)
            }
            continue
          }

          // AI 给出多个方案让用户拍板：服务端挂起等应答，界面在输入窗上方弹卡
          if (obj.choice && typeof obj.choice === 'object') {
            state.pendingChoice = { ...obj.choice, convId: obj.choice.conv_id || conv.id }
            live.thinking = false
            live.note = '等你选一个方案，再继续做…'
            scrollToBottom(false)
            continue
          }

          // 回答结束时服务端下发的用量与估算费用，挂在回答下方
          if (obj.usage && typeof obj.usage === 'object') {
            usageInfo = obj.usage as Usage
            live.usage = usageInfo
            continue
          }

          if (Array.isArray(obj.sources) && obj.sources.length) {
            sources = obj.sources
            live.sources = sources
            if (!shown) {
              live.thinking = false
              live.note = '正在阅读资料，马上回答…'
            }
            scrollToBottom(false)
            continue
          }

          // AI 维护的任务清单（todo_write 工具结果）
          if (Array.isArray(obj.todo)) {
            live.todo = obj.todo
              .map((x: any) => ({ text: String(x?.text || ''), done: !!x?.done }))
              .filter((x: any) => x.text)
            scrollToBottom(false)
            continue
          }

          // ws_preview：模型让右视图预览网页 → 自动展开右面板切到「预览」并加载
          if (obj.preview) {
            const p = obj.preview
            const cid = String(p.conv_id || '')
            if (!cid || cid === state.activeId) {
              window.dispatchEvent(new CustomEvent('aivoice-preview', { detail: { url: String(p.url || ''), content: String(p.content || ''), convId: cid } }))
            }
            continue
          }
          // ws_browser：模型让右视图预览页执行按键/注入自动驾驶脚本
          if (obj.browser) {
            const b = obj.browser
            const cid = String(b.conv_id || '')
            if (!cid || cid === state.activeId) {
              window.dispatchEvent(new CustomEvent('aivoice-browser', { detail: b }))
            }
            continue
          }
          // 工具调用：模型自己决定联网/生图，服务端执行后把结果回投
          if (obj.widget) {
            const w = obj.widget
            const cid = String(w.conv_id || '')
            if (!cid || cid === state.activeId) {
              const arr = (live.widgets || (live.widgets = []))
              arr.push({ title: String(w.title || '可视化'), code: String(w.code || ''), loading: Array.isArray(w.loading) ? w.loading : [] })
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
                tl: full.length,
              })
              segStartAt = Date.now()
              segStartLen = reasoningFull.length
            }
            if (t.name === 'ws_run_command' && t.status !== 'running' && t.cmd !== undefined) {
              const logs = (ui as any).bashLogs as { label: string; cmd?: string; out?: string; exit?: number; ts: number }[]
              logs.push({ label: t.summary || t.cmd, cmd: t.cmd, out: t.output || '', exit: t.exit, ts: Date.now() })
              if (logs.length > 50) logs.splice(0, logs.length - 50)
            }
            if (t.status === 'running' && bodyRevealed) {
              // 正文已出：这个工具的「运行中」状态不回弹到 live 行，
              // 但仍记进 activity（下方 else 分支处理 done 时统一追加）
              live.runningTool = null
              live.note = ''
            } else if (t.status === 'running') {
              // 运行行（Kimi 式蓝点慢闪）：友好的动作名 + 目标（文件路径/命令）
              // 运行行已经在时间线里展示状态，状态行不再重复一遍
              live.note = ''
            } else {
              live.runningTool = null
              live.prep = null
              // 活动历史：完成的每次工具调用追加一行（不覆盖），渲染成 ✓ 列表
              live.activity.push({
                kind: actKind(t.name, t.label || t.name),
                label: t.summary || t.label || t.name,
                ts: Date.now(),
                secs: typeof t.secs === 'number' ? t.secs : undefined,
                cmd: t.name === 'ws_run_command' ? t.cmd : undefined,
                out: t.name === 'ws_run_command' ? t.output : undefined,
                exit: t.name === 'ws_run_command' ? t.exit : undefined,
                added: t.diff && typeof t.diff.added === 'number' ? t.diff.added : undefined,
                removed: t.diff && typeof t.diff.removed === 'number' ? t.diff.removed : undefined,
                ok: t.ok !== false,
                tl: full.length,
              })
              if (t.name === 'generate_image' && Array.isArray(t.images) && t.images.length) {
                toolImages = t.images
              }
              // 工作区文件工具：记下读/写过的文件，回答结束后展示成可点条目（点开进代码阅读器）
              if (t.label && t.label.startsWith('工作区 › ')) {
                const m = /^(写入|读取|编辑)\s+(.+)$/.exec(t.label.slice('工作区 › '.length))
                if (m && m[2]) {
                  if (!wsFiles) wsFiles = []
                  const ex = wsFiles.find((f) => f.path === m[2])
                  if (ex) ex.written = ex.written || m[1] !== '读取'
                  else wsFiles.push({ path: m[2], written: m[1] !== '读取' })
                  // 写入/编辑携带行数统计（+新增 / -删除）
                  if (m[1] !== '读取' && t.diff && typeof t.diff.added === 'number') {
                    const f2 = wsFiles.find((f) => f.path === m[2])
                    if (f2) {
                      f2.added = t.diff.added
                      f2.removed = t.diff.removed || 0
                      // 行级 diff（红绿视图数据），后端 ws_write_file 随工具事件下发
                      if (Array.isArray(t.diff.lines) && t.diff.lines.length) {
                        f2.diff = t.diff.lines
                        f2.diffTruncated = !!t.diff.truncated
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
            scrollToBottom(false)
            continue
          }

          // 服务端下发的语音：边生成边播，按句序号排队
          if (obj.audio) {
            if (wantServerTts && conv.id === state.activeId) enqueueServerAudio(obj.audio)
            continue
          }

          const piece = obj.delta || ''
          if (!piece) continue

          // 思考链优先：只在「正文还没开始」时拦截——思考静默 1.5s 后正文起步，
          // 之后一律即时放出。否则会卡住攒一大段再一口气 dump（部分模型的
          // reasoning 是间歇出现的，旧逻辑会把正文拦到思考彻底结束）
          if (!contentStarted && reasoningFull && Date.now() - lastReasoningAt < 1500) {
            heldText += piece
            continue
          }
          if (heldText) {
            full += heldText
            heldText = ''
          }
          contentStarted = true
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
        tl: full.length,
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
    if (full.trim()) {
      const am: Msg = { role: 'assistant', content: full, ts: Date.now(), elapsed: Date.now() - t0 }
      if (sources) am.sources = sources
      if (toolImages && toolImages.length) am.images = toolImages
      if (wsFiles && wsFiles.length) am.wsFiles = wsFiles
      if (reasoningFull.trim()) {
        am.reasoning = reasoningFull
        if (live.reasoningDur != null) am.reasoningDur = live.reasoningDur
      }
      if (live.todo && live.todo.length) am.todo = live.todo.map((x) => ({ ...x }))
      if (live.widgets && live.widgets.length) am.widgets = live.widgets.map((x) => ({ ...x }))
      if (live.activity.length) am.activity = live.activity.map((x) => ({ ...x }))
      if (live.thinkSegs.length) am.thinkSegs = live.thinkSegs.map((x) => ({ ...x }))
      if (usageInfo) am.usage = usageInfo
      // 首字延迟 + 输出速度随回答落库（速度用真实 completion tokens 定格，比流式估算准）
      if (firstTokAt) {
        am.ttft = live.ttftMs ?? undefined
        const genSec = Math.max(0.5, (Date.now() - firstTokAt) / 1000)
        am.tps = Math.round((usageInfo?.completion || (reasoningFull.length + full.length) / 1.5) / genSec)
      }
      conv.messages.push(am)
      registerBranch(conv, am)
      // 卡片已落库到消息，live 行不再持有：下一轮从零开始，不会重放上一轮的图
      live.widgets = null
    }
    if (errored) {
      conv.messages.push({ role: 'assistant', content: '', error: errored, ts: Date.now() })
    }
    // 回答顺利完成 → 一声气泡音（手动停止/报错的不响）
    if (full.trim() && !errored && state.soundOn) playDoneSound()
    state.activeTask = null
  } catch (err: any) {
    const netBroken = /load failed|failed to fetch|network|networkerror/i.test(err?.message || '') || err?.name === 'TypeError'
    if (netBroken) {
      // 切后台/断网：服务端仍在生成，记住 taskId，回前台直接补发
      state.resumeTask = { convId: conv.id, taskId: state.activeTask || '' }
      live.note = '连接中断，正在后台继续生成，回到前台会自动接上…'
      live.thinking = false
      errored = null
    } else if (err?.name === 'AbortError') {
      endStatus = 'stopped'
      if (heldText) {
        full += heldText
        heldText = ''
      }
      if (full.trim()) {
        const am: Msg = { role: 'assistant', content: full, ts: Date.now(), elapsed: Date.now() - t0 }
        if (sources) am.sources = sources
        if (toolImages && toolImages.length) am.images = toolImages
        if (wsFiles && wsFiles.length) am.wsFiles = wsFiles
        if (reasoningFull.trim()) {
          am.reasoning = reasoningFull
          if (live.reasoningDur != null) am.reasoningDur = live.reasoningDur
        }
        if (live.todo && live.todo.length) am.todo = live.todo.map((x) => ({ ...x }))
        if (live.activity.length) am.activity = live.activity.map((x) => ({ ...x }))
        conv.messages.push(am)
        registerBranch(conv, am)
      }
      live.text = full
      live.note = ''
      live.runningTool = null
      live.prep = null
      live.thinking = false
      state.activeTask = null
    } else {
      const msg = err?.message || String(err)
      endStatus = 'error'
      live.text = full
      live.note = ''
      live.runningTool = null
      live.prep = null
      live.error = msg
      conv.messages.push({ role: 'assistant', content: full, error: msg, sources: sources || undefined, wsFiles: wsFiles || undefined, ts: Date.now() })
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
    endStream(conv.id)
    // 落一条任务历史：完成 / 失败 / 手动停止都保留，侧栏可分类查看
    if (!state.resumeTask) {
      const td = (live.todo || []).filter((t) => t.done).length
      recordJob({
        convId: conv.id,
        title: conv.title || '新对话',
        status: endStatus,
        ts: Date.now(),
        secs: Math.round((Date.now() - t0) / 1000),
        todoDone: td,
        todoAll: (live.todo || []).length,
        files: (live.wsFiles || []).length,
        note: endStatus === 'error' ? (errored || live.error || '').slice(0, 120) : undefined,
      })
    }
    conv.ts = Date.now()
    saveStore(true)
    nextTick(() => scrollToBottom(false))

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

    // 排队队列：这个对话的回答结束（且没有断线续传挂着）就自动发出它的下一条；
    // 队列项带 convId，并行生成时各排各的队、发到各自的对话
    if (!state.resumeTask) {
      const qi = sendQueue.findIndex((q) => !q.convId || q.convId === conv.id)
      if (qi >= 0) {
        const q = sendQueue.splice(qi, 1)[0]
        setTimeout(() => {
          void sendMessage(q.text, { images: q.images, files: q.files, convId: q.convId || conv.id })
        }, 150)
      }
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
  ws_list_dir: '正在列出',
  ws_run_command: '正在执行',
  ws_task_output: '查看后台任务',
  ws_grep: '正在搜索',
  ws_glob: '正在找文件',
  ws_agent: '子代理调研中',
  web_search: '正在联网搜索',
  read_url: '正在读取网页',
  generate_image: '正在生成图片',
  todo_write: '正在更新清单',
  manage_reminders: '正在处理提醒',
}

function actKind(name: string, label: string): string {
  const n = name || ''
  if (n === 'web_search' || n === 'read_url' || n === 'search_knowledge' || n === 'ws_read_file' || n === 'ws_list_dir' || n === 'ws_grep' || n === 'ws_glob') return '查阅'
  if (n === 'ws_run_command' || n === 'ws_task_output') return '命令'
  if (n === 'ws_write_file' || n === 'ws_edit_file') return '修改'
  if (n === 'generate_image') return '生成'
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
