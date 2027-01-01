import { nextTick } from 'vue'
import {
  state,
  ui,
  toast,
  sendQueue,
  saveStore,
  pushUndoSnapshot,
  activeConv,
  newConv,
  hooks,
  reduceMotion,
  liveFor,
  aborts,
  refreshStreamFlags,
  recordJob,
  setFocus,
  upsertResumeTask,
  removeResumeTask,
  hasResumeTask,
  resumableTasks,
  editorCtx,
  codeView,
  type Msg,
  type Conv,
  type Source,
  type Usage,
  type RuntimeModel,
} from './state'
import { mdToHtml, extractCodeBlocks } from './md'
import { revealDrainFrameChars, revealFrameChars } from './revealPace'
import { capOutputTail } from './sessionSlim'
import { createScrollFollow } from './scrollFollow'
import { enqueueServerAudio, enqueueSpeechChunk, stopSpeaking, waitTtsIdle } from './tts'
import { openSettings, apiHeaders, withToken, notifyOS, injectChatMessage, cancelChat } from './api'
import { playDoneSound, playErrorSound } from './sound'
import { shrinkDataUrl } from './images'
import { activeModel, activeModelMeta, modelMeta } from './models'
import { firstTokenWatchdogMs, FIRST_TOKEN_WATCHDOG_DEFAULT_MS } from './thinkWatchdog'
import { t } from './i18n'
import { setPanelTab } from './shell'
import { setFixedMessageKey } from './messageWindow'

let liveTurnSeq = 0

/** 手动 /compact：直接调后端真实压缩接口（原文先落盘存档、可撤销），不再发一句假聊天消息让模型调 ws_compact */
export async function compactConversationNow(convId: string): Promise<void> {
  const conv = state.convs.find((c: Conv) => c.id === convId)
  if (!conv) return
  if ((state as any).streaming && ((state as any).streamingConvIds?.includes(convId) ?? true)) {
    toast(t('正在生成回答，请等本轮结束后再压缩上下文'))
    return
  }
  const model = activeModel()?.model || undefined
  try {
    const cleanMsgs = conv.messages
      .filter((m: Msg) => !m.error && (m.role === 'user' || m.role === 'assistant'))
      .map((m: Msg) => ({ role: m.role, content: m.content || '', ts: m.ts || Date.now() }))
    const res = await fetch(withToken('/api/chat/compact'), {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ conv_id: conv.id, messages: cleanMsgs, keep: 6, model }),
    })
    const body = await res.json().catch(() => null)
    if (!body?.ok || !(Number(body.cutCount) > 0) || !String(body.digest || '').trim()) {
      toast(body?.message || body?.error || t('当前上下文无需压缩或压缩失败，历史未改动'))
      return
    }
    const cutCount = Number(body.cutCount)
    const tail = cleanMsgs.slice(cutCount)
    if (!tail.length) { toast(t('当前上下文无需压缩，历史未改动')); return }
    pushUndoSnapshot(conv.id)
    const digestMsg: Msg = { role: 'user', content: t('【前情提要（自动压缩）】') + '\n' + body.digest, ts: Date.now() }
    conv.messages = [digestMsg, ...tail]
    saveStore()
    toast(t('上下文已压缩（可用撤销恢复压缩前历史）'))
  } catch (e: any) {
    toast(t('压缩上下文失败，历史未改动') + '：' + String(e?.message || e).slice(0, 60))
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

/** 需要用户拍板的卡片到达时：一声提示音；窗口不在前台再补右下角原生通知 */
function alertApproval(title: string, detail: string) {
  if (state.soundOn) playDoneSound('rise')
  if (!document.hasFocus()) void notifyOS(title, String(detail || '').slice(0, 120))
}

const scrollFollow = createScrollFollow({
  reducedMotion: () => matchMedia('(prefers-reduced-motion: reduce)').matches,
})
export let lastStreamGrowthAt = 0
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

/** 布局/ResizeObserver 同帧贴底（仅当 ui.stick 为 true 时）：同步写完 scrollTop，本帧绘制前不留底部空隙。 */
export function pinBottomImmediate(convId?: string) {
  if (convId !== undefined && convId !== state.activeId) return
  if (!ui.stick) return
  const sc = document.querySelector<HTMLElement>('#scroller')
  if (sc) scrollFollow.pinNow(sc)
}

/** 用户明确向上滚动：立即停跟随、取消排队帧（仅在有 smooth 跟随滚动时中止它），直到用户主动滚回底部或点「回到最新」。 */
export function pauseFollowBottom() {
  ui.stick = false
  ui.lastUserScrollAt = Date.now()
  const sc = document.querySelector<HTMLElement>('#scroller')
  // 绝不能在这里每次 scrollTo 当前 scrollTop：原生滚轮由合成器平滑执行，
  // 主线程回写滞后坐标会把正在往上滚的画面拽回去，形成「抽搐」。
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

/**
 * 任务收尾：单个 html/svg 成品自动推到右视图「预览」面板，用户不用再自己复制保存。
 * - 工作区：优先用真正落盘的那个文件（静态 URL，相对 CSS/JS/图片都能加载）
 * - 普通对话：用正文里唯一的 html/svg 代码块（srcdoc 渲染）
 * 多个成品时不自动弹，避免抢走用户正在看的页面（仍可右键 → 在右侧预览）。
 */
function autoPreviewResult(conv: Conv, text: string, files?: Msg['wsFiles']) {
  if (conv.id !== state.activeId) return
  const written = (files || []).filter((f) => f.written && /\.(html?|svg)$/i.test(f.path || ''))
  if (conv.ws && written.length === 1) {
    const rel = written[0].path.split('/').map(encodeURIComponent).join('/')
    window.dispatchEvent(
      new CustomEvent('aivoice-preview', {
        detail: { url: `/api/preview/${conv.ws}/${rel}`, convId: conv.id },
      }),
    )
    return
  }
  const blocks = extractCodeBlocks(text || '').filter(
    (b) => /^(html?|svg)$/i.test(b.lang || '') || /<html[\s>]|<!doctype|<svg[\s>]/i.test(b.code || ''),
  )
  if (blocks.length === 1) {
    window.dispatchEvent(
      new CustomEvent('aivoice-preview', {
        detail: { url: '', content: blocks[0].code, convId: conv.id },
      }),
    )
  }
}

/** 本地服务重启/瞬断时 fetch 直接抛 TypeError（Failed to fetch），自动重试一次再报错 */
async function fetchRetry(url: string, init: RequestInit, tries = 2): Promise<Response> {
  let err: any
  for (let i = 0; i < tries; i++) {
    try {
      return await fetch(url, init)
    } catch (e: any) {
      err = e
      if (e?.name === 'AbortError' || i === tries - 1) throw e
      await new Promise((r) => setTimeout(r, 1200))
    }
  }
  throw err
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
  /** 显式 Skydive/桌面操控入口（仅左下角 Skydive 悬浮窗文字指令传 true；主聊天输入框恒不传） */
  cuMode?: boolean
  /** 覆盖本轮运行模式（看门狗自动降级用）；缺省 = 当前模式 */
  runMode?: 'normal' | 'plan' | 'fast'
  /** 看门狗已自动重试过：再超时才真正报错（内部用） */
  _wdRetried?: boolean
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

/** 删除对话时调用：立刻掐断这个对话在跑的本地流（finally 会安全收尾，这里是抢先一步）。
 *  只负责客户端这条流；服务端 agent 循环由 /api/chat/cancel（conv_id）+ 服务端 sync 墓碑兜底。 */
export function abortStream(convId: string) {
  if (!convId) return
  try {
    aborts[convId]?.abort()
  } catch {
    /* 已经断了就算了 */
  }
  if (liveFor(convId).streaming) endStream(convId)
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
  nextTick(() => scrollToBottom(true, false, conv.id))

  live.active = true
  live.text = ''
  live.note = t('正在生成图片…')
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
      error = j?.error || t('生图失败')
    }
  } catch (e: any) {
    error = e?.message || String(e)
  }

  if (images) {
    conv.messages.push({ role: 'assistant', content: '', ts: Date.now(), images })
    if (ui.voiceOpen) {
      ui.voiceDim = false
      ui.voiceText = t('图片画好了')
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
  nextTick(() => scrollToBottom(false, false, conv.id))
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
  if (convLive.streaming) {
    // 服务重启/连接断掉时，上一次流可能没走到 finally，streaming 标记会一直挂着：
    // 这时用户再发消息会被静默丢掉（表现就是「AI 不回我」）。没有 abort 句柄 = 已经没人
    // 在真正生成，直接自愈清掉；还在生成才提示等待。
    if (!aborts[conv.id]) {
      endStream(conv.id)
    } else if (opts.cuMode) {
      // Skydive 桌面任务执行中再发文字：主窗口此时处于最小化，toast 提示看不到等于静默丢任务。
      // 改为把文字注入正在运行的双模循环任务（drainSteer 现场指导，下一轮 S1 立即看到并停掉旧队列）。
      const taskId = conv.resumeTasks?.find((rt) => rt.status === 'running' || rt.status === 'reconnecting')?.taskId || ''
      if (taskId && content) {
        const ok = await injectChatMessage(taskId, content).catch(() => false)
        if (ok) {
          conv.messages.push({ role: 'user', content, ts: Date.now() })
          if (conv.title === '新对话') conv.title = content.slice(0, 18) + (content.length > 18 ? '…' : '')
          saveStore(true)
          toast(t('已作为现场指导注入正在执行的任务'))
          return
        }
      }
      endStream(conv.id)
    } else {
      toast(t('这个对话还在生成，等它结束或点停止后再发'))
      return
    }
  }

  if (!state.cfg.has_key && !state.cfg.api_key) {
    openSettings(true)
    toast(t('请先配置模型接口'))
    return
  }

  const live = convLive

  stopSpeaking()

  const wantServerTts = !!(ui.voiceOpen && state.speakOn && state.cfg.tts_model)
  const usedModel = state.nextModel
  // 记录「用户这次以为自己用的模型」：服务端可能因编码路由/视觉兜底/failover 改写，
  // 首帧 runtime_model 到达后界面改成真实模型，并在这里对账。
  convLive.requestedModel = usedModel?.model || activeModel().model || ''
  convLive.runtimeModel = null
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
    pushUndoSnapshot(conv.id)
    const um: Msg = { role: 'user', content, ts: Date.now() }
    if (images.length) um.images = images
    if (files.length) um.files = files
    if (skillRef) um.skill = skillRef
    conv.messages.push(um)
    if (conv.title === '新对话') {
      const txt = content || t('图片')
      conv.title = txt.slice(0, 18) + (txt.length > 18 ? '…' : '')
    }
  }
  saveStore()
  if (conv.id === state.activeId) ui.stick = true
  // 用户消息刚插进列表就先贴一次底：等首字往往要 1s+，这段时间里
  // 输入框（尤其键盘弹起时）会把刚发的消息挡住半截。
  nextTick(() => scrollToBottom(true, false, conv.id))

  live.active = true
  live.turnKey = `lv:${conv.id}:${Date.now()}:${++liveTurnSeq}`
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
  // 带图消息的「查看图像」行不再发送瞬间就记：等模型真正开始输出（首个思考/正文 token）再补，
  // 否则用户刚点发送就弹出「正在查看 1 张图像」，看着像没思考就先看图。见下方 firstTokAt 处。
  live.thinkSegs = []
  live.reasoningLive = false
  live.reasoningSegAt = 0
  live.reasoningSegOffset = 0
  live.reasoningSegTl = 0
  live.ctxPrompt = 0
  live.ctxPromptExact = false
  live.ctxBreakdown = null
  let segStartAt = Date.now()
  /* 每段思考各自的文本起点：分段落盘时切出属于这一段的内容，
     时间线里每段「思考过程」展开是自己那段，而不是整份思考链 */
  let segStartLen = 0
  let segStartTl = 0
  let toolStartAt = 0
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
  let activeSec = 0 // 真实生成秒数（剔除工具执行/等确认卡的空转，tok/s 分母）
  let lastChars = 0 // tps 计时用的上次内容字符数
  let lastGrowAt = 0 // tps 计时用的上次内容增长时刻
  let gotEvent = false // 收到过任何 SSE 事件（含 task_id）：区分「服务器活着但模型慢」与「彻底卡死」
  const effRunMode = opts.runMode || state.runMode
  const baseThinking = usedModel
    ? modelMeta(usedModel.provider, usedModel.model).thinking
    : activeModelMeta().thinking
  const effThinking = baseThinking !== 'auto'
    ? baseThinking
    : effRunMode === 'fast' ? 'low' : effRunMode === 'plan' ? 'high' : baseThinking
  const firstTokWatchdogMs = firstTokenWatchdogMs(effThinking)
  const firstTokSlowNoteMs = firstTokWatchdogMs > FIRST_TOKEN_WATCHDOG_DEFAULT_MS ? 60_000 : 40_000
  let watchdogFired = false // 首字看门狗主动断开：catch 里据此报错而不是当手动停止
  let wdRetry = false // 看门狗触发后自动切「极速」重试一次（Gemini 式自动降级，不让用户看到卡死）
  const secTimer = setInterval(() => {
    // WorkBuddy 式滚动跟随：用户上滚读上面的内容时，视图停住不再弹回底部，
    // 正文仍在后台继续输出；只有用户主动点「回到最新」或自己滚回底部才恢复跟随。
    // （旧版这里 2.5s 后强制 scrollToBottom(true, false, conv.id)，表现为「一滚就被弹到最新」）
    live.elapsedSec = Math.round((Date.now() - t0) / 1000)
    // 思考的实时秒数：开始思考后跳动，正文一出由 reveal() 定格成 reasoningDur
    if (live.reasoningStart && live.reasoningDur === null) {
      live.reasoningSec = Math.max(1, Math.round((Date.now() - live.reasoningStart) / 1000))
    }
    // 输出速度实时估算（字符÷1.5 ≈ tokens；结束时用真实 completion tokens 定格）。
    // 分母用「真实生成时间」：只累计内容连续到达（间隔≤3s）的时间段——
    // 工具执行、等确认卡/选择卡的空转一律剔除，不然长任务会被摊成 1~2 tok/s 的假象。
    const chars = reasoningFull.length + full.length
    if (chars > lastChars) {
      lastStreamGrowthAt = Date.now()
      if (lastGrowAt && Date.now() - lastGrowAt <= 3000) activeSec += (Date.now() - lastGrowAt) / 1000
      lastGrowAt = Date.now()
      lastChars = chars
    }
    if (activeSec > 0) {
      // BPE 分词经验值：中文约 0.7 token/字，英文/代码/JSON 约 1 token / 3.3 字符
      const tailText = (reasoningFull + full).slice(-chars)
      const cjk = (tailText.match(/[\u4e00-\u9fa5]/g) || []).length
      live.tps = Math.round((cjk * 0.7 + (chars - cjk) / 3.3) / activeSec)
    }
    /* 首字看门狗：非 persistent 150s 零 token 主动断开；persistent 长任务档对齐后端单请求 30min 上限，
       防止服务端首字 120s 内部重试时前端 150s 抢先断开并降级成「极速」模式。 */
    if (!firstTokAt && live.active) {
      const waited = Date.now() - t0
      if (waited > firstTokSlowNoteMs) {
        live.note = gotEvent
          ? t('模型响应较慢（已等 {s}s），思考或排队中；可点停止重试', { s: String(Math.round(waited / 1000)) })
          : t('服务响应较慢（已等 {s}s）；可点停止重试', { s: String(Math.round(waited / 1000)) })
      }
      if (waited > firstTokWatchdogMs && !watchdogFired) {
        watchdogFired = true
        ctrl.abort()
      }
    }
  }, 1000)

  const ctrl = new AbortController()
  aborts[conv.id] = ctrl
  refreshStreamFlags()

  let full = ''
  let shown = ''
  let currentTaskId = opts.taskId || ''
  let reasoningFull = ''
  let speakBuf = ''
  let errored: string | null = null
  /** 任务结束方式：done=正常完成 / error=服务端报错 / stopped=手动停止（侧栏历史分类用） */
  let endStatus: 'done' | 'error' | 'stopped' = 'done'
  let sources: Source[] | null = null
  let toolImages: string[] | null = null
  let wsFiles: { path: string; written?: boolean; added?: number; removed?: number; diff?: { t: string; s: string }[]; diffFull?: { t: string; s: string }[]; diffTruncated?: boolean; diffFullTruncated?: boolean }[] | null = null
  let usageInfo: Usage | null = null
  let raf: number | null = null
  let drainResolve: (() => void) | null = null
  /* heldText 仅作兜底缓冲（正文已随到随出直进 full）；lastReasoningAt 用于思考段计时 */
  let heldText = ''
  let lastReasoningAt = 0
  /* 当前思考段（burst）：首次思考 token 到达时开始，工具参数生成/工具执行/正文输出时立即收束。
     reasoningLive 只在这一段真正输出 reasoning 时为 true，供时间线原位渲染「正在思考」行。 */
  let burstActive = false
  const startThinkBurst = () => {
    if (burstActive) return
    burstActive = true
    segStartAt = Date.now()
    segStartLen = reasoningFull.length
    segStartTl = full.length
    lastReasoningAt = 0
    live.reasoningLive = true
    live.reasoningSegAt = segStartAt
    live.reasoningSegOffset = segStartLen
    live.reasoningSegTl = segStartTl
  }
  const endThinkBurst = () => {
    live.reasoningLive = false
    if (!burstActive) return
    burstActive = false
    const endAt = lastReasoningAt > segStartAt ? lastReasoningAt : Date.now()
    if (reasoningFull.length > segStartLen) {
      live.thinkSegs.push({
        sec: Math.max(1, Math.round((endAt - segStartAt) / 1000)),
        at: segStartAt,
        text: reasoningFull.slice(segStartLen),
        tl: segStartTl,
      })
    }
    segStartAt = Date.now()
    segStartLen = reasoningFull.length
    segStartTl = full.length
  }
  /* 思考链显示节流：下游 sanitize+重渲染是 O(全文)/次，每个 token 都刷会把主线程压死。
     显示层最多 180ms 刷一次（上方 reasoning 分支使用），流结束统一补最终值。 */
  let lastReasoningPaint = 0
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
    // 进行中的思考段锚点一并回退：burst 跨越 reset（turn_reset/nudge/verify_nudge）时
    // segStartTl / live.reasoningSegTl 还停在旧正文长度，「正在思考」行会带着超长 tl 被
    // blocks 钳到随机 prev 位置，插到已完成思考链或新正文之上（时间线乱序）。
    if (burstActive) segStartTl = Math.min(segStartTl, max)
    live.reasoningSegTl = Math.min(live.reasoningSegTl, max)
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
      // 语音播报只跟当前对话走：后台并行生成的对话不抢喇叭
      if (batch && state.speakOn && ui.voiceOpen && !wantServerTts && conv.id === state.activeId) enqueueSpeechChunk(batch)
    }
    scrollToBottom(false, false, conv.id)
  }

  /* Codex `frameTextDeltaQueue`（oLe）式帧节奏：同一 item 的 delta 先合进 full，按 rAF 帧合并消费；
     显示流速贴人读速率（基础 200 字/秒，Codex/Onyx 业界对齐值），积压越多小幅加速把稳态落后量钉住，
     流式单帧上限 15 字、排水单帧上限 30 字（revealPace.ts）——突发大 chunk 摊成连续水流，
     绝不「一大段瞬现」；收流进入 drain 后用放宽上限匀速排空，模型说完后文字再流 ~1s 是 Codex 同款特性。
     切后台或系统开启减少动态效果时直接吐出，不拖 TTS/收尾队列。 */
  let draining = false
  const finishDrain = () => {
    if (!drainResolve) return
    const done = drainResolve
    drainResolve = null
    draining = false
    done()
  }
  const paint = () => {
    if (resetPending && full.length > 0) shown = ''
    if (shown.length >= full.length) {
      finishDrain()
      return
    }
    if (raf !== null) return
    raf = requestAnimationFrame(() => {
      raf = null
      if (shown.length >= full.length) {
        finishDrain()
        return
      }
      const backlog = full.length - shown.length
      const n = document.hidden || reduceMotion
        ? backlog
        : draining
          ? revealDrainFrameChars(backlog)
          : revealFrameChars(backlog)
      if (n > 0) reveal(full.slice(shown.length, shown.length + n))
      if (shown.length >= full.length) {
        finishDrain()
      } else {
        paint()
      }
    })
  }

  /** 网络收完后等渲染按 Codex 式匀速排水追平再结束（极端环境保留 3s 保险丝直接吐完） */
  const drainText = () => {
    if (resetPending && full.length > 0) shown = ''
    if (shown.length >= full.length) return Promise.resolve()
    return new Promise<void>((resolve) => {
      draining = true
      const timer = setTimeout(() => {
        if (!drainResolve) return
        reveal(full.slice(shown.length))
        finishDrain()
      }, 3000)
      drainResolve = () => { clearTimeout(timer); resolve() }
      paint()
    })
  }

  /** 中断/报错落盘：即使正文还没吐出来，也保留已执行的工具轨迹，供下一轮「1 / 继续」断点续跑 */
  const buildInterruptedMsg = (content: string, errMsg: string | undefined, how: 'stopped' | 'error'): Msg => {
    const am: Msg = { role: 'assistant', content, ts: Date.now(), elapsed: Date.now() - t0, interrupted: how }
    if (live.turnKey) setFixedMessageKey(am, live.turnKey)
    if (errMsg) am.error = errMsg
    if (sources) am.sources = sources
    if (toolImages && toolImages.length) am.images = toolImages
    if (wsFiles && wsFiles.length) am.wsFiles = wsFiles
    if (reasoningFull.trim()) {
      am.reasoning = reasoningFull
      if (live.reasoningDur != null) am.reasoningDur = live.reasoningDur
    }
    if (live.todo && live.todo.length) am.todo = live.todo.map((x) => ({ ...x }))
    endThinkBurst()
    if (live.activity.length) am.activity = live.activity.map((x) => ({ ...x }))
    if (live.thinkSegs.length) am.thinkSegs = live.thinkSegs.map((x) => ({ ...x }))
    return am
  }

  try {
    // 插件中心「引用到对话」：随本条消息把技能名带给服务端（服务端直接注入技能全文），用后即清
    // 插件引用只是输入框标识，不当技能去服务端注入（插件名不是技能名）
    state.pendingSkill = null
    // effRunMode / baseThinking / effThinking 已上移至首字看门狗声明处计算（持久档看门狗阈值需读 effThinking）。
    // IDE 编辑器现场：当前打开的代码文件光标/选区随本轮带给后端（不写入历史，不同工作区不串带）
    const editorPayload = editorCtx.enabled && editorCtx.path && (!conv.ws || conv.ws === editorCtx.wsId)
      ? {
          path: editorCtx.path,
          cursor_line: editorCtx.cursorLine || 1,
          ...(editorCtx.startLine ? { start_line: editorCtx.startLine, end_line: editorCtx.endLine || editorCtx.startLine } : {}),
          ...(editorCtx.text ? { text: editorCtx.text.slice(0, 6000) } : {}),
        }
      : undefined
    const payload = {
      search: 'auto',
      editor_context: editorPayload,
      // 运行模式：plan=先规划后执行（后端注入只读 plan 提示），fast=快出结果
      run_mode: effRunMode,
      voice: !!ui.voiceOpen,
      tts: wantServerTts,
      // 工具常开：这是 agent 和聊天机器人的分界线，不再提供关闭入口
      tools: true,
      cu_mode: opts.cuMode === true ? true : undefined,
      conv_id: conv.id,
      // 绑定了工作区的对话：把 ws_id 带给服务端，AI 才有工作区文件工具（读目录/读文件/写文件）
      ws_id: conv.ws || undefined,
      voice_len: state.voiceLen,
      skill: skillRef || undefined,
      model: usedModel?.model || undefined,
      // 多 agent 槽位模型：用户给 1~6 号槽位指定的模型随请求体带给后端，派子代理时按槽位覆盖
      agent_models: Object.keys(state.agentModels).length ? state.agentModels : undefined,
      thinking: effThinking,
      messages: conv.messages
        .filter((m) => !m.error && (m.role === 'user' || m.role === 'assistant'))
        .map((m) => {
          let text = m.content || ''
          if (m.files?.length) {
            text += m.files
              .map((f) => t('\n\n【附件文件：{name}{trunc}】\n{text}', { name: f.name, trunc: f.truncated ? t('（内容超长已截断）') : '', text: f.text }))
              .join('')
          }
          if (m.images && m.images.length) {
            return {
              role: m.role,
              content: [
                { type: 'text', text: text || t('看看这张图') },
                ...m.images.map((u) => ({ type: 'image_url', image_url: { url: u } })),
              ],
            }
          }
          return { role: m.role, content: text }
        }),
    }
    if (editorPayload && !codeView.open) {
      editorCtx.path = ''
      editorCtx.text = ''
      editorCtx.startLine = 0
      editorCtx.endLine = 0
    }
    // 续传走 GET，正常发送走 POST（建任务 + 收流合在一个请求里，少一次往返）
    if (opts.taskId) {
      currentTaskId = opts.taskId
      state.activeTask = opts.taskId
      upsertResumeTask(conv.id, {
        taskId: opts.taskId,
        cursor: 0,
        startedAt: Date.now(),
        status: 'reconnecting',
      })
      saveStore(true)
    }
    const res = opts.taskId
      ? await fetchRetry(withToken(`/api/chat/stream/${opts.taskId}?from=0`), { signal: ctrl.signal })
      : await fetchRetry(withToken('/api/chat/start'), {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
          signal: ctrl.signal,
        })
    if (!res.ok || !res.body) {
      let msg = t('请求失败')
      try {
        const j = await res.json()
        msg = j.error || msg
      } catch {
        /* ignore */
      }
      const error = new Error(msg) as Error & { status?: number }
      error.status = res.status
      throw error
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
          gotEvent = true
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

          // 首字延迟：首个真实输出 token（或服务端 llm_first_token 通知）到达即定格；工具跑完的 obj.tool 不算首字
          if (!firstTokAt && (obj.delta || obj.reasoning || obj.status === 'llm_first_token')) {
            firstTokAt = Date.now()
            live.ttftMs = firstTokAt - t0
            // 模型开始动了才记「查看图像」：思考段的 at 取的是发消息时刻（更早），
            // 按时间线排序后自然是「思考 → 查看图像」，而不是一发送就先弹看图。
            if (!resuming && images.length) {
              live.activity.push({
                kind: '图像',
                label: t('已查看 {n} 张图像', { n: String(images.length) }),
                ok: true,
                ts: Date.now(),
                tl: full.length,
              })
            }
          }

          // 只认顶层终态 error（如 {error}）；带 status 的通知事件（cu_realtime_fallback / cu_realtime_error 等）
          // 即使附带 error 原因字段也不代表整轮失败，不能中断流吞掉后续正文。
          if (obj.error && !obj.status) {
            errored = obj.error + (obj.detail ? '\n' + obj.detail : '')
            endStatus = 'error'
            finished = true
            break
          }
          if (obj.task_id) {
            // 首个事件就带 task_id：立即按会话持久化，刷新或切后台后仍可接回
            currentTaskId = String(obj.task_id)
            state.activeTask = currentTaskId
            upsertResumeTask(conv.id, {
              taskId: currentTaskId,
              cursor: 0,
              startedAt: Date.now(),
              status: 'running',
            })
            saveStore(true)
            continue
          }
          // 真实模型对账：服务端首帧告知本轮实际调用的模型/运营商，failover 后再次推送。
          // 界面模型胶囊只在收到这个事件后才切到「实际模型」，避免「显示 A、实际调 B」。
          if (obj.runtime_model && typeof obj.runtime_model === 'object') {
            live.runtimeModel = obj.runtime_model as RuntimeModel
          }
          if (obj.done) {
            finished = true
            break
          }
          if (obj.reasoning) {
            startThinkBurst()
            reasoningFull += obj.reasoning
            lastReasoningAt = Date.now()
            if (!live.reasoningStart) live.reasoningStart = Date.now()
            // 思考链显示节流（未响应修复的关键）：reasoning 每个 token 都会到达，若每次都
            // 全量赋给 live.reasoning，下游的 sanitize（每行十几个正则）+ 整块重渲染会
            // 把主线程压死（长思考流里按键都卡）。显示层 180ms 刷一次，结束后再补最终值。
            if (document.hidden) {
              live.reasoning = reasoningFull
            } else if (Date.now() - lastReasoningPaint >= 180) {
              lastReasoningPaint = Date.now()
              live.reasoning = reasoningFull
            }
            // 思考中状态不只在正文未出时挂：工具轮次之间的思考也要挂，
            // 否则长任务里「改完一段→下一段思考」的间隙界面零反馈（看起来像卡死）；
            // 正文一恢复，reveal() 会把它清掉。
            // 关键：正文已经开始显示后（bodyRevealed），再来 reasoning 只静默累积
            // （收进思考段时间线），绝不再把界面切回「正在思考…」——
            // 否则 reasoning/content 交替到达的模型会让正文反复冻结回跳，阅读节奏全毁。
            if (!bodyRevealed) {
              live.thinking = false
              live.note = t('正在思考…')
              scrollToBottom(false, false, conv.id)
            }
            continue
          }
          if (obj.compact) {
            const c = obj.compact
            const digestText = String(c.digest || '').trim()
            let cutCount = Math.trunc(Number(c.cutCount || 0))
            const cleanTailList = conv.messages.filter((m) => !m.error && (m.role === 'user' || m.role === 'assistant'))
            while (cutCount < cleanTailList.length - 1 && cleanTailList[cutCount]?.role !== 'user') cutCount++
            if (cutCount <= 0 || cutCount >= cleanTailList.length || !digestText || digestText.includes('无早期历史可摘要')) {
              toast(t('上下文压缩未生效，已保留全部原始历史'))
              continue
            }
            pushUndoSnapshot(conv.id)
            const tail = cleanTailList.slice(cutCount)
            const digest: Msg = { role: 'user', content: t('【前情提要】') + digestText, ts: Date.now() }
            conv.messages = [digest, ...tail]
            saveStore()
            toast(t('上下文已压缩（可用撤销恢复）'))
            continue
          }
          if (obj.plan) {
            const p = obj.plan
            state.plan = { conv_id: String(p.conv_id || conv.id), goal: String(p.goal || ""), steps: Array.isArray(p.steps) ? p.steps.map(String) : [], risk: String(p.risk || "") }
            live.planPrep = false // 真卡到达，骨架屏退场
            alertApproval(t('需要你批准计划'), String(p.goal || conv.title || t('AI 提交了一份实施计划')))
            continue
          }
          if (obj.goal) {
            const g = obj.goal
            state.goal = {
              id: String(g.conv_id || conv.id), goal: String(g.goal || ""), criteria: String(g.criteria || ""),
              state: String(g.state || "running"), rounds: Number(g.rounds) || 0, max: Number(g.max) || 25,
              budget_sec: Number(g.budget_sec) || 0, budget_tokens: Number(g.budget_tokens) || 0,
              elapsed_sec: Number(g.elapsed_sec) || 0, used_tokens: Number(g.used_tokens) || 0,
              remain_sec: Number(g.remain_sec) || 0, remain_tokens: Number(g.remain_tokens) || 0,
              block_reason: String(g.block_reason || ''),
            }
            continue
          }
          if (obj.notify) {
            toast(obj.notify.message || t("通知"))
            // 模型主动推送（ws_notify）同时走系统通知：这正是「任务完成/后台有事」的用途
            void notifyOS(t('助手通知'), String(obj.notify.message || t('有新消息')))
            continue
          }
          if (obj.fork) {
            // ws_fork：从当前会话复制历史新建一条对话
            const f = obj.fork
            const src = conv.messages.map((m: Msg) => ({ ...m }))
            const msgs = f.keep > 0 ? src.slice(-f.keep) : src
            const newConv: Conv = { id: String(f.id), title: String(f.title || t("分叉会话")), ts: Date.now(), messages: msgs as Msg[], parentId: conv.id }
            state.convs.unshift(newConv)
            saveStore()
            toast(t("已分叉会话：") + newConv.title)
            continue
          }
          if (obj.status === 'searching') {
            live.thinking = false
            live.note = t('note.webSearch', { q: String((obj.query || '').slice(0, 40)) })
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'failover') {
            live.thinking = false
            const req = String(obj.requested || live.requestedModel || '')
            const frm = String(obj.from_model || '')
            const to = String(obj.model || t('备用模型'))
            // 说清「谁失败了 → 降到谁」。工作区会话会把所选模型路由到编码模型，
            // 真正额度不足/报错的是编码模型，不能写成「你选的 X 额度不足」——用户会以为自己选的模型没钱了。
            const cause = obj.reason === 'quota' ? t('额度/余额不足') : t('无响应或报错')
            const routed = !!frm && frm !== req
            live.note = routed
              ? t('工作区编码模型「{frm}」{cause}，已自动降级到「{to}」（你选的「{req}」本身没问题）', { frm, cause, to, req })
              : t('{who}{cause}，已自动降级到「{to}」', { who: req ? `「${req}」` : t('首选模型'), cause, to })
            toast(live.note, 4200)
            if (!document.hasFocus()) void notifyOS(t('模型已降级'), live.note)
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'retry_native_tools') {
            // 文本协议失败，服务端自动换回原生 tools 重试一轮
            live.thinking = true
            live.note = t('文本工具通道报错，正在换回原生工具调用重试…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'tools_unsupported') {
            // 上游不认 tools：服务端会自动改走「文本工具协议」，能力不丢，只是通道变了
            live.thinking = false
            live.note = t('带工具调用的请求被上游拒绝，本轮已改走文本协议（工具照常可用）')
            toast(
              t('本轮：带 tools 字段的请求被上游拒绝，已自动改走文本工具协议（读写文件、跑命令仍可用，稳定性略降）。') +
                t('不等于这个模型永久不支持，下轮还会再试原生通道。') +
                t('编译这类多步任务建议换支持 function calling 的模型（设置 → 模型与运营商）。'),
              6500,
            )
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'nudge' || obj.status === 'plan_nudge') {
            // 模型只给了方案没动手（nudge）/ 计划模式没交计划就收尾（plan_nudge），服务端已要求纠正；
            // reset：清掉已流出的半成品文字，等下重生成的完整答案干净替换（不与旧文本拼接）
            if (obj.reset) {
              full = ''
              heldText = ''
              speakBuf = ''
              resetPending = true
              clampTimelineTl(0)
            }
            live.thinking = false
            live.note = t('直接开始执行…')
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
              // 裁剪的是重复尾巴：直接把 shown 截到 trimmed 长度即可保留前半段原文，
              // 不清空成空白再重放（避免「闪没再蹦出一大堆」）。
              full = trimmed
              shown = full
              live.text = shown
              resetPending = false
              clampTimelineTl(full.length)
            }
            live.thinking = false
            live.note = t('检测到重复输出，已截断重试…')
            paint()
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'tool_loop') {
            // 同一工具 + 同样参数连续重复：服务端已拦截，提示模型换路子
            live.thinking = false
            live.note = t('同一个操作反复无效，已让它换个做法…')
            paint()
            continue
          }
          if (obj.status === 'cu_dual_s2_start') {
            live.thinking = false
            live.note = t('正在核对执行结果与下一步…')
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
            live.note = t('刚才回复是空的，正在重试…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'continue') {
            // 输出/工具参数撞上限，服务端已回投让模型接着写
            live.thinking = false
            live.note = t('输出较长，正在分段续写…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'continue_nudge') {
            // 早停拦截续做：已显示正文一字不删，只补段落分隔让后续正文顺接在下面，杜绝整段闪掉重写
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
            live.note = t('步骤较多，正在整理进度与下一步…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'turn_reset') {
            // 断流重试/被拦截草稿/伪工具标记重试：清掉本轮已流出的草稿，等下一段新正文整体替换（不拼接）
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
            // 思考参数按上游真实支持格式调整/档位收敛提示：明确展示实际上游生效的思考档
            const note = String(obj.note || t('思考参数已按上游支持格式调整'))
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
            live.note = t('改完了，正在跑验证…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.tool_start) {
            endThinkBurst()
            const ts = obj.tool_start
            if (String(ts.name || '') === 'ws_run_command') {
              // 工具参数已解析完、正式开始执行：用完整命令替换流式半截 prep.tail，并切到「执行中」骨架态
              live.thinking = false
              live.bashRunning = true
              const fullCmd = typeof ts.cmd === 'string' && ts.cmd.trim() ? ts.cmd : (typeof ts.summary === 'string' ? ts.summary : '')
              if (fullCmd) {
                live.prep = { kind: 'cmd', path: '', lines: 0, chars: fullCmd.length, tail: fullCmd, cps: 0, at: Date.now() }
              }
              const curRt = live.runningTool as { kind?: string; at?: number } | null
              const prevAt: number | undefined = curRt && curRt.kind === '命令' ? curRt.at : undefined
              live.runningTool = { kind: '命令', label: t('正在执行'), at: prevAt || Number(ts.ts) || Date.now(), phase: 'running' }
              toolStartAt = live.runningTool.at || Date.now()
              live.note = ''
              scrollToBottom(false, false, conv.id)
            }
            continue
          }
          if (obj.status === 'tool_prep') {
            endThinkBurst()
            // 长写入参数生成中：模型正在一段段吐出文件内容。
            // 不再只显示「正在写入 xxx」干等——把已经生成的部分实时下发到界面，
            // 用户像看打字机一样看着文件长出来（行数/字数/速度都在跳）。
            live.thinking = false
            const nm = String(obj.name || '')
            const path = String(obj.path || '')
            const tail = typeof obj.tail === 'string' ? obj.tail : ''
            // 计划骨架屏（X/推特式）：模型一开始写 ws_plan 参数就先出卡片框架，
            // 内容（goal/steps）到达后瞬间替换成真卡——不空弹、不干等
            if (nm === 'ws_plan') live.planPrep = true
            // 选项骨架屏：ask_choice 同理
            if (nm === 'ask_choice') live.choicePrep = true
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
            if (nm === 'ws_run_command') live.bashRunning = false // 参数还在流式生成，尚未进入执行
            if (!live.runningTool) {
              live.runningTool = {
                kind: actKind(nm, nm),
                label: (RUN_LABEL[nm] ? t(RUN_LABEL[nm]!) : t('正在调用 {name}', { name: nm })) + (path ? ` ${path}` : ''),
                at: Date.now(),
                ...(nm === 'ws_run_command' ? { phase: 'composing' } : {}),
              }
            } else if (nm === 'ws_run_command') {
              live.runningTool.phase = 'composing'
            } else if (path) {
              // 路径通常比内容晚一点到：拿到就补进运行行，别一直显示没有目标的「正在写入」
              const verb = RUN_LABEL[nm] ? t(RUN_LABEL[nm]!) : t('正在调用')
              const cur = live.runningTool.label
              if (!cur.includes(path)) live.runningTool.label = `${verb} ${path}`
            }
            if (!toolStartAt) toolStartAt = live.runningTool?.at || Date.now()
            live.note = ''
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'reasoning') {
            startThinkBurst()
            live.thinking = false
            // 「思考中」由置顶思考块独占显示，状态行不再写一遍（WorkBuddy 式去重）
            live.note = ''
            lastReasoningAt = Date.now()
            if (!live.reasoningStart) live.reasoningStart = Date.now()
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'round_usage') {
            // 每轮工具结束用上游真实 completion ÷ 纯生成耗时校准速度，不再只靠字符估算
            const tps = Number(obj.tps)
            if (tps > 0 && tps < 10000) live.tps = Math.round(tps)
            const rp = Number(obj.prompt) || 0
            if (rp > 0) { live.ctxPrompt = rp; live.ctxPromptExact = true }
            continue
          }
          if (obj.status === 'context_usage') {
            // 每次上游请求发出前/每轮结束推送的完整上下文输入 tokens（含工具 schema、工具结果与系统提示）
            const p = Number(obj.prompt) || 0
            if (p > 0) {
              live.ctxPrompt = p
              live.ctxPromptExact = obj.exact !== false
              if (obj.breakdown && typeof obj.breakdown === 'object') live.ctxBreakdown = obj.breakdown
            }
            continue
          }
          if (obj.status === 'injected') {
            live.note = t('已收到补充指令，模型稍后就会看到')
            live.thinking = true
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
            live.thinking = false
            live.note = title || t('进展已更新')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'commentary') {
            // 已经流进正文的过渡句保留在正文原位置（用户正在读的句子绝不撤回闪没），
            // 也不重复塞进「过程说明」折叠行；只有未出现在正文里的旁白才归档到 thinkSegs。
            const txt = String(obj.text || '').trim()
            if (txt && !full.includes(txt)) {
              live.thinkSegs.push({ sec: 1, at: Date.now(), text: txt, tl: full.length, commentary: true })
            }
            continue
          }
          // Kimi Code 式后台任务：正文已先出，这里挂起等进程完成事件（不烧模型轮次）
          if (obj.status === 'bg_waiting') {
            if (!obj.async) live.bashRunning = true
            live.thinking = false
            live.note = obj.async
              ? t('后台命令继续运行中，完成后会自动把结果续上（当前成果可先查看）')
              : t('后台任务运行中 · 结果出来后自动继续')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'bg_resumed') {
            live.bashRunning = false
            live.thinking = false
            live.note = obj.timeout ? t('后台任务仍在运行，已继续回答') : t('后台任务已结束，正在继续回答')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'retry_5xx') {
            live.thinking = true
            live.note = t('note.httpError', { code: String(obj.http_status || 500) })
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'resumed_after_restart') {
            live.thinking = true
            live.note = t('应用已重启，正在从上次断点继续任务…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'stream_stalled') {
            live.thinking = true
            live.note = t('note.idleBreak', { sec: String(obj.idle_sec || 60) })
            scrollToBottom(false, false, conv.id)
            continue
          }
          // 服务端会自动重试/降级，但界面过去对这些状态静默，长任务里看起来像卡死。
          if (obj.status === 'first_token_timeout') {
            live.thinking = true
            live.note = t('上游首字超时，正在重试或切换备用模型…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'stream_disconnected') {
            live.thinking = true
            live.note = t('连接中断，正在自动重试…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'cache_param_stripped') {
            live.thinking = true
            live.note = t('中转站不认缓存参数，已去掉后重试…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'completion_gate') {
            live.thinking = false
            live.note = t('正在核对验证结果…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'empty_reply_retry') {
            live.thinking = true
            live.note = t('思考占满输出额度未产出正文，已自动降低思考档续答…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'retry_temp') {
            live.thinking = false
            live.note = t('接口不接受当前采样参数，已自动调整并重试…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'retry_ctx') {
            live.thinking = false
            live.note = t('上下文太长，已自动精简早期对话并重试…')
            scrollToBottom(false, false, conv.id)
            continue
          }
          if (obj.status === 'search_empty' || obj.status === 'search_failed') continue

          // AI 请求写工作区文件：弹确认卡等用户批准，服务端挂起等待应答（最长 300s）
          if (obj.confirm && typeof obj.confirm === 'object') {
            state.pendingConfirm = { ...obj.confirm, convId: obj.confirm.conv_id || conv.id }
            setFocus('confirm') // 阻塞卡到达：独占焦点，收起输入栏胶囊与其余浮层
            live.thinking = false
            live.note = t('AI 想写入文件，等你批准…')
            alertApproval(t('需要你批准写入'), String(obj.confirm.path || obj.confirm.tool || conv.title || ''))
            scrollToBottom(false, false, conv.id)
            continue
          }

          // 技能自动沉淀：服务端检测到重复工作流，给一次非阻塞建议
          if (obj.skill_suggest && typeof obj.skill_suggest === 'object') {
            const s = obj.skill_suggest as { name?: string; count?: number }
            if (!state.skillSuggests.some((x) => x.name === s.name)) {
              state.skillSuggests.push({
                name: String(s.name || t('复用操作')),
                desc: String((obj.skill_suggest as any).desc || ''),
                content: String((obj.skill_suggest as any).content || ''),
                pattern: Array.isArray((obj.skill_suggest as any).pattern) ? (obj.skill_suggest as any).pattern : [],
                count: Number(s.count || 0),
              })
              toast(t('发现重复操作「{name}」，可在插件中心存为技能', { name: s.name || t('工作流') }), 4000)
            }
            continue
          }

          // AI 给出多个方案让用户拍板：服务端挂起等应答，界面在输入窗上方弹卡
          if (obj.choice && typeof obj.choice === 'object') {
            // 防御：真卡必带 id + options；答案回执之类的畸形 payload 不该弹卡
            if (obj.choice.id && Array.isArray(obj.choice.options)) {
              state.pendingChoice = { ...obj.choice, convId: obj.choice.conv_id || conv.id }
              setFocus('choice') // 阻塞卡到达：独占焦点，收起输入栏胶囊与其余浮层
              live.choicePrep = false // 真卡到达，选项骨架退场
              live.thinking = false
              live.note = t('等你选一个方案，再继续做…')
              alertApproval(t('需要你选择方案'), String(obj.choice.question || conv.title || t('AI 给了几个方案等你拍板')))
              scrollToBottom(false, false, conv.id)
            }
            continue
          }

          // 回答结束时服务端下发的用量与估算费用，挂在回答下方
          if (obj.usage && typeof obj.usage === 'object') {
            usageInfo = obj.usage as Usage
            live.usage = usageInfo
            if (usageInfo.gen_ms && usageInfo.gen_ms > 0 && usageInfo.completion > 0) {
              live.tps = Math.round(usageInfo.completion / (usageInfo.gen_ms / 1000))
            }
            if (usageInfo.verify === 'failed') {
              live.note = t('验证未通过（退出码非 0），可发「继续修」让 AI 接着处理')
              toast(t('本轮改动的构建/测试未通过，可发「继续修」让 AI 接着处理'), 3600)
            }
            // 续传旧任务可能没有 runtime_model 首帧，用 usage 里的实际模型兜底
            if (!live.runtimeModel && usageInfo.model) {
              live.runtimeModel = {
                model: usageInfo.model,
                provider: String((usageInfo as any).provider || ''),
                reason: String((usageInfo as any).reason || 'usage'),
                requested: live.requestedModel,
              }
            }
            continue
          }

          if (Array.isArray(obj.sources) && obj.sources.length) {
            sources = obj.sources
            live.sources = sources
            if (!shown) {
              live.thinking = false
              live.note = t('正在阅读资料，马上回答…')
            }
            scrollToBottom(false, false, conv.id)
            continue
          }

          // AI 维护的任务清单（todo_write 工具结果）
          if (Array.isArray(obj.todo)) {
            live.todo = obj.todo
              .map((x: any) => ({ text: String(x?.text || ''), done: !!x?.done }))
              .filter((x: any) => x.text)
            ui.todoCur = live.todo // 「当前进度」面板同步（会话级，跨轮保留）
            scrollToBottom(false, false, conv.id)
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
          // Computer Use 实时监视：每一步桌面动作推给右侧「电脑」面板，首个动作自动展开面板
          if (obj.cu) {
            const cu = obj.cu
            const cid = String(cu.conv_id || '')
            if (!cid || cid === state.activeId) {
              window.dispatchEvent(new CustomEvent('aivoice-cu', { detail: cu }))
              if (cu.phase === 'start' || cu.phase === 'paused' || cu.phase === 'waiting_human') setPanelTab('computer')
            }
            continue
          }
          // 工具调用：模型自己决定联网/生图，服务端执行后把结果回投
          if (obj.widget) {
            const w = obj.widget
            const cid = String(w.conv_id || '')
            if (!cid || cid === state.activeId) {
              const arr = (live.widgets || (live.widgets = []))
              arr.push({ title: String(w.title || t('可视化')), code: String(w.code || ''), loading: Array.isArray(w.loading) ? w.loading : [], at: Date.now(), tl: full.length })
              live.thinking = false
            }
            continue
          }
          if (obj.tool) {
            endThinkBurst()
            const tool = obj.tool
            live.thinking = false
            if (tool.name === 'ws_plan') live.planPrep = false // 计划工具出结果（含空壳打回）：骨架屏退场
            if (tool.name === 'ask_choice') live.choicePrep = false
            /* 正文已显示后，迟到的工具 running 事件只记时间线，不回弹 UI 状态 */
            if (!bodyRevealed) {
              if (tool.name === 'ws_run_command') live.bashRunning = tool.status === 'running'
              if (tool.name === 'ws_write_file') live.editRunning = tool.status === 'running'
            } else if (tool.status !== 'running') {
              live.bashRunning = false
              live.editRunning = false
            }
            if (tool.name === 'ws_run_command' && tool.status !== 'running' && tool.cmd !== undefined) {
              const logs = (ui as any).bashLogs as { label: string; cmd?: string; out?: string; exit?: number; ts: number }[]
              logs.push({ label: tool.summary || tool.cmd, cmd: tool.cmd, out: capOutputTail(tool.output), exit: tool.exit, ts: Date.now() })
              if (logs.length > 50) logs.splice(0, logs.length - 50)
            }
            if (tool.status === 'running' && bodyRevealed) {
              // 正文已出：这个工具的「运行中」状态不回弹到 live 行，
              // 但仍记进 activity（下方 else 分支处理 done 时统一追加）
              live.runningTool = null
              live.note = ''
            } else if (tool.status === 'running') {
              // 运行行（Kimi 式蓝点慢闪）：友好的动作名 + 目标（文件路径/命令）
              // 运行行已经在时间线里展示状态，状态行不再重复一遍
              live.note = ''
            } else {
              live.runningTool = null
              live.prep = null
              const doneToolStartAt = toolStartAt || Date.now()
              toolStartAt = 0
              /* 不上时间线的行：预览操作（过程噪音）+ 护栏拦截（计划模式只读拦截、
                 重复读短路/拦截）+ 计划卡内部状态（没有待批计划/已退出等，用户看不懂） */
              const sum = String(tool.summary || tool.label || tool.name)
              const label0 = String(tool.label || '')
              const hasToolImgs = Array.isArray(tool.images) && tool.images.length > 0
              const skipRow =
                (tool.name === 'ws_browser' && !hasToolImgs) ||
                tool.name === 'ws_preview' ||
                // 工具链自动发现是内部准备动作（找到几个编译器、挂了哪条 PATH），
                // 对用户没有信息量：只在终端日志里留痕，不进对话时间线。
                tool.name === 'ws_toolchain' ||
                // quiet（服务端标记）：模型能自行恢复的内部小失败——工具搜索没命中、
                // 生图接口失败改代码绘制、路径写错马上重试。过程不吵用户，只看最终结果
                // （对齐 Codex：不把每次内部换方案挂在时间线上当红色错误）。
                (tool as any).quiet === true ||
                /^工具链/.test(label0) ||
                /^工具链[：:· ›]/.test(sum) ||
                sum === '文件不存在' ||
                /计划模式禁止|没有待批计划|已退出计划模式|计划为空|已读过 \d+ 次，跳过|^已覆盖：|^未变化：/.test(sum) ||
                // 护栏短路（重复读/重复命令/重叠行段/重复调用）：内部节流动作，不是用户要的操作，
                // 不进对话时间线——否则会显示成红色「重复行段已跳过」等噪音行。
                /已跳过|已短路|重复行段|重复命令|重复调用|重复读|重复只读/.test(sum)
              // 活动历史：完成的每次工具调用追加一行（不覆盖），渲染成 ✓ 列表
              if (!skipRow) live.activity.push({
                kind: actKind(tool.name, tool.label || tool.name),
                label: tool.summary || tool.label || tool.name,
                ts: doneToolStartAt,
                secs: typeof tool.secs === 'number' ? tool.secs : undefined,
                cmd: tool.name === 'ws_run_command' ? tool.cmd : undefined,
                out: tool.name === 'ws_run_command' ? capOutputTail(tool.output) : undefined,
                exit: tool.name === 'ws_run_command' ? tool.exit : undefined,
                added: tool.diff && typeof tool.diff.added === 'number' ? tool.diff.added : undefined,
                removed: tool.diff && typeof tool.diff.removed === 'number' ? tool.diff.removed : undefined,
                diff: Array.isArray(tool.diff?.lines) && tool.diff.lines.length ? tool.diff.lines : undefined,
                diffFull: Array.isArray(tool.diff?.full) && tool.diff.full.length ? tool.diff.full : undefined,
                diffTruncated: typeof tool.diff?.truncated === 'boolean' ? tool.diff.truncated : undefined,
                diffFullTruncated: typeof tool.diff?.fullTruncated === 'boolean' ? tool.diff.fullTruncated : undefined,
                detail: tool.detail ?? null,
                images: tool.name !== 'generate_image' && hasToolImgs ? tool.images.slice(0, 4) : undefined,
                ok: tool.ok !== false,
                tl: full.length,
              })
              // 工具过程完全静音：用户只要「整轮完成」一声反馈（下方 playDoneSound），
              // 每次工具调用都响会变成噪音轰炸（长任务几十次调用）。
              // 截图统一挂在对应工具行内展开查看；底部大图区只放生图结果。
              if (tool.name === 'generate_image' && hasToolImgs) {
                toolImages = tool.images
              }
              // 工作区文件工具：记下读/写过的文件，回答结束后展示成可点条目（点开进代码阅读器）
              // 失败的写入/编辑未落盘，绝不计入底部「文件改动」清单
              if (tool.ok !== false && tool.label && tool.label.startsWith('工作区 › ')) {
                const m = /^(写入|读取|编辑|修改)\s+(.+)$/.exec(tool.label.slice('工作区 › '.length))
                if (m && m[2]) {
                  if (!wsFiles) wsFiles = []
                  const ex = wsFiles.find((f) => f.path === m[2])
                  if (ex) ex.written = ex.written || m[1] !== '读取'
                  else wsFiles.push({ path: m[2], written: m[1] !== '读取' })
                  // 写入/编辑携带行数统计（+新增 / -删除）
                  if (m[1] !== '读取' && tool.diff && typeof tool.diff.added === 'number') {
                    const f2 = wsFiles.find((f) => f.path === m[2])
                    if (f2) {
                      const changed = (tool.diff.added || 0) > 0 || (tool.diff.removed || 0) > 0
                      // 已经输出过的红绿改动不许「退回」：后续对同一文件的空写入/重复写会报 +0 -0，
                      // 直接覆盖会把之前那次修改的计数和行级 diff 抹掉（用户看到绿色突然闪没）。
                      if (changed || (!f2.added && !f2.removed)) {
                        f2.added = tool.diff.added
                        f2.removed = tool.diff.removed || 0
                      }
                      if (Array.isArray(tool.diff.lines) && tool.diff.lines.length && (changed || !f2.diff?.length)) {
                        f2.diff = tool.diff.lines
                        f2.diffFull = Array.isArray(tool.diff.full) ? tool.diff.full : tool.diff.lines
                        f2.diffTruncated = !!tool.diff.truncated
                        f2.diffFullTruncated = !!tool.diff.fullTruncated
                      }
                    }
                  }
                }
              }
              live.wsFiles = wsFiles || null
              if (Array.isArray(tool.sources) && tool.sources.length) {
                sources = tool.sources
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
            if (wantServerTts && conv.id === state.activeId) enqueueServerAudio(obj.audio)
            continue
          }

          const piece = obj.delta || ''
          if (!piece) continue
          endThinkBurst()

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

    endThinkBurst()
    // 流结束：补上思考链最终值（显示层节流的最后一次落盘），并放出攒住的正文
    live.reasoning = reasoningFull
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
      if (live.turnKey) setFixedMessageKey(am, live.turnKey)
      if (sources) am.sources = sources
      if (toolImages && toolImages.length) am.images = toolImages
      if (wsFiles && wsFiles.length) am.wsFiles = wsFiles
      if (reasoningFull.trim()) {
        am.reasoning = reasoningFull
        if (live.reasoningDur != null) am.reasoningDur = live.reasoningDur
      }
      if (live.todo && live.todo.length) am.todo = live.todo.map((x) => ({ ...x }))
      if (live.widgets && live.widgets.length) am.widgets = live.widgets.map((x) => ({ ...x }))
      // 定稿兜底：任何 tl 超过正文长度的历史锚点一律钳到正文末尾之前，保证正文与思考/工具按原发生顺序交错
      clampTimelineTl(full.length)
      if (live.activity.length) am.activity = live.activity.map((x) => ({ ...x }))
      if (live.thinkSegs.length) am.thinkSegs = live.thinkSegs.map((x) => ({ ...x }))
      if (usageInfo) am.usage = usageInfo
      // 首字延迟 + 输出速度随回答落库（速度用真实 completion tokens 定格，比流式估算准）
      if (firstTokAt) {
        am.ttft = live.ttftMs ?? undefined
        // 对齐 DeepSeek harness：真实 completion tokens ÷ 模型纯生成耗时（服务端 gen_ms 已剔除工具/等待空转）。
        // 旧任务无 gen_ms 时才退回整轮墙钟时间。
        const wallSec = Math.max(0.5, (Date.now() - t0) / 1000)
        const allText = reasoningFull + full
        const cjk = (allText.match(/[\u4e00-\u9fa5]/g) || []).length
        const estTokens = Math.round(cjk * 0.7 + (allText.length - cjk) / 3.3)
        const genSec = usageInfo?.gen_ms && usageInfo.gen_ms > 0 ? usageInfo.gen_ms / 1000 : wallSec
        const srvTps = Number((usageInfo as any)?.tps)
        am.tps = srvTps > 0 && srvTps < 10000 ? Math.round(srvTps) : Math.round((usageInfo?.completion || estTokens) / genSec)
        live.tps = am.tps
      }
      conv.messages.push(am)
      registerBranch(conv, am)
      // 卡片已落库到消息，live 行不再持有：下一轮从零开始，不会重放上一轮的图
      live.widgets = null
    } else if (!errored && live.activity.length) {
      // 空正文兜底：整轮只有工具调用、最终一个字都没吐（reset 链路/模型只动手不说话）时，
      // 不推消息会得到一块「已处理 Xs」的空白——用一句话点明 + 把时间线挂上，过程看得见。
      const n = live.activity.length
      const fails = live.activity.filter((a) => a.ok === false).length
      const am: Msg = {
        role: 'assistant',
        content: fails ? t('已完成 {n} 步操作（其中 {fails} 步未成功），但没有生成文字说明。', { n: String(n), fails: String(fails) }) : t('已完成 {n} 步操作，但没有生成文字说明。', { n: String(n) }),
        ts: Date.now(),
        elapsed: Date.now() - t0,
        activity: live.activity.map((x) => ({ ...x })),
      }
      if (live.todo && live.todo.length) am.todo = live.todo.map((x) => ({ ...x }))
      if (live.thinkSegs.length) am.thinkSegs = live.thinkSegs.map((x) => ({ ...x }))
      if (usageInfo) am.usage = usageInfo
      conv.messages.push(am)
      registerBranch(conv, am)
    }
    if (errored) {
      const last = conv.messages[conv.messages.length - 1]
      if (full.trim() && last && last.role === 'assistant' && !last.error) {
        last.error = errored
        last.interrupted = 'error'
        if (live.activity.length) last.activity = live.activity.map((x) => ({ ...x }))
      } else {
        conv.messages.push(buildInterruptedMsg(full, errored, 'error'))
      }
      // 出错和完成一听就能分开
      if (state.soundOn) playErrorSound()
    }
    // 回答顺利完成 → 一声气泡音（手动停止/报错的不响）
    if (full.trim() && !errored && state.soundOn) playDoneSound()
    // 窗口不在前台时 → Windows 右下角原生通知（和 Kimi Code 一样）；在前台就不打扰
    if (full.trim() && !errored && !document.hasFocus()) {
      const summary = full.trim().replace(/\s+/g, ' ').slice(0, 90)
      void notifyOS(conv.title?.trim() || t('任务完成'), summary)
    }
    if (currentTaskId) removeResumeTask(conv.id, currentTaskId)
    if (state.activeTask === currentTaskId) state.activeTask = null
    // 不在最终渲染前同步全量序列化 localStorage；统一交给 finally 末尾的防抖落盘一次完成（beforeunload/pagehide 有 flush 兜底）
    saveStore()
  } catch (err: any) {
    // 正文全程攒着（正文最后输出），异常中断时先并入 full，避免各错误分支丢掉已生成内容
    if (heldText) {
      full += heldText
      heldText = ''
    }
    const netBroken = /load failed|failed to fetch|network|networkerror/i.test(err?.message || '') || err?.name === 'TypeError'
    if (netBroken) {
      // 切后台/断网：服务端通常仍在生成。任务按会话保存，回到前台后逐个接回。
      const taskId = currentTaskId || conv.resumeTasks?.find((t) => t.status === 'reconnecting' || t.status === 'running')?.taskId || ''
      if (taskId) {
        currentTaskId = taskId
        upsertResumeTask(conv.id, {
          taskId,
          cursor: 0,
          startedAt: Date.now(),
          status: 'reconnecting',
          error: t('连接中断，等待恢复'),
        })
        live.note = t('连接中断，任务已保存；回到前台会自动接上。')
        live.thinking = false
        errored = null
        saveStore(true)
      } else {
        // 连 task_id 都没收到：服务端任务无法接回，只能把已输出内容留给用户重试。
        const msg = t('连接中断，尚未收到任务编号；已保留生成内容，请重试。')
        endStatus = 'error'
        errored = msg
        live.text = full
        live.note = ''
        live.error = msg
        conv.messages.push(buildInterruptedMsg(full, msg, 'error'))
      }
    } else if (opts.taskId && (err?.status === 404 || err?.status === 410)) {
      const msg = t('服务端任务已过期或不存在，请从最后一条消息重试。')
      endStatus = 'error'
      errored = msg
      upsertResumeTask(conv.id, {
        taskId: opts.taskId,
        cursor: 0,
        startedAt: Date.now(),
        status: 'expired',
        error: msg,
      })
      live.text = full
      live.note = ''
      live.error = msg
      conv.messages.push(buildInterruptedMsg(full, msg, 'error'))
      saveStore(true)
    } else if (err?.name === 'AbortError' && watchdogFired && !opts._wdRetried && firstTokWatchdogMs === FIRST_TOKEN_WATCHDOG_DEFAULT_MS) {
      // 首字看门狗第一次触发：不报错，自动切「极速」重发同一条（finally 里发起；persistent 档绝不自动降级）。
      // 重发前必须先取消服务端原任务，否则原任务继续在后台跑并扣费，变成双份 token。
      cancelChat(currentTaskId || null, conv.id)
      wdRetry = true
      endStatus = 'stopped'
      live.text = full
      live.note = ''
      live.runningTool = null
      live.prep = null
      live.thinking = false
      if (currentTaskId) removeResumeTask(conv.id, currentTaskId)
      if (state.activeTask === currentTaskId) state.activeTask = null
      toast(t('模型 150 秒没有响应，已自动切「极速」重试…'), 3500)
    } else if (err?.name === 'AbortError' && watchdogFired) {
      // 首字看门狗主动断开：不是用户停止，按错误处理并给出可操作的下一步；同时取消服务端任务，避免后台继续扣费
      cancelChat(currentTaskId || null, conv.id)
      endStatus = 'error'
      const msg = firstTokWatchdogMs === FIRST_TOKEN_WATCHDOG_DEFAULT_MS
        ? t('模型 150 秒没有任何响应（可能在排队或已卡住），已自动断开。点「重新生成」重试，或切「极速」模式再发一次。')
        : t('持续档模型已等待 30 分钟仍未产出首个 token，已主动断开（未切换思考档）。可回复「继续」让任务接着推进。')
      errored = msg
      live.text = full
      live.note = ''
      live.runningTool = null
      live.prep = null
      live.thinking = false
      live.error = msg
      conv.messages.push(buildInterruptedMsg(full, msg, 'error'))
      if (currentTaskId) removeResumeTask(conv.id, currentTaskId)
      if (state.activeTask === currentTaskId) state.activeTask = null
    } else if (err?.name === 'AbortError') {
      endStatus = 'stopped'
      if (heldText) {
        full += heldText
        heldText = ''
      }
      if (full.trim() || live.activity.length) {
        const am = buildInterruptedMsg(full, undefined, 'stopped')
        conv.messages.push(am)
        registerBranch(conv, am)
      }
      live.text = full
      live.note = ''
      live.runningTool = null
      live.prep = null
      live.thinking = false
      if (currentTaskId) removeResumeTask(conv.id, currentTaskId)
      if (state.activeTask === currentTaskId) state.activeTask = null
    } else {
      const msg = err?.message || String(err)
      endStatus = 'error'
      live.text = full
      live.note = ''
      live.runningTool = null
      live.prep = null
      live.error = msg
      conv.messages.push(buildInterruptedMsg(full, msg, 'error'))
      if (currentTaskId) removeResumeTask(conv.id, currentTaskId)
      if (state.activeTask === currentTaskId) state.activeTask = null
    }
  } finally {
    if (raf !== null) cancelAnimationFrame(raf)
    clearInterval(secTimer)
    // 【终态先行】active/streaming 必须先落：下方任何一步（recordJob/saveStore/
    // waitTtsIdle/自动预览）抛异常或长时间堵塞，都不能让「执行中」状态卡住——
    // 计划卡/进度胶囊/输入栏 spinner 全部挂在 live.active 上，卡在这里就永远转圈。
    live.active = false
    live.streaming = false
    live.reasoningLive = false
    // 流结束（含出错/中断）时等待中的确认/选择卡不应残留
    state.pendingConfirm = null
    state.pendingChoice = null
    live.elapsedSec = 0
    live.reasoningSec = 0
    live.bashRunning = false
    live.editRunning = false
    live.planPrep = false
    live.choicePrep = false
    drainResolve = null
    endStream(conv.id)
    // 落一条任务历史：完成 / 失败 / 手动停止都保留，侧栏可分类查看
    // （看门狗自动重试不记：重试那次会自己记，别留一条吓人的「已停止」）
    if (!hasResumeTask(conv.id) && !wdRetry) {
      try {
        const td = (live.todo || []).filter((t) => t.done).length
        recordJob({
          convId: conv.id,
          title: conv.title || t('新对话'),
          status: endStatus,
          ts: Date.now(),
          secs: Math.round((Date.now() - t0) / 1000),
          todoDone: td,
          todoAll: (live.todo || []).length,
          files: (live.wsFiles || []).length,
          note: endStatus === 'error' ? (errored || live.error || '').slice(0, 120) : undefined,
        })
      } catch {
        /* 历史记录失败不影响终态 */
      }
    }
    try {
      conv.ts = Date.now()
      saveStore()
    } catch {
      /* 本地存储写失败不阻塞收尾 */
    }
    // 终态贴底：live 与正式消息已共用组件实例与 key，不再换 DOM；只在接下来几帧内发现确实离底且用户仍贴底时补钉。
    // 不再挂 9 秒的子树 MutationObserver + ResizeObserver + 150ms 轮询（结束后展开代码/看图会反复触发强制滚底与重排）。
    const pinFinal = () => {
      if (!ui.stick || conv.id !== state.activeId) return
      const sc = document.getElementById('scroller')
      if (sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight <= 1) return
      scrollToBottom(true, false, conv.id)
    }
    nextTick(() => {
      if (conv.id !== state.activeId) return
      pinFinal()
      let frames = 0
      const stepPin = () => {
        if (!ui.stick || conv.id !== state.activeId || ++frames > 8) return
        pinFinal()
        requestAnimationFrame(stepPin)
      }
      requestAnimationFrame(stepPin)
    })
    // 单个 html/svg 成品：任务结束直接把效果推到右视图（用户不用再手动复制/打开）
    if (endStatus === 'done' && !hasResumeTask(conv.id)) {
      try {
        autoPreviewResult(conv, full, live.wsFiles || undefined)
      } catch {
        /* 预览失败不影响任务结果 */
      }
    }

    if (ui.voiceOpen) {
      // 等 TTS 播完再切回空闲，但绝不阻塞收尾（fire-and-forget，90s 看门狗兜底在 waitTtsIdle 内部）
      waitTtsIdle()
        .then(() => {
          if (!ui.voiceOpen) return
          if (ui.voiceOpen && state.handsFree && !errored) {
            // 先退回 idle 给个缓冲，别在音频刚结束的瞬间就跳回“正在听”
            ui.phase = 'idle'
            ui.voiceDim = true
            ui.voiceText = ''
            setTimeout(() => {
              if (ui.voiceOpen && !state.streaming && !ui.recording) hooks.startVoiceTurn()
            }, 1200)
          } else {
            ui.phase = 'idle'
          }
        })
        .catch(() => {
          if (ui.voiceOpen) ui.phase = 'idle'
        })
    }

    opts.then?.()

    // 排队队列：这个对话的回答结束（且没有断线续传挂着）就自动发出它的下一条；
    // 队列项带 convId，并行生成时各排各的队、发到各自的对话
    if (!hasResumeTask(conv.id)) {
      const qi = sendQueue.findIndex((q) => !q.convId || q.convId === conv.id)
      if (qi >= 0) {
        const q = sendQueue.splice(qi, 1)[0]
        setTimeout(() => {
          void sendMessage(q.text, { images: q.images, files: q.files, convId: q.convId || conv.id })
        }, 150)
      }
    }

    // 看门狗自动降级：清理完毕后，用「极速」模式重发同一条（只试一次，再超时才会报错）
    if (wdRetry) {
      setTimeout(() => {
        void sendMessage('', { resume: true, convId: conv.id, runMode: 'fast', _wdRetried: true })
      }, 300)
    }
  }
}

let resumePumpRunning = false

/** 接回所有会话里保存的后台任务；每个会话只接最新一个，避免同一回答重复重放。 */
export async function resumeStoredTasks(onlyConvId?: string) {
  if (resumePumpRunning || document.visibilityState === 'hidden') return
  const latest = new Map<string, { convId: string; taskId: string; startedAt: number }>()
  for (const { conv, task } of resumableTasks()) {
    if (onlyConvId && conv.id !== onlyConvId) continue
    if (task.status !== 'reconnecting' && task.status !== 'running') continue
    const prev = latest.get(conv.id)
    if (!prev || task.startedAt >= prev.startedAt) {
      latest.set(conv.id, { convId: conv.id, taskId: task.taskId, startedAt: task.startedAt })
    }
  }
  if (!latest.size) return
  resumePumpRunning = true
  try {
    for (const info of latest.values()) {
      if ((document.visibilityState as DocumentVisibilityState) === 'hidden') break
      if (liveFor(info.convId).streaming) continue
      await sendMessage('', { resume: true, taskId: info.taskId, convId: info.convId })
    }
  } finally {
    resumePumpRunning = false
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
  ws_plan: '正在规划',
  ask_choice: '正在准备选项',
  ws_grep: '正在搜索',
  ws_glob: '正在找文件',
  ws_agent: '子代理调研中',
  ws_preview: '正在打开预览',
  ws_browser: '正在操作预览',
  cu_desktop: '正在操控电脑',
  web_search: '正在联网搜索',
  read_url: '正在读取网页',
  generate_image: '正在生成图片',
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
